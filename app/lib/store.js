"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { normalizePiContextPolicy } = require("./pi-context-policy");
const { DEFAULT_PI_CACHE_POLICY, normalizePiCachePolicy } = require("./pi-cache-policy");
const { migrateSpaces } = require("./spaces");
const { memberSpaces } = require("./teams");
const { capabilityRequirements } = require("./handoff");
const { ensureDir } = require("../../probes/lib/files");
const { acquireDataOwnership } = require("./store-ownership");
const { saveSnapshot, saveSnapshotParts, atomicJson, stagedJson, commitSnapshot, stageSnapshotInWorker, createWorkerSnapshotStager, createIncrementalStateSerializer, retryTransientFsSync, unlinkWithRetry, COMPACT_REV } = require("./store-persistence");
const { createExecutionSnapshot, restoreExecutionSnapshots } = require("./execution-snapshot");
const { createColdStorage, restoreColdSessions, readSessionMessages, sessionBodySize } = require("./cold-sessions");
const { normalizeConfiguration: normalizeWebConfiguration } = require("./web-capabilities");
const { byQueueRank, steerBlocked } = require("./queue-selection");
const { DEFAULT_INTELLIGENT_UI_MODE, normalizeIntelligentUiMode } = require("./intelligent-ui-prompt");

const MAX_CONCURRENT_TASKS = 32;

const SETTINGS_DEFAULTS = {
  defaultProject: null,
  projectTrash: { enabled: false, retentionDays: 30 },
  defaultEngine: "codex",
  defaultModel: null,
  defaultEffort: null,
  executionMode: "project",
  sendKey: "enter",
  theme: "system",
  intelligentUiMode: DEFAULT_INTELLIGENT_UI_MODE,
  contextMaxChars: 64000,
  piContextPolicy: { contextWindow: null, autoCompactTokens: null, autoCompactRatio: null, keepRecentTokens: null, autoCompactEnabled: true },
  piCachePolicy: DEFAULT_PI_CACHE_POLICY,
  webTools: normalizeWebConfiguration(),
  webToolsWarning: null,
  autoCollapse: true,
  shareContext: true,
  slashShortcut: true,
  promptAutoAgent: true,
  promptAutoFill: true,
  pressEffects: true,
  highContrast: false,
  antigravityOAuthExperimentalEnabled: false,
  autoCheckReleaseUpdates: true,
  dismissedReleaseTag: "",
  autoCollectArtifacts: true,
  respectGitignore: true,
  confirmExternalFileOpen: false,
  maxConcurrentTasks: 4,
  maxConcurrentPerEngine: 4,
  subagentMaxConcurrency: null,
  engineConcurrencyLimits: {},
  sourceConcurrencyLimits: {},
  accountConcurrencyLimits: {},
  // Interactive Pi tasks are not short-lived probe runs. 0 disables the whole-turn deadline.
  piTurnTimeoutMs: 0,
  queueTimeoutMs: 0,
  idleRuntimeTtlMs: 1800000,
  maxIdleRuntimes: 6,
  gitignoreExtra: "",
  agentOrder: [],
  agentDefaults: {},
  teams: [],
};

/* 协作团队：有序步骤，每步指定 Agent、角色、执行模式和该步说明；运行时由前端展开为工作流 */
const MAX_TEAMS = 24;
const MAX_TEAM_STEPS = 12;

const AGENT_DEFAULT = {
  model: null,
  effort: null,
  executionMode: null,
  outputStyle: "default",
  showThoughts: true,
};

const BOOL_SETTINGS = [
  "autoCollapse",
  "shareContext",
  "slashShortcut",
  "promptAutoAgent",
  "promptAutoFill",
  "pressEffects",
  "highContrast",
  "antigravityOAuthExperimentalEnabled",
  "autoCheckReleaseUpdates",
  "autoCollectArtifacts",
  "respectGitignore",
  "confirmExternalFileOpen",
];

const SECRET_KEY = /^(token|secret|password|passwd|api[_-]?key|access[_-]?token|refresh[_-]?token|credentials|authorization|cookie|authjson|private[_-]?key|client[_-]?secret)$/i;

/* UI 已读/收件箱时间戳：{key: ISO}，每张表最多保留最近 500 条 */
const UI_STAMP_LIMIT = 500;
const UI_KEY_MAX = 200;
const UI_STAMP_FIELDS = ["seen", "dismissed"];
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function newId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
}

function defaultConnections() {
  return {
    pi: {
      id: "pi",
      name: "Pi",
      protocol: "pi-sdk",
      command: null,
      args: null,
      enabled: true,
    },
    codex: {
      id: "codex",
      name: "Codex",
      protocol: "codex",
      command: null,
      args: null,
      enabled: true,
    },
    grok: {
      id: "grok",
      name: "Grok",
      protocol: "acp",
      command: null,
      args: null,
      enabled: true,
    },
  };
}

function emptyState() {
  return {
    version: 1,
    migrations: { idleRuntimeDefaultV2: true },
    ui: normalizeUi({}),
    order: [],
    sessions: {},
    settings: normalizeSettings({}),
    connections: defaultConnections(),
    projects: {},
    tasks: {},
    workflows: {},
    artifacts: {},
    prompts: defaultPrompts(),
    schedules: {},
    spaces: {},
  };
}

function uiStampKey(key) {
  const k = String(key == null ? "" : key);
  if (!k || k.length > UI_KEY_MAX || UNSAFE_KEYS.has(k)) return null;
  return k;
}

function uiStamp(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  try {
    return new Date(ms).toISOString();
  } catch (_) {
    return null;
  }
}

function capStampMap(map, limit) {
  const entries = Object.entries(map);
  if (entries.length <= limit) return map;
  entries.sort((a, b) => Date.parse(b[1]) - Date.parse(a[1]));
  const out = {};
  for (const [key, value] of entries.slice(0, limit)) out[key] = value;
  return out;
}

function normalizeStampMap(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    const k = uiStampKey(key);
    const stamp = uiStamp(value);
    if (k && stamp) out[k] = stamp;
  }
  return capStampMap(out, UI_STAMP_LIMIT);
}

function normalizeUi(raw) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return {
    sidebarCollapsed: Boolean(src.sidebarCollapsed),
    seen: normalizeStampMap(src.seen),
    dismissed: normalizeStampMap(src.dismissed),
  };
}

/* 合并 PATCH /api/ui：时间戳取较新者，null 删除该键；返回是否需要保存 */
function mergeUiPatch(ui, patch) {
  const src = patch && typeof patch === "object" && !Array.isArray(patch) ? patch : {};
  /* 先整体校验，避免部分字段已写入后才报 400 */
  for (const field of UI_STAMP_FIELDS) {
    const incoming = src[field];
    if (incoming != null && (typeof incoming !== "object" || Array.isArray(incoming))) {
      const err = new Error(`${field} 必须是 {key: ISO时间} 对象`);
      err.statusCode = 400;
      throw err;
    }
  }
  let changed = false;
  if (typeof src.sidebarCollapsed === "boolean") {
    ui.sidebarCollapsed = src.sidebarCollapsed;
    changed = true;
  }
  for (const field of UI_STAMP_FIELDS) {
    const incoming = src[field];
    if (incoming == null) continue;
    const map = { ...normalizeStampMap(ui[field]) };
    for (const [key, value] of Object.entries(incoming)) {
      const k = uiStampKey(key);
      if (!k) continue;
      if (value === null) {
        if (Object.prototype.hasOwnProperty.call(map, k)) {
          delete map[k];
          changed = true;
        }
        continue;
      }
      const stamp = uiStamp(value);
      if (!stamp) continue;
      if (!map[k] || Date.parse(stamp) > Date.parse(map[k])) {
        map[k] = stamp;
        changed = true;
      }
    }
    ui[field] = capStampMap(map, UI_STAMP_LIMIT);
  }
  return changed;
}

function fileOf(dataDir) {
  return path.join(dataDir, "state.json");
}

function lastGoodOf(dataDir) {
  return `${fileOf(dataDir)}.last-good`;
}

function clipPersistedText(value, max, headLen) {
  if (typeof value !== "string" || value.length <= max) return value;
  const minTail = Math.min(256, Math.max(32, Math.floor(max / 3)));
  const tailLen = Math.max(minTail, max - headLen - 48);
  const omitted = value.length - headLen - tailLen;
  if (omitted <= 0) return value;
  return `${value.slice(0, headLen)}\n…[已折叠 ${omitted} 字符]…\n${value.slice(-tailLen)}`;
}

const COMPACT_READ_TYPES = new Set(["read", "mh_read_file", "mh_list_directory", "mh_read_tool_result"]);
const COMPACT_CMD_TYPES = new Set(["commandExecution", "execute", "mh_run_command"]);
const COMPACT_IMAGE_NOTE_RE = /已载入图片|Loaded image|image_note|sha256/i;

function trimField(record, key, max, head) {
  const value = record[key];
  if (typeof value !== "string" || value.length <= max) return false;
  record[key] = clipPersistedText(value, max, head);
  return true;
}

function compactPersistedSession(session, compactedIds = null) {
  if (!session || typeof session !== "object" || !Array.isArray(session.messages)) return session;
  for (const msg of session.messages) {
    if (!msg || msg.role !== "agent" || msg.status === "streaming" || msg.status === "stopping") continue;
    let dirty = false;
    if (msg.status === "failed" && (msg.errorInfo?.abortSource === "response_no_content" || msg.errorInfo?.category === "timeout")) {
      if (!msg.errorCode || msg.errorCode === "UNKNOWN") { msg.errorCode = "TIMEOUT"; dirty = true; }
      if (!msg.errorAction || msg.errorAction === "查看错误说明后重试") { msg.errorAction = "稍后重试；已产生的改动可在交付中查看"; dirty = true; }
    }
    const items = Array.isArray(msg.execution?.items) ? msg.execution.items : null;
    if (items) {
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const active = ["running", "in_progress", "inProgress", "pending"].includes(item.status);
        if (!active) {
          if (trimField(item, "title", 240, 120)) dirty = true;
          if (trimField(item, "summary", 200, 100)) dirty = true;
          if (trimField(item, "command", 400, 200)) dirty = true;
          // Paths and change metadata are used by artifact navigation. Only
          // bound the display copy of the patch, never a path or revert blob.
          if (Array.isArray(item.files)) {
            for (const file of item.files) {
              if (file && typeof file === "object" && trimField(file, "diff", 1200, 450)) dirty = true;
            }
          }
        }
        const failed = Boolean(item.isError || item.status === "failed" || item.status === "error");
        const isCompactRead = !active && !failed && COMPACT_READ_TYPES.has(item.type);
        const textCap = isCompactRead ? 240 : 2400;
        const textHead = isCompactRead ? 120 : 800;
        const detailCap = isCompactRead ? 240 : 1200;
        const detailHead = isCompactRead ? 120 : 450;
        const rawOutput = typeof item.output === "string" ? item.output : null;
        if (rawOutput !== null && rawOutput.length > textCap && (!isCompactRead || !COMPACT_IMAGE_NOTE_RE.test(rawOutput))) {
          const next = clipPersistedText(rawOutput, textCap, textHead);
          if (next !== item.output) { item.output = next; dirty = true; }
        }
        if (typeof item.aggregatedOutput === "string") {
          if (!active && rawOutput !== null && rawOutput.length > 0 && (item.aggregatedOutput === rawOutput || item.aggregatedOutput === item.output)) {
            delete item.aggregatedOutput;
            dirty = true;
          } else if (item.aggregatedOutput.length > textCap && (!isCompactRead || !COMPACT_IMAGE_NOTE_RE.test(item.aggregatedOutput))) {
            const next = clipPersistedText(item.aggregatedOutput, textCap, textHead);
            if (next !== item.aggregatedOutput) { item.aggregatedOutput = next; dirty = true; }
          }
        }
        if (typeof item.detail === "string" && item.detail.length > detailCap && (!isCompactRead || !COMPACT_IMAGE_NOTE_RE.test(item.detail))) {
          const next = clipPersistedText(item.detail, detailCap, detailHead);
          if (next !== item.detail) { item.detail = next; dirty = true; }
        }
        if (typeof item.progress === "string" && item.progress.length > 200 && !active) {
          const next = clipPersistedText(item.progress, 200, 100);
          if (next !== item.progress) { item.progress = next; dirty = true; }
        }
        if (Array.isArray(item.texts) && item.texts.length) {
          const joined = item.texts.join("\n");
          const trimmedJoined = joined.trim();
          if (!active && rawOutput !== null && rawOutput.length > 0
            && (COMPACT_CMD_TYPES.has(item.type) || !trimmedJoined || trimmedJoined === rawOutput.trim() || trimmedJoined === item.output.trim())) {
            delete item.texts;
            dirty = true;
          } else if (joined.length > textCap && (!isCompactRead || !COMPACT_IMAGE_NOTE_RE.test(joined))) {
            item.texts = [clipPersistedText(joined, textCap, textHead)];
            dirty = true;
          }
        }
        if (Array.isArray(item.diffs) && item.diffs.length) {
          for (const d of item.diffs) {
            if (!d || typeof d !== "object") continue;
            if (typeof d.oldText === "string" && d.oldText.length > 2400) {
              const next = clipPersistedText(d.oldText, 2400, 800);
              if (next !== d.oldText) { d.oldText = next; dirty = true; }
            }
            if (typeof d.newText === "string" && d.newText.length > 2400) {
              const next = clipPersistedText(d.newText, 2400, 800);
              if (next !== d.newText) { d.newText = next; dirty = true; }
            }
          }
        }
      }
    }
    if (Array.isArray(msg.execution?.cacheObservations)) {
      for (const obs of msg.execution.cacheObservations) {
        const prefix = obs && obs.prefix;
        if (!prefix || typeof prefix !== "object") continue;
        if (Array.isArray(prefix.messageHashes) && prefix.messageHashes.length) {
          prefix.messageHashesOmitted = (prefix.messageHashesOmitted || 0) + prefix.messageHashes.length;
          prefix.messageHashes = [];
          prefix.hashesComplete = false;
          dirty = true;
        }
        if (prefix.segmentLengths && Array.isArray(prefix.segmentLengths.messageUtf8Bytes) && prefix.segmentLengths.messageUtf8Bytes.length) {
          prefix.segmentLengths.messageUtf8Bytes = [];
          dirty = true;
        }
      }
    }
    if (Array.isArray(msg.tools)) {
      const hasItems = Boolean(items && items.length);
      const toolMax = hasItems ? 240 : 800;
      const toolHead = hasItems ? 100 : 300;
      for (const tool of msg.tools) {
        if (!tool || typeof tool !== "object") continue;
        if (trimField(tool, "summary", 200, 100)) dirty = true;
        if (trimField(tool, "title", 240, 120)) dirty = true;
        if (typeof tool.detail === "string" && tool.detail.length > toolMax) {
          const next = clipPersistedText(tool.detail, toolMax, toolHead);
          if (next !== tool.detail) { tool.detail = next; dirty = true; }
        }
        if (typeof tool.output === "string" && tool.output.length > toolMax) {
          const next = clipPersistedText(tool.output, toolMax, toolHead);
          if (next !== tool.output) { tool.output = next; dirty = true; }
        }
      }
    }
    if (dirty) {
      msg[COMPACT_REV] = (msg[COMPACT_REV] || 0) + 1;
      if (compactedIds && typeof msg.id === "string") compactedIds.add(msg.id);
    }
  }
  return session;
}

function migrateSession(session, { compact = true } = {}) {
  if (!session || typeof session !== "object") return session;
  if (compact) compactPersistedSession(session);
  session.spaceId = typeof session.spaceId === "string" ? session.spaceId : null;
  session.memberId = session.spaceId && typeof session.memberId === "string" ? session.memberId : null;
  if (!session.nativeIds || typeof session.nativeIds !== "object") {
    session.nativeIds = { codex: null, grok: null };
  }
  if (session.nativeIds.codex === undefined) session.nativeIds.codex = null;
  if (session.nativeIds.grok === undefined) session.nativeIds.grok = null;
  const engine = session.engine === "grok" ? "grok" : session.engine === "codex" ? "codex" : session.engine || null;
  if (engine && session.nativeId && !session.nativeIds[engine]) {
    session.nativeIds[engine] = session.nativeId;
  }
  if (engine) session.nativeId = session.nativeIds[engine] || session.nativeId || null;
  for (const msg of session.messages || []) {
    if (msg && msg.role === "agent" && !msg.engine && engine) msg.engine = engine;
  }
  if (!Array.isArray(session.handoffNotes)) session.handoffNotes = [];
  if (!session.originalTask) {
    const first = (session.messages || []).find((m) => m && m.role === "user" && m.kind !== "handoff" && m.kind !== "native_command" && m.kind !== "group_turn");
    session.originalTask = (first && first.text) || "";
  }
  if (typeof session.pinned !== "boolean") session.pinned = false;
  if (typeof session.archived !== "boolean") session.archived = false;
  if (!session.contextCursors || typeof session.contextCursors !== "object") session.contextCursors = {};
  if (session.model === undefined) session.model = null;
  if (session.effort === undefined) session.effort = null;
  session.sourceConnectionId = bindingReference(session.sourceConnectionId);
  session.accountConnectionId = bindingReference(session.accountConnectionId) || (engine === "pi" ? null : "local-native");
  session.sourceConnectionRevision = Number.isSafeInteger(session.sourceConnectionRevision) && session.sourceConnectionRevision > 0 ? session.sourceConnectionRevision : null;
  if (session.piBinding && typeof session.piBinding === "object") {
    const binding = session.piBinding;
    session.piBinding = {
      sourceConnectionId: bindingReference(binding.sourceConnectionId),
      sourceConnectionRevision: Number.isSafeInteger(binding.sourceConnectionRevision) && binding.sourceConnectionRevision > 0 ? binding.sourceConnectionRevision : null,
      model: typeof binding.model === "string" ? binding.model : null,
      executionMode: engineExecutionMode("pi", binding.executionMode, null),
      project: typeof binding.project === "string" && path.isAbsolute(binding.project) ? binding.project : null,
    };
  }
  if (engine === "dsh") session.executionMode = "native";
  else if (session.executionMode && (!isExecutionMode(session.executionMode) || session.executionMode === "native")) {
    session.executionMode = null;
  }
  if (!Number.isSafeInteger(session.permissionRevision) || session.permissionRevision < 0) session.permissionRevision = 0;
  if (!Array.isArray(session.draftAttachments)) session.draftAttachments = [];
  if (!Number.isSafeInteger(session.rev) || session.rev < 0) session.rev = 0;
  if (session.lastActivityAt === undefined) {
    // 界面字段也会更新 updatedAt；只能从已存在的真实消息时间推导活动时间。
    session.lastActivityAt = latestActivityStamp(session.messages);
  }
  return session;
}

function latestActivityStamp(messages, previous) {
  let latest = uiStamp(previous);
  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!msg || typeof msg !== "object") continue;
    for (const field of ["createdAt", "finishedAt"]) {
      const stamp = uiStamp(msg[field]);
      if (stamp && (!latest || Date.parse(stamp) > Date.parse(latest))) latest = stamp;
    }
  }
  return latest;
}

function clockIso(now) {
  const value = typeof now === "function" ? now() : now;
  return new Date(value == null ? Date.now() : value).toISOString();
}

function touchSession(session, options) {
  if (!session || typeof session !== "object") return session;
  const opts = options || {};
  const stamp = clockIso(opts.now);
  const rev = Number.isSafeInteger(session.rev) && session.rev >= 0 ? session.rev : 0;
  session.rev = rev + 1;
  session.updatedAt = stamp;
  if (opts.activity) session.lastActivityAt = stamp;
  return session;
}

// Public references only. Credentials are owned by the separate connection store.
function bindingReference(value) {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(value) && !SECRET_KEY.test(value) ? value : null;
}

function normalizeConcurrencyMap(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw).filter(([id, limit]) => bindingReference(id) && Number.isInteger(limit) && limit >= 1 && limit <= MAX_CONCURRENT_TASKS));
}

function normalizeSettings(raw, spaces, previousTeams) {
  const src = raw && typeof raw === "object" ? raw : {};
  const out = { ...SETTINGS_DEFAULTS };
  out.piContextPolicy = normalizePiContextPolicy(src.piContextPolicy, { strict: false });
  out.piCachePolicy = normalizePiCachePolicy(src.piCachePolicy);
  // Loading an old invalid configuration must not enable network tools or retain unsafe fields.
  const webWarning = () => ({ code: "WEB_CONFIGURATION_INVALID", message: "联网工具配置无效，已停用；请重新保存有效配置。" });
  try {
    out.webTools = normalizeWebConfiguration(src.webTools);
    out.webToolsWarning = src.webToolsWarning?.code === "WEB_CONFIGURATION_INVALID" ? webWarning() : null;
  } catch {
    out.webTools = normalizeWebConfiguration({ search: { enabled: false }, fetch: { enabled: false } });
    out.webToolsWarning = webWarning();
  }
  out.projectTrash = { enabled: src.projectTrash?.enabled === true, retentionDays: Number.isInteger(src.projectTrash?.retentionDays) && src.projectTrash.retentionDays >= 1 && src.projectTrash.retentionDays <= 3650 ? src.projectTrash.retentionDays : 30 };
  if (src.defaultProject == null || src.defaultProject === "") out.defaultProject = null;
  else out.defaultProject = String(src.defaultProject);
  if (typeof src.defaultEngine === "string" && src.defaultEngine.trim()) {
    out.defaultEngine = src.defaultEngine.trim();
  }
  out.defaultModel = src.defaultModel == null || src.defaultModel === "" ? null : String(src.defaultModel);
  out.defaultEffort = src.defaultEffort == null || src.defaultEffort === "" ? null : String(src.defaultEffort);
  out.executionMode = engineExecutionMode(out.defaultEngine, src.executionMode, "project");
  if (src.sendKey === "ctrl-enter" || src.sendKey === "cmd-enter") out.sendKey = src.sendKey;
  else out.sendKey = "enter";
  if (src.theme === "light" || src.theme === "dark") out.theme = src.theme;
  else out.theme = "system";
  out.intelligentUiMode = normalizeIntelligentUiMode(src.intelligentUiMode);
  const chars = Number(src.contextMaxChars);
  if (Number.isFinite(chars)) {
    out.contextMaxChars = Math.max(1024, Math.min(1_000_000, Math.floor(chars)));
  }
  for (const key of ["maxConcurrentTasks", "maxConcurrentPerEngine"]) {
    const limit = Number(src[key]);
    if (Number.isFinite(limit) && limit > 0) out[key] = Math.max(1, Math.min(MAX_CONCURRENT_TASKS, Math.floor(limit)));
  }
  if (src.subagentMaxConcurrency == null || src.subagentMaxConcurrency === "") {
    out.subagentMaxConcurrency = null;
  } else {
    const subLimit = Number(src.subagentMaxConcurrency);
    if (Number.isFinite(subLimit) && subLimit > 0) out.subagentMaxConcurrency = Math.max(1, Math.min(MAX_CONCURRENT_TASKS, Math.floor(subLimit)));
  }
  for (const key of ["engineConcurrencyLimits", "sourceConcurrencyLimits", "accountConcurrencyLimits"]) out[key] = normalizeConcurrencyMap(src[key]);
  for (const [key, max] of [["piTurnTimeoutMs", 86400000], ["queueTimeoutMs", 86400000], ["idleRuntimeTtlMs", 86400000], ["maxIdleRuntimes", MAX_CONCURRENT_TASKS]]) {
    if (Number.isInteger(src[key]) && src[key] >= 0 && src[key] <= max) out[key] = src[key];
  }
  for (const key of BOOL_SETTINGS) {
    if (typeof src[key] === "boolean") out[key] = src[key];
  }
  if (typeof src.dismissedReleaseTag === "string") {
    const tag = src.dismissedReleaseTag.trim();
    out.dismissedReleaseTag = tag.length <= 40 && /^(?:|v?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9._-]+)?)$/.test(tag) ? tag : "";
  } else {
    out.dismissedReleaseTag = "";
  }
  out.agentOrder = normalizeAgentOrder(src.agentOrder);
  out.agentDefaults = normalizeAgentDefaults(src.agentDefaults);
  out.teams = normalizeTeams(src.teams, spaces, previousTeams);
  if (typeof src.gitignoreExtra === "string") {
    out.gitignoreExtra = src.gitignoreExtra.replace(/\r\n/g, "\n").slice(0, 4000);
  } else {
    out.gitignoreExtra = "";
  }
  return out;
}

function normalizeAgentOrder(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const id = String(item || "").trim();
    if (!id || seen.has(id) || SECRET_KEY.test(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

const PI_SUBAGENT_ROLES = ["explore", "verify", "research", "implement", "worker"];

function normalizePiSubagentProfile(raw) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null;
  if (!src) return null;
  const model = emptyToNull(src.model);
  const effort = emptyToNull(src.effort);
  const sourceConnectionId = model ? bindingReference(src.sourceConnectionId) : null;
  const sourceConnectionRevision = sourceConnectionId && Number.isSafeInteger(src.sourceConnectionRevision) && src.sourceConnectionRevision > 0
    ? src.sourceConnectionRevision : null;
  if (!model && !effort) return null;
  return {
    model: model ? model.slice(0, 120) : null,
    effort: effort ? effort.slice(0, 24) : null,
    sourceConnectionId,
    sourceConnectionRevision,
  };
}

const AUTO_COMPACT_LIMITS = Object.freeze({ min: 1024, max: 2000000 });
const AUTO_COMPACT_RATIO_LIMITS = Object.freeze({ min: 0.1, max: 0.95 });
const AUTO_COMPACT_ENGINES = Object.freeze([
  "codex", "antigravity", "claude", "grok", "gemini", "kimi", "dsh", "copilot", "qwen", "opencode",
]);
const AUTO_COMPACT_DEFAULT_SUGGESTIONS = Object.freeze({
  antigravity: 200000,
  gemini: 200000,
  codex: 150000,
  claude: 150000,
  grok: 150000,
  kimi: 150000,
  dsh: 150000,
  copilot: 150000,
  qwen: 150000,
  opencode: 150000,
});
const AUTO_COMPACT_DEFAULT_RATIOS = Object.freeze({
  antigravity: 0.3,
  gemini: 0.3,
  codex: 0.7,
  claude: 0.7,
  grok: 0.7,
  kimi: 0.7,
  dsh: 0.7,
  copilot: 0.7,
  qwen: 0.7,
  opencode: 0.7,
});
function validAutoCompactTokens(value) {
  return Number.isSafeInteger(value) && value >= AUTO_COMPACT_LIMITS.min && value <= AUTO_COMPACT_LIMITS.max;
}
function validAutoCompactRatio(value) {
  return typeof value === "number" && Number.isFinite(value)
    && value >= AUTO_COMPACT_RATIO_LIMITS.min && value <= AUTO_COMPACT_RATIO_LIMITS.max;
}
function normalizeAutoCompactRatio(value) {
  return validAutoCompactRatio(value) ? Math.round(value * 1000) / 1000 : null;
}
const CODEX_COMPACT_LIMITS = AUTO_COMPACT_LIMITS;
const validCodexCompactTokens = validAutoCompactTokens;

function normalizeAgentDefault(raw, engine) {
  const src = raw && typeof raw === "object" ? raw : {};
  const engineId = String(engine || "").trim();
  let executionMode = engineExecutionMode(engineId, src.executionMode, null);
  const outputStyle = src.outputStyle === "concise" || src.outputStyle === "detailed" ? src.outputStyle : "default";
  const out = {
    model: emptyToNull(src.model),
    sourceConnectionId: bindingReference(src.sourceConnectionId),
    sourceConnectionRevision: bindingReference(src.sourceConnectionId) && Number.isSafeInteger(src.sourceConnectionRevision) && src.sourceConnectionRevision > 0 ? src.sourceConnectionRevision : null,
    accountConnectionId: bindingReference(src.accountConnectionId),
    effort: emptyToNull(src.effort),
    executionMode,
    outputStyle,
    showThoughts: src.showThoughts !== false,
  };
  if (AUTO_COMPACT_ENGINES.includes(engineId)) {
    if (validAutoCompactTokens(src.autoCompactTokens)) {
      out.autoCompactTokens = src.autoCompactTokens;
    } else if (validAutoCompactRatio(src.autoCompactRatio)) {
      out.autoCompactRatio = normalizeAutoCompactRatio(src.autoCompactRatio);
    }
  }
  if (engineId === "pi") {
    const subagentModel = emptyToNull(src.subagentModel);
    const subagentEffort = emptyToNull(src.subagentEffort);
    if (subagentModel) {
      out.subagentModel = subagentModel.slice(0, 120);
      const subSourceId = bindingReference(src.subagentSourceConnectionId) || out.sourceConnectionId;
      out.subagentSourceConnectionId = subSourceId || null;
      out.subagentSourceConnectionRevision = subSourceId && Number.isSafeInteger(src.subagentSourceConnectionRevision) && src.subagentSourceConnectionRevision > 0
        ? src.subagentSourceConnectionRevision : null;
    }
    if (subagentEffort) out.subagentEffort = subagentEffort.slice(0, 24);
    if (src.subagentRoles && typeof src.subagentRoles === "object" && !Array.isArray(src.subagentRoles)) {
      const roles = {};
      for (const role of PI_SUBAGENT_ROLES) {
        const normalized = normalizePiSubagentProfile(src.subagentRoles[role]);
        if (normalized) roles[role] = normalized;
      }
      if (Object.keys(roles).length) out.subagentRoles = roles;
    }
  }
  return out;
}

function normalizeTeams(raw, spaces, previousTeams) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const team of raw.slice(0, MAX_TEAMS)) {
    if (!team || typeof team !== "object") continue;
    const id = String(team.id || "").trim().slice(0, 48);
    if (!id || seen.has(id) || SECRET_KEY.test(id)) continue;
    const previous = previousTeams?.find(item => item.id === id);
    const steps = (Array.isArray(team.steps) ? team.steps : []).slice(0, MAX_TEAM_STEPS).map((step, index) => {
      const src = step && typeof step === "object" ? step : {};
      let memberSpaceId = src.memberSpaceId;
      if (src.memberId && !memberSpaceId) {
        // Older clients save the entire template list without the scope field.
        const prior = previous?.steps[index];
        const savedScopes = new Set(previous?.steps.filter(item => item.memberId === src.memberId && item.memberSpaceId).map(item => item.memberSpaceId));
        memberSpaceId = prior?.memberId === src.memberId ? prior.memberSpaceId : null;
        if (!memberSpaceId && savedScopes.size === 1) memberSpaceId = [...savedScopes][0];
        if (!memberSpaceId) {
          const owners = memberSpaces(spaces, src.memberId);
          if (owners.length === 1) memberSpaceId = owners[0].id;
        }
      }
      return {
        engine: String(src.engine || "").trim().slice(0, 48),
        ...(src.memberId ? { memberId: src.memberId } : {}),
        ...(src.memberId && memberSpaceId ? { memberSpaceId } : {}),
        ...(Object.hasOwn(src, "requirements") ? { requirements: capabilityRequirements(src.requirements) } : {}),
        role: String(src.role || "").trim().slice(0, 24),
        group: typeof src.group === "string" ? src.group.trim().slice(0, 48) || null : null,
        model: src.model == null || src.model === "" ? null : String(src.model).slice(0, 120),
        sourceConnectionId: bindingReference(src.sourceConnectionId),
        sourceConnectionRevision: bindingReference(src.sourceConnectionId) && Number.isSafeInteger(src.sourceConnectionRevision) && src.sourceConnectionRevision > 0 ? src.sourceConnectionRevision : null,
        accountConnectionId: bindingReference(src.accountConnectionId),
        effort: src.effort == null || src.effort === "" ? null : String(src.effort).slice(0, 24),
        executionMode: engineExecutionMode(String(src.engine || "").trim(), src.executionMode, "read-only"),
        instruction: String(src.instruction || "").replace(/\r\n/g, "\n").slice(0, 4000),
      };
    }).filter((step) => step.engine && !SECRET_KEY.test(step.engine));
    if (!steps.length) continue;
    seen.add(id);
    out.push({
      id,
      name: String(team.name || "协作团队").trim().slice(0, 40) || "协作团队",
      desc: String(team.desc || "").trim().slice(0, 200),
      steps,
    });
  }
  return out;
}

function normalizeAgentDefaults(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [id, value] of Object.entries(raw)) {
    const key = String(id || "").trim();
    if (!key || SECRET_KEY.test(key) || value == null) continue;
    out[key] = normalizeAgentDefault(value, key);
  }
  return out;
}

function defaultPrompts() {
  const now = "1970-01-01T00:00:00.000Z";
  const prompts = {
    "p-refactor": {
      id: "p-refactor",
      name: "高内聚代码重构",
      cmd: "/refactor",
      agent: "codex",
      desc: "单一职责拆分长函数，消除重复逻辑，保持 API 兼容",
      vars: ["{selection}", "{file}"],
      prompt: "请针对当前选中的代码片段【{selection}】执行深度重构：\n1. 严格遵循单一职责原则，拆分超过 50 行的长函数；\n2. 消除多重嵌套与硬编码魔数，补充完备的类型标注；\n3. 保持公共 API 的签名与语义严格向下兼容；\n4. 提供重构前后对比与设计决策解释。",
      createdAt: now,
      updatedAt: now,
    },
    "p-concurrency": {
      id: "p-concurrency",
      name: "并发安全审查",
      cmd: "/concurrency",
      agent: "grok",
      desc: "审查竞争条件、锁粒度与防击穿防护",
      vars: ["{file}"],
      prompt: "请对文件【{file}】开展并发与竞态安全审计：\n1. 推导并发读写共享状态时的竞态条件；\n2. 检查互斥锁与读写锁粒度，排查死锁风险；\n3. 审查缓存失效时的防击穿措施；\n4. 给出可落地的加固补丁说明。",
      createdAt: now,
      updatedAt: now,
    },
    "p-test": {
      id: "p-test",
      name: "生成全分支单元测试",
      cmd: "/test",
      agent: "codex",
      desc: "表驱动测试用例，覆盖正常流、边界值与回退",
      vars: ["{selection}"],
      prompt: "为以下核心逻辑【{selection}】编写高覆盖率的单元测试：\n1. 覆盖正常路径、空值、越界与非法参数；\n2. 模拟超时与下游异常回退；\n3. 采用表驱动测试；\n4. 隔离外部网络和持久化依赖。",
      createdAt: now,
      updatedAt: now,
    },
    "p-cli-check": {
      id: "p-cli-check",
      name: "终端环境与依赖自检",
      cmd: "/cli-check",
      agent: "codex",
      desc: "检查本机已安装 Agent CLI 的可用性，不读取密钥",
      vars: ["{env}"],
      prompt: "诊断当前开发环境的 Agent CLI 配置：\n1. 检查 PATH 中 Codex、Grok 等可执行文件是否存在及版本；\n2. 不要读取或打印密钥、token 与环境变量值；\n3. 输出可用性清单和故障排查建议。环境占位：【{env}】。",
      createdAt: now,
      updatedAt: now,
    },
  };
  // Use the same shape on first install as after loading these prompts.
  return Object.fromEntries(Object.entries(prompts).map(([id, row]) => [id, normalizePrompt(row, id)]));
}

function normalizePrompt(raw, idHint) {
  const src = raw && typeof raw === "object" ? raw : {};
  const id = String(src.id || idHint || "").trim();
  if (!id) return null;
  let cmd = String(src.cmd || "").trim();
  if (cmd && !cmd.startsWith("/")) cmd = `/${cmd}`;
  const vars = Array.isArray(src.vars) ? src.vars.map((v) => String(v)).filter(Boolean) : [];
  return {
    id,
    name: String(src.name || cmd || "未命名模板").slice(0, 80),
    cmd,
    agent: src.agent == null || src.agent === "" ? null : String(src.agent),
    desc: String(src.desc || "").slice(0, 240),
    vars,
    prompt: String(src.prompt || ""),
    model: src.model == null || src.model === "" ? null : String(src.model).slice(0, 80),
    createdAt: src.createdAt || null,
    updatedAt: src.updatedAt || null,
  };
}

function emptyToNull(value) {
  if (value == null || value === "") return null;
  return String(value);
}

function isExecutionMode(v) {
  return v === "read-only" || v === "project" || v === "full" || v === "native";
}

// Native is a DSH configuration policy, never an MH sandbox guarantee.
function assertEngineExecutionMode(engine, mode) {
  engine = String(engine || "").trim();
  if (mode == null || mode === "") return;
  if (engine === "dsh" ? mode !== "native" : mode === "native") {
    const err = new Error(engine === "dsh" ? "DSH 仅支持 native 原生策略，由 DSH 配置控制" : "native 原生策略仅适用于 DSH");
    err.statusCode = 400;
    throw err;
  }
}

function engineExecutionMode(engine, mode, fallback) {
  engine = String(engine || "").trim();
  if (engine === "dsh") return "native";
  return isExecutionMode(mode) && mode !== "native" ? mode : fallback;
}

function normalizeProjectDefaults(raw, fallback) {
  const src = raw && typeof raw === "object" ? raw : {};
  const fb = fallback && typeof fallback === "object" ? fallback : {};
  // Missing keys inherit older fields. Explicit null removes the project override.
  const engine = emptyToNull(Object.hasOwn(src, "engine") ? src.engine : fb.defaultEngine || fb.engine);
  const mode = Object.hasOwn(src, "executionMode") ? src.executionMode : fb.executionMode;
  const executionMode = engineExecutionMode(engine, mode, null);
  return {
    engine,
    model: emptyToNull(src.model || fb.defaultModel || fb.model),
    effort: emptyToNull(src.effort || fb.defaultEffort || fb.effort),
    executionMode,
  };
}

function normalizeProject(raw, idHint) {
  const src = raw && typeof raw === "object" ? raw : {};
  return {
    id: String(src.id || idHint || "").trim(),
    path: src.path ? String(src.path) : "",
    ...(typeof src.directoryIdentity === "string" && /^[a-f0-9]{64}$/.test(src.directoryIdentity) ? { directoryIdentity: src.directoryIdentity } : {}),
    label: String(src.label || (src.path ? path.basename(src.path) : "project") || "project").slice(0, 80),
    defaults: normalizeProjectDefaults(src.defaults, src),
    archived: Boolean(src.archived),
    pinned: src.pinned === true,
    section: typeof src.section === "string" ? src.section.trim().slice(0, 80) || null : null,
    nativeArchivedIds: src.nativeArchivedIds && typeof src.nativeArchivedIds === "object" && !Array.isArray(src.nativeArchivedIds) ? Object.fromEntries(Object.entries(src.nativeArchivedIds).filter(([id, at]) => /^nh_[a-f0-9]{64}$/.test(id) && typeof at === "string")) : {},
    trashedAt: typeof src.trashedAt === "string" ? src.trashedAt : null,
    purgedAt: typeof src.purgedAt === "string" ? src.purgedAt : null,
    trash: src.trash && typeof src.trash === "object" ? { previousArchived: src.trash.previousArchived === true, previousPinned: src.trash.previousPinned === true, operationId: typeof src.trash.operationId === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(src.trash.operationId) ? src.trash.operationId : null, sessions: Array.isArray(src.trash.sessions) ? src.trash.sessions.filter(s => s && typeof s.id === "string").map(s => ({ id: s.id, archived: s.archived === true, pinned: s.pinned === true })) : [], blockedReason: typeof src.trash.blockedReason === "string" ? src.trash.blockedReason : null } : null,
    createdAt: src.createdAt || null,
    updatedAt: src.updatedAt || null,
  };
}

function publicConnection(raw, idHint) {
  const src = raw && typeof raw === "object" ? raw : {};
  const id = String(src.id || idHint || "").trim();
  const protocol = src.protocol === "acp" || src.protocol === "codex" ? src.protocol : (id === "grok" ? "acp" : "codex");
  const args = Array.isArray(src.args) ? src.args.map((a) => String(a)) : (src.args == null ? null : null);
  const command = src.command == null || src.command === "" ? null : String(src.command);
  const out = {
    id,
    name: String(src.name || id || "custom").slice(0, 80),
    protocol: id === "codex" ? "codex" : id === "grok" ? "acp" : id === "pi" ? "pi-sdk" : protocol,
    command: id === "pi" ? null : command,
    args: id === "pi" ? null : args,
    enabled: src.enabled !== false,
  };
  // Explicit ACP sidecar bindings are execution identity, just like command/args.
  // Keep them through restart instead of letting discovery choose another wire.
  if (id !== "pi" && (Object.prototype.hasOwnProperty.call(src, "acpCommand") || Object.prototype.hasOwnProperty.call(src, "acpArgs"))) {
    out.acpCommand = src.acpCommand == null || src.acpCommand === "" ? null : String(src.acpCommand);
    out.acpArgs = Array.isArray(src.acpArgs) ? src.acpArgs.map(arg => String(arg)) : null;
  }
  return out;
}

function normalizeConnections(raw) {
  const base = defaultConnections();
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const [id, conn] of Object.entries({ ...base, ...src })) {
    if (!id || SECRET_KEY.test(id)) continue;
    const cleaned = publicConnection(conn, id);
    if (!cleaned.id) continue;
    out[cleaned.id] = cleaned;
  }
  if (!out.codex) out.codex = defaultConnections().codex;
  if (!out.grok) out.grok = defaultConnections().grok;
  return out;
}

function asDict(raw) {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
}

function restartFinishAt(session, msg, task, now) {
  const nowMs = Date.parse(now);
  const startIso = uiStamp(msg?.startedAt) || uiStamp(task?.startedAt) || uiStamp(msg?.createdAt) || uiStamp(task?.createdAt);
  const startMs = startIso ? Date.parse(startIso) : null;
  let best = null, bestMs = -Infinity;
  for (const raw of [
    msg?.finishedAt, task?.finishedAt,
    session?.updatedAt, session?.lastActivityAt,
    task?.updatedAt, msg?.startedAt, msg?.createdAt, task?.startedAt, task?.createdAt,
  ]) {
    const stamp = uiStamp(raw);
    if (!stamp) continue;
    const ms = Date.parse(stamp);
    if (!Number.isFinite(ms)) continue;
    if (Number.isFinite(nowMs) && ms > nowMs) continue;
    if (startMs != null && ms < startMs) continue;
    if (ms > bestMs) { bestMs = ms; best = stamp; }
  }
  return best;
}

function isLaneMirror(state, parent, msg) {
  if (!msg?.laneSessionId || msg.laneSessionId === parent.id) return false;
  const lane = state.sessions[msg.laneSessionId];
  return lane?.parentSessionId === parent.id && parent.groupLanes?.[msg.memberId] === lane.id &&
    state.tasks?.[msg.taskId]?.sessionId === lane.id;
}

function couldBeUnstartedPlaceholder(msg) {
  // Older turns may lack startedAt and turnId. A real approval or tool
  // rules out a queue placeholder, even on a second recovery pass.
  return msg?.role === "agent" && !msg.startedAt && !msg.laneMessageId && !msg.turnId && !msg.nativeRun
    && !msg.approvals?.length && !msg.execution?.items?.length;
}

function isUnstartedQueuedPlaceholder(state, msg) {
  if (!couldBeUnstartedPlaceholder(msg)) return false;
  const task = msg.taskId && state.tasks ? state.tasks[msg.taskId] : null;
  return msg.deliveryState === "queued"
    || msg.deliveryState === "not_delivered"
    || task?.status === "queued"
    || (task?.status === "paused" && !task.startedAt);
}

function isCorruptedUnstartedPlaceholder(msg) {
  return Boolean(
    couldBeUnstartedPlaceholder(msg) && msg.laneSessionId
    && msg.status === "interrupted"
    && (msg.executionEnded === null || msg.nativeExecutionEvidence?.state === "unverified_after_restart")
  );
}

function interruptBusySessions(state, options) {
  const now = clockIso(options && options.now);
  for (const session of Object.values(state.sessions)) {
    if (!session || typeof session !== "object") continue;
    migrateSession(session, { compact: false });
    let changed = false;
    const wasBusy = Boolean(session.busy);
    const hadStopLock = session.stopState != null || session.stopError != null;
    // Older snapshots could attribute a child's (even queued) mirror to an
    // unrelated process on the parent. Only the actual lane owns that turn.
    const prior = session.unverifiedRestartRecovery;
    if (prior?.messageId && !prior.workflowTaskId && isLaneMirror(state, session,
        session.messages?.find(m => m?.role === "agent" && m.id === prior.messageId))) {
      delete session.unverifiedRestartRecovery;
      changed = true;
    }
    if (wasBusy) {
      session.busy = false;
      changed = true;
    }
    // 服务冷启动/重启时，释放调度槽位以免阻塞无关会话，同时单独记录原生执行的真实核实证据状态。
    for (const msg of Array.isArray(session.messages) ? session.messages : []) {
      if (!msg) continue;
      const unstartedPlaceholder = isUnstartedQueuedPlaceholder(state, msg);
      const corruptedPlaceholder = isCorruptedUnstartedPlaceholder(msg);
      if ((unstartedPlaceholder && (msg.status === "streaming" || msg.status === "stopping" || msg.executionEnded === null || msg.nativeExecutionEvidence?.state === "unverified_after_restart"))
          || corruptedPlaceholder) {
        msg.status = "interrupted";
        if (unstartedPlaceholder || msg.deliveryState === "queued" || msg.deliveryState === "unknown") {
          msg.deliveryState = "not_delivered";
        }
        msg.executionEnded = true;
        msg.error = msg.error || "服务已重启，排队任务未执行";
        if (msg.errorInfo && typeof msg.errorInfo === "object") {
          msg.errorInfo = { ...msg.errorInfo, executionEnded: true };
        }
        delete msg.nativeExecutionEvidence;
        msg.executionEndConfirmation = {
          by: "restart",
          verified: true,
          processTreeChecked: true,
          at: now,
          note: "排队任务尚未开始执行，可直接续办",
        };
        if (session.unverifiedRestartRecovery && !session.unverifiedRestartRecovery.workflowTaskId
            && session.unverifiedRestartRecovery.messageId === msg.id) {
          delete session.unverifiedRestartRecovery;
        }
        changed = true;
      } else if ((wasBusy || hadStopLock) && msg.role === "agent" && (msg.status === "streaming" || msg.status === "stopping")) {
        const wasVerified = Boolean(msg.executionEndConfirmation && msg.executionEndConfirmation.by
          && msg.executionEndConfirmation.by !== "restart" && msg.executionEndConfirmation.verified !== false);
        const isInProcessPi = (msg.nativeRun?.protocol === "pi-sdk") || (!msg.nativeRun && (msg.engine || session.engine) === "pi");
        const verified = wasVerified || isInProcessPi;
        msg.status = "interrupted";
        msg.error = msg.error || "服务已重启，任务未完成";
        msg.executionEnded = true;
        if (msg.errorInfo && typeof msg.errorInfo === "object") {
          msg.errorInfo = { ...msg.errorInfo, executionEnded: true };
        }
        msg.nativeExecutionEvidence = {
          state: verified ? "verified_on_restart" : "unverified_after_restart",
          verified,
          processTreeChecked: verified,
          by: "restart",
          at: now,
          engine: msg.nativeRun?.engine || msg.engine || session.engine || null,
          nativeId: msg.nativeRun?.nativeId || session.nativeId || null,
          turnId: msg.turnId || msg.nativeRun?.turnId || null,
          project: msg.nativeRun?.project || session.project || null,
        };
        msg.executionEndConfirmation = {
          by: "restart",
          verified,
          processTreeChecked: verified,
          at: now,
          note: verified ? "服务已重启，上一轮已自动结束" : "服务已重启，已释放调度占用；旧原生进程退出未经进程树核实",
        };
        if (!verified && !isLaneMirror(state, session, msg)) {
          session.unverifiedRestartRecovery = { ...msg.nativeExecutionEvidence, messageId: msg.id };
        }
        const endAt = restartFinishAt(session, msg, null, now);
        if (endAt && !msg.finishedAt) msg.finishedAt = endAt;
        changed = true;
      } else if (hadStopLock && msg.role === "agent" && (msg.status === "interrupted" || msg.status === "failed") && msg.executionEnded === null) {
        const wasVerified = Boolean(msg.executionEndConfirmation && msg.executionEndConfirmation.by
          && msg.executionEndConfirmation.by !== "restart" && msg.executionEndConfirmation.verified !== false);
        const isInProcessPi = (msg.nativeRun?.protocol === "pi-sdk") || (!msg.nativeRun && (msg.engine || session.engine) === "pi");
        const verified = wasVerified || isInProcessPi;
        msg.executionEnded = true;
        if (msg.errorInfo && typeof msg.errorInfo === "object") {
          msg.errorInfo = { ...msg.errorInfo, executionEnded: true };
        }
        msg.nativeExecutionEvidence = {
          state: verified ? "verified_on_restart" : "unverified_after_restart",
          verified,
          processTreeChecked: verified,
          by: "restart",
          at: now,
          engine: msg.nativeRun?.engine || msg.engine || session.engine || null,
          nativeId: msg.nativeRun?.nativeId || session.nativeId || null,
          turnId: msg.turnId || msg.nativeRun?.turnId || null,
          project: msg.nativeRun?.project || session.project || null,
        };
        if (!msg.executionEndConfirmation) {
          msg.executionEndConfirmation = {
            by: "restart",
            verified,
            processTreeChecked: verified,
            at: now,
            note: verified ? "服务已重启，上一轮已自动结束" : "服务已重启，已释放调度占用；旧原生进程退出未经进程树核实",
          };
        }
        if (!verified && !isLaneMirror(state, session, msg)) {
          session.unverifiedRestartRecovery = { ...msg.nativeExecutionEvidence, messageId: msg.id };
        }
        const endAt = restartFinishAt(session, msg, null, now);
        if (endAt && !msg.finishedAt) msg.finishedAt = endAt;
        changed = true;
      }
      for (const input of Array.isArray(msg.interactionRequests) ? msg.interactionRequests : []) {
        if (!input || input.status !== "pending") continue;
        input.status = "expired";
        input.decisionReason = "restart";
        changed = true;
      }
      for (const input of Array.isArray(msg.userInputs) ? msg.userInputs : []) {
        if (!input || input.status !== "pending") continue;
        input.status = "expired";
        input.decisionReason = "restart";
        changed = true;
      }
      for (const approval of Array.isArray(msg.approvals) ? msg.approvals : []) {
        if (!approval || typeof approval !== "object") continue;
        // 先迁移历史决定，再补重启失效；流式消息上的历史审批也需要迁移。
        if (!Object.prototype.hasOwnProperty.call(approval, "decisionReason") && approval.decidedBy &&
            ["user", "stop", "turn-ended", "restart"].includes(approval.reason)) {
          approval.decisionReason = approval.reason;
          approval.reason = "";
          changed = true;
        }
        if (msg.status === "streaming" || msg.status === "stopping" || approval.status !== "pending") continue;
        approval.status = "expired";
        approval.decidedBy = "system";
        approval.decisionReason = "restart";
        changed = true;
      }
    }
    if (wasBusy || hadStopLock) {
      if (session.stopState !== null || session.stopError !== null) changed = true;
      session.stopState = null;
      session.stopError = null;
    }
    if (!Array.isArray(session.draftAttachments)) session.draftAttachments = [];
    compactPersistedSession(session);
    if (changed) session.rev += 1;
  }
}

function interruptOpenWork(state, options) {
  const now = clockIso(options && options.now);
  const taskReply = (messages, task) => messages.find(m => m?.role === "agent" && (task.responseMessageId
    ? m.id === task.responseMessageId && (!m.taskId || m.taskId === task.id) : m.taskId === task.id));
  for (const task of Object.values(state.tasks || {})) {
    if (!task || typeof task !== "object") continue;
    const session = state.sessions && task.sessionId ? state.sessions[task.sessionId] : null;
    const messages = Array.isArray(session?.messages) ? session.messages : [];
    if (!["running", "starting", "stopping", "interrupted", "paused", "failed", "queued"].includes(task.status)) continue;
    const msg = task.status !== "queued" && taskReply(messages, task);
    if (task.status === "running" || task.status === "starting" || task.status === "stopping") {
      task.status = "interrupted";
      task.error = task.error || "服务已重启，任务未完成";
      task.executionEnded = true;
      task.queueReason = null;
      if (task.errorInfo && typeof task.errorInfo === "object") {
        task.errorInfo = { ...task.errorInfo, executionEnded: true };
      }
      if (msg?.nativeExecutionEvidence) {
        task.nativeExecutionEvidence = { ...msg.nativeExecutionEvidence };
      } else if (task.startedAt) {
        const eng = task.engine || task.input?.engine || session?.engine || null;
        const verified = eng === "pi";
        task.nativeExecutionEvidence = {
          state: verified ? "verified_on_restart" : "unverified_after_restart",
          verified,
          processTreeChecked: verified,
          by: "restart",
          at: now,
          engine: eng,
          nativeId: task.nativeId || null,
          project: session?.project || null,
        };
      }
      task.finishedAt = task.finishedAt || (msg && msg.finishedAt) || restartFinishAt(session, msg, task, now) || now;
    } else if ((task.status === "interrupted" || task.status === "failed" || task.status === "paused") && task.executionEnded === null) {
      task.executionEnded = true;
      task.queueReason = null;
      if (task.errorInfo && typeof task.errorInfo === "object") {
        task.errorInfo = { ...task.errorInfo, executionEnded: true };
      }
      if (msg?.nativeExecutionEvidence) {
        task.nativeExecutionEvidence = { ...msg.nativeExecutionEvidence };
      }
      if (!task.finishedAt && msg && msg.finishedAt) task.finishedAt = msg.finishedAt;
    } else if (task.status === "queued") {
      task.status = "paused";
      task.error = task.error || "服务已重启，排队任务未执行";
      task.pausedReason = task.pausedReason || "restart";
      task.queueReason = null;
    }
  }
  for (const wf of Object.values(state.workflows || {})) {
    if (!wf || typeof wf !== "object") continue;
    if (wf.status === "running") {
      wf.status = "paused";
      wf.error = wf.error || "服务已重启，工作流已暂停";
      wf.updatedAt = now;
    }
    /* 重启后不存在执行中的任务：排队/执行中的步骤改为 paused，才能继续、修改或跳过 */
    for (const step of Array.isArray(wf.steps) ? wf.steps : []) {
      if (!step || typeof step !== "object") continue;
      if (step.status === "queued" || step.status === "running") {
        const task = step.taskId && state.tasks ? state.tasks[step.taskId] : null;
        step.status = "paused";
        step.error = step.error || (task && task.error) || "服务已重启，步骤未完成";
      }
      // Dropping a local scheduler slot cannot prove that a remote work turn
      // ended. Keep this exact workflow attempt behind the normal confirmation
      // action, without holding capacity for unrelated conversations.
      const task = state.tasks?.[step.taskId];
      if (wf.status !== "paused" || !task || task.workflowId !== wf.id || task.sessionId !== (step.sessionId || wf.sessionId)
        || !task.startedAt || task.resumedBy
        || !["interrupted", "failed", "paused"].includes(task.status)
        || task.nativeExecutionEvidence?.state !== "unverified_after_restart"
        || task.executionEndConfirmation?.by) continue;
      const session = state.sessions[task.sessionId];
      if (!session) continue;
      const reply = taskReply(session.messages || [], task);
      if (reply?.executionEndConfirmation?.by && (reply.executionEndConfirmation.by !== "restart" || reply.executionEndConfirmation.verified === true)) continue;
      task.executionEnded = null;
      if (task.errorInfo) task.errorInfo.executionEnded = null;
      if (reply) {
        reply.executionEnded = null;
        if (reply.errorInfo) reply.errorInfo.executionEnded = null;
      }
      session.stopState = "unconfirmed";
      session.unverifiedRestartRecovery = { ...task.nativeExecutionEvidence, messageId: reply?.id || null, workflowTaskId: task.id };
    }
  }
  for (const session of Object.values(state.sessions || {})) {
    if (!session || typeof session !== "object") continue;
    let changed = false;
    if (session.groupChat && session.groupChat.status === "active") {
      session.groupChat = {
        ...session.groupChat,
        status: "interrupted",
        activeTaskIds: [],
        pending: [],
        updatedAt: now,
      };
      changed = true;
    }
    if (session.groupConcurrentRounds && typeof session.groupConcurrentRounds === "object") {
      let roundsChanged = false;
      const nextRounds = {};
      for (const [roundId, round] of Object.entries(session.groupConcurrentRounds)) {
        if (round && round.status === "active") {
          nextRounds[roundId] = { ...round, status: "interrupted", activeTaskIds: [], pending: [], updatedAt: now };
          roundsChanged = true;
        } else {
          nextRounds[roundId] = round;
        }
      }
      if (roundsChanged) {
        session.groupConcurrentRounds = nextRounds;
        changed = true;
      }
    }
    for (const msg of Array.isArray(session.messages) ? session.messages : []) {
      if (!msg || msg.role !== "fanout") continue;
      for (const child of Array.isArray(msg.children) ? msg.children : []) {
        if (child && ["queued", "running", "stopping"].includes(child.status)) {
          child.status = "paused";
          changed = true;
        }
      }
    }
    if (changed) session.rev += 1;
  }
}

function migrateState(parsed, options, dataDir) {
  const state = emptyState();
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return state;
  state.version = 1;
  state.ui = normalizeUi(parsed.ui);
  state.order = Array.isArray(parsed.order) ? parsed.order : [];
  state.sessions = asDict(parsed.sessions);
  restoreColdSessions(state.sessions, dataDir, { prefixesOnly: true });
  restoreExecutionSnapshots(state.sessions);
  state.spaces = migrateSpaces(parsed.spaces);
  state.settings = normalizeSettings(parsed.settings, state.spaces);
  const rawMigrations = parsed.migrations && typeof parsed.migrations === "object" && !Array.isArray(parsed.migrations) ? parsed.migrations : {};
  state.migrations = { ...rawMigrations, idleRuntimeDefaultV2: true };
  if (rawMigrations.idleRuntimeDefaultV2 !== true
    && state.settings.idleRuntimeTtlMs === 60000
    && state.settings.maxIdleRuntimes === 2) {
    // Keep the historical V2 migration independent of new-install defaults.
    state.settings.idleRuntimeTtlMs = 600000;
    state.settings.maxIdleRuntimes = 4;
  }
  // 2026-11-01 个人只读迁移契约：持久化旧个人只读设置与偏好在冷启动加载时有效迁移为 project，
  // 保留 full、DSH native、团队空间与受控只读子代理及已开始的原生尝试。
  if (state.settings.defaultEngine !== "dsh" && state.settings.executionMode === "read-only") {
    state.settings.executionMode = "project";
  }
  for (const [eng, ad] of Object.entries(state.settings.agentDefaults || {})) {
    if (eng !== "dsh" && ad && ad.executionMode === "read-only") ad.executionMode = "project";
  }
  state.connections = normalizeConnections(parsed.connections);
  const detachedTeamSessionIds = new Set();
  for (const session of Object.values(state.sessions)) {
    if (!session || typeof session !== "object") continue;
    const rawSpaceId = typeof session.spaceId === "string" && session.spaceId.trim() ? session.spaceId.trim() : null;
    if (!rawSpaceId || !Object.prototype.hasOwnProperty.call(state.spaces, rawSpaceId)) {
      if (rawSpaceId) detachedTeamSessionIds.add(session.id);
      session.spaceId = null;
      session.memberId = null;
    } else if (!state.spaces[rawSpaceId].members.some(member => member.id === session.memberId)) {
      session.memberId = null;
    }
    const isPersonalSession = !session.spaceId && !detachedTeamSessionIds.has(session.id) && !session.managedOrigin && !session.workflowId;
    if (isPersonalSession) {
      if (session.engine !== "dsh" && session.executionMode === "read-only") {
        session.executionMode = "project";
      }
      if (session.enginePrefs && typeof session.enginePrefs === "object") {
        for (const [eng, pref] of Object.entries(session.enginePrefs)) {
          if (eng !== "dsh" && pref && typeof pref === "object" && pref.executionMode === "read-only") {
            pref.executionMode = "project";
          }
        }
      }
      if (session.piBinding && typeof session.piBinding === "object" && session.piBinding.executionMode === "read-only") {
        session.piBinding.executionMode = "project";
      }
    }
  }
  state.projects = {};
  for (const [id, raw] of Object.entries(asDict(parsed.projects))) {
    const project = normalizeProject(raw, id);
    if (project.id) {
      if (project.defaults && project.defaults.engine !== "dsh" && project.defaults.executionMode === "read-only") {
        project.defaults.executionMode = "project";
      }
      state.projects[project.id] = project;
    }
  }
  state.tasks = asDict(parsed.tasks);
  const restart = parsed.restartRecovery;
  if (restart?.version === 1 && restart.committed === true && Array.isArray(restart.entries)) {
    const entries = restart.entries.filter(entry => typeof entry?.id === "string" && typeof entry.sessionId === "string"
      && typeof entry.queued === "boolean" && typeof entry.executionMode === "string"
      && Object.hasOwn(state.tasks, entry.id) && Object.hasOwn(state.sessions, entry.sessionId));
    if (entries.length) state.restartRecovery = { version: 1, committed: true, entries };
  }
  const latestCompletion = new Map();
  const restartIds = new Set(state.restartRecovery?.entries.map(entry => entry.id));
  const restartSessionIds = new Set(state.restartRecovery?.entries.map(entry => entry.sessionId));
  const bootAutoRecover = [];
  const bootBlockedSessions = new Set();
  const sessionHasPendingPrompt = (session) => {
    if (!Array.isArray(session?.messages)) return false;
    for (const m of session.messages) {
      if (!m || typeof m !== "object") continue;
      if (Array.isArray(m.approvals) && m.approvals.some(a => a?.status === "pending")) return true;
      if (Array.isArray(m.userInputs) && m.userInputs.some(u => u?.status === "pending")) return true;
      if (Array.isArray(m.interactionRequests) && m.interactionRequests.some(r => r?.status === "pending")) return true;
    }
    return false;
  };
  const liveForBoot = Object.values(state.tasks).filter(task =>
    task && typeof task === "object" && ["running", "starting", "stopping", "queued"].includes(task.status));
  liveForBoot.sort((a, b) => Number(a.status === "queued") - Number(b.status === "queued") || byQueueRank(a, b));
  for (const task of liveForBoot) {
    if (!task.sessionId || restartSessionIds.has(task.sessionId)) continue;
    if (bootBlockedSessions.has(task.sessionId)) continue;
    const session = state.sessions[task.sessionId];
    const unsentTeamProposal = task.status === "queued"
      && task.input?.command?.type === "team-proposal"
      && Boolean(task.commandPlan)
      && !task.startedAt && !task.attemptId;
    const frozenSpaceId = task.input?.spaceId || task.spaceId || null;
    const belongsToTeam = Boolean(
      session?.spaceId || detachedTeamSessionIds.has(task.sessionId) || frozenSpaceId
      || task.memberId || task.memberSnapshot
      || task.input?.memberId || task.input?.memberSnapshot
    );
    const legacyPersonalReadOnly = !belongsToTeam && task.input?.engine !== "dsh" && task.input?.executionMode === "read-only";
    const teamDeleted = Boolean((frozenSpaceId && !state.spaces?.[frozenSpaceId]) || (belongsToTeam && !session?.spaceId));
    const excluded = !session
      || !task.input || typeof task.input !== "object"
      || typeof task.input.executionMode !== "string"
      || task.stopRequested || task.status === "stopping" || task.revertedAt || task.resumedBy || task.failureKind === "cancelled"
      || task.workflowId || session.workflowId || session.managedOrigin
      || task.handoff || (task.input.command && !unsentTeamProposal)
      || Boolean(task.restartBlockedReason)
      || task.executionPhase === "waiting-for-user" || task.executionPhase === "waiting-for-children" || task.executionPhase === "unconfirmed"
      || session.stopState === "unconfirmed" || session.stopState === "stopping"
      || steerBlocked(task) || steerBlocked(session)
      || sessionHasPendingPrompt(session)
      || teamDeleted
      || legacyPersonalReadOnly;
    if (excluded) {
      bootBlockedSessions.add(task.sessionId);
      continue;
    }
    bootAutoRecover.push({
      id: task.id,
      sessionId: task.sessionId,
      executionMode: task.input.executionMode,
      queued: task.status === "queued",
      fromCrash: true,
      ...(Number.isSafeInteger(task.pid) && task.pid > 0 ? { pid: task.pid } : {}),
    });
  }
  for (const task of Object.values(state.tasks)) {
    if (!task || typeof task !== "object") continue;
    if (task.status === "failed" && (task.errorInfo?.abortSource === "response_no_content" || task.errorInfo?.category === "timeout")) {
      if (!task.errorCode || task.errorCode === "UNKNOWN") task.errorCode = "TIMEOUT";
    }
    const session = state.sessions[task.sessionId];
    if (!session || typeof session !== "object") continue;
    // 仅迁移真正未开始的个人待发任务；保留团队/已删团队归属、工作流/审查步骤以及已执行或已完成的历史记录。
    const taskBelongsToTeam = Boolean(
      session.spaceId
      || detachedTeamSessionIds.has(session.id)
      || task.spaceId
      || task.memberId
      || task.memberSnapshot
      || (task.input && (task.input.spaceId || task.input.memberId || task.input.memberSnapshot))
    );
    const taskUnstartedPending = ["queued", "paused"].includes(task.status)
      && !task.startedAt
      && !task.finishedAt
      && !task.responseMessageId
      && !task.attemptId;
    if (taskUnstartedPending && !restartIds.has(task.id) && !taskBelongsToTeam && !task.workflowId && !session.workflowId && !session.managedOrigin
      && task.input && typeof task.input === "object"
      && task.input.engine !== "dsh" && task.input.executionMode === "read-only") {
      task.input.executionMode = "project";
    }
    // 使用原始记录里的完成时间；不要把重启恢复时补的时间当作历史活动。
    const stamp = uiStamp(task.finishedAt);
    const previous = latestCompletion.get(session);
    if (stamp && (!previous || Date.parse(stamp) > Date.parse(previous))) latestCompletion.set(session, stamp);
  }
  // Scan each history at most once. Seed missing legacy activity here so that
  // migrateSession need not scan it again. Explicit null and ties stay intact.
  for (const [session, stamp] of latestCompletion) {
    const prior = latestActivityStamp(session.messages, session.lastActivityAt);
    if (!prior || Date.parse(stamp) > Date.parse(prior)) session.lastActivityAt = stamp;
    else if (session.lastActivityAt === undefined) session.lastActivityAt = prior;
  }
  state.workflows = asDict(parsed.workflows);
  state.artifacts = asDict(parsed.artifacts);
  state.schedules = asDict(parsed.schedules);
  state.prompts = {};
  if (!parsed.prompts) {
    state.prompts = defaultPrompts();
  } else {
    for (const [id, raw] of Object.entries(asDict(parsed.prompts))) {
      const prompt = normalizePrompt(raw, id);
      if (prompt && prompt.id) state.prompts[prompt.id] = prompt;
    }
  }
  interruptBusySessions(state, options);
  interruptOpenWork(state, options);
  // Explain orphaned legacy attempts, but never infer permission to replay
  // them from an interrupted marker or a half-written shutdown intention.
  const uncommitted = new Set(restart?.committed !== true && Array.isArray(restart?.entries)
    ? restart.entries.map(entry => entry?.id) : []);
  for (const task of Object.values(state.tasks)) {
    if (!task || task.resumedBy || task.restartBlockedReason || restartIds.has(task.id)) continue;
    if (task.status !== "interrupted" &&
        !(task.status === "paused" && ["restart", "shutdown"].includes(task.pausedReason))) continue;
    if (task.stopRequested) task.restartBlockedReason = "RESTART_STOP_REQUESTED";
    else if (task.workflowId) task.restartBlockedReason = "RESTART_MANAGED_TASK";
    else if (task.nativeExecutionEvidence?.verified === false || task.executionEnded !== true && task.startedAt) {
      task.restartBlockedReason = "PROCESS_EXIT_UNVERIFIED";
    } else task.restartBlockedReason = uncommitted.has(task.id) ? "RESTART_NOT_COMMITTED" : "RESTART_INTENT_MISSING";
  }
  // All restart-sensitive work stays inline. Install the lazy fields after
  // migration so that recovering one task never opens unrelated histories.
  restoreColdSessions(state.sessions, dataDir);
  if (bootAutoRecover.length) {
    Object.defineProperty(state, "_bootAutoRecover", {
      value: bootAutoRecover,
      enumerable: false,
      writable: true,
      configurable: true,
    });
  }
  return state;
}

function readJsonFile(file) {
  // An inaccessible snapshot is not an absent or malformed one. In particular
  // never give a stale backup permission to replace a temporarily locked main.
  let raw;
  try { raw = retryTransientFsSync(() => fs.readFileSync(file, "utf8")); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SyntaxError("状态 JSON 不是对象");
  }
  return parsed;
}

function damagedError(err) {
  const e = new Error("状态文件已损坏，未覆盖历史");
  e.statusCode = 500;
  e.cause = err;
  return e;
}

// `health.mainGood` reports whether state.json itself parsed. Only a file that
// is known to be intact may later be rotated into last-good.
function loadState(dataDir, options, health) {
  ensureDir(dataDir);
  const file = fileOf(dataDir);
  const bak = lastGoodOf(dataDir);
  let invalidMain;
  try {
    const parsed = readJsonFile(file);
    if (parsed) {
      const state = migrateState(parsed, options, dataDir);
      if (health) health.mainGood = true;
      return state;
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    invalidMain = error;
  }
  try {
    const parsed = readJsonFile(bak);
    if (parsed) {
      const recovered = migrateState(parsed, options, dataDir);
      // Backup snapshots can predate an already-dispatched continuation.
      for (const entry of recovered.restartRecovery?.entries || []) {
        const task = recovered.tasks[entry.id];
        if (task && !task.resumedBy && task.status !== "completed") task.restartBlockedReason = "RESTART_BACKUP_SNAPSHOT";
      }
      for (const entry of recovered._bootAutoRecover || []) {
        const task = recovered.tasks[entry.id];
        if (task && !task.resumedBy && task.status !== "completed") task.restartBlockedReason = "RESTART_BACKUP_SNAPSHOT";
      }
      delete recovered.restartRecovery;
      delete recovered._bootAutoRecover;
      if (health && invalidMain) health.mainRejected = true;
      return recovered;
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw damagedError(error);
  }
  if (invalidMain) throw damagedError(invalidMain);
  return emptyState();
}

// Startup hooks can change nested state without bumping any revision. Compare the
// final projected bytes, including cold references, before skipping a commit.
function matchesMain(file, parts) {
  const size = parts.reduce((sum, part) => sum + part.length, 0);
  const stat = retryTransientFsSync(() => fs.statSync(file, { throwIfNoEntry: false }));
  if (!stat || stat.size !== size) return false;
  const disk = retryTransientFsSync(() => fs.readFileSync(file));
  if (disk.length !== size) return false;
  let offset = 0;
  for (const part of parts) {
    if (!disk.subarray(offset, offset + part.length).equals(part)) return false;
    offset += part.length;
  }
  return true;
}

function createStore(dataDir, options) {
  const opts = options || {};
  // Ownership precedes loadState, including its migration/recovery path.
  const ownership = acquireDataOwnership(dataDir);
  dataDir = ownership.dataDir;
  const loadHealth = { mainGood: false, mainRejected: false };
  let state;
  try { state = loadState(dataDir, opts, loadHealth); }
  catch (error) { try { ownership.release(); } catch (cleanupError) { error.cleanupCode = cleanupError.code; } throw error; }
  let mainGood = loadHealth.mainGood, mainRejected = Boolean(loadHealth.mainRejected), pendingDeletion = false;
  let status = opts.deferWrites ? "initializing" : "healthy", lastError = null;
  const io = opts.persistenceFs || fs;
  const snapshotView = createExecutionSnapshot();
  const bodies = createColdStorage(dataDir, io, state);
  const pendingRemoval = new Set();
  // Resolve lane mirrors only within a single file. No hot reply may point
  // at an execution item that lives in a different session's cold body.
  const project = tag => snapshotView(bodies.project(state, clockIso(opts.now), tag));
  let snapshotEpoch = 0, stageSeq = 0, deferredTask = null, deferredDirty = false, deferredClosed = false;
  const workerStager = !opts.snapshotStager && !opts.persistenceFs
    ? createWorkerSnapshotStager({ incrementalCache: Boolean(opts.incrementalDeferredSnapshot) })
    : null;
  const syncSerializer = !opts.persistenceFs && opts.incrementalSyncSnapshot !== false
    ? createIncrementalStateSerializer()
    : null;
  const stageSnapshot = opts.snapshotStager || (opts.persistenceFs
    ? args => Promise.resolve().then(() => stagedJson(args.file, args.state, io, args.tag))
    : workerStager.stage);
  const messageFor = code => ({ STORE_CLOSED: "该数据写入实例已关闭", STORE_WRITES_DISCARDED: "启动失败实例已放弃写入，不能保存旧状态",
    STORE_NOT_READY: "数据目录尚未完成启动激活", STORE_OWNERSHIP_LOST: "数据目录所有权已失效，已阻止写入",
    STORE_DURABILITY_FAILED: "本地状态保存失败，已暂停接受新操作；请修复存储后明确重试保存" }[code]);
  function failure(code, cause) {
    const error = Object.assign(new Error(messageFor(code) || "本地状态不可写"), { code, statusCode: code === "STORE_DURABILITY_FAILED" ? 503 : 409 });
    if (cause) error.cause = cause;
    return error;
  }
  function assertOwnership() {
    if (status === "closed") throw failure("STORE_CLOSED");
    try { ownership.assertCurrent(); }
    catch (error) { status = "ownership-lost"; lastError = { code: "STORE_OWNERSHIP_LOST", operation: "ownership", at: new Date().toISOString() }; throw failure("STORE_OWNERSHIP_LOST", error); }
  }
  function assertWritable() {
    assertOwnership();
    if (status === "discarded") throw failure("STORE_WRITES_DISCARDED");
    if (status === "initializing") throw failure("STORE_NOT_READY");
    if (status === "failed") throw failure("STORE_DURABILITY_FAILED");
  }
  function write(operation, deletion = false) {
    // Control/deletion/retry snapshots have priority over every older stream
    // preparation, including one whose worker has already completed its file.
    snapshotEpoch++; deferredDirty = false;
    if (deletion || operation === "retry") {
      if (syncSerializer) syncSerializer.clear();
      if (workerStager) workerStager.clearCache();
    }
    assertOwnership();
    const known = mainGood; mainGood = false;
    if (deletion) pendingDeletion = true;
    const tag = `${ownership.tag}-${operation}-${++stageSeq}`;
    try {
      const snapshot = project(tag);
      const parts = !deletion && syncSerializer && io === fs && operation !== "retry"
        ? syncSerializer.serializeToParts(snapshot) : null;
      if (operation === "activate" && known && !mainRejected &&
          matchesMain(fileOf(dataDir), parts || [Buffer.from(JSON.stringify(snapshot)), Buffer.from("\n")])) {
        // No rotation took place. The previous backup still owns its cold bodies.
        mainGood = true;
        status = "healthy";
        return { persisted: true, unchanged: true };
      }
      const holdBackup = !deletion && !bodies.canRotate();
      const rotateMode = holdBackup || mainRejected ? "rejected" : known;
      if (deletion) { atomicJson(lastGoodOf(dataDir), snapshot, io, tag); atomicJson(fileOf(dataDir), snapshot, io, tag); }
      else if (parts) saveSnapshotParts(dataDir, parts, rotateMode, io, tag);
      else saveSnapshot(dataDir, snapshot, rotateMode, io, tag);
      bodies.committed(snapshot, deletion ? pendingRemoval : null, holdBackup);
      pendingRemoval.clear();
      mainGood = true; mainRejected = false; pendingDeletion = false; status = "healthy"; lastError = null;
      return { persisted: true };
    } catch (error) {
      if (syncSerializer) syncSerializer.clear();
      if (workerStager) workerStager.clearCache();
      status = "failed"; lastError = { code: typeof error.code === "string" ? error.code : "STORE_WRITE_ERROR", operation, at: new Date().toISOString() };
      throw failure("STORE_DURABILITY_FAILED", error);
    }
  }
  function removePrepared(temporary) {
    unlinkWithRetry(temporary, io);
  }
  async function deferredSaveLoop() {
    let result = { persisted: false, superseded: true };
    while (deferredDirty && !deferredClosed) {
      assertWritable(); deferredDirty = false;
      const epoch = snapshotEpoch, tag = `${ownership.tag}-stream-${epoch}-${++stageSeq}`;
      const file = fileOf(dataDir), temporary = `${file}.tmp-${tag}`;
      try {
        const snapshot = project(tag);
        const prepared = await stageSnapshot({ file, state: snapshot, tag, io });
        if (prepared !== temporary) throw Object.assign(new Error("Unexpected snapshot stage"), { code: "STORE_STAGE_PATH_INVALID" });
        if (epoch !== snapshotEpoch || deferredClosed || status !== "healthy") {
          removePrepared(temporary); result = { persisted: false, superseded: true }; continue;
        }
        // There is no await between ownership/generation checks and installation.
        assertWritable();
        const known = mainGood; mainGood = false;
        const holdBackup = !bodies.canRotate();
        const rotateMode = holdBackup || mainRejected ? "rejected" : known;
        commitSnapshot(file, temporary, rotateMode, io);
        bodies.committed(snapshot, null, holdBackup);
        mainGood = true; mainRejected = false; pendingDeletion = false;
        result = { persisted: true };
      } catch (error) {
        let cleanupError;
        try { removePrepared(temporary); } catch (failure) { cleanupError = failure; error.cleanupCode = failure.code; }
        if (epoch !== snapshotEpoch || deferredClosed) {
          // An old preparation cannot overturn a newer control save's health,
          // just as its late success cannot clear a newer control failure.
          if (!["closed", "discarded"].includes(status)) assertOwnership();
          if (cleanupError) throw failure("STORE_DURABILITY_FAILED", cleanupError);
          result = { persisted: false, superseded: true }; continue;
        }
        if (["closed", "discarded", "ownership-lost"].includes(status)) throw error;
        status = "failed"; lastError = { code: typeof error.code === "string" ? error.code : "STORE_WRITE_ERROR", operation: "stream-save", at: new Date().toISOString() };
        deferredDirty = false; throw failure("STORE_DURABILITY_FAILED", error);
      }
    }
    return result;
  }
  function saveDeferred() {
    assertOwnership();
    if (status === "initializing") return Promise.resolve({ persisted: false, deferred: true });
    assertWritable();
    if (deferredClosed) throw failure("STORE_CLOSED");
    deferredDirty = true;
    if (!deferredTask) {
      // One in-flight clone/stage plus a dirty flag; never queue full snapshots.
      deferredTask = Promise.resolve().then(async () => {
        try {
          let result;
          // Work can become dirty in another microtask while a completed stage
          // resolves. Recheck it before releasing the single-flight slot.
          do { result = await deferredSaveLoop(); }
          while (deferredDirty && !deferredClosed && status === "healthy");
          return result;
        } finally { deferredTask = null; }
      });
    }
    return deferredTask;
  }
  return {
    dataDir, state, readSessionMessages, sessionBodySize,
    touchSession(session, change) { return touchSession(session, { now: opts.now, ...change }); },
    persistenceHealth() { return { status, writable: status === "healthy", retryable: status === "failed", ...(lastError ? { lastError: { ...lastError } } : {}) }; },
    assertWritable,
    saveDeferred,
    hasPendingDeferred() { return Boolean(deferredDirty || deferredTask); },
    flushDeferred() { return deferredTask || Promise.resolve({ persisted: false, unchanged: true }); },
    async closeDeferred() {
      deferredClosed = true; snapshotEpoch++; deferredDirty = false;
      if (deferredTask) await deferredTask;
      if (workerStager) await workerStager.close();
      return { closed: true };
    },
    save() {
      assertOwnership();
      if (status === "initializing") return { persisted: false, deferred: true };
      assertWritable(); return write("save");
    },
    saveAfterDeletion(removedIds = []) {
      assertWritable();
      for (const id of removedIds) pendingRemoval.add(id);
      return write("deletion", true);
    },
    activate() {
      assertOwnership();
      if (status === "healthy") return { persisted: true, unchanged: true };
      if (status !== "initializing") throw failure(status === "discarded" ? "STORE_WRITES_DISCARDED" : "STORE_DURABILITY_FAILED");
      return write("activate");
    },
    retrySave() {
      assertOwnership();
      if (!["failed", "healthy"].includes(status)) throw failure(status === "discarded" ? "STORE_WRITES_DISCARDED" : "STORE_NOT_READY");
      return write("retry", pendingDeletion);
    },
    discardPendingWrites() { assertOwnership(); snapshotEpoch++; deferredDirty = false; deferredClosed = true; status = "discarded"; if (workerStager) workerStager.close().catch(() => {}); },
    close() {
      if (status === "closed") return { released: true };
      snapshotEpoch++; deferredDirty = false; deferredClosed = true;
      if (workerStager) workerStager.close().catch(() => {});
      try { return ownership.release(); } finally { status = "closed"; }
    },
  };
}

module.exports = {
  bindingReference,
  MAX_CONCURRENT_TASKS,
  SETTINGS_DEFAULTS,
  AGENT_DEFAULT,
  SECRET_KEY,
  isExecutionMode,
  assertEngineExecutionMode,
  engineExecutionMode,
  createStore,
  emptyState,
  loadState,
  compactPersistedSession,
  migrateSession,
  migrateState,
  touchSession,
  normalizeSettings,
  normalizeConnections,
  publicConnection,
  defaultConnections,
  normalizeProject,
  normalizeProjectDefaults,
  normalizePrompt,
  defaultPrompts,
  normalizeAgentDefaults,
  normalizeAgentDefault,
  AUTO_COMPACT_LIMITS,
  AUTO_COMPACT_RATIO_LIMITS,
  AUTO_COMPACT_ENGINES,
  AUTO_COMPACT_DEFAULT_SUGGESTIONS,
  AUTO_COMPACT_DEFAULT_RATIOS,
  validAutoCompactTokens,
  validAutoCompactRatio,
  normalizeAutoCompactRatio,
  CODEX_COMPACT_LIMITS,
  validCodexCompactTokens,
  normalizeTeams,
  normalizeUi,
  mergeUiPatch,
  UI_STAMP_LIMIT,
  newId,
  fileOf,
  lastGoodOf,
};
