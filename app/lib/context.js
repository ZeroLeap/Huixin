"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { messageResultText } = require("./message-result");
const { byPath } = require("./attachments");
const { planExecutionEvidence } = require("./context-evidence");
const { redactString } = require("../../probes/lib/redact");
const { normalizeErrorInfo } = require("../../probes/lib/error-info");

const { isHandoffMessage, engineLabel, firstUserTask, collectFileRefs } = require("./handoff");

const DEFAULT_MAX_CHARS = 64000;

function agentName(engine) {
  if (engine === "grok" || engine === "codex") return engineLabel(engine);
  return engine || "Agent";
}

function canonicalMessages(session) {
  return ((session && session.messages) || []).filter((m) => {
    if (!m || m.kind === "native_command" || m.kind === "group_turn" || m.kind === "group_notice") return false;
    if (isHandoffMessage(m)) return false;
    return m.role === "user" || m.role === "agent";
  });
}

function messageIndex(messages, id) {
  if (!id) return -1;
  return messages.findIndex((m) => m && m.id === id);
}

function cursorKeyOf(engine, options) {
  if (options && typeof options.cursorKey === "string" && options.cursorKey) return options.cursorKey;
  if (options && typeof options.memberId === "string" && options.memberId) return `member:${options.memberId}`;
  return engine;
}

function cursorIdOf(session, engine, options) {
  const key = cursorKeyOf(engine, options);
  const cur = session && session.contextCursors && key
    ? (session.contextCursors[key] || (key !== engine ? session.contextCursors[engine] : null))
    : null;
  if (!cur) return null;
  if (typeof cur === "string") return cur;
  if (typeof cur === "object" && cur.messageId) return cur.messageId;
  return null;
}

function sameEngineAgent(m, engine, session, memberId) {
  if (!m || m.role !== "agent") return false;
  if (memberId && m.memberId) return m.memberId === memberId;
  if (m.engine && engine && m.engine === engine) return true;
  const native = session && session.nativeIds && engine ? session.nativeIds[engine] : null;
  if (native && m.nativeId && m.nativeId === native) return true;
  return false;
}

function alreadyDelivered(m, engine, options) {
  const key = cursorKeyOf(engine, options);
  if (!m || !Array.isArray(m.deliveredEngines) || !key) return false;
  if (m.deliveredEngines.includes(key)) return true;
  return key === engine ? false : false;
}

function unseenMessages(session, engine, beforeId, options) {
  const shareContext = !options || options.shareContext !== false;
  const memberId = (options && typeof options.memberId === "string" && options.memberId) || null;
  const messages = (session && session.messages) || [];
  const cursorId = cursorIdOf(session, engine, options);
  const from = cursorId ? messageIndex(messages, cursorId) : -1;
  const endRaw = beforeId ? messageIndex(messages, beforeId) : messages.length;
  const end = endRaw < 0 ? messages.length : endRaw;
  const out = [];
  const start = from < 0 && cursorId ? 0 : from + 1;
  for (let i = start; i < end; i += 1) {
    const m = messages[i];
    if (!m || m.kind === "native_command" || m.kind === "group_turn" || m.kind === "group_notice" || isHandoffMessage(m)) continue;
    if (sameEngineAgent(m, engine, session, memberId)) continue;
    if (alreadyDelivered(m, engine, options)) continue;
    if (!shareContext && m.role === "agent") continue;
    if (m.role === "user" || m.role === "agent" || (m.role === "system" && m.revert)) out.push(m);
  }
  return out;
}

/* Put entries that live outside the conversation (team member results) where
   they happened among its own messages; the transfer keeps the newest first. */
function mergeByTime(messages, extras) {
  if (!extras || !extras.length) return messages || [];
  const stamp = (m) => Date.parse((m && (m.createdAt || m.startedAt || m.finishedAt)) || "") || 0;
  return [...(messages || []), ...extras].map((m, i) => ({ m, i }))
    .sort((a, b) => stamp(a.m) - stamp(b.m) || a.i - b.i).map((x) => x.m);
}

function formatPreferenceText(style) {
  if (style === "concise") return "格式偏好：请简洁直接地回答，突出结论，避免冗长铺垫。";
  if (style === "detailed") return "格式偏好：请给出较详细的说明、步骤和依据。";
  return "";
}

function applyCursor(session, engine, messageId, options) {
  const key = cursorKeyOf(engine, options);
  if (!session || !key || !messageId) return;
  if (!session.contextCursors || typeof session.contextCursors !== "object") session.contextCursors = {};
  const existing = session.contextCursors[key];
  const existingId = typeof existing === "string" ? existing : (existing && existing.messageId);
  if (existingId && existingId !== messageId && Array.isArray(session.messages)) {
    const prevIdx = messageIndex(session.messages, existingId);
    const nextIdx = messageIndex(session.messages, messageId);
    if (prevIdx >= 0 && nextIdx >= 0 && nextIdx < prevIdx) return;
  }
  session.contextCursors[key] = { messageId, updatedAt: new Date().toISOString() };
}

function markDelivered(session, engine, messages, options) {
  const key = cursorKeyOf(engine, options);
  if (!key) return;
  for (const m of messages || []) {
    if (!m) continue;
    if (!Array.isArray(m.deliveredEngines)) m.deliveredEngines = [];
    if (!m.deliveredEngines.includes(key)) m.deliveredEngines.push(key);
  }
}

function clip(s, n) {
  const t = String(s || "");
  if (n <= 0) return "";
  if (t.length <= n) return t;
  if (n <= 1) return "…";
  let end = n - 1;
  if (/[\uD800-\uDBFF]/.test(t.charAt(end - 1))) end--;
  return `${t.slice(0, end)}…`;
}

function formatMessage(m) {
  // `label`: entries that are not this conversation's own messages (team member results).
  const memberWho = m && m.role === "agent" && m.memberSnapshot && m.memberSnapshot.name
    ? (m.memberSnapshot.role ? `${m.memberSnapshot.name}（${m.memberSnapshot.role}）` : m.memberSnapshot.name)
    : null;
  const who = m.label || memberWho || (m.role === "user" ? "用户" : m.role === "system" ? "系统通知" : agentName(m.engine));
  const text = (m.role === "system"
    ? String(m.text || "")
    : (m.role === "user" && typeof m.cleanText === "string" && m.cleanText.trim() ? m.cleanText : messageResultText(m))).trim() || "(空)";
  const names = (m.attachments || []).map((a) => a && a.name).filter(Boolean);
  const att = names.length ? `\n附件：${names.join("、")}` : "";
  let failure = "";
  if (m.role === "agent" && (m.status === "failed" || m.status === "interrupted" || m.error)) {
    const detail = typeof m.error === "string" ? redactString(m.error) : "";
    const fields = m.errorInfo && typeof m.errorInfo === "object" ? normalizeErrorInfo(m.errorInfo) : null;
    failure = `\n执行状态：${redactString(String(m.status || "unknown")).slice(0, 64)}`
      + (detail ? `\n已记录失败详情：${detail.slice(0, 4000)}${detail.length > 4000 ? "…（错误摘要已截断）" : ""}` : "")
      + (fields ? `\n失败证据字段：${JSON.stringify(fields)}` : "");
  }
  return `[${who}]\n${text}${failure}${att}`;
}

function isAfterMessage(session, messageId, throughId) {
  if (!throughId) return true;
  const messages = (session && session.messages) || [];
  const t = messages.findIndex((m) => m && m.id === throughId);
  const i = messages.findIndex((m) => m && m.id === messageId);
  if (t < 0 || i < 0) return true;
  return i > t;
}

function compactedHistoryIds(messages, throughId, unseen) {
  if (!throughId || unseen.length === 0) return null;
  const through = messageIndex(messages, throughId);
  if (through < 0) return null;
  // A resumed receiver may have just one new message after a very long prefix.
  // Bound the temporary index by the smaller side of this membership check.
  const ids = new Map();
  const onlyUnseen = Array.isArray(unseen) && unseen.length < through + 1;
  if (onlyUnseen) {
    for (const m of unseen) if (m) ids.set(m.id, false);
  }
  for (let i = 0; i <= through; i++) {
    const m = messages[i];
    if (m && !Number.isNaN(m.id) && (!onlyUnseen || ids.has(m.id))) ids.set(m.id, true);
  }
  return ids;
}

function excerptMessages(messages, maxChars) {
  const max = Number(maxChars) > 0 ? Number(maxChars) : DEFAULT_MAX_CHARS;
  const parts = [];
  let chars = 0;
  let throughId = null;
  for (const m of messages) {
    const block = formatMessage(m);
    if (parts.length && chars + block.length + 2 > max) break;
    parts.push(block);
    chars += block.length + 2;
    throughId = m.id;
  }
  const omitted = Math.max(0, messages.length - parts.length);
  const truncated = omitted > 0;
  const header = truncated ? "【摘录，未覆盖全部历史】\n" : "";
  return {
    text: header + parts.join("\n\n"),
    throughId,
    truncated,
    count: parts.length,
    omitted,
  };
}

function compactSessionContext(session, body, options) {
  const maxChars = (options && options.maxChars) || DEFAULT_MAX_CHARS;
  const messages = canonicalMessages(session);
  const explicit = body && body.summary != null ? String(body.summary).trim() : "";
  let rec;
  if (explicit) {
    rec = {
      summary: explicit,
      source: "user",
      throughMessageId: messages.length ? messages[messages.length - 1].id : null,
      createdAt: new Date().toISOString(),
      truncated: false,
      coverage: {
        messageCount: messages.length,
        chars: explicit.length,
        omitted: 0,
      },
    };
  } else {
    const excerpt = excerptMessages(messages, maxChars);
    rec = {
      summary: excerpt.text || "(无)",
      source: "excerpt",
      throughMessageId: excerpt.throughId,
      createdAt: new Date().toISOString(),
      truncated: excerpt.truncated,
      coverage: {
        messageCount: excerpt.count,
        chars: (excerpt.text || "").length,
        omitted: excerpt.omitted,
      },
    };
  }
  session.contextCompact = rec;
  return rec;
}

function collectHistoryFiles(unseen, files, allowImage, options = null) {
  const out = [];
  const skippedImages = [];
  const omittedImages = [];
  const seen = new Set();
  const excludeIds = options && options.excludeIds instanceof Set ? options.excludeIds
    : new Set(Array.isArray(options?.excludeIds) ? options.excludeIds : []);
  const maxImages = options && Number.isSafeInteger(options.maxImages) ? Math.max(0, options.maxImages) : Infinity;
  const maxImageBytes = options && Number.isSafeInteger(options.maxImageBytes) ? Math.max(0, options.maxImageBytes) : Infinity;
  let slots = options?.maxFiles ?? Infinity;
  let bytesLeft = options?.maxBytes ?? Infinity;
  const omittedFiles = [];
  const rawCandidates = [];
  for (const m of unseen || []) {
    for (const a of m.attachments || []) {
      if (!a || !a.id || seen.has(a.id) || excludeIds.has(a.id)) continue;
      seen.add(a.id);
      const rec = files && typeof files.get === "function" ? files.get(a.id) : null;
      const kind = (rec && rec.kind) || a.kind;
      if (kind === "image" && !allowImage) {
        skippedImages.push({ id: a.id, name: (rec && rec.name) || a.name || a.id });
        continue;
      }
      if (options?.metadataOnly || !rec) continue;
      rawCandidates.push({
        id: rec.id,
        name: rec.name,
        mime: rec.mime,
        kind: rec.kind,
        bytes: Number.isSafeInteger(rec.bytes) ? rec.bytes : 0,
        sha256: rec.sha256 || a.sha256 || null,
      });
    }
  }
  // Reserve capacity for the current turn first, then take the most recent
  // historical files that fit. Read text only after this selection.
  const acceptedIds = new Set();
  let usedImages = 0;
  let usedBytes = 0;
  for (let i = rawCandidates.length - 1; i >= 0; i -= 1) {
    const item = rawCandidates[i];
    const byteSize = item.bytes;
    const image = item.kind === "image";
    if (!byteSize && !image) {
      omittedFiles.unshift({ id: item.id, name: item.name || item.id, reason: "file_unavailable" });
      continue;
    }
    if (slots <= 0 || byteSize > bytesLeft || (image && (usedImages >= maxImages || usedBytes + byteSize > maxImageBytes))) {
      (image ? omittedImages : omittedFiles).unshift({ id: item.id, name: item.name || item.id, reason: image ? "image_limit" : "file_limit" });
      continue;
    }
    acceptedIds.add(item.id);
    slots -= 1;
    bytesLeft -= byteSize;
    if (image) {
      usedImages += 1;
      usedBytes += byteSize;
    }
  }
  for (const item of rawCandidates) {
    if (!acceptedIds.has(item.id)) continue;
    item.absPath = files.absPath(item.id);
    if (!item.absPath) continue;
    item.text = item.kind === "text" && !byPath(item) && typeof files.readText === "function" ? files.readText(item.id) : "";
    out.push(item);
  }
  return { files: out, skippedImages, omittedImages, omittedFiles };
}

function safeProjectRelPath(projectPath, rawPath) {
  if (!projectPath || typeof projectPath !== "string" || !path.isAbsolute(projectPath)) return null;
  const raw = String(rawPath || "").trim();
  if (!raw || raw.length > 512 || /[\x00-\x1f]/.test(raw)) return null;
  const root = path.resolve(projectPath);
  const abs = path.resolve(root, raw);
  const rel = path.relative(root, abs);
  if (!rel || rel === "." || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join("/");
}

function inspectWorkspaceFile(projectPath, relPath) {
  const safeRel = safeProjectRelPath(projectPath, relPath);
  if (!safeRel) return null;
  try {
    if (!fs.existsSync(projectPath)) return null;
    const rootReal = fs.realpathSync(projectPath);
    const abs = path.join(rootReal, ...safeRel.split("/"));
    if (!fs.existsSync(abs)) return { path: safeRel, exists: false, bytes: 0, sha256: null };
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const real = fs.realpathSync(abs);
    const checkRel = path.relative(rootReal, real);
    if (!checkRel || checkRel.startsWith(`..${path.sep}`) || path.isAbsolute(checkRel)) return null;
    let sha256 = null;
    if (st.size <= 2 * 1024 * 1024) {
      sha256 = crypto.createHash("sha256").update(fs.readFileSync(real)).digest("hex");
    }
    return { path: safeRel, exists: true, bytes: st.size, sha256, ...(sha256 ? {} : { digestUnavailable: true }), mtimeMs: Math.round(st.mtimeMs) };
  } catch (_) {
    return null;
  }
}

function collectSessionTrackedPaths(session, artifactsMap = {}) {
  const out = [];
  const seen = new Set();
  const add = (raw) => {
    const rel = safeProjectRelPath(session?.project, raw);
    if (!rel || seen.has(rel)) return;
    seen.add(rel);
    out.push(rel);
  };
  for (const m of session?.messages || []) {
    if (!m || m.role !== "agent") continue;
    for (const ref of collectFileRefs(m)) add(ref);
    for (const artId of m.artifacts || []) {
      const rec = artifactsMap && artifactsMap[artId];
      if (rec?.relPath) add(rec.relPath);
    }
  }
  for (const rec of Object.values(artifactsMap || {})) {
    if (rec && rec.sessionId === session?.id && rec.relPath) add(rec.relPath);
  }
  return out.slice(0, 64);
}

function captureWorkspaceBasis(projectPath, relPaths = []) {
  if (!projectPath || !fs.existsSync(projectPath)) return null;
  const files = {};
  for (const raw of (relPaths || []).slice(0, 64)) {
    const info = inspectWorkspaceFile(projectPath, raw);
    if (!info) continue;
    files[info.path] = {
      exists: info.exists,
      bytes: info.bytes,
      sha256: info.sha256,
      ...(Number.isFinite(info.mtimeMs) ? { mtimeMs: info.mtimeMs } : {}),
      ...(info.digestUnavailable ? { digestUnavailable: true } : {}),
    };
  }
  return { capturedAt: new Date().toISOString(), files };
}

function computeWorkspaceDeltaForEngine(session, engine, { artifactsMap = {}, nativeId = null, beforeMessageId = null, memberId = null } = {}) {
  const messages = (session && session.messages) || [];
  const endRaw = beforeMessageId ? messageIndex(messages, beforeMessageId) : messages.length;
  const end = endRaw < 0 ? messages.length : endRaw;
  let lastOwnIdx = -1;
  for (let i = end - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || m.role !== "agent" || m.status === "streaming" || m.status === "stopping") continue;
    const matchOwner = memberId && m.memberId
      ? m.memberId === memberId
      : (m.engine === engine && (nativeId ? (m.nativeId === nativeId || !m.nativeId) : true));
    if (matchOwner) {
      lastOwnIdx = i;
      break;
    }
  }
  if (lastOwnIdx < 0) {
    return { isReturn: false, changedFiles: [], staleBasisFiles: [], interimPlanSteps: [], text: "" };
  }
  const lastOwnMsg = messages[lastOwnIdx];
  const ownReferenced = new Set();
  for (let i = 0; i <= lastOwnIdx; i += 1) {
    const m = messages[i];
    if (!m || m.role !== "agent") continue;
    const sameOwner = memberId && m.memberId ? m.memberId === memberId : m.engine === engine;
    if (!sameOwner) continue;
    for (const ref of collectFileRefs(m)) {
      const rel = safeProjectRelPath(session?.project, ref);
      if (rel) ownReferenced.add(rel);
    }
    for (const artId of m.artifacts || []) {
      const rec = artifactsMap && artifactsMap[artId];
      const rel = rec?.relPath && safeProjectRelPath(session?.project, rec.relPath);
      if (rel) ownReferenced.add(rel);
    }
  }
  const savedBasis = lastOwnMsg.workspaceBasis?.files && typeof lastOwnMsg.workspaceBasis.files === "object"
    ? lastOwnMsg.workspaceBasis.files : null;
  if (savedBasis) {
    for (const p of Object.keys(savedBasis)) ownReferenced.add(p);
  }

  const interimModified = new Map();
  for (let i = lastOwnIdx + 1; i < end; i += 1) {
    const m = messages[i];
    if (!m) continue;
    if (m.role === "system" && m.revert && Array.isArray(m.revert.files)) {
      for (const f of m.revert.files) {
        const rel = safeProjectRelPath(session?.project, f?.relPath || f);
        if (rel) interimModified.set(rel, "reverted");
      }
    }
    if (m.role !== "agent") continue;
    const sameOwner = memberId && m.memberId ? m.memberId === memberId : m.engine === engine;
    if (sameOwner) continue;
    for (const it of m.execution?.items || []) {
      for (const f of [...(it.files || []), ...(it.diffs || [])]) {
        const rel = safeProjectRelPath(session?.project, f?.path);
        if (rel) interimModified.set(rel, f?.kind || "modified");
      }
    }
    for (const artId of m.artifacts || []) {
      const rec = artifactsMap && artifactsMap[artId];
      const rel = rec?.relPath && safeProjectRelPath(session?.project, rec.relPath);
      if (rel) interimModified.set(rel, rec.action || "modified");
    }
  }

  const candidates = [...new Set([...ownReferenced, ...interimModified.keys()])].slice(0, 64);
  const changedFiles = [];
  const staleBasisFiles = [];
  if (session?.project && fs.existsSync(session.project)) {
    for (const rel of candidates) {
      const current = inspectWorkspaceFile(session.project, rel);
      if (!current) continue;
      const prior = savedBasis && Object.prototype.hasOwnProperty.call(savedBasis, rel) ? savedBasis[rel] : null;
      const touchedInterim = interimModified.has(rel);
      const diskChangedFromBasis = prior
        ? (prior.exists !== current.exists
          || (prior.sha256 && current.sha256 && prior.sha256 !== current.sha256)
          || prior.bytes !== current.bytes
          || ((!prior.sha256 || !current.sha256) && Number.isFinite(prior.mtimeMs) && Number.isFinite(current.mtimeMs) && prior.mtimeMs !== current.mtimeMs))
        : false;
      if (!diskChangedFromBasis && !touchedInterim) continue;
      const changeKind = !current.exists ? "deleted" : (prior && !prior.exists ? "added" : (interimModified.get(rel) || "modified"));
      const stale = ownReferenced.has(rel);
      const entry = {
        path: rel,
        changeKind,
        exists: current.exists,
        bytes: current.bytes,
        sha256: current.sha256 ? current.sha256.slice(0, 12) : null,
        priorSha256: prior?.sha256 ? prior.sha256.slice(0, 12) : null,
        staleBasis: stale,
      };
      changedFiles.push(entry);
      if (stale) staleBasisFiles.push(rel);
    }
  } else {
    for (const [rel, action] of interimModified.entries()) {
      const stale = ownReferenced.has(rel);
      changedFiles.push({ path: rel, changeKind: action, exists: action !== "deleted", bytes: null, sha256: null, priorSha256: null, staleBasis: stale });
      if (stale) staleBasisFiles.push(rel);
    }
  }

  const planSteps = Array.isArray(session?.managedPlan?.steps) ? session.managedPlan.steps : [];
  const planUpdatedAfter = Boolean(planSteps.length && session.managedPlan?.updatedAt
    && lastOwnMsg.finishedAt && String(session.managedPlan.updatedAt) > String(lastOwnMsg.finishedAt));
  const interimPlanSteps = planUpdatedAfter
    ? planSteps.map(s => ({ step: clip(s.step, 200), status: s.status }))
    : [];

  if (!changedFiles.length && !interimPlanSteps.length) {
    return { isReturn: true, changedFiles: [], staleBasisFiles: [], interimPlanSteps: [], text: "" };
  }

  const lines = ["【切回执行同步：离开期间的任务与工作区文件变化】"];
  if (interimPlanSteps.length) {
    lines.push("任务计划更新：");
    for (const st of interimPlanSteps.slice(0, 12)) {
      lines.push(`- [${st.status}] ${st.step}`);
    }
  }
  if (changedFiles.length) {
    lines.push("工作区文件变化（请以当前磁盘内容为准，切勿沿用旧会话记忆直接覆盖）：");
    for (const f of changedFiles.slice(0, 24)) {
      const label = f.changeKind === "deleted" ? "已删除" : f.changeKind === "added" ? "新增" : f.changeKind === "reverted" ? "已回滚" : "已修改";
      const rev = f.sha256 ? `（当前 sha256=${f.sha256}${f.priorSha256 ? `，旧=${f.priorSha256}` : ""}）` : "";
      const warn = f.staleBasis ? " [过时依据：你此前读取或修改过的版本已变化，继续编辑前必须重新读取磁盘最新文件]" : "";
      lines.push(`- ${f.path}：${label}${rev}${warn}`);
    }
  }
  return {
    isReturn: true,
    changedFiles,
    staleBasisFiles,
    interimPlanSteps,
    text: `${lines.join("\n")}\n`,
  };
}

function buildExecutionHandoffCapsule({
  session,
  fromBinding = null,
  toBinding = null,
  reason = "explicit_switch",
  artifactsMap = {},
  maxChars = 14000,
} = {}) {
  const messages = (session && session.messages) || [];
  const mainGoal = String(firstUserTask(session) || "").trim() || "(无)";
  const userReqs = messages
    .filter(m => m && m.role === "user" && m.kind !== "native_command" && !isHandoffMessage(m))
    .map(m => String(m.text || "").trim())
    .filter(Boolean);
  const latestRequirements = userReqs.slice(-4).map(t => clip(t, 600));

  const plan = session?.managedPlan && Array.isArray(session.managedPlan.steps)
    ? session.managedPlan
    : [...messages].reverse().find(m => m?.role === "agent" && m.execution?.plan?.steps?.length)?.execution?.plan || null;
  const completedSteps = (plan?.steps || []).filter(s => s?.status === "completed").map(s => clip(s.step, 240));
  const pendingSteps = (plan?.steps || []).filter(s => s && s.status !== "completed").map(s => `[${s.status || "pending"}] ${clip(s.step, 240)}`);

  const agentMessages = messages.filter(m => m && m.role === "agent" && m.kind !== "native_command");
  const keyDecisions = agentMessages
    .filter(m => m.status === "completed")
    .slice(-3)
    .map(m => `[${agentName(m.engine)}${m.model ? `/${m.model}` : ""}] ${clip(messageResultText(m).trim(), 500)}`)
    .filter(Boolean);

  const lastAgent = agentMessages.at(-1) || null;
  let unresolvedFailure = null;
  if (lastAgent && (lastAgent.status === "failed" || lastAgent.status === "interrupted" || lastAgent.error)) {
    const failedTools = (lastAgent.execution?.items || [])
      .filter(it => it && (it.status === "failed" || it.exitCode && it.exitCode !== 0))
      .slice(0, 6)
      .map(it => clip(it.title || it.summary || it.type || "tool", 120));
    unresolvedFailure = {
      messageId: lastAgent.id,
      engine: lastAgent.engine || null,
      model: lastAgent.confirmedModel || lastAgent.requestedModel || lastAgent.model || null,
      status: lastAgent.status,
      error: clip(redactString(String(lastAgent.error || "")), 600),
      failedTools,
    };
  }

  const trackedPaths = collectSessionTrackedPaths(session, artifactsMap);
  const fileVersions = [];
  if (session?.project && fs.existsSync(session.project)) {
    for (const rel of trackedPaths.slice(0, 24)) {
      const info = inspectWorkspaceFile(session.project, rel);
      if (!info) continue;
      fileVersions.push({
        path: rel,
        exists: info.exists,
        bytes: info.bytes,
        sha256: info.sha256 ? info.sha256.slice(0, 12) : null,
      });
    }
  } else {
    for (const rel of trackedPaths.slice(0, 24)) {
      fileVersions.push({ path: rel, exists: null, bytes: null, sha256: null });
    }
  }

  const attachments = [];
  const seenAtt = new Set();
  for (const m of messages) {
    for (const a of m?.attachments || []) {
      if (!a?.id || seenAtt.has(a.id)) continue;
      seenAtt.add(a.id);
      attachments.push({ id: a.id, name: a.name || a.id, kind: a.kind || "file", mime: a.mime || null, messageId: m.id });
    }
  }
  for (const a of session?.draftAttachments || []) {
    if (!a?.id || seenAtt.has(a.id)) continue;
    seenAtt.add(a.id);
    attachments.push({ id: a.id, name: a.name || a.id, kind: a.kind || "file", mime: a.mime || null, messageId: "draft" });
  }

  const evidence = planExecutionEvidence({
    session,
    messages: agentMessages.slice(-6),
    maxChars: Math.min(4000, Math.floor(maxChars * 0.3)),
    modelRetrievalAvailable: true,
  });

  const lines = [
    "【执行权交接包（来源：彗心平台持久记录、检查点与工作区实况；不含旧运行时私有压缩块或推理签名）】",
    `交接原因：${reason}`,
    `主目标：${clip(mainGoal, 1200)}`,
  ];
  if (latestRequirements.length) {
    lines.push("最新用户要求与约束（权威来源，不得擅自取消）：");
    latestRequirements.forEach((r, idx) => lines.push(`${idx + 1}. ${r}`));
  }
  if (completedSteps.length) {
    lines.push(`已完成步骤：${completedSteps.join("；")}`);
  }
  if (pendingSteps.length) {
    lines.push(`待办步骤：${pendingSteps.join("；")}`);
  }
  if (unresolvedFailure) {
    lines.push(`上一执行未完成项（禁止视为已验证通过）：[${unresolvedFailure.engine || "agent"}${unresolvedFailure.model ? `/${unresolvedFailure.model}` : ""}] 状态=${unresolvedFailure.status}${unresolvedFailure.error ? `，原因=${unresolvedFailure.error}` : ""}${unresolvedFailure.failedTools.length ? `，失败步骤=${unresolvedFailure.failedTools.join("、")}` : ""}`);
  }
  if (keyDecisions.length) {
    lines.push("阶段结论与关键决定：");
    keyDecisions.forEach(d => lines.push(`- ${d}`));
  }
  if (session?.contextCompact?.summary) {
    lines.push(`已有摘要（来源=${session.contextCompact.source || "excerpt"}，覆盖消息数=${session.contextCompact.coverage?.messageCount ?? 0}）：\n${clip(session.contextCompact.summary, 2000)}`);
  }
  if (fileVersions.length) {
    lines.push("关联工作区文件版本（以磁盘当前内容为准）：");
    fileVersions.forEach(f => lines.push(`- ${f.path}${f.exists === false ? " [已删除]" : f.sha256 ? ` (sha256=${f.sha256}, ${f.bytes}B)` : ""}`));
  }
  if (attachments.length) {
    lines.push(`关联附件：${attachments.map(a => `${a.name} (id=${a.id}, ${a.kind})`).join("、")}`);
  }
  if (evidence.text) {
    lines.push(evidence.text.trim());
  }
  const text = clip(lines.join("\n"), maxChars);
  return {
    id: `hc_${crypto.randomBytes(6).toString("hex")}`,
    createdAt: new Date().toISOString(),
    reason,
    fromBinding,
    toBinding,
    structured: {
      mainGoal: clip(mainGoal, 1200),
      latestRequirements,
      completedSteps,
      pendingSteps,
      unresolvedFailure,
      keyDecisions,
      fileVersions,
      attachments,
    },
    coverage: {
      source: "mh-persistent-store-and-workspace",
      coveredMessageCount: messages.length,
      throughMessageId: messages.at(-1)?.id || null,
      trackedFileCount: fileVersions.length,
      attachmentCount: attachments.length,
      executionEvidence: evidence.coverage,
    },
    text: `${text}\n`,
  };
}

function planTransfer({
  engine,
  memberId = null,
  currentText,
  unseen,
  compact,
  compactReceiver,
  skippedImages,
  maxChars,
  session,
  outputStyle,
  shareContext,
  modelRetrievalAvailable = false,
  handoffCapsule = null,
  workspaceDelta = null,
}) {
  const current = String(currentText || "").trim();
  const hint = formatPreferenceText(outputStyle);
  const hintBlock = hint ? `${hint}\n\n` : "";
  const currentBlock = `当前任务：\n${current || "(无)"}`;
  const header = "未见上下文（自动接续，不含交接生成文本与未发送草稿）：\n";
  const skipped = skippedImages || [];
  const skipLine = skipped.length
    ? handoffCapsule?.textOnlyHistory
      ? `本次交接仅保留历史文字，未转发 ${skipped.length} 张历史图片。\n`
      : `${agentName(engine)} 无法接收这些已发送图片（未转发）：${skipped.map((a) => a.name).join("、")}\n`
    : "";
  const capsuleText = handoffCapsule && typeof handoffCapsule.text === "string" && handoffCapsule.text.trim()
    ? `${handoffCapsule.text.trim()}\n\n` : "";
  const deltaText = workspaceDelta && typeof workspaceDelta.text === "string" && workspaceDelta.text.trim()
    ? `${workspaceDelta.text.trim()}\n\n` : "";
  const shareOff = shareContext === false;
  const compactRec = compact && compact.summary && !(shareOff && compact.source !== "user")
    ? compact
    : null;
  const summary = compactRec ? String(compactRec.summary) : "";
  const deliveredChars = compactReceiver && compactRec?.deliveredChars?.[compactReceiver];
  const offset = Number.isSafeInteger(deliveredChars) && deliveredChars >= 0 && deliveredChars <= summary.length ? deliveredChars : 0;
  const pendingSummary = summary.slice(offset);
  const history = [];
  const evidenceMessages = [];
  const pending = unseen || [];
  const compacted = compactedHistoryIds(session?.messages || [], compactRec?.throughMessageId, pending);
  for (const m of pending) {
    if (!m) continue;
    if (sameEngineAgent(m, engine, session, memberId)) continue;
    if (shareOff && m.role === "agent") continue;
    if (!shareOff && m.role === "agent") evidenceMessages.push(m);
    if (compacted?.get(m.id)) continue;
    history.push(m);
  }
  if (!history.length && !pendingSummary && !skipped.length && !capsuleText && !deltaText) {
    const text = hintBlock + current;
    return {
      text,
      lastIncludedId: null,
      included: [],
      omitted: 0,
      truncated: false,
      coverage: { messageCount: 0, omitted: 0, chars: text.length, currentPreserved: text.includes(current) || !current,
        executionEvidence: planExecutionEvidence({ session, messages: [], maxChars: 0 }).coverage },
    };
  }

  const max = Number(maxChars) > 0 ? Number(maxChars) : DEFAULT_MAX_CHARS;
  const reserved = hintBlock.length + header.length + skipLine.length + currentBlock.length + 2;
  let budget = Math.max(0, max - reserved);
  let effectiveCapsule = capsuleText;
  if (effectiveCapsule && effectiveCapsule.length > Math.floor(budget * 0.45)) {
    effectiveCapsule = `${clip(effectiveCapsule, Math.max(0, Math.floor(budget * 0.45) - 2))}\n\n`;
  }
  let relocatedHistory = handoffCapsule?.relocatedHistory;
  if (relocatedHistory === "included" && !effectiveCapsule.includes(handoffCapsule.excerpt)) {
    relocatedHistory = effectiveCapsule.trimEnd().length > capsuleText.indexOf(handoffCapsule.excerpt) + 1 ? "partial" : "omitted";
  }
  budget = Math.max(0, budget - effectiveCapsule.length);
  let effectiveDelta = deltaText;
  if (effectiveDelta && effectiveDelta.length > Math.floor(budget * 0.4)) {
    effectiveDelta = `${clip(effectiveDelta, Math.max(0, Math.floor(budget * 0.4) - 2))}\n\n`;
  }
  budget = Math.max(0, budget - effectiveDelta.length);
  const evidence = planExecutionEvidence({ session, messages: evidenceMessages, maxChars: Math.min(12000, Math.floor(budget * 0.4)), modelRetrievalAvailable });
  budget = Math.max(0, budget - evidence.text.length);
  let compactBlock = "";
  let compactTruncated = false;
  let compactDelivery = null;
  if (pendingSummary) {
    const sourceLabel = compactRec.source === "user" ? "压缩摘要" : "压缩上下文（摘录，未覆盖全部原文）";
    const label = sourceLabel + (offset ? "（续）：\n" : "：\n");
    const available = Math.max(0, budget - label.length - 1);
    compactTruncated = pendingSummary.length > available;
    const excerpt = clip(pendingSummary, available);
    const length = compactTruncated ? Math.max(0, excerpt.length - 1) : excerpt.length;
    if (length) {
      compactBlock = label + excerpt + "\n";
      budget -= compactBlock.length;
      if (compactReceiver) compactDelivery = { record: compactRec, receiver: compactReceiver, end: offset + length };
    }
  }

  const chosen = [];
  let used = 0;
  let omittedOldest = 0;
  let clipped = false;
  const teamDeliveries = [];
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const message = history[i];
    const original = formatMessage(message);
    const teamLabel = message.teamWorkflowId ? `[${message.label}]\n` : "";
    const offset = Number.isSafeInteger(message.teamTextOffset) && message.teamTextOffset > 0 && message.teamTextOffset <= original.length - teamLabel.length
      ? message.teamTextOffset : 0;
    const label = offset ? `[${message.label}（续）]\n` : teamLabel;
    const block = offset ? label + original.slice(teamLabel.length + offset) : original;
    const size = block.length + 2;
    if (chosen.length && used + size > budget) {
      omittedOldest = i + 1;
      break;
    }
    if (!chosen.length && block.length > budget) {
      if (budget > 0) {
        const excerpt = clip(block, budget);
        chosen.push({ m: message, block: excerpt, partial: true });
        // clip reserves its last character for the ellipsis; it was not source material.
        const sent = Math.max(0, excerpt.length - label.length - 1);
        if (teamLabel && sent) teamDeliveries.push({ entry: message, end: offset + sent, complete: false });
      }
      used = budget;
      omittedOldest = budget > 0 ? i : i + 1;
      clipped = true;
      break;
    }
    chosen.push({ m: message, block });
    if (teamLabel) teamDeliveries.push({ entry: message, end: original.length - teamLabel.length, complete: !evidence.incompleteMessages.has(message) });
    used += size;
  }

  chosen.reverse();
  const included = chosen.map((c) => c.m);
  const fullyIncluded = chosen.filter(c => !c.partial && !evidence.incompleteMessages.has(c.m)).map(c => c.m);
  const partialMessageIds = chosen.filter(c => c.partial).map(c => c.m.id);
  const omittedMessageIds = new Array(omittedOldest);
  for (let i = 0; i < omittedOldest; i++) omittedMessageIds[i] = history[i].id;
  const lastIncludedId = included.length ? included[included.length - 1].id : null;
  const omitted = omittedOldest;
  const truncated = omitted > 0 || compactTruncated || clipped || evidence.incompleteMessages.size > 0 ||
    relocatedHistory === "partial" || relocatedHistory === "omitted";
  const historyText = chosen.map((c) => c.block).join("\n\n");
  const afterCompact = compactBlock && historyText ? `其后未见内容：\n${historyText}\n` : (historyText ? `${historyText}\n` : "");
  const text = `${hintBlock}${header}${effectiveCapsule}${effectiveDelta}${compactBlock}${afterCompact}${evidence.text}${skipLine}\n${currentBlock}`;
  return {
    text,
    lastIncludedId,
    included,
    fullyIncluded,
    teamDeliveries,
    compactDelivery,
    omittedMessageIds,
    partialMessageIds,
    omitted,
    truncated,
    coverage: {
      messageCount: included.length,
      omitted,
      chars: text.length,
      compactTruncated,
      partialMessageIds,
      currentPreserved: text.includes(current) || !current,
      executionEvidence: evidence.coverage,
      ...(handoffCapsule?.id ? { handoffCapsuleId: handoffCapsule.id } : {}),
      ...(relocatedHistory ? { relocatedHistory } : {}),
      ...(workspaceDelta?.changedFiles?.length ? {
        workspaceDeltaFiles: workspaceDelta.changedFiles.map(f => f.path),
        staleBasisFiles: workspaceDelta.staleBasisFiles || [],
      } : {}),
    },
  };
}

function buildTransferText(opts) {
  return planTransfer(opts).text;
}

module.exports = {
  DEFAULT_MAX_CHARS,
  agentName,
  canonicalMessages,
  messageIndex,
  isAfterMessage,
  unseenMessages,
  mergeByTime,
  applyCursor,
  markDelivered,
  cursorIdOf,
  excerptMessages,
  compactSessionContext,
  collectHistoryFiles,
  collectSessionTrackedPaths,
  captureWorkspaceBasis,
  computeWorkspaceDeltaForEngine,
  buildExecutionHandoffCapsule,
  planTransfer,
  buildTransferText,
  formatPreferenceText,
};
