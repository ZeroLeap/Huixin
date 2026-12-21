"use strict";

const fs = require("node:fs");
const path = require("path");
const crypto = require("crypto");
const { isDeepStrictEqual } = require("node:util");
const { redactString } = require("../../probes/lib/redact");
const { normalizeErrorInfo } = require("../../probes/lib/error-info");
const { modelCatalogRejection } = require("./errors");
const { createEventWriter, eventFrame } = require("./event-writer");
const { peekMessages } = require("./cold-sessions");
const { SSH_TURN_BINDING, ordinarySshTurn, normalizeSshHostIds } = require("./ssh-chat");
const { SSH_CATALOG, ACCEPTED_TARGETS, USER_PROMPT, freezeTargets, requestKey, checkRetry } = require("./ssh-submission");
const { newId, touchSession, MAX_CONCURRENT_TASKS, bindingReference, assertEngineExecutionMode } = require("./store");
const { COMMAND_PLAN, PLUGIN_BINDING, commandFrom, freezeCommandPlan, sameCommandRequest, cloneCommandPlan } = require("./commands");
const { PI_CONTEXT_SNAPSHOT, normalizePiContextPolicy, legacyPiContext, validatePiContextSnapshot } = require("./pi-context-policy");
const { resolveSessionPiContext, rememberSessionPiContext } = require("./pi-session-policy");
const { withProviderMetadata } = require("./pi-execution-model");
const { effortProblem } = require("./pi-model-reasoning");
const { outputContinuation } = require("./output-continuation");
const { SPACE_PREPARED, prepareSpaceInput, submittedSpaceText, validateSpaceExecution } = require("./spaces");
const { hasDirectSessionRun, parseSwarmTask } = require("./group-chat");
const { createQueueOrder, rootSessionIdOf, queueRank, byQueueRank, taskPriority, steerBlocked } = require("./queue-selection");
const { AUTO_RESUME } = require("./task-restart");
const { NATIVE_EXECUTION_BINDING, MODEL_TOOL_CONFIGURATION_BINDING } = require("./connection-binding");
const { PI_CACHE_POLICY, resolvePiCachePolicy, taskPiCachePolicy } = require("./pi-cache-policy");
const { publicMeta, MAX_FILE, MAX_IMAGE_FILE, MAX_COUNT, assertAttachmentLimits } = require("./attachments");
const { consumeSubmittedDraft, noteDraftEdit } = require("./draft-consumption");

const RESUME_ACCEPTANCE = Symbol("resumeAcceptance");

const TASK_STATUSES = [
  "queued",
  "running",
  "stopping",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "paused",
];

function fail(status, message) {
  const err = new Error(message);
  err.statusCode = status;
  return err;
}

function nowIso(now) {
  const value = typeof now === "function" ? now() : now;
  return new Date(value == null ? Date.now() : value).toISOString();
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function assertModelCallsAllowed(relay) {
  if (relay && relay.noModelCalls) throw fail(403, "已禁用模型调用（--no-model-calls）");
}

function findProjectByPath(projects, projectPath) {
  if (!projects || !projectPath) return null;
  return Object.values(projects).find((p) => p && p.path === projectPath) || null;
}

function explicitOrNull(value) {
  if (value == null || value === "") return null;
  return String(value);
}

function hasOwn(obj, key) {
  return Boolean(obj && Object.prototype.hasOwnProperty.call(obj, key));
}

function agentDefaultOf(settings, engine) {
  const map = settings && settings.agentDefaults;
  if (!map || typeof map !== "object" || !engine) return {};
  const rec = map[engine];
  return rec && typeof rec === "object" ? rec : {};
}

function configuredAgentValue(settings, engine, field) {
  const rec = agentDefaultOf(settings, engine);
  if (!hasOwn(rec, field)) return undefined;
  const value = rec[field];
  if (value == null || value === "") return undefined;
  return value;
}

function scopedModelEffort(field, src, engine, session, settings, project, selectedModel) {
  const key = field === "model" ? "model" : "effort";
  if (hasOwn(src, key)) return explicitOrNull(src[key]);
  const prefs = session && session.enginePrefs && session.enginePrefs[engine];
  const model = key === "effort" && selectedModel === undefined
    ? scopedModelEffort("model", src, engine, session, settings, project) : selectedModel;
  const applicable = candidate => key === "model" || !candidate || candidate === model;
  if (hasOwn(prefs, key) && (key === "model" || !hasOwn(prefs, "model") || prefs.model === model)) return explicitOrNull(prefs[key]);
  if (engine === "pi" && key === "model" && session?.piBinding?.model) return session.piBinding.model;
  const fromAgent = configuredAgentValue(settings, engine, key);
  if (fromAgent != null && applicable(agentDefaultOf(settings, engine).model)) return String(fromAgent);
  if (session && session.engine === engine && (key === "model" || session.model === model)) {
    const current = field === "model" ? session.model : session.effort;
    if (current != null && current !== "") return String(current);
  }
  const defaults = project && project.defaults && typeof project.defaults === "object" ? project.defaults : {};
  if (defaults.engine === engine && applicable(defaults.model)) {
    const fromProject = defaults[key];
    if (fromProject != null && fromProject !== "") return String(fromProject);
  }
  if (settings && settings.defaultEngine === engine && applicable(settings.defaultModel)) {
    const fromSettings = field === "model" ? settings.defaultModel : settings.defaultEffort;
    if (fromSettings != null && fromSettings !== "") return String(fromSettings);
  }
  return null;
}

function isMode(v) {
  return v === "read-only" || v === "project" || v === "full";
}

function normalizeProjectPath(projectPath) {
  const value = String(projectPath || "").trim().replace(/\\/g, "/");
  if (!value) return "";
  return path.posix.normalize(value).replace(/\/+$/, "").toLowerCase() || "/";
}

function concurrencyLimit(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.max(1, Math.min(MAX_CONCURRENT_TASKS, Math.floor(n))) : 1;
}

// Relay 的直接发送和排队启动共用相同规则；jobs 也可以包括尚未进入 Relay 的启动预留。
// 父智能体派生并等待子智能体时，父会话的挂起执行不应把自己的子任务死锁在资源槽位外。
function collectReservations(jobs, state, sessionId) {
  const rawItems = jobs instanceof Map ? [...jobs.values()] : [...(jobs || [])];
  const occupied = new Set(rawItems.map(job => job?.sessionId));
  // A transport/process restart does not prove the native work stopped. Retain
  // its reservation even when the in-memory job handle is unavailable.
  for (const session of Object.values(state)) {
    if (!session || session.stopState !== "unconfirmed" || occupied.has(session.id)) continue;
    if (session.unverifiedRestartRecovery?.workflowTaskId && session.id !== sessionId) continue;
    const message = (session.messages || []).findLast(msg =>
      msg?.role === "agent" && (msg.nativeRun || hasOwn(msg, "executionEnded")) && msg.executionEnded !== true);
    const nativeRun = message?.nativeRun || {};
    occupied.add(session.id);
    rawItems.push({ sessionId: session.id, engine: nativeRun.engine || message?.engine || session.engine,
      project: nativeRun.project || session.project, executionMode: nativeRun.executionMode || session.executionMode || "native",
      accountConnectionId: nativeRun.accountConnectionId || session.accountConnectionId,
      sourceConnectionId: nativeRun.sourceConnectionId || session.sourceConnectionId,
      taskId: message?.taskId || null });
  }
  return rawItems;
}

function queueBlockers(input, sessionId, settings, jobs, sessions) {
  const state = sessions || {};
  return evaluateReservations(input, sessionId, settings, collectReservations(jobs, state, sessionId), state);
}

function evaluateReservations(input, sessionId, settings, rawItems, state) {
  const src = input || {};
  const config = settings || {};
  // "Full" normally clears by itself. A slot held by a conversation whose last
  // run is "结束待核对" does not: say which conversation, so the page can send
  // the user there instead of promising "starts automatically when free".
  const stuck = (holders) => {
    const holder = holders.find(job => job && state[job.sessionId] && state[job.sessionId].stopState === "unconfirmed");
    return holder ? { unconfirmedSessionId: holder.sessionId } : {};
  };
  const own = rawItems.filter((job) => job && job.sessionId === sessionId);
  if (own.length) return { reason: { code: "session-busy", ...stuck(own) }, holders: own };
  if (rawItems.length >= MAX_CONCURRENT_TASKS) {
    return { reason: { code: "global-limit", limit: MAX_CONCURRENT_TASKS, ...stuck(rawItems) }, holders: rawItems };
  }
  // Only an explicit, direct await can yield a capacity slot. Relationship
  // metadata alone never proves that an engine is suspended. Physical jobs
  // retain account/source quotas, and total work stays bounded.
  // Once an awaited child of a waiting parent is already running in rawItems,
  // that child occupies the slot so the yielded parent is not double-counted
  // against peer root sessions.
  const canYield = (job) => isWaitingChildrenJob(job, state) && (
    (state[sessionId]?.parentSessionId === job.sessionId && job.waitingForChildren.has(sessionId))
    || rawItems.some(other => other && other !== job && job.waitingForChildren.has(other.sessionId))
  );
  const items = rawItems.filter(job => !canYield(job));
  const globalLimit = concurrencyLimit(config.maxConcurrentTasks);
  if (items.length >= globalLimit) {
    return { reason: { code: "global-limit", limit: globalLimit, ...stuck(items) }, holders: items };
  }
  const engine = src.engine || (state[sessionId] && state[sessionId].engine) || config.defaultEngine || "codex";
  const engineLimit = concurrencyLimit(config.engineConcurrencyLimits && config.engineConcurrencyLimits[engine] || config.maxConcurrentPerEngine);
  const sameEngine = items.filter((job) => job && job.engine === engine);
  if (sameEngine.length >= engineLimit) {
    return { reason: { code: "engine-limit", engine, limit: engineLimit, ...stuck(sameEngine) }, holders: sameEngine };
  }
  if (state[sessionId]?.parentSessionId && config.subagentMaxConcurrency != null) {
    const rootId = rootSessionIdOf(sessionId, state);
    const subBudget = Math.max(1, Math.min(concurrencyLimit(config.subagentMaxConcurrency), globalLimit, engineLimit));
    const activeTreeChildren = items.filter(job => job && state[job.sessionId]?.parentSessionId && rootSessionIdOf(job.sessionId, state) === rootId);
    if (activeTreeChildren.length >= subBudget) {
      return { reason: { code: "subagent-limit", rootSessionId: rootId, limit: subBudget, ...stuck(activeTreeChildren) }, holders: activeTreeChildren };
    }
  }
  for (const [field, mapKey, code] of [["sourceConnectionId", "sourceConcurrencyLimits", "source-limit"], ["accountConnectionId", "accountConcurrencyLimits", "account-limit"]]) {
    const binding = src[field] || (state[sessionId] && state[sessionId][field]) || (field === "accountConnectionId" && engine !== "pi" ? "local-native" : null);
    const limit = binding && config[mapKey] && config[mapKey][binding];
    if (!limit) continue;
    const holders = rawItems.filter(job => {
      if (!job) return false;
      const jobSession = state[job.sessionId] || {};
      return (job[field] || jobSession[field] || (field === "accountConnectionId" && (job.engine || jobSession.engine) !== "pi" ? "local-native" : null)) === binding;
    });
    if (holders.length >= limit) return { reason: { code, [field]: binding, limit, ...stuck(holders) }, holders };
  }
  return { reason: null, holders: [] };
}

function queueReason(input, sessionId, settings, jobs, sessions) {
  return queueBlockers(input, sessionId, settings, jobs, sessions).reason;
}

function isWaitingChildrenJob(job, sessions) {
  return Boolean(job
    && (!sessions || sessions[job.sessionId]?.stopState !== "unconfirmed")
    && !job.stopRequested
    && !job.awaitingConfirmation
    && job.waitingForChildren instanceof Set
    && job.waitingForChildren.size > 0);
}

function canRunWithJobs(input, sessionId, settings, jobs, sessions) {
  return queueReason(input, sessionId, settings, jobs, sessions) === null;
}

function pickExecutionMode(src, engine, session, settings, project, workflow = false) {
  assertEngineExecutionMode(engine, src.executionMode);
  if (engine === "dsh") return "native";
  const isPersonal = Boolean(
    !workflow && session && isMode(session.executionMode) && !session.spaceId && !session.managedOrigin && !session.workflowId
    && !(src && (src.workflowId || src.spaceId || src.memberId || src.memberSnapshot))
  );
  const normalizePersonal = (mode) => (isPersonal && mode === "read-only" ? "project" : mode);
  if (isMode(src.executionMode)) return normalizePersonal(src.executionMode);
  const prefs = session && session.enginePrefs && session.enginePrefs[engine];
  if (prefs && isMode(prefs.executionMode)) return normalizePersonal(prefs.executionMode);
  if (session && session.engine === engine && isMode(session.executionMode)) {
    return normalizePersonal(session.executionMode);
  }
  const fromAgent = configuredAgentValue(settings, engine, "executionMode");
  if (isMode(fromAgent)) return normalizePersonal(fromAgent);
  const defaults = project && project.defaults && typeof project.defaults === "object" ? project.defaults : {};
  if (defaults.engine === engine && isMode(defaults.executionMode)) {
    return normalizePersonal(defaults.executionMode);
  }
  if (settings && isMode(settings.executionMode)) {
    return normalizePersonal(settings.executionMode);
  }
  return "project";
}

function pickOutputStyle(src, engine, settings) {
  if (hasOwn(src, "outputStyle")) {
    return src.outputStyle === "concise" || src.outputStyle === "detailed" ? src.outputStyle : "default";
  }
  const fromAgent = configuredAgentValue(settings, engine, "outputStyle");
  if (fromAgent === "concise" || fromAgent === "detailed") return fromAgent;
  return "default";
}

function pickShowThoughts(src, engine, settings) {
  if (hasOwn(src, "showThoughts")) return src.showThoughts !== false;
  const rec = agentDefaultOf(settings, engine);
  if (hasOwn(rec, "showThoughts") && rec.showThoughts != null) return rec.showThoughts !== false;
  return true;
}

function referenceIds(value) {
  if (value == null) return undefined;
  if (!Array.isArray(value)) throw fail(400, "附件引用格式无效");
  const ids = value.map(item => typeof item === "string" ? item : item?.id);
  if (ids.some(id => typeof id !== "string" || !id || id.length > 200)) throw fail(400, "附件引用格式无效");
  return [...new Set(ids)];
}

function snapshotInput(body, session, settings, projects, { workflow = false } = {}) {
  const src = body && typeof body === "object" ? body : {};
  const command = commandFrom(src, src.text);
  if (src.sourceConnectionRevision != null && (!Number.isSafeInteger(src.sourceConnectionRevision) || src.sourceConnectionRevision < 1)) throw fail(400, "sourceConnectionRevision 必须是正整数");
  const selected = Array.isArray(src.attachments)
    ? src.attachments.map((id) => String(id))
    : (session.draftAttachments || []).map((a) => a.id);
  // References are also delivered as files. Pin them for the same ownership,
  // retention and recall checks, including references-only submissions.
  const references = referenceIds(src.references);
  const attachments = [...new Set([...selected, ...(references || [])])];
  const engine = src.engine != null && String(src.engine).trim()
    ? String(src.engine).trim()
    : (session.engine || (settings && settings.defaultEngine) || "codex");
  const project = findProjectByPath(projects, session && session.project);
  const model = scopedModelEffort("model", src, engine, session, settings, project);
  const sourceConnectionId = executionReference(src, session, settings, engine, "sourceConnectionId");
  const sourceDefaults = agentDefaultOf(settings, engine);
  const sourceConnectionRevision = hasOwn(src, "sourceConnectionRevision") ? src.sourceConnectionRevision || null
    : hasOwn(src, "sourceConnectionId") || !sourceConnectionId ? null
      : session && session.engine === engine && session.sourceConnectionId === sourceConnectionId ? session.sourceConnectionRevision || null
        : sourceDefaults.sourceConnectionId === sourceConnectionId ? sourceDefaults.sourceConnectionRevision || null : null;
  const piCachePolicy = engine === "pi" ? Object.freeze(resolvePiCachePolicy(src, settings)) : null;
  const groupMembers = Array.isArray(src.groupMembers)
    ? [...new Set(src.groupMembers.map((id) => (typeof id === "string" ? id.trim() : "")).filter(Boolean))]
    : null;
  const groupTurn = src.groupTurn && typeof src.groupTurn === "object" && !Array.isArray(src.groupTurn)
    ? cloneJson(src.groupTurn)
    : null;
  const sshHostIds = normalizeSshHostIds(src.sshHostIds);
  const collaborationMode = src.collaborationMode === "plan" || src.collaborationMode === "default" ? src.collaborationMode : null;
  return {
    text: String(src.text || ""),
    ...(src.literalBody === true ? { literalBody: true } : {}),
    ...(hasOwn(src, "spaceId") && src.spaceId ? { spaceId: src.spaceId } : {}),
    ...(hasOwn(src, "memberId") ? { memberId: src.memberId } : {}),
    ...(src.memberId && src.memberSpaceId ? { memberSpaceId: src.memberSpaceId } : {}),
    ...(hasOwn(src, "memberSnapshot") && src.memberSnapshot ? { memberSnapshot: cloneJson(src.memberSnapshot) } : {}),
    ...(typeof src.memberBriefHash === "string" && src.memberBriefHash ? { memberBriefHash: src.memberBriefHash } : {}),
    ...(typeof src.groupContext === "string" && src.groupContext ? { groupContext: src.groupContext } : {}),
    ...(Array.isArray(src.parallelPeers) && src.parallelPeers.length ? { parallelPeers: src.parallelPeers.map((x) => String(x || "")).filter(Boolean) } : {}),
    ...(groupMembers && groupMembers.length ? { groupMembers } : {}),
    ...(src.groupBroadcast === true ? { groupBroadcast: true } : {}),
    ...(typeof src.allowAutoMention === "boolean" ? { allowAutoMention: src.allowAutoMention } : {}),
    ...(groupTurn ? { groupTurn } : {}),
    ...((src.command || engine === "antigravity" && src[SPACE_PREPARED]) && typeof src.spaceBrief === "string" ? { spaceBrief: src.spaceBrief } : {}),
    ...(command ? { command } : {}),
    engine,
    model,
    sourceConnectionId,
    sourceConnectionRevision,
    ...(engine === "pi" ? { piContextPolicy: normalizePiContextPolicy(settings?.piContextPolicy) } : {}),
    ...(piCachePolicy ? { piCachePolicy: { ...piCachePolicy }, [PI_CACHE_POLICY]: piCachePolicy } : {}),
    accountConnectionId: executionReference(src, session, settings, engine, "accountConnectionId") || (engine === "pi" ? null : "local-native"),
    effort: scopedModelEffort("effort", src, engine, session, settings, project, model),
    executionMode: pickExecutionMode(src, engine, session, settings, project, workflow),
    outputStyle: pickOutputStyle(src, engine, settings),
    showThoughts: pickShowThoughts(src, engine, settings),
    attachments,
    references,
    skillNames: selectedNames(src.skillNames, "skillNames"),
    mcpServerNames: selectedNames(src.mcpServerNames, "mcpServerNames"),
    ...(sshHostIds.length ? { sshHostIds } : {}),
    ...(collaborationMode ? { collaborationMode } : {}),
    keepDraft: Boolean(src.keepDraft),
    ...(src.skipContextTransfer ? { skipContextTransfer: true } : {}),
    clientRequestId: src.clientRequestId == null || src.clientRequestId === "" ? null : String(src.clientRequestId),
  };
}

function executionReference(src, session, settings, engine, field) {
  const value = hasOwn(src, field) ? src[field] : session && session.engine === engine && session[field] || configuredAgentValue(settings, engine, field);
  if (value == null || value === "") return null;
  const ref = bindingReference(value);
  if (!ref) throw fail(400, `${field} 必须是连接引用`);
  if (field === "accountConnectionId" && engine === "pi") throw fail(400, "Pi 当前由模型来源连接管理凭据，不支持独立账号引用");
  if (field === "sourceConnectionId" && engine !== "pi") throw fail(400, "当前模型来源连接仅供 Pi 使用，原生引擎使用自身登录配置");
  if (field === "accountConnectionId" && engine !== "pi" && ref !== "local-native") throw fail(400, "当前原生引擎仅支持 local-native 账号连接");
  return ref;
}

function selectedNames(value, label) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.some((name) => typeof name !== "string" || !name.trim() || name.length > 256)) {
    throw fail(400, `${label} 必须是有效名称数组`);
  }
  return [...new Set(value.map((name) => name.trim()))];
}

function executionPhase(task) {
  if (steerBlocked(task)) return "unconfirmed";
  if (task.status === "queued" || task.status === "paused") return task.status === "paused" && task.nativeId && task.executionEnded !== true ? "unconfirmed" : "queued";
  if (task.status === "stopping") return "stop-requested";
  if (task.status !== "running") return task.executionEnded !== true && task.nativeId && ["failed", "interrupted"].includes(task.status) ? "unconfirmed" : "terminal";
  if (task.stopRequested) return "stop-requested";
  return ["waiting-for-user", "waiting-for-children", "retrying", "running", "unconfirmed"].includes(task.executionPhase) ? task.executionPhase : "preparing";
}

function taskFailureKind(task) {
  if (!task) return null;
  if (task.errorCode === "TASK_QUEUE_TIMEOUT") return "queue_timeout";
  if (task.errorCode === "PI_TURN_TIMEOUT" || task.errorCode === "TURN_TIMEOUT") return "run_timeout";
  if (task.status === "cancelled" || (task.status === "interrupted" && task.stopRequested)) return "cancelled";
  if (task.status === "failed") return "execution_failed";
  return null;
}

function taskDeliveryState(task) {
  if (!task) return "unknown";
  if (task.status === "completed") return "completed";
  if (task.status === "queued") return "queued";
  if (task.dispatchRefused === true || task.deliveryState === "not_delivered" || (!task.startedAt && ["cancelled", "failed", "paused"].includes(task.status))) {
    return "not_delivered";
  }
  if (task.status === "running" || task.status === "stopping") {
    if (task.executionPhase === "unconfirmed") return "unknown";
    if (task.deliveryState === "accepted" || task.turnId) return "accepted";
    return task.deliveryState || "preparing";
  }
  if (task.executionEnded === true) {
    return task.status === "completed" ? "completed" : "confirmed_ended";
  }
  if (task.startedAt && task.executionEnded !== true) {
    return "unknown";
  }
  return task.deliveryState || "unknown";
}

const TASK_MEMO_UNCACHEABLE = Symbol("taskMemoUncacheable");
const terminalPublicTaskCache = new WeakMap();

function buildTaskMemoShape(val, depth) {
  if (val === null || (typeof val !== "object" && typeof val !== "function")) {
    return val === TASK_MEMO_UNCACHEABLE ? TASK_MEMO_UNCACHEABLE : val;
  }
  if (typeof val === "function" || depth > 2 || typeof val.toJSON === "function") return TASK_MEMO_UNCACHEABLE;
  if (Array.isArray(val)) {
    if (Object.getPrototypeOf(val) !== Array.prototype) return TASK_MEMO_UNCACHEABLE;
    const len = val.length;
    const arr = new Array(len);
    for (let i = 0; i < len; i++) {
      const s = buildTaskMemoShape(val[i], depth + 1);
      if (s === TASK_MEMO_UNCACHEABLE) return TASK_MEMO_UNCACHEABLE;
      arr[i] = s;
    }
    return { arr };
  }
  if (Object.getPrototypeOf(val) !== Object.prototype) return TASK_MEMO_UNCACHEABLE;
  const keys = Object.keys(val);
  const len = keys.length;
  const vals = new Array(len);
  for (let i = 0; i < len; i++) {
    const s = buildTaskMemoShape(val[keys[i]], depth + 1);
    if (s === TASK_MEMO_UNCACHEABLE) return TASK_MEMO_UNCACHEABLE;
    vals[i] = s;
  }
  return { keys, vals };
}

function matchTaskMemoShape(val, shape) {
  if (shape === TASK_MEMO_UNCACHEABLE) return false;
  if (shape === null || typeof shape !== "object") return Object.is(val, shape);
  if (!val || typeof val !== "object" || typeof val.toJSON === "function") return false;
  if (shape.arr !== undefined) {
    if (!Array.isArray(val) || Object.getPrototypeOf(val) !== Array.prototype) return false;
    const arr = shape.arr, len = arr.length;
    if (val.length !== len) return false;
    for (let i = 0; i < len; i++) {
      if (!matchTaskMemoShape(val[i], arr[i])) return false;
    }
    return true;
  }
  if (Array.isArray(val) || Object.getPrototypeOf(val) !== Object.prototype) return false;
  const keys = Object.keys(val), skeys = shape.keys, len = skeys.length;
  if (keys.length !== len) return false;
  const svals = shape.vals;
  for (let i = 0; i < len; i++) {
    if (keys[i] !== skeys[i] || !matchTaskMemoShape(val[keys[i]], svals[i])) return false;
  }
  return true;
}

function clonePlainTaskProjection(v) {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) {
    const len = v.length;
    if (len === 0) return [];
    const out = new Array(len);
    for (let i = 0; i < len; i++) {
      const el = v[i];
      out[i] = el !== null && typeof el === "object" ? clonePlainTaskProjection(el) : el;
    }
    return out;
  }
  const out = { ...v };
  for (const k of Object.keys(out)) {
    const fv = out[k];
    if (fv !== null && typeof fv === "object") out[k] = clonePlainTaskProjection(fv);
  }
  return out;
}

function matchTerminalPublicTaskCache(task, c) {
  return c.id === task.id && c.sessionId === task.sessionId && c.status === task.status
    && c.executionPhase === task.executionPhase && c.waitingState === task.waitingState
    && c.deliveryState === task.deliveryState && c.dispatchRefused === task.dispatchRefused
    && c.stopRequested === task.stopRequested && c.queueDeadlineAt === task.queueDeadlineAt
    && c.mergedIntoTaskId === task.mergedIntoTaskId && c.engine === task.engine
    && c.model === task.model && c.memberId === task.memberId
    && c.nativeId === task.nativeId && c.turnId === task.turnId && c.responseMessageId === task.responseMessageId
    && c.createdAt === task.createdAt && c.startedAt === task.startedAt && c.finishedAt === task.finishedAt
    && c.editedAt === task.editedAt && c.error === task.error && c.errorCode === task.errorCode
    && c.stopReason === task.stopReason && c.executionEnded === task.executionEnded
    && c.workflowId === task.workflowId && c.stepIndex === task.stepIndex
    && c.resumedFrom === task.resumedFrom && c.resumedBy === task.resumedBy
    && c.restartBlockedReason === task.restartBlockedReason && c.pausedReason === task.pausedReason
    && c.deliveryError === task.deliveryError && c.durabilityPersisted === (task.durability?.persisted === false)
    && c.revertedAt === task.revertedAt
    && matchTaskMemoShape(task.input, c.inputShape)
    && matchTaskMemoShape(task.artifactIds, c.artifactIdsShape)
    && matchTaskMemoShape(task.memberSnapshot, c.memberSnapshotShape)
    && matchTaskMemoShape(task.groupTurn, c.groupTurnShape)
    && matchTaskMemoShape(task.errorInfo, c.errorInfoShape);
}

function formatPublicTask(task, files = null) {
  if (!task) return null;
  const st = task.status;
  const terminalMemoEligible = (st === "completed" || st === "failed" || st === "cancelled" || st === "interrupted")
    && (!files || (!(task.input?.attachments?.length) && !(task.input?.references?.length)))
    && !task.steerDelivery && !task.guideContinuation && !task.outputContinuation && !task.handoff;
  if (terminalMemoEligible) {
    const cached = terminalPublicTaskCache.get(task);
    if (cached && matchTerminalPublicTaskCache(task, cached)) {
      return clonePlainTaskProjection(cached.projected);
    }
  }
  const prio = taskPriority(task);
  const phase = executionPhase(task);
  const failureKind = taskFailureKind(task);
  const deliveryState = taskDeliveryState(task);
  const input = cloneJson(task.input || {});
  // Legacy tasks may contain a live connection UUID in place of a catalog
  // reference. Do not expose such values in a queue or recovery response.
  if (input.sshHostIds != null) {
    try { input.sshHostIds = normalizeSshHostIds(input.sshHostIds); }
    catch (error) {
      if (error.statusCode !== 400) throw error;
      delete input.sshHostIds;
      input.sshSelectionInvalid = true;
    }
  }
  let attachmentItems;
  if (files && task.input) {
    const attIds = Array.isArray(task.input.attachments) ? task.input.attachments : [];
    const refIds = Array.isArray(task.input.references) ? task.input.references : [];
    const refSet = new Set(refIds);
    const seen = new Set();
    const items = [];
    for (const fid of [...attIds, ...refIds]) {
      if (!fid || seen.has(fid)) continue;
      seen.add(fid);
      const rec = typeof files.get === "function" ? files.get(fid) : null;
      if (!rec || rec.sessionId !== task.sessionId) continue;
      items.push({
        ...publicMeta(rec),
        ...(rec.sourcePath ? { sourcePath: rec.sourcePath } : {}),
        isRef: refSet.has(fid) || Boolean(rec.sourcePath),
      });
    }
    if (items.length) attachmentItems = items;
  }
  const projected = {
    id: task.id,
    sessionId: task.sessionId,
    input,
    ...(attachmentItems ? { attachmentItems } : {}),
    status: task.status,
    executionPhase: phase,
    deliveryState,
    ...(phase === "waiting-for-children" || task.waitingState === "waiting_children" ? { waitingState: "waiting_children" } : {}),
    ...(failureKind ? { failureKind } : {}),
    ...(task.queueDeadlineAt ? { queueDeadlineAt: task.queueDeadlineAt } : {}),
    queueReason: task.status === "queued" && task.queueReason ? cloneJson(task.queueReason) : null,
    ...(task.status === "queued" ? {
      queueRank: queueRank(task),
      ...(prio > 0 ? { priority: prio, prioritizedAt: task.prioritizedAt || null } : {}),
      ...(steerBlocked(task) ? { steering: true } : {}),
    } : {}),
    ...(task.steerDelivery ? { steerDelivery: cloneJson(task.steerDelivery) } : {}),
    ...(task.guideContinuation ? { guideContinuation: cloneJson(task.guideContinuation) } : {}),
    ...(task.mergedIntoTaskId ? { mergedIntoTaskId: task.mergedIntoTaskId } : {}),
    engine: task.engine || null,
    model: task.model || null,
    memberId: task.memberId || task.input?.memberId || null,
    ...(task.memberSnapshot || task.input?.memberSnapshot ? { memberSnapshot: cloneJson(task.memberSnapshot || task.input.memberSnapshot) } : {}),
    ...(task.groupTurn || task.input?.groupTurn ? { groupTurn: cloneJson(task.groupTurn || task.input.groupTurn) } : {}),
    nativeId: task.nativeId || null,
    turnId: task.turnId || null,
    responseMessageId: task.responseMessageId || null,
    createdAt: task.createdAt,
    startedAt: task.startedAt || null,
    finishedAt: task.finishedAt || null,
    error: task.error || "",
    errorCode: task.errorCode || null,
    stopReason: task.stopReason || null,
    ...(outputContinuation(task.outputContinuation) ? { outputContinuation: outputContinuation(task.outputContinuation) } : {}),
    errorInfo: task.errorInfo ? normalizeErrorInfo(task.errorInfo) : null,
    executionEnded: typeof task.executionEnded === "boolean" ? task.executionEnded : null,
    workflowId: task.workflowId || null,
    stepIndex: Number.isInteger(task.stepIndex) ? task.stepIndex : null,
    resumedFrom: task.resumedFrom || null,
    resumedBy: task.resumedBy || null,
    ...(!task.resumedBy && task.restartBlockedReason ? { restartBlockedReason: task.restartBlockedReason } : {}),
    pausedReason: task.pausedReason || null,
    artifactIds: Array.isArray(task.artifactIds) ? task.artifactIds.slice() : [],
    deliveryError: task.deliveryError || null,
    ...(task.durability?.persisted === false ? { durability: { persisted: false, code: "STORE_DURABILITY_FAILED" } } : {}),
    handoff: task.handoff ? cloneJson(task.handoff) : null,
    revertedAt: task.revertedAt || null,
  };
  if (terminalMemoEligible) {
    const inputShape = buildTaskMemoShape(task.input, 0);
    const artifactIdsShape = buildTaskMemoShape(task.artifactIds, 0);
    const memberSnapshotShape = buildTaskMemoShape(task.memberSnapshot, 0);
    const groupTurnShape = buildTaskMemoShape(task.groupTurn, 0);
    const errorInfoShape = buildTaskMemoShape(task.errorInfo, 0);
    if (inputShape !== TASK_MEMO_UNCACHEABLE && artifactIdsShape !== TASK_MEMO_UNCACHEABLE
        && memberSnapshotShape !== TASK_MEMO_UNCACHEABLE && groupTurnShape !== TASK_MEMO_UNCACHEABLE
        && errorInfoShape !== TASK_MEMO_UNCACHEABLE) {
      terminalPublicTaskCache.set(task, {
        id: task.id, sessionId: task.sessionId, status: task.status,
        executionPhase: task.executionPhase, waitingState: task.waitingState,
        deliveryState: task.deliveryState, dispatchRefused: task.dispatchRefused,
        stopRequested: task.stopRequested, queueDeadlineAt: task.queueDeadlineAt,
        mergedIntoTaskId: task.mergedIntoTaskId, engine: task.engine,
        model: task.model, memberId: task.memberId,
        nativeId: task.nativeId, turnId: task.turnId, responseMessageId: task.responseMessageId,
        createdAt: task.createdAt, startedAt: task.startedAt, finishedAt: task.finishedAt,
        editedAt: task.editedAt, error: task.error, errorCode: task.errorCode,
        stopReason: task.stopReason, executionEnded: task.executionEnded,
        workflowId: task.workflowId, stepIndex: task.stepIndex,
        resumedFrom: task.resumedFrom, resumedBy: task.resumedBy,
        restartBlockedReason: task.restartBlockedReason, pausedReason: task.pausedReason,
        deliveryError: task.deliveryError, durabilityPersisted: task.durability?.persisted === false,
        revertedAt: task.revertedAt,
        inputShape, artifactIdsShape, memberSnapshotShape, groupTurnShape, errorInfoShape,
        projected: clonePlainTaskProjection(projected),
      });
    }
  }
  return projected;
}

function steerFailure(message, state = "unknown") {
  return Object.assign(fail(409, message), { code: state === "unknown" ? "STEER_DELIVERY_UNKNOWN" : "STEER_REJECTED", deliveryState: state });
}
function steerFingerprint(input, expectedTurnId) {
  return crypto.createHash("sha256").update(JSON.stringify([input, expectedTurnId])).digest("hex");
}
// The session index is keyed by client request id, not by queue item. Never
// borrow an ACK (or resolve someone else's receipt) on that key alone.
function queuedSteerReceipt(session, task) {
  const request = task.steerDelivery;
  if (!request?.requestId || !request.expectedTurnId || !hasOwn(session?.steerDeliveries || {}, request.requestId)) return null;
  const receipt = session.steerDeliveries[request.requestId];
  return receipt?.queuedTaskId === task.id && receipt.requestId === request.requestId
    && receipt.expectedTurnId === request.expectedTurnId ? receipt : null;
}
function queuedSteerMessage(session, task, receipt) {
  const { requestId, expectedTurnId, messageId } = task.steerDelivery;
  const id = messageId || receipt?.messageId;
  return session?.messages?.find(message => {
    if (!message.steer || message.role !== "user" || (id && message.id !== id)) return false;
    const delivery = message.groupSteerDeliveries?.[task.input?.memberId] || message;
    if (!delivery.steerRequestId) return !!id && !message.groupSteerDeliveries;
    return delivery.steerQueuedTaskId === task.id && delivery.steerRequestId === requestId && delivery.expectedTurnId === expectedTurnId;
  }) || null;
}
function continuationText(task, body) {
  const explicit = body && typeof body.text === "string" ? body.text.trim() : "";
  if (explicit) return explicit;
  const mode = (task && task.input && task.input.executionMode) || "read-only";
  const lines = [
    "请从中断处继续完成上一任务。",
    mode === "project"
      ? "不要重复已经完成的文件修改或命令；在当前项目已有结果上继续未完成部分。"
      : "不要重复已经给出的完整结论；补齐未完成的部分即可。",
  ];
  return lines.join("\n");
}

function lastAgentMessage(session, task) {
  if (!task) return null;
  const messages = (session && session.messages) || [];
  if (task.responseMessageId) {
    const byId = messages.find((m) => m && m.id === task.responseMessageId);
    if (byId && byId.role === "agent" && (!byId.taskId || byId.taskId === task.id)) return byId;
  }
  return messages.find((m) => m && m.role === "agent" && m.taskId === task.id) || null;
}

// A task that was started but whose request provably never reached the engine:
// the send was refused before an attempt existed (dispatchRefused, written by
// runTask at that moment), or the attempt ended before a turn was handed over
// (the engine failed to start, or it was stopped while preparing) — relay.send
// records `nativeRun` on the reply immediately before the hand-over and marks
// such a reply `executionEnded: true`. The engine holds nothing to "continue":
// a continuation must deliver the original request, exactly like a task that
// never started.
function neverReachedEngine(task, session) {
  if (!task || !task.startedAt || !["failed", "interrupted"].includes(task.status)) return false;
  if (task.dispatchRefused === true) return true;
  const msg = lastAgentMessage(session, task);
  return Boolean(msg && ["failed", "interrupted"].includes(msg.status) && msg.executionEnded === true && !msg.nativeRun && !msg.turnId);
}

function applyMessageToTask(task, session, msg) {
  if (!task) return task;
  if (session && task.sessionId && task.sessionId !== session.id) return task;
  if (msg && msg.laneSessionId && session && msg.laneSessionId !== session.id) return task;
  if (task.status === "cancelled") {
    task.queueReason = null;
    return task;
  }
  if (msg && (!msg.taskId || msg.taskId === task.id)) {
    const continuation = outputContinuation(msg.outputContinuation);
    if (continuation) task.outputContinuation = continuation;
    if (typeof msg.errorCode === "string" && msg.errorCode && (msg.errorCode !== "UNKNOWN" || !task.errorCode)) task.errorCode = msg.errorCode;
    if (msg.stopReason === "length") task.stopReason = msg.stopReason;
    if (msg.errorInfo) task.errorInfo = normalizeErrorInfo(msg.errorInfo);
    if (hasOwn(msg, "executionEnded")) task.executionEnded = typeof msg.executionEnded === "boolean" ? msg.executionEnded : null;
    else if (msg.errorInfo && hasOwn(msg.errorInfo, "executionEnded")) task.executionEnded = task.errorInfo.executionEnded;
    task.nativeId = msg.nativeId || task.nativeId || (session && session.nativeIds && task.engine && session.nativeIds[task.engine]) || (session && session.nativeId) || null;
    task.turnId = msg.turnId || task.turnId || null;
    task.responseMessageId = msg.id || task.responseMessageId || null;
    if (msg.engine) task.engine = msg.engine;
    if (msg.confirmedModel != null) task.model = msg.confirmedModel;
    else if (msg.model !== undefined && msg.model !== null) task.model = msg.model;
    if (hasOwn(msg, "resolvedModel") && msg.resolvedModel && typeof msg.resolvedModel === "object") {
      task.resolvedModel = { ...msg.resolvedModel };
    }
    if (Array.isArray(msg.artifacts)) task.artifactIds = msg.artifacts.slice();
    if (msg.deliveryError) task.deliveryError = msg.deliveryError;
    if (msg.status === "streaming" || msg.status === "stopping") {
      if (task.status === "queued" || task.status === "paused") task.status = "running";
      if (msg.status === "stopping" && (task.status === "running" || task.status === "stopping")) {
        task.status = "stopping";
      }
    } else if (msg.status === "completed") {
      task.status = hasOwn(task, "executionEnded") && task.executionEnded !== true ? "interrupted" : "completed";
      if (task.status === "completed") {
        task.error = "";
        if (task.executionEnded === true) delete task.errorInfo;
      } else task.error = msg.error || task.error || "原生执行是否结束尚未确认";
    } else if (msg.status === "interrupted") {
      task.status = "interrupted";
      if (msg.error) task.error = msg.error;
    } else if (msg.status === "failed") {
      task.status = "failed";
      task.error = msg.error || task.error || "任务失败";
    }
  }
  if (session && session.nativeIds && task.engine && session.nativeIds[task.engine]) {
    task.nativeId = task.nativeId || session.nativeIds[task.engine];
  }
  if (session?.stopState === "unconfirmed") task.executionPhase = "unconfirmed";
  else if (task.status === "stopping") task.executionPhase = "stop-requested";
  else if (task.status === "running" && msg) {
    const waiting = [msg.approvals, msg.userInputs, msg.interactionRequests].some(cards => Array.isArray(cards) && cards.some(card => card?.status === "pending" && card.isBlocking !== false));
    task.executionPhase = waiting ? "waiting-for-user" : msg.errorInfo?.retryable === true && msg.errorInfo?.retryAt ? "retrying"
      : msg.nativeRun || msg.turnId ? "running" : "preparing";
  }
  if (task.status !== "queued") task.queueReason = null;
  return task;
}

function createTaskScheduler(relay, options) {
  const opts = options || {};
  const store = relay.store;
  if (!store.state.tasks || typeof store.state.tasks !== "object") store.state.tasks = {};
  let recoveredSteering = false;
  for (const task of Object.values(store.state.tasks)) {
    if (!steerBlocked(task)) continue;
    if (task.status === "paused" && ["restart", "shutdown"].includes(task.pausedReason)) {
      task.status = "queued"; task.pausedReason = null;
      recoveredSteering = true;
    }
    // Older releases saved the native result before updating the queue item.
    const session = store.state.sessions?.[task.sessionId];
    const receipt = queuedSteerReceipt(session, task);
    if (task.status === "queued" && ["accepted", "rejected"].includes(receipt?.state)) {
      if (receipt.state === "accepted") {
        delete task.steerDelivery.error;
        acceptSteeredTask(task, { id: receipt.messageId });
      } else {
        recordSteerFailure(task, receipt);
      }
      const latest = session.steerDelivery;
      if (latest?.requestId === receipt.requestId && latest.queuedTaskId === task.id && latest.expectedTurnId === receipt.expectedTurnId) {
        session.steerDelivery = receipt;
      }
      recoveredSteering = true;
    } else if (task.steerDelivery.state === "submitting") {
      task.steerDelivery.state = "unknown";
      task.steerDelivery.error = "服务重启前引导回执未确认，请核对原轮次";
      recoveredSteering = true;
    }
  }
  for (const session of Object.values(store.state.sessions || {})) {
    const receipts = Object.values(session?.steerDeliveries || {});
    if (session?.steerDelivery) receipts.push(session.steerDelivery);
    for (const receipt of receipts) if (receipt?.state === "submitting") {
      receipt.state = "unknown"; receipt.error = "服务重启前引导回执未确认，请核对原轮次";
      recoveredSteering = true;
    }
  }
  const publicTask = (task) => formatPublicTask(task, relay.files);
  const listeners = new Set();
  const runWaiters = new Map();
  let closed = false;
  let pumping = false;
  let kickScheduled = false;
  const activeRuns = new Map();
  const queueOrder = createQueueOrder();
  let queueExpiryTimer = null;
  const journalRetries = new Map();

  function clearJournalRetry(taskId) {
    const retry = journalRetries.get(taskId);
    if (!retry) return;
    if (retry.timer) clearTimeout(retry.timer);
    journalRetries.delete(taskId);
  }

  // A transient journal read failure may have no corresponding session event.
  // Only wake the scheduler: normal FIFO, expiry and admission checks still apply.
  function retryJournalRead(task, error) {
    if (closed) return;
    const taskId = task.id;
    const previous = journalRetries.get(taskId);
    const retry = { delay: Math.min(30000, previous ? previous.delay * 2 : 1000) };
    journalRetries.set(taskId, retry);
    retry.timer = setTimeout(() => {
      retry.timer = null;
      if (!closed && store.state.tasks[taskId]?.status === "queued") kick();
      else clearJournalRetry(taskId);
    }, retry.delay);
    retry.timer.unref?.();
    if (!previous) reportSchedulerFailure(error, task);
  }

  function clock() {
    return nowIso(opts.now);
  }

  function persist() {
    if (typeof relay.saveNow === "function") relay.saveNow();
    else store.save();
  }

  function persistSoon() {
    if (typeof relay.saveSoon === "function") relay.saveSoon();
    else persist();
  }

  function persistenceReady() {
    return typeof relay.persistenceHealth !== "function" || relay.persistenceHealth().writable === true;
  }

  function assertPersistenceWritable() {
    if (typeof relay.assertPersistenceWritable === "function") return relay.assertPersistenceWritable();
    if (typeof store.assertWritable === "function") return store.assertWritable();
    if (!persistenceReady()) throw Object.assign(fail(503, "持久化尚未就绪，不能接受新任务"), { code: "STORE_DURABILITY_FAILED" });
  }

  function persistenceFailed(task, error) {
    if (task) task.durability = { persisted: false, code: "STORE_DURABILITY_FAILED" };
    relay.emitPersistenceHealth?.();
    return error;
  }

  function reportSchedulerFailure(error, task) {
    if (!persistenceReady() || /^STORE_/.test(error?.code || "")) persistenceFailed(task, error);
    else relay.emitGlobal?.("scheduler-error", { taskId: task?.id || null, code: "SCHEDULER_FAILED" });
  }

  function persistControl(task) {
    delete task.durability;
    try { persist(); return true; }
    catch (error) { persistenceFailed(task, error); return false; }
  }

  function assertProjectAvailable(session) {
    relay.assertRevertProjectAvailable?.(session?.project);
    relay.assertSessionProjectReady?.(session);
  }

  function checkNativeBinding(input) {
    if (typeof relay.nativeExecutionBinding !== "function") return;
    const actual = relay.nativeExecutionBinding(input.engine);
    if (actual == null) return;
    if (typeof input.nativeBindingHash !== "string" || !/^[a-f0-9]{64}$/.test(input.nativeBindingHash)) {
      throw Object.assign(fail(409, "旧任务缺少受理时接入绑定，请核对后重新提交"), { code: "NATIVE_BINDING_UNVERIFIED" });
    }
    if (input.nativeBindingHash !== actual) throw Object.assign(fail(409, "接入执行配置已变化，请核对后重新提交"), { code: "NATIVE_BINDING_CHANGED" });
    relay.assertNativeExecutionBinding?.(input.engine, input.nativeBindingHash);
  }

  function checkModelToolConfiguration(input) {
    if (typeof relay.modelToolConfigurationBinding !== "function") return;
    const actual = relay.modelToolConfigurationBinding();
    if (!hasOwn(input, "modelToolConfigurationHash") && relay.modelToolConfigurationDefaultOff?.() === true) {
      // Legacy tasks predate the networking feature. Only an explicit trusted
      // all-off configuration can be adopted without granting new capability.
      input.modelToolConfigurationHash = actual;
      input.modelToolConfigurationAcceptance = "network-default-off";
    }
    if (typeof input.modelToolConfigurationHash !== "string" || !/^[a-f0-9]{64}$/.test(input.modelToolConfigurationHash)) {
      throw Object.assign(fail(409, "旧任务缺少受理时联网工具配置，不能推断新权限；请核对后重新提交"), { code: "MODEL_TOOL_BINDING_UNVERIFIED" });
    }
    if (input.modelToolConfigurationHash !== actual) {
      throw Object.assign(fail(409, "模型工具配置已变化，原任务未启动；请核对后重新提交"), { code: "MODEL_TOOL_BINDING_CHANGED" });
    }
  }

  function pauseBeforeDispatch(task, error) {
    task.status = "paused";
    task.pausedReason = error?.code === "NATIVE_BINDING_UNVERIFIED" ? "native-binding-unverified"
      : error?.code === "MODEL_TOOL_BINDING_UNVERIFIED" ? "model-tool-binding-unverified"
      : error?.code === "MODEL_TOOL_BINDING_CHANGED" ? "model-tool-binding-changed"
      : error?.code === "PI_CACHE_POLICY_INVALID" ? "pi-cache-policy-invalid"
      : error?.code === "ENGINE_UNAVAILABLE" ? "native-binding-disabled"
      : ["PROJECT_PATH_UNAVAILABLE", "PROJECT_PATH_REPLACED"].includes(error?.code) ? "project-path-unavailable"
      : error?.code === "REVERT_RECOVERY_REQUIRED" ? "project-recovery-required" : "native-binding-changed";
    task.queueReason = null;
    task.error = String(error?.message || "任务准入配置已变化，请核对后重新提交");
    task.errorCode = error?.code || "TASK_ADMISSION_REFUSED";
    task.dispatchRefused = true;
    task.executionEnded = true;
    persist(); emitTask(task); notifySettled(task);
  }

  function eventPayload(task) {
    const session = store.state.sessions[task.sessionId];
    return {
      type: "task",
      task: publicTask(task),
      message: lastAgentMessage(session, task) || null,
    };
  }

  function latestTaskFrame(id) {
    return () => {
      const task = store.state.tasks[id];
      return task ? eventFrame("task", eventPayload(task)) : null;
    };
  }

  function emitTask(task) {
    let frame;
    for (const listener of listeners) {
      if (listener.taskId && listener.taskId !== task.id) continue;
      // In-process waiters only need to recheck state. They never consume SSE
      // or the potentially large response message embedded in a task frame.
      if (listener.notify) {
        listener.notify();
        continue;
      }
      listener.writer.send(task.id, () => frame ??= eventFrame("task", eventPayload(task)), latestTaskFrame(task.id));
    }
    if (typeof opts.onEmit === "function") {
      try { opts.onEmit(task); } catch (_) {}
    }
  }

  const settledTaskIds = new Set();

  function notifySettled(task) {
    if (!task || !task.id) return false;
    clearJournalRetry(task.id);
    const first = !settledTaskIds.has(task.id);
    settledTaskIds.add(task.id);
    const waiters = runWaiters.get(task.id);
    if (waiters) {
      runWaiters.delete(task.id);
      for (const resolve of waiters) {
        try { resolve(); } catch (_) {}
      }
    }
    if (first && typeof opts.onSettled === "function") {
      try { opts.onSettled(task); } catch (_) {}
    }
    return first;
  }

  function waitSettled(task) {
    if (!task || !["queued", "running", "stopping"].includes(task.status)) return Promise.resolve();
    return new Promise((resolve) => {
      const list = runWaiters.get(task.id) || [];
      list.push(resolve);
      runWaiters.set(task.id, list);
    });
  }

  function get(id) {
    const task = store.state.tasks[id];
    if (!task) throw fail(404, "任务不存在");
    return task;
  }

  function list(filter) {
    const f = filter || {};
    if (f.ids instanceof Set) {
      const subset = [];
      for (const id of f.ids) {
        if (hasOwn(store.state.tasks, id) && store.state.tasks[id]) subset.push(store.state.tasks[id]);
      }
      subset.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
      return subset.map(publicTask);
    }
    let items = Object.values(store.state.tasks);
    if (f.sessionId) items = items.filter((t) => t.sessionId === f.sessionId);
    if (f.status) items = items.filter((t) => t.status === f.status);
    if (f.workflowId) items = items.filter((t) => t.workflowId === f.workflowId);
    items.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    if (Number.isInteger(f.limit) && f.limit > 0) {
      f.onTotal?.(items.length);
      items = items.slice(-f.limit);
    }
    return items.map(publicTask);
  }

  function submittedPrompt(task) {
    if (task.workflowId || task.handoff || task.input.command || task.groupTurn?.kind === "handoff" ||
        store.state.sessions[task.sessionId]?.managedOrigin) return "";
    // A legacy queued brief has no trustworthy boundary after a role edit.
    if (task.input.memberBriefHash && !task.input.spaceBrief && task.briefLength == null) return "";
    return String(task.input.text || "").slice(task.briefLength || 0);
  }

  function acceptedTargets(task) {
    return { hash: task.sshTargetHash, text: task.useWorkflowGoal
      ? store.state.workflows[task.workflowId]?.goal || "" : submittedPrompt(task) };
  }

  function findByClientRequest(sessionId, clientRequestId) {
    if (!clientRequestId) return null;
    return Object.values(store.state.tasks).find((t) => (
      t.sessionId === sessionId && t.input && t.input.clientRequestId === clientRequestId
    )) || null;
  }

  function currentJobs(excludeReservationTaskId) {
    const jobs = relay.jobs instanceof Map ? [...relay.jobs.values()] : (relay.job ? [relay.job] : []);
    const bySession = new Map(jobs.filter(Boolean).map((job) => [job.sessionId, job]));
    for (const [taskId, run] of activeRuns) {
      if (taskId === excludeReservationTaskId) continue;
      if (!bySession.has(run.reservation.sessionId)) bySession.set(run.reservation.sessionId, run.reservation);
    }
    return [...bySession.values()];
  }

  function jobForSession(sessionId) {
    if (typeof relay.getJob === "function") return relay.getJob(sessionId);
    if (relay.jobs instanceof Map) return relay.jobs.get(sessionId) || null;
    return relay.job && relay.job.sessionId === sessionId ? relay.job : null;
  }

  // Build once per synchronous selection, only if a candidate needs capacity.
  // A recovering workflow blocks only its owner, checked below before capacity.
  function passReservations(excludeReservationTaskId) {
    let snapshot;
    return () => snapshot ??= collectReservations(currentJobs(excludeReservationTaskId), store.state.sessions);
  }

  function currentQueueReason(task, reservations) {
    const session = store.state.sessions[task.sessionId];
    if (session && session.stopState === "unconfirmed") return { code: "session-busy", unconfirmedSessionId: session.id };
    if (steerBlocked(session)) return { code: "steer-unconfirmed", requestId: session.steerDelivery.requestId };
    if (hasDirectSessionRun(session, jobForSession(task.sessionId))) return { code: "session-busy" };
    if (typeof relay.isSessionPreparing === "function" && relay.isSessionPreparing(task.sessionId) && !activeRuns.has(task.id)) {
      return { code: "session-busy" };
    }
    if (typeof relay.isSwitchExecutionActive === "function" && relay.isSwitchExecutionActive(task.sessionId)) {
      return { code: "session-busy" };
    }
    return evaluateReservations(task.input, task.sessionId, store.state.settings, reservations(), store.state.sessions).reason;
  }

  function updateQueueReason(task, reason) {
    if (!persistenceReady()) return;
    const changed = JSON.stringify(task.queueReason || null) !== JSON.stringify(reason);
    task.queueReason = reason;
    if (!changed) return;
    persistSoon();
    emitTask(task);
  }

  function findNextQueued() {
    const reservations = passReservations();
    const heads = queueOrder.heads(store.state.tasks, store.state.sessions, (task, held) => {
      updateQueueReason(task, held || currentQueueReason(task, reservations));
    });
    for (const task of heads) {
      if (!persistenceReady() || journalRetries.get(task.id)?.timer) continue;
      const reason = currentQueueReason(task, reservations);
      updateQueueReason(task, reason);
      if (reason !== null) continue;
      if (typeof relay.canRunTask !== "function" || relay.canRunTask(task.input, task.sessionId) !== false) return task;
    }
    return null;
  }

  function attachmentInUse(id) {
    for (const workflow of Object.values(store.state.workflows || {})) {
      if ([...(workflow.attachments || []), ...(workflow.references || [])].includes(id)) return true;
    }
    for (const task of Object.values(store.state.tasks)) {
      const ids = (task.input && task.input.attachments) || [];
      if (ids.includes(id) || task.input?.references?.some?.(item => (item?.id ?? item) === id)) return true;
    }
    for (const session of Object.values(store.state.sessions || {})) {
      if (Object.values(session.steerDeliveries || {}).some(receipt =>
        receipt?.state === "accepted" && receipt.draftFiles?.ids?.includes(id))) return true;
      for (const msg of peekMessages(session) || []) {
        if ((msg.attachments || []).some((a) => a && a.id === id)) return true;
      }
      for (const a of session.draftAttachments || []) {
        if (a && a.id === id) return true;
      }
    }
    return false;
  }

  function clearSubmittedDraft(session, body, input) {
    consumeSubmittedDraft(session, body, new Set(input.attachments));
    touchSession(session, { now: clock() });
  }

  function recordTaskActivity(task, session) {
    if (!session || !task.finishedAt) return;
    const previous = Date.parse(session.lastActivityAt);
    const finished = Date.parse(task.finishedAt);
    if (Number.isFinite(previous) && previous >= finished) return;
    touchSession(session, { now: task.finishedAt, activity: true });
    if (typeof relay.emitSession === "function") relay.emitSession(session, { changedMessageIds: [] });
  }

  function settleFromSession(task, session) {
    if (task.status === "cancelled") {
      task.queueReason = null;
      task.finishedAt = task.finishedAt || clock();
      return lastAgentMessage(session, task);
    }
    const msg = lastAgentMessage(session, task);
    if (!msg) {
      if (task.status === "running" || task.status === "queued" || task.status === "stopping") {
        task.status = "failed";
        task.queueReason = null;
        task.error = task.error || "未收到回合结果";
        task.finishedAt = clock();
      }
      return null;
    }
    applyMessageToTask(task, session, msg);
    if (task.status === "running" || task.status === "queued" || task.status === "stopping") {
      if (msg.status === "completed") task.status = "completed";
      else if (msg.status === "interrupted") task.status = "interrupted";
      else if (msg.status === "failed" || msg.error) {
        task.status = "failed";
        task.error = msg.error || task.error || "任务失败";
      }
    }
    if (task.status === "completed" || task.status === "failed" || task.status === "interrupted" || task.status === "cancelled") {
      task.finishedAt = task.finishedAt || (msg && msg.finishedAt) || clock();
    }
    return msg;
  }

  async function runTask(task) {
    if (closed || task.status !== "queued" || !persistenceReady()) return;
    const session = store.state.sessions[task.sessionId];
    if (!session) {
      task.status = "failed";
      task.queueReason = null;
      task.error = "会话不存在";
      task.finishedAt = clock();
      persist();
      emitTask(task);
      notifySettled(task);
      return;
    }
    if (hasDirectSessionRun(session, jobForSession(task.sessionId)) || session.stopState === "unconfirmed") {
      updateQueueReason(task, session.stopState === "unconfirmed" ? { code: "session-busy", unconfirmedSessionId: session.id } : { code: "session-busy" });
      return;
    }
    if (typeof relay.isSwitchExecutionActive === "function" && relay.isSwitchExecutionActive(task.sessionId)) {
      updateQueueReason(task, { code: "session-busy" });
      return;
    }
    if (Number.isSafeInteger(task.bindingSwitchSeq) && (session.bindingSwitchSeq || 0) !== task.bindingSwitchSeq
      && !task.handoff && !task.workflowId) {
      task.status = "failed";
      task.queueReason = null;
      task.errorCode = "BINDING_SWITCHED";
      task.error = "会话执行绑定已切换，旧绑定排队任务未启动执行";
      task.dispatchRefused = true;
      task.executionEnded = true;
      task.errorInfo = normalizeErrorInfo({ category: "runtime", retryable: false, executionEnded: true });
      task.finishedAt = clock();
      recordTaskActivity(task, session);
      persist();
      emitTask(task);
      notifySettled(task);
      return;
    }
    try {
      assertProjectAvailable(session);
      clearJournalRetry(task.id);
      checkNativeBinding(task.input); checkModelToolConfiguration(task.input);
      if (task.input.engine === "pi") taskPiCachePolicy(task.input);
    }
    catch (error) {
      if (error?.code === "REVERT_JOURNAL_UNAVAILABLE") return retryJournalRead(task, error);
      if (!["NATIVE_BINDING_UNVERIFIED", "NATIVE_BINDING_CHANGED", "MODEL_TOOL_BINDING_UNVERIFIED", "MODEL_TOOL_BINDING_CHANGED", "ENGINE_UNAVAILABLE", "REVERT_RECOVERY_REQUIRED", "PI_CACHE_POLICY_INVALID", "PROJECT_PATH_UNAVAILABLE", "PROJECT_PATH_REPLACED"].includes(error?.code)) throw error;
      pauseBeforeDispatch(task, error); return;
    }
    if (task.resumedFrom && task.nativeId) {
      const currentNativeId = session.nativeIds?.[task.input.engine] || (session.engine === task.input.engine ? session.nativeId : null);
      if (currentNativeId !== task.nativeId) {
        task.status = "failed";
        task.queueReason = null;
        task.error = "原生会话绑定已变化，不能恢复旧 attempt";
        task.executionEnded = true;
        task.errorInfo = normalizeErrorInfo({category: "runtime", retryable: false, executionEnded: true});
        task.finishedAt = clock();
        recordTaskActivity(task, session);
        persist(); emitTask(task); notifySettled(task);
        return;
      }
    }
    const queuedState = { ...task };
    task.status = "running";
    task.executionPhase = "preparing";
    task.queueReason = null;
    task.startedAt = task.startedAt || clock();
    task.error = "";
    delete task.durability;
    try { persist(); }
    catch (error) {
      for (const key of Object.keys(task)) if (!hasOwn(queuedState, key)) delete task[key];
      Object.assign(task, queuedState);
      persistenceFailed(task, error);
      throw error;
    }
    emitTask(task);
    try {
      // The queue freezes execution preferences, but space policy stays live.
      // Recheck before any adapter/model work, including when send is replaced.
      validateSpaceExecution(relay, session, task.input, { startingTurn: true, workflow: Boolean(task.workflowId) });
      relay.sshChat?.assertTurn(task.sessionId, task.sshTurnBinding);
      const extra = {
        [SPACE_PREPARED]: true,
        [SSH_TURN_BINDING]: task.sshTurnBinding || null,
        [USER_PROMPT]: submittedPrompt(task),
        [PLUGIN_BINDING]: task.pluginCommandHash || null,
        [ACCEPTED_TARGETS]: acceptedTargets(task),
        ...(task.input.nativeBindingHash ? { [NATIVE_EXECUTION_BINDING]: task.input.nativeBindingHash } : {}),
        ...(task.input.modelToolConfigurationHash ? { [MODEL_TOOL_CONFIGURATION_BINDING]: task.input.modelToolConfigurationHash } : {}),
        memberId: task.input.memberId || null,
        ...(task.input.memberSnapshot || task.memberSnapshot ? { memberSnapshot: cloneJson(task.input.memberSnapshot || task.memberSnapshot) } : {}),
        ...(task.input.memberBriefHash ? { memberBriefHash: task.input.memberBriefHash } : {}),
        ...(task.input.groupContext ? { groupContext: task.input.groupContext } : {}),
        ...(Array.isArray(task.input.parallelPeers) && task.input.parallelPeers.length ? { parallelPeers: task.input.parallelPeers.slice() } : {}),
        ...(task.input.groupTurn || task.groupTurn ? { groupTurn: cloneJson(task.input.groupTurn || task.groupTurn) } : {}),
        ...(task.input.spaceBrief ? { spaceBrief: task.input.spaceBrief } : {}),
        ...(task.input.command ? { command: task.input.command, [COMMAND_PLAN]: task.commandPlan } : {}),
        engine: task.input.engine,
        ...(task.input.engine === "pi" ? { [PI_CONTEXT_SNAPSHOT]: task.input.piContextSnapshot || legacyTaskContext(task) } : {}),
        ...(task.input.engine === "pi" ? { [PI_CACHE_POLICY]: Object.freeze(taskPiCachePolicy(task.input)) } : {}),
        model: task.input.model,
        sourceConnectionId: task.input.sourceConnectionId,
        sourceConnectionRevision: task.input.sourceConnectionRevision,
        accountConnectionId: task.input.accountConnectionId,
        effort: task.input.effort,
        executionMode: task.input.executionMode,
        outputStyle: task.input.outputStyle,
        showThoughts: task.input.showThoughts,
        attachments: (task.input.attachments || []).slice(),
        references: task.input.references,
        skillNames: (task.input.skillNames || []).slice(),
        mcpServerNames: (task.input.mcpServerNames || []).slice(),
        ...(Array.isArray(task.input.sshHostIds) && task.input.sshHostIds.length ? { sshHostIds: task.input.sshHostIds.slice() } : {}),
        ...(task.input.collaborationMode ? { collaborationMode: task.input.collaborationMode } : {}),
        keepDraft: true,
        taskId: task.id,
        [require("./image-input").IMAGE_EVIDENCE]: task.input.imageEvidence || null,
        ...(task.resumedFrom && task.nativeId ? { resumeNativeId: task.nativeId } : {}),
        ...(task.redeliverOf ? { redeliverOf: task.redeliverOf } : {}),
        startedAt: task.startedAt,
        ...(task.handoff ? { handoff: cloneJson(task.handoff), skipContextTransfer: true } : {}),
        ...(task.guideContinuation ? { guideContinuation: cloneJson(task.guideContinuation) } : {}),
        ...(task.input.skipContextTransfer ? { skipContextTransfer: true } : {}),
      };
      const result = await relay.send(task.sessionId, task.input.text, extra);
      settleFromSession(task, result || relay.getSession(task.sessionId));
    } catch (err) {
      const busy = err && err.statusCode === 409 && /进行中/.test(String(err.message || ""));
      if (busy && !closed && task.status !== "stopping") {
        task.status = "queued";
        task.queueReason = currentQueueReason(task, passReservations(task.id));
        task.startedAt = null;
        persist();
        emitTask(task);
        return;
      }
      const live = store.state.sessions[task.sessionId];
      const reply = live ? settleFromSession(task, live) : null;
      if (err && err.errorInfo) {
        task.errorInfo = normalizeErrorInfo(err.errorInfo);
        task.executionEnded = task.errorInfo.executionEnded;
      }
      if (!reply && task.stopRequested && err?.code === "PREPARATION_CANCELLED") {
        task.status = "interrupted";
        task.executionEnded = true;
        task.error = "已在准备期间停止，未启动原生执行";
        task.finishedAt = clock();
      }
      if (!reply && task.status === "failed") task.error = String(err && err.message ? err.message : err);
      // The send was refused before an attempt (and its reply) existed: nothing
      // ran, so there is nothing whose end could be unknown.
      if (!reply && task.status !== "cancelled" && !jobForSession(task.sessionId)) {
        task.dispatchRefused = true;
        task.executionEnded = true;
        if (["TEAM_MODEL_NOT_LISTED", "MODEL_UNAVAILABLE", "SSH_BINDING_CHANGED", "SSH_HOST_AMBIGUOUS", "SSH_HOST_NOT_FOUND", "SSH_TARGET_CHANGED",
          "PLUGIN_COMMAND_CHANGED", "PLUGIN_COMMAND_AMBIGUOUS", "PLUGIN_COMMAND_UNAVAILABLE", "PLUGIN_COMMAND_CONFLICT"].includes(err?.code)) task.errorCode = err.code;
      }
      if (task.status === "running" || task.status === "queued" || task.status === "stopping") {
        task.status = "failed";
        task.error = String(err && err.message ? err.message : err);
        task.finishedAt = clock();
      }
    }
    if (task.status === "running" || task.status === "stopping") {
      if (task.status === "stopping") {
        task.status = "interrupted";
        task.error = task.error || "停止未确认";
      } else {
        task.status = "failed";
        task.error = task.error || "未收到明确终态";
      }
      task.finishedAt = clock();
    }
    recordTaskActivity(task, store.state.sessions[task.sessionId]);
    if (task.status !== "queued") task.queueReason = null;
    persist();
    emitTask(task);
    notifySettled(task);
  }

  function clearQueueExpiryTimer() {
    if (queueExpiryTimer) {
      clearTimeout(queueExpiryTimer);
      queueExpiryTimer = null;
    }
  }

  function sweepExpiredQueue() {
    if (closed || !persistenceReady()) return false;
    const nowMs = Date.parse(clock());
    let expiredAny = false;
    let nextWakeMs = Infinity;
    for (const task of Object.values(store.state.tasks || {})) {
      if (!task || task.status !== "queued" || task.startedAt || !task.queueDeadlineAt) continue;
      const deadlineMs = Date.parse(task.queueDeadlineAt);
      if (!Number.isFinite(deadlineMs)) continue;
      if (steerBlocked(task)) {
        // Steer delivery is in flight ("submitting") or unconfirmed ("unknown"):
        // never fabricate dispatchRefused / TASK_QUEUE_TIMEOUT until delivery is
        // confirmed rejected or explicitly resolved as not-delivered.
        if (task.steerDelivery?.state === "unknown" && nowMs >= deadlineMs && !task.steerDelivery.queueDeadlineReachedAt) {
          task.steerDelivery = { ...task.steerDelivery, queueDeadlineReachedAt: clock() };
          persistSoon();
          emitTask(task);
        } else if (task.steerDelivery?.state === "submitting" && deadlineMs > nowMs && deadlineMs < nextWakeMs) {
          nextWakeMs = deadlineMs;
        }
        continue;
      }
      if (nowMs >= deadlineMs) {
        task.status = "failed";
        task.queueReason = null;
        task.errorCode = "TASK_QUEUE_TIMEOUT";
        task.error = "排队等待超过设定时限，任务未启动执行";
        task.dispatchRefused = true;
        task.executionEnded = true;
        task.finishedAt = clock();
        recordTaskActivity(task, store.state.sessions[task.sessionId]);
        persistControl(task);
        emitTask(task);
        notifySettled(task);
        expiredAny = true;
      } else if (deadlineMs < nextWakeMs) {
        nextWakeMs = deadlineMs;
      }
    }
    clearQueueExpiryTimer();
    if (Number.isFinite(nextWakeMs) && !closed) {
      const waitMs = Math.max(10, Math.min(60000, nextWakeMs - nowMs));
      queueExpiryTimer = setTimeout(() => {
        queueExpiryTimer = null;
        if (!closed) {
          sweepExpiredQueue();
          kick();
        }
      }, waitMs);
      if (queueExpiryTimer.unref) queueExpiryTimer.unref();
    }
    return expiredAny;
  }

  function tick() {
    if (closed || pumping || !persistenceReady()) return;
    pumping = true;
    try {
      sweepExpiredQueue();
      while (!closed && persistenceReady()) {
        const next = findNextQueued();
        if (!next) break;
        const session = store.state.sessions[next.sessionId];
        const run = {
          reservation: {
            sessionId: next.sessionId,
            taskId: next.id,
            engine: next.input.engine,
            sourceConnectionId: next.input.sourceConnectionId,
            accountConnectionId: next.input.accountConnectionId,
            executionMode: next.input.executionMode,
            project: session && session.project,
            startedAt: clock(),
          },
          promise: null,
        };
        activeRuns.set(next.id, run);
        queueOrder.dispatched(next.sessionId, store.state.sessions);
        run.promise = runTask(next).catch(error => reportSchedulerFailure(error, next)).finally(() => {
          activeRuns.delete(next.id);
          // 409 竞争后等待下次会话事件，避免不断重新发起同一个任务。
          // 日志退避期间不占用执行名额，释放预留后让其他会话继续。
          if (next.status !== "queued" || journalRetries.get(next.id)?.timer) kick();
        });
      }
    } finally {
      pumping = false;
    }
  }

  function kick() {
    if (closed || kickScheduled) return;
    kickScheduled = true;
    Promise.resolve().then(() => {
      kickScheduled = false;
      tick();
    }).catch(error => reportSchedulerFailure(error));
  }

  function legacyTaskContext(task) {
    const input = task.input || {};
    const source = input.sourceConnectionId && relay.modelSources?.get(input.sourceConnectionId) || { api: "openai-completions", models: [] };
    if (input.sourceConnectionRevision == null || source.revision !== input.sourceConnectionRevision) throw fail(409, "缺少匹配的历史来源版本，不能推断旧任务的输出预算");
    const model = source.models?.find(row => row.id === input.model) || (!input.model ? source.models?.[0] : null) || { id: input.model || "" };
    return legacyPiContext(model, source.api, source);
  }

  function enqueue(body, enqueueOpts) {
    const deferPersist = Boolean(enqueueOpts && enqueueOpts.deferPersist);
    if (closed) throw fail(409, "服务正在关闭");
    assertPersistenceWritable();
    assertModelCallsAllowed(relay);
    if (body?.resumedFrom && body[RESUME_ACCEPTANCE] !== true) throw fail(400, "续办任务必须通过恢复接口创建");
    commandFrom(body, body && body.text);
    const sessionId = String(body && body.sessionId || "");
    relay.assertSessionContentAvailable?.(sessionId);
    const session = relay.getSession(sessionId);
    // A retry reads the receipt already accepted under its original binding.
    // It must not be re-frozen against changed settings or create a second task.
    const priorId = body?.clientRequestId == null ? null : String(body.clientRequestId);
    const prior = findByClientRequest(sessionId, priorId);
    if (prior && !prior.input?.command && !commandFrom(body, body?.text)) {
      if ((prior.input?.literalBody === true) !== (body.literalBody === true)) throw fail(409, "请求编号已用于不同的插件指令解析方式");
      checkRetry(prior.submissionKey, body, submittedSpaceText(body));
      return publicTask(prior);
    }
    if (relay.closing || relay.appExitScheduled) {
      throw Object.assign(fail(409, "服务即将退出，本次提交未入队，请在重启后重试"), { code: "APP_EXIT_PENDING" });
    }
    if (steerBlocked(session)) throw steerFailure("上一条引导的受理结果待核对，暂不能再发送或排队");
    if (typeof relay.isSwitchExecutionActive === "function" && relay.isSwitchExecutionActive(sessionId)) {
      throw Object.assign(fail(409, "当前对话正在切换模型，请等待切换完成后再发送"), { code: "SWITCH_IN_PROGRESS" });
    }
    if (body && hasOwn(body, "expectedBindingSwitchSeq") && body.expectedBindingSwitchSeq != null) {
      if (!Number.isSafeInteger(body.expectedBindingSwitchSeq) || body.expectedBindingSwitchSeq < 0) {
        throw fail(400, "expectedBindingSwitchSeq 必须是非负整数");
      }
      if (body.expectedBindingSwitchSeq !== (session.bindingSwitchSeq || 0)) {
        throw Object.assign(fail(409, "提交期间会话执行绑定已切换，请以当前绑定重新发送"), {
          code: "BINDING_SWITCHED_DURING_PREPARATION",
        });
      }
    }
    const settings = store.state.settings || {};
    const prepared = prepareSpaceInput(relay, session, body, { workflow: Boolean(body && body.workflowId) });
    const input = snapshotInput(prepared, session, settings, store.state.projects);
    const generated = body.workflowId || body.handoff || input.groupTurn?.kind === "handoff" || session.managedOrigin || input.command;
    const prompt = generated ? "" : String(body[USER_PROMPT] ?? submittedSpaceText(prepared) ?? "");
    const pluginCommandHash = !input.literalBody && relay.resolvePluginCommand?.(session, input.engine, prompt, body[PLUGIN_BINDING])?.hash;
    const selection = body[ACCEPTED_TARGETS];
    const submissionKey = requestKey(prepared, prompt);
    const sshTargetHash = selection?.hash || freezeTargets(body[SSH_CATALOG], input.sshHostIds, prompt);
    if (enqueueOpts?.batch && input.groupTurn?.addressed && input.text !== body.text && input.text.endsWith(body.text)) {
      input.groupTurn.briefLength = input.text.length - body.text.length;
    }
    // The internal target never comes from the HTTP body. Resume preserves the
    // old target, including a legacy task's absence of any SSH context.
    let sshTurnBinding = null;
    if (body.resumedFrom) {
      sshTurnBinding = store.state.tasks[body.resumedFrom]?.sshTurnBinding;
      relay.sshChat?.assertTurn(sessionId, sshTurnBinding);
    } else if (ordinarySshTurn(session, body, input.text)) {
      sshTurnBinding = relay.sshChat?.freezeTurn(sessionId);
    }
    relay.managedAgents?.assertChildBinding(session, input);
    if (typeof relay.assertNativeHistoryWritable === "function") relay.assertNativeHistoryWritable(session, input.engine);
    if (!String(input.text || "").trim() && !(input.attachments && input.attachments.length)) {
      throw fail(400, "请输入消息或添加附件");
    }
    assertAttachmentLimits(input.attachments.map(id => {
      const rec = relay.files && relay.files.get(id);
      if (!rec || rec.sessionId !== sessionId) throw fail(400, "附件无效");
      return rec;
    }));
    if (input.clientRequestId) {
      const existing = findByClientRequest(sessionId, input.clientRequestId);
      if (existing) {
        if ((input.command || existing.input.command) && !sameCommandRequest(existing.input, input)) throw fail(409, "clientRequestId 已用于不同的命令请求");
        return publicTask(existing);
      }
    }
    assertProjectAvailable(session);
    relay.assertImageInputIntake?.(sessionId, input, body);
    const imageEvidence = relay.freezeImageInputEvidence?.(sessionId, input, Boolean(body?.workflowId), body);
    if (imageEvidence) input.imageEvidence = imageEvidence;
    if (typeof relay.nativeExecutionBinding === "function") {
      const binding = relay.nativeExecutionBinding(input.engine);
      if (binding != null) input.nativeBindingHash = binding;
    }
    if (typeof relay.modelToolConfigurationBinding === "function") input.modelToolConfigurationHash = relay.modelToolConfigurationBinding();
    const commandPlan = input.command ? hasOwn(body, COMMAND_PLAN)
      ? body[COMMAND_PLAN] ? cloneCommandPlan(body[COMMAND_PLAN]) : null : freezeCommandPlan(relay, input.command) : null;
    if (input.command && !commandPlan) throw fail(409, "团队提议的冻结配置缺失，请重新提交");
    if (input.sourceConnectionRevision != null) validateSpaceExecution(relay, session, input);
    if (input.sourceConnectionId) {
      if (!relay.modelSources || typeof relay.modelSources.get !== "function") throw fail(409, "模型来源目录尚未就绪");
      const source = relay.modelSources.get(input.sourceConnectionId);
      if (!source || !Number.isSafeInteger(source.revision)) throw fail(400, "模型来源不存在");
      if (input.sourceConnectionRevision !== null && input.sourceConnectionRevision !== source.revision) throw fail(409, "模型来源配置已变化，请新建承接任务");
      input.sourceConnectionRevision = source.revision;
    }
    if (input.engine === "pi") {
      const source = input.sourceConnectionId && relay.modelSources?.get(input.sourceConnectionId) || { api: "openai-completions", models: [] };
      const selected = source.models?.find(model => model.id === input.model) || (!input.model ? source.models?.[0] : null) || { id: input.model || "" };
      if (!input.model && selected.id) input.model = selected.id;
      // Same rule as a direct send: refuse an effort that was asked for and that
      // this model cannot take; an inherited one falls back to the model default
      // instead of queueing a task that can only fail.
      const effortIssue = input.sourceConnectionId ? effortProblem(selected, source.api, input.effort, { baseUrl: source.baseUrl }) : null;
      if (effortIssue) {
        if (hasOwn(body, "effort")) throw fail(400, effortIssue.message);
        input.effort = null;
      }
      input.piContextSnapshot = hasOwn(body, PI_CONTEXT_SNAPSHOT) ? validatePiContextSnapshot(body[PI_CONTEXT_SNAPSHOT]) : resolveSessionPiContext(session, withProviderMetadata(relay.modelSources, source, selected), source.api, input.piContextPolicy, source, store.state.tasks);
      const b = input.piContextSnapshot.binding;
      if (b.model !== (input.model || null) || b.api !== (source.api || null) || b.sourceConnectionId !== (input.sourceConnectionId || null) || b.sourceConnectionRevision !== (input.sourceConnectionRevision || null)) throw fail(409, "Pi 上下文快照与任务绑定不一致");
      input.piContextPolicy = cloneJson(input.piContextSnapshot.policy);
    }
    validateSpaceExecution(relay, session, input, { startingTurn: true, workflow: Boolean(body.workflowId) });
    const nativeId = (session.nativeIds && session.nativeIds[input.engine]) || (input.engine === session.engine ? session.nativeId : null) || null;
    const nowStamp = clock();
    const initialPrio = body && (body.priority === true ? 1 : Number(body.priority) > 0 ? Math.min(100, Math.floor(Number(body.priority))) : 0);
    if (body && hasOwn(body, "queueTimeoutMs") && body.queueTimeoutMs != null
      && (!Number.isInteger(body.queueTimeoutMs) || body.queueTimeoutMs < 0 || body.queueTimeoutMs > 86400000)) {
      throw fail(400, "queueTimeoutMs 必须是 0 至 86400000 的整数");
    }
    const queueTimeoutMs = body && Number.isInteger(body.queueTimeoutMs) ? body.queueTimeoutMs : (settings.queueTimeoutMs || 0);
    const queueDeadlineAt = queueTimeoutMs > 0 ? new Date(Date.parse(nowStamp) + queueTimeoutMs).toISOString() : null;
    const task = {
      id: newId("t"),
      sessionId,
      input,
      ...(sshTurnBinding ? { sshTurnBinding: { ...sshTurnBinding } } : {}),
      ...(submissionKey ? { submissionKey } : {}),
      ...(sshTargetHash ? { sshTargetHash } : {}),
      ...(body.workflowId && selection ? { useWorkflowGoal: true } : {}),
      ...(!generated && input.memberBriefHash && !input.spaceBrief ? { briefLength: input.text.length - prompt.length } : {}),
      ...(commandPlan ? { commandPlan } : {}),
      ...(pluginCommandHash ? { pluginCommandHash } : {}),
      ...(enqueueOpts?.recallAttachmentBindings?.length ? { recallAttachmentBindings: enqueueOpts.recallAttachmentBindings } : {}),
      status: "queued",
      queueReason: null,
      ...(queueDeadlineAt ? { queueDeadlineAt } : {}),
      ...(initialPrio > 0 ? { priority: initialPrio, prioritizedAt: nowStamp } : {}),
      engine: input.engine,
      model: input.model,
      memberId: input.memberId || null,
      ...(input.memberSnapshot ? { memberSnapshot: cloneJson(input.memberSnapshot) } : {}),
      ...(input.groupTurn ? { groupTurn: cloneJson(input.groupTurn) } : {}),
      bindingSwitchSeq: Number.isSafeInteger(session.bindingSwitchSeq) ? session.bindingSwitchSeq : 0,
      nativeId,
      turnId: null,
      responseMessageId: null,
      createdAt: nowStamp,
      startedAt: null,
      finishedAt: null,
      error: "",
      workflowId: body && body.workflowId || null,
      stepIndex: Number.isInteger(body && body.stepIndex) ? body.stepIndex : null,
      resumedFrom: body && body.resumedFrom || null,
      resumedBy: null,
      pausedReason: null,
      artifactIds: [],
      deliveryError: null,
      stopRequested: false,
      handoff: body && body.handoff ? cloneJson(body.handoff) : null,
      revertedAt: null,
    };
    // A grouped submit prepares every lane before the parent publishes any task.
    // Only the scheduler creates these closures, never a request-body field.
    const sessionBefore = { ...session };
    const accept = () => {
      if (input.piContextSnapshot) rememberSessionPiContext(session, input.piContextSnapshot);
      store.state.tasks[task.id] = task;
      if (body && body.clearDraft && !input.keepDraft) clearSubmittedDraft(session, body, input);
    };
    const rollback = () => {
      delete store.state.tasks[task.id];
      for (const key of Object.keys(session)) if (!hasOwn(sessionBefore, key)) delete session[key];
      Object.assign(session, sessionBefore);
    };
    const publish = () => {
      relay.notifyPiNewInput?.(sessionId);
      if (body && body.clearDraft && !input.keepDraft && typeof relay.emitSession === "function") relay.emitSession(session, { changedMessageIds: [] });
      emitTask(task);
    };
    if (enqueueOpts?.batch) {
      enqueueOpts.batch.push({ accept, rollback, publish });
      return publicTask(task);
    }
    try {
      accept();
      if (!deferPersist) persist();
    } catch (error) {
      rollback();
      persistenceFailed(null, error);
      throw error;
    }
    publish();
    if (!deferPersist) kick();
    return publicTask(task);
  }

  function resolveGroupParentSession(session) {
    const parentId = session?.groupLane?.parentSessionId;
    const memberId = session?.groupLane?.memberId;
    if (typeof parentId !== "string" || !parentId || typeof memberId !== "string" || !memberId) return null;
    const parent = store.state.sessions?.[parentId];
    if (!parent || parent.groupLanes?.[memberId] !== session.id) return null;
    return parent;
  }

  function groupQueueSessionIds(sessionId) {
    const ids = new Set([sessionId]);
    const session = store.state.sessions?.[sessionId];
    const lanes = session?.groupLanes && typeof session.groupLanes === "object" ? Object.values(session.groupLanes) : [];
    for (const laneId of lanes) {
      if (typeof laneId !== "string" || !laneId) continue;
      const lane = store.state.sessions?.[laneId];
      if (lane && resolveGroupParentSession(lane)?.id === sessionId) ids.add(laneId);
    }
    return ids;
  }

  /** 同一会话（及群聊所属 lane）里还在排队的普通消息（不含团队步骤），按队列顺序 */
  function sessionQueue(sessionId) {
    const scope = groupQueueSessionIds(sessionId);
    return Object.values(store.state.tasks).filter((t) => t && t.status === "queued" && scope.has(t.sessionId) && !t.workflowId).sort(byQueueRank);
  }
  function editableQueued(id) {
    const task = get(id);
    if (task.status !== "queued") throw fail(409, "这条消息已经开始执行或已结束，不能再改");
    if (task.workflowId) throw fail(409, "团队步骤不能在这里修改");
    if (steerBlocked(task)) throw fail(409, "引导正在提交或受理结果待核对，暂不能修改");
    return task;
  }

  function reusableRecallId(task, sourceId, ownerId) {
    const binding = task.recallAttachmentBindings?.find(row => row.sourceId === sourceId);
    if (!binding) return null;
    const source = relay.files?.get(sourceId), target = relay.files?.get(binding.draftId);
    if (!source || source.sessionId !== task.sessionId || !target || target.sessionId !== ownerId ||
        target.name !== source.name || target.kind !== source.kind || target.mime !== source.mime || target.bytes !== source.bytes ||
        ((source.kind === "image" || source.kind === "file" || source.sha256) && (!source.sha256 || source.sha256 !== target.sha256))) return null;
    const targetPath = relay.files.absPath?.(target.id);
    if (targetPath) {
      const stat = fs.lstatSync(targetPath, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.nlink !== 1 || stat.size !== target.bytes) return null;
    }
    return target.id;
  }

  // The cancel and owner draft must survive together before sending the receipt.
  function recallQueued(id, body, preloadedBuffers = null) {
    const src = body && typeof body === "object" && !Array.isArray(body) ? body : null;
    const allowed = ["sessionId", "draftText", "draftAttachmentIds", "pendingFileCount", "pendingFileBytes"];
    if (!src || Object.keys(src).some(key => !allowed.includes(key)) || typeof src.sessionId !== "string" || !src.sessionId) throw fail(400, "撤回需要准确的会话归属");
    const task = get(id), session = store.state.sessions[task.sessionId];
    const groupParent = resolveGroupParentSession(session);
    const ownerSession = session && src.sessionId === task.sessionId
      ? session
      : (groupParent && src.sessionId === groupParent.id ? groupParent : null);
    if (!session || !ownerSession) throw fail(409, "排队消息不属于当前会话");
    const isGroupRecall = ownerSession.id !== session.id;
    if (task.workflowId || steerBlocked(task)) throw fail(409, "此任务暂不能撤回到输入框");
    const retried = task.status === "cancelled" && task.recalledDraft?.sessionId === ownerSession.id;
    if (!retried && !["queued", "paused"].includes(task.status)) throw fail(409, "任务已经开始或已结束，不能撤回到输入框");
    if (!retried && (task.startedAt || task.turnId || task.responseMessageId)) throw fail(409, "任务已有执行记录，不能当作未发送消息撤回");
    const ids = value => {
      if (value == null) return [];
      if (!Array.isArray(value) || value.some(v => typeof v !== "string" || !v || v.length > 200)) throw fail(400, "附件引用格式无效");
      return [...new Set(value)];
    };
    const references = referenceIds(task.input?.references) || [];
    const selected = [...new Set([...ids(task.input?.attachments), ...references])];
    const metadataFor = (fileId, targetSid) => {
      const rec = relay.files?.get(fileId);
      if (!rec || rec.sessionId !== targetSid || rec.id !== fileId || typeof rec.name !== "string" || !["image", "text", "file"].includes(rec.kind)
        || !Number.isSafeInteger(rec.bytes) || rec.bytes < 1 || rec.bytes > (rec.kind === "image" ? MAX_IMAGE_FILE : MAX_FILE)
        || rec.sourcePath != null && (typeof rec.sourcePath !== "string" || !rec.sourcePath || rec.sourcePath.length > 32768)) throw fail(409, "原附件已不可用，未撤回消息");
      return { ...publicMeta(rec), sessionId: targetSid, ...(rec.sourcePath ? { sourcePath: rec.sourcePath } : {}),
        ...(/^[a-f0-9]{64}$/.test(rec.sha256 || "") ? { sha256: rec.sha256 } : {}),
        ...(/^[a-f0-9]{64}$/.test(rec.hash || "") ? { hash: rec.hash } : {}) };
    };
    const skillNames = selectedNames(task.input?.skillNames, "skillNames"), mcpServerNames = selectedNames(task.input?.mcpServerNames, "mcpServerNames");
    const sshHostIds = normalizeSshHostIds(task.input?.sshHostIds);
    const groupAddress = require("../../v05/js/group-address");
    const draftText = src.draftText == null ? String(ownerSession.draft || "") : src.draftText;
    const queuedText = groupAddress.recallText(task);
    if (task.groupTurn?.addressed && !retried) {
      const space = store.state.spaces?.[ownerSession.spaceId];
      const target = space?.members?.find(m => m.id === task.memberId);
      if (!queuedText || !target || target.name !== task.memberSnapshot?.name) throw fail(409, "原点名成员已变更，无法安全恢复这条消息");
      if (typeof draftText !== "string" || !groupAddress.canAppend(space, draftText, queuedText, target.id)) {
        throw fail(409, "当前草稿与这条点名消息无法安全合并，请先整理草稿再撤回");
      }
    }
    const response = (restored, refs) => ({ task: publicTask(task), draft: {
      sessionId: ownerSession.id, text: queuedText, attachments: restored,
      references: refs, skillNames, mcpServerNames,
      ...(sshHostIds.length ? { sshHostIds } : {}),
      ...(task.input?.collaborationMode ? { collaborationMode: task.input.collaborationMode } : {}),
      ...(task.input?.literalBody ? { literalBody: true } : {}),
      ...(isGroupRecall ? { attachmentBindings: selected.map((sourceId, index) => ({ sourceId, draftId: restored[index].id })) } : {}),
    } });
    const replayGroup = retried && isGroupRecall;
    const restoredIds = replayGroup ? ids(task.recalledDraft.attachmentIds) : selected;
    const restoredRefs = replayGroup ? ids(task.recalledDraft.referenceIds) : references;
    if (replayGroup && (restoredIds.length !== selected.length || restoredRefs.length !== references.length ||
        references.some((rid, i) => restoredRefs[i] !== restoredIds[selected.indexOf(rid)]))) throw fail(409, "撤回记录的附件或引用不完整");
    const selectedMeta = restoredIds.map(fileId => metadataFor(fileId, replayGroup ? ownerSession.id : session.id));
    const imageEvidence = task.input?.imageEvidence;
    if (imageEvidence) {
      if (imageEvidence.version !== 1 || imageEvidence.ownerSessionId !== session.id || !Array.isArray(imageEvidence.images)) throw fail(409, "原图片版本绑定无效，未撤回消息");
      if (imageEvidence.images.some(image => !image || !selected.includes(image.id) || !/^[a-f0-9]{64}$/.test(image.sha256 || ""))) throw fail(409, "原图片版本绑定不完整，未撤回消息");
      const pinned = new Map(imageEvidence.images.map(image => [image?.id, image]));
      if (pinned.size !== imageEvidence.images.length) throw fail(409, "原图片版本绑定重复，未撤回消息");
      for (const [index, meta] of selectedMeta.entries()) {
        const image = pinned.get(selected[index]);
        if (image || meta.kind === "image") {
          if (!image || meta.kind !== "image" || meta.sha256 !== image.sha256 || meta.bytes !== image.bytes || meta.mime !== image.mime) throw fail(409, "原图片版本已变化，未撤回消息");
        }
      }
    }
    if (retried) return response(selectedMeta, restoredRefs);
    assertPersistenceWritable();
    if (src.draftText != null && typeof src.draftText !== "string") throw fail(400, "草稿必须是文字");
    const pendingCount = src.pendingFileCount == null ? 0 : src.pendingFileCount;
    const pendingBytes = src.pendingFileBytes == null ? 0 : src.pendingFileBytes;
    if (!Number.isSafeInteger(pendingCount) || pendingCount < 0 || !Number.isSafeInteger(pendingBytes) || pendingBytes < 0) throw fail(400, "待上传附件统计无效");
    const liveEntries = new Map((ownerSession.draftAttachments || []).map(a => [a.id, a]));
    const hintedIds = ids(src.draftAttachmentIds);
    if (hintedIds.length + pendingCount > MAX_COUNT) throw fail(400, "撤回后附件超过数量限制，请先整理当前草稿");
    // A stale composer snapshot is not authority to re-attach an unrelated,
    // already consumed file. Leave the queue intact for a refreshed retry.
    const reusableIds = isGroupRecall && new Map(selected.map(fid => [fid, reusableRecallId(task, fid, ownerSession.id)]));
    const restoredOwnerIds = new Set(isGroupRecall ? reusableIds.values() : selected);
    if (hintedIds.some(fid => !liveEntries.has(fid) && !restoredOwnerIds.has(fid) && attachmentInUse(fid))) {
      throw fail(409, "草稿附件已在其他窗口提交，请刷新草稿后再撤回");
    }
    const existingOwnerIds = [...new Set([...liveEntries.keys(), ...hintedIds])];
    const existingOwnerMeta = existingOwnerIds.map((fid) => metadataFor(fid, ownerSession.id));
    const mergedText = queuedText && draftText
      ? (task.groupTurn?.addressed ? draftText + "\n" + queuedText : queuedText + "\n" + draftText)
      : queuedText || draftText;
    if (mergedText.length > 200000) throw fail(413, "撤回后文字过长，请先整理当前草稿");
    let restoredSelectedMeta = selectedMeta;
    let restoredReferences = references;
    let mergedMeta;
    if (isGroupRecall && selected.length) {
      const extra = selectedMeta.filter(meta => !existingOwnerIds.includes(reusableIds.get(meta.id)));
      assertAttachmentLimits([...existingOwnerMeta, ...extra], pendingCount, pendingBytes);
      const idMap = new Map();
      const restoredMeta = [];
      const curIds = existingOwnerIds.slice();
      const verifiedBuffers = new Map();
      for (const meta of selectedMeta) {
        if (reusableIds.get(meta.id)) continue;
        let data;
        if (preloadedBuffers instanceof Map) {
          data = preloadedBuffers.get(meta.id) || null;
          if (!data) throw fail(409, "原附件已不可用，未撤回消息");
        } else {
          const abs = relay.files.absPath(meta.id);
          if (!abs || !fs.existsSync(abs)) throw fail(409, "原附件已不可用，未撤回消息");
          data = relay.files.readForCopy ? relay.files.readForCopy(meta.id) : relay.files.readBuffer ? relay.files.readBuffer(meta.id) : fs.readFileSync(abs);
          if (!data) throw fail(409, "原附件已不可用，未撤回消息");
        }
        const digest = meta.sha256 || meta.hash;
        const actual = Buffer.isBuffer(data) ? crypto.createHash("sha256").update(data).digest("hex") : data.sha256;
        if (data.length !== meta.bytes || (digest && actual !== digest)) throw fail(409, "原附件内容已变化，未撤回消息");
        verifiedBuffers.set(meta.id, data);
      }
      for (const meta of selectedMeta) {
        const draftId = reusableIds.get(meta.id) || relay.files.add({
          sessionId: ownerSession.id, name: meta.name, mime: meta.mime, data: verifiedBuffers.get(meta.id),
          currentIds: curIds, clientRequestId: "recall:" + task.id + ":" + meta.id,
        }, meta).id;
        if (!curIds.includes(draftId)) curIds.push(draftId);
        idMap.set(meta.id, draftId);
        restoredMeta.push(metadataFor(draftId, ownerSession.id));
      }
      restoredSelectedMeta = restoredMeta;
      restoredReferences = references.map(rid => idMap.get(rid));
      mergedMeta = curIds.map(fid => metadataFor(fid, ownerSession.id));
    } else {
      const mergedIds = [...new Set([...existingOwnerIds, ...selected])];
      mergedMeta = mergedIds.map((fid) => metadataFor(fid, ownerSession.id));
      assertAttachmentLimits(mergedMeta, pendingCount, pendingBytes);
    }
    const beforeTask = { ...task }, beforeSession = { ...ownerSession };
    try {
      delete task.durability;
      task.status = "cancelled"; task.queueReason = null; task.finishedAt = clock();
      task.recalledDraft = {
        sessionId: ownerSession.id,
        at: task.finishedAt,
        ...(isGroupRecall ? { attachmentIds: restoredSelectedMeta.map((a) => a.id), referenceIds: restoredReferences } : {}),
      };
      ownerSession.draft = mergedText;
      // Unrelated files keep their original submission identity. Explicitly
      // recalled files start a new selection, even if their ids are reused.
      const recalled = new Set(restoredSelectedMeta.map(a => a.id));
      ownerSession.draftAttachments = mergedMeta.map(a => recalled.has(a.id) ? a : liveEntries.get(a.id) || a);
      touchSession(ownerSession, { now: task.finishedAt, activity: true });
      task.recalledDraft.rev = ownerSession.rev;
      persist();
    } catch (error) {
      for (const key of Object.keys(task)) if (!hasOwn(beforeTask, key)) delete task[key];
      Object.assign(task, beforeTask);
      for (const key of Object.keys(ownerSession)) if (!hasOwn(beforeSession, key)) delete ownerSession[key];
      Object.assign(ownerSession, beforeSession);
      persistenceFailed(task, error); throw error;
    }
    noteDraftEdit(ownerSession);
    emitTask(task); relay.emitSession?.(ownerSession, { changedMessageIds: [] }); notifySettled(task);
    kick(); return response(restoredSelectedMeta, restoredReferences);
  }

  async function recallQueuedAsync(id, body) {
    const src = body && typeof body === "object" && !Array.isArray(body) ? body : null;
    if (src && typeof src.sessionId === "string" && src.sessionId && hasOwn(store.state.tasks, id)) {
      const task = store.state.tasks[id];
      const session = task && store.state.sessions[task.sessionId];
      const groupParent = session && resolveGroupParentSession(session);
      const isGroupRecall = Boolean(groupParent && src.sessionId === groupParent.id && groupParent.id !== session.id);
      if (!isGroupRecall || !["queued", "paused"].includes(task.status) || task.startedAt || task.turnId || task.responseMessageId) return recallQueued(id, body);
      const rawAtts = [...new Set([...(task.input?.attachments || []), ...(referenceIds(task.input?.references) || [])])];
      const missing = rawAtts.filter(fid => !reusableRecallId(task, fid, groupParent.id));
      if (missing.length && typeof relay.files?.absPath === "function") {
        const draftBefore = groupParent.draft;
        const preloaded = new Map();
        await Promise.all(missing.map(async (fileId) => {
          if (relay.files.get(fileId)?.sessionId !== session.id) return;
          const abs = relay.files.absPath(fileId);
          if (!abs) { preloaded.set(fileId, null); return; }
          try {
            preloaded.set(fileId, relay.files.readForCopyAsync ? await relay.files.readForCopyAsync(fileId)
              : relay.files.readBufferAsync ? await relay.files.readBufferAsync(fileId) : await fs.promises.readFile(abs));
          } catch (_) {
            preloaded.set(fileId, null);
          }
        }));
        if (src.draftText != null && groupParent.draft !== draftBefore && task.status !== "cancelled") {
          throw fail(409, "撤回期间草稿已更新，请确认当前内容后重试");
        }
        return recallQueued(id, body, preloaded);
      }
    }
    return recallQueued(id, body);
  }

  /** 调整排队顺序：order 必须恰好是这个会话当前排队消息的全部 id。
      只在这些消息原有的位置之间重新分配，所以和其他会话之间的先后不变 */
  function reorderQueue(sessionId, body) {
    const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : null;
    if (!keys || keys.some((k) => k !== "order")) throw fail(400, "只接受 order");
    const order = body.order;
    if (!Array.isArray(order) || order.some((x) => typeof x !== "string")) throw fail(400, "order 必须是任务 id 列表");
    const queue = sessionQueue(String(sessionId || ""));
    const ids = queue.map((t) => t.id);
    if (order.length !== ids.length || new Set(order).size !== order.length || order.some((id) => !ids.includes(id))) {
      throw fail(409, "排队消息已经变化，请刷新后再调整");
    }
    if (queue.some((t) => steerBlocked(t))) throw fail(409, "有引导正在提交或待核对，稍后再调整");
    const ranks = queue.map(queueRank);
    const byId = new Map(queue.map((t) => [t.id, t]));
    order.forEach((id, i) => {
      const task = byId.get(id);
      // 原位置相同的保持原值；不同的写入对方的位置，再加序号避免同一时间戳并列
      task.queueOrder = ranks[i] + "#" + String(i).padStart(4, "0");
    });
    persist();
    order.forEach((id) => emitTask(byId.get(id)));
    kick();
    return { tasks: order.map((id) => publicTask(byId.get(id))) };
  }

  /** 修改还没开始的排队消息的文字或优先级（附件、模型、权限不变） */
  function editQueued(id, body) {
    const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : null;
    if (!keys || !keys.length || keys.some((k) => k !== "text" && k !== "priority")) throw fail(400, "只接受 text 或 priority");
    const task = editableQueued(id);
    if (hasOwn(body, "priority") && ![false, 0, null, true].includes(body.priority)
      && !(Number.isInteger(body.priority) && body.priority >= 1 && body.priority <= 100)) throw fail(400, "priority 必须是布尔值或 0 至 100 的整数");
    if (hasOwn(body, "text")) {
      if (typeof body.text !== "string") throw fail(400, "text 必须是文字");
      if (task.input && task.input.command) throw fail(409, "命令消息不能修改，请撤回后重新发送");
      const text = body.text.trim();
      if (!text && !(task.input.attachments && task.input.attachments.length)) throw fail(400, "请输入消息或保留附件");
      if (text.length > 200000) throw fail(413, "消息太长");
      const prefix = task.input.text.slice(0, task.briefLength || 0);
      const offset = prefix && text.startsWith(prefix) ? prefix.length : 0;
      if ((task.groupTurn?.kind === "broadcast" || task.groupTurn?.addressed) && parseSwarmTask(text.slice(offset)) !== null) {
        throw fail(409, "请撤回后单独选择一位 Antigravity 成员启动蜂群");
      }
      if (task.submissionKey !== undefined || /[/／]ssh\b/i.test(text)) {
        if ((task.submissionKey || null) !== requestKey(task.input, text.slice(offset))) {
          throw fail(409, "如需更改 SSH 主机，请撤回后重新选择并发送");
        }
      }
      const session = store.state.sessions[task.sessionId];
      const prompt = submittedPrompt({ ...task, input: { ...task.input, text }, briefLength: offset });
      const nextCommand = !task.input.literalBody && relay.resolvePluginCommand?.(session, task.input.engine, prompt, task.pluginCommandHash);
      if (nextCommand) task.pluginCommandHash = nextCommand.hash;
      if (task.briefLength) task.briefLength = offset;
      if (task.groupTurn?.addressed && task.groupTurn.briefLength) {
        const brief = task.input.text.slice(0, task.groupTurn.briefLength);
        if (!text.startsWith(brief)) {
          delete task.groupTurn.briefLength;
          delete task.input.groupTurn.briefLength;
        }
      }
      task.input.text = text;
      task.editedAt = clock();
    }
    if (hasOwn(body, "priority")) {
      const p = body.priority;
      if (p === false || p === 0 || p === null) {
        delete task.priority;
        delete task.prioritizedAt;
      } else if (p === true || (Number.isInteger(p) && p >= 1 && p <= 100)) {
        task.priority = p === true ? 1 : p;
        task.prioritizedAt = clock();
      } else {
        throw fail(400, "priority 必须是布尔值或 0 至 100 的整数");
      }
    }
    persist();
    emitTask(task);
    if (hasOwn(body, "priority")) kick();
    return publicTask(task);
  }

  /** 插队（Priority）：
      1. 把该消息提升到所属会话待执行队列的第一位（下一条执行）；
      2. 设置跨会话优先调度标记（priority），在全局调度器下一个可用槽位优先分配；
      3. 默认绝不强制终止正在运行的任务。 */
  function prioritizeQueued(id, body) {
    const src = body && typeof body === "object" && !Array.isArray(body) ? body : {};
    const task = get(id);
    if (task.status !== "queued") throw fail(409, "这条消息已经开始执行或已结束，不能插队");
    if (steerBlocked(task)) throw fail(409, "引导正在提交或受理结果待核对，暂不能修改");
    const emitted = setQueuePriority(task, src);
    persist();
    for (const t of emitted) emitTask(t);
    if (!src.skipKick) kick();
    return publicTask(task);
  }

  function setQueuePriority(task, src) {
    const wantPriority = src.priority === false || src.priority === 0 ? 0 : (Number.isInteger(src.priority) && src.priority >= 1 ? Math.min(100, src.priority) : 1);
    const moveToTop = src.moveToTop !== false && !task.workflowId;
    const emitted = new Set();
    if (moveToTop) {
      const queue = sessionQueue(task.sessionId);
      if (queue.length > 1 && queue[0].id !== task.id && !queue.some((t) => steerBlocked(t))) {
        const ranks = queue.map(queueRank);
        const reordered = [task, ...queue.filter((t) => t.id !== task.id)];
        reordered.forEach((t, i) => {
          t.queueOrder = ranks[i] + "#" + String(i).padStart(4, "0");
          emitted.add(t);
        });
      }
    }
    if (wantPriority > 0) {
      let maxPriority = 0;
      for (const t of Object.values(store.state.tasks)) {
        if (t && t.status === "queued" && t.id !== task.id) maxPriority = Math.max(maxPriority, taskPriority(t));
      }
      task.priority = Math.max(wantPriority, Math.min(100, maxPriority + 1));
      task.prioritizedAt = clock();
    } else {
      delete task.priority;
      delete task.prioritizedAt;
    }
    emitted.add(task);
    return emitted;
  }

  /** 强插队（Preempt）：
      1. 把该排队消息提到本对话队列第一位并设为最高优先；
      2. 如果本对话当前正在运行，立即中止当前轮次（保留已完成改动）；
      3. 当前轮停止确认后由调度器立即优先派发这条消息；如存在未确认状态则拒绝重叠执行。 */
  async function preemptQueued(id) {
    const task = get(id);
    if (task.status !== "queued") throw fail(409, "这条消息已经开始执行或已结束，不能插队");
    relay.sshChat?.assertTurn(task.sessionId, task.sshTurnBinding);
    if (steerBlocked(task)) throw fail(409, "引导正在提交或受理结果待核对，暂不能插队");
    if (task.workflowId) throw fail(409, "团队工作流步骤不支持插队打断");
    const session = store.state.sessions[task.sessionId];
    if (session?.stopState === "unconfirmed") throw fail(409, "上一轮执行是否结束待核对，请先确认后再插队");
    if (sessionQueue(task.sessionId).some((t) => steerBlocked(t))) {
      throw fail(409, "本对话有引导正在提交或待核对，请先核对后再插队");
    }
    // Capture the exact active task/job BEFORE re-ranking or kicking so an
    // already-ending old turn can NEVER race and stop the newly preempted task.
    const activeTask = Object.values(store.state.tasks || {}).find(
      (t) => t && t.id !== task.id && t.sessionId === task.sessionId && ["running", "starting", "stopping"].includes(t.status),
    );
    const activeJob = jobForSession(task.sessionId);
    const hasDirectRun = hasDirectSessionRun(session, activeJob);
    prioritizeQueued(id, { moveToTop: true, priority: 100, skipKick: true });
    if (task.status !== "queued") {
      kick();
      return {
        task: publicTask(get(id)),
        interruptedTaskId: null,
        stopped: false,
        tasks: sessionQueue(task.sessionId).map(publicTask),
      };
    }
    if (activeTask && ["running", "starting", "stopping"].includes(activeTask.status)) {
      await cancel(activeTask.id);
      kick();
      return {
        task: publicTask(get(id)),
        interruptedTaskId: activeTask.id,
        stopped: true,
        tasks: sessionQueue(task.sessionId).map(publicTask),
      };
    }
    if (hasDirectRun && typeof relay.stop === "function") {
      let timer;
      const receiptMs = Math.max(1, opts.stopReceiptTimeoutMs ?? 150);
      const stopScope = activeJob ? { expectedJob: activeJob, ...(activeJob.taskId ? { expectedTaskId: activeJob.taskId } : {}) } : undefined;
      const stopping = Promise.resolve().then(() => (stopScope ? relay.stop(task.sessionId, stopScope) : relay.stop(task.sessionId))).catch(() => null);
      try {
        await Promise.race([stopping, new Promise((resolve) => { timer = setTimeout(resolve, receiptMs); })]);
      } finally { clearTimeout(timer); }
      kick();
      return {
        task: publicTask(get(id)),
        interruptedTaskId: null,
        stopped: true,
        tasks: sessionQueue(task.sessionId).map(publicTask),
      };
    }
    kick();
    return {
      task: publicTask(get(id)),
      interruptedTaskId: null,
      stopped: false,
      tasks: sessionQueue(task.sessionId).map(publicTask),
    };
  }

  // Only an explicit checkpoint guide groups messages. Keep ordinary FIFO and
  // native steer receipts per task. Scan the physical queue, including workflow
  // steps as barriers, before promoting the chosen item to the head.
  function checkpointBatch(task, session, guide) {
    if (session?.managedOrigin || session?.groupLane || session?.groupLanes || session?.groupParentMemberId) return [task];
    function configuration(item) {
      const { text, clientRequestId, ...input } = item.input || {};
      const previous = item.guideContinuation;
      if (previous) {
        if (previous.mode !== "checkpoint" || previous.pausedTaskId !== guide.pausedTaskId ||
            previous.pausedReplyId !== guide.pausedReplyId || previous.pausedTurnId !== guide.pausedTurnId) return null;
      } else if (taskPriority(item)) return null;
      if (item.workflowId || item.handoff || item.resumedFrom || item.steerDelivery || item.startedAt ||
          item.groupTurn || input.groupTurn || input.groupContext || input.keepDraft || input.command ||
          item.pluginCommandHash || item.briefLength || input.skipContextTransfer || input.imageEvidence ||
          input.attachments?.length || input.references?.length || input.sshHostIds?.length ||
          !text?.trim() || /^\s*[/／]/.test(text) || /[/／]ssh\b/i.test(text) || parseSwarmTask(text) !== null) {
        return null;
      }
      // Compare the whole frozen input so future execution options fail closed.
      return [input, item.memberId, item.nativeId, item.bindingSwitchSeq, item.sshTurnBinding, item.sshTargetHash, item.queueDeadlineAt];
    }
    const expected = configuration(task);
    if (!expected) return [task];
    const queue = Object.values(store.state.tasks)
      .filter(t => t?.sessionId === task.sessionId && t.status === "queued").sort(byQueueRank);
    let start = queue.indexOf(task), end = start;
    let length = task.input.text.length;
    let hasOwner = Boolean(task.guideContinuation);
    const include = item => {
      if (!item || (hasOwner && item.guideContinuation) || !isDeepStrictEqual(expected, configuration(item))) return false;
      if (length + 2 + item.input.text.length > 200000) return false;
      if (item.guideContinuation) hasOwner = true;
      length += 2 + item.input.text.length;
      return true;
    };
    while (include(queue[start - 1])) start--;
    while (include(queue[end + 1])) end++;
    const batch = queue.slice(start, end + 1);
    // Joining two drafts can close a Markdown fence and uncover a command.
    if (batch.length > 1 && parseSwarmTask(batch.map(t => t.input.text).join("\n\n")) !== null) return [task];
    return batch;
  }

  function prepareCheckpoint(task, session, guide) {
    assertPersistenceWritable();
    const batch = checkpointBatch(task, session, guide);
    // While the same stop is pending, append to its existing queue entry so
    // earlier request ids keep pointing to the same owner.
    const owner = batch.find(t => t.guideContinuation) || task;
    const merged = batch.filter(t => t !== owner);
    const before = sessionQueue(task.sessionId).map(t => [t, { ...t }]);
    let emitted;
    try {
      for (const item of batch) delete item.durability;
      if (merged.length) {
        guide.mergedTaskIds = batch.flatMap(t => t.guideContinuation?.mergedTaskIds || [t.id]);
        owner.input = { ...owner.input, text: batch.map(t => t.input.text).join("\n\n") };
        for (const item of merged) {
          item.status = "cancelled";
          item.queueReason = null;
          item.finishedAt = guide.guidedAt;
          item.mergedIntoTaskId = owner.id;
        }
      } else if (owner.guideContinuation?.mergedTaskIds) {
        guide.mergedTaskIds = owner.guideContinuation.mergedTaskIds;
      }
      owner.guideContinuation = guide;
      emitted = setQueuePriority(owner, { moveToTop: true, priority: 100 });
      persist();
    } catch (error) {
      for (const [item, snapshot] of before) {
        for (const key of Object.keys(item)) if (!hasOwn(snapshot, key)) delete item[key];
        Object.assign(item, snapshot);
      }
      persistenceFailed(task, error);
      throw error;
    }
    for (const item of emitted) emitTask(item);
    for (const item of merged) { emitTask(item); notifySettled(item); }
    return owner;
  }

  /** 通用暂停续做式引导（Checkpoint Guide）：
      面向不具备原生零中断 steer RPC 的 ACP 引擎：
      1. 校验同智能体、非命令、含正文或附件/引用，并安全捕获被暂停原任务的简要目标；
      2. 按原队列顺序合并相邻同配置的纯文本补充，保留附件消息独立投递，标记为 guideContinuation 并移到队首；
      3. 暂停当前正在进行的步骤（保留已完成文件改动与原生会话上下文）；
      4. 上一轮收口后调度器立刻派发该引导消息，由 relay 附上「保留进度、结合引导继续完成原任务」的宿主续做指令。 */
  async function guideQueued(id) {
    const task = get(id);
    if (task.status !== "queued") throw fail(409, "这条消息已经开始执行或已结束，不能引导");
    if (steerBlocked(task)) throw fail(409, "引导正在提交或受理结果待核对，暂不能重复引导");
    if (task.workflowId) throw fail(409, "团队工作流步骤不支持中途引导");
    const session = store.state.sessions[task.sessionId];
    if (session?.stopState === "unconfirmed") throw fail(409, "上一轮执行是否结束待核对，请先确认后再引导");
    if (steerBlocked(session) || sessionQueue(task.sessionId).some(steerBlocked)) {
      throw fail(409, "本对话有引导正在提交或待核对，请先核对后再引导");
    }
    const input = task.input || {};
    if (input.command || parseSwarmTask(submittedPrompt(task)) !== null) throw fail(409, "命令消息不能用于中途引导");
    const attachments = Array.isArray(input.attachments) ? input.attachments.filter(Boolean) : [];
    const references = Array.isArray(input.references) ? input.references.filter(Boolean) : [];
    const text = String(input.text || "").trim();
    if (!text && !attachments.length && !references.length) throw fail(400, "这条消息没有文字或附件");

    const activeTask = Object.values(store.state.tasks || {}).find(
      (t) => t && t.id !== task.id && t.sessionId === task.sessionId && ["running", "starting", "stopping"].includes(t.status),
    );
    const activeJob = jobForSession(task.sessionId);
    const hasDirectRun = hasDirectSessionRun(session, activeJob);
    const activeEngine = activeJob?.engine || activeTask?.engine || activeTask?.input?.engine || session?.engine || null;
    const taskEngine = task.engine || input.engine || null;
    if (activeEngine && taskEngine && activeEngine !== taskEngine) {
      throw fail(409, "这条消息发给不同智能体，不支持中途引导；如需立即切换处理请点「插队」");
    }
    let owner = task;
    if (activeTask || hasDirectRun) {
      const activeMember = activeJob?.memberId || activeTask?.memberId || activeTask?.input?.memberId;
      if (activeMember && activeMember !== (task.memberId || input.memberId || session?.groupLane?.memberId)) {
        throw fail(409, "引导消息与正在执行的任务属于不同成员，请保留在队列中");
      }
      if (activeJob?.nativeCommand) throw fail(409, "原生命令执行期间不能中途引导，请保留在队列中");
      relay.sshChat?.assertTurn(task.sessionId, task.sshTurnBinding);
      if ((activeJob || activeTask)?.sshTurnBinding?.bindingId !== task.sshTurnBinding?.bindingId) {
        throw fail(409, "引导消息与正在执行的任务关联不同的 SSH 主机，请保留在队列中");
      }
      // A steer is also a user message. Match the initiating request exactly,
      // including its empty text on image-only turns.
      const original = activeTask?.guideContinuation?.originalTaskText ?? activeTask?.input?.text ??
        session?.messages?.findLast(m => m?.role === "user" && (activeJob?.userMessageId ? m.id === activeJob.userMessageId : !m.steer))?.text;
      const originalTaskText = String(original || "").replace(/\s+/g, " ").trim().slice(0, 600);
      owner = prepareCheckpoint(task, session, {
        mode: "checkpoint",
        pausedTaskId: activeTask?.id || null,
        ...(!activeTask && activeJob?.agentMsgId ? { pausedReplyId: activeJob.agentMsgId } :
          !activeTask && activeJob?.turnId ? { pausedTurnId: activeJob.turnId } : {}),
        originalTaskText,
        guidedAt: clock(),
      });
    } else {
      prioritizeQueued(id, { moveToTop: true, priority: 100, skipKick: true });
    }
    let receipt;
    if (owner.status === "queued") {
      if (activeTask?.stopRequested || activeTask?.status === "stopping" || activeJob?.stopRequested ||
          (!activeTask && !activeJob && session?.stopState === "stopping")) {
        receipt = { requested: true };
      } else if (activeTask && ["running", "starting"].includes(activeTask.status)) {
        await cancel(activeTask.id, { onStopReceipt: result => { receipt = result; } });
      } else if (hasDirectRun && typeof relay.stop === "function") {
        let timer;
        const receiptMs = Math.max(1, opts.stopReceiptTimeoutMs ?? 150);
        const stopScope = activeJob ? { expectedJob: activeJob, ...(activeJob.taskId ? { expectedTaskId: activeJob.taskId } : {}) } : undefined;
        try {
          const stopping = stopScope ? relay.stop(task.sessionId, stopScope) : relay.stop(task.sessionId);
          receipt = await Promise.race([stopping, new Promise(resolve => {
            timer = setTimeout(() => resolve({ requested: true, confirmed: false }), receiptMs);
          })]);
        } catch (error) {
          receipt = { error: String(error?.message || error) };
        } finally { clearTimeout(timer); }
      }
    }
    kick();
    if (receipt?.error) throw fail(409, "补充已排队，原任务停止未确认：" + redactString(String(receipt.error)));
    return {
      mode: "checkpoint",
      task: publicTask(get(id)),
      interruptedTaskId: receipt?.requested ? activeTask?.id || null : null,
      stopped: receipt?.requested === true,
      tasks: sessionQueue(task.sessionId).map(publicTask),
    };
  }

  /** 引导：把一条排队消息（支持文字、附件与项目引用）直接插进正在进行的这一轮（同一智能体且支持插话的引擎）。
      期间这条消息占住队首不会被调度；插话成功就取消排队，失败恢复原样并说明原因 */
  function acceptSteeredTask(task, message) {
    task.status = "cancelled";
    task.queueReason = null;
    delete task.error;
    delete task.errorCode;
    delete task.dispatchRefused;
    task.steeredAt = clock();
    task.finishedAt = task.steeredAt;
    const { queueDeadlineReachedAt: _ignored, ...priorSteer } = task.steerDelivery || {};
    task.steerDelivery = { ...priorSteer, state: "accepted", updatedAt: clock(), messageId: message?.id || null };
  }

  function recordSteerFailure(task, receipt) {
    task.steerDelivery = { ...task.steerDelivery, state: receipt.state, updatedAt: receipt.updatedAt || clock(), error: receipt.error };
  }

  async function steerQueued(id, body = {}) {
    const task = get(id);
    if (typeof body?.expectedTurnId !== "string" || !body.expectedTurnId) throw Object.assign(fail(400, "引导需要准确轮次，请刷新取得当前轮次"), { deliveryState: "rejected" });
    if (typeof body?.clientRequestId !== "string" || !body.clientRequestId || body.clientRequestId.length > 200 || ["__proto__", "constructor", "prototype"].includes(body.clientRequestId)) throw Object.assign(fail(400, "引导需要稳定请求编号，请刷新后重试"), { deliveryState: "rejected" });
    const prior = task.steerDelivery;
    const requestedId = body.clientRequestId;
    if (prior && requestedId && prior.requestId === requestedId) {
      if (body.expectedTurnId !== prior.expectedTurnId || prior.fingerprint !== steerFingerprint(task.input, body.expectedTurnId)) throw fail(409, "引导请求编号已被不同内容使用");
      const session = store.state.sessions[task.sessionId];
      const sessionReceipt = queuedSteerReceipt(session, task);
      if (prior.state === "accepted" || (prior.state === "unknown" && sessionReceipt?.state === "accepted")) {
        const message = queuedSteerMessage(session, task, sessionReceipt);
        if (sessionReceipt?.persistencePending) {
          delete sessionReceipt.persistencePending;
          delete sessionReceipt.persistenceError;
          sessionReceipt.updatedAt = clock();
        }
        acceptSteeredTask(task, message);
        delete task.steerDelivery.persistencePending;
        delete task.steerDelivery.persistenceError;
        try {
          persist();
        } catch (saveErr) {
          const errText = redactString(typeof saveErr?.message === "string" && saveErr.message ? saveErr.message : String(saveErr)).slice(0, 500);
          if (sessionReceipt) {
            sessionReceipt.persistencePending = true;
            sessionReceipt.persistenceError = errText;
            sessionReceipt.updatedAt = clock();
          }
          task.steerDelivery = {
            ...task.steerDelivery,
            state: "accepted",
            persistencePending: true,
            persistenceError: errText,
            updatedAt: clock(),
          };
          if (session && typeof relay.emitSession === "function") relay.emitSession(session);
          emitTask(task);
          throw Object.assign(saveErr, {
            nativeAccepted: true,
            deliveryState: "accepted",
            steerMessage: message,
            delivery: { ...(sessionReceipt || task.steerDelivery) },
            task: publicTask(task),
          });
        }
        if (session && typeof relay.emitSession === "function") relay.emitSession(session);
        emitTask(task); notifySettled(task); kick();
        return { task: publicTask(task), message };
      }
      throw steerFailure(prior.error || "这条引导已有回执，请核对结果后操作", prior.state === "rejected" ? "rejected" : "unknown");
    }
    editableQueued(id);
    // Only the in-flight request is uncertain. This item has not been sent,
    // so leave it editable and preserve its request id for a later attempt.
    if (steerBlocked(store.state.sessions[task.sessionId]) || sessionQueue(task.sessionId).some(steerBlocked)) {
      throw Object.assign(steerFailure("上一条引导还没有确认，这条消息仍在排队", "rejected"), {
        delivered: false, nativeAccepted: false, task: publicTask(task),
      });
    }
    const input = task.input || {};
    if (input.command) throw fail(409, "命令消息不能插入当前这一轮");
    if ((input.skillNames && input.skillNames.length) || (input.mcpServerNames && input.mcpServerNames.length)) throw fail(409, "带技能或 MCP 的消息只能排到下一轮");
    const attachments = Array.isArray(input.attachments) ? input.attachments.filter(Boolean) : [];
    const references = Array.isArray(input.references) ? input.references.filter(Boolean) : [];
    const text = String(input.text || "").trim();
    if (!text && !attachments.length && !references.length) throw fail(400, "这条消息没有文字或附件");
    const job = jobForSession(task.sessionId);
    if (!job) throw fail(409, "当前没有正在进行的回合，这条消息会按顺序自动发送");
    if (job.sshTurnBinding?.bindingId !== task.sshTurnBinding?.bindingId) throw fail(409, "此消息与运行中的 SSH 主机绑定不同，请保留在队列中");
    const expectedTurnId = body.expectedTurnId;
    if (typeof expectedTurnId !== "string" || !expectedTurnId || expectedTurnId !== job.turnId) throw fail(409, "正在执行的轮次已改变，保留排队消息，请重新核对");
    if (job.engine && input.engine && job.engine !== input.engine) throw fail(409, "这条消息的智能体与当前回合不同，只能排到下一轮");
    for (const field of ["model", "effort", "executionMode", "sourceConnectionId", "sourceConnectionRevision", "accountConnectionId"]) {
      if (hasOwn(job, field) && (input[field] ?? null) !== (job[field] ?? null)) throw fail(409, "这条消息的模型或执行配置与当前回合不同，只能排到下一轮");
    }
    if (job.project && normalizeProjectPath(job.project) !== normalizeProjectPath(store.state.sessions[task.sessionId]?.project)) throw fail(409, "项目目录已改变，只能排到下一轮");
    if (typeof relay.steer !== "function") throw fail(501, "当前后端不支持插话");
    const requestId = requestedId;
    if (typeof requestId !== "string" || !requestId || requestId.length > 200) throw fail(400, "无效的引导请求编号");
    const prevSteerDelivery = task.steerDelivery;
    task.steerDelivery = { requestId, expectedTurnId, fingerprint: steerFingerprint(input, expectedTurnId), state: "submitting", startedAt: clock(), updatedAt: clock() };
    try {
      persist();
    } catch (persistErr) {
      if (prevSteerDelivery === undefined) delete task.steerDelivery;
      else task.steerDelivery = prevSteerDelivery;
      throw Object.assign(persistErr, {
        deliveryState: "rejected",
        nativeAccepted: false,
        delivered: false,
        preDispatchPersistenceFailed: true,
        task: publicTask(task),
      });
    }
    emitTask(task);
    try {
      const r = await relay.steer(task.sessionId, {
        text,
        ...(input.sshHostIds?.length ? { sshHostIds: input.sshHostIds.slice() } : {}),
        ...(input.collaborationMode ? { collaborationMode: input.collaborationMode } : {}),
        ...(input.literalBody ? { literalBody: true } : {}),
        ...(attachments.length ? { attachments } : {}),
        ...(references.length ? { references } : {}),
        expectedTurnId,
        clientRequestId: requestId,
        ...(hasOwn(input, "memberId") ? { memberId: input.memberId } : {}),
      }, {
        // Relay calls this before its one durable write, making the user input
        // and queue consumption a single persisted state transition.
        queuedTaskId: task.id,
        [USER_PROMPT]: submittedPrompt(task),
        [PLUGIN_BINDING]: task.pluginCommandHash || null,
        [ACCEPTED_TARGETS]: acceptedTargets(task),
        ...(input.imageEvidence ? { imageEvidence: input.imageEvidence } : {}),
        onAccepted: message => acceptSteeredTask(task, message),
        onFailure: receipt => recordSteerFailure(task, receipt),
      });
      if (task.steerDelivery.state !== "accepted") { acceptSteeredTask(task, r?.message); persist(); }
      emitTask(task); notifySettled(task);
      kick(); return { task: publicTask(task), message: r?.message || null };
    } catch (err) {
      if (err?.preDispatchPersistenceFailed === true) {
        if (prevSteerDelivery === undefined) delete task.steerDelivery;
        else task.steerDelivery = prevSteerDelivery;
        try { persist(); } catch (_) {}
        emitTask(task);
        sweepExpiredQueue();
        kick();
        throw Object.assign(err, {
          deliveryState: "rejected",
          nativeAccepted: false,
          delivered: false,
          task: publicTask(task),
        });
      }
      if (err?.nativeAccepted === true || err?.deliveryState === "accepted") {
        const acceptedMsg = err.steerMessage || (err.message && typeof err.message === "object" ? err.message : null);
        acceptSteeredTask(task, acceptedMsg);
        task.steerDelivery = {
          ...task.steerDelivery,
          state: "accepted",
          persistencePending: true,
          persistenceError: redactString(typeof err?.message === "string" ? err.message : String(err)).slice(0, 500),
          updatedAt: clock(),
        };
        try { persist(); } catch (_) {}
        emitTask(task); notifySettled(task); kick();
        throw Object.assign(err, {
          deliveryState: "accepted",
          nativeAccepted: true,
          delivery: { ...task.steerDelivery },
          task: publicTask(task),
        });
      }
      const state = err?.deliveryState === "rejected" || err?.fallback === "queue" || err?.rpcError ? "rejected" : "unknown";
      // A native failure has already been saved by relay with the session.
      // Local validation errors and transports without callbacks still need a write.
      if (task.steerDelivery.state === "submitting") {
        recordSteerFailure(task, { state, error: redactString(typeof err?.message === "string" ? err.message : String(err)).slice(0, 1000) });
        persistControl(task);
      } else if (err?.persistencePending) {
        persistControl(task);
      }
      emitTask(task);
      if (state === "rejected") sweepExpiredQueue();
      kick();
      if (err && typeof err === "object" && !err.task) err.task = publicTask(task);
      throw err;
    }
  }

  function resolveQueuedSteer(id, body) {
    const task = get(id), receipt = task.steerDelivery;
    const session = store.state.sessions[task.sessionId];
    const sessionReceipt = queuedSteerReceipt(session, task);
    const canReconcileAccepted = Boolean(
      receipt && body?.confirmedByUser === true && body?.resolution === "accepted" && receipt.requestId === body?.requestId
      && (receipt.state === "unknown" || (receipt.state === "accepted" && (receipt.persistencePending || sessionReceipt?.state === "accepted")))
    );
    if (!receipt || (!canReconcileAccepted && receipt.state !== "unknown") || receipt.requestId !== body?.requestId || body?.confirmedByUser !== true
      || !["accepted", "not-delivered"].includes(body.resolution)) throw fail(409, "只有核对过的未知引导可按原请求编号处理");
    const before = { ...task };
    const rollback = () => {
      for (const key of Object.keys(task)) if (!hasOwn(before, key)) delete task[key];
      Object.assign(task, before);
    };
    const apply = () => {
      task.steerDelivery = { ...receipt, state: body.resolution === "accepted" ? "accepted" : "rejected", updatedAt: clock(), confirmedBy: "user", resolution: body.resolution };
      delete task.steerDelivery.persistencePending;
      delete task.steerDelivery.persistenceError;
      if (body.resolution === "accepted") {
        acceptSteeredTask(task, queuedSteerMessage(session, task, sessionReceipt));
      }
    };
    if (sessionReceipt && typeof relay.resolveSteerDelivery === "function") {
      relay.resolveSteerDelivery(task.sessionId, body, { onResolved: apply, onRollback: rollback });
    } else {
      try { apply(); persist(); }
      catch (error) { rollback(); throw error; }
    }
    emitTask(task);
    if (body.resolution === "accepted") notifySettled(task);
    else sweepExpiredQueue();
    kick();
    return { task: publicTask(task) };
  }

  async function cancel(id, cancelOpts) {
    const deferPersist = Boolean(cancelOpts && cancelOpts.deferPersist);
    const task = get(id);
    if (steerBlocked(task)) throw fail(409, "引导正在提交或受理结果待核对，暂不能修改");
    if (task.status === "cancelled") return publicTask(task);
    if (task.status === "completed" || task.status === "failed") {
      throw fail(409, "任务已经结束");
    }
    if (task.status === "queued" || task.status === "paused") {
      task.status = "cancelled";
      task.queueReason = null;
      task.finishedAt = clock();
      recordTaskActivity(task, store.state.sessions[task.sessionId]);
      if (!deferPersist) persistControl(task);
      emitTask(task);
      notifySettled(task);
      kick();
      return publicTask(task);
    }
    if (task.status === "running" || task.status === "starting" || task.status === "stopping") {
      task.stopRequested = true;
      task.status = "stopping";
      task.queueReason = null;
      if (typeof store.saveDeferred === "function" && typeof relay.persistenceHealth === "function" && relay.persistenceHealth().writable) {
        if (!deferPersist) persistSoon();
      } else if (!deferPersist) {
        persistControl(task);
      }
      emitTask(task);
      let stopResult = { requested: true, confirmed: false };
      try {
        if (typeof relay.stop === "function") {
          let timer;
          const receiptMs = Math.max(1, opts.stopReceiptTimeoutMs ?? 150);
          const stopping = Promise.resolve().then(() => relay.stop(task.sessionId, { expectedTaskId: task.id })).then(async result => {
            // Keep fast confirmed stops compatible while avoiding an indefinite
            // HTTP wait for a native terminal notification.
            if (result?.confirmed && !result?.alreadyEnded) await waitSettled(task);
            return result;
          });
          try {
            stopResult = await Promise.race([stopping, new Promise(resolve => {
              timer = setTimeout(() => resolve({ requested: true, confirmed: false }), receiptMs);
            })]) || stopResult;
          } finally { clearTimeout(timer); }
        }
      } catch (err) {
        stopResult = {
          requested: true,
          confirmed: false,
          error: String(err && err.message ? err.message : err),
        };
      }
      if (stopResult && stopResult.error) {
        task.error = redactString(String(stopResult.error));
        persistControl(task);
        emitTask(task);
      }
      cancelOpts?.onStopReceipt?.(stopResult);
      return publicTask(get(id));
    }
    throw fail(409, "当前状态不能取消");
  }

  function resume(id, body) {
    assertModelCallsAllowed(relay);
    const task = get(id);
    if (task.mergedIntoTaskId) throw fail(409, "这条消息已合并到补充任务，请核对合并后的任务");
    if (body != null && (typeof body !== "object" || Array.isArray(body))) throw fail(400, "恢复请求必须是对象");
    const explicitText = body && typeof body.text === "string" ? body.text.trim() : "";
    const key = body && body.clientRequestId != null ? body.clientRequestId : `mh-resume:${task.id}`;
    if (typeof key !== "string" || !key.trim() || key.length > 256 || /[\u0000-\u001f\u007f]/.test(key)) throw fail(400, "clientRequestId 必须是有效幂等键");
    if (body && body.text != null && typeof body.text !== "string") throw fail(400, "恢复消息必须是文本");
    const ancestors = new Set([task.id]);
    let descendant = task;
    while (descendant.resumedFrom) {
      const parent = store.state.tasks[descendant.resumedFrom];
      if (!parent || ancestors.has(parent.id) || parent.sessionId !== task.sessionId || (parent.resumedBy && parent.resumedBy !== descendant.id)) throw fail(409, "续办链不一致，请先核对任务");
      const siblings = Object.values(store.state.tasks).filter(t => t.resumedFrom === parent.id);
      if (siblings.length > 1 || ["queued", "running", "starting", "stopping"].includes(parent.status)) throw fail(409, "续办链已有活动 attempt 或冲突记录");
      ancestors.add(parent.id); descendant = parent;
    }
    const sameIntent = existing => existing.resumeRequest
      ? existing.resumeRequest.text === explicitText
      : !explicitText || existing.input?.text === explicitText;
    // A parent is immutable after accepting one continuation. Requests from another
    // panel (even with a different key) resolve to that same attempt or conflict.
    const children = Object.values(store.state.tasks).filter(t => t.resumedFrom === task.id);
    if (task.resumedBy) {
      const child = store.state.tasks[task.resumedBy];
      if (!child || child.sessionId !== task.sessionId || child.resumedFrom !== task.id) throw fail(409, "续办链不一致，请先核对任务");
      if (!children.includes(child)) children.push(child);
    }
    if (children.length > 1 || children.some(child => child.id === task.id)) throw fail(409, "存在多个或循环续办记录，请先核对任务");
    if (children.length) {
      const existing = children[0];
      if (existing.sessionId !== task.sessionId || !sameIntent(existing)) throw fail(409, "该任务已有不同的续办请求");
      if (!task.resumedBy) { task.resumedBy = existing.id; persist(); emitTask(task); }
      return publicTask(existing);
    }
    const keyed = findByClientRequest(task.sessionId, key);
    if (keyed) throw fail(409, "clientRequestId 已用于其他任务请求");
    if (["queued", "running", "starting", "stopping"].includes(task.status)) throw fail(409, "任务仍在队列或执行中");
    if (task.status === "completed") throw fail(409, "已完成的任务不能恢复");
    const session = relay.getSession(task.sessionId);
    const neverStarted = !task.startedAt && (task.status === "paused" || task.status === "cancelled" || task.status === "interrupted")
      || neverReachedEngine(task, session);
    const automatic = body?.[AUTO_RESUME] === true;
    if (!automatic && relay.taskRestartHolds?.(task.sessionId)) {
      throw Object.assign(fail(409, "本会话正在准备重启续办，请稍后核对"), { code: "RESTART_PENDING" });
    }
    if (automatic) {
      checkNativeBinding(task.input);
      checkModelToolConfiguration(task.input);
      if (!task.startedAt && task.queueDeadlineAt && !(Date.parse(task.queueDeadlineAt) > Date.parse(clock()))) {
        throw Object.assign(fail(409, "原任务的排队期限已过，请核对后手动续办"), { code: "TASK_QUEUE_TIMEOUT" });
      }
    }
    // Records written before the end of an execution was tracked carry no
    // `executionEnded` at all, on the task or on its reply. Their conversation
    // is not locked (the checks below still refuse a busy / 待核对 one), so a new
    // message may already go to the same native session; refusing only the
    // continuation protected nothing and left a button that could never work.
    const reply = lastAgentMessage(session, task);
    if (task.status === "failed" && (relay._protocol?.(task.input.engine) || task.input.engine) === "codex" &&
        (task.errorCode === "MODEL_UNAVAILABLE" || reply?.errorCode === "MODEL_UNAVAILABLE" ||
         modelCatalogRejection(task.error) || modelCatalogRejection(reply?.error))) {
      throw Object.assign(fail(409, "Codex 已拒绝这个任务的模型。续办会沿用原模型，请重新选择成员模型后发送原任务；工作流请修改失败的步骤后继续。"), { code: "MODEL_UNAVAILABLE" });
    }
    const untracked = !hasOwn(task, "executionEnded") && Boolean(reply) && !hasOwn(reply, "executionEnded")
      && !(reply.errorInfo && hasOwn(reply.errorInfo, "executionEnded")) && !(task.errorInfo && hasOwn(task.errorInfo, "executionEnded"));
    const executionUnknown = !neverStarted && !untracked && task.executionEnded !== true;
    const directRun = hasDirectSessionRun(session, jobForSession(task.sessionId));
    if (directRun || session.stopState === "unconfirmed" || (session.stopState === "stopping" && !session.groupParentMemberId) || executionUnknown) {
      const err = fail(409, "原生执行是否结束尚未确认，请先核对原 attempt");
      err.errorInfo = { ...normalizeErrorInfo(task.errorInfo || {}, { category: "runtime" }), retryable: false, executionEnded: null };
      throw err;
    }
    const recovery = task.errorInfo ? normalizeErrorInfo(task.errorInfo) : null;
    if (recovery && ["rate_limit", "transient"].includes(recovery.category) && Date.parse(recovery.retryAt) > Date.parse(clock())) {
      const err = fail(429, `服务冷却中，请等待至 ${recovery.retryAt} 后续办`);
      err.errorInfo = recovery;
      throw err;
    }
    if (!neverStarted) {
      const currentNativeId = session.nativeIds?.[task.input.engine] || (session.engine === task.input.engine ? session.nativeId : null);
      if (!task.nativeId || currentNativeId !== task.nativeId) {
        throw Object.assign(fail(409, "缺少匹配的精确原生会话，不能恢复旧 attempt"), { code: "NATIVE_BINDING_CHANGED" });
      }
    }
    const frozenSpaceId = task.input?.spaceId || task.spaceId || null;
    const taskBelongsToTeam = Boolean(
      session.spaceId || frozenSpaceId
      || task.memberId || task.memberSnapshot
      || task.input?.memberId || task.input?.memberSnapshot
    );
    if (frozenSpaceId && !store.state.spaces?.[frozenSpaceId]) {
      throw Object.assign(fail(409, "原团队空间已删除，已受理的冻结团队任务不能按个人权限续办"), { code: "TEAM_SPACE_DELETED" });
    }
    if (taskBelongsToTeam && !session.spaceId) {
      throw Object.assign(fail(409, "原团队空间归属已失效，已受理的冻结团队任务不能按个人权限续办"), { code: "TEAM_SPACE_DELETED" });
    }
    // Legacy personal read-only would become project in both snapshotInput
    // and relay.send. Never migrate that permission during unattended replay.
    if (automatic && !taskBelongsToTeam && task.input.executionMode === "read-only") {
      throw Object.assign(fail(409, "请先核对旧个人任务的只读权限，再手动续办"), { code: "RESTART_PERMISSION_CHANGED" });
    }
    const resumeRequest = { clientRequestId: key, text: explicitText, resultTaskId: task.id };
    const nextInput = {
      sessionId: task.sessionId,
      [SPACE_PREPARED]: true,
      ...(frozenSpaceId ? { spaceId: frozenSpaceId } : {}),
      memberId: task.input.memberId || null,
      ...(task.input.memberId && frozenSpaceId ? { memberSpaceId: frozenSpaceId } : {}),
      ...(task.input.memberSnapshot ? { memberSnapshot: cloneJson(task.input.memberSnapshot) } : {}),
      ...(neverStarted && !explicitText && task.input.spaceBrief ? { spaceBrief: task.input.spaceBrief } : {}),
      text: neverStarted && !explicitText ? task.input.text : continuationText(task, body),
      ...(neverStarted && !explicitText ? {
        [USER_PROMPT]: submittedPrompt(task),
        ...(task.input.literalBody ? { literalBody: true } : {}),
        [PLUGIN_BINDING]: task.pluginCommandHash || null,
        [ACCEPTED_TARGETS]: acceptedTargets(task),
        ...(task.input.memberBriefHash ? { memberBriefHash: task.input.memberBriefHash } : {}),
        ...(task.input.sshHostIds?.length ? { sshHostIds: task.input.sshHostIds.slice() } : {}),
      } : {}),
      ...(task.input.collaborationMode ? { collaborationMode: task.input.collaborationMode } : {}),
      ...(neverStarted && !explicitText && task.input.command ? { command: task.input.command, [COMMAND_PLAN]: task.commandPlan } : {}),
      engine: task.input.engine,
      ...(task.input.engine === "pi" ? { [PI_CONTEXT_SNAPSHOT]: task.input.piContextSnapshot || legacyTaskContext(task) } : {}),
      ...(task.input.engine === "pi" ? { [PI_CACHE_POLICY]: Object.freeze(taskPiCachePolicy(task.input)) } : {}),
      model: task.input.model,
      sourceConnectionId: task.input.sourceConnectionId,
      sourceConnectionRevision: task.input.sourceConnectionRevision,
      accountConnectionId: task.input.accountConnectionId,
      effort: task.input.effort,
      executionMode: (neverStarted && !task.workflowId && !taskBelongsToTeam && !session.managedOrigin
        && task.input.engine !== "dsh" && task.input.executionMode === "read-only")
        ? "project" : task.input.executionMode,
      outputStyle: task.input.outputStyle,
      showThoughts: task.input.showThoughts,
      // Only re-attach original files if the prior attempt never reached the engine.
      // Once the native session has accepted the turn, continuation sends text only
      // rather than duplicating full base64 images in the native transcript.
      attachments: neverStarted ? (task.input.attachments || []).slice() : [],
      references: task.input.references,
      skillNames: (task.input.skillNames || []).slice(),
      mcpServerNames: (task.input.mcpServerNames || []).slice(),
      skipContextTransfer: !neverStarted || task.input.skipContextTransfer,
      keepDraft: true,
      workflowId: task.workflowId,
      stepIndex: task.stepIndex,
      resumedFrom: task.id,
      [RESUME_ACCEPTANCE]: true,
      clientRequestId: key,
    };
    const { IMAGE_INTAKE, RESUME_IMAGE_INPUT } = require("./image-input");
    const imageSource = body?.[RESUME_IMAGE_INPUT] || (body?.[IMAGE_INTAKE] ? body : null);
    const group = opts.prepareGroupResume?.(task, session, neverStarted && !explicitText, ancestors, automatic);
    if (automatic && !group && (task.groupTurn || task.input.groupTurn || session.groupLane)) {
      throw Object.assign(fail(409, "重启前的群聊成员或轮次已变化，请核对后手动续办"), { code: "RESTART_GROUP_CHANGED" });
    }
    if (group) {
      nextInput.groupTurn = group.turn;
      if (neverStarted && !explicitText && task.input.groupContext) nextInput.groupContext = task.input.groupContext;
    }
    // Commit the resumed attempt, original link and parent round together.
    // A retry already resolved above must never create a second round.
    const checkpoint = neverStarted && !explicitText && task.guideContinuation;
    const batch = group || automatic || checkpoint ? [] : null;
    const input = imageSource ? relay.rebindImageInput(imageSource, task.sessionId, nextInput) : nextInput;
    const next = enqueue(input, batch && { batch });
    const previousChild = task.resumedBy;
    let child;
    try {
      if (batch) batch[0].accept();
      child = get(next.id);
      if (checkpoint) child.guideContinuation = cloneJson(checkpoint);
      if (automatic) {
        if (child.input.executionMode !== task.input.executionMode) {
          throw Object.assign(fail(409, "原任务的执行权限已变化，请核对后手动续办"), { code: "RESTART_PERMISSION_CHANGED" });
        }
        child.queueOrder = queueRank(task);
        if (!task.startedAt) {
          if (task.queueDeadlineAt) child.queueDeadlineAt = task.queueDeadlineAt;
          else delete child.queueDeadlineAt;
          if (task.priority) { child.priority = task.priority; child.prioritizedAt = task.prioritizedAt; }
        }
      }
      child.resumeRequest = { ...resumeRequest, resultTaskId: child.id };
      child.nativeId = task.nativeId || child.nativeId;
      if (neverStarted && !explicitText && task.startedAt) child.redeliverOf = task.id;
      task.resumedBy = next.id;
      if (group) group.accept(publicTask(child));
      persist();
    } catch (error) {
      if (batch) {
        batch[0].rollback();
        group?.rollback();
        task.resumedBy = previousChild;
      }
      throw error;
    }
    if (batch) {
      batch[0].publish();
      kick();
      group?.publish(child);
    }
    emitTask(task);
    return publicTask(child);
  }

  function mirrorSession(session) {
    if (!session) return;
    const job = jobForSession(session.id);
    let task = null;
    if (job && job.taskId && store.state.tasks[job.taskId] && store.state.tasks[job.taskId].sessionId === session.id) {
      task = store.state.tasks[job.taskId];
    }
    if (!task) {
      const msg = (session.messages || []).findLast(m => m?.taskId && store.state.tasks[m.taskId]);
      if (msg && store.state.tasks[msg.taskId].sessionId === session.id) task = store.state.tasks[msg.taskId];
    }
    if (!task) {
      task = Object.values(store.state.tasks).find((t) => t.sessionId === session.id && (t.status === "running" || t.status === "stopping")) || null;
    }
    if (!task) {
      if (!session.busy) kick();
      return;
    }
    const msg = lastAgentMessage(session, task);
    const before = task.status;
    const nativeBefore = task.nativeId;
    const responseBefore = task.responseMessageId;
    if (msg) applyMessageToTask(task, session, msg);
    else if (job && job.taskId === task.id) {
      task.nativeId = job.nativeId || task.nativeId;
      task.turnId = job.turnId || task.turnId;
      if (job.agentMsgId) task.responseMessageId = task.responseMessageId || job.agentMsgId;
    }
    if (task.status === "running" && job?.waitingForChildren?.size && session.stopState !== "unconfirmed" && !job.stopRequested) {
      task.executionPhase = "waiting-for-children";
      task.waitingState = "waiting_children";
    } else {
      delete task.waitingState;
    }
    if (task.nativeId !== nativeBefore || task.responseMessageId !== responseBefore) persistControl(task);
    else if (task.status !== before) {
      try { persistSoon(); } catch (error) { persistenceFailed(task, error); }
    }
    emitTask(task);
    if (!session.busy) kick();
  }

  function concurrencySnapshot() {
    const settings = store.state.settings || {};
    const sessions = store.state.sessions || {};
    const tasks = Object.values(store.state.tasks || {}).filter(Boolean);
    const jobs = currentJobs();
    const waitingChildrenIds = [];
    const waitingUserIds = [];
    const runnableByEngine = {};
    const sourceHolders = {};
    const accountHolders = {};
    let runnableCount = 0;
    for (const job of jobs) {
      if (!job) continue;
      const waitingKids = isWaitingChildrenJob(job, sessions);
      const pendingUser = Boolean(
        (job.pendingApprovals && job.pendingApprovals.size)
        || (job.pendingUserInputs && job.pendingUserInputs.size)
        || (job.pendingInteractionRequests && job.pendingInteractionRequests.size)
      );
      if (waitingKids) waitingChildrenIds.push(job.sessionId);
      else {
        runnableCount++;
        const eng = job.engine || sessions[job.sessionId]?.engine || "unknown";
        runnableByEngine[eng] = (runnableByEngine[eng] || 0) + 1;
      }
      if (pendingUser) waitingUserIds.push(job.sessionId);
      const srcId = job.sourceConnectionId || sessions[job.sessionId]?.sourceConnectionId || null;
      if (srcId) sourceHolders[srcId] = (sourceHolders[srcId] || 0) + 1;
      const engForAcc = job.engine || sessions[job.sessionId]?.engine || "codex";
      const accId = job.accountConnectionId || sessions[job.sessionId]?.accountConnectionId || (engForAcc !== "pi" ? "local-native" : null);
      if (accId) accountHolders[accId] = (accountHolders[accId] || 0) + 1;
    }
    return {
      queuedMessages: tasks.filter(t => t.status === "queued").length,
      liveSessions: Object.values(sessions).filter(s => s && (s.busy || jobs.some(j => j && j.sessionId === s.id))).length,
      runnableSlots: {
        active: runnableCount,
        maxGlobal: concurrencyLimit(settings.maxConcurrentTasks),
        maxPerEngineDefault: concurrencyLimit(settings.maxConcurrentPerEngine),
        subagentMaxConcurrency: settings.subagentMaxConcurrency ?? null,
        byEngine: runnableByEngine,
      },
      waitingChildrenSessions: waitingChildrenIds,
      waitingUserSessions: waitingUserIds,
      quotas: {
        sourceHolders,
        sourceLimits: { ...(settings.sourceConcurrencyLimits || {}) },
        accountHolders,
        accountLimits: { ...(settings.accountConcurrencyLimits || {}) },
      },
    };
  }

  function subscribe(taskId, sink) {
    const listener = typeof sink === "function" ? { taskId, notify: sink } : { taskId, writer: createEventWriter(sink) };
    listeners.add(listener);
    return () => { listener.writer?.close(); listeners.delete(listener); };
  }

  async function close() {
    if (closed) return;
    closed = true;
    for (const listener of listeners) listener.writer?.close();
    listeners.clear();
    clearQueueExpiryTimer();
    for (const taskId of journalRetries.keys()) clearJournalRetry(taskId);
    for (const task of Object.values(store.state.tasks)) {
      if (task.status === "queued") {
        task.status = "paused";
        task.queueReason = null;
        task.pausedReason = task.pausedReason || "shutdown";
        task.error = task.error || "服务关闭，排队任务未执行";
      }
    }
    persist();
  }

  if (recoveredSteering) persist();

  return {
    enqueue,
    get,
    list,
    cancel,
    recallQueued,
    recallQueuedAsync,
    reorderQueue,
    editQueued,
    steerQueued,
    resolveQueuedSteer,
    prioritizeQueued,
    preemptQueued,
    guideQueued,
    resume,
    kick,
    close,
    subscribe,
    emitTask,
    eventPayload,
    mirrorSession,
    publicTask,
    attachmentInUse,
    continuationText,
    findByClientRequest,
    concurrencySnapshot,
    sweepExpiredQueue,
    activeJobs: () => currentJobs(),
    getRaw: get,
  };
}

module.exports = {
  TASK_STATUSES,
  snapshotInput,
  scopedModelEffort,
  pickExecutionMode,
  normalizeProjectPath,
  queueBlockers,
  queueReason,
  isWaitingChildrenJob,
  canRunWithJobs,
  publicTask: formatPublicTask,
  continuationText,
  lastAgentMessage,
  applyMessageToTask,
  createTaskScheduler,
  assertModelCallsAllowed,
};
