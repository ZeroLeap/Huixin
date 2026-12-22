"use strict";
/*! 彗心 (Huixin) · HX-5F9C-27AD-81E6 · See LICENSE */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { createStore, compactPersistedSession, migrateSession, isExecutionMode, assertEngineExecutionMode, engineExecutionMode, normalizeUi, mergeUiPatch, touchSession, bindingReference, AUTO_COMPACT_LIMITS, AUTO_COMPACT_ENGINES, validAutoCompactTokens, validAutoCompactRatio } = require("./store");
const { createSessionPush } = require("./session-push");
const { attachSkillsMcp, collectCodexIntegrations } = require("./skills-mcp");
const { withDeselectedCodexServers } = require("./integration-runtime");
const { messageResultText } = require("./message-result");
const { COMMAND_PLAN, PLUGIN_BINDING, commandFrom, freezeCommandPlan, commandEngineText } = require("./commands");
const { NATIVE_COMMAND, attachNativeCommands, sameBinding, bindingFor, sanitizeCommands, validateSwarmTask, runtimeMatchesCommandChoice, extractPromptDirective } = require("./native-commands");
const { publicCredentialFailure } = require("./model-sources");
const { SPACE_PREPARED, resolveSessionSpace, prepareSpaceInput, pinSessionMemberModel, submittedSpaceText, stripSpaceBrief, validateSpaceExecution, modelAllowed } = require("./spaces");
const { buildGroupChatPrompt, collectLiveDirectoryActivity, buildLiveDirectoryPrompt, groupRosterHash, isGroupPromptDelivered, hasDirectSessionRun, advanceGroupLaneHistory, antigravityPublicStage, antigravityHandoffFilter, parseSwarmTask } = require("./group-chat");
const { PI_CONTEXT_SNAPSHOT, validatePiContextSnapshot, resolvePiContext } = require("./pi-context-policy");
const { resolveSessionPiContext, rememberSessionPiContext, applyExplicitPiContextRebind } = require("./pi-session-policy");
const { withProviderMetadata } = require("./pi-execution-model");
const { effortProblem } = require("./pi-model-reasoning");
const { outputContinuation } = require("./output-continuation");
const { browseFolder } = require("./system-dialogs");
const { SSH_TURN_BINDING, ordinarySshTurn, sshTurnContext, sshTargetsContext } = require("./ssh-chat");
const { USER_PROMPT, ACCEPTED_TARGETS, requestKey, resolveAcceptedTargets } = require("./ssh-submission");
const { attachCliUpdates } = require("./cli-updates");
const { otherEngine, collectFileRefs, firstUserTask, followUpUserNotes, buildHandoffText, planHandoffImages,
  capabilityRequirements, checkCapabilityRequirements, capabilityEvidence } = require("./handoff");
const { isTransport, applyAdapterEvent, textFromEvents, toolsFromEvents, describeApproval, nativeErrorText, executionFromEvents, summarizeExecution, usageFromNative, contextUsageFromEvent } = require("./turn-view");
const { createAttachmentStore, engineAllowsImage, mergeFilesById, buildCodexInput, buildGrokPrompt, buildPiPrompt,
  validateImageFiles, assertAttachmentLimits, publicMeta, byPath, MAX_BUFFER_FILE, MAX_COUNT, MAX_TOTAL, MAX_IMAGE_COUNT, MAX_IMAGE_TOTAL } = require("./attachments");
const { PI_CACHE_POLICY, resolvePiCachePolicy, normalizePiCachePolicy } = require("./pi-cache-policy");
const { unseenMessages, mergeByTime, applyCursor, markDelivered, compactSessionContext, collectHistoryFiles, collectSessionTrackedPaths, captureWorkspaceBasis, computeWorkspaceDeltaForEngine, buildExecutionHandoffCapsule, planTransfer, formatPreferenceText, DEFAULT_MAX_CHARS } = require("./context");
const { classifyError, modelCatalogRejection, mediaBudgetExceeded } = require("./errors");
const { createEngineRegistry, extractAcpModelState, isInteractiveAuthMethod } = require("./engines");
const { engineCapabilities } = require("./engine-capabilities");
const { attachRuntimeResources } = require("./runtime-resources");
const { attachAntigravityPrewarm, ANTIGRAVITY_INIT_TIMEOUT_MS, ANTIGRAVITY_RPC_TIMEOUT_MS } = require("./antigravity-prewarm");
const { resolveSystemProxyFingerprintAsync } = require("./system-proxy");
const { attachBackendServices, publicWorkflow } = require("./backend-services");
const { attachSchedules } = require("./schedules");
const { canRunWithJobs, queueReason, publicTask } = require("./tasks");
const { classifyRestartExit } = require("./task-restart");
const { captureSubmittedDraft, consumeSubmittedDraft, noteDraftEdit } = require("./draft-consumption");
const { createModelsCache } = require("./models-cache");
const { attachUserInputs, projectAsyncQuestions } = require("./user-input");
const { attachInteractionRequests } = require("./interaction-requests");
const { attachRevert } = require("./revert");
const { attachNativeHistory } = require("./native-history-relay");
const { ALLOW_ONCE, ALLOW_SESSION, REJECT_ONCE, permissionOutcome, acpApprovalDecisions, nativePermissionOptions } = require("../../probes/lib/approval");
const { requireSuccessfulTurn } = require("../../probes/lib/turn-outcome");
const { redactString } = require("../../probes/lib/redact");
const { RUNTIME_LIMITS, LIVE_LIMITS } = require("../../probes/lib/constants");
const { createManagedAgents, MANAGED_ORIGIN } = require("./managed-agents");
const { createManagedBrowserManager } = require("./managed-browser");
const { canonicalMcpNames } = require("./browser-identity");
const { createWebToolsMcpHost } = require("./web-tools-mcp");
const { resourceCatalogHint, recordUsedSkill } = require("./mh-resource-tools");
const { applyDefaultPrompt } = require("./mh-resource-profiles");
const { createSystemPrompts, applyPersonalContext } = require("./system-prompts");
const { normalizeErrorInfo } = require("../../probes/lib/error-info");
const { NATIVE_EXECUTION_BINDING, MODEL_TOOL_CONFIGURATION_BINDING, connectionBinding, bindingConflict } = require("./connection-binding");
const { attachModelToolRuntime } = require("./model-tool-runtime");
const { attachNativeCatalogOverlay, catalogTransportUnavailable } = require("./native-integration-catalog");
const { extractFinalAgentAnswer, completedCommentary } = require("../../probes/lib/codex-events");

function fail(status, message) {
  const err = new Error(message);
  err.statusCode = status;
  return err;
}

function integrationState(mcpState, skillsState) {
  if (mcpState === "error" || skillsState === "error") return "error";
  if (mcpState === "unsupported" || skillsState === "unsupported") return "unsupported";
  if (mcpState === "loaded" && skillsState === "loaded") return "loaded";
  return "error";
}

function idleIntegrations(state, engine, generation, limitations) {
  return {
    runtime: { state, engine, generation },
    mcp: { state, servers: [] },
    skills: { state, items: [] },
    limitations,
    status: state,
    message: limitations[0] || "",
  };
}

function integrationNames(value, label) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > 30 || value.some((name) => typeof name !== "string" || !name.trim() || name.length > 200)) {
    throw fail(400, `${label}必须是有效的名称列表`);
  }
  return [...new Set(value)];
}

function sandboxFor(mode) {
  if (mode === "full") return "danger-full-access";
  if (mode === "project") return "workspace-write";
  return "read-only";
}

function approvalFor(mode) {
  return mode === "full" ? "never" : "untrusted";
}

function normalizeMode(v) {
  return isExecutionMode(v) ? v : "read-only";
}

function isAdapterLike(obj) {
  return Boolean(obj && (
    typeof obj.runTurn === "function"
    || typeof obj.sessionPrompt === "function"
    || typeof obj.threadStart === "function"
    || typeof obj.sessionNew === "function"
  ));
}

function pickNativeModel(...sources) {
  for (const src of sources) {
    if (!src) continue;
    if (typeof src === "string" && src.trim()) return src.trim();
    if (typeof src !== "object") continue;
    if (typeof src.currentModel === "string" && src.currentModel.trim()) return src.currentModel.trim();
    if (isAdapterLike(src)) continue;
    const v = src.model
      || (src.thread && src.thread.model)
      || (src.turn && src.turn.model)
      || (src.completed && src.completed.model);
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
}

function pickNativeEffort(...sources) {
  for (const src of sources) {
    if (!src) continue;
    if (typeof src === "string" && src.trim()) return src.trim();
    if (typeof src !== "object") continue;
    if (typeof src.currentEffort === "string" && src.currentEffort.trim()) return src.currentEffort.trim();
    if (isAdapterLike(src)) continue;
    const v = src.effort || src.reasoningEffort
      || (src.thread && (src.thread.reasoningEffort || src.thread.effort))
      || (src.turn && (src.turn.reasoningEffort || src.turn.effort))
      || (src.completed && (src.completed.reasoningEffort || src.completed.effort));
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
}

function settingsOf(store) {
  return (store && store.state && store.state.settings) || {};
}

function extraHas(extra, key) {
  return Boolean(extra && Object.prototype.hasOwnProperty.call(extra, key));
}

function settingFlag(store, extra, key, defaultValue) {
  if (extraHas(extra, key)) return extra[key] !== false;
  const settings = settingsOf(store);
  if (!Object.prototype.hasOwnProperty.call(settings, key) || settings[key] == null) return defaultValue;
  return settings[key] !== false;
}

function agentDefaultOf(store, engine) {
  const settings = settingsOf(store);
  const map = settings.agentDefaults;
  if (!map || typeof map !== "object" || !engine) return {};
  const rec = map[engine];
  return rec && typeof rec === "object" ? rec : {};
}

function projectFor(store, session) {
  const projects = store && store.state && store.state.projects;
  if (!projects || !session || !session.project) return null;
  return Object.values(projects).find((p) => p && p.path === session.project) || null;
}

function resolveRequestedModel(store, session, engine, prevEngine, extra, handoff) {
  if (extraHas(extra, "model")) {
    if (extra.model == null || extra.model === "") return null;
    return String(extra.model);
  }
  const prefs = session && session.enginePrefs && session.enginePrefs[engine];
  if (extraHas(prefs, "model")) return prefs.model ? String(prefs.model) : null;
  if (engine === "pi" && session?.piBinding?.model) return session.piBinding.model;
  const ad = agentDefaultOf(store, engine);
  if (ad.model) return String(ad.model);
  if (!handoff && engine === prevEngine && session && session.model) return String(session.model);
  const project = projectFor(store, session);
  if (project) {
    const d = project.defaults || {};
    if (d.engine === engine && d.model) return String(d.model);
    if (project.defaultEngine === engine && project.defaultModel) return String(project.defaultModel);
  }
  const settings = settingsOf(store);
  if (settings.models && settings.models[engine] && settings.models[engine].model) {
    return String(settings.models[engine].model);
  }
  if (settings.defaultEngine === engine && settings.defaultModel) return String(settings.defaultModel);
  return null;
}

// A resumed Codex thread can keep its previous model when the override is omitted.
function codexDefaultAfterRejection(relay, session, engine) {
  const nativeId = session.nativeIds?.[engine] || (session.engine === engine && session.nativeId);
  if (!nativeId) return null;
  const reply = session.messages.findLast(m => m?.role === "agent" && m.engine === engine &&
    m.kind !== "native_command" && (m.nativeRun?.nativeId || m.nativeId) === nativeId &&
    (m.status === "completed" || (m.status === "failed" && (m.errorCode === "MODEL_UNAVAILABLE" || modelCatalogRejection(m.error)))));
  if (reply?.status !== "failed") return null;
  const previous = reply.requestedModel || reply.confirmedModel || reply.model || relay.store.state.tasks?.[reply.taskId]?.input?.model;
  const choices = relay.modelsCache.currentCodexTeamModels(engine, session.project)?.filter(row => row.isDefault === true);
  if (previous && choices?.length === 1 && choices[0].id && choices[0].id !== previous) return choices[0].id;
  throw Object.assign(fail(409, "这个 Codex 线程的上一个模型已被拒绝，当前无法确认可用于恢复的默认模型。请刷新模型目录，选择其他具体模型后重新发送。"), { code: "MODEL_UNAVAILABLE" });
}

function resolveRequestedEffort(store, session, engine, prevEngine, extra, handoff, model) {
  if (extraHas(extra, "effort")) {
    if (extra.effort == null || extra.effort === "") return null;
    return String(extra.effort);
  }
  const prefs = session && session.enginePrefs && session.enginePrefs[engine];
  if (extraHas(prefs, "effort") && (!extraHas(prefs, "model") || prefs.model === model)) return prefs.effort ? String(prefs.effort) : null;
  const ad = agentDefaultOf(store, engine);
  if (ad.effort && (!ad.model || ad.model === model)) return String(ad.effort);
  if (!handoff && engine === prevEngine && session && session.model === model && session.effort) return String(session.effort);
  const project = projectFor(store, session);
  if (project) {
    const d = project.defaults || {};
    if (d.engine === engine && d.effort && (!d.model || d.model === model)) return String(d.effort);
    if (project.defaultEngine === engine && project.defaultEffort && (!project.defaultModel || project.defaultModel === model)) return String(project.defaultEffort);
  }
  const settings = settingsOf(store);
  if (settings.models?.[engine]?.effort && (!settings.models[engine].model || settings.models[engine].model === model)) {
    return String(settings.models[engine].effort);
  }
  if (settings.defaultEngine === engine && settings.defaultEffort && (!settings.defaultModel || settings.defaultModel === model)) return String(settings.defaultEffort);
  return null;
}

function resolveRequestedMode(store, session, engine, prevEngine, extra) {
  assertEngineExecutionMode(engine, extra && extra.executionMode);
  if (engine === "dsh") return "native";
  const isPersonal = Boolean(
    session && isExecutionMode(session.executionMode) && !session.spaceId && !session.managedOrigin && !session.workflowId
    && !(extra && (extra.workflowId || extra.spaceId || extra.memberId || extra.memberSnapshot))
  );
  const normalizePersonal = (mode) => (isPersonal && mode === "read-only" ? "project" : mode);
  if (extraHas(extra, "executionMode") && extra.executionMode) return normalizePersonal(normalizeMode(extra.executionMode));
  const prefs = session && session.enginePrefs && session.enginePrefs[engine];
  if (prefs && isExecutionMode(prefs.executionMode)) return normalizePersonal(prefs.executionMode);
  if (engine === prevEngine && session && isExecutionMode(session.executionMode)) {
    return normalizePersonal(session.executionMode);
  }
  const ad = agentDefaultOf(store, engine);
  if (isExecutionMode(ad.executionMode)) return normalizePersonal(ad.executionMode);
  const project = projectFor(store, session);
  if (project) {
    const d = project.defaults || {};
    if (d.engine === engine && isExecutionMode(d.executionMode)) return normalizePersonal(d.executionMode);
  }
  const settings = settingsOf(store);
  if (isExecutionMode(settings.executionMode) && settings.executionMode !== "native") return normalizePersonal(settings.executionMode);
  return "project";
}

function resolveOutputStyle(store, engine, extra) {
  const raw = extraHas(extra, "outputStyle")
    ? extra.outputStyle
    : agentDefaultOf(store, engine).outputStyle;
  if (raw === "concise" || raw === "detailed") return raw;
  return "default";
}

function resolveShowThoughts(store, engine, extra) {
  if (extraHas(extra, "showThoughts")) return extra.showThoughts !== false;
  const ad = agentDefaultOf(store, engine);
  if (Object.prototype.hasOwnProperty.call(ad, "showThoughts") && ad.showThoughts != null) {
    return ad.showThoughts !== false;
  }
  return true;
}

function newId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
}

function titleFrom(text) {
  const line = String(text || "").trim().split(/\r?\n/)[0].replace(/\s+/g, " ");
  if (!line) return "新会话";
  return line.length > 28 ? `${line.slice(0, 28)}…` : line;
}

function isForbiddenNativeId(id) {
  const s = String(id || "").trim().toLowerCase();
  return s === "latest" || s === "last" || s === "continue" || s === "--last" || s === "--continue";
}

// Look past a failed handshake, but never past a delivered or uncertain turn.
// Old versions also used MEDIA_BUDGET_EXCEEDED for unrelated mediaresolve errors.
function lastMediaFailure(session, nativeId, memberId) {
  if (!nativeId || /^agy-\d+$/.test(nativeId)) return null;
  const last = session.messages.findLast(m => m?.role === "agent" && m.engine === "antigravity"
    && !m.laneSessionId && (m.memberId || null) === memberId
    && !(m.deliveryState === "not_delivered" && m.executionEnded === true && !m.nativeRun && !m.turnId));
  return last?.nativeId === nativeId && last.status === "failed" && last.executionEnded === true
    && last.errorCode === "MEDIA_BUDGET_EXCEEDED" && mediaBudgetExceeded(last.error)
    && !last.nativeMediaCompacted ? last : null;
}

function promptTokensFromUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  const input = Number.isSafeInteger(usage.inputTokens) && usage.inputTokens >= 0 ? usage.inputTokens : null;
  const cached = Number.isSafeInteger(usage.cachedInputTokens) && usage.cachedInputTokens >= 0 ? usage.cachedInputTokens : 0;
  const cacheWrite = Number.isSafeInteger(usage.cacheWriteInputTokens) && usage.cacheWriteInputTokens >= 0 ? usage.cacheWriteInputTokens : 0;
  if (usage.inputIncludesCached === false) {
    const sum = (input || 0) + cached + cacheWrite;
    return sum > 0 ? sum : null;
  }
  return input && input > 0 ? input : null;
}

const FALLBACK_CONTEXT_WINDOWS = Object.freeze({
  antigravity: 1048576,
  gemini: 1048576,
  codex: 258400,
  claude: 200000,
  grok: 256000,
  kimi: 256000,
  dsh: 128000,
  copilot: 200000,
  qwen: 256000,
  opencode: 200000,
});

function latestNativeContextSnapshot(session, engine, nativeId, memberId = null) {
  if (!session || !engine || !nativeId) return null;
  const messages = Array.isArray(session.messages) ? session.messages : [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || m.role !== "agent" || m.engine !== engine || m.laneSessionId) continue;
    if ((m.memberId || null) !== (memberId || null)) continue;
    if (m.status === "streaming" || m.status === "stopping") continue;
    const msgNativeId = m.contextUsage?.nativeSessionId || m.nativeId || null;
    if (msgNativeId !== nativeId) continue;
    if (m.nativeCommand === "compact" && m.status === "completed") return null;
    const cap = Number.isSafeInteger(m.contextUsage?.capacityTokens) && m.contextUsage.capacityTokens > 0
      ? m.contextUsage.capacityTokens : null;
    if (m.contextUsage?.engine === engine && m.contextUsage.nativeSessionId === nativeId
      && Number.isSafeInteger(m.contextUsage.usedTokens) && m.contextUsage.usedTokens > 0) {
      return { usedTokens: m.contextUsage.usedTokens, capacityTokens: cap };
    }
    if (m.autoCompaction?.status === "completed" && m.autoCompaction.nativeId === nativeId) return null;
    const fromUsage = promptTokensFromUsage(m.usage);
    if (fromUsage !== null) return { usedTokens: fromUsage, capacityTokens: cap };
  }
  return null;
}

function latestEngineCapacityTokens(session, engine, nativeId) {
  const messages = Array.isArray(session?.messages) ? session.messages : [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || m.role !== "agent" || m.engine !== engine) continue;
    if (nativeId && m.contextUsage?.nativeSessionId && m.contextUsage.nativeSessionId !== nativeId) continue;
    if (Number.isSafeInteger(m.contextUsage?.capacityTokens) && m.contextUsage.capacityTokens > 0) {
      return m.contextUsage.capacityTokens;
    }
  }
  return null;
}

function resolveAutoCompactLimit(defaults, capacityTokens, engine) {
  if (!defaults || typeof defaults !== "object" || !AUTO_COMPACT_ENGINES.includes(engine)) return null;
  if (validAutoCompactTokens(defaults.autoCompactTokens)) {
    return {
      triggerTokens: defaults.autoCompactTokens,
      ratio: null,
      capacityTokens: Number.isSafeInteger(capacityTokens) && capacityTokens > 0 ? capacityTokens : null,
    };
  }
  if (validAutoCompactRatio(defaults.autoCompactRatio)) {
    const cap = Number.isSafeInteger(capacityTokens) && capacityTokens > 0
      ? capacityTokens
      : FALLBACK_CONTEXT_WINDOWS[engine] || null;
    if (!cap) return null;
    const triggerTokens = Math.max(AUTO_COMPACT_LIMITS.min, Math.min(AUTO_COMPACT_LIMITS.max, Math.floor(cap * defaults.autoCompactRatio)));
    return { triggerTokens, ratio: defaults.autoCompactRatio, capacityTokens: cap };
  }
  return null;
}

function formatAutoCompactThresholdLabel(meta) {
  if (!meta) return "";
  const tokStr = formatCompactTokenCount(meta.thresholdTokens);
  if (typeof meta.ratio === "number" && meta.ratio > 0) {
    return `${Math.round(meta.ratio * 100)}%（约 ${tokStr}）`;
  }
  return `${tokStr} tokens`;
}

function countSessionHistoricalImages(session, memberId = null) {
  let total = 0;
  for (const m of session?.messages || []) {
    if (!m || m.laneSessionId) continue;
    if (memberId && m.role === "agent" && (m.memberId || null) !== memberId) continue;
    for (const a of m.attachments || []) {
      if (a && a.kind === "image") total += 1;
    }
  }
  return total;
}

function formatCompactTokenCount(n) {
  if (!Number.isSafeInteger(n) || n < 0) return String(n || 0);
  if (n >= 1000000) return `${(n / 1000000).toFixed(2).replace(/\.?0+$/, "")}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(n);
}

function acpSessionDeclaresCompact(relay, session, engine, nativeId) {
  const runtime = relay.runtimes.get(session.id);
  if (runtime && runtime.engine === engine && runtime.nativeId === nativeId && !runtime.releasing
    && typeof runtime.adapter?.listCommands === "function") {
    const live = runtime.adapter.listCommands(nativeId);
    if (Array.isArray(live)) return live.some(item => item && item.name === "compact");
  }
  const saved = session.nativeCommandCatalog?.[engine];
  if (saved?.binding?.nativeSessionId === nativeId && Array.isArray(saved.commands)) {
    return saved.commands.some(item => item && item.name === "compact");
  }
  return false;
}

function nativeIdFromCodex(result) {
  if (!result) return null;
  if (result.thread && result.thread.id) return result.thread.id;
  if (result.threadId) return result.threadId;
  if (result.id) return result.id;
  return null;
}

function collectPriorAcpReplayGuard(session, engine, nativeId) {
  const toolIds = new Set();
  const thoughts = [];
  const replies = [];
  if (!session || !Array.isArray(session.messages) || !nativeId) return { toolIds, thoughts, replies };
  for (const m of session.messages) {
    if (!m || m.role !== "agent" || m.status === "streaming" || m.status === "stopping") continue;
    if (m.engine && m.engine !== engine) continue;
    if (m.nativeId && m.nativeId !== nativeId) continue;
    for (const item of (m.execution && Array.isArray(m.execution.items) ? m.execution.items : [])) {
      const id = item && item.id != null ? String(item.id) : "";
      if (id && !/^(?:tool|item)_\d+$/.test(id)) toolIds.add(id);
    }
    for (const th of (m.execution && Array.isArray(m.execution.thoughts) ? m.execution.thoughts : [])) {
      if (th && typeof th.text === "string" && th.text.trim().length >= 24) thoughts.push(th.text);
    }
    if (typeof m.text === "string" && (m.text.trim().length >= 24 || /[@＠]/.test(m.text))) replies.push(m.text);
  }
  return { toolIds, thoughts, replies };
}

function declineNow(engine, protocol) {
  if (protocol === "pi-sdk") return "reject";
  const acp = protocol === "acp" || engine === "grok";
  return acp ? { outcome: { outcome: "cancelled" } } : "decline";
}

function nativeRequestBound(engine, job, session, params) {
  const nativeId = (job && job.nativeId)
    || (session && session.nativeIds && engine && session.nativeIds[engine])
    || (session && session.nativeId)
    || null;
  const p = params || {};
  const proto = (job && job.protocol) || (engine === "grok" ? "acp" : "codex");
  if (proto === "acp" || proto === "pi-sdk") {
    const sid = p.sessionId || null;
    if (nativeId && sid !== nativeId) return false;
    if (proto === "pi-sdk" && job && job.turnId && p.turnId !== job.turnId) return false;
    return true;
  }
  const threadId = p.threadId || (p.turn && p.turn.threadId) || null;
  if (nativeId && threadId !== nativeId) return false;
  const turnId = p.turnId || (p.turn && p.turn.id) || null;
  if (job && job.turnId && turnId !== job.turnId) return false;
  return true;
}

function applyTurnOutcome(agentMsg, turn) {
  if (turn?.errorCode === "PI_TURN_TIMEOUT") {
    agentMsg.status = "failed";
    agentMsg.stopReason = "timeout";
    agentMsg.errorCode = "PI_TURN_TIMEOUT";
    agentMsg.error = turn.error || "达到设置的 Pi 单轮任务时长上限；已完成的改动不会撤销";
    return { explicit: true };
  }
  const continuation = outputContinuation(turn?.outputContinuation);
  if (continuation) agentMsg.outputContinuation = continuation;
  const errText = nativeErrorText(turn);
  const st = (turn && ((turn.completed && turn.completed.status) || turn.status || turn.stopReason)) || null;
  if (turn && turn.stopReason === "length") {
    agentMsg.status = "failed";
    agentMsg.stopReason = "length";
    agentMsg.errorCode = "PI_OUTPUT_TRUNCATED";
    agentMsg.error = errText || "模型因输出长度限制停止，当前内容不完整";
    return { explicit: true };
  }
  if (st === "interrupted" || st === "cancelled" || st === "cancel") {
    agentMsg.status = "interrupted";
    if (errText) agentMsg.error = errText;
    return { explicit: true };
  }
  const term = requireSuccessfulTurn(turn);
  const explicitError = Boolean(turn && (turn.failed || turn.error || turn.answerError || turn.completed && turn.completed.error));
  if (term.ok && !explicitError) {
    agentMsg.status = "completed";
    agentMsg.error = "";
    return { explicit: true };
  }
  agentMsg.status = "failed";
  agentMsg.error = errText || (turn && turn.answerError && turn.answerError.message) || (explicitError || st === "failed" ? "回合失败" : "未收到明确终态");
  if (agentMsg.engine === "codex" && (modelCatalogRejection(turn?.completed?.error) || modelCatalogRejection(turn?.error) || modelCatalogRejection(agentMsg.error))) {
    agentMsg.errorCode = "MODEL_UNAVAILABLE";
    agentMsg.errorAction = "刷新 Codex 模型列表，选择当前账号可用的模型后重新发送";
  } else if (turn && typeof turn.errorCode === "string" && turn.errorCode) agentMsg.errorCode = turn.errorCode;
  else if (turn && turn.answerError && typeof turn.answerError.code === "string") agentMsg.errorCode = turn.answerError.code;
  return { explicit: st === "failed" || explicitError && Boolean(st) };
}

function turnExecutionEnded(turn) {
  if (turn && Object.prototype.hasOwnProperty.call(turn, "executionEnded")) return turn.executionEnded === true;
  const status = turn && ((turn.completed && turn.completed.status) || turn.status || turn.stopReason);
  return ["completed", "failed", "interrupted", "cancelled", "cancel", "end_turn", "end-turn", "endTurn", "stop", "max_tokens", "max_turn_requests", "refusal"].includes(status);
}

function buildCheckpointGuidePrompt(userText, guide, hasAttachments) {
  const orig = String(guide && guide.originalTaskText || "").replace(/\s+/g, " ").trim().slice(0, 600);
  const body = String(userText || "").trim();
  const parts = [
    "【运行中用户引导（暂停续做）】",
    "上一轮任务已被用户临时暂停，以便优先接收下面这条补充引导。请保留上一轮已完成的所有代码/文件改动与当前对话上下文，不要推倒重做，也不要丢弃原任务目标；请结合以下补充引导（及随附的图片/文件附件）调整并继续完成原任务。",
  ];
  if (orig) parts.push(`被暂停的上一轮任务摘要：${orig}`);
  if (body) parts.push(`用户补充引导：\n${body}`);
  else if (hasAttachments) parts.push("用户补充引导：（请结合随附的图片或文件附件调整方向并继续完成原任务）");
  return parts.join("\n\n");
}

async function defaultCreateCodex(opts) {
  const { CodexAppServerAdapter } = require("../../probes/adapters/codex-app-server");
  const command = await opts.resolveEngineCommand("codex");
  if (!command) throw fail(500, "未找到 Codex CLI");
  return new CodexAppServerAdapter({
    command,
    cwd: opts.cwd,
    env: opts.env,
    metadataOnly: opts.metadataOnly === true,
    args: ["app-server", "--listen", "stdio://", "-c", "skip_git_repo_check=true"],
    onEvent: opts.onEvent,
    onApproval: opts.onApproval,
    onUserInput: opts.onUserInput,
    onInteractionRequest: opts.onInteractionRequest,
  });
}

async function defaultCreateGrok(opts) {
  const { GrokAcpAdapter } = require("../../probes/adapters/grok-acp");
  const command = await opts.resolveEngineCommand("grok");
  if (!command) throw fail(500, "未找到 Grok CLI");
  return new GrokAcpAdapter({
    command,
    cwd: opts.cwd,
    projectRoot: opts.cwd,
    executionMode: opts.executionMode,
    permissionMode: opts.executionMode === "full" ? "bypassPermissions" : "default",
    fsWriteMode: opts.executionMode === "read-only" ? "deny" : "allow-in-project",
    onEvent: opts.onEvent,
    onPermission: opts.onPermission,
    onInteractionRequest: opts.onInteractionRequest,
  });
}

async function defaultResolveEngines(registry) {
  return registry.listAsync();
}

function createRelay(options) {
  const opts = options || {};
  const store = createStore(opts.dataDir, { now: opts.now, persistenceFs: opts.persistenceFs, deferWrites: Boolean(opts.deferPersistenceUntilReady), incrementalDeferredSnapshot: true });
  try {
  for (const session of Object.values(store.state.sessions || {})) if (session && typeof session.unread !== "boolean") session.unread = false;
  const files = opts.attachments || createAttachmentStore(opts.dataDir);
  if (files.reconcileDraft) for (const session of Object.values(store.state.sessions)) files.reconcileDraft(session);
  const adapterClosures = new WeakMap();
  const relay = {
    store,
    files,
    modelSources: opts.modelSources || require("./model-sources").createModelSources({
      dataDir: path.join(store.dataDir, "model-sources"),
      vault: opts.modelSourceVault,
      metadataTimeoutMs: 4000,
    }),
    antigravityAccounts: opts.antigravityAccounts || require("./antigravity-accounts").createAntigravityAccounts({
      dataDir: path.join(store.dataDir, "antigravity-accounts"),
      vault: opts.antigravityAccountVault,
      now: opts.now,
      resolveAgyCommand: () => {
        const { isAgyBinary, discoverHarnessCommand } = require("./harnesses");
        const conn = store.state.connections && store.state.connections.antigravity;
        return (conn && isAgyBinary(conn.command) && conn.command)
          || (conn && isAgyBinary(conn.acpCommand) && conn.acpCommand)
          || discoverHarnessCommand("antigravity");
      },
    }),
    noModelCalls: Boolean(opts.noModelCalls),
    interactionTimeoutMs: Number.isFinite(opts.interactionTimeoutMs) ? opts.interactionTimeoutMs : 600000,
    createCodex: opts.createCodex || ((createOpts) => defaultCreateCodex({
      ...createOpts, resolveEngineCommand: (...args) => relay.registry.resolveEngineCommand(...args),
    })),
    createGrok: opts.createGrok || ((createOpts) => defaultCreateGrok({
      ...createOpts, resolveEngineCommand: (...args) => relay.registry.resolveEngineCommand(...args),
    })),
    resolveEngines: opts.resolveEngines || (() => defaultResolveEngines(relay.registry)),
    registry: null,
    jobs: new Map(),
    runtimes: new Map(),
    closing: false,
    _saveTimer: null,
    ...createSessionPush({
      lookup: id => store.state.sessions[id],
      mirror(session, change) {
        try { relay._mirrorGroupLane?.(session, change); }
        catch { relay.recordRuntimeWarning(session.id, "GROUP_LANE_MIRROR_FAILED"); }
      },
    }),
  };

  relay.now = function now() {
    const value = typeof opts.now === "function" ? opts.now() : new Date();
    return new Date(value).toISOString();
  };
  relay.touchSession = function touch(session, options) {
    return touchSession(session, { now: relay.now, ...(options || {}) });
  };
  relay.getJob = (sessionId) => relay.jobs.get(sessionId) || null;
  relay._canSteer = (engine, advertised) => {
    if (!advertised) return false;
    const active = [...relay.jobs.values()].find((job) => job.engine === engine && job.adapter);
    const runtime = [...relay.runtimes.values()].find((item) => item.engine === engine && item.adapter);
    const adapter = active ? active.adapter : runtime && runtime.adapter;
    return !adapter || (adapter.canSteer === true && typeof adapter.turnSteer === "function");
  };
  relay._closeAdapter = function closeAdapter(adapter, options = {}) {
    if (!adapter || typeof adapter.close !== "function") return Promise.resolve();
    const force = Boolean(options && options.force === true);
    const existing = adapterClosures.get(adapter);
    if (!existing || (force && !existing._forced)) {
      const closing = Promise.resolve().then(() => (force ? adapter.close({ force: true }) : adapter.close())).then((result) => {
        const tree = result && result.processTree;
        const rootExitedCleanly = Boolean(
          result
          && (result.rootProcessExitConfirmed === true || result.processExitConfirmed === true || result.exited === true)
          && result.exited !== false && result.rootProcessExitConfirmed !== false
        );
        const treeCoverageUnknown = Boolean(
          rootExitedCleanly
          && tree && (tree.coverageIncomplete === true || tree.terminalUnobservedExit === true)
          && !tree.error && (!Array.isArray(tree.remaining) || tree.remaining.length === 0)
        );
        if (result && result.nativeSessionsClosed === false
          && !(result.nativeSessionEndedByProcessExit === true && result.exited === true && (result.processExitConfirmed === true || treeCoverageUnknown))) {
          throw Object.assign(new Error("原生会话关闭尚未确认，保留句柄以便重试"), { code: "RUNTIME_SESSION_CLOSE_UNCONFIRMED" });
        }
        const terminalCleanup = result && result.terminalCleanup;
        const terminalCoverageUnknown = terminalCleanup && terminalCleanup.rootProcessExitConfirmed === true
          && terminalCleanup.observedTargetsReleased === true && terminalCleanup.coverageIncomplete === true
          && !terminalCleanup.error
          && Array.isArray(terminalCleanup.remaining) && terminalCleanup.remaining.length === 0;
        if (terminalCleanup && (terminalCleanup.observedTargetsReleased === false || !Array.isArray(terminalCleanup.remaining)
          || terminalCleanup.remaining.length > 0 || terminalCleanup.processExitConfirmed !== true && !terminalCoverageUnknown)) {
          throw Object.assign(new Error("原生引擎终端资源退出尚未确认"), { code: "RUNTIME_TERMINAL_EXIT_UNCONFIRMED" });
        }
        if (treeCoverageUnknown && tree.observedReleased === false) {
          return { ...result, cleanupVerified: false, warning: "PROCESS_TREE_UNOBSERVED" };
        }
        if (result && result.closeRequested && result.processExitConfirmed === false && result.exited !== true) {
          throw Object.assign(new Error("原生引擎进程退出尚未确认"), { code: "RUNTIME_EXIT_UNCONFIRMED" });
        }
        if (result && result.processTree && result.processTree.supported && result.processTree.observedReleased === false) {
          throw Object.assign(new Error("引擎所属子进程释放尚未确认"), { code: "RUNTIME_CHILD_EXIT_UNCONFIRMED" });
        }
        if (terminalCoverageUnknown) return { ...result, cleanupVerified: false, warning: "TERMINAL_PROCESS_TREE_UNOBSERVED" };
        return { ...(result || {}), cleanupVerified: result?.cleanupVerified !== false };
      }).catch((err) => {
        if (adapterClosures.get(adapter) === closing) adapterClosures.delete(adapter);
        throw err;
      });
      closing._forced = force;
      adapterClosures.set(adapter, closing);
    }
    return adapterClosures.get(adapter);
  };
  const orderedJobs = () => [...relay.jobs.values()].sort((a, b) =>
    String(a.startedAt || "").localeCompare(String(b.startedAt || "")));
  // The oldest running job remains available to integrations using the legacy property.
  Object.defineProperty(relay, "job", { enumerable: true, get: () => orderedJobs()[0] || null });
  Object.defineProperty(relay, "runtime", { enumerable: true, get: () => relay.runtimes.values().next().value || null });
  relay.runningTasks = () => orderedJobs().map((job) => ({
    sessionId: job.sessionId, taskId: job.taskId || null, engine: job.engine,
    startedAt: job.startedAt, executionMode: job.executionMode,
    nativeId: job.nativeId || null, turnId: job.turnId || null,
  }));
  relay.canRunTask = (input, sessionId) => !relay.closing && !relay.taskRestartHolds?.(sessionId)
    && !((input?.engine || store.state.sessions[sessionId]?.engine) === "antigravity" && relay.antigravityAccounts?.isCliChanging?.())
    && (!store.persistenceHealth || store.persistenceHealth().writable)
    && canRunWithJobs(input, sessionId, store.state.settings || {}, relay.jobs.values(), store.state.sessions);

  const acpProjectPreviews = new Map();
  const commandPreviewKey = (engine, project) => JSON.stringify([engine, path.resolve(project)]);
  const previewConnection = engine => store.state.connections?.[engine]?.enabled === false ? null : relay.nativeExecutionBinding(engine);
  relay.previewAcpCommands = (engine, project) => {
    if (typeof project !== "string" || !path.isAbsolute(project)) return [];
    const saved = acpProjectPreviews.get(commandPreviewKey(engine, project));
    return saved && saved.binding === previewConnection(engine) && saved.identity === relay._modelMetadataBinding(engine)
      && Date.now() - saved.at <= 15 * 60 * 1000 ? saved.commands : [];
  };
  const registryOpts = {
    getAcpPreviewBinding: previewConnection,
    getImageRuntimes: () => relay.runtimes.values(),
    getImageStandby: options => relay._peekStandbyForImages?.(options),
    onAcpCommandPreview(engine, project, binding, values) {
      if (relay.closing || relay._writerReleased || !path.isAbsolute(project) || binding !== previewConnection(engine)) return;
      const key = commandPreviewKey(engine, project);
      acpProjectPreviews.delete(key);
      acpProjectPreviews.set(key, { binding, identity: relay._modelMetadataBinding(engine), at: Date.now(), commands: sanitizeCommands(values) });
      if (acpProjectPreviews.size > 128) acpProjectPreviews.delete(acpProjectPreviews.keys().next().value);
    },
    getConnections: () => (store.state && store.state.connections) || {},
    getHarnessScanner: () => relay.harnessScanner,
    engineScanner: opts.engineScanner,
    engineOptions: opts.engineOptions,
    now: opts.now,
    piRuntimePath: opts.piRuntimePath,
    getModelSources: () => relay.modelSources,
  };
  if (typeof opts.resolveEngines === "function") registryOpts.resolveEngines = opts.resolveEngines;
  if (typeof opts.createCodex === "function") registryOpts.createCodex = opts.createCodex;
  if (typeof opts.createGrok === "function") registryOpts.createGrok = opts.createGrok;
  if (typeof opts.createPi === "function") registryOpts.createPi = opts.createPi;
  relay.registry = createEngineRegistry(registryOpts);
  relay.engineCapabilities = (engine) => {
    const active = [...relay.jobs.values()].find((job) => job.engine === engine && job.adapter);
    const runtime = [...relay.runtimes.values()].find((item) => item.engine === engine && item.adapter);
    const protocol = relay.registry.protocol(engine);
    const capabilities = engineCapabilities(protocol, active && active.adapter || runtime && runtime.adapter, engine, store.state.connections?.[engine]);
    // Whether a Pi model reads images is a property of that model (model source
    // metadata, checked per send). One conversation running a text-only model
    // must not switch image input off for every other Pi conversation.
    if (protocol === "pi-sdk") capabilities.image = true;
    if (protocol === "acp") capabilities.nativeImage = capabilities.image;
    return capabilities;
  };

  relay._protocol = function protocolOf(engine) {
    if (engine === "grok") return "acp";
    if (engine === "codex") return "codex";
    if (relay.registry && typeof relay.registry.protocol === "function") {
      try {
        const p = relay.registry.protocol(engine);
        if (p === "acp" || p === "codex" || p === "pi-sdk") return p;
      } catch (_) {}
    }
    const conn = store.state.connections && store.state.connections[engine];
    if (conn && (conn.protocol === "acp" || conn.protocol === "codex")) return conn.protocol;
    return "codex";
  };

  relay._engineAllowed = function engineAllowed(engine) {
    if (engine === "codex" || engine === "grok") return true;
    if (relay.registry && typeof relay.registry.protocol === "function") {
      try {
        const p = relay.registry.protocol(engine);
        if (p === "acp" || p === "codex" || p === "pi-sdk") return true;
      } catch (_) {}
    }
    const listed = relay.registry && typeof relay.registry.list === "function" ? relay.registry.list() : [];
    if (Array.isArray(listed) && listed.some((e) => e && e.id === engine)) return true;
    const conn = store.state.connections && store.state.connections[engine];
    return Boolean(conn && conn.enabled !== false && (conn.protocol === "acp" || conn.protocol === "codex"));
  };

  relay.nativeExecutionBinding = function nativeExecutionBinding(engine) {
    return relay._protocol(engine) === "pi-sdk" ? null : connectionBinding(store.state.connections, engine, relay._protocol(engine));
  };
  relay.assertNativeExecutionBinding = function assertNativeExecutionBinding(engine, expected) {
    const actual = relay.nativeExecutionBinding(engine);
    if (actual && expected !== undefined && expected !== actual) throw bindingConflict();
    return actual;
  };

  // The whole state is rewritten on every save, so a save costs time in
  // proportion to everything ever stored. `lastSaveMs` / `lastDeferredSaveMs`
  // let the deferred save coalesce bursts without stalling the event loop.
  let lastSaveMs = 0;
  let lastDeferredSaveMs = 0;
  let streamSavePending = false, streamSaveDirty = false;
  let discardWrites = false;
  relay.persistenceHealth = () => store.persistenceHealth?.() || { status: "healthy", writable: true, retryable: false };
  relay.assertPersistenceWritable = () => store.assertWritable?.();
  relay.emitPersistenceHealth = () => relay.emitGlobal("persistence", { persistence: relay.persistenceHealth() });
  relay.activatePersistence = () => {
    const result = store.activate?.(); relay.emitPersistenceHealth(); relay.startTaskRecovery(); relay.wakeTaskScheduler?.(); return result;
  };
  relay.retryPersistence = () => {
    const result = store.retrySave?.(); relay.emitPersistenceHealth(); relay.startTaskRecovery(); relay.wakeTaskScheduler?.(); return result;
  };
  const timedSave = () => {
    if (discardWrites) return { persisted: false, discarded: true };
    const started = performance.now();
    try { return store.save(); }
    catch (error) { relay.emitPersistenceHealth(); throw error; }
    finally { lastSaveMs = performance.now() - started; }
  };

  relay.saveNow = function saveNow() {
    if (relay._saveTimer) {
      clearTimeout(relay._saveTimer);
      relay._saveTimer = null;
    }
    streamSaveDirty = false;
    timedSave();
  };
  relay.persistControlState = function persistControlState() {
    try { relay.saveNow(); return { persisted: true }; }
    catch (error) {
      if (!/^STORE_(DURABILITY_FAILED|NOT_READY|WRITES_DISCARDED|CLOSED|OWNERSHIP_LOST)$/.test(error?.code || "")) throw error;
      return { persisted: false, code: error.code, persistence: relay.persistenceHealth() };
    }
  };

  // Deferred saves cover streaming progress and ephemeral editor state. Every transition that
  // must survive a crash calls saveNow. Worker-thread deferred saves use incremental deltas
  // off the main thread, so bound their worst-case delay to 1.2s (keep 5s cap for sync fallback).
  relay.saveSoon = function saveSoon() {
    if (discardWrites || relay.closing) return;
    if (streamSavePending) { streamSaveDirty = true; return; }
    if (relay._saveTimer) return;
    const hasWorkerDeferred = typeof store.saveDeferred === "function";
    const delay = hasWorkerDeferred
      ? Math.min(1200, Math.max(180, Math.round(lastDeferredSaveMs * 2)))
      : Math.min(5000, Math.max(200, Math.round(lastSaveMs * 10)));
    relay._saveTimer = setTimeout(() => {
      relay._saveTimer = null;
      // Stream autosaves prepare JSON/fsync outside the model's event loop.
      // Control transitions continue to use the synchronous durable saveNow.
      const started = performance.now();
      streamSavePending = true; streamSaveDirty = false;
      const finished = failed => {
        streamSavePending = false;
        const elapsed = performance.now() - started;
        if (hasWorkerDeferred) lastDeferredSaveMs = elapsed;
        else lastSaveMs = elapsed;
        const dirty = streamSaveDirty; streamSaveDirty = false;
        if (failed) relay.emitPersistenceHealth();
        if (dirty && !failed && !discardWrites && !relay.closing) relay.saveSoon();
      };
      try {
        const pending = hasWorkerDeferred ? store.saveDeferred() : timedSave();
        Promise.resolve(pending).then(() => finished(false), () => finished(true));
      } catch (_) { finished(true); }
    }, delay);
  };

  relay.flushPendingSave = async function flushPendingSave(options = {}) {
    if (discardWrites || relay._writerReleased) return { persisted: false, skipped: true };
    const hasPendingState = Boolean(relay._saveTimer || streamSaveDirty || store.hasPendingDeferred?.());
    const needsSave = options.force === true || hasPendingState;
    if (needsSave) {
      relay.assertPersistenceWritable();
      relay.saveNow();
    }
    if (relay.agentMemory && typeof relay.agentMemory.flush === "function") {
      try { await relay.agentMemory.flush(); } catch (_) {}
    }
    return { persisted: true, flushed: needsSave };
  };

  relay.listEngines = async function listEngines(options) {
    const rows = relay.registry && typeof relay.registry.listAsync === "function" ? await relay.registry.listAsync(options || {})
      : relay.registry && typeof relay.registry.list === "function" ? relay.registry.list() : await relay.resolveEngines();
    return rows.map((row) => ({ ...row, canSteer: relay._canSteer(row.id, row.canSteer) }));
  };

  relay.inspectEngine = async function inspectEngine(id, options) {
    if (!relay.registry || typeof relay.registry.inspect !== "function") throw fail(501, "引擎检查不可用");
    return relay.registry.inspect(id, options || {});
  };

  relay.getModels = async function getModels(id, options) {
    if (!relay.registry || typeof relay.registry.models !== "function") throw fail(501, "模型列表不可用");
    return relay._protocol(id) === "pi-sdk" ? relay.registry.models(id, options || {}) : relay.modelsCache.get(id, options || {});
  };
  relay.refreshModels = (id, options) => relay._protocol(id) === "pi-sdk" ? relay.registry.models(id, options || {}) : relay.modelsCache.refresh(id, options || {});
  relay.discoverModels = async (id, options) => {
    if (relay._protocol(id) !== "pi-sdk") return relay.modelsCache.discover(id, options || {});
    // Pi already has a user-curated source catalog. Never call a provider or
    // infer model capabilities just because a composer needs its menu.
    const catalog = await relay.registry.models(id, options || {});
    return { ...catalog, discovery: { status: catalog.models.length ? "ready" : "empty", canDiscover: false } };
  };
  relay._modelMetadataConfiguredBinding = function modelMetadataConfiguredBinding(engine) {
    const connection = store.state.connections[engine] || {};
    // Persist a hash of connection identity, never raw args/config/auth fields.
    return crypto.createHash("sha256").update(JSON.stringify({ engine, protocol: relay._protocol(engine),
      command: connection.command || null, args: connection.args || null, acpCommand: connection.acpCommand || null,
      acpArgs: connection.acpArgs || null, enabled: connection.enabled !== false,
      configuredVersion: connection.versionText || null,
      accountConnectionId: "local-native" })).digest("hex");
  };
  relay._modelMetadataBinding = function modelMetadataBinding(engine) {
    const discovered = relay.registry.list().find(row => row.id === engine);
    return crypto.createHash("sha256").update(JSON.stringify({ configured: relay._modelMetadataConfiguredBinding(engine),
      found: discovered && typeof discovered.found === "boolean" ? discovered.found : null,
      command: discovered && discovered.command || null, acpCommand: discovered && discovered.acpCommand || null,
      version: discovered && discovered.versionText || null })).digest("hex");
  };
  relay._modelCatalogBindingIdentity = engine => {
    const row = relay.registry.list().find(item => item.id === engine);
    const resolved = relay.registry.modelResolutionKnown(engine) || row && row.found === true;
    return { configuredBindingVersion: relay._modelMetadataConfiguredBinding(engine),
      resolvedBindingVersion: resolved ? relay._modelMetadataBinding(engine) : null };
  };
  relay.modelsCache = createModelsCache({
    dataDir: store.dataDir,
    readModels: (id, options) => relay.registry.models(id, options),
    now: opts.now,
    getBindingVersion: engine => relay._modelMetadataBinding(engine),
    getBindingIdentity: engine => relay._modelCatalogBindingIdentity(engine),
    getDefaultProject: () => store.state.settings.defaultProject || undefined,
    getDiscoveryState: engine => relay.registry.modelDiscoveryState(engine),
    onUpdated: (data) => relay.emitGlobal("models", data),
  });

  relay.snapshot = function snapshot(options = {}) {
    // UI capabilities and live jobs are observations, never persisted state.
    const connections = Object.fromEntries(Object.entries(store.state.connections || {}).map(([id, connection]) => {
      const capabilities = relay.engineCapabilities(connection.id);
      const canSteer = relay._canSteer(connection.id, connection.enabled !== false && capabilities.canSteer);
      return [id, { ...connection, capabilities, canSteer }];
    }));
    const tasks = options.selectTasks ? options.selectTasks(store.state.tasks || {}) : store.state.tasks || {};
    const { restartRecovery, ...snapshot } = store.state;
    return {
      ...snapshot, connections, runningTasks: relay.runningTasks(),
      workflows: Object.fromEntries(Object.entries(store.state.workflows || {}).map(([id, wf]) => [id, publicWorkflow(wf)])),
      tasks: Object.fromEntries(Object.entries(tasks).map(([id, task]) => [id, publicTask(task, files)])),
    };
  };

  relay.bootstrapSnapshot = async function bootstrapSnapshot(options) {
    // Read only already persisted/in-memory catalog metadata. No native probe,
    // provider discovery, credential value or user-session format conversion.
    const [directory, sources] = await Promise.allSettled([relay.modelsCache.publicSnapshot(), relay.modelSources.list()]);
    const state = relay.snapshot(options);
    if (directory.status === "fulfilled") Object.assign(state, { modelCatalogs: directory.value.catalogs,
      modelCatalogPendingCatalogs: directory.value.pendingCatalogs, modelCatalogDefaultProject: directory.value.defaultProject });
    else state.modelCatalogBootstrapError = { code: "MODEL_CATALOG_BOOTSTRAP_FAILED", message: "已保存的模型目录暂不可用" };
    if (sources.status === "fulfilled") state.modelSources = sources.value;
    else state.modelSourceBootstrapError = { code: "MODEL_SOURCE_BOOTSTRAP_FAILED", message: "已保存的模型来源暂不可用" };
    return state;
  };

  relay.getSession = function getSession(id) {
    const session = Object.hasOwn(store.state.sessions, id) && store.state.sessions[id];
    if (!session) throw fail(404, "会话不存在");
    if (!Array.isArray(session.draftAttachments)) session.draftAttachments = [];
    // Loaded history and completed turns are compacted at their respective
    // boundaries. A lookup during image preflight must not rescan tool output.
    migrateSession(session, { compact: false });
    if (!session.contextCursors || typeof session.contextCursors !== "object") session.contextCursors = {};
    if (!session.enginePrefs || typeof session.enginePrefs !== "object") session.enginePrefs = {};
    if (!isExecutionMode(session.executionMode)) session.executionMode = "read-only";
    if (session.pinned == null) session.pinned = false;
    if (session.archived == null) session.archived = false;
    if (typeof session.unread !== "boolean") session.unread = false;
    return session;
  };

  relay.sessionIntegrations = async function sessionIntegrations(sessionId) {
    const session = relay.getSession(sessionId);
    const job = relay.getJob(sessionId);
    if (job && !job.adapter) throw fail(409, "原生连接尚未就绪，不能查询接入状态");
    const runtime = relay.runtimes.get(sessionId);
    const source = job && job.adapter ? {
      adapter: job.adapter,
      engine: job.engine,
      protocol: job.protocol || relay._protocol(job.engine),
      nativeId: job.nativeId || null,
      project: typeof job.project === "string" && job.project ? job.project : session.project,
      generation: job.runtimeGeneration == null ? (job.startedAt || null) : job.runtimeGeneration,
    } : runtime && runtime.adapter ? {
      adapter: runtime.adapter,
      engine: runtime.engine,
      protocol: relay._protocol(runtime.engine),
      nativeId: runtime.nativeId || null,
      project: session.project,
      generation: runtime.generation == null ? null : runtime.generation,
    } : null;
    if (!source) return idleIntegrations("not_started", session.engine || null, null, ["尚未建立原生连接，本次没有发送模型请求"]);
    const assertCurrent = () => {
      const currentJob = relay.getJob(sessionId);
      const currentRuntime = relay.runtimes.get(sessionId);
      if (catalogTransportUnavailable(source.adapter, currentRuntime) || (runtime?.adapter === source.adapter && runtime !== currentRuntime)) {
        throw fail(409, "原生连接已失效或正在释放，请重新读取");
      }
      const current = currentJob && currentJob.adapter ? {
        adapter: currentJob.adapter,
        nativeId: currentJob.nativeId || null,
        generation: currentJob.runtimeGeneration == null ? (currentJob.startedAt || null) : currentJob.runtimeGeneration,
      } : currentRuntime && currentRuntime.adapter ? {
        adapter: currentRuntime.adapter,
        nativeId: currentRuntime.nativeId || null,
        generation: currentRuntime.generation == null ? null : currentRuntime.generation,
      } : null;
      if (!current || current.adapter !== source.adapter || current.nativeId !== source.nativeId || current.generation !== source.generation) {
        throw fail(409, "原生连接在查询期间已更换，请重新读取");
      }
    };
    assertCurrent();
    if (source.protocol !== "codex") {
      const result = idleIntegrations("not_exposed", source.engine, source.generation, ["当前智能体未提供此会话的原生目录"]);
      if (source.protocol !== "acp" || typeof source.adapter.readSessionMcpCatalog !== "function") return result;
      result.mcp = await source.adapter.readSessionMcpCatalog(source.nativeId, source.engine);
      assertCurrent();
      if (result.mcp.state === "loaded") {
        result.message = "已读取当前会话的 MCP 状态；智能体未提供原生 Skill 目录";
        result.runtime.state = result.status = "partial";
      } else if (result.mcp.state !== "not_exposed") {
        result.message = result.mcp.state === "error" ? "读取当前会话 MCP 目录失败" : "当前会话的 MCP 状态尚未确认";
        result.runtime.state = result.status = result.mcp.state;
      }
      result.limitations = [result.message];
      return result;
    }
    const catalog = await collectCodexIntegrations(source.adapter, { threadId: source.nativeId, cwd: source.project, assertCurrent });
    if (catalog.mcp.state === "unsupported" && catalog.skills.state === "unsupported") {
      throw fail(501, catalog.limitations.filter(Boolean).join("；") || "当前 Codex 版本不支持目录查询");
    }
    const state = integrationState(catalog.mcp.state, catalog.skills.state);
    return {
      runtime: { state, engine: source.engine, generation: source.generation },
      mcp: catalog.mcp,
      skills: catalog.skills,
      limitations: catalog.limitations,
      status: state,
      message: catalog.limitations.filter(Boolean)[0] || "",
    };
  };

  relay._setNative = function setNative(session, engine, nativeId) {
    if (!session.nativeIds) session.nativeIds = { codex: null, grok: null };
    if (nativeId) session.nativeIds[engine] = nativeId;
    if (session.engine === engine) session.nativeId = session.nativeIds[engine] || null;
  };

  // Commit both ends of the reply link together. Otherwise the immediately
  // following session event makes the scheduler repeat this entire save.
  function saveJobBinding(session, job) {
    const task = job?.taskId && store.state.tasks[job.taskId];
    if (!task || task.id !== job.taskId || task.status !== "running" || task.sessionId !== session.id ||
        relay.getJob(session.id) !== job || !job.agentMsgId ||
        (task.responseMessageId && task.responseMessageId !== job.agentMsgId)) return relay.saveNow();
    const previous = ["responseMessageId", "nativeId"].map(key => [key, Object.hasOwn(task, key), task[key]]);
    task.responseMessageId = job.agentMsgId;
    task.nativeId = job.nativeId || task.nativeId || null;
    try { relay.saveNow(); }
    catch (error) {
      for (const [key, present, value] of previous) {
        if (present) task[key] = value;
        else delete task[key];
      }
      throw error;
    }
  }

  relay._fillExecution = function fillExecution(msg, engine, events, scope) {
    if (!msg) return;
    const protocol = (msg && msg.protocol) || relay._protocol(engine);
    msg.execution = executionFromEvents(engine, events, scope, protocol);
    if (msg.executionEnded === true && ["completed", "failed", "interrupted"].includes(msg.status)) {
      const terminalToolStatus = msg.status === "completed" ? "completed" : msg.status === "interrupted" ? "interrupted" : "failed";
      for (const item of msg.execution?.items || []) {
        if (["running", "in_progress", "inProgress", "pending"].includes(item.status) && msg.status !== "completed") {
          item.status = terminalToolStatus;
        }
        if (item.collaboration?.source === "claude-native" && ["running", "in_progress", "pending"].includes(item.collaboration.status)) {
          item.collaboration = { ...item.collaboration, status: terminalToolStatus };
        }
      }
    }
    msg.executionSummary = summarizeExecution(msg.execution, msg.status);
    msg.tools = toolsFromEvents(engine, events, protocol, scope);
  };

  relay.addAttachment = function addAttachment(sessionId, body, options) {
    const session = relay.getSession(sessionId);
    const prior = files.uploadReceipt?.(sessionId, body?.clientRequestId);
    const meta = files.add({
      sessionId,
      name: body && body.name,
      mime: body && body.mime,
      data: body && body.data,
      clientRequestId: body && body.clientRequestId,
      currentIds: (session.draftAttachments || []).map((a) => a.id),
    });
    return finishAttachment(session, meta, prior, options);
  };

  relay.addAttachmentStream = function addAttachmentStream(sessionId, description, input, options) {
    const session = relay.getSession(sessionId);
    const project = session.project;
    return files.addStream({ ...description, sessionId }, input, () => {
      if (relay.closing || relay._writerReleased) throw fail(503, "服务正在关闭，请重试");
      relay.assertSessionContentAvailable?.(sessionId);
      if (relay.getSession(sessionId) !== session || session.project !== project) throw fail(409, "会话已变化，请重新选择附件");
      return session.draftAttachments.map(a => a.id);
    }, (meta, prior) => finishAttachment(session, meta, prior, options));
  };

  function finishAttachment(session, meta, prior, options) {
    const sessionId = session.id;
    if (prior && !(session.draftAttachments || []).some(file => file.id === meta.id)) {
      const referenced = (session.messages || []).some(message => (message.attachments || []).some(file => file.id === meta.id))
        || Object.values(store.state.tasks || {}).some(task => task.sessionId === sessionId
          && [...(task.input?.attachments || []), ...(task.input?.references || []).map(ref => typeof ref === "string" ? ref : ref?.id)].includes(meta.id))
        || [session, ...Object.values(session.groupLanes || {}).map(id => store.state.sessions?.[id])].some(owner =>
          Object.values(owner?.steerDeliveries || {}).some(receipt => receipt?.state === "accepted"
            && receipt.draftFiles?.sessionId === sessionId && receipt.draftFiles.ids?.includes(meta.id)));
      const draft = session.draftAttachments || [];
      if (referenced || !files.canAppend(draft, meta)) return meta;
    }
    // A duplicate upload acknowledgement must not reorder or replace the
    // captured entry while its send is awaiting native acceptance.
    if (!(session.draftAttachments || []).some(a => a.id === meta.id)) {
      session.draftAttachments = [...(session.draftAttachments || []), meta];
    }
    relay.touchSession(session);
    // files.add already wrote the bytes and committed the index and receipt.
    // Coalesce only the HTTP composer's draft projection into a worker save.
    if (options?.deferPersist === true && relay.persistenceHealth().writable && store.saveDeferred) relay.saveSoon();
    else relay.saveNow();
    return meta;
  }

  const steeringAttachments = new Set();
  relay.removeAttachment = function removeAttachment(sessionId, attId, options) {
    const session = relay.getSession(sessionId);
    if (preparations.get(sessionId)?.attachmentIds?.has(attId)
      || [...steeringAttachments].some(ids => ids.has(attId))) {
      throw fail(409, "正在提交这份附件，请等待发送回执后再移除");
    }
    files.remove(attId, sessionId);
    session.draftAttachments = (session.draftAttachments || []).filter((a) => a.id !== attId);
    relay.touchSession(session);
    if (options?.deferPersist === true && relay.persistenceHealth().writable !== false && typeof store.saveDeferred === "function") {
      relay.saveSoon();
    } else {
      relay.saveNow();
    }
    return session;
  };

  relay.readFile = function readFile(id) {
    const rec = files.get(id);
    const buf = files.readBuffer(id);
    if (!rec || !buf) throw fail(404, "附件不存在");
    return { rec, buf };
  };

  relay.readFileAsync = async function readFileAsync(id) {
    const rec = files.get(id);
    if (!rec) throw fail(404, "附件不存在");
    const buf = files.readBufferAsync ? await files.readBufferAsync(id) : files.readBuffer(id);
    if (!buf) throw fail(404, "附件不存在");
    return { rec, buf };
  };

  function currentAttachments(ids, ownerId, invalid = message => fail(400, message)) {
    const records = [...ids].map(id => {
      const rec = files.get(id);
      if (!rec || rec.id !== id || rec.sessionId !== ownerId) throw invalid("附件无效或不属于当前会话");
      return rec;
    });
    assertAttachmentLimits(records);
    return records.map(rec => {
      const { id, name, mime, kind, bytes } = rec;
      const absPath = files.absPath(id);
      if (!absPath) throw invalid("附件文件不可用");
      const inline = kind === "text" && !byPath(rec);
      const text = inline ? files.readText(id) : "";
      if (inline && !text) throw invalid("附件文件不可用");
      return {
        id, name, mime, kind, bytes, absPath, text,
        sha256: kind === "image" ? files.readImageForTransfer(id, ownerId).sha256 : null,
      };
    });
  }

  function publicAttachment(file) {
    return { ...publicMeta(file), ...(file.sha256 ? { sha256: file.sha256 } : {}) };
  }

  async function verifyLocalFile(file) {
    if (file.bytes > MAX_BUFFER_FILE) {
      const { rec } = await files.verifyAsync(file.id);
      if (rec.bytes !== file.bytes || files.absPath(file.id) !== file.absPath) throw fail(409, "附件已改变或无法读取，请重新上传");
      return;
    }
    const data = files.readBufferAsync ? await files.readBufferAsync(file.id) : files.readBuffer(file.id);
    if (!data || data.length !== file.bytes || files.absPath(file.id) !== file.absPath) throw fail(409, "附件已改变或无法读取，请重新上传");
  }

  relay.setUi = function setUi(patch, options) {
    if (!store.state.ui || typeof store.state.ui !== "object" || !store.state.ui.seen || !store.state.ui.dismissed) {
      store.state.ui = normalizeUi(store.state.ui);
    }
    if (mergeUiPatch(store.state.ui, patch)) {
      if (options?.deferPersist === true && relay.persistenceHealth().writable !== false && typeof store.saveDeferred === "function") {
        relay.saveSoon();
      } else {
        relay.saveNow();
      }
    }
    return store.state.ui;
  };

  relay.patchSession = function patchSession(id, patch, options) {
    // Validate the whole request against the untouched record before applying any
    // presentation fields. An unsupported operation must never partly save a draft.
    const session = store.state.sessions[id];
    if (!session) throw fail(404, "会话不存在");
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw fail(400, "会话 PATCH 必须是对象");
    const allowed = new Set(["draft", "scrollTop", "process", "title", "pinned", "archived", "unread", "model", "effort", "executionMode", "skillNames", "mcpServerNames", "sourceConnectionId", "sourceConnectionRevision", "project", "spaceId", "memberId", "memberModels", "expectedExecutionMode", "expectedPermissionRevision"]);
    if (Object.keys(patch).some(key => !allowed.has(key))) throw fail(400, "会话 PATCH 包含不支持的字段");
    if (extraHas(patch, "expectedExecutionMode") && patch.expectedExecutionMode !== session.executionMode) throw fail(409, "会话权限已被其他窗口修改，请刷新后重试");
    if (extraHas(patch, "expectedPermissionRevision") && (!Number.isSafeInteger(patch.expectedPermissionRevision) || patch.expectedPermissionRevision !== (session.permissionRevision || 0))) throw fail(409, "会话权限版本已变化，请重新确认");
    relay.managedAgents?.assertChildBinding(session, { ...session, ...patch }, { requireOwner: false });
    const selected = {};
    if (["spaceId", "memberId", "executionMode"].some(key => extraHas(patch, key))) {
      const binding = resolveSessionSpace(relay, session, { ...patch, engine: session.engine });
      if ((binding.spaceId !== (session.spaceId || null) || binding.memberId !== (session.memberId || null))
        && (session.busy || relay.getJob(id) || session.stopState === "unconfirmed")) {
        throw fail(409, "任务进行中或执行尚未确认，不能修改会话的团队空间归属");
      }
      selected.spaceId = binding.spaceId;
      selected.memberId = binding.memberId;
    }
    for (const key of ["pinned", "archived", "unread"]) if (extraHas(patch, key)) {
      if (typeof patch[key] !== "boolean") throw fail(400, `${key} 必须是布尔值`);
      selected[key] = patch[key];
    }
    if (extraHas(patch, "draft")) {
      if (typeof patch.draft !== "string") throw fail(400, "draft 必须是字符串");
      selected.draft = patch.draft;
    }
    if (extraHas(patch, "title")) {
      if (typeof patch.title !== "string" || !patch.title.trim()) throw fail(400, "title 必须是非空字符串");
      selected.title = patch.title.trim();
    }
    if (extraHas(patch, "scrollTop")) {
      if (typeof patch.scrollTop !== "number" || !Number.isFinite(patch.scrollTop) || patch.scrollTop < 0) throw fail(400, "scrollTop 必须是非负有限数值");
      selected.scrollTop = patch.scrollTop;
    }
    for (const key of ["model", "effort"]) if (extraHas(patch, key)) {
      if (patch[key] !== null && typeof patch[key] !== "string") throw fail(400, `${key} 必须是字符串或 null`);
      selected[key] = patch[key] || null;
    }
    if (extraHas(patch, "sourceConnectionId")) {
      if (patch.sourceConnectionId !== null && !bindingReference(patch.sourceConnectionId)) throw fail(400, "模型来源引用格式无效");
      selected.sourceConnectionId = patch.sourceConnectionId;
    }
    if (extraHas(patch, "sourceConnectionRevision")) {
      if (patch.sourceConnectionRevision !== null && (!Number.isSafeInteger(patch.sourceConnectionRevision) || patch.sourceConnectionRevision < 1)) throw fail(400, "模型来源版本必须是正整数或 null");
      selected.sourceConnectionRevision = patch.sourceConnectionRevision;
    }
    if (extraHas(patch, "executionMode")) {
      if (!isExecutionMode(patch.executionMode)) throw fail(400, "执行权限模式无效");
      assertEngineExecutionMode(session.engine, patch.executionMode);
      selected.executionMode = patch.executionMode;
      if (relay._protocol(session.engine) === "pi-sdk" && !relay.engineCapabilities(session.engine).executionModes.includes(selected.executionMode)) throw fail(400, "Pi 受控工具模式不支持此执行权限");
    }
    let memberModelPatch = null;
    if (extraHas(patch, "memberModels")) {
      const targetSpaceId = extraHas(selected, "spaceId") ? selected.spaceId : session.spaceId;
      if (!targetSpaceId) throw fail(400, "仅团队空间对话支持按成员保存模型覆盖");
      const space = store.state.spaces?.[targetSpaceId];
      if (!space) throw fail(404, "团队空间不存在");
      if (!patch.memberModels || typeof patch.memberModels !== "object" || Array.isArray(patch.memberModels)) {
        throw fail(400, "memberModels 必须是对象");
      }
      memberModelPatch = {};
      for (const [mid, rawSpec] of Object.entries(patch.memberModels)) {
        if (mid === "__proto__" || mid === "constructor" || mid === "prototype") continue;
        const member = (space.members || []).find((m) => m && m.id === mid);
        if (!member) throw fail(400, "该成员不属于这个团队空间");
        if (rawSpec === null) {
          memberModelPatch[mid] = null;
          continue;
        }
        if (!rawSpec || typeof rawSpec !== "object" || Array.isArray(rawSpec)) throw fail(400, "成员模型设置格式无效");
        const prevEntry = (session.memberModels && typeof session.memberModels[mid] === "object" && session.memberModels[mid]) || {};
        let nextModel = extraHas(rawSpec, "model") ? rawSpec.model : (extraHas(prevEntry, "model") ? prevEntry.model : (member.model ?? null));
        if (nextModel !== null && typeof nextModel !== "string") throw fail(400, "model 必须是字符串或 null");
        nextModel = nextModel && nextModel.trim() ? nextModel.trim() : null;
        let nextEffort = extraHas(rawSpec, "effort")
          ? rawSpec.effort
          : (extraHas(rawSpec, "model") && nextModel !== (extraHas(prevEntry, "model") ? prevEntry.model : (member.model ?? null))
            ? null
            : (extraHas(prevEntry, "effort") ? prevEntry.effort : (member.effort ?? null)));
        if (nextEffort !== null && typeof nextEffort !== "string") throw fail(400, "effort 必须是字符串或 null");
        nextEffort = nextEffort && nextEffort.trim() ? nextEffort.trim() : null;
        let nextSrc = null;
        let nextRev = null;
        if (member.engine === "pi") {
          nextSrc = extraHas(rawSpec, "sourceConnectionId") ? rawSpec.sourceConnectionId : (extraHas(prevEntry, "sourceConnectionId") ? prevEntry.sourceConnectionId : (member.sourceConnectionId ?? null));
          if (nextSrc !== null && !bindingReference(nextSrc)) throw fail(400, "模型来源引用格式无效");
          nextRev = extraHas(rawSpec, "sourceConnectionRevision") ? rawSpec.sourceConnectionRevision : (extraHas(prevEntry, "sourceConnectionRevision") ? prevEntry.sourceConnectionRevision : (member.sourceConnectionRevision ?? null));
          if (nextRev !== null && (!Number.isSafeInteger(nextRev) || nextRev < 1)) throw fail(400, "模型来源版本必须是正整数或 null");
        } else if (["sourceConnectionId", "sourceConnectionRevision"].some((k) => extraHas(rawSpec, k) && rawSpec[k] !== null)) {
          throw fail(400, "原生引擎使用自身登录配置，不支持 API 模型来源绑定");
        }
        if (!modelAllowed(space, { engine: member.engine, model: nextModel, sourceConnectionId: nextSrc, sourceConnectionRevision: nextRev })) {
          throw fail(400, "该模型不在团队空间允许的范围内");
        }
        memberModelPatch[mid] = {
          model: nextModel,
          effort: nextEffort,
          ...(member.engine === "pi" ? { sourceConnectionId: nextSrc, sourceConnectionRevision: nextRev } : {}),
        };
      }
    }
    if (extraHas(patch, "skillNames")) selected.skillNames = integrationNames(patch.skillNames, "skillNames");
    if (extraHas(patch, "mcpServerNames")) selected.mcpServerNames = canonicalMcpNames(integrationNames(patch.mcpServerNames, "mcpServerNames"));
    let processMessage = null;
    if (extraHas(patch, "process")) {
      const process = patch.process;
      if (!process || typeof process !== "object" || Array.isArray(process) || Object.keys(process).some(key => key !== "messageId" && key !== "open") || typeof process.messageId !== "string" || !process.messageId || typeof process.open !== "boolean") throw fail(400, "process 必须包含消息 ID 和布尔 open 状态");
      processMessage = (session.messages || []).find(message => message.id === process.messageId);
      if (!processMessage) throw fail(404, "消息不存在");
    }
    if (extraHas(patch, "project")) {
      if (typeof patch.project !== "string" || !patch.project.trim() || !path.isAbsolute(patch.project.trim())) throw fail(400, "项目路径必须是绝对路径");
      // A metadata patch cannot rebind an individual session or its runtime.
      if (path.resolve(patch.project.trim()) !== path.resolve(session.project)) throw fail(501, "单条会话项目移动尚不支持。目录已迁移时请在项目菜单选择“重新关联文件夹”，或在目标项目新建会话");
    }
    if (relay._protocol(session.engine) !== "pi-sdk" && (["sourceConnectionId", "sourceConnectionRevision"].some(key => extraHas(selected, key) && selected[key] !== null))) throw fail(400, "原生引擎使用自身登录配置，不支持 API 模型来源绑定");
    if (relay._protocol(session.engine) === "pi-sdk") {
      const changed = ["sourceConnectionId", "sourceConnectionRevision", "model"].some(key => extraHas(selected, key) && selected[key] !== session[key]);
      const bound = session.nativeId || Object.values(session.nativeIds || {}).some(Boolean) || session.piBinding || relay.getJob(id) || relay.runtimes.has(id);
      if (changed && bound) throw fail(409, "Pi 会话配置已绑定，请新建承接会话");
    }
    if (extraHas(selected, "model") && selected.model !== session.model && !extraHas(selected, "effort")) selected.effort = null;
    // A conversation override also matters when it currently equals the default.
    // In particular null asks the engine to choose, not to restore a global value.
    const preferenceKeys = ["model", "effort", "executionMode"].filter(key => extraHas(selected, key));
    const previousPrefs = session.enginePrefs?.[session.engine] || {};
    const memberModelsChanged = Boolean(memberModelPatch && Object.keys(memberModelPatch).some((mid) => {
      const cur = session.memberModels && extraHas(session.memberModels, mid) ? session.memberModels[mid] : null;
      return JSON.stringify(cur) !== JSON.stringify(memberModelPatch[mid]);
    }));
    const changed = preferenceKeys.some(key => previousPrefs[key] !== selected[key])
      || Object.keys(selected).some(key => JSON.stringify(selected[key]) !== JSON.stringify(session[key]))
      || memberModelsChanged
      || (processMessage && processMessage.processOpen !== patch.process.open);
    if (!changed) return session;
    const permissionChanged = extraHas(selected, "executionMode") && selected.executionMode !== session.executionMode;
    if (permissionChanged && relay._protocol(session.engine) === "pi-sdk") {
      const runtime = relay.runtimes.get(id), job = relay.getJob(id);
      if (runtime?.releasing || job?.stopRequested || session.stopState === "unconfirmed") throw fail(409, "执行状态未确认，暂不能修改权限");
      if (job && job.engine !== "pi") throw fail(409, "当前执行引擎与权限目标不一致");
      if (runtime && typeof runtime.adapter?.setExecutionMode !== "function" && job) throw fail(409, "当前运行组件不支持实时权限更新，请先停止任务并更新后端");
      if (typeof runtime?.adapter?.setExecutionMode === "function") {
        const applied = runtime.adapter.setExecutionMode({executionMode: selected.executionMode});
        if (!applied || applied.executionMode !== selected.executionMode) throw fail(409, "运行组件未确认权限更新");
        runtime.executionMode = selected.executionMode;
      }
      session.permissionRevision = (session.permissionRevision || 0) + 1;
      const change = {at: relay.now(), from: session.executionMode, to: selected.executionMode, revision: session.permissionRevision};
      session.permissionChanges = [...(session.permissionChanges || []), change].slice(-100);
      if (session.piBinding) session.piBinding.executionMode = selected.executionMode;
      if (job) {
        job.executionMode = selected.executionMode;
        const message = session.messages.find(m => m.id === job.agentMsgId);
        if (message) message.permissionChanges = [...(message.permissionChanges || []), change];
      }
    }
    if (extraHas(selected, "spaceId") && selected.spaceId !== session.spaceId) {
      delete session.groupParentMemberId;
      delete session.memberModels;
    }
    if (preferenceKeys.length) {
      session.enginePrefs ||= {};
      const nextPrefs = { ...previousPrefs };
      for (const key of preferenceKeys) nextPrefs[key] = selected[key];
      session.enginePrefs[session.engine] = nextPrefs;
    }
    const syncedLanes = [];
    if (memberModelPatch) {
      const targetSpaceId = extraHas(selected, "spaceId") ? selected.spaceId : session.spaceId;
      const space = targetSpaceId ? store.state.spaces?.[targetSpaceId] : null;
      const nextMap = { ...(session.memberModels && typeof session.memberModels === "object" ? session.memberModels : {}) };
      for (const [mid, entry] of Object.entries(memberModelPatch)) {
        if (entry === null) {
          delete nextMap[mid];
          continue;
        }
        nextMap[mid] = entry;
        const member = space?.members?.find((m) => m && m.id === mid);
        if (!member) continue;
        const laneId = session.groupLanes?.[mid];
        const lane = typeof laneId === "string" ? store.state.sessions?.[laneId] : null;
        if (lane && lane.engine === member.engine && relay._protocol(lane.engine) !== "pi-sdk") {
          lane.model = entry.model;
          lane.effort = entry.effort;
          lane.enginePrefs ||= {};
          lane.enginePrefs[lane.engine] = { ...(lane.enginePrefs[lane.engine] || {}), model: entry.model, effort: entry.effort };
          relay.touchSession(lane);
          syncedLanes.push(lane);
        } else if (!lane && session.memberId === mid && session.engine === member.engine && relay._protocol(session.engine) !== "pi-sdk") {
          if (!extraHas(selected, "model")) selected.model = entry.model;
          if (!extraHas(selected, "effort")) selected.effort = entry.effort;
          session.enginePrefs ||= {};
          session.enginePrefs[session.engine] = { ...(session.enginePrefs[session.engine] || {}), model: entry.model, effort: entry.effort };
        }
      }
      if (Object.keys(nextMap).length) session.memberModels = nextMap;
      else delete session.memberModels;
    }
    Object.assign(session, selected);
    if (extraHas(selected, "draft")) noteDraftEdit(session);
    if (permissionChanged && relay._protocol(session.engine) === "pi-sdk") {
      const job = relay.getJob(id);
      for (const pending of [...(job?.pendingApprovals?.values() || [])]) relay._settlePending(pending, "permission-changed");
    }
    if (processMessage) processMessage.processOpen = patch.process.open;
    relay.touchSession(session);
    if (options?.deferPersist === true && relay.persistenceHealth().writable !== false && typeof store.saveDeferred === "function") {
      relay.saveSoon();
    } else {
      relay.saveNow();
    }
    for (const lane of syncedLanes) relay.emitSession?.(lane);
    return session;
  };

  relay.createSession = function createSession(body) {
    // Resolve the folder first; effective agent/global mode is checked below.
    const spaceBinding = resolveSessionSpace(relay, null, { ...(body || {}), executionMode: body?.executionMode ?? null });
    const skillNames = integrationNames(body && body.skillNames, "技能选择");
    const mcpServerNames = canonicalMcpNames(integrationNames(body && body.mcpServerNames, "MCP 选择"));
    const defaults = settingsOf(store);
    const project = spaceBinding.project || (body && body.project ? String(body.project).trim() : (defaults.defaultProject ? String(defaults.defaultProject).trim() : ""));
    const engine = body && body.engine ? String(body.engine).trim() : (defaults.defaultEngine ? String(defaults.defaultEngine).trim() : "");
    const nativeRaw = body && body.nativeId ? String(body.nativeId).trim() : "";
    if (!project || !path.isAbsolute(project)) throw fail(400, "请填写项目的绝对路径");
    if (!relay._engineAllowed(engine)) throw fail(400, "请选择 Codex 或 Grok");
    if (relay._protocol(engine) === "pi-sdk" && body && body.accountConnectionId) throw fail(400, "Pi 使用模型来源连接，不支持独立账号别名");
    if (nativeRaw && isForbiddenNativeId(nativeRaw)) throw fail(400, "必须填写明确的原生 ID，不能使用 latest");
    const ad = agentDefaultOf(store, engine);
    const model = body && Object.prototype.hasOwnProperty.call(body, "model")
      ? (body.model || null)
      : (ad.model || (defaults.defaultEngine === engine ? (defaults.defaultModel || null) : null) || null);
    const effort = body && Object.prototype.hasOwnProperty.call(body, "effort")
      ? (body.effort || null)
      : ((!ad.model || ad.model === model ? ad.effort : null)
        || (defaults.defaultEngine === engine && (!defaults.defaultModel || model === defaults.defaultModel) ? defaults.defaultEffort : null) || null);
    const usePiSource = engine === "pi" && model && model === ad.model && ad.sourceConnectionId
      && !extraHas(body, "sourceConnectionId") && !extraHas(body, "sourceConnectionRevision");
    assertEngineExecutionMode(engine, body && body.executionMode);
    const isPersonalSession = !spaceBinding.spaceId && !(body && body[MANAGED_ORIGIN]) && !(body && body.workflowId);
    const explicitExecutionMode = isExecutionMode(body && body.executionMode)
      ? (isPersonalSession && engine !== "dsh" && body.executionMode === "read-only" ? "project" : body.executionMode)
      : null;
    const defaultAgentMode = isExecutionMode(ad.executionMode)
      ? (isPersonalSession && engine !== "dsh" && ad.executionMode === "read-only" ? "project" : ad.executionMode)
      : null;
    const defaultGlobalMode = isPersonalSession && engine !== "dsh" && defaults.executionMode === "read-only"
      ? "project"
      : defaults.executionMode;
    const executionMode = engine === "dsh" ? "native" : explicitExecutionMode
      ? explicitExecutionMode
      : (defaultAgentMode
        ? defaultAgentMode
        : (engine === "pi" && (!defaultGlobalMode || defaultGlobalMode === "read-only") ? "project" : engineExecutionMode(engine, defaultGlobalMode, "project")));
    resolveSessionSpace(relay, null, { ...(body || {}), project, engine, executionMode });
    assertEngineExecutionMode(engine, executionMode);
    if (relay._protocol(engine) === "pi-sdk") {
      const supportedModes = relay.engineCapabilities(engine).executionModes;
      // Workflow child creation carries an own undefined/null mode to mean
      // inherit. Validate nonempty explicit input and the resolved mode separately.
      const explicitMode = explicitExecutionMode || (body && body.executionMode);
      if (!supportedModes.includes(executionMode) || explicitMode != null && explicitMode !== "" && !supportedModes.includes(explicitMode)) throw fail(400, "Pi 受控工具模式不支持此执行权限");
    }
    const session = {
      id: newId("s"),
      title: (body && body.title && String(body.title).trim()) || "新会话",
      project,
      spaceId: spaceBinding.spaceId,
      memberId: spaceBinding.memberId,
      engine,
      sourceConnectionId: usePiSource ? ad.sourceConnectionId : body && body.sourceConnectionId || null,
      sourceConnectionRevision: usePiSource ? ad.sourceConnectionRevision : body && body.sourceConnectionRevision || null,
      // Same defaults migrateSession applies on first read, so a new session is
      // already in its stored shape and later reads do not change it.
      accountConnectionId: body && body.accountConnectionId || (engine === "pi" ? null : "local-native"),
      permissionRevision: 0,
      model,
      effort,
      executionMode,
      skillNames,
      mcpServerNames,
      nativeId: nativeRaw || null,
      nativeIds: { codex: engine === "codex" ? (nativeRaw || null) : null, grok: engine === "grok" ? (nativeRaw || null) : null },
      contextCursors: {},
      enginePrefs: (() => {
        const prefs = {};
        if (body && Object.prototype.hasOwnProperty.call(body, "model")) prefs.model = body.model || null;
        if (body && Object.prototype.hasOwnProperty.call(body, "effort")) prefs.effort = body.effort || null;
        if (explicitExecutionMode) prefs.executionMode = explicitExecutionMode;
        return Object.keys(prefs).length ? { [engine]: prefs } : {};
      })(),
      ...(spaceBinding.spaceId && spaceBinding.memberId && body && (Object.prototype.hasOwnProperty.call(body, "model") || Object.prototype.hasOwnProperty.call(body, "effort")) ? {
        memberModels: {
          [spaceBinding.memberId]: {
            model,
            effort,
            ...(engine === "pi" ? {
              sourceConnectionId: usePiSource ? ad.sourceConnectionId : body && body.sourceConnectionId || null,
              sourceConnectionRevision: usePiSource ? ad.sourceConnectionRevision : body && body.sourceConnectionRevision || null,
            } : {}),
          },
        },
      } : {}),
      pinned: false,
      archived: false,
      unread: false,
      originalTask: "",
      handoffNotes: [],
      messages: [],
      draft: "",
      draftAttachments: [],
      scrollTop: 0,
      busy: false,
      stopState: null,
      stopError: null,
      createdAt: relay.now(),
      updatedAt: relay.now(),
      rev: 0,
      lastActivityAt: null,
    };
    if (body && body.parentSessionId) {
      const parent = relay.getSession(String(body.parentSessionId));
      if (path.resolve(parent.project).toLowerCase() !== path.resolve(project).toLowerCase()) throw fail(400, "子会话的项目必须与父会话相同");
      session.parentSessionId = parent.id;
      session.workflowId = body.workflowId == null ? null : String(body.workflowId);
      session.stepIndex = Number.isInteger(body.stepIndex) && body.stepIndex >= 0 ? body.stepIndex : null;
    }
    if (body?.panelSideChatOf !== undefined) {
      if (!session.parentSessionId || body.panelSideChatOf !== session.parentSessionId || session.workflowId
          || body[MANAGED_ORIGIN] || nativeRaw) throw fail(400, "侧边聊天需要绑定当前父会话及独立的原生上下文");
      session.panelSideChatOf = session.parentSessionId;
    }
    if (body?.[MANAGED_ORIGIN]) {
      const origin = body[MANAGED_ORIGIN];
      const rank = { "read-only": 0, project: 1, full: 2 };
      const parentSession = session.parentSessionId ? store.state.sessions[session.parentSessionId] : null;
      const parentMode = parentSession && ["read-only", "project", "full"].includes(parentSession.executionMode) ? parentSession.executionMode : "read-only";
      if (origin.parentSessionId !== session.parentSessionId
        || !["read-only", "project", "full"].includes(executionMode)
        || executionMode !== origin.binding?.executionMode
        || (rank[executionMode] ?? 99) > (rank[parentMode] ?? 0)) {
        throw fail(400, "受管子任务归属或权限上限无效");
      }
      session.managedOrigin = JSON.parse(JSON.stringify(origin));
    }
    if (engine !== "codex" && engine !== "grok") session.nativeIds[engine] = nativeRaw || null;
    const directoryIdentity = relay.projectDirectoryIdentity(project);
    if (directoryIdentity) session.projectDirectoryIdentity = directoryIdentity;
    store.state.sessions[session.id] = session;
    store.state.order = [session.id, ...store.state.order.filter((x) => x !== session.id)];
    relay.saveNow();
    return session;
  };

  function cloneForkedMessage(src, now) {
    const wasLive = src.status === "streaming" || src.status === "stopping";
    const status = wasLive ? "interrupted" : (typeof src.status === "string" && src.status ? src.status : "completed");
    const cloned = {
      id: newId("m"),
      role: src.role,
      text: typeof src.text === "string" ? src.text : "",
      status,
      createdAt: src.createdAt || now,
    };
    if (typeof src.cleanText === "string" && src.cleanText) cloned.cleanText = src.cleanText;
    if (typeof src.finalText === "string") cloned.finalText = src.finalText;
    if (typeof src.kind === "string" && src.kind && src.kind !== "group_turn") cloned.kind = src.kind;
    if (src.role === "handoff") {
      if (src.fromEngine) cloned.fromEngine = src.fromEngine;
      if (src.toEngine) cloned.toEngine = src.toEngine;
    }
    if (src.memberId) cloned.memberId = src.memberId;
    if (src.memberSnapshot && typeof src.memberSnapshot === "object") {
      cloned.memberSnapshot = JSON.parse(JSON.stringify(src.memberSnapshot));
    }
    if (src.engine) cloned.engine = src.engine;
    if (src.protocol) cloned.protocol = src.protocol;
    if (src.model != null) cloned.model = src.model;
    if (src.confirmedModel != null) cloned.confirmedModel = src.confirmedModel;
    if (src.requestedModel != null) cloned.requestedModel = src.requestedModel;
    if (src.effort != null) cloned.effort = src.effort;
    if (src.confirmedEffort != null) cloned.confirmedEffort = src.confirmedEffort;
    if (src.requestedEffort != null) cloned.requestedEffort = src.requestedEffort;
    if (src.executionMode) cloned.executionMode = src.executionMode;
    if (src.outputStyle) cloned.outputStyle = src.outputStyle;
    if (typeof src.showThoughts === "boolean") cloned.showThoughts = src.showThoughts;
    if (src.startedAt) cloned.startedAt = src.startedAt;
    if (src.finishedAt) cloned.finishedAt = src.finishedAt;
    else if (wasLive) cloned.finishedAt = now;
    if (typeof src.durationMs === "number") cloned.durationMs = src.durationMs;
    if (src.usage && typeof src.usage === "object") cloned.usage = JSON.parse(JSON.stringify(src.usage));
    if (Array.isArray(src.attachments) && src.attachments.length) {
      // Reference display metadata only without claiming exclusive file ownership,
      // so deleting the forked session never removes the parent session's files.
      cloned.attachments = src.attachments
        .filter((a) => a && typeof a === "object")
        .map((a) => ({
          ...(a.id ? { id: a.id } : {}),
          ...(a.name != null ? { name: a.name } : {}),
          ...(a.mime != null ? { mime: a.mime } : {}),
          ...(a.kind != null ? { kind: a.kind } : {}),
          ...(Number.isSafeInteger(a.bytes) ? { bytes: a.bytes } : {}),
          ...(a.sha256 ? { sha256: a.sha256 } : {}),
          ...(a.preview ? { preview: a.preview } : (a.id ? { preview: `/api/files/${a.id}` } : {})),
          ...(a.isRef ? { isRef: true } : {}),
          ...(a.sourcePath ? { sourcePath: a.sourcePath } : {}),
        }));
    } else if (src.role === "user") {
      cloned.attachments = [];
    }
    if (src.role === "agent") {
      cloned.executionEnded = true;
      cloned.deliveryState = status === "completed"
        ? "completed"
        : (src.deliveryState === "not_delivered" ? "not_delivered" : "confirmed_ended");
      cloned.error = wasLive ? (src.error || "已从分叉点截断") : (typeof src.error === "string" ? src.error : "");
      if (!wasLive && src.errorCode) cloned.errorCode = src.errorCode;
      if (!wasLive && src.errorAction) cloned.errorAction = src.errorAction;
      cloned.processOpen = false;
      cloned.processCollapsedOnce = true;
      if (typeof src.executionSummary === "string") {
        cloned.executionSummary = wasLive ? "已中断" : src.executionSummary;
      }
      cloned.tools = Array.isArray(src.tools)
        ? src.tools.filter((t) => t && typeof t === "object").map((t) => {
          const copy = JSON.parse(JSON.stringify(t));
          if (["running", "in_progress", "inProgress", "pending"].includes(copy.status)) {
            copy.status = "interrupted";
          }
          return copy;
        })
        : [];
      cloned.approvals = Array.isArray(src.approvals)
        ? src.approvals.filter((a) => a && a.status !== "pending").map((a) => JSON.parse(JSON.stringify(a)))
        : [];
      if (Array.isArray(src.userInputs)) {
        cloned.userInputs = src.userInputs
          .filter((u) => u && u.status !== "pending")
          .map((u) => JSON.parse(JSON.stringify(u)));
      }
      if (Array.isArray(src.interactionRequests)) {
        cloned.interactionRequests = src.interactionRequests
          .filter((r) => r && r.status !== "pending")
          .map((r) => JSON.parse(JSON.stringify(r)));
      }
      if (src.execution && typeof src.execution === "object") {
        const execCopy = JSON.parse(JSON.stringify(src.execution));
        if (Array.isArray(execCopy.items)) {
          for (const item of execCopy.items) {
            if (!item || typeof item !== "object") continue;
            if (["running", "in_progress", "inProgress", "pending"].includes(item.status)) {
              item.status = "interrupted";
            }
            if (item.collaboration && ["running", "in_progress", "pending"].includes(item.collaboration.status)) {
              item.collaboration.status = "interrupted";
            }
          }
        }
        delete execCopy.cacheObservations;
        cloned.execution = execCopy;
      }
    } else {
      cloned.error = "";
      cloned.tools = [];
      cloned.approvals = [];
    }
    return cloned;
  }

  relay.forkSession = function forkSession(id, body = {}) {
    relay.assertPersistenceWritable();
    if (body != null && (typeof body !== "object" || Array.isArray(body))) {
      throw fail(400, "分叉请求参数无效");
    }
    const srcBody = body && typeof body === "object" ? body : {};
    if (srcBody.title !== undefined && srcBody.title !== null && typeof srcBody.title !== "string") {
      throw fail(400, "会话标题必须是字符串");
    }
    if (srcBody.messageId !== undefined && srcBody.messageId !== null && typeof srcBody.messageId !== "string") {
      throw fail(400, "分叉消息标识必须是字符串");
    }
    const source = relay.getSession(id);
    relay.assertSessionContentAvailable?.(source.id);
    if (source.managedOrigin) throw fail(400, "受管子任务会话不支持分叉");
    if (source.workflowId) throw fail(400, "工作流子会话不支持分叉");
    if (source.groupLane) throw fail(400, "成员通道子会话不支持单独分叉");
    const sourceMessages = Array.isArray(source.messages) ? source.messages.filter(Boolean) : [];
    if (!sourceMessages.length) throw fail(400, "当前对话还没有可分叉的消息");

    const requestedMessageId = typeof srcBody.messageId === "string" && srcBody.messageId.trim()
      ? srcBody.messageId.trim()
      : null;
    let cutoffIdx = -1;
    if (requestedMessageId) {
      cutoffIdx = sourceMessages.findIndex((m) => m && m.id === requestedMessageId);
      if (cutoffIdx < 0) throw fail(404, "指定的分叉消息不存在");
    } else {
      for (let i = sourceMessages.length - 1; i >= 0; i -= 1) {
        const m = sourceMessages[i];
        const settled = m && !["streaming", "stopping"].includes(m.status);
        const hasContent = Boolean(
          (typeof m?.text === "string" && m.text.trim())
          || (typeof m?.finalText === "string" && m.finalText.trim())
          || (Array.isArray(m?.attachments) && m.attachments.length > 0)
        );
        if (settled && hasContent) {
          cutoffIdx = i;
          break;
        }
      }
      if (cutoffIdx < 0) cutoffIdx = sourceMessages.length - 1;
    }

    const slice = sourceMessages.slice(0, cutoffIdx + 1);
    const cutoff = sourceMessages[cutoffIdx];
    const now = relay.now();
    const clonedMessages = slice.map((m) => cloneForkedMessage(m, now));
    const space = source.spaceId && Object.hasOwn(store.state.spaces || {}, source.spaceId)
      ? store.state.spaces[source.spaceId]
      : null;
    const spaceId = space ? space.id : null;
    const memberId = space && source.memberId && Array.isArray(space.members)
      && space.members.some((m) => m && m.id === source.memberId)
      ? source.memberId
      : null;
    const groupParentMemberId = space && source.groupParentMemberId && Array.isArray(space.members)
      && space.members.some((m) => m && m.id === source.groupParentMemberId)
      ? source.groupParentMemberId
      : null;
    const baseTitle = (typeof source.title === "string" && source.title.trim()) || "新会话";
    const customTitle = typeof srcBody.title === "string" ? srcBody.title.trim() : "";
    const title = customTitle
      ? customTitle.slice(0, 120)
      : (baseTitle.length > 115 ? `${baseTitle.slice(0, 115)} · 分叉` : `${baseTitle} · 分叉`);
    const executionMode = engineExecutionMode(source.engine, source.executionMode, "project");
    const outputStyle = source.outputStyle || resolveOutputStyle(store, source.engine, {});
    const showThoughts = typeof source.showThoughts === "boolean"
      ? source.showThoughts
      : resolveShowThoughts(store, source.engine, {});
    const firstUser = clonedMessages.find(
      (m) => m && m.role === "user" && m.kind !== "handoff" && m.kind !== "native_command" && m.kind !== "group_turn"
    );
    const forked = {
      id: newId("s"),
      title,
      project: source.project,
      spaceId,
      memberId,
      ...(groupParentMemberId ? { groupParentMemberId } : {}),
      ...(space && source.groupTargetMode ? { groupTargetMode: source.groupTargetMode } : {}),
      engine: source.engine,
      sourceConnectionId: source.sourceConnectionId || null,
      sourceConnectionRevision: source.sourceConnectionRevision ?? null,
      accountConnectionId: source.accountConnectionId || (source.engine === "pi" ? null : "local-native"),
      permissionRevision: 0,
      model: source.model ?? null,
      effort: source.effort ?? null,
      executionMode,
      outputStyle,
      showThoughts,
      skillNames: Array.isArray(source.skillNames) ? source.skillNames.slice() : [],
      mcpServerNames: Array.isArray(source.mcpServerNames) ? source.mcpServerNames.slice() : [],
      nativeId: null,
      nativeIds: {},
      contextCursors: {},
      engineCursors: {},
      enginePrefs: source.enginePrefs && typeof source.enginePrefs === "object"
        ? JSON.parse(JSON.stringify(source.enginePrefs))
        : {},
      groupLanes: {},
      groupChat: null,
      pinned: false,
      archived: false,
      unread: false,
      originalTask: (firstUser && firstUser.text) || "",
      handoffNotes: [],
      messages: clonedMessages,
      draft: "",
      draftAttachments: [],
      scrollTop: 0,
      busy: false,
      stopState: null,
      stopError: null,
      forkedFrom: {
        sessionId: source.id,
        messageId: cutoff.id,
        at: now,
      },
      createdAt: now,
      updatedAt: now,
      rev: 0,
      lastActivityAt: now,
    };
    const capsule = buildExecutionHandoffCapsule({
      session: forked,
      fromBinding: {
        engine: source.engine || null,
        model: source.model || null,
        effort: source.effort || null,
        executionMode,
        sourceConnectionId: source.sourceConnectionId || null,
        sourceConnectionRevision: source.sourceConnectionRevision ?? null,
        nativeId: (source.nativeIds && source.nativeIds[source.engine]) || source.nativeId || null,
      },
      toBinding: {
        engine: source.engine || null,
        model: source.model || null,
        effort: source.effort || null,
        executionMode,
        sourceConnectionId: source.sourceConnectionId || null,
        sourceConnectionRevision: source.sourceConnectionRevision ?? null,
        nativeId: null,
      },
      reason: "session_fork",
      artifactsMap: store.state.artifacts,
    });
    if (capsule && capsule.text) forked.pendingHandoffCapsule = capsule;

    const prevOrder = Array.isArray(store.state.order) ? store.state.order.slice() : [];
    store.state.sessions[forked.id] = forked;
    store.state.order = [forked.id, ...prevOrder.filter((x) => x !== forked.id)];
    try {
      relay.saveNow();
    } catch (error) {
      delete store.state.sessions[forked.id];
      store.state.order = prevOrder;
      throw error;
    }
    relay.emitSession(forked);
    return forked;
  };

  relay._settlePending = function settlePending(pending, why) {
    if (!pending || pending.done) return;
    const session = store.state.sessions[pending.sessionId];
    const msg = session && session.messages.find((m) => m.id === pending.messageId);
    const card = msg && (msg.approvals || []).find((a) => a.id === pending.approvalId);
    if (card && card.status === "pending") {
      card.status = ["native-resolved", "disconnect", "turn-ended", "permission-changed"].includes(why) ? "expired" : "declined";
      card.decidedBy = "system";
      card.decisionReason = why === "stop" ? "stop" : why === "close" ? "restart" : ["native-resolved", "disconnect", "permission-changed"].includes(why) ? why : "turn-ended";
    }
    const proto = pending.protocol || (pending.engine === "grok" ? "acp" : "codex");
    if (proto === "pi-sdk") pending.resolve("reject");
    else if (proto === "codex") pending.resolve("decline");
    else {
      const selected = permissionOutcome(REJECT_ONCE, pending.options || []);
      pending.resolve(selected.ok ? { outcome: selected.outcome } : { outcome: { outcome: "cancelled" } });
    }
    if (session) {
      relay.touchSession(session);
      relay.persistControlState();
      relay.emitSession(session, { changedMessageIds: msg ? [msg.id] : [] });
    }
  };

  attachUserInputs(relay);
  attachInteractionRequests(relay);

  relay._waitApproval = function waitApproval(sessionId, engine, req, adapter) {
    return new Promise((settle) => {
      const job = relay.getJob(sessionId);
      const proto = (job && job.protocol) || relay._protocol(engine);
      if (!job || job.sessionId !== sessionId || job.stopRequested) {
        settle(declineNow(engine, proto));
        return;
      }
      if (!adapter || job.adapter !== adapter) {
        settle(declineNow(engine, proto));
        return;
      }
      if (engine && job.engine && job.engine !== engine) {
        settle(declineNow(engine, proto));
        return;
      }
      const params = req.params || {};
      const session = store.state.sessions[sessionId];
      if (!nativeRequestBound(engine, job, session, params)) {
        settle(declineNow(engine, proto));
        return;
      }
      const offeredOptions = Array.isArray(req.options) ? req.options : Array.isArray(params.options) ? params.options : [];
      const options = proto === "acp" ? nativePermissionOptions(offeredOptions) : offeredOptions;
      let canAllow = proto === "codex" || proto === "pi-sdk" || options.some((o) => o && o.kind === ALLOW_ONCE);
      let decisions;
      if (proto === "acp") {
        decisions = acpApprovalDecisions(options);
        canAllow = decisions.includes("allow_once");
      } else {
        const nativeDecisions = Array.isArray(req.decisions) ? req.decisions
          : typeof adapter.getApprovalDecisions === "function" ? adapter.getApprovalDecisions(req.method, params)
          : ["allow_once", ...(adapter.supportsSessionApproval === true ? ["allow_session"] : []), "reject"];
        decisions = nativeDecisions.filter((d) => ["allow_once", "allow_session", "reject"].includes(d));
      }
      const desc = describeApproval(engine, req, proto);
      const turnId = params.turnId || (params.turn && params.turn.id) || job.turnId || null;
      if (turnId && !job.turnId) job.turnId = turnId;
      const pending = {
        approvalId: newId("ap"),
        requestId: req.id,
        engine,
        protocol: proto,
        sessionId,
        messageId: job.agentMsgId,
        turnId,
        nativeThreadId: params.threadId || (params.turn && params.turn.threadId) || null,
        nativeSessionId: params.sessionId || null,
        canAllow,
        decisions,
        options,
        done: false,
        resolve(value) {
          if (pending.done) return;
          pending.done = true;
          if (job.pendingApprovals) job.pendingApprovals.delete(pending.approvalId);
          settle(value);
        },
      };
      job.pendingApprovals.set(pending.approvalId, pending);
      const msg = session && session.messages.find((m) => m.id === job.agentMsgId);
      if (msg) {
        if (!msg.approvals) msg.approvals = [];
        msg.approvals.push({
          id: pending.approvalId,
          approvalRequestedAt: relay.now(),
          requestId: pending.requestId,
          turnId: pending.turnId,
          action: desc.action,
          command: desc.command || "",
          files: desc.files || [],
          reason: desc.reason || "",
          status: "pending",
          protocol: proto,
          ...(proto === "acp" ? { nativeOptions: options.map((option) => ({ ...option })) } : {}),
          canAllow,
          decisions: decisions.slice(),
          note: proto === "acp" ? "选项及授权范围由原生智能体提供；取消不会授予权限" : canAllow ? "" : "当前请求没有一次性允许，只能拒绝",
        });
      }
      if (session) {
        relay.touchSession(session);
        relay.saveNow();
        relay.emitSession(session, { changedMessageIds: msg ? [msg.id] : [] });
      }
    });
  };

  relay.respondApproval = function respondApproval(sessionId, approvalId, decision) {
    const job = relay.getJob(sessionId);
    if (!job || job.sessionId !== sessionId) throw fail(409, "没有对应的待审批请求");
    if (job.stopRequested) throw fail(409, "任务正在停止，不能批准");
    const pending = job.pendingApprovals.get(approvalId);
    if (!pending || pending.done) throw fail(409, "该审批已处理或不存在");
    if (pending.sessionId !== sessionId) throw fail(409, "审批与会话不匹配");
    if (pending.engine && job.engine && pending.engine !== job.engine) throw fail(409, "审批与当前引擎不匹配");
    const live = relay.getSession(sessionId);
    if (!nativeRequestBound(pending.engine, job, live, {
      threadId: pending.nativeThreadId,
      sessionId: pending.nativeSessionId,
      turnId: pending.turnId,
    })) throw fail(409, "审批与原生会话不匹配");
    const session = live;
    const msg = session.messages.find((m) => m.id === pending.messageId);
    const card = msg && (msg.approvals || []).find((a) => a.id === approvalId);
    if (!card || card.status !== "pending") throw fail(409, "该审批已处理");
    if (card.requestId !== pending.requestId) throw fail(409, "审批请求已失效");

    const proto = pending.protocol || job.protocol || relay._protocol(pending.engine);
    if (decision && typeof decision === "object") {
      if (proto !== "acp" || Array.isArray(decision) || Object.keys(decision).length !== 1
        || typeof decision.optionId !== "string") throw fail(400, "原生审批选择无效");
      const option = nativePermissionOptions(pending.options).find((entry) => entry.optionId === decision.optionId);
      if (!option) throw fail(400, "该选项不属于当前原生审批请求");
      pending.resolve({ outcome: { outcome: "selected", optionId: option.optionId } });
      card.status = option.kind.startsWith("allow_") ? "accepted" : "declined";
      card.selectedOptionId = option.optionId;
      card.selectedOptionName = option.name;
      card.selectedOptionKind = option.kind;
      if (option.kind.endsWith("_always")) card.scope = "native";
    } else if (decision === "cancel") {
      if (proto !== "acp") throw fail(400, "当前协议不支持取消审批选择");
      pending.resolve({ outcome: { outcome: "cancelled" } });
      card.status = "declined";
      card.decisionReason = "cancel";
    } else if (decision === "allow_once") {
      if (!pending.canAllow) throw fail(400, "当前请求没有一次性允许，只能拒绝");
      if (proto === "pi-sdk") pending.resolve("allow_once");
      else if (proto === "codex") pending.resolve("accept");
      else {
        const selected = permissionOutcome(ALLOW_ONCE, pending.options || []);
        if (!selected.ok) throw fail(400, selected.reason || "当前请求没有一次性允许，只能拒绝");
        pending.resolve({ outcome: selected.outcome });
      }
      card.status = "accepted";
    } else if (decision === "allow_session") {
      if (!(pending.decisions || []).includes("allow_session")) throw fail(400, "这个请求不支持总是允许");
      if (proto === "codex") pending.resolve("acceptForSession");
      else {
        const selected = permissionOutcome(ALLOW_SESSION, pending.options || []);
        if (!selected.ok) throw fail(400, "这个请求不支持总是允许");
        pending.resolve({ outcome: selected.outcome });
      }
      card.status = "accepted";
      card.scope = proto === "codex" ? "session" : "native";
    } else if (decision === "reject") {
      if (proto === "pi-sdk") pending.resolve("reject");
      else if (proto === "codex") pending.resolve("decline");
      else {
        const selected = permissionOutcome(REJECT_ONCE, pending.options || []);
        pending.resolve(selected.ok ? { outcome: selected.outcome } : { outcome: { outcome: "cancelled" } });
      }
      card.status = "declined";
    } else {
      throw fail(400, "决策无效");
    }
    card.decidedBy = "user";
    if (decision !== "cancel") card.decisionReason = "user";
    relay.touchSession(session);
    relay.saveNow();
    relay.emitSession(session, { changedMessageIds: msg ? [msg.id] : [] });
    return card;
  };

  // The scheduler settles after the job has been released. Retain only
  // validated public requests for that exact reply, never the whole event log.
  const groupStages = new WeakMap();
  const groupFinalFilters = new WeakMap();
  relay._groupFinalFilter = msg => groupFinalFilters.get(msg);
  function retainGroupStages(job, msg) {
    if (msg.groupTurn && job.engine === "antigravity" && job.protocol === "acp") {
      const filter = antigravityHandoffFilter(job, messageResultText(msg));
      if (filter) groupFinalFilters.set(msg, filter);
      return;
    }
    if (!msg.groupTurn || job.protocol !== "codex" || job.nativeCommand || job.stopRequested || job.releasePromise
        || msg.executionEnded !== true || msg.status !== "completed" || relay.closing) return;
    const stages = completedCommentary(job.events, { threadId: job.nativeId, turnId: job.turnId })
      .filter(item => !job.publishedGroupItems?.has(item.id) && /[@＠]/.test(item.text));
    if (stages.length) groupStages.set(msg, stages);
  }
  relay._takeGroupStages = msg => {
    const stages = groupStages.get(msg);
    groupStages.delete(msg);
    return stages || [];
  };

  relay._confirmNativeOutcome = function confirmNativeOutcome(session, job, adapter, event) {
    if (relay.getJob(session.id) !== job || !job.awaitingConfirmation) return false;
    const msg = session.messages.find(m => m.id === job.agentMsgId);
    if (!msg) return false;
    let turn;
    event = event || job.deferredNativeTerminal;
    if (event && event.type === "native_terminal" && (event.params?.sessionId || event.params?.threadId) === job.nativeId
      && event.params?.attemptId === job.agentMsgId) turn = event.outcome;
    else if (job.protocol === "codex" && job.nativeId && job.turnId) {
      const terminal = [...job.events].reverse().find(e => e.type === "notification" && e.method === "turn/completed"
        && (e.params.threadId || e.params.turn?.threadId) === job.nativeId && (e.params.turn?.id || e.params.turnId) === job.turnId);
      if (terminal) turn = { completed: terminal.params.turn || terminal.params };
    }
    if (!turnExecutionEnded(turn)) return false;
    if (adapter && typeof adapter.confirmExecutionEnded === "function") adapter.confirmExecutionEnded({ threadId: job.nativeId, turnId: job.turnId, attemptId: job.agentMsgId });
    if (job.protocol === "codex" && turn.completed && !job.nativeCommand) {
      const { text, ...answer } = extractFinalAgentAnswer(job.events, { threadId: job.nativeId, turnId: job.turnId });
      msg.finalText = text;
      msg.answer = answer;
      if (turn.completed.status === "completed" && answer.issue) turn.answerError = {
        code: answer.issue, message: "原生回合已结束，但未收到无冲突的最终回复，请核对成果",
      };
    }
    if (job.nativeCommand && job.protocol !== "acp") {
      const status = turn.completed?.status || turn.status;
      if (status === "completed" && job.protocol === "codex") {
        const rows = job.events.filter(e => e.type === "notification" && e.params?.threadId === job.nativeId && e.params?.turnId === job.turnId);
        const started = rows.filter(e => e.method === "item/started" && e.params.item?.type === "contextCompaction");
        if (new Set(started.map(e => e.params.item.id)).size !== 1 || !rows.some(e => e.method === "item/completed" && e.params.item?.type === "contextCompaction" && e.params.item.id === started[0]?.params.item.id)) return false;
      }
      msg.status = status; msg.text = status === "completed" ? "原生上下文压缩已完成" : status === "interrupted" ? "原生上下文压缩已中断" : "原生上下文压缩失败";
      if (status === "completed") { msg.error = ""; msg.errorCode = null; }
    } else applyTurnOutcome(msg, turn);
    if (job.nativeCommand?.name === "compact" && msg.status === "completed" && !job.compactRecorded) {
      session.nativeCompactSeq = (session.nativeCompactSeq || 0) + 1;
      job.compactRecorded = true;
    }
    msg.executionEnded = true;
    if (msg.status === "completed") delete msg.errorInfo;
    else { msg.errorInfo = normalizeErrorInfo(turn.errorInfo || msg.errorInfo); msg.errorInfo.executionEnded = true; }
    job.awaitingConfirmation = false;
    job.consumeEvents = false;
    // Native completion can arrive while the original send is capturing its
    // artifacts. Keep its reservation until that same finally block finishes.
    if (job.finalizing) return true;
    if (relay.getJob(session.id) === job) relay.jobs.delete(session.id);
    session.busy = false;
    session.stopState = null;
    session.stopError = null;
    if (session.groupParentMemberId) relay._syncGroupParentBusy?.(session);
    msg.finishedAt = relay.now();
    msg.deliveryState = msg.status === "completed" ? "completed" : "confirmed_ended";
    const task = job.taskId && store.state.tasks?.[job.taskId];
    if (task) task.deliveryState = msg.deliveryState;
    if (!relay.closing && !job.nativeCommand && !msg.handoff
      && (!msg.groupTurn || (msg.groupTurn.kind !== "handoff" && msg.groupTurn.kind !== "auto_mention"))
      && msg.status === "completed") {
      const user = session.messages.find(m => m.id === job.userMessageId);
      void relay.agentMemory.observeTurn(session, user, msg);
    }
    const runtime = relay.runtimes.get(session.id);
    if (runtime && runtime.adapter === adapter) runtime.lastUsedAt = new Date(relay.now()).getTime();
    return true;
  };

  async function waitForAcpCommandCatalog(session, engine, adapter, job, { allowRefresh = false, waitMs = 3000, refreshWaitMs = 3500 } = {}) {
    if (!adapter || !job?.nativeId) return null;
    await adapter.waitForCommandCatalog?.(job.nativeId, waitMs);
    let live = adapter.listCommands?.(job.nativeId);
    if (live == null && allowRefresh && !job.stopRequested && !relay.closing && typeof adapter.refreshCommandCatalog === "function") {
      try {
        await adapter.refreshCommandCatalog(job.nativeId, { timeoutMs: refreshWaitMs });
      } catch (_) {}
      live = adapter.listCommands?.(job.nativeId);
    }
    if (Array.isArray(live)) publishAcpCommands(session, engine, adapter, job.nativeId);
    return live ?? null;
  }

  function publishAcpCommands(session, engine, adapter, nativeId) {
    const runtime = session && relay.runtimes.get(session.id);
    if (!runtime || runtime.adapter !== adapter || runtime.engine !== engine || runtime.nativeId !== nativeId
      || runtime.initializing || runtime.releasing || session.engine !== engine || runtime.project !== session.project
      || store.state.connections?.[engine]?.enabled === false || runtime.nativeBindingHash !== relay.nativeExecutionBinding(engine)) return;
    const binding = bindingFor(session, engine, runtime);
    if (!binding || binding.nativeSessionId !== nativeId || !runtimeMatchesCommandChoice(runtime, binding, engine)
      || binding.executionMode !== runtime.executionMode) return;
    const commands = adapter.listCommands?.(nativeId);
    if (!Array.isArray(commands)) return;
    relay.observeNativeCommands(session, engine, nativeId, commands);
    relay.saveSoon();
    relay.emitGlobal("native_commands_updated", { sessionId: session.id, engine, nativeId });
  }

  relay._onAdapterEvent = function onAdapterEvent(sessionId, event, adapter, engine) {
    if (relay._writerReleased) return;
    // Stdio reports a diagnostic copy (rpc_in) before the actual notification.
    // The adapter retains it for diagnostics. Only business events and lifecycle
    // signals such as transport_closed can change the projected turn.
    if (isTransport(event)) return;
    if (event?.type === "notification" && event.method === "session/update"
      && event.params?.update?.sessionUpdate === "available_commands_update") {
      if (Array.isArray(event.params.update.availableCommands)) publishAcpCommands(store.state.sessions[sessionId], engine, adapter, event.params.sessionId);
      return;
    }
    const job = relay.getJob(sessionId);
    if (!job || job.sessionId !== sessionId) return;
    if (!adapter || job.adapter !== adapter) return;
    if (engine && job.engine && job.engine !== engine) return;
    if (!job.consumeEvents) return;
    if (!event || typeof event !== "object") return;
    const params = event.params || {};
    const eventNativeId = job.protocol === "acp" || job.protocol === "pi-sdk" ? params.sessionId
      : params.threadId || (params.turn && params.turn.threadId);
    if (eventNativeId && job.nativeId && eventNativeId !== job.nativeId) return;
    const eventTurnId = params.turnId || (params.turn && params.turn.id);
    if (eventTurnId && job.turnId && eventTurnId !== job.turnId) return;
    if (params.attemptId && params.attemptId !== job.agentMsgId) return;
    if (job.protocol === "acp" && event.type === "notification" && event.method === "session/update") {
      const update = params.update || {};
      const kind = update.sessionUpdate;
      if (kind === "user_message_chunk") {
        job.acpReplayDetected = true;
        return;
      }
      const replayGuard = job.acpPriorReplay;
      if (replayGuard) {
        if (kind === "tool_call" || kind === "tool_call_update") {
          const callId = String(update.toolCallId || update.tool_call_id || update.id || "");
          if (callId && replayGuard.toolIds.has(callId)) {
            job.acpReplayDetected = true;
            return;
          }
        } else if (kind === "agent_thought_chunk" && (job.acpReplayDetected || adapter._lastLoadMethod === "session/load")) {
          const text = String(update.content && update.content.text || "").trim();
          if (text.length >= 24 && replayGuard.thoughts.some((prev) => prev.includes(text))) {
            job.acpReplayDetected = true;
            return;
          }
        } else if (kind === "agent_message_chunk" && (job.acpReplayDetected || adapter._lastLoadMethod === "session/load")) {
          const text = String(update.content && update.content.text || "").trim();
          if (text.length >= 24 && replayGuard.replies.some((prev) => prev.includes(text))) {
            job.acpReplayDetected = true;
            return;
          }
        }
      }
    }
    if (event.type === "native_terminal" && params.attemptId === job.agentMsgId && eventNativeId === job.nativeId) job.deferredNativeTerminal = event;
    if (event.type === "transport_closed") {
      for (const pending of [...job.pendingApprovals.values()]) relay._settlePending(pending, "disconnect");
      relay._expireInteractionRequests(job, "disconnect");
      relay._expireUserInputs(job, "disconnect");
    }
    if (event.type === "notification" && event.method === "serverRequest/resolved") {
      // Codex resolution notifications omit turnId. Correlate their native thread,
      // exact request-ID type/value and the pending request's current turn instead.
      if (eventNativeId === job.nativeId) for (const pending of [...job.pendingApprovals.values()]) {
        const pendingNativeId = pending.nativeThreadId || pending.nativeSessionId;
        if (pending.requestId === params.requestId && pendingNativeId === eventNativeId
          && (!job.turnId || pending.turnId === job.turnId)
          && (!eventTurnId || pending.turnId === eventTurnId)) relay._settlePending(pending, "native-resolved");
      }
      relay._resolveUserInputRequest(job, params);
      relay._resolveInteractionRequest(job, params);
    }
    if (event.type === "notification" && event.method === "x.ai/mcp/elicit_complete") relay._completeGrokElicitation(job, params);
    // Codex can keep runTurn pending for metadata after its final answer.
    // A new input at this point belongs to the next turn, even if the job is still busy.
    if (job.protocol === "codex" && event.type === "notification" && job.nativeId && job.turnId
      && eventNativeId === job.nativeId && eventTurnId === job.turnId
      && (event.method === "turn/completed" || (["item/started", "item/completed"].includes(event.method)
        && params.item?.type === "agentMessage" && params.item.phase === "final_answer"))) {
      job.closingTurnId = job.turnId;
    }
    const settlingCards = event.method === "turn/completed" && Boolean(
      job.pendingApprovals?.size || job.pendingUserInputs?.size || job.pendingInteractionRequests?.size);
    if (event.type === "notification" && event.method === "turn/completed"
      && eventNativeId === job.nativeId && eventTurnId === job.turnId) {
      for (const pending of [...job.pendingApprovals.values()]) relay._settlePending(pending, "turn-ended");
      relay._expireUserInputs(job, "turn-ended");
      relay._expireInteractionRequests(job, "turn-ended");
    }
    applyAdapterEvent(job.events, event);
    const session = store.state.sessions[sessionId];
    if (!session) return;
    const msg = session.messages.findLast((m) => m.id === job.agentMsgId);
    if (!msg) return;
    const method = event && event.method;
    const turnIdBefore = msg.turnId;
    if (job.nativeCommand && job.protocol === "codex" && method === "item/started"
      && params.threadId === job.nativeId && params.item?.type === "contextCompaction" && typeof params.turnId === "string") {
      job.turnId = params.turnId; msg.turnId = params.turnId;
      job.awaitingStopTurn?.(job.turnId);
      if (msg.nativeRun) msg.nativeRun.turnId = params.turnId;
    }
    if (job.protocol === "pi-sdk" && method === "pi/event" && params.normalized && params.normalized.kind === "turn_started") {
      job.turnId = params.turnId; msg.turnId = params.turnId;
      msg.deliveryState = "accepted";
      if (job.taskId && store.state.tasks?.[job.taskId]) store.state.tasks[job.taskId].deliveryState = "accepted";
      if (msg.nativeRun) msg.nativeRun.turnId = params.turnId;
    }
    if (params.normalized && params.normalized.errorInfo) msg.errorInfo = normalizeErrorInfo(params.normalized.errorInfo);
    if (job.protocol === "pi-sdk") {
      const continuation = outputContinuation(params.normalized?.outputContinuation);
      if (continuation) msg.outputContinuation = continuation;
    }
    const confirmedModelBefore = msg.confirmedModel || null;
    const confirmedEffortBefore = msg.confirmedEffort || null;
    if (event.type === "notification" && method === "turn/started" && params.turn && params.turn.id && !params.nativeStartUnconfirmed) {
      if (job.awaitingStopTurn && eventNativeId !== job.nativeId) return;
      job.turnId = params.turn.id;
      msg.turnId = params.turn.id;
      job.awaitingStopTurn?.(job.turnId);
      msg.deliveryState = "accepted";
      if (job.taskId && store.state.tasks?.[job.taskId]) store.state.tasks[job.taskId].deliveryState = "accepted";
      if (msg.nativeRun) msg.nativeRun.turnId = params.turn.id;
    }
    if (job.protocol === "codex" && event.type === "notification" && job.nativeId) {
      const evThreadId = params.threadId || (params.turn && params.turn.threadId) || (params.thread && params.thread.id) || null;
      if (evThreadId === job.nativeId) {
        let nextModel = null;
        let nextEffort = null;
        if (method === "thread/settings/updated") {
          const st = params.threadSettings || params.thread_settings || params;
          if (typeof st.model === "string" && st.model.trim()) nextModel = st.model.trim();
          const eff = st.reasoningEffort || st.reasoning_effort || st.effort;
          if (typeof eff === "string" && eff.trim()) nextEffort = eff.trim();
        } else if ((method === "model/rerouted" || method === "model/safetyBuffering/updated") && (!params.turnId || !job.turnId || params.turnId === job.turnId)) {
          const routed = method === "model/rerouted" ? params.toModel : params.model;
          if (typeof routed === "string" && routed.trim()) nextModel = routed.trim();
        } else if (method === "turn/started" && params.turn && params.turn.id && !params.nativeStartUnconfirmed) {
          const sameCI = (a, b) => Boolean(a && b && String(a).trim().toLowerCase() === String(b).trim().toLowerCase());
          const threadBound = !adapter || !adapter._threadModelId || adapter._threadModelId === job.nativeId;
          const tModel = params.turn.model;
          const tEffort = params.turn.reasoningEffort || params.turn.reasoning_effort || params.turn.effort;
          if (typeof tModel === "string" && tModel.trim()) nextModel = tModel.trim();
          else if (!job.confirmedModel && threadBound && adapter && typeof adapter.currentModel === "string" && adapter.currentModel.trim()
            && (!job.model || sameCI(adapter.currentModel, job.model))) {
            nextModel = adapter.currentModel.trim();
          }
          if (typeof tEffort === "string" && tEffort.trim()) nextEffort = tEffort.trim();
          else if (!job.confirmedEffort && threadBound && adapter && typeof adapter.currentEffort === "string" && adapter.currentEffort.trim()
            && (!job.effort || sameCI(adapter.currentEffort, job.effort))) {
            nextEffort = adapter.currentEffort.trim();
          }
        }
        if (nextModel) {
          job.confirmedModel = nextModel;
          msg.confirmedModel = nextModel;
          msg.model = nextModel;
          msg.resolvedModel = { model: nextModel, source: "engine-reported", at: relay.now() };
        }
        if (nextEffort) {
          job.confirmedEffort = nextEffort;
          msg.confirmedEffort = nextEffort;
          msg.effort = nextEffort;
        }
      }
    }
    const awaitingConfirmation = job.awaitingConfirmation;
    const confirmed = awaitingConfirmation && relay._confirmNativeOutcome(session, job, adapter, event);
    const contextUsage = contextUsageFromEvent(event, {
      engine: job.engine, protocol: job.protocol, nativeId: job.nativeId, turnId: job.turnId,
      model: job.confirmedModel || pickNativeModel(adapter) || (job.protocol === "pi-sdk" ? job.model : null) || null,
      project: job.project, sourceConnectionId: job.sourceConnectionId,
      sourceConnectionRevision: job.sourceConnectionRevision, accountConnectionId: job.accountConnectionId,
      observedAt: new Date(relay.now()).toISOString(),
    });
    if (contextUsage) msg.contextUsage = contextUsage;
    const scope = { threadId: job.nativeId, sessionId: job.nativeId, turnId: job.turnId, ownerSessionId: job.sessionId, taskId: job.taskId };
    if (job.protocol === "pi-sdk" && params.normalized?.kind === "usage") msg.usage = usageFromNative(null, job.events, { ...scope, nativeId: job.nativeId, engine: job.engine, protocol: job.protocol });
    if (!job.nativeCommand || job.protocol === "acp") msg.text = textFromEvents(job.engine, job.events, scope, job.protocol);
    const newQuestions = projectAsyncQuestions(msg, job, event);
    const firstText = !msg.firstTextAt && typeof msg.text === "string" && /\S/.test(msg.text);
    if (firstText) msg.firstTextAt = relay.now();
    const item = params.item;
    if (msg.groupTurn && job.engine === "antigravity" && job.protocol === "acp" && event.type === "notification"
        && method === "session/update") {
      const stage = antigravityPublicStage(job, params, msg.text);
      if (stage) relay._onGroupPublicMessage?.(session, job, stage.text, stage.boundary);
    }
    if (msg.groupTurn && !awaitingConfirmation && job.protocol === "codex" && event.type === "notification"
        && method === "item/completed" && eventNativeId === job.nativeId && job.turnId && eventTurnId === job.turnId
        && item?.type === "agentMessage" && (item.phase == null || item.phase === "commentary")
        && typeof item.text === "string" && /[@＠]/.test(item.text)) {
      const id = item.id || params.itemId;
      if (id && !job.publishedGroupItems?.has(id)) {
        const stage = completedCommentary(job.events, scope).find(row => row.id === id && row.text === item.text);
        if (stage) {
          (job.publishedGroupItems ||= new Set()).add(id);
          relay._onGroupPublicMessage?.(session, job, stage.text);
        }
      } else if (!id && item.phase === "commentary" && (!item.threadId || item.threadId === job.nativeId)
          && (!item.turnId || item.turnId === job.turnId) && (!params.turn || params.turn.id === job.turnId)) {
        // Some older adapters emit only a scoped standalone completion.
        relay._onGroupPublicMessage?.(session, job, item.text);
      }
    }
    const pureTextDelta = (job.protocol === "acp" && event.type === "notification" && method === "session/update" && params.update?.sessionUpdate === "agent_message_chunk")
      || (job.protocol === "codex" && event.type === "notification" && method === "item/agentMessage/delta");
    const textOnly = pureTextDelta && !!msg.execution;
    if (!textOnly) relay._fillExecution(msg, job.engine, job.events, scope);
    const hasProgress = Boolean((msg.execution?.thoughts?.length) || (msg.execution?.items?.length));
    const firstProgress = hasProgress && !job.emittedFirstProgress;
    if (firstProgress) job.emittedFirstProgress = true;
    relay.touchSession(session);
    relay.saveSoon();
    // Ordinary progress changes this turn's agent message and top-level
    // session fields only, which is what a session patch can carry. Events
    // that settle approvals, questions or a pending native outcome may touch
    // other messages, so those send the whole session.
    const widerChange = event.type === "transport_closed" || awaitingConfirmation || settlingCards
      || method === "serverRequest/resolved" || method === "x.ai/mcp/elicit_complete";
    // Text and tool output may wait for the next coalesced push. Anything
    // that changes what can happen next goes out at once.
    const boundary = firstText || firstProgress || newQuestions || widerChange || method === "turn/completed" || turnIdBefore !== msg.turnId
      || confirmedModelBefore !== (msg.confirmedModel || null)
      || confirmedEffortBefore !== (msg.confirmedEffort || null)
      || Boolean(params.normalized && (params.normalized.outputContinuation || params.normalized.errorInfo));
    relay.emitSessionSoon(session, widerChange ? null : msg.id, { now: boundary, textOnly });
    if (confirmed && !job.finalizing) {
      retainGroupStages(job, msg);
      relay._settlePendingGroupOutcome?.(session, job, msg);
    }
  };

  const runtimeCloseLocks = new Map();
  const creatingRuntimes = new Set();

  async function closeSingleRuntime(id, options = {}) {
    const force = Boolean(options && options.force === true);
    const prev = runtimeCloseLocks.get(id);
    if (prev && !(force && !prev._forced)) return prev;
    const work = (async () => {
      const summary = { cleanupVerified: true };
      const runtime = relay.runtimes.get(id);
      // Do not let a new turn reuse this transport while its tools are closing.
      if (runtime) runtime.releasing = true;
      await runtime?.webToolsHandle?.close();
      await runtime?.contextEvidenceHandle?.close();
      const invalidateBrowser = () => runtime?.browserGeneration && relay.managedBrowser
        ? relay.managedBrowser.invalidate(id, runtime.browserGeneration) : Promise.resolve();
      if (runtime && runtime.adapter && typeof runtime.adapter.close === "function") {
        try {
          const result = await relay._closeAdapter(runtime.adapter, force ? { force: true } : undefined);
          if (result && result.cleanupVerified === false) {
            summary.cleanupVerified = false;
            summary.warning = result.warning;
            relay.recordRuntimeWarning(id, result.warning);
            await invalidateBrowser();
            if (options.retainOnUnverified) {
              // Keep this transport unusable but available for a genuine retry.
              runtime.releaseError = "旧 CLI 进程退出尚未确认";
              adapterClosures.delete(runtime.adapter);
              return summary;
            }
          }
        }
        catch (err) {
          runtime.releaseError = "运行环境释放失败";
          // A failed/unknown old transport must lose its browser capability.
          // Its own generation cannot close a page the user explicitly reopened.
          try { await invalidateBrowser(); }
          catch (browserError) { throw Object.assign(new AggregateError([err, browserError], "原生运行环境与受管浏览器均未完成清理"), { statusCode: 409 }); }
          throw err;
        }
      }
      if (relay.runtimes.get(id) === runtime) relay.runtimes.delete(id);
      return summary;
    })().finally(() => {
      if (runtimeCloseLocks.get(id) === work) runtimeCloseLocks.delete(id);
    });
    work._forced = force;
    runtimeCloseLocks.set(id, work);
    return work;
  }

  relay._closeRuntime = async function closeRuntime(sessionId, options = {}) {
    if (sessionId != null) return closeSingleRuntime(sessionId, options);
    const summary = { cleanupVerified: true };
    for (const id of [...new Set([...relay.runtimes.keys(), ...runtimeCloseLocks.keys()])]) {
      const res = await closeSingleRuntime(id, options);
      if (res && res.cleanupVerified === false) {
        summary.cleanupVerified = false;
        summary.warning = res.warning || summary.warning;
      }
    }
    return summary;
  };

  relay._createAdapter = async function createAdapter(engine, createOpts) {
    if (!relay.registry || typeof relay.registry.create !== "function") {
      throw fail(500, "引擎注册表不可用");
    }
    const create = typeof relay.registry.createAsync === "function" ? relay.registry.createAsync : relay.registry.create;
    return create(engine, {
      ...(createOpts || {}),
      engineId: engine,
    });
  };

  relay._ensureAdapter = async function ensureAdapter(session, job) {
    const engine = (job && job.engine) || session.engine;
    const protocol = (job && job.protocol) || relay._protocol(engine);
    const stopped = () => relay.closing || Boolean(job && job.stopRequested);
    // Only bound individual pre-dispatch waits. Racing the whole startup
    // coroutine would let a late continuation publish a stale runtime.
    const step = job?.connectStep || (async (_phase, start) => start());
    if (stopped()) return null;
    relay.assertModelToolConfigurationBinding(job?.modelToolConfigurationHash);
    const nativeBindingHash = protocol === "pi-sdk" ? null : relay.assertNativeExecutionBinding(engine, job?.nativeBindingHash);
    const nativeId = (job && job.nativeId) || (session.nativeIds && session.nativeIds[engine]) || session.nativeId || null;
    if (job?.nativeCommand && !nativeId) throw fail(409, "原生命令必须精确恢复已有会话");
    await relay.refreshNativeHistoryReference(session, engine, nativeId, job);
    if (stopped()) return null;
    const antigravityStorageRoot = engine === "antigravity" && typeof relay.resolveAntigravityStorageRoot === "function"
      ? await relay.resolveAntigravityStorageRoot(session, job) : null;
    if (stopped()) return null;
    const proxyFingerprint = protocol !== "pi-sdk" && typeof relay._resolveProxyFingerprint === "function"
      ? await step("检查连接设置", () => Promise.resolve(relay._resolveProxyFingerprint()).catch(() => null))
      : null;
    if (stopped()) return null;
    if (protocol !== "pi-sdk") relay.assertNativeExecutionBinding(engine, nativeBindingHash);
    const executionMode = (job && job.executionMode) || session.executionMode || "read-only";
    const model = (job && job.model) || null;
    const effort = (job && job.effort) || null;
    const integrations = job && job.integrations || {};
    const codexCapacity = protocol === "codex" ? latestEngineCapacityTokens(session, engine, nativeId) : null;
    const codexAutoCompactTokens = protocol === "codex"
      ? (resolveAutoCompactLimit(agentDefaultOf(store, engine), codexCapacity, engine)?.triggerTokens ?? null)
      : null;
    if (job && codexAutoCompactTokens !== null) {
      job.codexConfig = { ...job.codexConfig, model_auto_compact_token_limit: codexAutoCompactTokens };
    }
    const integrationFingerprint = job?.nativeCommand ? integrations.fingerprint || ""
      : crypto.createHash("sha256").update(JSON.stringify([protocol === "pi-sdk" ? "" : (integrations.fingerprint || ""), relay.modelToolConfigurationBinding()])).digest("hex");
    const piContextSnapshot = protocol === "pi-sdk" ? job && job.piContextSnapshot || null : null;
    const piContextFingerprint = piContextSnapshot ? crypto.createHash("sha256").update(JSON.stringify(piContextSnapshot)).digest("hex") : null;
    const piCachePolicy = protocol === "pi-sdk" ? normalizePiCachePolicy(job?.piCachePolicy || settingsOf(store).piCachePolicy) : null;
    const piCachePolicyFingerprint = piCachePolicy ? crypto.createHash("sha256").update(JSON.stringify(piCachePolicy)).digest("hex") : null;
    const sourceConnectionId = job && job.sourceConnectionId || session.sourceConnectionId || null;
    let modelSource = null;
    if (protocol === "pi-sdk") {
      modelSource = await relay.modelSources.resolve(sourceConnectionId);
      if (stopped()) return null;
      if (job && job.sourceConnectionRevision !== modelSource.revision) throw fail(409, "模型来源已改变，请新建承接会话");
    }
    const inspectNativeResumedTurns = (result, priorTurnId) => {
      if (!result || typeof result !== "object") {
        return { activeTurns: [], otherActiveTurns: [], threadHasActiveTurn: false, priorTurnStatus: null, priorTurnActive: false, priorTurnTerminal: false, matchedPrior: false };
      }
      const candidates = [];
      const pushTurn = (t) => {
        if (!t || typeof t !== "object") return;
        const id = t.id || t.turnId || null;
        const status = typeof t.status === "string" ? t.status : null;
        if (id || status) candidates.push({ id, status });
      };
      if (Array.isArray(result.thread?.turns)) result.thread.turns.forEach(pushTurn);
      if (Array.isArray(result.turns)) result.turns.forEach(pushTurn);
      if (result.thread?.activeTurn) pushTurn(result.thread.activeTurn);
      if (result.activeTurn) pushTurn(result.activeTurn);
      if (result.turn) pushTurn(result.turn);
      const isActiveStatus = (s) => /^(in_?progress|running|streaming|active|pending|started)$/i.test(String(s || ""));
      const isTerminalStatus = (s) => /^(completed|failed|interrupted|cancelled|canceled|cancel|stopped|error)$/i.test(String(s || ""));
      const activeTurns = candidates.filter(t => isActiveStatus(t.status));
      const matchedPrior = priorTurnId ? candidates.find(t => t.id === priorTurnId) : null;
      const priorTurnStatus = matchedPrior?.status || null;
      const priorTurnActive = Boolean(matchedPrior && isActiveStatus(matchedPrior.status));
      const otherActiveTurns = activeTurns.filter(t => !priorTurnId || t.id !== priorTurnId);
      const threadHasActiveTurn = activeTurns.length > 0 ||
        (protocol === "codex" && isActiveStatus(result.thread?.status?.type || result.thread?.status));
      const priorTurnTerminal = Boolean(matchedPrior && isTerminalStatus(matchedPrior.status));
      return {
        activeTurns,
        otherActiveTurns,
        threadHasActiveTurn,
        priorTurnStatus,
        priorTurnActive,
        priorTurnTerminal,
        matchedPrior: Boolean(matchedPrior),
      };
    };
    const writerConflict = err => protocol === "codex" && nativeId &&
      String(err?.rpcError?.message || err?.message || err).includes(`thread ${nativeId} already has an active writer`);
    const writerBusy = () => Object.assign(
      fail(409, "这条 Codex 会话仍被其他窗口或进程占用。本条消息未发送，请先在原窗口结束任务并关闭该会话，再点「续办」。"),
      { code: "CODEX_WRITER_BUSY", errorInfo: normalizeErrorInfo(null, { executionEnded: true, retryable: false }) }
    );
    // Only an explicit refusal of thread/resume allows one retry, never turn/start.
    // A matching local reference alone is not evidence that its writer is idle.
    const releaseIdleCodexWriter = async () => {
      const owner = [...relay.runtimes.values()].find(rt =>
        rt.sessionId !== session.id && rt.engine === engine && rt.nativeId === nativeId);
      if (!owner || typeof owner.adapter?.threadRead !== "function") throw writerBusy();
      const id = owner.sessionId;
      const idle = () => relay.runtimes.get(id) === owner && !owner.initializing && !owner.releasing &&
        !relay.getJob(id) && !relay.isSessionPreparing(id) && store.state.sessions[id] && !store.state.sessions[id].busy &&
        !store.state.sessions[id].stopState && !store.state.sessions[id].unverifiedRestartRecovery;
      if (!idle()) throw writerBusy();
      const evidence = await step("核对 Codex 占用", remainingMs =>
        owner.adapter.threadRead({ threadId: nativeId, includeTurns: true }, remainingMs?.()));
      const thread = evidence?.thread;
      const status = thread?.status?.type || thread?.status;
      if (thread?.id !== nativeId || status !== "idle" || thread.activeTurn || evidence.activeTurn ||
        inspectNativeResumedTurns(evidence).threadHasActiveTurn) throw writerBusy();
      const released = await step("释放空闲 Codex 连接", () => {
        if (stopped() || !idle()) throw writerBusy();
        return relay.releaseIdleRuntime(id);
      });
      if (!released.cleanupVerified) throw writerBusy();
    };
    const assertPriorRestartTurnNotActive = (result) => {
      const priorEv = session.unverifiedRestartRecovery || session._crashResumePriorEvidence;
      const priorTurnId = priorEv?.turnId || null;
      const inspection = inspectNativeResumedTurns(result, priorTurnId);
      if (job) job.nativeResumeTurnInspection = inspection;
      if (priorEv && (inspection.priorTurnActive || inspection.threadHasActiveTurn)) {
        if (session._crashResumePriorEvidence) delete session._crashResumePriorEvidence;
        const blockingTurn = inspection.priorTurnActive
          ? { id: priorTurnId || inspection.activeTurns[0]?.id || "active", status: inspection.priorTurnStatus || "inProgress" }
          : (inspection.otherActiveTurns[0] || inspection.activeTurns[0] || { id: "active", status: "inProgress" });
        const activeId = blockingTurn.id || "active";
        const activeStatus = blockingTurn.status || "inProgress";
        const sameNative = Boolean(priorEv.nativeId && priorEv.nativeId === nativeId && priorEv.engine === engine);
        session.unverifiedRestartRecovery = {
          ...priorEv,
          nativeStatus: {
            sameNativeSession: sameNative,
            priorTurnId: priorTurnId || activeId,
            turnStatus: inspection.priorTurnStatus || activeStatus,
            threadHasActiveTurn: true,
            activeTurns: inspection.activeTurns.map(t => ({ id: t.id || null, status: t.status || null })),
            verified: false,
            checkedAt: relay.now(),
          },
        };
        relay.touchSession(session);
        relay.saveNow();
        const msg = inspection.priorTurnActive
          ? `原生会话中的上一轮（${activeId}）仍在运行（${activeStatus}），不能派发重叠回合；请等待或确认旧回合结束`
          : `同一原生会话仍有另一活动回合（${activeId}，状态 ${activeStatus}）正在运行，不能派发重叠回合；请先核对原生会话状态`;
        throw Object.assign(
          fail(409, msg),
          {
            code: "PRIOR_NATIVE_TURN_ACTIVE",
            nativeTurnId: activeId,
            nativeTurnStatus: activeStatus,
            activeTurns: inspection.activeTurns.map(t => ({ id: t.id || null, status: t.status || null })),
            errorInfo: normalizeErrorInfo(null, { executionEnded: false }),
          }
        );
      } else if (session._crashResumePriorEvidence) {
        delete session._crashResumePriorEvidence;
      }
    };
    relay.assertModelToolConfigurationBinding(job?.modelToolConfigurationHash);
    const agyProfile = job?.antigravityProfile;
    const agyProfileHash = agyProfile ? crypto.createHash("sha256").update(agyProfile).digest("hex") : null;
    function profileParams(adapter) {
      if (engine !== "antigravity" || !adapter?.supportsAntigravitySystemProfile?.()) return {};
      if (agyProfile === undefined) return adapter.sessionId === nativeId && typeof adapter.sessionSystemProfile === "string"
        ? { antigravitySystemProfile: adapter.sessionSystemProfile } : {};
      if (!agyProfile && (!nativeId || session.antigravityProfileNativeId !== nativeId)) return {};
      return { antigravitySystemProfile: agyProfile };
    }
    const runtime = relay.runtimes.get(session.id);
    if (stopped()) return null;
    // The first turn can inherit Codex's defaults. Pinning exactly those
    // observed values later still sends them via turn/start, without changing
    // the thread's configuration. Never infer them from a preferred model,
    // another thread, or the last message delivered by a previous process.
    const codexConfirmedDefaults = protocol === "codex" && Boolean(nativeId)
      && !job?.nativeCommand && !session.unverifiedRestartRecovery
      && runtime?.adapter?.currentThreadId === nativeId && runtime.adapter._threadModelId === nativeId
      && !runtime.adapter.activeTurn && !runtime.adapter.executionUnconfirmed
      && (!runtime.model || runtime.model === model) && (!runtime.effort || runtime.effort === effort)
      && (!model || runtime.adapter.currentModel === model) && (!effort || runtime.adapter.currentEffort === effort);
    const acpInPlaceModelEffortReuse = Boolean(
      protocol === "acp"
      && runtime
      && runtime.nativeId
      && runtime.nativeId === nativeId
      && ((runtime.model || null) === (model || null) || Boolean(model && typeof runtime.adapter?.setModel === "function"))
      && ((runtime.effort || null) === (effort || null) || Boolean(effort && typeof runtime.adapter?.setEffort === "function"))
    );
    if (
      runtime
      && !job?.mediaHandoff
      && !job?.autoCompactHandoff
      && !runtime.initializing
      && !runtime.releasing
      && !runtime.releaseError
      && !runtime.configurationInvalidated
      && runtime.engine === engine
      && (runtime.nativeBindingHash || null) === nativeBindingHash
      && (agyProfile === undefined || !runtime.usesAntigravityProfile || runtime.antigravityProfileHash === agyProfileHash)
      && runtime.nativeId === nativeId
      && runtime.project === session.project
      && (runtime.sourceConnectionId || null) === sourceConnectionId
      && (runtime.sourceConnectionRevision || null) === (modelSource && modelSource.revision || null)
      && (runtime.executionMode || "read-only") === executionMode
      && (codexConfirmedDefaults || acpInPlaceModelEffortReuse || ((runtime.model || null) === (model || null) && (runtime.effort || null) === (effort || null)))
      && (runtime.integrationFingerprint || "") === integrationFingerprint
      && (runtime.codexAutoCompactTokens ?? null) === codexAutoCompactTokens
      && (runtime.piContextFingerprint || null) === piContextFingerprint
      && (runtime.piCachePolicyFingerprint || null) === piCachePolicyFingerprint
      && (runtime.nativeHistoryFingerprint || null) === (relay.nativeHistoryBinding(session, engine)?.sourceFingerprint || null)
      && (runtime.nativeHistoryFileIdentity || null) === relay.nativeHistoryFileIdentity(job)
      && (runtime.antigravityStorageRoot || null) === (antigravityStorageRoot || null)
      && (runtime.proxyFingerprint || null) === (proxyFingerprint || null)
      && runtime.adapter
      && !(runtime.adapter.client && (runtime.adapter.client.closed || runtime.adapter.client.transportError))
    ) {
      if (job) {
        job.adapter = runtime.adapter;
        job.usesAntigravityProfile = runtime.usesAntigravityProfile === true;
        job.contextEvidenceHandle = runtime.contextEvidenceHandle;
        job.contextEvidenceConfigured = protocol === "pi-sdk" ? runtime.adapter.capabilities?.contextEvidenceRead === true
          : runtime.contextEvidenceHandle?.connectionStatus().attached === true;
        if (runtime.generation != null) job.runtimeGeneration = runtime.generation;
      }
      // Audit #21: If a prior restart recovery is still unverified for this native
      // thread, re-query native thread status on warm-runtime reuse so later turns
      // can verify terminal status (or detect an active overlapping turn).
      const priorEv = session.unverifiedRestartRecovery;
      if (priorEv && nativeId && priorEv.nativeId === nativeId && priorEv.engine === engine) {
        if (protocol === "codex" && typeof runtime.adapter.threadResume === "function") {
          let requestedWriter = false;
          step.beginThread?.(true);
          const rechecked = await step("核对 Codex 会话", async remainingMs => {
            // This adapter already owns the thread. Reading it does not try to
            // acquire another writer on the same thread.
            if (typeof runtime.adapter.threadRead === "function") {
              try {
                const snapshot = await runtime.adapter.threadRead({ threadId: nativeId, includeTurns: true }, remainingMs?.());
                if (snapshot?.thread?.id !== nativeId) throw fail(502, "无法核对原生会话 ID，请重试");
                return snapshot;
              }
              catch (err) {
                if (err?.code !== -32601 && err?.rpcError?.code !== -32601) throw err;
                if (stopped() || job?.connectCancelled) throw err;
              }
            }
            requestedWriter = true;
            return runtime.adapter.threadResume({
              threadId: nativeId,
              sandbox: sandboxFor(executionMode),
              ...(job && job.codexConfig && Object.keys(job.codexConfig).length ? { config: job.codexConfig } : {}),
              ...(model ? { model } : {}),
              ...(effort ? { effort } : {}),
            }, remainingMs?.());
          }).catch(async err => {
            if (requestedWriter && job?.connectCancelled && relay.runtimes.get(session.id) === runtime) await relay._closeRuntime(session.id);
            if (writerConflict(err)) throw writerBusy();
            throw err;
          });
          if (rechecked?.thread?.id && rechecked.thread.id !== nativeId) {
            throw fail(502, "返回的原生会话 ID 与请求恢复的 ID 不一致");
          }
          assertPriorRestartTurnNotActive(rechecked);
        } else if (protocol !== "codex" && typeof runtime.adapter.sessionLoad === "function"
          && (engine !== "dsh" || engineCapabilities(protocol, runtime.adapter, engine).resume)) {
          const rechecked = await runtime.adapter.sessionLoad({
            sessionId: nativeId,
            cwd: session.project,
            mcpServers: integrations.acpMcpServers || [],
            ...profileParams(runtime.adapter),
          });
          if (rechecked?.sessionId && rechecked.sessionId !== nativeId) {
            throw fail(502, "返回的原生会话 ID 与请求恢复的 ID 不一致");
          }
          assertPriorRestartTurnNotActive(rechecked);
        }
      }
      return runtime.adapter;
    }
    // A member-scoped tool handle cannot survive a transport replacement.
    // Reject before tearing down the working session or starting a new one.
    if (integrations.assertNativeCatalogBinding) {
      throw fail(409, "所选会话能力需要保留原连接。请先取消会话专属工具，应用运行设置后重新选择");
    }
    if (engine === "antigravity" && protocol === "acp") job?.showPreparation?.("正在连接 Antigravity");
    await relay._closeRuntime(session.id);
    // Reap OTHER sessions' expired/excess idle runtimes asynchronously off the
    // critical path so an unresponsive idle runtime in another conversation
    // cannot stall starting this session.
    if (!relay.closing) void Promise.resolve().then(() => relay.reapIdleRuntimes()).catch(() => {});
    if (stopped()) return null;
    creatingRuntimes.add(session.id);
    try {
    const contextEvidenceHandle = job?.nativeCommand ? null : relay.contextEvidenceHost.forSession(session.id);
    if (contextEvidenceHandle && protocol !== "pi-sdk") {
      const descriptor = await contextEvidenceHandle.integration();
      if (protocol === "codex") {
        integrations.codexConfig = { ...(integrations.codexConfig || {}), "mcp_servers.mh_context_evidence": descriptor.codex };
        job.codexConfig = { ...(job.codexConfig || {}), "mcp_servers.mh_context_evidence": descriptor.codex };
      } else integrations.acpMcpServers = [...(integrations.acpMcpServers || []), descriptor.acp];
    }
    if (stopped() || relay.closing) { await contextEvidenceHandle?.close(); return null; }
    let adapter = null;
    let webToolsHandle = null;
    const webToolsGeneration = crypto.randomUUID();
    const nativeWebSearchMode = protocol === "codex" && !job?.nativeCommand ? relay.nativeWebSearchMode() : null;
    if (nativeWebSearchMode && job) job.codexConfig = { ...(job.codexConfig || {}), web_search: nativeWebSearchMode };
    const metadataConfiguredBinding = protocol === "acp" ? relay._modelMetadataConfiguredBinding(engine) : null;
    let metadataBinding = protocol === "acp" ? relay._modelMetadataBinding(engine) : null;
    let deferredModelMetadata = null;
    let receivedNativeModelMetadata = false;
    const observeModelMetadata = (metadata, context) => {
      if (protocol !== "acp" || !adapter || relay.closing || !context || typeof context.nativeId !== "string") return;
      const owned = relay.runtimes.get(session.id);
      if (!owned || owned.adapter !== adapter || owned.releasing || metadataBinding !== relay._modelMetadataBinding(engine)) return;
      const actualNativeId = owned.nativeId || job && job.nativeId;
      if (!actualNativeId) { deferredModelMetadata = { metadata, context }; return; }
      if (context.nativeId !== actualNativeId || owned.engine !== engine) return;
      const state = extractAcpModelState(metadata);
      if (!state.models.length) return;
      receivedNativeModelMetadata = true;
      relay.modelsCache.observeNative(engine, state, { project: owned.project, bindingVersion: metadataBinding,
        nativeId: context.nativeId, source: context.source,
        agentVersion: context.agentInfo && typeof context.agentInfo.version === "string" ? context.agentInfo.version : null })
        .catch(() => { if (!relay.closing) relay.recordRuntimeWarning(session.id, "NATIVE_MODEL_METADATA_CACHE_FAILED"); });
    };
    // A late event from a failed handshake must retain its original sender.
    const callbacksFor = source => ({
      onEvent: event => relay._onAdapterEvent(session.id, event, source(), engine),
      onPermission: req => relay._waitApproval(session.id, engine, req, source()),
      onInteractionRequest: req => relay._waitInteractionRequest(session.id, engine, req, source()),
      onModelMetadata: (metadata, context) => {
        if (source() === adapter) observeModelMetadata(metadata, context);
      },
    });
    const createFreshAdapter = async () => {
      relay.assertSessionProjectReady(session);
      let created;
      const callbacks = callbacksFor(() => created);
      const onUserInput = req => relay._waitUserInput(session.id, engine, req, created);
      created = await Promise.resolve(relay._createAdapter(engine, {
        cwd: session.project,
        nativeId,
        executionMode,
        model,
        effort,
        ...(antigravityStorageRoot ? { antigravityStorageRoot } : {}),
        ...(nativeWebSearchMode ? { nativeWebSearchMode } : {}),
        modelSource,
        piContextSnapshot,
        ...(piCachePolicy ? { cacheRetention: piCachePolicy.retention, toolResultProjection: piCachePolicy.toolResultProjection } : {}),
        sourceConnectionId,
        sessionRoot: path.join(store.dataDir, "pi-sessions"),
        runtimePath: opts.piRuntimePath,
        ...(protocol === "pi-sdk" ? {getExecutionPolicy: () => ({mode: session.executionMode, revision: session.permissionRevision || 0}),
          mhSessionId: session.id,
          getToolExecutionContext: () => {
            const taskId = relay.getJob(session.id)?.taskId;
            return taskId ? { taskId } : {};
          },
          getRequestContextCoverage: () => {
            const activeJob = relay.getJob(session.id);
            return session.messages.find(message => message.id === activeJob?.agentMsgId)?.contextTransfer || null;
          },
          contextEvidenceTools: contextEvidenceHandle,
          webTools: (() => {
            try { return relay.webToolsHost.forSession(session.id); }
            catch (webErr) {
              const wt = relay.webToolConfigurationSummary?.();
              if (!modelSource?.baseUrl && wt?.search?.driver === "native_auto" && !wt?.fetch?.enabled) return null;
              throw webErr;
            }
          })(),
          managedTools: relay.managedAgents.forSession(session.id, () => adapter),
          attachmentTools: relay.files ? {
            listSessionImages: () => {
              const cur = relay.store.state.sessions[session.id];
              const out = [];
              const seen = new Set();
              for (const msg of cur?.messages || []) {
                for (const att of msg?.attachments || []) {
                  if (!att?.id || seen.has(att.id)) continue;
                  const rec = relay.files.get(att.id);
                  if (rec && rec.sessionId === session.id && rec.kind === "image") {
                    seen.add(att.id);
                    out.push({ id: rec.id, name: rec.name, mime: rec.mime, bytes: rec.bytes, sha256: rec.sha256, messageId: msg.id });
                  }
                }
              }
              return out;
            },
            readImageAttachment: (attachmentId) => {
              const id = String(attachmentId || "").trim();
              const rec = id && relay.files.get(id);
              if (!rec || rec.sessionId !== session.id || rec.kind !== "image") {
                throw Object.assign(new Error("附件不存在或不属于当前会话"), { code: "ATTACHMENT_NOT_OWNED", statusCode: 404 });
              }
              const read = relay.files.readImageForTransfer(id, session.id);
              return {
                id: rec.id,
                name: rec.name || id,
                mime: read.mime,
                bytes: read.bytes,
                sha256: read.sha256,
                base64: read.buffer.toString("base64"),
              };
            },
          } : null,
          skillTools: typeof relay.loadImportedSkill === "function" ? {
            loadSkill: (skillName) => {
              const active = relay.getJob(session.id);
              if (!active || active.adapter !== adapter || active.stopRequested) throw fail(409, "技能读取需要当前活动任务");
              const skill = relay.loadImportedSkill(skillName, { sessionId: session.id, engine, project: session.project });
              if (skill.found) recordUsedSkill(relay, session.id, active, skill.name);
              return skill;
            },
          } : null,
          ...(session.managedOrigin ? {managedOrigin: JSON.parse(JSON.stringify(session.managedOrigin))} : {}) } : {}),
        ...(protocol === "pi-sdk" && session.piSourceRebind ? {piSourceRebind: {fromRevision: session.piSourceRebind.fromRevision, toRevision: session.piSourceRebind.toRevision}} : {}),
        ...(protocol === "pi-sdk" && session.piModelSwitch ? {piModelSwitch: {fromModel: session.piModelSwitch.fromModel, toModel: session.piModelSwitch.toModel}} : {}),
        onEvent: callbacks.onEvent,
        onApproval: callbacks.onPermission,
        onPermission: callbacks.onPermission,
        onModelMetadata: callbacks.onModelMetadata,
        onUserInput: protocol === "codex" || ((protocol === "pi-sdk" || (protocol === "acp" && engine === "claude")) && !session.managedOrigin) ? onUserInput : undefined,
        onInteractionRequest: protocol === "codex" || engine === "grok" || (protocol === "acp" && engine === "antigravity" && !session.managedOrigin) ? callbacks.onInteractionRequest : undefined,
      }));
      if (nativeWebSearchMode && typeof created.setNativeWebSearchMode === "function") created.setNativeWebSearchMode(nativeWebSearchMode);
      return created;
    };
    let claimedStandby = null;
    if (engine === "antigravity" && !session.managedOrigin && !job?.nativeCommand && executionMode === "full" && !/^agy-\d+$/.test(nativeId || "") && typeof relay._claimStandbyAntigravity === "function") {
      claimedStandby = relay._claimStandbyAntigravity({
        sessionId: session.id,
        cwd: session.project,
        executionMode,
        antigravityStorageRoot,
        nativeBindingHash,
        proxyFingerprint,
      });
    }
    let standbyReused = false;
    try {
    relay.assertModelToolConfigurationBinding(job?.modelToolConfigurationHash);
    if (protocol !== "pi-sdk") relay.assertNativeExecutionBinding(engine, nativeBindingHash);
    if (claimedStandby) {
      const candidate = await claimedStandby.adapterCreatedPromise;
      // Even a failed native standby belongs to this attempt until its exit
      // is confirmed. A non-native candidate has never been started.
      if (candidate?.antigravityTransport === "native-acp") {
        adapter = candidate;
        standbyReused = true;
        if (Array.isArray(adapter.events)) adapter.events.length = 0;
        Object.assign(adapter, callbacksFor(() => candidate));
        adapter.preferredModel = model || null;
        adapter.preferredEffort = effort || null;
      } else {
        if (candidate && typeof candidate.close === "function") {
          await relay._closeAdapter(candidate);
        }
        claimedStandby = null;
        if (stopped()) { await contextEvidenceHandle?.close(); return null; }
      }
    }
    if (!adapter) adapter = await step("查找 Codex", createFreshAdapter, late => {
      if (late && relay.runtimes.get(session.id)?.adapter !== late) return relay._closeAdapter(late);
    });
    } catch (error) { await contextEvidenceHandle?.close(); throw error; }
    // Resolving the executable during creation may fill the scanner inventory.
    // Rebind that initial observation only if the user's connection stayed fixed.
    if (protocol === "acp" && metadataConfiguredBinding === relay._modelMetadataConfiguredBinding(engine)) {
      metadataBinding = relay._modelMetadataBinding(engine);
    }
    if (job) job.adapter = adapter;
    // Own the handle before startup: failed initialization or failed cancellation
    // cleanup must remain visible and retryable after the job itself completes.
    if (relay._writerReleased) relay._closePromise = null;
    adapterClosures.delete(adapter);
    relay.runtimes.set(session.id, {
      sessionId: session.id, adapter, engine, nativeId, model, effort, executionMode,
      nativeBindingHash,
      contextEvidenceHandle,
      webToolsGeneration, webToolsHandle,
      project: session.project, sourceConnectionId,
      sourceConnectionRevision: modelSource && modelSource.revision || null,
      sourceExecutionTopology: modelSource && modelSource.executionTopology || null,
      piContextFingerprint,
      piCachePolicyFingerprint,
      browserGeneration: integrations.mcpServerNames?.includes("mh_browser") ? relay.managedBrowser.state(session.id).generation || null : null,
      integrationFingerprint, initializing: true, lastUsedAt: new Date(relay.now()).getTime(),
      nativeHistoryFingerprint: relay.nativeHistoryBinding(session, engine)?.sourceFingerprint || null,
      antigravityStorageRoot: antigravityStorageRoot || null,
      proxyFingerprint: proxyFingerprint || null,
    });
    let disposed = false;
    let abortPromise = null;
    const abort = async () => {
      if (disposed) return null;
      if (!abortPromise) abortPromise = relay._closeRuntime(session.id).then(() => { disposed = true; return null; });
      return abortPromise;
    };
    if (job) job.abortInitializing = abort;
    if (stopped() || relay.closing) return abort();
    try {
    relay.assertModelToolConfigurationBinding(job?.modelToolConfigurationHash);
    if (protocol !== "pi-sdk") relay.assertNativeExecutionBinding(engine, nativeBindingHash);
    // Only the native ACP handshake can be restarted. Both attempts share
    // a window, including the wait for a claimed standby and its cleanup.
    const nativeAgy = engine === "antigravity" && protocol === "acp" && adapter.antigravityTransport === "native-acp";
    const initDeadline = performance.now() + 65_000;
    const initTimeout = cause => Object.assign(fail(504, "Antigravity 初始化超时，本轮消息未发出。可点击「续办」重试。"), {
      code: "REQUEST_TIMEOUT", cause, errorInfo: { category: "timeout", retryable: true, executionEnded: true },
    });
    const startAndInitialize = async (retry) => {
      if (retry && performance.now() >= initDeadline) throw initTimeout();
      relay.assertSessionProjectReady(session);
      await step("启动 Codex", () => adapter.start());
      if (protocol !== "pi-sdk") relay.assertNativeExecutionBinding(engine, nativeBindingHash);
      if (stopped()) return;
      if (!nativeAgy) {
        await step("连接 Codex", remainingMs => protocol === "codex" ? adapter.initialize(remainingMs?.()) : adapter.initialize());
        return false;
      }
      const remaining = Math.min(ANTIGRAVITY_INIT_TIMEOUT_MS, Math.floor(initDeadline - performance.now()));
      if (remaining <= 0) throw initTimeout();
      try {
        await adapter.initialize(remaining);
      } catch (error) {
        if (error?.code !== "REQUEST_TIMEOUT") throw error;
        if (!retry) return true;
        throw initTimeout(error);
      }
      return false;
    };
    let reconnect = false;
    if (standbyReused && claimedStandby) {
      const ok = await claimedStandby.initializedPromise;
      if (protocol !== "pi-sdk") relay.assertNativeExecutionBinding(engine, nativeBindingHash);
      if (stopped()) return abort();
      reconnect = !ok || adapter.client?.closed || adapter.client?.transportError;
      if (!reconnect && Array.isArray(adapter.events)) adapter.events.length = 0;
    } else {
      reconnect = await startAndInitialize(false);
    }
    if (reconnect && nativeAgy && !stopped()) {
      const owned = relay.runtimes.get(session.id);
      const stillOwned = () => !stopped() && owned && !owned.releasing && relay.runtimes.get(session.id) === owned
        && owned.adapter === adapter && (!job || relay.getJob(session.id) === job);
      job?.showPreparation?.("正在重新连接 Antigravity");
      const closed = await relay._closeAdapter(adapter);
      if (!stillOwned()) return abort();
      if (closed?.cleanupVerified !== true || closed.processExitConfirmed !== true) throw fail(502, "Antigravity 旧进程退出未确认，已取消重连，本轮未发送");
      if (performance.now() >= initDeadline) throw initTimeout();
      relay.assertModelToolConfigurationBinding(job?.modelToolConfigurationHash);
      relay.assertNativeExecutionBinding(engine, nativeBindingHash);
      const replacement = await createFreshAdapter();
      if (!stillOwned()) {
        await relay._closeAdapter(replacement);
        return abort();
      }
      adapter = replacement;
      owned.adapter = replacement;
      if (job) job.adapter = replacement;
      if (adapter.antigravityTransport !== "native-acp") throw fail(409, "Antigravity 接入方式已改变，本轮未发送");
      relay.assertModelToolConfigurationBinding(job?.modelToolConfigurationHash);
      relay.assertNativeExecutionBinding(engine, nativeBindingHash);
      await startAndInitialize(true);
    }
    relay.assertModelToolConfigurationBinding(job?.modelToolConfigurationHash);
    if (protocol !== "pi-sdk") relay.assertNativeExecutionBinding(engine, nativeBindingHash);
    if (stopped()) return abort();
    // Do not assume every ACP shim supports external MCP. Only Codex and the
    // verified Grok ACP-1 stdio path receive this internal integration.
    if (!job?.nativeCommand && (protocol === "codex" || engine === "grok" && protocol === "acp" && adapter.supportsMcpStdio?.() === true)) {
      const reserved = protocol === "codex" ? integrations.codexConfig?.["mcp_servers.mh_web"]
        : integrations.acpMcpServers?.some(server => server.name === "mh_web");
      if (reserved && !(protocol === "codex" && reserved.enabled === false)) throw fail(409, "mh_web 是内部受控联网接入名称，请重命名同名用户 MCP");
      webToolsHandle = relay.webToolsMcpHost.forRuntime(session.id, { engine: protocol, generation: webToolsGeneration });
      const owned = relay.runtimes.get(session.id);
      if (owned?.adapter !== adapter || stopped()) { await webToolsHandle?.close(); return abort(); }
      owned.webToolsHandle = webToolsHandle;
      if (webToolsHandle) {
        const descriptor = await step("准备 Codex 联网工具", () => webToolsHandle.integration());
        if (stopped()) return abort();
        if (protocol === "codex") {
          integrations.codexConfig = { ...(integrations.codexConfig || {}), "mcp_servers.mh_web": descriptor.codex };
          job.codexConfig = { ...(job.codexConfig || {}), "mcp_servers.mh_web": descriptor.codex };
        } else integrations.acpMcpServers = [...(integrations.acpMcpServers || []), descriptor.acp];
      }
    }
    if (engine === "antigravity" && adapter.antigravityTransport === "native-acp" && /^agy-\d+$/.test(nativeId || "")) {
      throw fail(409, "旧 Antigravity 文字桥接会话无法交给原生 ACP 恢复，请新建对话后交接");
    }
    if (engine === "antigravity" && adapter.antigravityTransport === "native-acp" && executionMode !== "full") {
      throw fail(400, "当前 Antigravity 原生接入尚无可验证的只读或项目限制映射，请选择完全访问；本轮未发送");
    }
    const authMethod = protocol === "acp" && typeof adapter.pickAuthMethod === "function" ? adapter.pickAuthMethod() : null;
    if (authMethod && !isInteractiveAuthMethod(authMethod, adapter)) {
      await adapter.authenticate();
      if (stopped()) return abort();
    }
    const noteNative = (result) => {
      if (!job) return;
      job.confirmedModel = pickNativeModel(adapter, result) || job.confirmedModel || null;
      job.confirmedEffort = pickNativeEffort(adapter, result) || job.confirmedEffort || null;
    };
    let nativeModelResult = null;
    // Start the native thread window once. Ownership checks, release and
    // the one permitted resume retry must all spend this same window.
    if (protocol === "codex") step.beginThread?.(Boolean(nativeId));
    const mediaHandoff = nativeAgy && job?.mediaHandoff;
    const autoHandoff = mediaHandoff || (protocol === "acp" && job?.autoCompactHandoff) || null;
    relay.assertSessionProjectReady(session);
    if (nativeId && !autoHandoff) {
      try {
        if (protocol === "codex") {
          const resume = () => step("恢复 Codex 会话", remainingMs => adapter.threadResume({
            threadId: nativeId,
            sandbox: sandboxFor(executionMode),
            ...(job && job.codexConfig && Object.keys(job.codexConfig).length ? { config: job.codexConfig } : {}),
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
          }, remainingMs?.()));
          let resumed;
          try { resumed = await resume(); }
          catch (err) {
            if (!writerConflict(err) || stopped()) throw err;
            await releaseIdleCodexWriter();
            if (stopped()) return abort();
            resumed = await resume();
          }
          if (resumed?.thread?.id && resumed.thread.id !== nativeId) {
            throw fail(502, "返回的原生会话 ID 与请求恢复的 ID 不一致");
          }
          if (job?.nativeCommand && resumed?.thread?.id !== nativeId) throw fail(502, "执行原生命令时恢复的会话 ID 不一致");
          assertPriorRestartTurnNotActive(resumed);
          noteNative(resumed);
        } else {
          if (engine === "dsh" && !engineCapabilities(protocol, adapter, engine).resume) throw fail(409, "DSH 未声明支持 session/resume，不能恢复原生会话");
          const acpSessionTimeout = engine === "antigravity" ? ANTIGRAVITY_RPC_TIMEOUT_MS : undefined;
          const loaded = await adapter.sessionLoad({ sessionId: nativeId, cwd: session.project, mcpServers: integrations.acpMcpServers || [], ...profileParams(adapter) }, acpSessionTimeout);
          nativeModelResult = loaded;
          if (loaded?.sessionId && loaded.sessionId !== nativeId) {
            throw fail(502, "返回的原生会话 ID 与请求恢复的 ID 不一致");
          }
          if (protocol === "pi-sdk" && (!loaded || loaded.sessionId !== nativeId)) throw fail(502, "Pi 返回的会话 ID 与请求恢复的 ID 不一致");
          if (engine === "dsh" && (!loaded || loaded.sessionId !== nativeId)) throw fail(502, "DSH 返回的会话 ID 与请求恢复的 ID 不一致");
          assertPriorRestartTurnNotActive(loaded);
          noteNative(loaded);
        }
      } catch (err) {
        await abort();
        if (err && err.code === "PRIOR_NATIVE_TURN_ACTIVE") throw err;
        if (stopped()) return null;
        if (err?.code === "CODEX_WRITER_BUSY") throw err;
        if (writerConflict(err)) throw writerBusy();
        const preservedCodes = new Set(["MODEL_UNAVAILABLE", "EFFORT_UNSUPPORTED", "MODEL_SWITCH_UNSUPPORTED", "UPSTREAM_UNAVAILABLE", "AUTH", "NO_AUTH_METHOD"]);
        const failure = fail(502, `无法接续原生会话 ${nativeId}：${redactString(String(err.message || err))}`);
        if (err && preservedCodes.has(err.code)) failure.code = err.code;
        const fallbackCategory = err?.code === "AUTH" || err?.code === "NO_AUTH_METHOD"
          ? "authentication"
          : err?.code === "MODEL_UNAVAILABLE" || err?.code === "EFFORT_UNSUPPORTED" || err?.code === "MODEL_SWITCH_UNSUPPORTED"
            ? "invalid_request"
            : err?.code === "UPSTREAM_UNAVAILABLE"
              ? "transient"
              : undefined;
        failure.errorInfo = normalizeErrorInfo(err, fallbackCategory ? { category: fallbackCategory } : {});
        if (failure.errorInfo.category === "timeout" || failure.errorInfo.category === "transient") failure.errorInfo.retryable = true;
        if (err?.code === "MODEL_UNAVAILABLE" || err?.code === "EFFORT_UNSUPPORTED") failure.errorInfo.retryable = false;
        failure.errorInfo.executionEnded = true;
        throw failure;
      }
      if (job) job.nativeId = nativeId;
      relay._setNative(session, engine, nativeId);
      // The adapter has rewritten the saved session under the new revision or switched model.
      if (protocol === "pi-sdk" && session.piSourceRebind && session.piSourceRebind.toRevision === (modelSource && modelSource.revision)) delete session.piSourceRebind;
      if (protocol === "pi-sdk" && session.piModelSwitch && session.piModelSwitch.toModel === model) delete session.piModelSwitch;
      if (stopped()) return abort();
    } else {
      let createdId = null;
      if (protocol === "codex") {
        const started = await step("创建 Codex 会话", remainingMs => adapter.threadStart({
          cwd: session.project,
          approvalPolicy: approvalFor(executionMode),
          sandbox: sandboxFor(executionMode),
          serviceName: "agent-relay",
          ...(job && job.codexConfig && Object.keys(job.codexConfig).length ? { config: job.codexConfig } : {}),
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
        }, remainingMs?.()));
        if (stopped()) return abort();
        createdId = nativeIdFromCodex(started);
        noteNative(started);
        if (!createdId) {
          await abort();
          throw fail(502, "Codex thread/start 未返回 id");
        }
      } else {
        const acpSessionTimeout = engine === "antigravity" ? ANTIGRAVITY_RPC_TIMEOUT_MS : undefined;
        const created = await adapter.sessionNew({ cwd: session.project, ...(engine === "dsh" ? {} : { yoloMode: executionMode === "full" }), mcpServers: integrations.acpMcpServers || [], ...profileParams(adapter) }, acpSessionTimeout);
        nativeModelResult = created;
        if (stopped()) return abort();
        createdId = created && created.sessionId;
        noteNative(created);
        if (!createdId) {
          await abort();
          throw fail(502, `${engine || "ACP"} session/new 未返回 sessionId`);
        }
      }
      relay.assertSessionProjectReady(session);
      if (session.archivedNativeIds?.some(r => r.reason === "project_relocation" && r.engine === engine && r.nativeId === createdId)) {
        throw fail(409, "引擎返回了迁移前的原生会话，本轮未发送，请重试");
      }
      if (autoHandoff) {
        if (createdId === nativeId || typeof createdId !== "string" || !createdId.trim() || isForbiddenNativeId(createdId)
          || relay.getJob(session.id) !== job || session.nativeIds?.[engine] !== nativeId) {
          throw fail(409, `${engine === "antigravity" ? "Antigravity " : ""}新会话身份未确认，已保留原会话，本轮未发送`);
        }
        relay.assertNativeExecutionBinding(engine, nativeBindingHash);
        relay.assertModelToolConfigurationBinding(job.modelToolConfigurationHash);
        commitNativeHandoff(session, autoHandoff, createdId, job);
        job.acpPriorReplay = null;
        if (!mediaHandoff && job?.autoCompactHandoff && job.autoCompactMeta) {
          job.autoCompactionApplied = {
            mode: "slim-handoff",
            status: "completed",
            nativeId: createdId,
            previousNativeId: nativeId,
            observedTokens: job.autoCompactMeta.observedTokens,
            thresholdTokens: job.autoCompactMeta.thresholdTokens,
            ...(job.autoCompactMeta.ratio != null ? { ratio: job.autoCompactMeta.ratio } : {}),
          };
        }
      } else {
        if (job) job.nativeId = createdId;
        relay._setNative(session, engine, createdId);
        relay.touchSession(session);
        saveJobBinding(session, job);
        relay.emitSession(session, { changedMessageIds: [] });
      }
    }
    if (stopped()) return abort();
    if (job && job.nativeId) relay._setNative(session, engine, job.nativeId);
    const effectiveExecutionMode = protocol === "pi-sdk" ? session.executionMode : executionMode;
    if (protocol === "pi-sdk" && typeof adapter.setExecutionMode === "function") adapter.setExecutionMode({executionMode: effectiveExecutionMode});
    if (protocol === "pi-sdk" && job) job.executionMode = effectiveExecutionMode;
    const generation = (relay._runtimeSerial = (relay._runtimeSerial || 0) + 1);
    const usesAntigravityProfile = engine === "antigravity" && adapter.supportsAntigravitySystemProfile?.() === true;
    if (usesAntigravityProfile && agyProfile !== undefined) {
      job.usesAntigravityProfile = true;
      if (agyProfile) session.antigravityProfileNativeId = job.nativeId;
      else if (session.antigravityProfileNativeId === job.nativeId) delete session.antigravityProfileNativeId;
    }
    if (job) job.runtimeGeneration = generation;
    relay.runtimes.set(session.id, {
      sessionId: session.id,
      adapter,
      engine,
      nativeBindingHash,
      contextEvidenceHandle, contextEvidenceConfigured: Boolean(contextEvidenceHandle),
      webToolsGeneration, webToolsHandle,
      browserGeneration: integrations.mcpServerNames?.includes("mh_browser") ? relay.managedBrowser.state(session.id).generation || null : null,
      nativeId: job && job.nativeId,
      ...(usesAntigravityProfile ? { usesAntigravityProfile, antigravityProfileHash: agyProfile === undefined ? undefined : agyProfileHash } : {}),
      nativeHistoryFileIdentity: relay.nativeHistoryFileIdentity(job),
      piContextFingerprint,
      piCachePolicyFingerprint,
      project: session.project,
      sourceConnectionId,
      sourceConnectionRevision: modelSource && modelSource.revision || null,
      sourceExecutionTopology: modelSource && modelSource.executionTopology || null,
      lastUsedAt: new Date(relay.now()).getTime(),
      generation,
      model,
      effort,
      executionMode: effectiveExecutionMode,
      integrationFingerprint,
      codexAutoCompactTokens,
      nativeHistoryFingerprint: relay.nativeHistoryBinding(session, engine)?.sourceFingerprint || null,
      antigravityStorageRoot: antigravityStorageRoot || null,
      proxyFingerprint: proxyFingerprint || null,
    });
    if (protocol === "acp") {
      publishAcpCommands(session, engine, adapter, job?.nativeId);
      const pending = deferredModelMetadata;
      deferredModelMetadata = null;
      if (pending) observeModelMetadata(pending.metadata, pending.context);
      if (!receivedNativeModelMetadata && nativeModelResult) observeModelMetadata(nativeModelResult, {
        source: nativeId && !mediaHandoff ? (engine === "dsh" || adapter._prefersSessionResume?.() ? "session/resume" : "session/load") : "session/new", nativeId: job && job.nativeId,
        agentInfo: adapter.initializeResult && adapter.initializeResult.agentInfo,
      });
    }
    if (protocol === "codex") {
      if (!session.integrationMcpKeys) session.integrationMcpKeys = {};
      session.integrationMcpKeys[engine] = Object.keys(integrations.codexConfig || {});
    }
    if (job) {
      job.contextEvidenceHandle = contextEvidenceHandle;
      job.contextEvidenceConfigured = protocol === "pi-sdk" ? adapter.capabilities?.contextEvidenceRead === true
        : contextEvidenceHandle?.connectionStatus().attached === true;
    }
    if (protocol !== "pi-sdk") relay.assertNativeExecutionBinding(engine, nativeBindingHash);
    return adapter;
    } catch (err) {
      await abort();
      if (stopped()) return null;
      throw err;
    }
    } finally {
      creatingRuntimes.delete(session.id);
    }
  };

  const preparations = new Map();
  const sendAttempt = async function sendAttempt(sessionId, text, extra, preparation) {
    relay.assertSessionContentAvailable?.(sessionId);
    const session = relay.getSession(sessionId);
    extra = { ...extra };
    captureSubmittedDraft(session, extra, text);
    const permissionRevisionAtSend = session.permissionRevision || 0;
    const bindingSwitchSeqAtSend = session.bindingSwitchSeq || 0;
    if (extra && extraHas(extra, "expectedBindingSwitchSeq") && extra.expectedBindingSwitchSeq != null) {
      if (!Number.isSafeInteger(extra.expectedBindingSwitchSeq) || extra.expectedBindingSwitchSeq < 0) {
        throw fail(400, "expectedBindingSwitchSeq 必须是非负整数");
      }
      if (extra.expectedBindingSwitchSeq !== bindingSwitchSeqAtSend) {
        throw Object.assign(fail(409, "提交期间会话执行绑定已切换，请以当前绑定重新发送"), {
          code: "BINDING_SWITCHED_DURING_PREPARATION",
        });
      }
    }
    extra = extra && extra[SPACE_PREPARED] ? extra : prepareSpaceInput(relay, session, { ...(extra || {}), text });
    if (extraHas(extra, "text")) text = extra.text;
    const content = String(text || "").trim();
    const nativeCommand = extra && extra[NATIVE_COMMAND];
    const sshTurnBinding = !nativeCommand && ordinarySshTurn(session, extra, content)
      ? Object.hasOwn(extra, SSH_TURN_BINDING) ? extra[SSH_TURN_BINDING] : relay.sshChat.freezeTurn(sessionId)
      : null;
    relay.sshChat.assertTurn(sessionId, sshTurnBinding);
    const generated = nativeCommand || extra.command || extra.handoff || extra.workflowId ||
      extra.groupTurn?.kind === "handoff" || session.managedOrigin;
    const userFacingTextForDirectives = generated ? "" : String(extra[USER_PROMPT] ?? submittedSpaceText(extra) ?? text ?? "");
    const pluginCommand = extra.literalBody !== true && relay.resolvePluginCommand(session, extra.engine || session.engine, userFacingTextForDirectives, extra[PLUGIN_BINDING]);
    const accepted = extra[ACCEPTED_TARGETS];
    const targetText = accepted?.text ?? userFacingTextForDirectives;
    const resolvedSshTargets = !nativeCommand && !extra.command && (extra.sshHostIds != null || accepted?.hash || /[/／]ssh\b/i.test(targetText))
      ? await resolveAcceptedTargets(relay.sshWorkspace, extra.sshHostIds, targetText, accepted?.hash) : [];
    if (nativeCommand && !sameBinding(nativeCommand.binding, bindingFor(session, extra.engine, relay.runtimes.get(session.id)))) throw Object.assign(fail(409, "原生命令的会话绑定已改变"), { code: "COMMAND_BINDING_CHANGED" });
    const command = commandFrom(extra, content);
    const commandPlan = command ? extraHas(extra, COMMAND_PLAN) ? extra[COMMAND_PLAN] : freezeCommandPlan(relay, command) : null;
    // Parse only the submitted turn. Project instructions and transferred history
    // are added later and must never activate a vendor workflow on their own.
    const legacyInlineBrief = session.spaceId && extra.memberBriefHash && !extra.spaceBrief;
    const swarmTask = !legacyInlineBrief && (extra.engine || session.engine) === "antigravity"
      ? parseSwarmTask(userFacingTextForDirectives) : null;
    const swarm = swarmTask !== null;
    if (swarm && (extra.groupTurn?.kind === "broadcast" || extra.groupTurn?.addressed)) {
      throw Object.assign(fail(400, "请单独选择一位 Antigravity 成员启动蜂群"), { code: "SWARM_MEMBER_REQUIRED" });
    }
    if (swarm) validateSwarmTask(swarmTask);
    // Context assembly is allowed to surround the task. Reserve its actual
    // length in transfer planning and retain its exact position unambiguously.
    const swarmTaskMarker = swarm ? `<mh-task-${crypto.randomUUID()}>` : "";
    const baseEngineContent = commandEngineText(command, commandPlan) || (swarm ? swarmTaskMarker + swarmTask.trimEnd() : content);
    let engineContent = extra.spaceBrief ? `${extra.spaceBrief}\n\n${baseEngineContent}` : baseEngineContent;
    if ((extra.engine || session.engine) === "antigravity" && (extra.spaceBrief || legacyInlineBrief)) {
      engineContent = "【成员职责】\n" + engineContent;
    }
    if (["submitting", "unknown"].includes(session.steerDelivery?.state)) throw Object.assign(fail(409, "上一条引导的受理结果待核对，暂不能再发送"), { code: "STEER_DELIVERY_UNKNOWN", deliveryState: "unknown" });
    if (session.stopState === "unconfirmed") throw Object.assign(fail(409, "上一轮是否已经结束待核对，请先在这段对话里确认已结束再继续"), { code: "EXECUTION_UNCONFIRMED" });
    if (relay.noModelCalls) throw fail(403, "已禁用模型调用（--no-model-calls）");
    if (hasDirectSessionRun(session, relay.getJob(sessionId))) throw fail(409, "已有任务进行中");
    if (switchOperations.get(sessionId)?.status === "running") {
      throw Object.assign(fail(409, "当前对话正在切换模型，请稍后再发送"), { code: "SWITCH_IN_PROGRESS" });
    }
    const handoff = extra && extra.handoff;
    const prevEngine = session.engine;
    const engine = extra && extra.engine ? String(extra.engine).trim() : prevEngine;
    if (extra && extra.resumeNativeId && extra.resumeNativeId !== ((session.nativeIds && session.nativeIds[engine]) || (session.engine === engine ? session.nativeId : null))) throw fail(409, "续办的精确原生会话已改变，请先核对旧 attempt");
    relay.assertSessionProjectReady(session);
    await relay.healLegacyNativeHistoryBinding?.(sessionId, engine);
    relay.assertNativeHistoryWritable(session, engine);
    if (!relay._engineAllowed(engine)) throw fail(400, "请选择 Codex 或 Grok");
    const protocol = relay._protocol(engine);
    const piCachePolicy = protocol === "pi-sdk" ? resolvePiCachePolicy(extra, settingsOf(store)) : null;
    if (piCachePolicy) extra = { ...extra, [PI_CACHE_POLICY]: Object.freeze(piCachePolicy) };
    const modelToolConfigurationHash = relay.assertModelToolConfigurationBinding(extra[MODEL_TOOL_CONFIGURATION_BINDING]);
    const nativeBindingHash = protocol === "pi-sdk" ? null : relay.assertNativeExecutionBinding(engine, extra[NATIVE_EXECUTION_BINDING]);
    const model = resolveRequestedModel(store, session, engine, prevEngine, extra, handoff);
    let effort = resolveRequestedEffort(store, session, engine, prevEngine, extra, handoff, model);
    let staleEffortDropped = false;
    const executionMode = resolveRequestedMode(store, session, engine, prevEngine, extra);
    relay.assertRevertProjectAvailable?.(session.project);
    relay.managedAgents?.assertChildBinding(session, { ...session, ...extra, engine, model, effort, executionMode });
    validateSpaceExecution(relay, session, { engine, model, effort, executionMode,
      memberId: extra.memberId || null, sourceConnectionId: extraHas(extra, "sourceConnectionId") ? extra.sourceConnectionId : session.piBinding?.sourceConnectionId || session.sourceConnectionId || null,
      sourceConnectionRevision: extraHas(extra, "sourceConnectionRevision") ? extra.sourceConnectionRevision : session.piBinding?.sourceConnectionRevision || session.sourceConnectionRevision || null }, { startingTurn: !nativeCommand });
    assertEngineExecutionMode(engine, executionMode);
    // The metadata snapshot re-validates slash commands against the user's
    // text, so it needs the text even when it arrived as the second argument
    // (queued tasks call send(id, text, extra) without extra.text).
    extra = await relay.preparePiModelMetadata?.(sessionId, { ...extra, text: extraHas(extra, "text") ? extra.text : text, engine, model, executionMode }, { signal: preparation.controller.signal }) || extra;
    if (preparation.stopRequested || relay.closing) throw Object.assign(fail(409, "已在准备期间停止，未启动原生执行"), { code: "PREPARATION_CANCELLED" });
    if ((session.bindingSwitchSeq || 0) !== bindingSwitchSeqAtSend) {
      throw Object.assign(fail(409, "准备发送期间会话执行绑定已切换，请以当前绑定重新发送"), { code: "BINDING_SWITCHED_DURING_PREPARATION" });
    }
    relay.managedAgents?.assertChildBinding(session, { ...session, ...extra, engine, model, effort, executionMode });
    if (protocol === "pi-sdk" && (session.permissionRevision || 0) !== permissionRevisionAtSend) throw fail(409, "准备请求期间权限已变化，请重新发送；不会恢复旧权限");
    if (protocol !== "pi-sdk" && extra && extra.sourceConnectionId) throw fail(400, "原生引擎不使用 Pi 模型来源");
    const sourceConnectionId = protocol === "pi-sdk" ? extraHas(extra, "sourceConnectionId") ? extra.sourceConnectionId : session.piBinding && session.piBinding.sourceConnectionId || session.sourceConnectionId || null : null;
    const accountConnectionId = protocol === "pi-sdk" ? null : extra && extra.accountConnectionId || session.accountConnectionId || "local-native";
    if (accountConnectionId && accountConnectionId !== "local-native") throw fail(400, "原生引擎当前只支持本机原生账号连接");
    let sourceConnectionRevision = null;
    let piContextSnapshot = null;
    if (protocol === "pi-sdk") {
      if (extra && extra.accountConnectionId || session.engine === "pi" && session.accountConnectionId) throw fail(400, "Pi 使用模型来源连接，不支持独立账号别名");
      const source = relay.modelSources.get(sourceConnectionId);
      if (!source) throw fail(400, "请选择已配置的模型来源");
      sourceConnectionRevision = source.revision;
      const selectedModel = source.models.find((item) => item.id === model);
      if (!selectedModel) throw fail(400, "请选择该来源已配置的模型");
      // An effort this model cannot take used to be written into the session
      // first and only then fail inside the turn, so every later message failed
      // the same way. Refuse what was asked for; drop what was merely inherited
      // (another model's choice, an agent default) back to the model default.
      const effortIssue = effortProblem(selectedModel, source.api, effort, { baseUrl: source.baseUrl });
      if (effortIssue) {
        // /compact re-sends the conversation's saved effort; that is inherited too.
        if (extraHas(extra, "effort") && !nativeCommand) throw fail(400, effortIssue.message);
        effort = null; staleEffortDropped = true;
      }
      if (!engineCapabilities(protocol).executionModes.includes(executionMode)) throw fail(400, "Pi 受控工具模式不支持完全访问");
      if (extraHas(extra, "sourceConnectionRevision") && extra.sourceConnectionRevision != null && extra.sourceConnectionRevision !== source.revision) throw fail(409, "模型来源配置已改变，请重新确认任务");
      const binding = session.piBinding || session;
      if (session.nativeIds && session.nativeIds[engine] && (binding.sourceConnectionId !== sourceConnectionId || binding.sourceConnectionRevision !== source.revision || binding.model !== model || binding.project !== session.project)) throw fail(409, "Pi 会话配置已绑定，请新建承接会话");
      // Queued/old tabs may carry a stale full-access request. A bound session's
      // permission can only change through the acknowledged permission PATCH,
      // except the 2026-11-01 personal read-only -> project migration.
      const boundPiMode = session.engine === "pi" ? session.executionMode : session.piBinding?.executionMode || session.enginePrefs?.pi?.executionMode;
      const legacyPersonalReadOnlyToProject = !session.spaceId && !session.managedOrigin
        && boundPiMode === "read-only" && executionMode === "project";
      if ((session.piBinding || session.nativeIds?.pi) && executionMode !== boundPiMode && !legacyPersonalReadOnlyToProject) {
        throw fail(409, "会话权限已变化，请重新确认权限后发送；旧任务不能恢复先前的权限");
      }
      if (legacyPersonalReadOnlyToProject) {
        session.executionMode = "project";
        if (session.piBinding) session.piBinding.executionMode = "project";
        session.enginePrefs = {
          ...(session.enginePrefs || {}),
          pi: { ...(session.enginePrefs?.pi || {}), executionMode: "project" },
        };
        const livePiRuntime = relay.runtimes.get(session.id);
        if (livePiRuntime && livePiRuntime.engine === "pi" && livePiRuntime.adapter
          && typeof livePiRuntime.adapter.setExecutionMode === "function") {
          livePiRuntime.adapter.setExecutionMode({ executionMode: "project" });
          livePiRuntime.executionMode = "project";
        }
      }
      piContextSnapshot = extraHas(extra, PI_CONTEXT_SNAPSHOT) ? validatePiContextSnapshot(extra[PI_CONTEXT_SNAPSHOT])
        : resolveSessionPiContext(session, withProviderMetadata(relay.modelSources, source, selectedModel), source.api, settingsOf(store).piContextPolicy, source, store.state.tasks);
      const contextBinding = piContextSnapshot.binding;
      if (contextBinding.engine !== "pi" || contextBinding.model !== model || contextBinding.api !== (source.api || null)
        || contextBinding.sourceConnectionId !== sourceConnectionId || contextBinding.sourceConnectionRevision !== sourceConnectionRevision) throw fail(409, "Pi 上下文快照与任务模型来源不一致");
    }
    const outputStyle = resolveOutputStyle(store, engine, extra);
    const showThoughts = resolveShowThoughts(store, engine, extra);
    const shareContext = settingFlag(store, extra, "shareContext", true);
    const autoCollapse = settingFlag(store, extra, "autoCollapse", true);
    const acpWorkflow = Boolean(nativeCommand && protocol === "acp");
    const collectArtifacts = (!nativeCommand || acpWorkflow) && settingFlag(store, extra, "autoCollectArtifacts", true);
    const refIds = [];
    if (Array.isArray(extra && extra.references)) {
      for (const r of extra.references) {
        if (typeof r === "string") refIds.push(r);
        else if (r && r.id) refIds.push(r.id);
      }
    }
    const wantIds = Array.isArray(extra && extra.attachments)
      ? extra.attachments
      : (session.draftAttachments || []).map((a) => a.id);
    const seenAtt = new Set([...wantIds, ...refIds].filter(Boolean));
    preparation.attachmentIds = seenAtt;
    const attached = currentAttachments(seenAtt, sessionId);
    if (!content && !attached.length) throw fail(400, "请输入消息或添加附件");
    const groupSpace = session.spaceId && store.state.spaces ? store.state.spaces[session.spaceId] || null : null;
    const groupMemberId = (extra && typeof extra.memberId === "string" && extra.memberId) || null;
    const groupMember = groupSpace && groupMemberId
      ? (groupSpace.members || []).find((m) => m && m.id === groupMemberId) || null
      : null;
    const agyNativeId = session.nativeIds?.antigravity;
    const currentEngineNativeId = session.nativeIds?.[engine] || (session.engine === engine ? session.nativeId : null) || null;
    const recoverMedia = engine === "antigravity" && protocol === "acp" && executionMode === "full"
      && !generated && !store.state.tasks?.[extra.taskId]?.workflowId && !swarm
      && !extra.skipContextTransfer && (!extra.resumeNativeId || extra.redeliverOf)
      && !session.unverifiedRestartRecovery && !relay.nativeHistoryBinding(session, engine)
      && lastMediaFailure(session, agyNativeId, groupMemberId);
    const engineAutoDefaults = AUTO_COMPACT_ENGINES.includes(engine) ? agentDefaultOf(store, engine) : null;
    const hasConfiguredAutoCompact = Boolean(
      engineAutoDefaults && (validAutoCompactTokens(engineAutoDefaults.autoCompactTokens) || validAutoCompactRatio(engineAutoDefaults.autoCompactRatio))
    );
    const observedContextSnapshot = protocol === "acp" && hasConfiguredAutoCompact && currentEngineNativeId
      ? latestNativeContextSnapshot(session, engine, currentEngineNativeId, groupMemberId)
      : null;
    const autoCompactLimit = observedContextSnapshot
      ? resolveAutoCompactLimit(engineAutoDefaults, observedContextSnapshot.capacityTokens, engine)
      : null;
    const observedContextTokens = observedContextSnapshot ? observedContextSnapshot.usedTokens : null;
    const configuredAutoCompactTokens = autoCompactLimit ? autoCompactLimit.triggerTokens : null;
    const autoCompactTriggered = Boolean(
      !recoverMedia
      && protocol === "acp"
      && configuredAutoCompactTokens !== null
      && currentEngineNativeId
      && observedContextTokens !== null
      && observedContextTokens >= configuredAutoCompactTokens
      && !command && !nativeCommand
      && !generated && !store.state.tasks?.[extra.taskId]?.workflowId && !swarm
      && !extra.skipContextTransfer && (!extra.resumeNativeId || extra.redeliverOf)
      && !session.unverifiedRestartRecovery && !relay.nativeHistoryBinding(session, engine)
    );
    const autoCompactHeavyImages = engine === "antigravity" && countSessionHistoricalImages(session, groupMemberId) >= 4;
    const preferNativeAcpCompact = autoCompactTriggered && !autoCompactHeavyImages
      && acpSessionDeclaresCompact(relay, session, engine, currentEngineNativeId);
    const autoCompactHandoffNeeded = autoCompactTriggered && !preferNativeAcpCompact;
    const freshHandoffActive = Boolean(recoverMedia || autoCompactHandoffNeeded);
    const handoffSourceNativeId = recoverMedia ? agyNativeId : currentEngineNativeId;
    if (freshHandoffActive && groupMember && !extra.memberBriefHash) {
      // The queued request may have omitted instructions already sent to the
      // old session. Only reuse the exact brief previously delivered there.
      const previous = session.deliveredMemberBriefs?.[groupMemberId];
      if (previous?.nativeId === handoffSourceNativeId) {
        const fresh = prepareSpaceInput(relay, { ...session, deliveredMemberBriefs: {} }, { memberId: groupMemberId });
        if (fresh.memberBriefHash !== previous.hash) throw fail(409, "成员职责已变化，请核对后重新交接");
        extra.memberBriefHash = fresh.memberBriefHash;
        extra.spaceBrief = fresh.spaceBrief;
        engineContent = "【成员职责】\n" + fresh.spaceBrief + "\n\n" + engineContent;
      }
    }
    const groupMemberSnapshot = extra && extra.memberSnapshot && typeof extra.memberSnapshot === "object"
      ? JSON.parse(JSON.stringify(extra.memberSnapshot))
      : (groupMember ? {
        memberId: groupMember.id,
        name: groupMember.name,
        role: groupMember.role || "",
        color: groupMember.color,
        shape: groupMember.shape,
        engine: groupMember.engine,
      } : null);
    const groupTurn = extra && extra.groupTurn && typeof extra.groupTurn === "object"
      ? JSON.parse(JSON.stringify(extra.groupTurn))
      : null;
    const isGroupFollowUp = Boolean(groupTurn && (groupTurn.kind === "broadcast" || groupTurn.kind === "handoff"));
    if (extra?.guideContinuation && !command && !nativeCommand) {
      engineContent = buildCheckpointGuidePrompt(engineContent, extra.guideContinuation, attached.length > 0);
    }
    const liveDirPeers = !command && !nativeCommand
      ? collectLiveDirectoryActivity({
        jobs: relay.jobs,
        sessions: store.state.sessions,
        spaces: store.state.spaces,
        currentSession: session,
        splitRoundId: groupTurn?.split ? groupTurn.roundId : null,
      })
      : [];
    const groupPromptHash = !command && !nativeCommand && groupSpace && groupMember
      ? groupRosterHash(groupSpace, groupMember, groupTurn)
      : null;
    const groupPromptDelivered = Boolean(!freshHandoffActive && groupPromptHash && isGroupPromptDelivered(session, groupMember, groupPromptHash));
    const groupPrompt = !command && !nativeCommand && groupSpace && groupMember
      ? buildGroupChatPrompt(groupSpace, groupMember, groupTurn, session, store.state.artifacts, liveDirPeers, {
        compact: groupPromptDelivered,
        swarm: Boolean(swarm),
        parallelPeers: Array.isArray(extra && extra.parallelPeers) ? extra.parallelPeers : [],
      })
      : "";
    const liveDirPrompt = !groupPrompt && liveDirPeers.length ? buildLiveDirectoryPrompt(liveDirPeers) : "";
    const groupContextBlock = !command && !nativeCommand && extra && typeof extra.groupContext === "string" && extra.groupContext.trim()
      ? `【群聊近期记录（来自队友与其他轮次）】\n${extra.groupContext.trim()}`
      : "";
    const promptHeader = [groupPrompt || liveDirPrompt, groupContextBlock].filter(Boolean).join("\n\n");
    if (promptHeader) engineContent = `${promptHeader}\n\n${engineContent}`;
    if (protocol === "pi-sdk" && attached.some(a => a.kind === "image")
      && Array.isArray(relay.modelSources.get(sourceConnectionId).models.find(m => m.id === model)?.input)
      && !relay.modelSources.get(sourceConnectionId).models.find(m => m.id === model).input.includes("image")) throw fail(400, "当前模型已明确配置为仅文字输入，请核对模型来源的图片输入设置");
    if (extra?.taskId && attached.some(file => file.kind === "image")) {
      const evidence = extra[require("./image-input").IMAGE_EVIDENCE];
      relay.assertQueuedImageEvidence(sessionId, attached.filter(file => file.kind === "image").map(file => file.id), evidence);
      for (const file of attached) if (file.kind === "image") file.sha256 = evidence.images.find(image => image.id === file.id).sha256;
    }
    if (relay.noModelCalls) throw fail(403, "已禁用模型调用（--no-model-calls）");
    if (attached.some(a => a.kind === "image") && !extra?.taskId) {
      extra = await relay.prepareImageInput(sessionId, { ...extra, text: content, engine, model, effort, executionMode }, { signal: preparation.controller.signal });
    }
    const integrationSelection = {
      skillNames: integrationNames(extra && extra.skillNames, "技能选择"),
      mcpServerNames: canonicalMcpNames(integrationNames(extra && extra.mcpServerNames, "MCP 选择")),
    };
    const integrationScope = { sessionId, engine, project: session.project, sourceConnectionId, sourceConnectionRevision, accountConnectionId };
    if (!nativeCommand && [...integrationSelection.skillNames, ...integrationSelection.mcpServerNames].some(name => name.startsWith("mhcap_"))) {
      await relay.prepareCapabilityCatalog(integrationScope);
    }
    if (!nativeCommand) await relay.managedBrowser.prepare(sessionId, engine, integrationSelection);
    if (preparation.stopRequested || relay.closing) throw Object.assign(fail(409, "已在准备期间停止，未启动原生执行"), { code: "PREPARATION_CANCELLED" });
    if (switchOperations.get(sessionId)?.status === "running") {
      throw Object.assign(fail(409, "当前对话正在切换模型，请稍后再发送"), { code: "SWITCH_IN_PROGRESS" });
    }
    if ((session.bindingSwitchSeq || 0) !== bindingSwitchSeqAtSend) {
      throw Object.assign(fail(409, "准备发送期间会话执行绑定已切换，请以当前绑定重新发送"), { code: "BINDING_SWITCHED_DURING_PREPARATION" });
    }
    if ((session.bindingSwitchSeq || 0) !== bindingSwitchSeqAtSend || switchOperations.get(sessionId)?.status === "running") {
      throw Object.assign(fail(409, "准备发送期间会话执行绑定已切换，请以当前绑定重新发送"), { code: "BINDING_SWITCHED_DURING_PREPARATION" });
    }
    if (protocol === "pi-sdk" && integrationSelection.mcpServerNames.length) throw fail(400, "当前 Pi 受控执行组件尚不支持 MCP 扩展");
    if (!relay.resolveIntegrations && (integrationSelection.skillNames.length || integrationSelection.mcpServerNames.length)) throw fail(501, "当前服务不支持运行工具集成");
    const commandRuntime = nativeCommand && relay.runtimes.get(sessionId);
    const integrations = nativeCommand ? { codexInput: [], skillContext: "", codexConfig: {}, acpMcpServers: [], fingerprint: commandRuntime?.integrationFingerprint || "" } : relay.resolveIntegrations ? relay.resolveIntegrations(integrationSelection,
      pluginCommand ? { ...integrationScope, commandPluginId: pluginCommand.id } : integrationScope) : {
      ...integrationSelection, codexInput: [], skillContext: "", codexConfig: {}, acpMcpServers: [], fingerprint: "",
    };
    if (protocol === "codex" && integrations.unsupportedCodexServers && integrations.unsupportedCodexServers.length) {
      throw fail(400, "所选 MCP 包含当前 Codex 不支持的传输，请修改工具选择");
    }
    const codexConfig = nativeCommand ? {} : withDeselectedCodexServers(
      integrations.codexConfig || {},
      session.integrationMcpKeys && session.integrationMcpKeys[engine],
      // Codex requires a transport even for disabled entries. The old server
      // may have been removed or renamed since this thread last ran.
      () => ({ command: process.execPath, args: ["--version"] }),
    );
    if (nativeCommand && !sameBinding(nativeCommand.binding, bindingFor(session, engine, relay.runtimes.get(session.id)))) throw Object.assign(fail(409, "准备命令期间会话绑定已改变"), { code: "COMMAND_BINDING_CHANGED" });
    if (nativeCommand) relay.assertNativeCommandOwner(session, nativeCommand);
    if (!relay.canRunTask({ engine, executionMode, sourceConnectionId, accountConnectionId }, sessionId)) {
      // Keep the "进行中" wording: the task queue recognises it and re-queues.
      const why = relay.closing ? null
        : queueReason({ engine, executionMode, sourceConnectionId, accountConnectionId }, sessionId, store.state.settings || {}, relay.jobs.values(), store.state.sessions);
      const holder = why && why.unconfirmedSessionId && store.state.sessions[why.unconfirmedSessionId];
      if (!holder) throw fail(409, "已有任务进行中");
      throw Object.assign(fail(409, `已有任务进行中：「${String(holder.title || "未命名对话").slice(0, 40)}」的上一轮结束待核对，占着执行名额。请到那段对话里确认已结束`),
        { code: "BLOCKED_BY_UNCONFIRMED", unconfirmedSessionId: holder.id });
    }
    if (hasDirectSessionRun(session, relay.getJob(sessionId))) throw fail(409, "已有任务进行中");
    relay.assertModelToolConfigurationBinding(modelToolConfigurationHash);
    relay.assertRevertProjectAvailable?.(session.project);
    relay.assertSessionProjectReady(session);
    const resumedDefault = !nativeCommand && !model && protocol === "codex" ? codexDefaultAfterRejection(relay, session, engine) : null;
    if (resumedDefault) validateSpaceExecution(relay, session, { engine, model: resumedDefault, executionMode, memberId: extra.memberId || null });
    const mediaHandoff = recoverMedia ? nativeHandoffCapsule(session, engine, agyNativeId, groupMemberId, shareContext) : null;
    const autoCompactHandoff = autoCompactHandoffNeeded
      ? nativeHandoffCapsule(session, engine, currentEngineNativeId, groupMemberId, shareContext, "auto_compact_threshold")
      : null;
    const autoCompactMeta = autoCompactTriggered ? {
      mode: preferNativeAcpCompact ? "native-compact" : "slim-handoff",
      observedTokens: observedContextTokens,
      thresholdTokens: configuredAutoCompactTokens,
      ratio: autoCompactLimit?.ratio ?? null,
      previousNativeId: currentEngineNativeId,
    } : null;
    const admissionSnapshot = JSON.parse(JSON.stringify(session));
    // Consumption replaces this array. Preserve the original entry identities
    // on rollback for any concurrent steer from the same group composer.
    admissionSnapshot.draftAttachments = session.draftAttachments;
    if (protocol === "pi-sdk") rememberSessionPiContext(session, piContextSnapshot);
    session.engine = engine;
    session.sourceConnectionId = sourceConnectionId;
    session.sourceConnectionRevision = sourceConnectionRevision;
    session.accountConnectionId = accountConnectionId;
    if (protocol === "pi-sdk") {
      session.piBinding = { sourceConnectionId, sourceConnectionRevision, model, executionMode, project: session.project };
    }
    session.nativeId = (session.nativeIds && session.nativeIds[engine]) || null;
    if (!session.enginePrefs || typeof session.enginePrefs !== "object") session.enginePrefs = {};
    if (extraHas(extra, "model")) {
      session.enginePrefs[engine] = { ...(session.enginePrefs[engine] || {}), model: extra.model || null };
      session.model = extra.model || null;
    } else {
      const prefs = session.enginePrefs[engine] || {};
      session.model = model || prefs.model || null;
    }
    if (extraHas(extra, "effort") && !staleEffortDropped) {
      session.enginePrefs[engine] = { ...(session.enginePrefs[engine] || {}), effort: extra.effort || null };
      session.effort = extra.effort || null;
    } else if (staleEffortDropped) {
      if (session.enginePrefs[engine] && session.enginePrefs[engine].effort) session.enginePrefs[engine] = { ...session.enginePrefs[engine], effort: null };
      session.effort = null;
    } else {
      const prefs = session.enginePrefs[engine] || {};
      session.effort = effort || prefs.effort || null;
    }
    if (extraHas(extra, "executionMode")) {
      session.enginePrefs[engine] = { ...(session.enginePrefs[engine] || {}), executionMode };
    }
    session.executionMode = executionMode;
    const pinnedMid = groupMemberId || (session.spaceId && session.memberId) || null;
    if (session.spaceId && pinnedMid) {
      pinSessionMemberModel(relay, session, pinnedMid, {
        model: session.model,
        effort: session.effort,
        sourceConnectionId: session.sourceConnectionId,
        sourceConnectionRevision: session.sourceConnectionRevision,
      }, engine);
    }

    const publicAtt = attached.map(publicAttachment);
    const queuedHandoff = handoff && handoff.handoffMessageId
      ? session.messages.find((m) => m.id === handoff.handoffMessageId && m.role === "handoff")
      : null;
    const createdAt = relay.now();
    const displayContent = stripSpaceBrief(relay, session, content, groupMemberId);
    let groupUser = groupMemberId && session.groupParentMemberId === groupMemberId &&
      (groupTurn?.kind === "initial" || groupTurn?.kind === "broadcast") && groupTurn.roundId && groupTurn.triggerUserMessageId
      ? session.messages.find(m => m.role === "user" && m.id === groupTurn.triggerUserMessageId && m.groupRoundId === groupTurn.roundId)
      : null;
    if (groupTurn?.kind === "handoff" && extra?.taskId && groupMemberId && session.groupParentMemberId === groupMemberId) {
      groupUser = session.messages.findLast(m => m.role === "user" && m.kind === "group_turn" && m.taskId === extra.taskId
        && m.groupTurn?.roundId === groupTurn.roundId && m.groupTurn.targetMemberId === groupMemberId);
    }
    const userMsg = groupUser || queuedHandoff || (handoff
      ? {
        id: newId("m"),
        role: "handoff",
        kind: "handoff",
        fromEngine: handoff.fromEngine,
        toEngine: handoff.toEngine,
        sourceMessageId: handoff.sourceMessageId,
        text: content,
        status: "completed",
        error: "",
        attachments: publicAtt,
      }
      : {
        id: newId("m"),
        role: "user",
        text: content,
        ...(displayContent && displayContent !== content ? { cleanText: displayContent } : {}),
        ...(command ? { command } : {}),
        ...(nativeCommand ? { kind: acpWorkflow ? "native_workflow" : "native_command", nativeCommand: nativeCommand.name } : {}),
        ...(!nativeCommand && isGroupFollowUp ? { kind: "group_turn" } : {}),
        ...(groupTurn ? { groupTurn } : {}),
        ...(extra?.guideContinuation ? { guideContinuation: { mode: "checkpoint", pausedTaskId: extra.guideContinuation.pausedTaskId || null } } : {}),
        status: "completed",
        error: "",
        tools: [],
        approvals: [],
        attachments: publicAtt,
      });
    if (!queuedHandoff && !groupUser) userMsg.createdAt = createdAt;
    const taskId = extra && extra.taskId ? extra.taskId : null;
    const acceptedTask = taskId && store.state.tasks[taskId];
    // SSE can deliver this message before the enqueue HTTP receipt reaches the
    // client. Correlate by accepted identity, never by matching user text.
    if (!groupUser && userMsg.role === "user" && acceptedTask?.sessionId === session.id) {
      userMsg.taskId = taskId;
      const clientRequestId = acceptedTask.input?.clientRequestId;
      if (typeof clientRequestId === "string" && clientRequestId.length > 0 && clientRequestId.length <= 256 && !/[\x00-\x1f\x7f]/.test(clientRequestId)) userMsg.clientRequestId = clientRequestId;
    }
    const agentMsg = {
      id: newId("m"),
      role: "agent",
      ...(nativeCommand ? { kind: acpWorkflow ? "native_workflow" : "native_command", nativeCommand: nativeCommand.name } : {}),
      ...(!taskId && (integrationSelection.skillNames.length || integrationSelection.mcpServerNames.length)
        ? { selectedCapabilities: integrationSelection } : {}),
      createdAt,
      startedAt: (extra && extra.startedAt) || (taskId && store.state.tasks[taskId] && store.state.tasks[taskId].startedAt) || createdAt,
      engine,
      protocol,
      ...(groupMemberId ? { memberId: groupMemberId } : {}),
      ...(groupMemberSnapshot ? { memberSnapshot: groupMemberSnapshot } : {}),
      ...(groupTurn ? { groupTurn } : {}),
      project: session.project,
      nativeId: (session.nativeIds && session.nativeIds[engine]) || session.nativeId || null,
      requestedModel: model,
      requestedEffort: effort,
      confirmedModel: null,
      confirmedEffort: null,
      model: null,
      effort: null,
      executionMode,
      outputStyle,
      showThoughts,
      usage: null,
      ...(piContextSnapshot ? { piContextSnapshot } : {}),
      taskId,
      deliveryState: "preparing",
      text: "",
      status: "streaming",
      error: "",
      errorCode: null,
      errorAction: null,
      tools: [],
      approvals: [],
      turnId: null,
      execution: { thoughts: [], plan: null, items: [], turnDiff: "", counts: { tools: 0, reads: 0, files: 0 } },
      executionSummary: "进行中",
      processOpen: true,
      processCollapsedOnce: false,
    };
    if (handoff) agentMsg.handoff = {
      fromEngine: handoff.fromEngine, toEngine: handoff.toEngine,
      handoffMessageId: userMsg.id,
    };
    const job = {
      sessionId: session.id,
      sshTurnBinding,
      adapter: null,
      engine,
      protocol,
      memberId: groupMemberId,
      nativeBindingHash,
      modelToolConfigurationHash,
      sourceConnectionId,
      sourceConnectionRevision,
      accountConnectionId,
      piContextSnapshot,
      piCachePolicy,
      model: resumedDefault || model,
      effort,
      executionMode,
      project: session.project,
      startedAt: agentMsg.startedAt,
      confirmedModel: null,
      confirmedEffort: null,
      taskId,
      agentMsgId: agentMsg.id,
      userMessageId: userMsg.id,
      imageAttachmentIds: attached.filter(file => file.kind === "image").map(file => file.id),
      nativeId: (session.nativeIds && session.nativeIds[engine]) || session.nativeId || null,
      turnId: null,
      events: [],
      acpPriorReplay: protocol === "acp" ? collectPriorAcpReplayGuard(session, engine, (session.nativeIds && session.nativeIds[engine]) || session.nativeId || null) : null,
      acpReplayDetected: false,
      mediaHandoff,
      autoCompactHandoff,
      autoCompactMeta,
      pendingApprovals: new Map(),
      pendingUserInputs: new Map(),
      userInputRequestIds: new Set(),
      pendingInteractionRequests: new Map(),
      interactionRequestIds: new Set(),
      integrations,
      codexConfig,
      stopRequested: false,
      ranTurn: false,
      ...(nativeCommand ? { nativeCommand } : {}),
      // Freeze this setting per dispatched task. Changing preferences never kills a running turn.
      turnTimeoutMs: protocol === "pi-sdk" ? (settingsOf(store).piTurnTimeoutMs ?? 0) : RUNTIME_LIMITS.turnTimeoutMs,
      consumeEvents: false,
    };
    relay.jobs.set(session.id, job);
    // The native job now owns cancellation. Release the preparation token
    // before terminal emits can wake this session's next queued task.
    if (preparations.get(sessionId) === preparation) preparations.delete(sessionId);
    if (!queuedHandoff && !groupUser) session.messages.push(userMsg);
    session.messages.push(agentMsg);
    if (groupTurn && groupTurn.kind === "initial" && session.groupChat && session.groupChat.roundId === groupTurn.roundId) {
      session.groupChat.triggerUserMessageId = userMsg.id;
    }
    const cursorOpts = groupMemberId ? { memberId: groupMemberId } : null;
    if (handoff) applyCursor(session, engine, userMsg.id, cursorOpts);
    if (!nativeCommand && !handoff && !isGroupFollowUp && !session.originalTask) session.originalTask = displayContent || content;
    if (!nativeCommand && !handoff && !isGroupFollowUp && session.title === "新会话") session.title = titleFrom(displayContent || (attached[0] && attached[0].name) || "");
    session.busy = true;
    if (!extra.keepDraft) consumeSubmittedDraft(session, extra, seenAtt);
    const draftAfterAdmission = session.draftAttachments;
    session.stopState = null;
    session.stopError = null;
    relay.touchSession(session, { activity: true });
    try { saveJobBinding(session, job); }
    catch (error) {
      // No native process, tool or turn has started. Failed durable acceptance
      // must not leave a busy job or a fabricated streaming reply in memory.
      if (relay.jobs.get(session.id) === job) relay.jobs.delete(session.id);
      for (const key of Object.keys(session)) if (!Object.hasOwn(admissionSnapshot, key)) delete session[key];
      Object.assign(session, admissionSnapshot);
      relay.emitSession(session);
      throw error;
    }
    relay.emitSession(session, { changedMessageIds: queuedHandoff || groupUser ? [agentMsg.id] : [userMsg.id, agentMsg.id] });

    const turnChangedIds = new Set([agentMsg.id]);
    const turnFieldDeltas = new Map();
    const trackDelivered = (engineId, messages, cOpts) => {
      const before = [];
      for (const m of messages || []) {
        if (m && typeof m.id === "string") {
          before.push([m, Array.isArray(m.deliveredEngines) ? m.deliveredEngines.length : -1]);
        }
      }
      markDelivered(session, engineId, messages, cOpts);
      for (const [m, prevLen] of before) {
        const nextLen = Array.isArray(m.deliveredEngines) ? m.deliveredEngines.length : -1;
        if (nextLen !== prevLen) {
          turnChangedIds.add(m.id);
          if (m.id !== agentMsg.id && m.id !== userMsg.id) {
            let fields = turnFieldDeltas.get(m.id);
            if (!fields) { fields = new Set(); turnFieldDeltas.set(m.id, fields); }
            fields.add("deliveredEngines");
          }
        }
      }
    };

    let outcome = { explicit: false };
    let beforeResult; // undefined = not attempted, null = hook returned no baseline
    let beforePromise = null;
    let beforeOverlapTimer = null;
    async function captureBefore() {
      try { return (await relay.beforeTurn(session, agentMsg, extra)) ?? null; }
      catch (err) {
        return { project: job.project, mode: job.executionMode, baseline: null,
          error: "轮前基线扫描失败：" + redactString(String(err?.message || err)).slice(0, 300) };
      }
    }
    let phaseTimer;
    function showPreparation(phase) {
      // Fast transitions need neither an extra revision nor a transient label.
      clearTimeout(phaseTimer);
      phaseTimer = setTimeout(() => {
        if (job.stopRequested || job.ranTurn || job.finalizing || relay.getJob(session.id) !== job
          || agentMsg.deliveryState !== "preparing") return;
        agentMsg.preparationPhase = phase;
        relay.touchSession(session);
        relay.emitSessionSoon(session, agentMsg.id);
      }, 300);
      phaseTimer.unref?.();
    }
    if (job.protocol === "codex") {
      const windowMs = opts.codexConnectTimeoutMs ?? 90_000;
      const resumeWindowMs = opts.codexConnectTimeoutMs ?? LIVE_LIMITS.resumeTimeoutMs;
      let deadline = performance.now() + windowMs;
      job.connectStep = async (phase, start, disposeLate) => {
        const timeout = () => Object.assign(fail(504, phase + "超时，消息未发出，请重试"), { code: "ETIMEDOUT" });
        // Recalculate before each RPC, including a warm thread/read fallback.
        // Zero disables the transport timer, so reject an expired window here.
        const remainingMs = () => {
          if (job.stopRequested || relay.closing) throw fail(409, "已取消连接");
          const ms = Math.ceil(deadline - performance.now());
          if (ms <= 0) { job.connectCancelled = true; throw timeout(); }
          return ms;
        };
        const remaining = remainingMs();
        showPreparation(phase);
        let timer;
        const cancelled = new Promise((_, reject) => {
          job.cancelConnect = () => reject(fail(409, "已取消连接"));
          timer = setTimeout(() => reject(timeout()), remaining);
        });
        const work = Promise.resolve().then(() => start(remainingMs));
        try {
          return await Promise.race([work, cancelled]);
        } catch (error) {
          job.connectCancelled = true;
          if (disposeLate) work.then(disposeLate, () => {}).catch(() => relay.recordRuntimeWarning(session.id, "LATE_ADAPTER_CLOSE_FAILED"));
          throw error;
        } finally {
          clearTimeout(timer);
          clearTimeout(phaseTimer);
          job.cancelConnect = null;
        }
      };
      job.connectStep.beginThread = resuming => { deadline = performance.now() + (resuming ? resumeWindowMs : windowMs); };
    }
    const existingRuntime = relay.runtimes.get(session.id);
    const overlapWarmCheck = existingRuntime && (engine === "codex" || engine === "antigravity")
      && existingRuntime.engine === engine && existingRuntime.nativeId === job.nativeId
      && existingRuntime.project === job.project && existingRuntime.executionMode === job.executionMode
      && !session.unverifiedRestartRecovery && !job.mediaHandoff && !command;
    const shouldOverlapBeforeTurn = collectArtifacts
      && !nativeCommand
      && job.protocol !== "pi-sdk"
      && (!existingRuntime || overlapWarmCheck)
      && !(extra && Object.prototype.hasOwnProperty.call(extra, "_artifactHookBefore"))
      && typeof relay.beforeTurn === "function";
    if (shouldOverlapBeforeTurn) {
      // Warm turns can still wait on proxy or history checks. Let quick
      // checks finish normally, otherwise overlap the same baseline work.
      // Both paths join the snapshot before dispatch, including on stop.
      beforeOverlapTimer = setTimeout(() => {
        beforeOverlapTimer = null;
        if (job.stopRequested || relay.closing || relay.getJob(sessionId) !== job) return;
        beforePromise = captureBefore();
      }, overlapWarmCheck ? 20 : 350);
      if (typeof beforeOverlapTimer.unref === "function") beforeOverlapTimer.unref();
    }
    try {
      if (engine === "antigravity" && job.protocol === "acp" && !nativeCommand && !command) {
        job.antigravityProfile = await relay.systemPrompts.render(engine, job.project);
      }
      if (engine === "antigravity" && job.protocol === "acp") {
        job.showPreparation = showPreparation;
        showPreparation("检查连接设置");
      }
      const adapter = await relay._ensureAdapter(session, job);
      if (job.connectStep || job.showPreparation) {
        job.connectStep = null;
        showPreparation("准备项目上下文");
      }
      if (beforeOverlapTimer) { clearTimeout(beforeOverlapTimer); beforeOverlapTimer = null; }
      if (beforePromise) { beforeResult = await beforePromise; beforePromise = null; }
      if (relay.getJob(sessionId) !== job) return session;
      job.adapter = adapter || null;
      const adapterPid = adapter?.pid || adapter?.child?.pid || adapter?.proc?.pid || adapter?.client?.proc?.pid || null;
      if (Number.isSafeInteger(adapterPid) && adapterPid > 0) {
        job.pid = adapterPid;
        const liveTask = job.taskId && store.state.tasks ? store.state.tasks[job.taskId] : null;
        if (liveTask && liveTask.sessionId === session.id) liveTask.pid = adapterPid;
      }
      job.nativeId = job.nativeId || (session.nativeIds && session.nativeIds[job.engine]) || session.nativeId;
      agentMsg.nativeId = job.nativeId;
      agentMsg.engine = job.engine;
      if (adapter && engine === "antigravity" && job.protocol === "acp" && nativeCommand?.name === "swarm") {
        await waitForAcpCommandCatalog(session, engine, adapter, job, { allowRefresh: true });
      }
      if (!adapter || job.stopRequested || relay.closing) {
        agentMsg.status = "interrupted";
        session.stopState = null;
        session.stopError = null;
        outcome = { explicit: true };
      } else {
        if (nativeCommand) {
          if (collectArtifacts && typeof relay.beforeTurn === "function") {
            beforeResult = await relay.beforeTurn(session, agentMsg, extra);
            if (job.stopRequested || relay.closing) {
              agentMsg.status = "interrupted";
              outcome = { explicit: true };
              return session;
            }
          }
          relay.assertPersistenceWritable();
          relay.assertRevertProjectAvailable?.(job.project);
          relay.assertSessionProjectReady(session);
          relay.assertModelToolConfigurationBinding(job.modelToolConfigurationHash);
          if (job.protocol !== "pi-sdk") relay.assertNativeExecutionBinding(engine, job.nativeBindingHash);
          if (engine === "antigravity" && !sameBinding(nativeCommand.binding, bindingFor(session, engine, relay.runtimes.get(session.id)))) {
            throw Object.assign(fail(409, "恢复后的 Antigravity 模型或强度已改变，请重新选择命令"), { code: "COMMAND_BINDING_CHANGED" });
          }
          relay.assertNativeCommandOwner(session, nativeCommand);
          if (typeof adapter.executeCommand !== "function") throw Object.assign(fail(501, "当前适配器不支持此原生命令"), { code: "COMMAND_UNSUPPORTED" });
          if (acpWorkflow) {
            const liveCommands = adapter.listCommands?.(job.nativeId);
            if (engine === "antigravity" && nativeCommand.name === "swarm" && liveCommands == null) {
              throw Object.assign(fail(504, "等待 Antigravity 会话返回命令目录超时（尚未收到 /swarm 声明），本轮未发送，请重试"), {
                code: "COMMAND_CATALOG_TIMEOUT",
                errorInfo: { category: "timeout", retryable: true, executionEnded: true },
              });
            }
            if (!liveCommands?.some(item => item.name === nativeCommand.name)) {
              throw Object.assign(fail(501, "当前会话已撤销此命令或尚未确认支持"), { code: "COMMAND_UNSUPPORTED" });
            }
          }
          job.abortInitializing = null;
          if (job.protocol === "codex" && nativeCommand.name === "goal") {
            // Goal RPCs return a thread record, without opening an inference turn.
            // A missing acknowledgement must not reserve the session for a turn/completed event.
            agentMsg.deliveryState = "unknown";
            const result = await adapter.executeCommand({ name: "goal", argument: nativeCommand.argument, nativeId: job.nativeId });
            if (!result?.confirmed || result.status !== "completed" || typeof result.text !== "string" || !result.text) {
              throw Object.assign(fail(502, "未收到 Codex 线程目标回执"), { code: "COMMAND_UNCONFIRMED" });
            }
            agentMsg.deliveryState = "completed";
            agentMsg.status = "completed";
            agentMsg.executionEnded = true;
            if (!job.closed) job.settledBeforeClose = true;
            agentMsg.text = result.text;
            outcome = { explicit: true };
            return session;
          }
          job.consumeEvents = true;
          const nativeRun = { engine: job.engine, protocol: job.protocol, nativeId: job.nativeId, turnId: null, attemptId: job.agentMsgId };
          const commandSent = () => {
            if (job.ranTurn || relay.getJob(sessionId) !== job) return;
            job.ranTurn = true;
            agentMsg.nativeRun = nativeRun;
            agentMsg.deliveryState = "accepted";
            const task = job.taskId && store.state.tasks[job.taskId];
            if (task?.sessionId === session.id) task.deliveryState = "accepted";
            relay.touchSession(session);
            relay.saveSoon();
            relay.emitSessionSoon(session, agentMsg.id, { now: true });
          };
          if (!acpWorkflow) {
            job.ranTurn = true;
            agentMsg.nativeRun = nativeRun;
          }
          const result = await adapter.executeCommand({ name: nativeCommand.name, argument: nativeCommand.argument, nativeId: job.nativeId, attemptId: job.agentMsgId, timeoutMs: RUNTIME_LIMITS.turnTimeoutMs,
            ...(acpWorkflow ? { onSent: commandSent } : {}),
            onTurn: ({ nativeId, turnId }) => {
              if (relay.getJob(sessionId) !== job || nativeId !== job.nativeId || typeof turnId !== "string" || !turnId) return;
              job.turnId = turnId;
              agentMsg.turnId = turnId;
              agentMsg.nativeRun.turnId = turnId;
              job.awaitingStopTurn?.(turnId);
            } });
          if (job.quitSettled) return session;
          if (job.protocol === "acp" && result?.acpTurn) {
            const turn = result.acpTurn;
            if (!job.ranTurn && turn.stopReason) commandSent();
            outcome = applyTurnOutcome(agentMsg, turn);
            agentMsg.executionEnded = turnExecutionEnded(turn) ? true : null;
            if (!job.closed && agentMsg.executionEnded === true) job.settledBeforeClose = true;
            if (nativeCommand.name === "compact" && agentMsg.executionEnded && agentMsg.status === "completed") {
              session.nativeCompactSeq = (session.nativeCompactSeq || 0) + 1;
              job.compactRecorded = true;
            }
            agentMsg.text = turn.text || agentMsg.text || (agentMsg.status === "completed" ? "/" + nativeCommand.name + " 已完成" : "");
            if (turn.errorInfo) agentMsg.errorInfo = normalizeErrorInfo(turn.errorInfo, { executionEnded: agentMsg.executionEnded });
            agentMsg.confirmedModel = pickNativeModel(adapter) || null;
            agentMsg.confirmedEffort = pickNativeEffort(adapter) || null;
            agentMsg.model = agentMsg.confirmedModel;
            agentMsg.effort = agentMsg.confirmedEffort;
            agentMsg.usage = usageFromNative(turn, job.events, { nativeId: job.nativeId, sessionId: job.nativeId, engine, protocol: job.protocol });
            trackDelivered(engine, [userMsg, agentMsg], cursorOpts);
            return session;
          }
          if (!result || result.confirmed !== true || !["completed", "failed", "interrupted"].includes(result.status)) throw Object.assign(fail(502, "未收到原生命令明确终态"), { code: "COMMAND_UNCONFIRMED" });
          agentMsg.status = result.status; agentMsg.executionEnded = true;
          if (!job.closed) job.settledBeforeClose = true;
          agentMsg.confirmedModel = job.confirmedModel || pickNativeModel(adapter) || null; agentMsg.model = agentMsg.confirmedModel;
          if (agentMsg.confirmedModel) agentMsg.resolvedModel = { model: agentMsg.confirmedModel, source: "engine-reported", at: relay.now() };
          agentMsg.confirmedEffort = job.confirmedEffort || pickNativeEffort(adapter) || null; agentMsg.effort = agentMsg.confirmedEffort;
          agentMsg.text = result.status === "completed" ? "原生上下文压缩已完成" : result.status === "interrupted" ? "原生上下文压缩已中断" : "原生上下文压缩失败";
          if (result.status === "completed" && nativeCommand.name === "compact") {
            session.nativeCompactSeq = (session.nativeCompactSeq || 0) + 1;
            job.compactRecorded = true;
          }
          agentMsg.usage = usageFromNative({ usage: adapter._usage, usageComplete: !adapter._usageIncomplete }, job.events, { nativeId: job.nativeId, threadId: job.nativeId, sessionId: job.nativeId, turnId: job.turnId, engine: job.engine, protocol: job.protocol });
          outcome = { explicit: true };
          return session;
        }
        if (job.model) {
          if (typeof adapter.setModel === "function") {
            const alreadyActive = job.protocol === "acp"
              && typeof adapter.isModelActive === "function"
              && adapter.isModelActive(job.model);
            if (!alreadyActive) {
              await adapter.setModel({ sessionId: job.nativeId, threadId: job.nativeId, model: job.model });
            }
            const liveRt = relay.runtimes.get(session.id);
            if (liveRt && liveRt.adapter === adapter) {
              liveRt.model = job.model;
              if (job.protocol === "acp") adapter.preferredModel = job.model;
            }
            job.confirmedModel = pickNativeModel(adapter) || job.confirmedModel;
          } else if (job.protocol !== "codex" && job.protocol !== "pi-sdk") {
            throw fail(400, "当前接入不支持选择模型");
          }
        }
        if (job.effort || job.protocol === "pi-sdk") {
          if (typeof adapter.setEffort === "function") {
            // ACP new/load can negotiate the requested effort during the
            // handshake. Repeating this RPC can trigger a second native load.
            const alreadyActive = job.protocol === "acp" && job.nativeId && adapter.sessionId === job.nativeId
              && adapter.currentEffort === job.effort && (!job.model || adapter.isModelActive?.(job.model));
            if (!alreadyActive) await adapter.setEffort({ sessionId: job.nativeId, threadId: job.nativeId, effort: job.effort });
            const liveRt = relay.runtimes.get(session.id);
            if (liveRt && liveRt.adapter === adapter) {
              liveRt.effort = job.effort;
              if (job.protocol === "acp") adapter.preferredEffort = job.effort;
            }
            job.confirmedEffort = pickNativeEffort(adapter) || job.confirmedEffort;
          }
        }
        if (job.autoCompactMeta?.mode === "native-compact" && job.protocol === "acp" && job.nativeId && !job.stopRequested && !relay.closing) {
          const detailPrefix = `上下文已达 ${formatCompactTokenCount(job.autoCompactMeta.observedTokens)} tokens（阈值 ${formatAutoCompactThresholdLabel(job.autoCompactMeta)}）`;
          let nativeCompactOk = false;
          try { await adapter.waitForCommandCatalog?.(job.nativeId); } catch (_) {}
          if (typeof adapter.executeCommand === "function" && adapter.listCommands?.(job.nativeId)?.some(item => item && item.name === "compact")) {
            try {
              const compactRes = await adapter.executeCommand({
                name: "compact",
                nativeId: job.nativeId,
                attemptId: `${job.agentMsgId}:autocompact`,
                timeoutMs: Math.min(job.turnTimeoutMs || RUNTIME_LIMITS.turnTimeoutMs, 180_000),
              });
              if (compactRes?.acpTurn && !["cancelled", "interrupted", "error", "timeout"].includes(compactRes.acpTurn.stopReason)) {
                nativeCompactOk = true;
                session.nativeCompactSeq = (session.nativeCompactSeq || 0) + 1;
                job.autoCompactionApplied = {
                  mode: "native-compact",
                  status: "completed",
                  nativeId: job.nativeId,
                  observedTokens: job.autoCompactMeta.observedTokens,
                  thresholdTokens: job.autoCompactMeta.thresholdTokens,
                };
                agentMsg.autoCompaction = { ...job.autoCompactionApplied };
                job.events.push({
                  type: "notification",
                  method: "mh/context_compaction",
                  params: {
                    sessionId: job.nativeId,
                    id: "mh_autocompact_1",
                    title: "自动压缩上下文",
                    summary: "上下文",
                    status: "completed",
                    detail: `${detailPrefix}，发送前已通过原生 /compact 压缩`,
                  },
                });
              }
            } catch (_) {
              nativeCompactOk = false;
            }
          }
          if (!nativeCompactOk && !job.stopRequested && !relay.closing) {
            const fallbackCapsule = nativeHandoffCapsule(session, engine, job.nativeId, groupMemberId, shareContext, "auto_compact_threshold");
            const acpSessionTimeout = engine === "antigravity" ? ANTIGRAVITY_RPC_TIMEOUT_MS : undefined;
            const created = await adapter.sessionNew({
              cwd: session.project,
              ...(engine === "dsh" ? {} : { yoloMode: executionMode === "full" }),
              mcpServers: integrations.acpMcpServers || [],
              ...(typeof adapter.sessionSystemProfile === "string" ? { antigravitySystemProfile: adapter.sessionSystemProfile } : {}),
            }, acpSessionTimeout);
            const createdId = created && created.sessionId;
            if (createdId && typeof createdId === "string" && createdId !== job.nativeId && !isForbiddenNativeId(createdId)
              && relay.getJob(session.id) === job) {
              commitNativeHandoff(session, fallbackCapsule, createdId, job);
              job.nativeId = createdId;
              job.acpPriorReplay = null;
              if (job.usesAntigravityProfile && typeof adapter.sessionSystemProfile === "string") session.antigravityProfileNativeId = createdId;
              const liveRt = relay.runtimes.get(session.id);
              if (liveRt && liveRt.adapter === adapter) liveRt.nativeId = createdId;
              if (job.model && typeof adapter.setModel === "function") {
                try { await adapter.setModel({ sessionId: createdId, threadId: createdId, model: job.model }); } catch (_) {}
              }
              if (job.effort && typeof adapter.setEffort === "function") {
                try { await adapter.setEffort({ sessionId: createdId, threadId: createdId, effort: job.effort }); } catch (_) {}
              }
              job.autoCompactionApplied = {
                mode: "slim-handoff",
                status: "completed",
                nativeId: createdId,
                previousNativeId: job.autoCompactMeta.previousNativeId,
                observedTokens: job.autoCompactMeta.observedTokens,
                thresholdTokens: job.autoCompactMeta.thresholdTokens,
              };
            }
          }
        }
        if (job.autoCompactionApplied?.mode === "slim-handoff" && !agentMsg.autoCompaction) {
          agentMsg.autoCompaction = { ...job.autoCompactionApplied };
          job.events.push({
            type: "notification",
            method: "mh/context_compaction",
            params: {
              sessionId: job.nativeId,
              id: "mh_autocompact_1",
              title: "自动压缩交接",
              summary: "上下文",
              status: "completed",
              detail: `原上下文 ${formatCompactTokenCount(job.autoCompactionApplied.observedTokens)} tokens 达到设定阈值 ${formatAutoCompactThresholdLabel(job.autoCompactionApplied)}，已自动开启轻量原生会话并保留文字摘要`,
            },
          });
        }
        if (agentMsg.autoCompaction) {
          relay._fillExecution(agentMsg, job.engine, job.events, { threadId: job.nativeId, sessionId: job.nativeId, turnId: job.turnId, ownerSessionId: job.sessionId, taskId: job.taskId });
        }
        const allowImage = job.engine !== "dsh" && engineAllowsImage(job.protocol, adapter);
        if (!allowImage && attached.some((a) => a.kind === "image")) {
          throw fail(400, job.engine === "grok"
            ? "当前 Agent（Grok）不支持图片，请改用文本附件或 Codex"
            : "当前 Agent 不支持图片，请改用文本附件");
        }
        validateImageFiles(attached);
        const attachedImages = attached.filter(f => f && f.kind === "image");
        const attachedIds = new Set(attached.map(f => f?.id).filter(Boolean));
        let attachedImageBytes = 0;
        for (const img of attachedImages) {
          const rec = files?.get(img.id);
          if (Number.isSafeInteger(rec?.bytes)) attachedImageBytes += rec.bytes;
          else if (img.absPath) { try { attachedImageBytes += (await fs.promises.stat(img.absPath)).size; } catch (_) {} }
        }
        const remainingImageCount = Math.max(0, MAX_IMAGE_COUNT - attachedImages.length);
        const remainingImageBytes = Math.max(0, MAX_IMAGE_TOTAL - attachedImageBytes);
        let promptText = engineContent;
        let nativeFiles = attached;
        let transferPlan = { included: [], omitted: 0, lastIncludedId: null, truncated: false };
        const contextReceiver = job.nativeId ? crypto.createHash("sha256")
          .update(JSON.stringify([job.engine, job.nativeId, job.nativeBindingHash, job.sourceConnectionId, job.accountConnectionId,
            job.protocol === "pi-sdk" ? [job.sourceConnectionRevision, job.model] : null]))
          .digest("hex") : null;
        if (!handoff && !(extra && extra.skipContextTransfer)) {
          let unseen = unseenMessages(session, job.engine, userMsg.id, { shareContext, ...(cursorOpts || {}) });
          // Redelivery of a request whose earlier attempt never reached the engine:
          // that attempt's own user message is this same request, not earlier context.
          if (extra && extra.redeliverOf) {
            const at = session.messages.findIndex(m => m && m.role === "agent" && m.taskId === extra.redeliverOf);
            const earlier = at > 0 ? session.messages[at - 1] : null;
            if (earlier && earlier.role === "user") unseen = unseen.filter(m => m !== earlier);
          }
          // What a team produced in its members' own conversations is not in this
          // transcript; without it a follow-up here knows nothing of the team's work.
          if (shareContext && typeof relay.teamResultsFor === "function") {
            unseen = mergeByTime(unseen, relay.teamResultsFor(session, contextReceiver, extra));
          }
          const pending = session.pendingHandoffCapsule;
          let handoffCapsule = pending?.textOnlyHistory && (pending.toBinding?.engine !== engine
            || (pending.memberId && pending.memberId !== job.memberId)) ? null : pending;
          if (handoffCapsule?.relocatedSourceId) handoffCapsule = await relay.withRelocatedHistory(session, handoffCapsule);
          const historyImages = allowImage && !handoffCapsule?.textOnlyHistory
            && !["media_budget_recovery", "native_media_budget_recovery", "auto_compact_threshold"].includes(handoffCapsule?.reason);
          const history = collectHistoryFiles(unseen, files, historyImages, {
            metadataOnly: true,
            maxImages: remainingImageCount,
            maxImageBytes: remainingImageBytes,
            excludeIds: attachedIds,
          });
          const baseMaxChars = settingsOf(store).contextMaxChars || DEFAULT_MAX_CHARS;
          const maxChars = handoffCapsule?.reason === "auto_compact_threshold"
            ? Math.min(baseMaxChars, Math.max(8000, Math.min(24000, job.autoCompactMeta?.thresholdTokens || 24000)))
            : baseMaxChars;
          const workspaceDelta = computeWorkspaceDeltaForEngine(session, job.engine, {
            artifactsMap: store.state.artifacts,
            nativeId: job.nativeId,
            beforeMessageId: userMsg.id,
            memberId: job.memberId || null,
          });
          transferPlan = planTransfer({
            engine: job.engine,
            memberId: job.memberId || null,
            currentText: engineContent,
            unseen,
            compact: session.contextCompact,
            compactReceiver: contextReceiver,
            skippedImages: history.skippedImages,
            maxChars,
            session,
            outputStyle,
            shareContext,
            modelRetrievalAvailable: job.protocol === "pi-sdk" ? adapter.capabilities?.contextEvidenceRead === true
              : job.contextEvidenceHandle?.connectionStatus().attached === true,
            handoffCapsule,
            workspaceDelta,
          });
          const includedHistory = collectHistoryFiles(transferPlan.included, files, historyImages, {
            maxFiles: MAX_COUNT - attached.length,
            maxBytes: MAX_TOTAL - attached.reduce((total, file) => total + file.bytes, 0),
            maxImages: remainingImageCount,
            maxImageBytes: remainingImageBytes,
            excludeIds: attachedIds,
          });
          // Optional history may have gone missing since the previous turn.
          // Never send an unverified path or let it block the new request.
          const historyFiles = [];
          for (const file of includedHistory.files) {
            if (byPath(file)) {
              try { await verifyLocalFile(file); }
              catch (err) {
                if (![400, 409].includes(err.statusCode)) throw err;
                includedHistory.omittedFiles.push({ id: file.id, name: file.name, reason: "file_unavailable" });
                continue;
              }
            }
            historyFiles.push(file);
          }
          promptText = transferPlan.text;
          if (includedHistory.omittedImages.length) {
            const omittedLine = `历史图片超出单轮上限（未带入本轮）：${includedHistory.omittedImages.map(a => a.name).join("、")}\n`;
            promptText = promptText.includes("\n当前任务：\n")
              ? promptText.replace("\n当前任务：\n", `\n${omittedLine}\n当前任务：\n`)
              : `${omittedLine}\n${promptText}`;
          }
          if (includedHistory.omittedFiles.length) {
            promptText = "以下历史附件超出单轮上限或已不可用，本轮未附带：" + includedHistory.omittedFiles.map(a => a.name).join("、") + "\n" + promptText;
          }
          agentMsg.contextTransfer = {
            ...transferPlan.coverage,
            truncated: transferPlan.truncated || includedHistory.omittedImages.length > 0 || includedHistory.omittedFiles.length > 0,
            includedMessageIds: transferPlan.included.map(m => m.id),
            omittedMessageIds: transferPlan.omittedMessageIds || [],
            partialMessageIds: transferPlan.partialMessageIds || [],
            skippedImages: history.skippedImages,
            ...(includedHistory.omittedImages.length ? { omittedImages: includedHistory.omittedImages } : {}),
            ...(includedHistory.omittedFiles.length ? { omittedFiles: includedHistory.omittedFiles } : {}),
          };
          nativeFiles = mergeFilesById(attached, historyFiles);
        } else if (outputStyle === "concise" || outputStyle === "detailed") {
          const hint = formatPreferenceText(outputStyle);
          if (hint) promptText = `${hint}\n\n${engineContent}`;
        }
        validateImageFiles(nativeFiles);
        if (collectArtifacts && beforeResult === undefined) {
          if (extra && Object.prototype.hasOwnProperty.call(extra, "_artifactHookBefore")) {
            beforeResult = extra._artifactHookBefore;
          } else if (typeof relay.beforeTurn === "function") {
            beforeResult = await captureBefore();
          }
        }
        // Audit #21: Reconcile restart recovery strictly per session / attempt /
        // nativeId, recording native turn verification and workspace digest
        // verification separately. Missing digests (e.g. >2MB files) cannot
        // prove a file is unchanged and keep workspaceChecked=false.
        if (session.unverifiedRestartRecovery) {
          const priorEv = session.unverifiedRestartRecovery;
          const sameNativeSession = Boolean(priorEv.nativeId && job.nativeId && priorEv.nativeId === job.nativeId && priorEv.engine === job.engine);
          const turnInspection = job.nativeResumeTurnInspection || null;
          const priorTurnId = priorEv.turnId || null;
          const threadHasActiveTurn = Boolean(turnInspection?.threadHasActiveTurn);
          const nativeTurnVerified = Boolean(sameNativeSession && turnInspection?.priorTurnTerminal === true && !threadHasActiveTurn);
          const nativeTurnStatus = turnInspection?.priorTurnStatus || (sameNativeSession ? "unreported" : "different_native_session");
          const priorBasisMsg = [...(session.messages || [])].reverse().find(m => m && m.id !== agentMsg.id && m.role === "agent" && m.workspaceBasis && m.workspaceBasis.files);
          const priorBasisFiles = priorBasisMsg?.workspaceBasis?.files || null;
          let workspaceBasisNow = null;
          let changedPaths = [];
          let unverifiedPaths = [];
          let workspaceChecked = false;
          const baselineAvailable = Boolean(priorBasisFiles && Object.keys(priorBasisFiles).length > 0);
          if (session.project && baselineAvailable) {
            try {
              const tracked = [...new Set([...Object.keys(priorBasisFiles), ...collectSessionTrackedPaths(session, store.state.artifacts)])];
              workspaceBasisNow = captureWorkspaceBasis(session.project, tracked);
              const nowFiles = workspaceBasisNow?.files || {};
              for (const rel of Object.keys(priorBasisFiles)) {
                const prev = priorBasisFiles[rel];
                const cur = nowFiles[rel];
                if (!cur || prev.exists !== cur.exists || prev.bytes !== cur.bytes || (prev.sha256 && cur.sha256 && prev.sha256 !== cur.sha256)) {
                  changedPaths.push(rel);
                } else if (prev.exists && cur.exists && (!prev.sha256 || !cur.sha256)) {
                  if (Number.isFinite(prev.mtimeMs) && Number.isFinite(cur.mtimeMs) && prev.mtimeMs !== cur.mtimeMs) {
                    changedPaths.push(rel);
                  }
                }
              }
              workspaceChecked = unverifiedPaths.length === 0;
            } catch (_) {}
          }
          agentMsg.restartContinuityReconciled = {
            at: relay.now(),
            sameSession: true,
            sameNativeSession,
            nativeTurnVerified,
            nativeTurnStatus,
            nativeStatus: {
              sameNativeSession,
              priorTurnId,
              turnStatus: nativeTurnStatus,
              ...(threadHasActiveTurn ? { threadHasActiveTurn: true } : {}),
              verified: nativeTurnVerified,
            },
            workspaceStatus: {
              baselineAvailable,
              checked: workspaceChecked,
              changedPaths: changedPaths.slice(),
              unverifiedPaths: unverifiedPaths.slice(),
              ...(unverifiedPaths.length ? { reason: "digest_unavailable" } : {}),
            },
            workspaceChecked,
            baselineAvailable,
            ...(changedPaths.length ? { changedPaths } : {}),
            ...(unverifiedPaths.length ? { unverifiedPaths } : {}),
            priorEvidence: { ...priorEv },
            ...(workspaceBasisNow ? { workspaceFileCount: Object.keys(workspaceBasisNow.files || {}).length } : {}),
          };
          if (session.project && (sameNativeSession || workspaceChecked || unverifiedPaths.length > 0)) {
            const deltaParts = [];
            if (changedPaths.length) deltaParts.push(`检测到基线变动文件：${changedPaths.slice(0, 8).join("、")}`);
            if (unverifiedPaths.length) deltaParts.push(`以下文件因缺少内容摘要尚未核实：${unverifiedPaths.slice(0, 8).join("、")}`);
            const deltaHint = deltaParts.length ? `（${deltaParts.join("；")}）` : "";
            promptText = `[重启后续办核对：此工作区或原生会话上一轮因服务异常重启中断，旧 CLI 进程退出未经进程树核实${deltaHint}；继续编辑前请先核对磁盘文件的最新状态]\n\n${promptText}`;
          }
        }
        promptText = applyDefaultPrompt(relay, job.project, { nativeCommand, command, content,
          personalDefaults: Boolean(opts.libraryHome || opts.usePersonalResourceDefaults) }, promptText);
        let systemProfile;
        if (!nativeCommand && !command) {
          const context = await applyPersonalContext(relay, job, promptText);
          promptText = context.text;
          systemProfile = context.systemProfile;
        }
        promptText += resourceCatalogHint(relay, session, job, {
          userText: userFacingTextForDirectives || (extra?.groupTurn?.kind === "handoff" ? content : ""),
        });
        if (integrations.skillContext) promptText += `\n\n${integrations.skillContext}`;
        if (integrations.assertNativeCatalogBinding) await integrations.assertNativeCatalogBinding(adapter, job.nativeId);
        for (const file of attached) if (byPath(file)) await verifyLocalFile(file);
        if (sshTurnBinding) {
          relay.sshChat.assertTurn(sessionId, sshTurnBinding);
          promptText += sshTurnContext(sshTurnBinding);
        }
        if (resolvedSshTargets.length) promptText += sshTargetsContext(resolvedSshTargets);
        if (!nativeCommand && !command && !swarm) {
          const directive = extractPromptDirective(userFacingTextForDirectives, { collaborationMode: extra?.collaborationMode || null });
          if (directive?.promptSuffix) promptText += directive.promptSuffix;
        }
        // Recheck after asynchronous setup. Never feed plugin text through
        // slash parsing, resource selection or the persisted user transcript.
        if (pluginCommand) {
          const current = relay.resolvePluginCommand(session, engine, userFacingTextForDirectives, pluginCommand.hash);
          promptText = "用户消息：\n" + promptText + "\n\n" + current.context;
        }
        let piPrompt;
        if (job.protocol === "pi-sdk") { piPrompt = buildPiPrompt(promptText, nativeFiles, adapter); promptText = piPrompt.text; }
        if (swarm && job.protocol === "acp") {
          await waitForAcpCommandCatalog(session, engine, adapter, job, { allowRefresh: true });
        }
        if (job.stopRequested || relay.closing) {
          agentMsg.status = "interrupted";
          outcome = { explicit: true };
          return session;
        }
        relay.assertPersistenceWritable();
        relay.assertModelToolConfigurationBinding(job.modelToolConfigurationHash);
        relay.assertRevertProjectAvailable?.(job.project);
        relay.assertSessionProjectReady(session);
        if (job.protocol !== "pi-sdk") relay.assertNativeExecutionBinding(engine, job.nativeBindingHash);
        agentMsg.nativeRun = { engine: job.engine, protocol: job.protocol, nativeId: job.nativeId, turnId: job.turnId,
          attemptId: job.agentMsgId, project: job.project, executionMode: job.executionMode, sourceConnectionId: job.sourceConnectionId,
          sourceConnectionRevision: job.sourceConnectionRevision, accountConnectionId: job.accountConnectionId,
          turnTimeoutMs: job.turnTimeoutMs };
        if (swarm) {
          const liveCommands = job.protocol === "acp" ? adapter.listCommands?.(job.nativeId) : null;
          if (job.protocol !== "acp" || !liveCommands?.some(item => item.name === "swarm")) {
            if (job.protocol === "acp" && liveCommands == null) {
              throw Object.assign(fail(504, "等待 Antigravity 会话返回命令目录超时（尚未收到 /swarm 声明），本轮未发送。请点击「续办」重试；若多次出现可在项目的本地终端启动 agy，再输入 /swarm 和任务。"), {
                code: "COMMAND_CATALOG_TIMEOUT",
                errorInfo: { category: "timeout", retryable: true, executionEnded: true },
              });
            }
            throw Object.assign(fail(501, "此 Antigravity 会话尚未声明 /swarm。可在项目的本地终端启动 agy，再输入 /swarm 和任务。"), { code: "COMMAND_UNSUPPORTED" });
          }
          const taskAt = promptText.indexOf(baseEngineContent);
          if (taskAt < 0) throw fail(500, "组装蜂群上下文时未找到完整任务，本轮未发送");
          const before = promptText.slice(0, taskAt).trimEnd();
          const after = promptText.slice(taskAt + baseEngineContent.length).trimStart();
          promptText = ["/swarm " + swarmTask, before, after].filter(Boolean).join("\n\n");
        }
        if (job.protocol === "acp" && !swarm && /^\s*[/／](?:ssh|plan|goal|review|swarm)(?:\s|$)/i.test(promptText)) {
          promptText = "用户消息：\n" + promptText;
        }
        const acpPrompt = job.protocol === "acp" ? buildGrokPrompt(promptText, nativeFiles, adapter) : null;
        const codexInput = job.protocol === "codex"
          ? [...buildCodexInput(promptText, nativeFiles), ...(integrations.codexInput || [])] : null;
        job.abortInitializing = null;
        job.ranTurn = true;
        job.consumeEvents = true;
        clearTimeout(phaseTimer);
        delete agentMsg.preparationPhase;
        if (!agentMsg.deliveryState || agentMsg.deliveryState === "preparing") agentMsg.deliveryState = "accepted";
        if (job.taskId && store.state.tasks?.[job.taskId] && (!store.state.tasks[job.taskId].deliveryState || store.state.tasks[job.taskId].deliveryState === "preparing")) {
          store.state.tasks[job.taskId].deliveryState = "accepted";
        }
        let turn;
        if (job.protocol === "codex") {
          const threadBound = !adapter || !adapter._threadModelId || adapter._threadModelId === job.nativeId;
          const threadConfirmedModel = threadBound ? (job.confirmedModel || pickNativeModel(adapter) || null) : null;
          const threadConfirmedEffort = threadBound ? (job.confirmedEffort || pickNativeEffort(adapter) || null) : null;
          const sameCI = (a, b) => Boolean(a && b && String(a).trim().toLowerCase() === String(b).trim().toLowerCase());
          job.confirmedModel = null;
          job.confirmedEffort = null;
          relay.touchSession(session);
          relay.saveSoon();
          relay.emitSessionSoon(session, agentMsg.id, { now: true });
          turn = await adapter.runTurn({
            attemptId: job.agentMsgId,
            threadId: job.nativeId,
            text: promptText,
            input: codexInput,
            summary: "auto",
            timeoutMs: job.turnTimeoutMs,
            ...(job.model ? { model: job.model } : {}),
            ...(job.effort ? { effort: job.effort } : {}),
          });
          if (turn && turn.turnId) {
            job.turnId = turn.turnId;
            agentMsg.turnId = turn.turnId;
            agentMsg.nativeRun.turnId = turn.turnId;
          }
          job.confirmedModel = (turn && turn.confirmedModel) || job.confirmedModel
            || (turn && turn.status === "completed" && threadConfirmedModel && (!job.model || sameCI(threadConfirmedModel, job.model)) ? threadConfirmedModel : null)
            || null;
          job.confirmedEffort = (turn && turn.confirmedEffort) || job.confirmedEffort
            || (turn && turn.status === "completed" && threadConfirmedEffort && (!job.effort || sameCI(threadConfirmedEffort, job.effort)) ? threadConfirmedEffort : null)
            || null;
        } else {
          // Publish only the runtime binding already confirmed by new/load
          // and successful setters; requested values are not confirmation.
          // Emitting before sessionPrompt also flips task phase from preparing
          // to running immediately for ACP/Antigravity while the model thinks.
          job.confirmedModel = job.confirmedModel || pickNativeModel(adapter) || null;
          job.confirmedEffort = job.confirmedEffort || pickNativeEffort(adapter) || null;
          if (job.protocol === "pi-sdk" || job.confirmedModel) {
            agentMsg.confirmedModel = job.confirmedModel;
            agentMsg.model = job.confirmedModel;
            if (job.confirmedModel) agentMsg.resolvedModel = { model: job.confirmedModel, source: "engine-reported", at: relay.now() };
          }
          if (job.protocol === "pi-sdk" || job.confirmedEffort) {
            agentMsg.confirmedEffort = job.confirmedEffort;
            agentMsg.effort = job.confirmedEffort;
          }
          relay.touchSession(session);
          relay.saveSoon();
          relay.emitSessionSoon(session, agentMsg.id, { now: true });
          turn = await adapter.sessionPrompt({
            attemptId: job.agentMsgId,
            sessionId: job.nativeId,
            text: promptText,
            prompt: job.protocol === "pi-sdk" ? undefined : acpPrompt,
            ...(job.protocol === "acp" && adapter.canSteer === true ? {
              onTurn: ({ nativeId, turnId }) => {
                if (relay.getJob(sessionId) !== job || nativeId !== job.nativeId || !turnId || job.stopRequested) return;
                job.turnId = agentMsg.turnId = agentMsg.nativeRun.turnId = turnId;
                relay.touchSession(session);
                relay.saveSoon();
                relay.emitSessionSoon(session, agentMsg.id, { now: true });
              },
            } : {}),
            ...(job.protocol === "pi-sdk" ? { images: piPrompt.images, suppressOutputContinuation: Boolean(job.newInputPending) } : {}),
            ...(systemProfile ? { systemProfile } : {}),
            timeoutMs: job.turnTimeoutMs,
          });
          job.confirmedModel = pickNativeModel(adapter, turn) || job.confirmedModel || null;
          job.confirmedEffort = pickNativeEffort(adapter, turn) || job.confirmedEffort || null;
        }
        if (job.quitSettled) return session;
        const scope = { threadId: job.nativeId, sessionId: job.nativeId, turnId: job.turnId, ownerSessionId: job.sessionId, taskId: job.taskId };
        const assembled = textFromEvents(job.engine, job.events, scope, job.protocol);
        agentMsg.text = assembled || (turn && turn.displayText) || (turn && turn.text) || agentMsg.text || "";
        if (!agentMsg.firstTextAt && typeof agentMsg.text === "string" && /\S/.test(agentMsg.text)) {
          // Some adapters deliver a single final body instead of streaming it.
          agentMsg.firstTextAt = relay.now();
          relay.touchSession(session);
          relay.emitSessionSoon(session, agentMsg.id, { now: true });
        }
        if (turn && turn.answer && typeof turn.answer === "object" && !Array.isArray(turn.answer)) {
          // Empty selected finals are authoritative; commentary is display only.
          agentMsg.finalText = typeof turn.text === "string" ? turn.text : "";
          agentMsg.answer = JSON.parse(JSON.stringify(turn.answer));
          if (turn.answerError) agentMsg.answerError = JSON.parse(JSON.stringify(turn.answerError));
        }
        relay._fillExecution(agentMsg, job.engine, job.events, scope);
        agentMsg.confirmedModel = job.confirmedModel;
        agentMsg.confirmedEffort = job.confirmedEffort;
        agentMsg.model = job.confirmedModel;
        agentMsg.effort = job.confirmedEffort;
        if (job.confirmedModel) agentMsg.resolvedModel = { model: job.confirmedModel, source: "engine-reported", at: relay.now() };
        if (agentMsg.contextUsage && agentMsg.contextUsage.model && job.confirmedModel && agentMsg.contextUsage.model !== job.confirmedModel) {
          agentMsg.contextUsage = { ...agentMsg.contextUsage, model: null, usedTokens: null, capacityTokens: null,
            configuredCapacityTokens: null, providerCapacityTokens: null, unavailable: true, bindingConflict: true };
          delete agentMsg.contextUsage.components;
          delete agentMsg.contextUsage.budget;
        }
        agentMsg.usage = usageFromNative(turn, job.events, { ...scope, nativeId: job.nativeId, engine: job.engine, protocol: job.protocol });
        job.closingTurnId = job.turnId;
        outcome = applyTurnOutcome(agentMsg, turn);
        agentMsg.executionEnded = turnExecutionEnded(turn) ? true : null;
        if (!job.closed && agentMsg.executionEnded === true) job.settledBeforeClose = true;
        if (agentMsg.executionEnded && agentMsg.status === "completed") {
          relay.noteNativeHistoryResult(job, promptText, turn?.text || agentMsg.text, codexInput || acpPrompt);
        }
        relay._fillExecution(agentMsg, job.engine, job.events, scope);
        const isCurrentOwner = !job.confirmedEndedByUserStop && relay.getJob(sessionId) === job;
        let agyExecutorErrorInfo = null;
        const agyTrimmedText = typeof agentMsg.text === "string" ? agentMsg.text.trim() : "";
        const agyExecMatch = job.engine === "antigravity" && job.protocol === "acp"
          && agentMsg.status === "completed"
          && (!agentMsg.tools || agentMsg.tools.length === 0)
          && (!agentMsg.execution || !agentMsg.execution.counts || agentMsg.execution.counts.tools === 0)
          && agyTrimmedText.length > 0
          && agyTrimmedText.length <= 1200
          && agyTrimmedText.match(/^(?:⚠|⚠️)\s*(failed to construct executor|agent executor error)\s*:\s*([\s\S]+)$/i);
        if (agyExecMatch) {
          // Antigravity ACP emits fatal executor failures (boot catalog failure,
          // inline media budget >24MB, quota/rate-limit, auth expired, context limit)
          // as plain agent text with stopReason=end_turn. Convert to a real failed
          // turn with actionable classification and evict the broken runtime.
          const kind = agyExecMatch[1].toLowerCase();
          const rawReason = redactString(agyExecMatch[2].trim());
          const lowerReason = rawReason.toLowerCase();
          agentMsg.status = "failed";
          agentMsg.text = "";
          agentMsg.executionSummary = "失败";
          agentMsg.executionEnded = true;
          if (kind === "failed to construct executor") {
            const missingCatalog = !job.confirmedModel;
            agentMsg.error = missingCatalog
              ? `Antigravity 启动时未能拉取模型目录（${rawReason}）。请检查网络或系统代理后点击「续办」`
              : `Antigravity 无法初始化该会话模型（${rawReason}）。请切换当前可用模型后再试，或点击「续办」`;
            agentMsg.errorCode = missingCatalog ? "UPSTREAM_UNAVAILABLE" : "MODEL_UNAVAILABLE";
            agentMsg.errorAction = missingCatalog
              ? "请检查网络或系统代理是否正常，点击「续办」重新启动并继续"
              : "在下方重新选择当前可用模型后发送，或点击「续办」重试";
            agyExecutorErrorInfo = { category: missingCatalog ? "transport" : "invalid_request", retryable: true, executionEnded: true };
          } else if (mediaBudgetExceeded(lowerReason)) {
            const canContinue = adapter.antigravityTransport === "native-acp" && !session.managedOrigin && !relay.nativeHistoryBinding(session, engine);
            agentMsg.error = `Antigravity 原生会话历史内联媒体超出单次 24MB 上限（${rawReason}）。` + (canContinue
              ? "直接发送「继续」将以文字摘要开启新会话，所需图片请重新添加。"
              : "请点击「新开会话交接」以文字摘要继续。");
            agentMsg.errorCode = "MEDIA_BUDGET_EXCEEDED";
            agentMsg.errorAction = "点击「新开会话交接」重建干净原生会话并承接上下文，或先压缩历史原生会话";
            agyExecutorErrorInfo = { category: "invalid_request", retryable: false, executionEnded: true };
          } else if (/quota|rate.?limit|429|resource_exhausted|capacity|exhausted/.test(lowerReason)) {
            agentMsg.error = `Antigravity 账号额度不足或触发限流（${rawReason}）。可在顶部切换其他账号或稍后重试。`;
            agentMsg.errorCode = "QUOTA";
            agentMsg.errorAction = "在顶部切换其他有额度的 Antigravity 账号，或等待额度重置后再试";
            agyExecutorErrorInfo = { category: "rate_limit", retryable: true, executionEnded: true };
          } else if (/\b401\b|unauthenticated|unauthorized|invalid_grant|token.*revoked|sign in|not logged in/.test(lowerReason)) {
            agentMsg.error = `Antigravity 当前账号登录态已失效（${rawReason}）。请在账号管理中重新登录或切换账号。`;
            agentMsg.errorCode = "AUTH";
            agentMsg.errorAction = "打开 Antigravity 账号管理重新授权或切换其他可用账号";
            agyExecutorErrorInfo = { category: "authentication", retryable: false, executionEnded: true };
          } else if (/context.*(?:length|window|limit)|too many tokens|prompt.*too long|exceeds maximum/.test(lowerReason)) {
            agentMsg.error = `Antigravity 对话上下文超出模型上限（${rawReason}）。可点击「新开会话交接」保留摘要继续。`;
            agentMsg.errorCode = "CONTEXT_TOO_LONG";
            agentMsg.errorAction = "点击「新开会话交接」以摘要承接上下文继续";
            agyExecutorErrorInfo = { category: "invalid_request", retryable: false, executionEnded: true };
          } else {
            agentMsg.error = `Antigravity 执行器异常（${rawReason}）`;
            agentMsg.errorCode = "EXECUTOR_ERROR";
            agentMsg.errorAction = "可点击「续办」重试；若持续报错请尝试新开会话交接或切换账号";
            agyExecutorErrorInfo = { category: "runtime", retryable: true, executionEnded: true };
          }
          if (isCurrentOwner) {
            try { await relay._closeRuntime(sessionId); } catch (_) {}
          }
        }
        if (agentMsg.status === "completed") {
          delete agentMsg.errorInfo;
          const receipt = transferPlan.compactDelivery;
          // A user can replace the summary while this turn is in flight.
          if (isCurrentOwner && receipt && session.contextCompact === receipt.record) {
            receipt.record.deliveredChars ||= {};
            receipt.record.deliveredChars[receipt.receiver] = receipt.end;
          }
          if (isCurrentOwner && session.pendingHandoffCapsule
            && (!session.pendingHandoffCapsule.textOnlyHistory || agentMsg.contextTransfer?.handoffCapsuleId === session.pendingHandoffCapsule.id)) {
            delete session.pendingHandoffCapsule;
          }
          const rec = agentMsg.restartContinuityReconciled;
          const hasActivePriorTurn = Boolean(
            job.nativeResumeTurnInspection?.threadHasActiveTurn
            || rec?.nativeStatus?.threadHasActiveTurn
          );
          if (isCurrentOwner && session.unverifiedRestartRecovery && !session.unverifiedRestartRecovery.workflowTaskId && !hasActivePriorTurn) {
            delete session.unverifiedRestartRecovery;
          } else if (isCurrentOwner && session.unverifiedRestartRecovery && rec) {
            session.unverifiedRestartRecovery = {
              ...session.unverifiedRestartRecovery,
              lastCheckAt: rec.at,
              nativeStatus: rec.nativeStatus,
              workspaceStatus: rec.workspaceStatus,
            };
          }
        }
        const extractRelayImageCode = (obj, fallbackText = "") => {
          const map = {
            PI_IMAGE_UNSUPPORTED: "PI_IMAGE_UNSUPPORTED",
            IMAGE_NOT_SUPPORTED: "IMAGE_NOT_SUPPORTED",
            IMAGE_UNSUPPORTED: "IMAGE_UNSUPPORTED",
            UNSUPPORTED_IMAGE: "PI_IMAGE_UNSUPPORTED",
            VISION_NOT_SUPPORTED: "PI_IMAGE_UNSUPPORTED",
            MULTIMODAL_NOT_SUPPORTED: "PI_IMAGE_UNSUPPORTED",
            INVALID_IMAGE_INPUT: "PI_IMAGE_UNSUPPORTED",
          };
          const norm = (val) => {
            if (typeof val !== "string") return null;
            const k = val.trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
            return Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null;
          };
          for (const c of [obj?.code, obj?.errorCode, obj?.errorInfo?.code, obj?.error?.code, obj?.error?.type]) {
            const m = norm(c);
            if (m) return m;
          }
          for (const txt of [typeof obj === "string" ? obj : null, obj?.errorMessage, obj?.message, fallbackText].filter(t => typeof t === "string" && t)) {
            for (const m of txt.matchAll(/"(?:code|errorCode|error_code|type)"\s*:\s*"([^"\\]{1,120})"/gi)) {
              const mapped = norm(m[1]);
              if (mapped) return mapped;
            }
            const tok = txt.match(/\b(PI_IMAGE_UNSUPPORTED|IMAGE_NOT_SUPPORTED|IMAGE_UNSUPPORTED|UNSUPPORTED_IMAGE|VISION_NOT_SUPPORTED|MULTIMODAL_NOT_SUPPORTED|INVALID_IMAGE_INPUT)\b/i);
            if (tok) return norm(tok[1]);
          }
          return null;
        };
        const turnExplicitImageCode = extractRelayImageCode(turn, agentMsg.error);
        if (turnExplicitImageCode) agentMsg.errorCode = turnExplicitImageCode;
        if (agyExecutorErrorInfo) {
          agentMsg.errorInfo = normalizeErrorInfo(agyExecutorErrorInfo, { executionEnded: agentMsg.executionEnded });
        } else if (turn && turn.errorInfo || agentMsg.status === "failed") {
          agentMsg.errorInfo = normalizeErrorInfo(turn && turn.errorInfo, { executionEnded: agentMsg.executionEnded });
        }
        if (turnExplicitImageCode && agentMsg.errorInfo && agentMsg.errorInfo.category !== "unsupported_image") {
          agentMsg.errorInfo = normalizeErrorInfo({ ...agentMsg.errorInfo, category: "unsupported_image", retryable: false }, { executionEnded: agentMsg.executionEnded });
        }
        if (agentMsg.status === "failed" && agentMsg.error && !agentMsg.errorCode) {
          const info = classifyError(new Error(agentMsg.error));
          agentMsg.errorCode = info.code;
          agentMsg.errorAction = info.action;
          if (info.code === "AUTH" && agentMsg.errorInfo && agentMsg.errorInfo.category === "unknown") {
            agentMsg.errorInfo = normalizeErrorInfo({ ...agentMsg.errorInfo, category: "authentication" }, { executionEnded: agentMsg.executionEnded });
          }
        }
        if (isCurrentOwner) {
          const delivered = [...(transferPlan.fullyIncluded || transferPlan.included || []), userMsg, agentMsg];
          trackDelivered(job.engine, delivered, cursorOpts);
          if (attached.length) {
            userMsg.attachmentDeliveries ||= {};
            turnChangedIds.add(userMsg.id);
            turnFieldDeltas.delete(userMsg.id);
            const bindKey = `${job.engine}:${job.sourceConnectionId || "native"}:${job.nativeId || "none"}`;
            userMsg.attachmentDeliveries[bindKey] = {
              engine: job.engine,
              model: job.confirmedModel || job.model || null,
              sourceConnectionId: job.sourceConnectionId || null,
              nativeId: job.nativeId || null,
              turnId: job.turnId || null,
              attachmentIds: attached.map(a => a.id),
              deliveredAt: relay.now(),
              state: "delivered",
            };
          }
          if (agentMsg.status === "completed" && contextReceiver && transferPlan.teamDeliveries?.length) {
            relay.markTeamResultsDelivered(session, contextReceiver, transferPlan.teamDeliveries);
          }
          if (agentMsg.status === "completed" && job.memberId && job.nativeId) {
            const deliveredBriefHash = extra && typeof extra.memberBriefHash === "string" && extra.memberBriefHash ? extra.memberBriefHash : null;
            if (deliveredBriefHash) {
              session.deliveredMemberBriefs ||= {};
              session.deliveredMemberBriefs[job.memberId] = {
                hash: deliveredBriefHash,
                engine: job.engine,
                nativeId: job.nativeId,
                compactAt: session.contextCompact?.createdAt || null,
                nativeCompactSeq: session.nativeCompactSeq || 0,
                deliveredAt: relay.now(),
              };
            }
            if (groupPromptHash && !groupPromptDelivered) {
              session.deliveredGroupPrompts ||= {};
              session.deliveredGroupPrompts[job.memberId] = {
                hash: groupPromptHash,
                engine: job.engine,
                nativeId: job.nativeId,
                compactAt: session.contextCompact?.createdAt || null,
                nativeCompactSeq: session.nativeCompactSeq || 0,
                deliveredAt: relay.now(),
              };
            }
          }
          if (!transferPlan.truncated && !(handoff && handoff.handoffMessageId)) applyCursor(session, job.engine, agentMsg.id, cursorOpts);
        }
      }
    } catch (err) {
      if (job.quitSettled) return session;
      if (job.stopRequested && !job.ranTurn && !relay.runtimes.get(sessionId)?.releaseError) {
        agentMsg.status = "interrupted";
        agentMsg.error = "";
        agentMsg.executionEnded = true;
        if (!job.closed) job.settledBeforeClose = true;
        session.stopState = null;
        session.stopError = null;
        outcome = { explicit: true };
      } else {
      agentMsg.status = job.closed ? "interrupted" : "failed";
      agentMsg.error = redactString(String(err.message || err));
      const info = classifyError(err);
      const IMAGE_REJECTION_CODES = new Set(["PI_IMAGE_UNSUPPORTED", "IMAGE_NOT_SUPPORTED", "IMAGE_UNSUPPORTED"]);
      const explicitImageCode = (typeof err.code === "string" && IMAGE_REJECTION_CODES.has(err.code) ? err.code : null)
        || (typeof err.errorInfo?.code === "string" && IMAGE_REJECTION_CODES.has(err.errorInfo.code) ? err.errorInfo.code : null)
        || (IMAGE_REJECTION_CODES.has(info.code) ? info.code : null);
      agentMsg.errorCode = explicitImageCode || ((nativeCommand || swarm || err.code === "SSH_BINDING_CHANGED" || /^PLUGIN_COMMAND_/.test(err.code)) && typeof err.code === "string" ? err.code : info.code);
      if (nativeCommand && err.code === "COMMAND_UNSUPPORTED") relay.noteNativeCommandUnsupported(session, job.engine, nativeCommand.binding, nativeCommand.name);
      agentMsg.errorAction = info.action;
      agentMsg.errorInfo = normalizeErrorInfo(err, {
        ...(agentMsg.errorCode === "AUTH" ? { category: "authentication" } : {}),
        executionEnded: job.ranTurn ? null : true,
      });
      agentMsg.executionEnded = agentMsg.errorInfo.executionEnded;
      if (!job.closed && agentMsg.executionEnded === true) job.settledBeforeClose = true;
      // A turn that timed out or lost its process still spent what the engine
      // had already reported. Keep it, marked incomplete, instead of "unknown".
      if (!agentMsg.usage && job.ranTurn && job.nativeId && job.turnId) {
        const spent = usageFromNative(null, job.events, { threadId: job.nativeId, sessionId: job.nativeId, turnId: job.turnId, nativeId: job.nativeId, engine: job.engine, protocol: job.protocol });
        if (spent) agentMsg.usage = { ...spent, usageComplete: false };
      }
      if (nativeCommand && err.code === "COMMAND_UNSUPPORTED") {
        agentMsg.executionEnded = true;
        if (!acpWorkflow) await relay._closeRuntime(sessionId);
      }
      if (job.protocol === "pi-sdk") {
        const credentialFailure = publicCredentialFailure(err);
        if (credentialFailure) {
          agentMsg.credentialFailure = credentialFailure;
          agentMsg.errorCode = "protected_store_unavailable";
        }
      }
      outcome = { explicit: false };
      }
    } finally {
      clearTimeout(phaseTimer);
      delete agentMsg.preparationPhase;
      job.connectStep = null;
      job.awaitingStopTurn?.(null);
      if (job.stopGraceTimer) { clearTimeout(job.stopGraceTimer); job.stopGraceTimer = null; }
      if (beforeOverlapTimer) { clearTimeout(beforeOverlapTimer); beforeOverlapTimer = null; }
      if (beforePromise) {
        beforeResult = await beforePromise;
        beforePromise = null;
      }
      // This only unpins in-memory blobs. A snapshot resolving after quit
      // must also release its pin, even when no more state writes are allowed.
      if (collectArtifacts && !job.ranTurn && beforeResult && typeof relay.discardBeforeTurn === "function") {
        relay.discardBeforeTurn(session, agentMsg, beforeResult);
      }
      // A normal quit already committed this exact attempt before releasing
      // its writer. A late factory/init result may clean its handle only.
      if (!job.quitSettled && !(relay._writerReleased && job.closed)) {
      job.finalizing = true;
      // exitVerified: this service closed the attempt's engine process during a
      // normal quit and saw it exit (relay.close), so the attempt is over.
      if (job.exitVerified && !job.parkedBeforeClose && agentMsg.executionEnded !== true) endedByQuit(agentMsg);
      if (job.confirmedEndedByUserStop) {
        agentMsg.status = "interrupted";
        agentMsg.error = agentMsg.error || "已请求停止且引擎未响应，已关闭该运行环境并确认进程退出";
        delete agentMsg.errorCode;
        delete agentMsg.errorAction;
        agentMsg.executionEnded = true;
        agentMsg.executionEndConfirmation = job.confirmedEndedByUserStop;
        if (agentMsg.errorInfo) agentMsg.errorInfo.executionEnded = true;
        outcome = { explicit: true };
      }
      if (!job.ranTurn) agentMsg.executionEnded = true;
      // Keep the original attempt registered until a protocol terminal is
      // observed. Idle sweeps and subsequent dispatch must not reuse it.
      job.awaitingConfirmation = job.ranTurn && agentMsg.executionEnded !== true;
      if (job.awaitingConfirmation) relay._confirmNativeOutcome(session, job, job.adapter);
      for (const pending of [...job.pendingApprovals.values()]) relay._settlePending(pending, "end");
      relay._expireUserInputs(job, "turn-ended");
      relay._expireInteractionRequests(job, "turn-ended");
      if (relay.getJob(sessionId) === job) delete session.executionState;
      if (job.protocol === "pi-sdk" && relay.managedAgents && job.turnId) {
        try { await relay.managedAgents.cancelOwned(sessionId, job.turnId); } catch (_) {}
      }
      const historyCheck = relay.confirmNativeHistoryAppend(session, job, agentMsg);
      if (collectArtifacts && job.ranTurn && typeof relay.afterTurn === "function" && !agentMsg.artifactCapture) {
        try {
          await relay.afterTurn(session, agentMsg, extra, beforeResult);
        } catch (delivErr) {
          agentMsg.deliveryError = redactString(String(delivErr.message || delivErr));
        }
        if (!agentMsg.artifactCapture) {
          agentMsg.artifactCapture = { ids: [], error: agentMsg.deliveryError || null };
        }
      }
      if (historyCheck) await historyCheck;
      if (!job.quitSettled && !(relay._writerReleased && job.closed)) {
      const unconfirmed = job.ranTurn && agentMsg.executionEnded !== true;
      if (!job.ranTurn) {
        const goalReceipt = job.protocol === "codex" && nativeCommand?.name === "goal"
          && ["completed", "unknown"].includes(agentMsg.deliveryState) && agentMsg.errorCode !== "COMMAND_UNSUPPORTED";
        if (!goalReceipt) agentMsg.deliveryState = "not_delivered";
      }
      else if (unconfirmed) agentMsg.deliveryState = "unknown";
      else agentMsg.deliveryState = agentMsg.status === "completed" ? "completed" : "confirmed_ended";
      if (job.taskId && store.state.tasks?.[job.taskId]) {
        store.state.tasks[job.taskId].deliveryState = agentMsg.deliveryState;
      }
      if (!unconfirmed && job.ranTurn && session.project) {
        try {
          const trackedPaths = collectSessionTrackedPaths(session, store.state.artifacts);
          const basis = captureWorkspaceBasis(session.project, trackedPaths);
          if (basis) agentMsg.workspaceBasis = basis;
        } catch (_) {}
      }
      if (agentMsg.errorInfo) agentMsg.errorInfo.executionEnded = agentMsg.executionEnded;
      // Restore only a rejected image or a known pre-delivery failure. An
      // unknown upstream result must not repopulate the next submission.
      const isImageRejectionFailure = agentMsg.status === "failed"
        && attached.some(a => a.kind === "image")
        && (
          ["PI_IMAGE_UNSUPPORTED", "IMAGE_NOT_SUPPORTED", "IMAGE_UNSUPPORTED"].includes(agentMsg.errorCode)
          || agentMsg.errorInfo?.category === "unsupported_image"
          || /\b(?:PI_IMAGE_UNSUPPORTED|IMAGE_NOT_SUPPORTED|IMAGE_UNSUPPORTED|UNSUPPORTED_IMAGE|VISION_NOT_SUPPORTED|MULTIMODAL_NOT_SUPPORTED|INVALID_IMAGE_INPUT)\b/i.test(String(agentMsg.error || ""))
          || /(?:does not support.*image|unsupported.*image|image.*not supported|not support.*vision|not support.*image|cannot (?:read|process|accept).*image|multimodal|仅文字|不支持.*图|图片.*不支持|不支持视觉)/i.test(String(agentMsg.error || ""))
        );
      const undeliveredAttachments = agentMsg.status === "failed" && agentMsg.deliveryState === "not_delivered" && attached.length > 0;
      if (isImageRejectionFailure || undeliveredAttachments) {
        const restoredAtts = publicAtt.map(a => {
          const file = files.get(a.id);
          return { ...a, bytes: file?.bytes, ...(file?.sourcePath ? { sourcePath: file.sourcePath } : {}) };
        });
        const recoveredText = stripSpaceBrief(relay, session, userMsg.text || "", extra && extra.memberId);
        agentMsg.recoverableDraft = {
          text: recoveredText,
          attachments: restoredAtts,
          reason: isImageRejectionFailure ? "image_rejected" : "not_delivered",
        };
        // A newer upload may already have been submitted and left an empty
        // editor again. Its empty array is not this turn's original draft.
        if (relay.getJob(sessionId) === job && session.draftAttachments === draftAfterAdmission
            && !String(session.draft || "").trim() && !session.draftAttachments?.length) {
          session.draft = recoveredText;
          session.draftAttachments = restoredAtts;
          noteDraftEdit(session);
          if (job.taskId && store.state.tasks?.[job.taskId]) {
            store.state.tasks[job.taskId].draftRestored = true;
          }
        }
      }
      const activeJobNow = relay.getJob(sessionId);
      const ownsCurrentJob = activeJobNow === job;
      const anotherJobActive = Boolean(activeJobNow && activeJobNow !== job);
      const supersededJob = Boolean(anotherJobActive || (job.confirmedEndedByUserStop && !ownsCurrentJob));
      if (!unconfirmed && ownsCurrentJob) {
        retainGroupStages(job, agentMsg);
        relay.jobs.delete(sessionId);
      }
      const idleRuntime = relay.runtimes.get(sessionId);
      if (idleRuntime && !supersededJob) idleRuntime.lastUsedAt = new Date(relay.now()).getTime();
      // Audit #20: If a late-settling old turn finishes after its slot was
      // already released (or a newer turn owns the session), never clobber the
      // newer turn's busy / stopState flags.
      if (!supersededJob) session.busy = unconfirmed;
      if (agentMsg.status === "streaming") {
        agentMsg.status = "failed";
        if (!agentMsg.error) agentMsg.error = "未收到明确终态";
        if (!agentMsg.errorCode) {
          const info = classifyError(new Error(agentMsg.error));
          agentMsg.errorCode = info.code;
          agentMsg.errorAction = info.action;
        }
        outcome = { explicit: false };
      }
      if (autoCollapse && agentMsg.status !== "streaming" && agentMsg.status !== "stopping" && !agentMsg.processCollapsedOnce) {
        agentMsg.processOpen = false;
        agentMsg.processCollapsedOnce = true;
      }
      agentMsg.executionSummary = summarizeExecution(agentMsg.execution, agentMsg.status);
      if (!supersededJob) {
        if (unconfirmed) {
          session.stopState = "unconfirmed";
          session.stopError = "原生执行是否结束待核对，已阻止重叠执行";
          agentMsg.errorInfo = normalizeErrorInfo(agentMsg.errorInfo, { executionEnded: null });
        } else if (outcome.explicit || agentMsg.executionEnded === true) {
          session.stopState = null;
          session.stopError = null;
        } else if (job.stopRequested && session.stopState === "stopping") {
          session.stopState = "unconfirmed";
          if (!session.stopError) session.stopError = "停止未确认";
        }
      }
      if (!unconfirmed) agentMsg.finishedAt = agentMsg.finishedAt || relay.now();
      const compactedIds = new Set();
      compactPersistedSession(session, compactedIds);
      for (const cid of compactedIds) {
        turnChangedIds.add(cid);
        turnFieldDeltas.delete(cid);
      }
      if (!(relay._writerReleased && job.closed)) {
        if (session.groupParentMemberId) relay._syncGroupParentBusy?.(session);
        relay.touchSession(session, { now: agentMsg.finishedAt || relay.now(), activity: true });
        job.finalizing = false;
        relay.saveNow();
        if (!relay.closing && !supersededJob && !handoff
          && (!groupTurn || (groupTurn.kind !== "handoff" && groupTurn.kind !== "auto_mention"))
          && !queuedHandoff && agentMsg.status === "completed") {
          void relay.agentMemory.observeTurn(session, userMsg, agentMsg);
        }
        relay.emitSession(session, { changedMessageIds: turnChangedIds, fieldDeltas: turnFieldDeltas });
      }
      }
      }
      job.finalizing = false;
    }
    return session;
  };

  const switchOperations = new Map();
  relay.isSessionPreparing = (sessionId) => preparations.has(sessionId)
    || rebindOperations.has(sessionId)
    || creatingRuntimes.has(sessionId)
    || switchOperations.get(sessionId)?.status === "running";

  relay.send = async function send(sessionId, text, extra) {
    relay.assertPersistenceWritable();
    const session = relay.getSession(sessionId);
    const engine = extra?.engine || session.engine;
    if (engine === "antigravity" && relay.antigravityAccounts?.isCliChanging?.()) {
      throw Object.assign(fail(409, "账号切换进行中，请稍后重试"), { code: "ANTIGRAVITY_SWITCH_BUSY" });
    }
    if (preparations.has(sessionId) || switchOperations.get(sessionId)?.status === "running") {
      throw fail(409, "已有任务进行中（准备请求）");
    }
    const preparation = { engine, stopRequested: false, taskId: extra?.taskId || null, controller: new AbortController() };
    preparations.set(sessionId, preparation);
    try { return await sendAttempt(sessionId, text, extra, preparation); }
    catch (err) {
      if (preparation.stopRequested && !relay.getJob(sessionId)) throw Object.assign(fail(409, "已在准备期间停止，未启动原生执行"), { code: "PREPARATION_CANCELLED" });
      throw err;
    } finally {
      const releasedOwn = preparations.get(sessionId) === preparation;
      if (releasedOwn) preparations.delete(sessionId);
      if (preparation.stopRequested && !relay.getJob(sessionId) && session.stopState === "stopping") {
        session.stopState = null; session.stopError = null;
        relay.touchSession(session); relay.persistControlState(); relay.emitSession(session, { changedMessageIds: [] });
      }
      if (releasedOwn && !relay.closing && !relay.getJob(sessionId)) {
        relay._backendServices?.scheduler?.kick?.();
      }
    }
  };

  const relayNowMs = () => {
    const parsed = Date.parse(relay.now());
    return Number.isFinite(parsed) ? parsed : Date.now();
  };
  const stopForceCloseGraceMs = () => {
    const raw = opts.stopForceCloseGraceMs ?? settingsOf(store).stopForceCloseGraceMs;
    return Number.isFinite(raw) && raw >= 0 ? raw : 15000;
  };
  const armStopGraceTimer = (session, job) => {
    if (job.stopGraceTimer || relay.closing) return;
    const graceMs = stopForceCloseGraceMs();
    job.stopGraceTimer = setTimeout(() => {
      job.stopGraceTimer = null;
      if (relay.closing || relay.getJob(session.id) !== job || !job.stopRequested || job.finalizing) return;
      job.stopGraceElapsed = true;
      if (session.stopState !== "unconfirmed") {
        session.stopState = "unconfirmed";
        session.stopError = session.stopError || "已请求停止但引擎超时未响应，可确认结束以关闭运行环境并释放槽位";
        const msg = session.messages.find(m => m.id === job.agentMsgId);
        if (msg && msg.status === "stopping") msg.status = "streaming";
        relay.touchSession(session);
        relay.persistControlState();
        relay.emitSession(session, { changedMessageIds: msg ? [msg.id] : [] });
      }
    }, Math.max(1, graceMs));
    if (job.stopGraceTimer.unref) job.stopGraceTimer.unref();
  };

  function persistStopTransition(deferPersist) {
    if (deferPersist) return relay.persistenceHealth().writable ? { persisted: true } : { persisted: false, persistence: relay.persistenceHealth() };
    const health = relay.persistenceHealth();
    if (!health.writable) return { persisted: false, code: health.lastError?.code || "STORE_DURABILITY_FAILED", persistence: health };
    if (typeof store.saveDeferred === "function" && typeof relay.saveSoon === "function") {
      relay.saveSoon();
      return { persisted: true, deferred: true };
    }
    return relay.persistControlState();
  }

  relay.stop = async function stop(sessionId, stopOptions, directOnly = false) {
    const optsStop = stopOptions && typeof stopOptions === "object" ? stopOptions : {};
    const expectedJob = optsStop.expectedJob || null;
    const expectedIds = new Set();
    if (typeof optsStop.expectedTaskId === "string" && optsStop.expectedTaskId) expectedIds.add(optsStop.expectedTaskId);
    if (Array.isArray(optsStop.expectedTaskIds)) {
      for (const tid of optsStop.expectedTaskIds) if (typeof tid === "string" && tid) expectedIds.add(tid);
    }
    const targetLaneSessionId = typeof optsStop.targetLaneSessionId === "string" && optsStop.targetLaneSessionId ? optsStop.targetLaneSessionId : null;
    const deferPersist = optsStop.deferPersist === true;
    const hasScopeGuard = Boolean(expectedJob || expectedIds.size > 0);
    const matchesTarget = (entry) => {
      if (!entry) return false;
      if (expectedJob && entry !== expectedJob) return false;
      if (expectedIds.size > 0) return Boolean(entry.taskId && expectedIds.has(entry.taskId));
      return true;
    };

    const session = relay.getSession(sessionId);
    const laneIds = !directOnly && session.groupLanes && typeof session.groupLanes === "object"
      ? Object.values(session.groupLanes).filter((id) => typeof id === "string" && store.state.sessions[id])
      : [];
    if (targetLaneSessionId && !laneIds.includes(targetLaneSessionId) && targetLaneSessionId !== sessionId) {
      throw fail(409, "目标成员通道不属于当前群聊");
    }
    if (laneIds.length) {
      if (targetLaneSessionId) {
        const laneRes = await stop(targetLaneSessionId, {
          expectedJob,
          expectedTaskId: optsStop.expectedTaskId || null,
          expectedTaskIds: expectedIds.size ? [...expectedIds] : null,
          deferPersist: true,
        }, true);
        if (typeof relay._syncGroupParentBusy === "function") relay._syncGroupParentBusy(session);
        relay.touchSession(session);
        const durability = persistStopTransition(deferPersist);
        relay.emitSession(session, { changedMessageIds: [] });
        return { ...laneRes, phase: laneRes.phase || "group_lane", ...durability };
      }

      // Older groups can execute a member directly on the parent, alongside
      // dedicated member lanes. Capture each execution before emitting updates.
      const active = [];
      for (const id of new Set([sessionId, ...laneIds])) {
        const entry = relay.getJob(id) || preparations.get(id);
        if (entry) active.push({ id, entry });
      }
      const targets = active.filter(({ entry }) => matchesTarget(entry));
      if (hasScopeGuard && !targets.length) {
        return { requested: false, confirmed: true, alreadyEnded: true, skippedNewerTask: active.length > 0, phase: "group_lanes" };
      }

      const prevRoundId = session.groupChat?.roundId || null;
      const currentRoundTasks = new Set(Array.isArray(session.groupChat?.activeTaskIds) ? session.groupChat.activeTaskIds : []);
      const coversCurrentRound = !expectedJob && !optsStop.expectedTaskId &&
        targets.some(({ entry }) => currentRoundTasks.has(entry.taskId)) &&
        active.every(({ entry }) => !currentRoundTasks.has(entry.taskId) || matchesTarget(entry));
      const shouldStopGroupChat = session.groupChat?.status === "active" && (!hasScopeGuard || coversCurrentRound);
      if (!hasScopeGuard && session.groupConcurrentRounds) {
        const stoppingIds = new Set(targets.map(({ entry }) => entry.taskId));
        for (const round of Object.values(session.groupConcurrentRounds)) {
          if (!round.activeTaskIds?.some(id => stoppingIds.has(id))) continue;
          delete session.groupConcurrentRounds[round.roundId];
          relay._cancelGroupLaneQueuedTasks?.(session.id, { roundId: round.roundId, onlySameRoundOrHandoff: true, handoffsOnly: true, deferPersist: true });
        }
        if (!Object.keys(session.groupConcurrentRounds).length) delete session.groupConcurrentRounds;
      }
      if (shouldStopGroupChat) {
        session.groupChat = { ...session.groupChat, status: "stopped", pending: [], activeTaskIds: [], updatedAt: relay.now() };
      }
      if ((!hasScopeGuard || shouldStopGroupChat) && typeof relay._cancelGroupLaneQueuedTasks === "function" && optsStop.cancelGroupQueue !== false) {
        try {
          relay._cancelGroupLaneQueuedTasks(session.id, {
            roundId: shouldStopGroupChat ? prevRoundId : null,
            onlySameRoundOrHandoff: true,
            deferPersist: true,
          });
        } catch (_) {}
      }
      if (targets.length) {
        const allBusyStopping = active.every(({ entry }) => matchesTarget(entry) || entry.stopRequested);
        if (allBusyStopping) session.stopState = "stopping";
        relay.touchSession(session);
        relay.emitSession(session, { changedMessageIds: [] });
        const results = await Promise.allSettled(targets.map(({ id, entry }) => stop(id, {
          expectedJob: entry,
          deferPersist: true,
        }, true)));
        const confirmed = results.every(r => r.status === "fulfilled" && r.value.confirmed);
        const failures = results.flatMap((r, i) => {
          const error = r.status === "rejected" ? redactString(String(r.reason?.message || r.reason)) : r.value.error;
          return error ? [{ sessionId: targets[i].id, error }] : [];
        });
        if (typeof relay._syncGroupParentBusy === "function") relay._syncGroupParentBusy(session);
        relay.touchSession(session);
        const durability = persistStopTransition(deferPersist);
        relay.emitSession(session, { changedMessageIds: [] });
        return { requested: true, confirmed, phase: "group_lanes", ...durability,
          ...(failures.length ? { error: failures.map(f => f.error).join("；"), failures } : {}) };
      }
      if (shouldStopGroupChat) {
        if (typeof relay._syncGroupParentBusy === "function") relay._syncGroupParentBusy(session);
        relay.touchSession(session);
        const durability = persistStopTransition(deferPersist);
        relay.emitSession(session, { changedMessageIds: [] });
        return { requested: true, confirmed: true, phase: "group_chat", ...durability };
      }
    }
    const job = relay.getJob(sessionId);
    if (!job || job.sessionId !== sessionId) {
      const preparation = preparations.get(sessionId);
      if (!preparation) {
        if (hasScopeGuard) {
          return { requested: false, confirmed: true, alreadyEnded: true };
        }
        if (laneIds.length) {
          if (typeof relay._syncGroupParentBusy === "function") relay._syncGroupParentBusy(session);
          relay.touchSession(session);
          const durability = persistStopTransition(deferPersist);
          relay.emitSession(session, { changedMessageIds: [] });
          return { requested: true, confirmed: true, phase: "group_chat", ...durability };
        }
        throw fail(409, "当前没有进行中的任务");
      }
      if (hasScopeGuard && !matchesTarget(preparation)) {
        return { requested: false, confirmed: true, alreadyEnded: true, skippedNewerTask: true };
      }
      preparation.stopRequested = true;
      preparation.controller.abort({ source: "user", phase: "preparing" });
      session.stopState = "stopping";
      relay.touchSession(session);
      relay.emitSession(session, { changedMessageIds: [] });
      const durability = persistStopTransition(deferPersist);
      return { requested: true, confirmed: false, phase: "preparing", ...durability };
    }
    if (hasScopeGuard && !matchesTarget(job)) {
      return { requested: false, confirmed: true, alreadyEnded: true, skippedNewerTask: true };
    }
    // Concurrent retries share one native interrupt. An unconfirmed attempt may be retried on this same turn.
    if (job.stopPromise) return { requested: true, confirmed: false };
    const requestStop = async () => {
    job.stopRequested = true;
    // A targeted stop may race a successful final. Suppress only this member's handoff.
    const stoppedTask = job.taskId && store.state.tasks?.[job.taskId];
    if (stoppedTask?.groupTurn && stoppedTask.sessionId === sessionId) stoppedTask.stopRequested = true;
    job.cancelConnect?.();
    if (!Number.isFinite(job.stopRequestedAtMs)) job.stopRequestedAtMs = relayNowMs();
    armStopGraceTimer(session, job);
    if (relay.managedAgents) void relay.managedAgents.cancelOwned(sessionId).catch(error => {
      session.managedCancellationError = redactString(String(error?.message || error));
      relay.touchSession(session); relay.persistControlState(); relay.emitSession(session, { changedMessageIds: [] });
    });
    const pendingList = [...job.pendingApprovals.values()];
    const hadUserInputs = job.pendingUserInputs && job.pendingUserInputs.size > 0;
    const hadInteractions = job.pendingInteractionRequests && job.pendingInteractionRequests.size > 0;
    relay._expireUserInputs(job, "stop");
    relay._expireInteractionRequests(job, "stop");
    for (const pending of pendingList) {
      relay._settlePending(pending, "stop");
    }
    session.stopState = "stopping";
    session.stopError = null;
    const msg = session.messages.find((m) => m.id === job.agentMsgId);
    if (msg && msg.status === "streaming") msg.status = "stopping";
    relay.touchSession(session);
    relay.emitSession(session, { changedMessageIds: msg ? [msg.id] : [] });
    persistStopTransition(deferPersist);

    if (pendingList.length || hadUserInputs || hadInteractions) {
      await new Promise((resolve) => setImmediate(resolve));
    }

    if (!job.ranTurn && typeof job.abortInitializing === "function") {
      try {
        await job.abortInitializing();
        return { confirmed: true, requested: true, phase: "initializing" };
      } catch (_) {
        return { confirmed: false, requested: true, phase: "initializing" };
      }
    }

    if (!job.adapter) {
      return { confirmed: false, requested: true };
    }

    let error = null;
    try {
      if ((job.protocol || relay._protocol(job.engine)) === "codex" && typeof job.adapter.turnInterrupt === "function") {
        if (!job.ranTurn) return { confirmed: false, requested: true, phase: "initializing" };
        // turn/start may already be on the wire, but a null turn id cannot
        // target it. Keep the original stop pending only for this attempt.
        const turnId = job.turnId || await new Promise(resolve => { job.awaitingStopTurn = resolve; });
        job.awaitingStopTurn = null;
        if (!turnId || job.turnId !== turnId || relay.getJob(sessionId) !== job || job.finalizing || job.closed) {
          return { confirmed: false, requested: true };
        }
        await job.adapter.turnInterrupt({ threadId: job.nativeId, turnId });
      } else if (typeof job.adapter.sessionCancel === "function") {
        // Expiring an approval above may already have ended the old turn.
        // ACP cancel targets the whole session, including a newly reused one.
        if (relay.getJob(sessionId) !== job || job.finalizing || job.closed) return { confirmed: false, requested: true };
        if (await job.adapter.sessionCancel(job.nativeId) === false) error = "原生连接不可用，未能发送停止请求";
      }
    } catch (err) {
      error = redactString(String(err.message || err));
    }

    if (relay.getJob(sessionId) !== job) {
      return { confirmed: false, requested: true };
    }
    if (error) {
      session.stopState = "unconfirmed";
      session.stopError = error;
      if (msg && msg.status === "stopping") msg.status = "streaming";
      relay.touchSession(session);
      relay.persistControlState();
      relay.emitSession(session, { changedMessageIds: msg ? [msg.id] : [] });
      return { confirmed: false, error };
    }
    return { confirmed: false, requested: true };
    };
    job.stopPromise = requestStop();
    const stopping = job.stopPromise;
    void stopping.finally(() => { if (job.stopPromise === stopping) job.stopPromise = null; }).catch(() => {});
    let timer;
    try {
      const receipt = await Promise.race([stopping, new Promise(resolve => {
        timer = setTimeout(() => resolve({ requested: true, confirmed: false }), Math.max(1, opts.stopReceiptTimeoutMs ?? 150));
      })]);
      return relay.persistenceHealth().writable ? receipt : { ...receipt, persisted: false, persistence: relay.persistenceHealth() };
    } finally { clearTimeout(timer); }
  };

  // Writes down that the runs of this conversation whose end was unknown are
  // over, and who established it (`by`). Returns the ids of the messages changed.
  function recordExecutionEnded(session, by, at, openError) {
    const messageIds = [];
    const restartTask = session.unverifiedRestartRecovery?.workflowTaskId;
    for (const msg of session.messages || []) {
      if (!msg || msg.role !== "agent" || msg.executionEnded === true) continue;
      if (restartTask && (session.unverifiedRestartRecovery.messageId
        ? msg.id !== session.unverifiedRestartRecovery.messageId : msg.taskId !== restartTask)) continue;
      const open = msg.status === "streaming" || msg.status === "stopping";
      if (!open && !msg.nativeRun && !Object.hasOwn(msg, "executionEnded")) continue;
      if (open) { msg.status = "interrupted"; if (!msg.error) msg.error = openError; }
      msg.executionEnded = true;
      msg.deliveryState = msg.status === "completed" ? "completed" : "confirmed_ended";
      if (msg.execution && Array.isArray(msg.execution.items)) {
        const terminalToolStatus = msg.status === "completed" ? "completed" : msg.status === "interrupted" ? "interrupted" : "failed";
        for (const item of msg.execution.items) {
          if (["running", "in_progress", "inProgress", "pending"].includes(item.status) && msg.status !== "completed") {
            item.status = terminalToolStatus;
          }
          if (item.collaboration?.source === "claude-native" && ["running", "in_progress", "pending"].includes(item.collaboration.status)) {
            item.collaboration = { ...item.collaboration, status: terminalToolStatus };
          }
        }
        msg.executionSummary = summarizeExecution(msg.execution, msg.status);
      }
      if (msg.errorInfo) msg.errorInfo = normalizeErrorInfo(msg.errorInfo, { executionEnded: true });
      if (msg.errorInfo) msg.errorInfo.executionEnded = true;
      msg.executionEndConfirmation = { by, at };
      msg.finishedAt = msg.finishedAt || at;
      messageIds.push(msg.id);
    }
    // A started task whose message is now settled may be continued again.
    const settled = new Set(messageIds);
    for (const task of Object.values(store.state.tasks || {})) {
      if (!task || task.sessionId !== session.id || task.executionEnded === true) continue;
      if (["queued", "running", "starting", "stopping"].includes(task.status) || !task.startedAt) continue;
      if (restartTask ? task.id !== restartTask : task.responseMessageId && !settled.has(task.responseMessageId)) continue;
      task.executionEnded = true;
      if (restartTask) task.executionEndConfirmation = { by, at };
      task.deliveryState = task.status === "completed" ? "completed" : "confirmed_ended";
      if (task.errorInfo) task.errorInfo = { ...normalizeErrorInfo(task.errorInfo), executionEnded: true };
      if (typeof relay.emitTask === "function") relay.emitTask(task);
    }
    if (restartTask) delete session.unverifiedRestartRecovery;
    return messageIds;
  }

  // A turn cut short by a normal quit, whose engine process this service closed
  // and saw exit. It is an ordinary interruption: the "connection lost, result
  // unknown" diagnosis that the closing transport produced does not apply.
  const QUIT_NOTE = "服务关闭时这一轮没有执行完";
  function endedByQuit(msg) {
    msg.status = "interrupted";
    msg.error = QUIT_NOTE;
    delete msg.errorCode;
    delete msg.errorAction;
    delete msg.errorInfo;
    msg.executionEnded = true;
    msg.executionEndConfirmation = { by: "runtime_closed", at: relay.now() };
    msg.finishedAt = msg.finishedAt || msg.executionEndConfirmation.at;
  }

  // "结束待核对" normally clears itself when the engine reports the exact turn's
  // terminal. Two situations never produce one: the engine process died (or its
  // transport closed) while the service kept running, and a service restart,
  // after which no handle to the old process exists. Both used to leave the
  // conversation — and, through its concurrency reservation, possibly every
  // other conversation — refused for good. This is the explicit way out.
  //   · A parked attempt still held by this service: its own engine process is
  //     closed first and the lock is released only when that exit is confirmed.
  //   · After a restart: nothing can be observed, so it is the user's statement.
  // A turn that is still being awaited is not touched; stop it instead.
  relay.confirmExecutionEnded = async function confirmExecutionEnded(sessionId) {
    const session = relay.getSession(sessionId);
    const job = relay.getJob(sessionId);
    const stopOverdue = Boolean(job && job.stopRequested && (
      job.stopGraceElapsed
      || (Number.isFinite(job.stopRequestedAtMs) && relayNowMs() - job.stopRequestedAtMs >= stopForceCloseGraceMs())
    ));
    if (session.stopState !== "unconfirmed" && !(stopOverdue && session.stopState === "stopping")) {
      throw fail(409, "这个会话没有待核对的执行");
    }
    if (job && job.releasePromise) return job.releasePromise;
    const release = async () => {
      let by = "user", warning = null;
      if (job) {
        const canForceStopClose = Boolean(job.stopRequested && (
          job.stopGraceElapsed
          || (Number.isFinite(job.stopRequestedAtMs) && relayNowMs() - job.stopRequestedAtMs >= stopForceCloseGraceMs())
        ));
        if ((!job.awaitingConfirmation && !canForceStopClose) || job.finalizing) {
          throw fail(409, "这一轮还在执行，请先停止，等它停下后再确认");
        }
        if (job.stopGraceTimer) { clearTimeout(job.stopGraceTimer); job.stopGraceTimer = null; }
        try {
          const closeOpts = canForceStopClose ? { force: true } : undefined;
          const closed = await relay._closeRuntime(sessionId, closeOpts);
          if (closed && closed.cleanupVerified === false) warning = closed.warning || null;
          if (job.adapter && typeof job.adapter.close === "function") {
            const result = await relay._closeAdapter(job.adapter, closeOpts);
            if (result && result.cleanupVerified === false) warning = result.warning || warning;
          }
        } catch (err) {
          throw fail(409, `引擎进程是否已退出没有得到确认，暂不能解除：${redactString(String(err.message || err))}`);
        }
        by = "runtime_closed";
        const confirmedAt = relay.now();
        if (!job.awaitingConfirmation && canForceStopClose) {
          job.confirmedEndedByUserStop = { by, at: confirmedAt };
        }
        // The exact terminal may have arrived while the process was closing.
        if (relay.getJob(sessionId) !== job && session.stopState !== "unconfirmed") {
          relay._backendServices?.scheduler?.kick?.();
          return { confirmed: true, by: "native", messageIds: [], warning };
        }
        if (!canForceStopClose && session.stopState !== "unconfirmed") {
          relay._backendServices?.scheduler?.kick?.();
          return { confirmed: true, by: "native", messageIds: [], warning };
        }
        job.awaitingConfirmation = false;
        job.consumeEvents = false;
        job.awaitingStopTurn?.(null);
        relay.jobs.delete(sessionId);
      } else if (session.busy) {
        throw fail(409, "这一轮还在执行，请先停止，等它停下后再确认");
      }
      const at = relay.now();
      const messageIds = recordExecutionEnded(session, by, at, "这一轮没有执行完");
      session.busy = false;
      session.stopState = null;
      session.stopError = null;
      relay.touchSession(session, { now: at });
      relay.saveNow();
      relay.emitSession(session, { changedMessageIds: messageIds });
      if (job) relay._settlePendingGroupOutcome?.(session, job);
      relay._backendServices?.scheduler?.kick?.();
      return { confirmed: true, by, messageIds, warning };
    };
    if (!job) return release();
    job.releasePromise = release();
    try { return await job.releasePromise; }
    finally { job.releasePromise = null; }
  };

  relay.notifyPiNewInput = function notifyPiNewInput(sessionId) {
    const job = relay.getJob(sessionId);
    if (!job || job.protocol !== "pi-sdk") return;
    job.newInputPending = true;
    return job.adapter?.stopOutputContinuation?.("new_input");
  };

  const steerPending = value => ["submitting", "unknown"].includes(value?.steerDelivery?.state);
  const steerError = (message, state, code) => Object.assign(fail(409, message), {
    code: code || (state === "unknown" ? "STEER_DELIVERY_UNKNOWN" : "STEER_REJECTED"), deliveryState: state,
    ...(state === "rejected" ? { fallback: "queue" } : {}),
  });
  function groupSteerOwner(lane) {
    const parentId = lane.groupLane?.parentSessionId, memberId = lane.groupLane?.memberId;
    if (!parentId || !memberId || lane.parentSessionId !== parentId || lane.panelSideChatOf) return null;
    const parent = store.state.sessions[parentId];
    return parent?.groupLanes?.[memberId] === lane.id && parent.spaceId === lane.spaceId ? parent : null;
  }

  function recordOriginalSteer(original, kind, memberId, fields) {
    if (kind !== "broadcast") return Object.assign(original, fields);
    // A broadcast has one public message but may reach different native turns.
    original.steer = true;
    original.groupSteerDeliveries = { ...original.groupSteerDeliveries, [memberId]: fields };
    return original;
  }

  relay._restoreGroupSteers = function restoreGroupSteers(lane) {
    if (!lane.groupLane || lane.groupLane.steerProjectionVersion === 1) return;
    const parent = groupSteerOwner(lane);
    if (!parent) return;
    const memberId = lane.groupLane.memberId;
    const recovered = [], inserts = [];
    let parentById;
    for (const m of lane.messages || []) {
      if (m?.role !== "user" || !m.steer || !m.steerRequestId || !m.expectedTurnId || typeof m.createdAt !== "string") continue;
      const task = m.steerQueuedTaskId && store.state.tasks[m.steerQueuedTaskId];
      const receipt = lane.steerDeliveries?.[m.steerRequestId] || (task?.sessionId === lane.id && task.steerDelivery);
      if (receipt?.state !== "accepted" || receipt.messageId !== m.id || receipt.requestId !== m.steerRequestId ||
          receipt.expectedTurnId !== m.expectedTurnId || (receipt.queuedTaskId && receipt.queuedTaskId !== m.steerQueuedTaskId)) continue;
      parentById ||= new Map(parent.messages.map(row => [row.id, row]));
      if (parentById.has(m.id)) continue;
      const turn = task?.sessionId === lane.id && task.groupTurn;
      const original = turn && ["initial", "broadcast"].includes(turn.kind) && parentById.get(turn.triggerUserMessageId);
      if (m.steerQueuedTaskId && (original?.role !== "user" || original.groupRoundId !== turn?.roundId)) continue;
      const fields = { steer: true, steerRequestId: m.steerRequestId, expectedTurnId: m.expectedTurnId,
        steerQueuedTaskId: m.steerQueuedTaskId || null, laneSessionId: lane.id, laneMessageId: m.id, memberId };
      for (const key of ["steerReplyId", "steerReplyChars", "steerReplyBoundary", "steerQuestionItemId"])
        if (Object.hasOwn(m, key)) fields[key] = m[key];
      if (m.memberSnapshot?.memberId === memberId) fields.memberSnapshot = m.memberSnapshot;
      if (original) {
        if (original.laneMessageId === m.id || original.groupSteerDeliveries?.[memberId]?.laneMessageId === m.id) continue;
        recordOriginalSteer(original, turn.kind, memberId, fields);
        recovered.push(original.id);
      } else {
        inserts.push({ ...m, ...fields });
        recovered.push(m.id);
      }
    }
    if (inserts.length) {
      inserts.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      const merged = [];
      let i = 0;
      for (const existing of parent.messages) {
        while (i < inserts.length && inserts[i].createdAt < existing.createdAt) merged.push(inserts[i++]);
        merged.push(existing);
      }
      parent.messages = merged.concat(inserts.slice(i));
    }
    if (recovered.length) {
      advanceGroupLaneHistory(parent, memberId, recovered);
      relay.touchSession(parent);
    }
    lane.groupLane.steerProjectionVersion = 1;
  };

  relay.steer = async function steer(sessionId, body, internal = {}) {
    const origin = relay.getSession(sessionId);
    const laneId = body?.laneSessionId;
    if (laneId != null) {
      const lane = typeof laneId === "string" && Object.hasOwn(store.state.sessions, laneId) && store.state.sessions[laneId];
      const owner = laneId === origin.id ? origin.groupParentMemberId || relay.getJob(origin.id)?.memberId : lane?.groupLane?.memberId;
      if (!lane || !body.memberId || owner !== body.memberId || (lane !== origin && groupSteerOwner(lane) !== origin)) {
        throw Object.assign(fail(409, "收件成员的会话已改变，请重新选择收件人"), { deliveryState: "rejected" });
      }
      sessionId = laneId;
    }
    const session = relay.getSession(sessionId);
    const job = relay.getJob(sessionId);
    const parent = groupSteerOwner(session);
    const groupMemberId = parent ? session.groupLane.memberId : session.groupParentMemberId || (laneId === session.id && body.memberId);
    const visibleOwner = parent || (groupMemberId ? session : null);
    const queuedTask = internal.queuedTaskId && store.state.tasks[internal.queuedTaskId];
    const queuedTurn = queuedTask?.sessionId === sessionId && queuedTask.groupTurn;
    const triggerId = ["broadcast", "initial"].includes(queuedTurn?.kind) && queuedTurn.triggerUserMessageId;
    const originalUser = triggerId && visibleOwner?.messages.findLast(m => m.role === "user" && m.id === triggerId && m.groupRoundId === queuedTurn.roundId);
    const visibleMessage = message => origin === parent && message
      ? (originalUser || parent.messages.findLast(m => m.id === message.id) || message)
      : message;
    const text = body && typeof body.text === "string" ? body.text.trim() : "";
    const wantIds = Array.isArray(body?.attachments) ? body.attachments.map(id => String(id || "").trim()).filter(Boolean) : [];
    const refIds = Array.isArray(body?.references) ? body.references.map(r => (typeof r === "string" ? r.trim() : String(r?.id || "").trim())).filter(Boolean) : [];
    const drafts = [];
    let draftFiles;
    if (!originalUser && !internal.queuedTaskId && !body?.keepDraft) {
      const submittedIds = new Set([...wantIds, ...refIds]);
      const ids = (origin.draftAttachments || []).map(file => file.id).filter(id => submittedIds.has(id));
      if (ids.length) draftFiles = { sessionId: origin.id, rev: origin.rev || 0, ids };
      for (const owner of new Set([session, parent, origin])) {
        if (!owner || (owner !== origin && !owner.draftAttachments?.some(file => submittedIds.has(file.id)))) continue;
        const submitted = { text: owner === origin ? text : undefined, attachments: wantIds };
        captureSubmittedDraft(owner, submitted);
        drafts.push([owner, submitted]);
      }
    }
    const directiveText = internal[USER_PROMPT] ?? body?.text ?? "";
    const accepted = internal[ACCEPTED_TARGETS];
    const targetText = accepted?.text ?? directiveText;
    const seenAtt = new Set([...wantIds, ...refIds].filter(Boolean));
    let attached, selectionKey, targetContext = "";
    try {
      selectionKey = requestKey(body || {}, targetText);
      // Resolve only new submissions, before the synchronous receipt check and
      // reservation. A retry can read its ACK even after the host is removed.
      const id = body?.clientRequestId;
      attached = currentAttachments(seenAtt, origin.id, message => steerError(message, "rejected"));
      const verifyFiles = attached.some(byPath);
      if ((verifyFiles || selectionKey || accepted?.hash) && !Object.hasOwn(session.steerDeliveries || {}, id) &&
          !session.messages.some(m => m.steer && (m.steerRequestId === id || (groupMemberId && m.groupSteerDeliveries?.[groupMemberId]?.steerRequestId === id)))) {
        if (seenAtt.size) steeringAttachments.add(seenAtt);
        try {
          if (selectionKey || accepted?.hash) {
            const targets = await resolveAcceptedTargets(relay.sshWorkspace, body.sshHostIds, targetText, accepted?.hash);
            targetContext = sshTargetsContext(targets);
          }
          for (const file of attached) if (byPath(file)) await verifyLocalFile(file);
        } finally {
          steeringAttachments.delete(seenAtt);
        }
        if (relay.getJob(sessionId) !== job || relay.getSession(sessionId) !== session || relay.getSession(origin.id) !== origin ||
            groupSteerOwner(session) !== parent || (laneId && parent && parent.groupLanes?.[groupMemberId] !== session.id)) {
          throw steerError(verifyFiles ? "附件核对期间会话或轮次已改变" : "主机核对期间会话或轮次已改变", "rejected");
        }
      }
    } catch (error) {
      throw Object.assign(error, { deliveryState: "rejected", nativeAccepted: false, delivered: false });
    }
    if (!text && !attached.length) throw fail(400, "请输入插话内容或添加附件");
    if (typeof body?.expectedTurnId !== "string" || !body.expectedTurnId) throw Object.assign(fail(400, "引导需要准确轮次，请刷新取得当前轮次"), { deliveryState: "rejected" });
    const requestId = body?.clientRequestId;
    if (typeof requestId !== "string" || !requestId || requestId.length > 200 || ["__proto__", "constructor", "prototype"].includes(requestId)) throw fail(400, "无效的引导请求编号");
    if (laneId && visibleOwner) {
      const peers = [visibleOwner.id, ...Object.values(visibleOwner.groupLanes || {})];
      if (peers.some(id => id !== session.id && Object.hasOwn(store.state.sessions[id]?.steerDeliveries || {}, requestId))) {
        throw Object.assign(fail(409, "这次发送已绑定另一位成员"), { deliveryState: "rejected" });
      }
    }
    if (internal.imageEvidence && attached.some(file => file.kind === "image")) {
      relay.assertQueuedImageEvidence?.(sessionId, attached.filter(file => file.kind === "image").map(file => file.id), internal.imageEvidence);
      for (const file of attached) if (file.kind === "image") {
        const match = internal.imageEvidence.images.find(image => image.id === file.id);
        if (match) file.sha256 = match.sha256;
      }
    }
    const receipts = session.steerDeliveries || (session.steerDeliveries = {});
    const prior = Object.hasOwn(receipts, requestId) ? receipts[requestId] : null;
    const expectedTurnId = body.expectedTurnId;
    const questionId = body.expectedQuestionItemId;
    const replyId = body.expectedReplyId;
    const answering = questionId !== undefined || replyId !== undefined;
    if (answering && (typeof questionId !== "string" || !questionId || questionId.length > 256 ||
        typeof replyId !== "string" || !replyId || replyId.length > 256)) {
      throw Object.assign(fail(400, "回答需要原提问和原消息编号"), { deliveryState: "rejected" });
    }
    const attFingerprint = attached.length ? attached.map(a => [a.id, a.sha256 || null]) : null;
    const identity = [text, expectedTurnId, body?.memberId ?? session.memberId ?? null, internal.queuedTaskId || null];
    if (body.literalBody === true) identity.push({ literalBody: true });
    if (attFingerprint) identity.push(attFingerprint);
    if (answering) identity.push({ replyId, questionId });
    if (selectionKey) identity.push({ selectionKey });
    const fingerprint = crypto.createHash("sha256").update(JSON.stringify(identity)).digest("hex");
    if (prior) {
      if (prior.requestId !== requestId || prior.expectedTurnId !== expectedTurnId
        || (prior.queuedTaskId ?? null) !== (internal.queuedTaskId ?? null)
        || prior.fingerprint !== fingerprint || (body.expectedTaskId != null && prior.taskId !== body.expectedTaskId)) {
        throw Object.assign(fail(409, "引导请求编号已被不同内容使用"), { deliveryState: "rejected" });
      }
      if (prior.state === "accepted") {
        const acceptedMsg = session.messages.find(m => m.id === prior.messageId) || null;
        internal.onAccepted?.(acceptedMsg);
        if (prior.persistencePending) {
          delete prior.persistencePending;
          delete prior.persistenceError;
          prior.updatedAt = relay.now();
          relay.touchSession(session);
          try {
            relay.saveNow();
          } catch (saveErr) {
            const errText = redactString(typeof saveErr?.message === "string" && saveErr.message ? saveErr.message : String(saveErr)).slice(0, 500);
            prior.persistencePending = true;
            prior.persistenceError = errText;
            prior.updatedAt = relay.now();
            relay.emitSession(session, { changedMessageIds: [] });
            throw Object.assign(saveErr, {
              nativeAccepted: true,
              deliveryState: "accepted",
              steerMessage: visibleMessage(acceptedMsg),
              delivery: { ...prior },
            });
          }
          relay.emitSession(session, { changedMessageIds: [] });
        }
        const message = visibleMessage(acceptedMsg);
        return { message, delivery: { ...prior, messageId: message?.id || prior.messageId } };
      }
      throw steerError(prior.error || "这条引导已有回执，请核对原轮次", prior.state === "rejected" ? "rejected" : "unknown");
    }
    const previousMessage = session.messages.find(m => m.steer && (m.steerRequestId === requestId ||
      (groupMemberId && m.groupSteerDeliveries?.[groupMemberId]?.steerRequestId === requestId)));
    if (previousMessage) {
      const priorInput = previousMessage.groupSteerDeliveries?.[groupMemberId] || previousMessage;
      const prevAttIds = (previousMessage.attachments || []).map(a => a && a.id).filter(Boolean);
      const wantAttIds = attached.map(a => a.id);
      if (previousMessage.text !== text || priorInput.expectedTurnId !== expectedTurnId || (priorInput.steerQueuedTaskId || null) !== (internal.queuedTaskId || null) ||
          (priorInput.steerSelectionKey || null) !== selectionKey ||
          (priorInput.steerLiteralBody === true) !== (body.literalBody === true) ||
          (answering && (priorInput.steerQuestionItemId !== questionId || priorInput.steerReplyId !== replyId)) ||
          JSON.stringify(prevAttIds) !== JSON.stringify(wantAttIds)) {
        throw Object.assign(fail(409, "引导请求编号已被不同内容使用"), { deliveryState: "rejected" });
      }
      const message = visibleMessage(previousMessage);
      return { message, delivery: { state: "accepted", requestId, expectedTurnId, messageId: message.id } };
    }
    if (steerPending(session)) throw steerError("上一条引导的受理结果待核对，请先核对原轮次", "unknown");
    if (answering) {
      // Bind to the original lane message, not whatever the model asked most
      // recently while this client was preparing its response.
      const asked = session.messages.findLast(m => m.id === replyId && m.role === "agent");
      if (!asked || asked.turnId !== expectedTurnId || asked.asyncQuestionItemId !== questionId ||
          !asked.asyncQuestions?.length || (body.expectedTaskId != null && asked.taskId !== body.expectedTaskId) ||
          (job && (job.protocol !== "codex" || job.agentMsgId !== replyId || job.turnId !== expectedTurnId))) {
        throw Object.assign(fail(409, "原问题或轮次已变化，请核对最新问题"), { deliveryState: "rejected" });
      }
      if (session.messages.some(m => m.steer && m.steerQuestionItemId === questionId &&
          m.steerReplyId === replyId && m.expectedTurnId === expectedTurnId)) {
        throw Object.assign(fail(409, "这个问题已收到回答，请勿重复提交"), { deliveryState: "rejected" });
      }
      if ((!job && asked.status === "completed") || (job && !job.stopRequested && !job.awaitingConfirmation &&
          (job.closingTurnId === expectedTurnId || asked.executionEnded === true))) {
        throw steerError("提问轮次已收尾，回答可发到下一轮", "rejected", "STEER_TURN_CLOSED");
      }
    }
    if (!job || !session.busy || job.stopRequested || job.awaitingConfirmation || session.stopState === "unconfirmed") throw steerError("当前没有运行中的任务", "rejected");
    if (body.memberId && job.memberId && job.memberId !== body.memberId) {
      throw Object.assign(fail(409, "正在执行的任务属于另一位成员"), { deliveryState: "rejected" });
    }
    if (body?.expectedTaskId != null && body.expectedTaskId !== job.taskId) throw steerError("正在执行的任务已改变", "rejected");
    if (job.nativeCommand) throw steerError("原生命令执行期间不能插话，请加入队列", "rejected", "COMMAND_STEER_UNSUPPORTED");
    if (parseSwarmTask(directiveText) !== null) throw steerError("蜂群任务请单独发起新一轮", "rejected", "COMMAND_STEER_UNSUPPORTED");
    if (relay.sshChat.freezeTurn(sessionId)?.bindingId !== job.sshTurnBinding?.bindingId) {
      throw steerError("已运行回合与当前 SSH 绑定不同，请排队发送", "rejected", "SSH_BINDING_CHANGED");
    }
    try { validateSpaceExecution(relay, session, { ...job, model: job.model || null, memberId: body?.memberId ?? session.memberId ?? null }); }
    catch (err) { throw steerError(redactString(String(err?.message || err)), "rejected"); }
    const adapter = job.adapter;
    if (job.protocol === "pi-sdk") {
      const stopped = relay.notifyPiNewInput(sessionId);
      if (stopped?.wasContinuing) throw steerError("正在停止自动续接，新输入将排到下一轮", "rejected");
    }
    if (!adapter || adapter.canSteer !== true || typeof adapter.turnSteer !== "function" || !job.consumeEvents || !job.turnId) throw steerError("这个智能体不支持运行中插话", "rejected");
    if (typeof expectedTurnId !== "string" || !expectedTurnId || expectedTurnId !== job.turnId) throw steerError("正在执行的轮次已改变，请保留排队并重新核对", "rejected");
    const reply = session.messages.findLast(m => m.id === job.agentMsgId && m.role === "agent");
    if (job.closingTurnId === expectedTurnId || reply?.executionEnded) {
      throw Object.assign(steerError("当前回复正在收尾，请接到下一轮", "rejected"), { delivered: false, nativeAccepted: false });
    }
    // Snapshot before the RPC: the final output can precede its acknowledgement.
    const activityTail = reply?.execution?.activity?.at(-1);
    const replyLink = reply ? {
      steerReplyId: reply.id, steerReplyChars: (reply.text || "").length,
      // Only offsets, never a copy of the transcript. Each recipient may be
      // at a different point in its native turn when a broadcast arrives.
      steerReplyBoundary: {
        activityId: activityTail?.id ?? null, activityChars: activityTail?.text?.length || 0,
        itemCount: reply.execution?.items?.length || 0, finalChars: reply.finalText?.length || 0,
      },
    } : {};
    if (answering) replyLink.steerQuestionItemId = questionId;
    const directive = extractPromptDirective(directiveText, { collaborationMode: body.collaborationMode });
    let steerText = text + targetContext + (directive?.promptSuffix || "");
    try {
      const plugin = body.literalBody !== true && relay.resolvePluginCommand(session, job.engine, directiveText, internal[PLUGIN_BINDING]);
      if (plugin) steerText = "用户消息：\n" + steerText + "\n\n" + plugin.context;
    } catch (error) {
      throw Object.assign(error, { deliveryState: "rejected", nativeAccepted: false, delivered: false });
    }
    let steerPayload;
    try {
      if (job.protocol === "codex") {
        if (attached.some(a => a.kind === "image")) validateImageFiles(attached);
        const codexInput = attached.length ? buildCodexInput(steerText, attached) : [{ type: "text", text: steerText }];
        steerPayload = { threadId: job.nativeId, expectedTurnId, input: codexInput };
      } else if (job.protocol === "pi-sdk") {
        const piBuilt = attached.length ? buildPiPrompt(steerText, attached, adapter) : { text: steerText, images: [] };
        steerPayload = {
          sessionId: job.nativeId, turnId: expectedTurnId, expectedTurnId,
          text: piBuilt.text,
          ...(piBuilt.images.length ? { images: piBuilt.images } : {}),
          input: [{ type: "text", text: piBuilt.text }],
        };
      } else if (job.protocol === "acp" && adapter.antigravityTransport === "native-acp") {
        if (/^\s*[/／](?:ssh|plan|goal|review|swarm)(?:\s|$)/i.test(steerText)) steerText = "用户消息：\n" + steerText;
        steerPayload = { sessionId: job.nativeId, expectedTurnId, prompt: buildGrokPrompt(steerText, attached, adapter) };
      } else {
        const inputItems = attached.length ? buildCodexInput(steerText, attached) : [{ type: "text", text: steerText }];
        steerPayload = { sessionId: job.nativeId, turnId: expectedTurnId, expectedTurnId, text: steerText, input: inputItems };
      }
    } catch (err) {
      throw steerError(redactString(String(err?.message || err)), "rejected");
    }
    // Bound receipts while retaining every action in the current turn. Accepted
    // inputs also carry their request id, so pruned old actions never replay.
    for (const [key, value] of Object.entries(receipts)) {
      if (Object.keys(receipts).length < 128) break;
      if (!["submitting", "unknown"].includes(value?.state) && value?.expectedTurnId !== expectedTurnId) delete receipts[key];
    }
    if (Object.keys(receipts).length >= 128) throw steerError("本轮引导记录已达到上限，请保留排队消息", "rejected");
    const prevSessionSteerDelivery = session.steerDelivery;
    const receipt = { requestId, expectedTurnId, nativeId: job.nativeId, taskId: job.taskId || null, queuedTaskId: internal.queuedTaskId || null, fingerprint, state: "submitting", startedAt: relay.now(), updatedAt: relay.now() };
    // A lost ACK can be reconciled after a restart. Pin only the originating
    // draft's ids and revision, never its content or an invented user bubble.
    if (draftFiles) receipt.draftFiles = draftFiles;
    receipts[requestId] = receipt; session.steerDelivery = receipt;
    relay.touchSession(session);
    try {
      relay.saveNow();
    } catch (saveErr) {
      delete receipts[requestId];
      if (prevSessionSteerDelivery === undefined) delete session.steerDelivery;
      else session.steerDelivery = prevSessionSteerDelivery;
      throw Object.assign(saveErr, {
        deliveryState: "rejected",
        nativeAccepted: false,
        delivered: false,
        preDispatchPersistenceFailed: true,
      });
    }
    if (seenAtt.size) steeringAttachments.add(seenAtt);
    relay.emitSession(session, { changedMessageIds: [] });
    try {
      const acknowledgement = await adapter.turnSteer(steerPayload);
      if (typeof acknowledgement?.turnId !== "string" || acknowledgement.turnId !== expectedTurnId) throw Object.assign(new Error("原生引导回执未确认同一轮次"), { code: "STEER_ACK_INVALID" });
    } catch (err) {
      const rejected = Boolean(
        err?.rpcError
        || err?.fallback === "queue"
        || err?.steerRejected === true
        || err?.delivered === false
        || ["COMMAND_STEER_UNSUPPORTED", "PI_NOT_RUNNING", "PI_OUTPUT_CONTINUATION_NEW_INPUT", "PI_IMAGE_UNSUPPORTED"].includes(err?.code)
      );
      receipt.state = rejected ? "rejected" : "unknown";
      if (rejected) delete receipt.draftFiles;
      receipt.updatedAt = relay.now(); receipt.error = redactString(String(err?.message || err)).slice(0, 1000);
      // Settle the queue projection before saving, just like the ACK path.
      internal.onFailure?.(receipt);
      relay.touchSession(session);
      let saveFailed = null;
      try {
        relay.saveNow();
      } catch (saveErr) {
        saveFailed = saveErr;
        receipt.persistencePending = true;
        receipt.persistenceError = redactString(String(saveErr?.message || saveErr)).slice(0, 500);
      }
      relay.emitSession(session, { changedMessageIds: [] });
      const error = steerError(
        rejected
          ? (saveFailed ? `当前轮次未受理引导（状态暂未落盘）：${receipt.error}` : `当前轮次未受理引导：${receipt.error}`)
          : (saveFailed ? `引导受理结果待核对（状态暂未落盘）：${receipt.error}；请核对原轮次，不要重复发送` : `引导受理结果待核对：${receipt.error}；请核对原轮次，不要重复发送`),
        receipt.state
      );
      if (err?.rpcError) error.rpcError = { code: err.rpcError.code };
      if (rejected) {
        error.delivered = false;
        error.nativeAccepted = false;
        if (err?.fallback === "queue") error.fallback = "queue";
      }
      if (rejected && err?.code && /^[A-Z][A-Z0-9_]{0,80}$/.test(err.code)) error.code = err.code;
      if (saveFailed) {
        error.persistencePending = true;
        error.persistenceCode = saveFailed?.code || "STORE_DURABILITY_FAILED";
        error.delivery = { ...receipt };
      }
      throw error;
    } finally {
      steeringAttachments.delete(seenAtt);
    }
    const publicAtt = attached.map(publicAttachment);
    const recipient = groupMemberId && store.state.spaces?.[session.spaceId]?.members?.find(m => m.id === groupMemberId);
    const fields = { steer: true, steerRequestId: requestId, steerQueuedTaskId: internal.queuedTaskId || null, expectedTurnId, ...replyLink,
      ...(selectionKey ? { steerSelectionKey: selectionKey } : {}),
      ...(body.literalBody === true ? { steerLiteralBody: true } : {}),
      ...(groupMemberId ? { memberId: groupMemberId } : {}),
      ...(recipient ? { memberSnapshot: { memberId: recipient.id, name: recipient.name, engine: recipient.engine } } : {}) };
    const acceptOriginal = delivery => recordOriginalSteer(originalUser, queuedTurn.kind, groupMemberId, delivery);
    const message = !parent && originalUser ? acceptOriginal(fields) : {
      id: newId("m"), role: "user", text, ...(publicAtt.length ? { attachments: publicAtt } : {}), ...fields, createdAt: relay.now(),
    };
    // A successful ACK remains valid even if the native turn ended in flight.
    // Queue consumption runs before this durable save, never in a later write.
    markDelivered(session, job.engine, [message]);
    if (message !== originalUser) session.messages.push(message);
    let mirrored = null;
    if (parent) {
      // The queued user bubble already owns the original text and attachments.
      // A direct steer uses the same message identity in both timelines.
      const delivery = { ...fields,
        laneSessionId: session.id, laneMessageId: message.id, memberId: groupMemberId,
      };
      mirrored = originalUser ? acceptOriginal(delivery) : { ...message, ...delivery };
      if (!originalUser) parent.messages.push(mirrored);
      relay.touchSession(parent, { activity: true });
    }
    if (visibleOwner) advanceGroupLaneHistory(visibleOwner, groupMemberId, [(mirrored || message).id]);
    for (const [owner, submitted] of drafts) consumeSubmittedDraft(owner, submitted, seenAtt);
    delete receipt.draftFiles;
    receipt.state = "accepted"; receipt.messageId = message.id; receipt.updatedAt = relay.now();
    internal.onAccepted?.(message);
    relay.touchSession(session, { activity: true });
    try {
      relay.saveNow();
    } catch (saveErr) {
      // Native already accepted this steer (called once). Preserve the accepted
      // state consistently across session and task rather than misclassifying it
      // as unknown, so retrying or reconciling persists without a second native call.
      const errText = redactString(typeof saveErr?.message === "string" && saveErr.message ? saveErr.message : String(saveErr)).slice(0, 500);
      receipt.persistencePending = true;
      receipt.persistenceError = errText;
      if (mirrored) relay.emitSession(parent, { changedMessageIds: [mirrored.id] });
      relay.emitSession(session, { changedMessageIds: [message.id] });
      throw Object.assign(saveErr, {
        nativeAccepted: true,
        deliveryState: "accepted",
        steerMessage: visibleMessage(message),
        delivery: { ...receipt },
      });
    }
    if (mirrored) relay.emitSession(parent, { changedMessageIds: [mirrored.id] });
    relay.emitSession(session, { changedMessageIds: [message.id] });
    const delivered = visibleMessage(message);
    return { message: delivered, delivery: { ...receipt, messageId: delivered.id } };
  };

  relay.resolveSteerDelivery = function resolveSteerDelivery(sessionId, body, internal = {}) {
    let session = relay.getSession(sessionId);
    if (body?.requestId && !Object.hasOwn(session.steerDeliveries || {}, body.requestId) && session.groupLanes) {
      const lanes = Object.values(session.groupLanes).map(id => store.state.sessions[id]).filter(lane =>
        lane && groupSteerOwner(lane) === session && Object.hasOwn(lane.steerDeliveries || {}, body.requestId));
      if (lanes.length === 1) session = lanes[0];
    }
    const receipts = session.steerDeliveries || {};
    const receipt = body && Object.hasOwn(receipts, body.requestId) && receipts[body.requestId];
    const reconcilingAccepted = Boolean(receipt && receipt.state === "accepted" && body?.confirmedByUser === true && body?.resolution === "accepted" && (internal.onResolved || receipt.persistencePending));
    if (!receipt || (receipt.state !== "unknown" && !reconcilingAccepted) || body.confirmedByUser !== true || !["accepted", "not-delivered"].includes(body.resolution)) throw fail(409, "只有核对过的未知引导可按原请求编号处理");
    if (receipt.queuedTaskId && !internal.onResolved) throw fail(409, "请从原排队消息核对这条引导");
    // Manual confirmation has no native side effect. Commit it with the queue
    // projection or leave both pending so the user can retry the same decision.
    const before = { steerDelivery: session.steerDelivery, rev: session.rev, updatedAt: session.updatedAt };
    const resolved = { ...receipt, state: body.resolution === "accepted" ? "accepted" : "rejected",
      confirmedBy: "user", resolution: body.resolution, updatedAt: relay.now() };
    if (resolved.state === "rejected") delete resolved.draftFiles;
    const draftPin = resolved.draftFiles;
    const owner = draftPin && (draftPin.sessionId === session.id ? session : groupSteerOwner(session));
    let beforeDraft;
    if (owner && owner.id === draftPin.sessionId && receipt.state === "unknown" && Array.isArray(draftPin.ids)) {
      const sent = new Set(draftPin.ids);
      for (const task of Object.values(store.state.tasks || {})) {
        const recalled = task?.recalledDraft;
        if (recalled?.sessionId !== owner.id || !(recalled.rev > draftPin.rev)) continue;
        for (const id of recalled.attachmentIds || task.input?.attachments || []) sent.delete(id);
      }
      if (owner.draftAttachments?.some(a => sent.has(a.id))) {
        beforeDraft = { draftAttachments: owner.draftAttachments, rev: owner.rev, updatedAt: owner.updatedAt };
        owner.draftAttachments = owner.draftAttachments.filter(a => !sent.has(a.id));
        if (owner !== session) relay.touchSession(owner);
      }
    }
    delete resolved.persistencePending;
    delete resolved.persistenceError;
    receipts[body.requestId] = resolved;
    if (session.steerDelivery?.requestId === body.requestId) session.steerDelivery = resolved;
    try {
      internal.onResolved?.();
      relay.touchSession(session);
      relay.saveNow();
    } catch (error) {
      receipts[body.requestId] = receipt;
      Object.assign(session, before);
      if (beforeDraft) Object.assign(owner, beforeDraft);
      internal.onRollback?.();
      throw error;
    }
    if (beforeDraft && owner !== session) relay.emitSession(owner, { changedMessageIds: [] });
    relay.emitSession(session, { changedMessageIds: [] });
    relay._backendServices?.scheduler?.kick();
    return { delivery: { ...resolved }, confirmedBy: "user" };
  };

  function handoffCapabilityScope(session, body, engine) {
    return { sessionId: session.id, engine, project: session.project,
      executionMode: resolveRequestedMode(store, session, engine, session.engine, body),
      sourceConnectionId: engine === "pi" ? body.sourceConnectionId || null : null,
      sourceConnectionRevision: engine === "pi" ? body.sourceConnectionRevision || null : null };
  }

  relay.prepareHandoffCapabilities = async function prepareHandoffCapabilities(sessionId, body) {
    if (!extraHas(body, "requirements")) return;
    const requirements = capabilityRequirements(body.requirements);
    if (![...requirements.skillNames, ...requirements.mcpServerNames].some(name => name.startsWith("mhcap_"))) return;
    const session = relay.getSession(sessionId);
    const source = session.messages.find(message => message.id === body.sourceMessageId && message.role === "agent");
    if (!source) throw fail(400, "请选择一条本聊天的 Agent 回复");
    const engine = extraHas(body, "toEngine") ? body.toEngine : otherEngine(source.engine || session.engine);
    return relay.prepareCapabilityCatalog(handoffCapabilityScope(session, body, engine));
  };

  relay.previewHandoff = function previewHandoff(sessionId, body) {
    const session = relay.getSession(sessionId);
    const sourceMessageId = body && body.sourceMessageId;
    const extraText = body && body.extraText ? String(body.extraText) : "";
    const source = (session.messages || []).find((m) => m.id === sourceMessageId);
    if (source?.kind === "native_command") throw fail(400, "原生压缩通知不能作为交接成果");
    const explicitTarget = extraHas(body, "toEngine");
    const allowIncompleteSource = Boolean(body && body.allowIncompleteSource === true);
    const validSourceStatus = (m) => m && (m.status === "completed"
      || (allowIncompleteSource && ["failed", "interrupted"].includes(m.status) && m.executionEnded === true && session.stopState !== "unconfirmed"));
    if (explicitTarget) {
      if (!source || source.role !== "agent" || !validSourceStatus(source)) throw fail(400, "请选择一条已完成的智能体回复");
      if (session.stopState === "unconfirmed") throw Object.assign(fail(409, "旧执行尚未确认停止，不能交接"), { code: "WRITE_LOCK_HELD_BY_UNCONFIRMED" });
    } else {
      if (!source || source.role !== "agent") throw fail(400, "请选择一条本聊天的 Agent 回复");
      if (!validSourceStatus(source)) throw fail(400, "只能交接已完成的回复");
      if (session.stopState === "unconfirmed") throw Object.assign(fail(409, "旧执行尚未确认停止，不能交接"), { code: "WRITE_LOCK_HELD_BY_UNCONFIRMED" });
      if (session.busy || relay.job) throw fail(409, "已有任务进行中");
      if (relay.noModelCalls) throw fail(403, "已禁用模型调用（--no-model-calls）");
    }
    const fromEngine = source.engine || session.engine;
    const toEngine = explicitTarget && typeof body.toEngine === "string" ? body.toEngine.trim()
      : explicitTarget ? "" : otherEngine(fromEngine);
    if (explicitTarget) {
      const target = store.state.connections && Object.prototype.hasOwnProperty.call(store.state.connections, toEngine)
        ? store.state.connections[toEngine] : null;
      if (!target || target.enabled === false) throw fail(400, "没有这个智能体，或它没有启用");
      if (toEngine === fromEngine) throw fail(400, "请交给另一个智能体");
    } else if (toEngine !== "codex" && toEngine !== "grok") throw fail(400, "无法交接");
    const requirements = extraHas(body, "requirements") ? capabilityRequirements(body.requirements) : null;
    if (requirements) checkCapabilityRequirements(relay, requirements, handoffCapabilityScope(session, body, toEngine));
    const candidateTask = source.taskId ? store.state.tasks?.[source.taskId] : null;
    const sourceTask = candidateTask?.sessionId === session.id
      && (!candidateTask.responseMessageId || candidateTask.responseMessageId === source.id) ? candidateTask : null;
    const sourceCapabilities = capabilityEvidence(sourceTask, source);
    const originalTask = firstUserTask(session);
    const extraNotes = [...followUpUserNotes(session, sourceMessageId), ...(session.handoffNotes || [])];
    const refs = collectFileRefs(source);
    for (const id of source.artifacts || []) {
      const rec = store.state.artifacts && store.state.artifacts[id];
      if (rec && rec.relPath) refs.push(rec.relPath);
    }
    const fileRefs = [...new Set(refs.map((ref) => {
      const abs = path.resolve(session.project, ref);
      const relative = path.relative(session.project, abs);
      return relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
        ? relative.split(path.sep).join("/") : null;
    }).filter(Boolean))];
    let text = buildHandoffText({
      originalTask,
      extraNotes,
      extraText,
      sourceEngine: fromEngine,
      sourceText: source.status === "completed" ? messageResultText(source)
        : `${messageResultText(source) || "(旧执行未完成)"}\n[旧执行状态=${source.status}，原因=${redactString(String(source.error || "")).slice(0, 400)}]`,
      project: session.project,
      fileRefs: explicitTarget ? fileRefs : collectFileRefs(source),
    });
    if (sourceCapabilities) text += "\n来源能力记录（供复核，需要重用的工具由目标步骤单独选择）：\n" + JSON.stringify(sourceCapabilities);
    if (allowIncompleteSource && source.status !== "completed") {
      const capsule = buildExecutionHandoffCapsule({
        session,
        fromBinding: { engine: fromEngine, model: source.model || null },
        toBinding: { engine: toEngine },
        reason: "broken_model_handoff",
        artifactsMap: store.state.artifacts,
        maxChars: 8000,
      });
      text = `${capsule.text}\n${text}`;
    } else {
      const returnDelta = computeWorkspaceDeltaForEngine(session, toEngine, {
        artifactsMap: store.state.artifacts,
        nativeId: session.nativeIds?.[toEngine] || null,
      });
      if (returnDelta.text) text = `${returnDelta.text}\n${text}`;
    }
    const imagePlan = planHandoffImages({ session, sourceMessageId, sourceTask: source.taskId ? store.state.tasks?.[source.taskId] : null, files,
      ...(allowIncompleteSource ? { allowIncompleteSource: true } : {}),
      ...(extraHas(body, "imageAttachmentIds") ? { imageAttachmentIds: body.imageAttachmentIds } : {}),
      ...(extraHas(body, "imageSelectionDigest") ? { imageSelectionDigest: body.imageSelectionDigest } : {}) });
    return {
      sourceMessageId,
      fromEngine,
      toEngine,
      text,
      originalTask,
      extraText,
      fileRefs,
      ...(requirements ? { requirements } : {}),
      ...(sourceCapabilities ? { sourceCapabilities } : {}),
      imageAttachmentIds: [...imagePlan.attachmentIds],
      images: imagePlan.images,
      imageSelectionDigest: imagePlan.selectionDigest,
    };
  };

  // Six-field fingerprints include the original text choice, even when the user
  // edited the generated preview and left all of its section headings intact.
  function legacyHandoffTextChoice(task) {
    const handoff = task?.handoff;
    if (handoff && extraHas(handoff, "explicitText")) return handoff.explicitText;
    if (!handoff?.fingerprint) return undefined;
    try {
      const fields = JSON.parse(handoff.fingerprint);
      if (Array.isArray(fields) && (fields.length === 6 || fields.length >= 13)) return fields[2];
    } catch (_) { /* Older records may have no readable fingerprint. */ }
    return undefined;
  }

  function generatedHandoffNoteCount(session, message, recordedNotes, knownGenerated) {
    const source = session.messages.find(m => m.id === message.sourceMessageId);
    if (!source) return null;
    const original = firstUserTask(session) || "(无)";
    const header = `原始任务：\n${original}\n\n`;
    const start = message.text.indexOf(header);
    if (start < 0) return null;
    const bare = buildHandoffText({ originalTask: original, sourceEngine: message.fromEngine,
      sourceText: messageResultText(source), project: session.project, fileRefs: collectFileRefs(source) });
    // A record without a stored text choice must match the generated packet
    // through its end. A manually edited preview may contain every heading.
    const tail = bare.slice(header.length);
    const sourceHeading = tail.slice(0, tail.indexOf("\n") + 1);
    const followUps = followUpUserNotes(session, source.id);
    let pos = start + header.length;
    let count = 0;
    const matchesTail = () => knownGenerated
      ? message.text.startsWith(sourceHeading, pos)
      : message.text.slice(pos) === tail;
    if (!followUps.length && matchesTail()) return 0;
    const notesHeader = "本轮补充要求：\n";
    if (!message.text.startsWith(notesHeader, pos)) return null;
    pos += notesHeader.length;
    for (const note of [...followUps, ...recordedNotes]) {
      const numbered = `${++count}. ${note}\n`;
      if (!message.text.startsWith(numbered, pos)) return null;
      pos += numbered.length;
      if (count >= followUps.length && message.text[pos] === "\n") {
        pos++;
        if (matchesTail()) return count - followUps.length;
        pos--;
      }
    }
    return null;
  }

  function legacyHandoffTextMatches(session, existing, body) {
    if (!existing.handoff) return false;
    const explicit = extraHas(body, "text");
    const incomingNote = typeof body.extraText === "string" ? body.extraText.trim() : "";
    const choice = legacyHandoffTextChoice(existing);
    if (choice !== undefined && explicit !== (choice !== null)) return false;
    if (explicit && existing.input?.text !== body.text) return false;
    if (extraHas(existing.handoff, "extraText") && choice !== undefined) {
      return String(existing.handoff.extraText || "").trim() === incomingNote;
    }

    const notes = (session.handoffNotes || []).map(note => String(note).trim()).filter(Boolean);
    const packets = session.messages.filter(m => m.role === "handoff" || m.kind === "handoff");
    const tasks = new Map(Object.values(store.state.tasks || {})
      .filter(t => t.sessionId === session.id && t.handoff?.handoffMessageId)
      .map(t => [t.handoff.handoffMessageId, t]));
    const messageIds = new Set(packets.map(m => m.id));
    if (tasks.get(existing.handoff.handoffMessageId)?.id !== existing.id
      || [...tasks.keys()].some(id => !messageIds.has(id))) return false;

    // Each committed handoff appends zero or one entry to the ordered session
    // notes. Keep all feasible allocations. Bit 1 means the target request
    // matches, bit 2 means it differs. Ambiguous allocations must return 409.
    const match = 1;
    const conflict = 2;
    let states = new Map([[0, match]]);
    for (const [index, packet] of packets.entries()) {
      const task = tasks.get(packet.id);
      const isTarget = task?.id === existing.id;
      const textChoice = legacyHandoffTextChoice(task);
      const knownNote = task?.handoff && extraHas(task.handoff, "extraText")
        ? String(task.handoff.extraText || "").trim() : undefined;
      const inspectPacket = textChoice === undefined || (textChoice === null && knownNote === undefined);
      const snapshotCount = inspectPacket && typeof packet.text === "string"
        ? generatedHandoffNoteCount(session, packet, notes, textChoice === null) : null;
      if (isTarget && textChoice === undefined) {
        const inferredExplicit = snapshotCount === null;
        if (explicit !== inferredExplicit) return false;
      }
      if (textChoice === null && knownNote === undefined && snapshotCount === null) return false;
      const next = new Map();
      const remaining = packets.length - index - 1;
      for (const [before, mask] of states) {
        for (let after = before; after <= Math.min(before + 1, notes.length); after++) {
          if (after + remaining < notes.length || (snapshotCount !== null && after !== snapshotCount)) continue;
          const ownNote = after === before ? "" : notes[before];
          if (knownNote !== undefined && ownNote !== knownNote) continue;
          const outcome = isTarget ? (ownNote === incomingNote ? match : conflict) : mask;
          next.set(after, (next.get(after) || 0) | outcome);
        }
      }
      if (!next.size) return false;
      states = next;
    }
    return states.get(notes.length) === match;
  }

  const inFlightHandoffs = new Map();

  relay.handoff = async function handoff(sessionId, body, {signal, beforeEnqueue} = {}) {
    const session = relay.getSession(sessionId);
    const normalizeImageSelection = (val) => (Array.isArray(val) ? val.map(String) : val ?? null);
    const buildHandoffFingerprint = (src) => JSON.stringify([
      src.sourceMessageId || null,
      src.toEngine || null,
      extraHas(src, "text") ? src.text : null,
      typeof src.extraText === "string" ? src.extraText : "",
      extraHas(src, "imageAttachmentIds") ? normalizeImageSelection(src.imageAttachmentIds) : "__default__",
      extraHas(src, "imageSelectionDigest") ? (src.imageSelectionDigest ?? null) : null,
      src.model || null,
      src.effort || null,
      src.executionMode || null,
      src.memberId || null,
      src.sourceConnectionId || null,
      src.sourceConnectionRevision ?? null,
      Boolean(src.allowIncompleteSource === true),
      ...(extraHas(src, "requirements") ? [capabilityRequirements(src.requirements)] : []),
    ]);
    const buildLegacyHandoffFingerprint6 = (src) => JSON.stringify([
      src.sourceMessageId || null,
      src.toEngine || null,
      extraHas(src, "text") ? src.text : null,
      src.model || null,
      src.sourceConnectionId || null,
      src.sourceConnectionRevision ?? null,
    ]);
    const findExistingHandoff = (reqId, expectedFingerprint, incomingBody) => {
      if (reqId == null) return null;
      const existing = Object.values(store.state.tasks || {}).find(task => task.sessionId === sessionId
        && task.input?.clientRequestId === String(reqId));
      if (!existing) return null;
      const verifyLegacyHandoffFields = () => {
        // Legacy persisted handoff task (no fingerprint or prior 6-field fingerprint):
        // never swallow previewHandoff validation errors (such as imageSelectionDigest mismatch).
        const incomingPreview = relay.previewHandoff(sessionId, incomingBody);
        const incomingAttachments = [...incomingPreview.imageAttachmentIds];
        const existingAttachments = Array.isArray(existing.input?.attachments) ? existing.input.attachments.map(String) : [];
        const incomingMode = extraHas(incomingBody, "executionMode") && incomingBody.executionMode
          ? incomingBody.executionMode
          : resolveRequestedMode(store, session, incomingBody.toEngine || existing.input?.engine, session.engine, incomingBody);
        const textMatches = legacyHandoffTextMatches(session, existing, incomingBody);
        const modeMatches = (existing.input?.executionMode || null) === (incomingMode || null)
          || (!existing.input?.executionMode && !extraHas(incomingBody, "executionMode"));
        const sameLegacy = (existing.handoff?.sourceMessageId || null) === (incomingBody.sourceMessageId || null)
          && (existing.handoff?.toEngine || existing.input?.engine || null) === (incomingBody.toEngine || null)
          && (existing.input?.model || null) === (incomingBody.model || null)
          && (existing.input?.effort || null) === (incomingBody.effort || null)
          && modeMatches
          && (existing.input?.memberId || null) === (incomingBody.memberId || null)
          && (existing.input?.sourceConnectionId || null) === (incomingBody.sourceConnectionId || null)
          && (existing.input?.sourceConnectionRevision ?? null) === (incomingBody.sourceConnectionRevision ?? null)
          && textMatches
          && (!extraHas(incomingBody, "requirements") || (
            JSON.stringify(existing.input?.skillNames || []) === JSON.stringify(incomingPreview.requirements.skillNames)
            && JSON.stringify(existing.input?.mcpServerNames || []) === JSON.stringify(incomingPreview.requirements.mcpServerNames)))
          && JSON.stringify(existingAttachments) === JSON.stringify(incomingAttachments);
        if (!sameLegacy) {
          throw fail(409, "clientRequestId 已被不同内容的交接请求使用");
        }
      };
      if (expectedFingerprint != null) {
        if (existing.handoff?.fingerprint) {
          if (existing.handoff.fingerprint !== expectedFingerprint) {
            let parsedStored = null;
            try { parsedStored = JSON.parse(existing.handoff.fingerprint); } catch (_) {}
            if (Array.isArray(parsedStored) && parsedStored.length === 6 && incomingBody) {
              if (existing.handoff.fingerprint !== buildLegacyHandoffFingerprint6(incomingBody)) {
                throw fail(409, "clientRequestId 已被不同内容的交接请求使用");
              }
              verifyLegacyHandoffFields();
            } else {
              throw fail(409, "clientRequestId 已被不同内容的交接请求使用");
            }
          }
        } else if (incomingBody) {
          verifyLegacyHandoffFields();
        }
      }
      return {
        task: relay.getTask(existing.id),
        handoffMessage: session.messages.find(message => message.id === existing.handoff?.handoffMessageId) || null,
      };
    };
    if (extraHas(body, "toEngine") && body.clientRequestId != null) {
      const fingerprint = buildHandoffFingerprint(body);
      const prior = findExistingHandoff(body.clientRequestId, fingerprint, body);
      if (prior) return prior;
      const dedupeKey = `${sessionId}:${String(body.clientRequestId)}`;
      const inFlight = inFlightHandoffs.get(dedupeKey);
      if (inFlight) {
        if (inFlight.fingerprint !== fingerprint) {
          throw fail(409, "clientRequestId 已被不同内容的交接请求使用");
        }
        const settled = await inFlight.promise;
        return {
          task: relay.getTask(settled.task.id),
          handoffMessage: session.messages.find(m => m.id === settled.handoffMessage?.id) || settled.handoffMessage || null,
        };
      }
      const runHandoff = (async () => {
        await relay.prepareHandoffCapabilities(sessionId, body);
        const preview = relay.previewHandoff(sessionId, body);
        if (relay.noModelCalls) throw fail(403, "已禁用模型调用（--no-model-calls）");
        const clientRequestId = String(body.clientRequestId);
        if (extraHas(body, "text") && (typeof body.text !== "string" || !body.text.trim())) throw fail(400, "交接说明不能为空");
        const config = { ...preview.requirements };
        for (const key of ["model", "effort", "executionMode", "sourceConnectionId", "sourceConnectionRevision", "memberId"]) {
          if (extraHas(body, key)) config[key] = body[key];
        }
        if (extraHas(body, "executionMode") && !isExecutionMode(body.executionMode)) throw fail(400, "无效的执行权限");
        assertEngineExecutionMode(preview.toEngine, body.executionMode);
        if (relay._protocol(preview.toEngine) === "pi-sdk") {
          if (!extraHas(body, "sourceConnectionId") || !bindingReference(body.sourceConnectionId)
            || !extraHas(body, "sourceConnectionRevision") || !Number.isSafeInteger(body.sourceConnectionRevision) || body.sourceConnectionRevision < 1
            || !extraHas(body, "model") || typeof body.model !== "string" || !body.model.trim()) {
            throw fail(400, "交接到 Pi 必须明确选择模型来源、来源版本和模型");
          }
          const source = relay.modelSources.get(body.sourceConnectionId);
          if (!source) throw fail(400, "请选择已配置的模型来源");
          if (source.revision !== body.sourceConnectionRevision) throw fail(409, "模型来源配置已改变，请重新确认交接");
          if (!source.models.some(model => model.id === body.model)) throw fail(400, "请选择该来源已配置的模型");
          const executionMode = resolveRequestedMode(store, session, preview.toEngine, session.engine, body);
          if (!relay.engineCapabilities(preview.toEngine).executionModes.includes(executionMode)) throw fail(400, "Pi 受控工具模式不支持此执行权限");
          config.executionMode = executionMode;
          const binding = session.piBinding || session;
          if (session.nativeIds && session.nativeIds[preview.toEngine]
            && (binding.sourceConnectionId !== source.id || binding.sourceConnectionRevision !== source.revision || binding.model !== body.model
              || binding.project !== session.project)) {
            throw fail(409, "Pi 会话配置已绑定，请新建承接会话");
          }
        } else if (body.sourceConnectionId != null || body.sourceConnectionRevision != null) {
          throw fail(400, "原生引擎不使用 Pi 模型来源");
        }
        let prepared = await relay.preparePiModelMetadata?.(sessionId, { ...config, engine: preview.toEngine, text: extraHas(body, "text") ? body.text : preview.text,
          attachments: preview.imageAttachmentIds, keepDraft: true, clientRequestId }, {signal});
        if (signal?.aborted) throw fail(409, "model_metadata_cancelled");
        relay.assertPiMetadataIntake?.(prepared);
        prepared = await relay.prepareImageInput(sessionId, prepared, {signal});
        if (relay.previewHandoff(sessionId, body).imageSelectionDigest !== preview.imageSelectionDigest) throw fail(409, "交接图片在核对期间已变化，请重新预览");
        const raced = findExistingHandoff(clientRequestId, fingerprint, body);
        if (raced) return raced;
        beforeEnqueue?.();
        const handoffMessage = {
          id: newId("m"), role: "handoff", fromEngine: preview.fromEngine, toEngine: preview.toEngine,
          text: extraHas(body, "text") ? body.text : preview.text,
          sourceMessageId: preview.sourceMessageId, createdAt: relay.now(),
          attachments: files.publicList(preview.imageAttachmentIds),
        };
        session.messages.push(handoffMessage);
        let task;
        try {
          task = relay.enqueueTask({
            ...prepared, sessionId, engine: preview.toEngine,
            text: prepared && prepared[SPACE_PREPARED] ? prepared.text : handoffMessage.text,
            attachments: preview.imageAttachmentIds, keepDraft: true, clientRequestId,
            handoff: {
              sourceMessageId: preview.sourceMessageId, fromEngine: preview.fromEngine,
              toEngine: preview.toEngine, handoffMessageId: handoffMessage.id,
              fingerprint,
              explicitText: extraHas(body, "text") ? body.text : null,
              extraText: typeof body.extraText === "string" ? body.extraText : "",
            },
          });
        } catch (err) {
          session.messages = session.messages.filter((m) => m.id !== handoffMessage.id);
          throw err;
        }
        if (task.handoff?.handoffMessageId && task.handoff.handoffMessageId !== handoffMessage.id) {
          session.messages = session.messages.filter((m) => m.id !== handoffMessage.id);
          return {
            task,
            handoffMessage: session.messages.find(m => m.id === task.handoff.handoffMessageId) || null,
          };
        }
        if (preview.extraText.trim()) session.handoffNotes = [...(session.handoffNotes || []), preview.extraText.trim()];
        relay.touchSession(session, { activity: true });
        relay.saveNow();
        relay.emitSession(session, { changedMessageIds: [handoffMessage.id] });
        return { task, handoffMessage };
      })();
      inFlightHandoffs.set(dedupeKey, { fingerprint, promise: runHandoff });
      try {
        return await runHandoff;
      } finally {
        if (inFlightHandoffs.get(dedupeKey)?.promise === runHandoff) inFlightHandoffs.delete(dedupeKey);
      }
    }
    await relay.prepareHandoffCapabilities(sessionId, body);
    const preview = relay.previewHandoff(sessionId, body);
    if (extraHas(body, "toEngine")) {
      if (relay.noModelCalls) throw fail(403, "已禁用模型调用（--no-model-calls）");
      const clientRequestId = null;
      if (extraHas(body, "text") && (typeof body.text !== "string" || !body.text.trim())) throw fail(400, "交接说明不能为空");
      const config = { ...preview.requirements };
      for (const key of ["model", "effort", "executionMode", "sourceConnectionId", "sourceConnectionRevision", "memberId"]) {
        if (extraHas(body, key)) config[key] = body[key];
      }
      if (extraHas(body, "executionMode") && !isExecutionMode(body.executionMode)) throw fail(400, "无效的执行权限");
      assertEngineExecutionMode(preview.toEngine, body.executionMode);
      if (relay._protocol(preview.toEngine) === "pi-sdk") {
        if (!extraHas(body, "sourceConnectionId") || !bindingReference(body.sourceConnectionId)
          || !extraHas(body, "sourceConnectionRevision") || !Number.isSafeInteger(body.sourceConnectionRevision) || body.sourceConnectionRevision < 1
          || !extraHas(body, "model") || typeof body.model !== "string" || !body.model.trim()) {
          throw fail(400, "交接到 Pi 必须明确选择模型来源、来源版本和模型");
        }
        const source = relay.modelSources.get(body.sourceConnectionId);
        if (!source) throw fail(400, "请选择已配置的模型来源");
        if (source.revision !== body.sourceConnectionRevision) throw fail(409, "模型来源配置已改变，请重新确认交接");
        if (!source.models.some(model => model.id === body.model)) throw fail(400, "请选择该来源已配置的模型");
        const executionMode = resolveRequestedMode(store, session, preview.toEngine, session.engine, body);
        if (!relay.engineCapabilities(preview.toEngine).executionModes.includes(executionMode)) throw fail(400, "Pi 受控工具模式不支持此执行权限");
        config.executionMode = executionMode;
        const binding = session.piBinding || session;
        if (session.nativeIds && session.nativeIds[preview.toEngine]
          && (binding.sourceConnectionId !== source.id || binding.sourceConnectionRevision !== source.revision || binding.model !== body.model
            || binding.project !== session.project)) {
          throw fail(409, "Pi 会话配置已绑定，请新建承接会话");
        }
      } else if (body.sourceConnectionId != null || body.sourceConnectionRevision != null) {
        throw fail(400, "原生引擎不使用 Pi 模型来源");
      }
      let prepared = await relay.preparePiModelMetadata?.(sessionId, { ...config, engine: preview.toEngine, text: extraHas(body, "text") ? body.text : preview.text,
        attachments: preview.imageAttachmentIds, keepDraft: true, clientRequestId }, {signal});
      if (signal?.aborted) throw fail(409, "model_metadata_cancelled");
      relay.assertPiMetadataIntake?.(prepared);
      prepared = await relay.prepareImageInput(sessionId, prepared, {signal});
      if (relay.previewHandoff(sessionId, body).imageSelectionDigest !== preview.imageSelectionDigest) throw fail(409, "交接图片在核对期间已变化，请重新预览");
      beforeEnqueue?.();
      const handoffMessage = {
        id: newId("m"), role: "handoff", fromEngine: preview.fromEngine, toEngine: preview.toEngine,
        text: extraHas(body, "text") ? body.text : preview.text,
        sourceMessageId: preview.sourceMessageId, createdAt: relay.now(),
        attachments: files.publicList(preview.imageAttachmentIds),
      };
      session.messages.push(handoffMessage);
      let task;
      try {
        task = relay.enqueueTask({
          ...prepared, sessionId, engine: preview.toEngine,
          text: prepared && prepared[SPACE_PREPARED] ? prepared.text : handoffMessage.text,
          attachments: preview.imageAttachmentIds, keepDraft: true, clientRequestId,
          handoff: {
            sourceMessageId: preview.sourceMessageId, fromEngine: preview.fromEngine,
            toEngine: preview.toEngine, handoffMessageId: handoffMessage.id,
          },
        });
      } catch (err) {
        session.messages = session.messages.filter((m) => m.id !== handoffMessage.id);
        throw err;
      }
      if (preview.extraText.trim()) session.handoffNotes = [...(session.handoffNotes || []), preview.extraText.trim()];
      relay.touchSession(session, { activity: true });
      relay.saveNow();
      relay.emitSession(session, { changedMessageIds: [handoffMessage.id] });
      return { task, handoffMessage };
    }
    const extra = String(preview.extraText || "").trim();
    const sendExtra = {
      engine: preview.toEngine,
      ...preview.requirements,
      ...(extraHas(body, "memberId") ? { memberId: body.memberId } : {}),
      attachments: preview.imageAttachmentIds,
      keepDraft: true,
      handoff: {
        sourceMessageId: preview.sourceMessageId,
        fromEngine: preview.fromEngine,
        toEngine: preview.toEngine,
      },
      text: preview.text,
    };
    let prepared = await relay.preparePiModelMetadata?.(sessionId, sendExtra, {signal}) || sendExtra;
    if (signal?.aborted) throw fail(409, "model_metadata_cancelled");
    relay.assertPiMetadataIntake?.(prepared);
    prepared = await relay.prepareImageInput(sessionId, prepared, {signal});
    if (relay.previewHandoff(sessionId, body).imageSelectionDigest !== preview.imageSelectionDigest) throw fail(409, "交接图片在核对期间已变化，请重新预览");
    const result = await relay.send(sessionId, prepared && prepared[SPACE_PREPARED] ? prepared.text : preview.text, prepared);
    if (extra) {
      session.handoffNotes = [...(session.handoffNotes || []), extra];
      relay.saveNow();
    }
    return result;
  };

  // Editing a model source (ticking "image input", a reasoning calibration, a
  // renamed model...) gives it a new revision, and every conversation bound to
  // the old revision then refuses to send. This is the explicit way out: the
  // user confirms, and the same conversation, with its history, continues under
  // the source as it is now. Nothing is adopted silently, and accepted or
  // queued tasks keep the revision they were accepted with.
  const rebindOperations = new Set();

  relay.rebindPiSource = async function rebindPiSource(sessionId, body = {}) {
    const rawTargetRev = body && (body.targetRevision ?? body.expectedTargetRevision ?? body.expectedRevision);
    const hasTargetRev = rawTargetRev !== undefined && rawTargetRev !== null;
    if (hasTargetRev && (!Number.isSafeInteger(rawTargetRev) || rawTargetRev < 1)) {
      throw fail(400, "无效的目标模型来源版本");
    }
    const targetRevision = hasTargetRev ? rawTargetRev : null;
    const session = relay.getSession(sessionId);
    const binding = session.piBinding || (session.engine === "pi" ? session : null);
    if (!binding || !binding.sourceConnectionId || !binding.model) throw fail(400, "这段对话没有绑定 Pi 模型来源");
    if (session.stopState === "unconfirmed") throw fail(409, "原生执行是否结束待核对，确认后才能更新来源配置");
    if (session.busy || relay.getJob(sessionId) || preparations.has(sessionId)) throw fail(409, "当前任务仍在执行，请结束后再更新来源配置");
    if (switchOperations.get(sessionId)?.status === "running" || rebindOperations.has(sessionId)) {
      throw Object.assign(fail(409, "当前对话正在切换或更新模型绑定，请稍后再试"), { code: "SWITCH_IN_PROGRESS" });
    }
    const pending = Object.values(store.state.tasks || {}).some((task) => task && task.sessionId === sessionId
      && ["queued", "running", "starting", "stopping"].includes(task.status));
    if (pending) throw fail(409, "这段对话还有排队或执行中的任务，请等它们结束或取消后再更新来源配置");
    const source = relay.modelSources && relay.modelSources.get(binding.sourceConnectionId);
    if (!source) throw fail(409, "原模型来源已被移除，请重新选择模型并新建对话");
    if (targetRevision !== null && source.revision !== targetRevision) {
      throw Object.assign(
        fail(409, `模型来源已更新至版本 ${source.revision}，与本次确认的版本 ${targetRevision} 不一致，请重新确认`),
        { code: "REBIND_VERSION_CONFLICT", currentRevision: source.revision, targetRevision }
      );
    }
    const selected = source.models.find((item) => item.id === binding.model);
    if (!selected) throw fail(409, `该来源已不再登记模型 ${binding.model}，请重新选择模型并新建对话`);
    const fromRevision = binding.sourceConnectionRevision ?? null;
    if (fromRevision === source.revision) return { session, changed: false, fromRevision, toRevision: source.revision };
    // The stored transcript was produced through one wire protocol. Replaying it
    // through another one is not something a settings edit should do implicitly.
    const previousApi = session.piContextSnapshot && session.piContextSnapshot.binding && session.piContextSnapshot.binding.api;
    if (previousApi && previousApi !== (source.api || null)) throw fail(409, "该来源的接口类型已改变，旧对话记录不能直接沿用，请重新选择模型并新建对话");
    const snapshot = resolvePiContext(withProviderMetadata(relay.modelSources, source, selected), source.api, settingsOf(store).piContextPolicy, source);
    const switchSeqBefore = session.bindingSwitchSeq || 0;
    const expectedSourceId = binding.sourceConnectionId;
    const expectedModel = binding.model;
    rebindOperations.add(sessionId);
    try {
      // An idle runtime still holds the old revision's model definition.
      await relay._closeRuntime(sessionId);
      if (session.busy || relay.getJob(sessionId) || preparations.has(sessionId)) throw fail(409, "当前任务仍在执行，请结束后再更新来源配置");
      if (switchOperations.get(sessionId)?.status === "running" || (session.bindingSwitchSeq || 0) !== switchSeqBefore) {
        throw Object.assign(fail(409, "更新来源配置期间会话执行绑定已变化，请刷新后再试"), { code: "REBIND_VERSION_CONFLICT" });
      }
      const liveBinding = session.piBinding || (session.engine === "pi" ? session : null);
      if (!liveBinding || liveBinding.sourceConnectionId !== expectedSourceId || liveBinding.model !== expectedModel
        || (liveBinding.sourceConnectionRevision ?? null) !== fromRevision) {
        throw Object.assign(fail(409, "更新来源配置期间会话模型绑定已变化，请刷新后再试"), { code: "REBIND_VERSION_CONFLICT" });
      }
      const latestSource = relay.modelSources && relay.modelSources.get(expectedSourceId);
      if (!latestSource || latestSource.revision !== source.revision) {
        throw Object.assign(
          fail(409, `模型来源版本在更新期间再次变化${latestSource ? `（当前 v${latestSource.revision}）` : ""}，请重新确认`),
          { code: "REBIND_VERSION_CONFLICT", ...(latestSource ? { currentRevision: latestSource.revision } : {}), ...(targetRevision != null ? { targetRevision } : {}) }
        );
      }
      if (session.piBinding) session.piBinding.sourceConnectionRevision = source.revision;
      if (session.engine === "pi") session.sourceConnectionRevision = source.revision;
      session.piContextSnapshot = snapshot;
      session.bindingSwitchSeq = (session.bindingSwitchSeq || 0) + 1;
      // The saved native session still names the old revision. Record the exact
      // step the user approved so that only this one is accepted on the next load.
      const nativePi = session.nativeIds && session.nativeIds.pi || (session.engine === "pi" ? session.nativeId : null);
      if (nativePi && fromRevision != null) {
        session.piSourceRebind = { fromRevision: session.piSourceRebind ? session.piSourceRebind.fromRevision : fromRevision, toRevision: source.revision, at: relay.now() };
      }
      relay.touchSession(session);
      relay.saveNow();
      relay.emitSession(session, { changedMessageIds: [] });
      return { session, changed: true, fromRevision, toRevision: source.revision };
    } finally {
      rebindOperations.delete(sessionId);
    }
  };

  function publicSwitchOp(op) {
    if (!op) return null;
    return {
      id: op.id,
      sessionId: op.sessionId,
      clientRequestId: op.clientRequestId || null,
      status: op.status,
      startedAt: op.startedAt,
      finishedAt: op.finishedAt || null,
      fromBinding: op.fromBinding || null,
      target: op.target || null,
      ...(op.mode ? { mode: op.mode } : {}),
      ...(op.error ? { error: op.error } : {}),
    };
  }

  relay.isSwitchExecutionActive = function isSwitchExecutionActive(sessionId) {
    return switchOperations.get(sessionId)?.status === "running";
  };

  relay.getSwitchExecutionStatus = function getSwitchExecutionStatus(sessionId) {
    const session = relay.getSession(sessionId);
    return {
      session,
      operation: publicSwitchOp(switchOperations.get(sessionId) || null),
    };
  };

  function buildSwitchRequestFingerprint(src) {
    return JSON.stringify([
      typeof src.engine === "string" && src.engine.trim() ? src.engine.trim() : null,
      typeof src.sourceConnectionId === "string" && src.sourceConnectionId.trim() ? src.sourceConnectionId.trim() : null,
      src.sourceConnectionRevision ?? null,
      typeof src.model === "string" && src.model.trim() ? src.model.trim() : null,
      src.effort == null || src.effort === "" ? null : String(src.effort),
      src.executionMode == null || src.executionMode === "" ? null : String(src.executionMode),
      Boolean(src.forceNewBinding === true),
    ]);
  }

  function recordSwitchReceipt(session, op, extra = {}) {
    if (!session || !op || !op.clientRequestId) return;
    if (!session.switchOperationReceipts || typeof session.switchOperationReceipts !== "object") {
      session.switchOperationReceipts = {};
    }
    session.switchOperationReceipts[op.clientRequestId] = {
      id: op.id,
      sessionId: op.sessionId,
      clientRequestId: op.clientRequestId,
      fingerprint: op.fingerprint || null,
      status: op.status,
      mode: op.mode || null,
      startedAt: op.startedAt,
      finishedAt: op.finishedAt || null,
      fromBinding: op.fromBinding || null,
      toBinding: extra.toBinding || op.toBinding || null,
      bindingSwitchSeq: extra.bindingSwitchSeq ?? null,
      ...(op.error ? { error: op.error } : {}),
      ...(extra.errorCode ? { errorCode: extra.errorCode } : {}),
    };
    const keys = Object.keys(session.switchOperationReceipts);
    if (keys.length > 64) {
      for (const oldKey of keys.slice(0, keys.length - 64)) delete session.switchOperationReceipts[oldKey];
    }
  }

  relay.cancelSwitchExecution = async function cancelSwitchExecution(sessionId, body = {}) {
    const session = relay.getSession(sessionId);
    const op = switchOperations.get(sessionId);
    const reqOpId = typeof body?.operationId === "string" && body.operationId.trim() ? body.operationId.trim() : null;
    const reqClientId = typeof body?.clientRequestId === "string" && body.clientRequestId.trim() ? body.clientRequestId.trim() : null;
    if (!op || op.status !== "running") {
      return { cancelled: false, session, operation: publicSwitchOp(op || null) };
    }
    if (!reqOpId && !reqClientId) {
      return {
        cancelled: false,
        stale: true,
        reason: "operation_identity_required",
        session,
        operation: publicSwitchOp(op),
      };
    }
    if ((reqOpId && op.id !== reqOpId) || (reqClientId && op.clientRequestId !== reqClientId)) {
      return {
        cancelled: false,
        stale: true,
        reason: "operation_mismatch",
        session,
        operation: publicSwitchOp(op),
      };
    }
    op.cancelled = true;
    op.status = "cancelled";
    op.finishedAt = relay.now();
    op.error = "模型切换已取消";
    recordSwitchReceipt(session, op, { errorCode: "SWITCH_CANCELLED" });
    op.controller.abort("cancelled");
    const liveRuntime = relay.runtimes.get(sessionId);
    if (liveRuntime?.adapter?.configurationInvalidated) {
      try { await relay._closeRuntime(sessionId); } catch (_) {}
    }
    return { cancelled: true, session: relay.getSession(sessionId), operation: publicSwitchOp(op) };
  };

  relay.switchExecutionBinding = async function switchExecutionBinding(sessionId, body = {}, options = {}) {
    const session = relay.getSession(sessionId);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw fail(400, "切换请求参数无效");
    const reqClientId = body.clientRequestId != null && String(body.clientRequestId).trim()
      ? String(body.clientRequestId).trim()
      : null;
    const reqFingerprint = buildSwitchRequestFingerprint(body);
    if (reqClientId) {
      const runningOp = switchOperations.get(sessionId);
      if (runningOp && runningOp.status === "running" && runningOp.clientRequestId === reqClientId) {
        if (runningOp.fingerprint !== reqFingerprint) {
          throw Object.assign(fail(409, "clientRequestId 已被不同内容的切换请求使用"), { code: "SWITCH_REQUEST_CONFLICT" });
        }
        if (runningOp.promise) return runningOp.promise;
      }
      const priorReceipt = session.switchOperationReceipts && Object.prototype.hasOwnProperty.call(session.switchOperationReceipts, reqClientId)
        ? session.switchOperationReceipts[reqClientId]
        : null;
      if (priorReceipt) {
        if (priorReceipt.fingerprint && priorReceipt.fingerprint !== reqFingerprint) {
          throw Object.assign(fail(409, "clientRequestId 已被不同内容的切换请求使用"), { code: "SWITCH_REQUEST_CONFLICT" });
        }
        if (priorReceipt.status === "completed" || priorReceipt.status === "noop") {
          return {
            session,
            switched: false,
            replayed: true,
            operationId: priorReceipt.id,
            mode: priorReceipt.mode || "replayed",
            fromBinding: priorReceipt.fromBinding || null,
            toBinding: priorReceipt.toBinding || null,
            operation: { ...priorReceipt },
            preCompaction: null,
            handoffCapsule: null,
          };
        }
        throw Object.assign(
          fail(409, priorReceipt.error || "原切换请求已结束，请以新请求发起切换"),
          {
            code: priorReceipt.errorCode || (priorReceipt.status === "cancelled" ? "SWITCH_CANCELLED" : priorReceipt.status === "superseded" ? "SWITCH_SUPERSEDED" : "SWITCH_FAILED"),
            operationId: priorReceipt.id,
          },
        );
      }
    }
    if (session.stopState === "unconfirmed") {
      throw Object.assign(fail(409, "旧执行尚未确认停止，不能切换执行绑定或转移写入权"), {
        code: "WRITE_LOCK_HELD_BY_UNCONFIRMED",
        unconfirmedSessionId: session.id,
      });
    }
    if (session.busy || relay.getJob(sessionId) || preparations.has(sessionId) || rebindOperations.has(sessionId)) {
      throw Object.assign(fail(409, "当前任务仍在执行、准备发送或更新来源配置，请等待到达边界后再切换"), {
        code: "WRITE_LOCK_ACTIVE",
      });
    }
    const pendingTasks = Object.values(store.state.tasks || {}).some(task => task && task.sessionId === sessionId
      && ["queued", "running", "starting", "stopping"].includes(task.status));
    if (pendingTasks) {
      throw fail(409, "当前对话还有排队或执行中的任务，请等待完成或取消后再切换");
    }
    if (body.expectedSessionRev != null && (!Number.isSafeInteger(body.expectedSessionRev) || session.rev !== body.expectedSessionRev)) {
      throw Object.assign(fail(409, "会话状态已更新，请刷新当前绑定后再切换"), { code: "SWITCH_VERSION_CONFLICT" });
    }

    const targetEngine = typeof body.engine === "string" && body.engine.trim() ? body.engine.trim() : session.engine;
    if (!relay._engineAllowed(targetEngine)) throw fail(400, "所选智能体未启用或不可用");
    const targetProtocol = relay._protocol(targetEngine);
    const supportedModes = relay.engineCapabilities(targetEngine)?.executionModes || [];
    let requestedMode;
    if (body.executionMode != null && body.executionMode !== "") {
      assertEngineExecutionMode(targetEngine, body.executionMode);
      if (!supportedModes.includes(body.executionMode)) {
        throw fail(400, targetProtocol === "pi-sdk"
          ? "Pi 受控工具模式不支持此执行权限"
          : `目标智能体（${targetEngine}）不支持所选执行权限（${body.executionMode}）`);
      }
      requestedMode = body.executionMode;
    } else {
      const isPersonalSession = !session.spaceId && !session.managedOrigin;
      const rawMode = session.executionMode || (isPersonalSession ? "project" : "read-only");
      const preservedMode = (isPersonalSession && targetEngine !== "dsh" && rawMode === "read-only")
        ? "project"
        : rawMode;
      if (!supportedModes.includes(preservedMode)) {
        throw fail(400, `目标智能体（${targetEngine}）不支持保留当前会话权限（${preservedMode}），请显式指定受支持的执行权限`);
      }
      assertEngineExecutionMode(targetEngine, preservedMode);
      requestedMode = preservedMode;
    }

    let piValidation = null;
    if (targetProtocol === "pi-sdk") {
      const sourceId = typeof body.sourceConnectionId === "string" ? body.sourceConnectionId.trim() : "";
      const targetModel = typeof body.model === "string" ? body.model.trim() : "";
      if (!bindingReference(sourceId) || !targetModel) {
        throw fail(400, "切换到 Pi 模型必须明确指定模型来源与模型");
      }
      const source = relay.modelSources && relay.modelSources.get(sourceId);
      if (!source || source.enabled === false) throw fail(400, "请选择已配置且启用的模型来源");
      if (body.sourceConnectionRevision != null && body.sourceConnectionRevision !== source.revision) {
        throw fail(409, "模型来源配置已更新，请重新打开列表确认版本后再切换");
      }
      const selectedModel = source.models.find(m => m && m.id === targetModel && m.enabled !== false);
      if (!selectedModel) throw fail(400, `该来源未配置或已停用模型 ${targetModel}`);

      const draftHasImages = (session.draftAttachments || []).some(a => a && a.kind === "image");
      if (draftHasImages && Array.isArray(selectedModel.input) && !selectedModel.input.includes("image")) {
        throw fail(400, "当前未发送草稿包含图片附件，但目标模型已明确配置为仅文字输入；请先移除图片或选择支持视觉的模型");
      }

      const executionModel = withProviderMetadata(relay.modelSources, source, selectedModel);
      let resolvedEffort = body.effort == null || body.effort === "" ? null : String(body.effort);
      if (resolvedEffort) {
        const err = effortProblem(executionModel, source.api, resolvedEffort, { baseUrl: source.baseUrl });
        if (err) {
          if (body.strictEffort === true) throw fail(400, err);
          resolvedEffort = null;
        }
      }
      const nextSnapshot = resolvePiContext(executionModel, source.api, settingsOf(store).piContextPolicy, source);
      piValidation = { source, targetModel, resolvedEffort, nextSnapshot };
    }

    const prevOp = switchOperations.get(sessionId);

    const currentPiBinding = session.piBinding || (session.engine === "pi" && session.sourceConnectionId ? {
      sourceConnectionId: session.sourceConnectionId,
      sourceConnectionRevision: session.sourceConnectionRevision ?? null,
      model: session.model || null,
      executionMode: session.executionMode || "read-only",
      project: session.project,
    } : null);
    const currentPiNativeId = (session.nativeIds && session.nativeIds.pi) || (session.engine === "pi" ? session.nativeId : null) || null;
    const fromBinding = {
      engine: session.engine,
      model: (session.engine === "pi" ? currentPiBinding?.model : session.model) || null,
      effort: session.effort || null,
      executionMode: session.executionMode || null,
      sourceConnectionId: session.engine === "pi" ? (currentPiBinding?.sourceConnectionId || null) : null,
      sourceConnectionRevision: session.engine === "pi" ? (currentPiBinding?.sourceConnectionRevision ?? null) : null,
      nativeId: (session.nativeIds && session.nativeIds[session.engine]) || session.nativeId || null,
    };

    const opController = new AbortController();
    const externalSignal = options?.signal || null;
    const onExternalAbort = () => {
      op.cancelled = true;
      opController.abort("cancelled");
    };
    const op = {
      id: newId("sw"),
      sessionId,
      clientRequestId: reqClientId,
      fingerprint: reqFingerprint,
      status: "running",
      superseded: false,
      cancelled: false,
      controller: opController,
      startedAt: relay.now(),
      fromBinding,
      target: {
        engine: targetEngine,
        model: targetProtocol === "pi-sdk" ? piValidation.targetModel : (body.model || null),
        sourceConnectionId: targetProtocol === "pi-sdk" ? piValidation.source.id : null,
        executionMode: requestedMode,
      },
      baseBindingSeq: session.bindingSwitchSeq || 0,
    };
    if (externalSignal) {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      if (externalSignal.aborted) onExternalAbort();
    }
    switchOperations.set(sessionId, op);
    if (prevOp && prevOp !== op && prevOp.status === "running") {
      prevOp.superseded = true;
      prevOp.status = "superseded";
      prevOp.finishedAt = relay.now();
      prevOp.error = "已被更新的切换请求替代";
      recordSwitchReceipt(session, prevOp, { errorCode: "SWITCH_SUPERSEDED" });
      prevOp.controller.abort("superseded");
      try { await relay._closeRuntime(sessionId); } catch (_) {}
    }
    const assertSwitchActive = () => {
      if (op.cancelled) {
        throw Object.assign(fail(409, "模型切换已取消"), { code: "SWITCH_CANCELLED" });
      }
      if (op.superseded || switchOperations.get(sessionId) !== op || (session.bindingSwitchSeq || 0) !== op.baseBindingSeq) {
        throw Object.assign(fail(409, "已有更新的模型切换请求，旧切换未提交"), { code: "SWITCH_SUPERSEDED" });
      }
      const hasPendingTasks = Object.values(store.state.tasks || {}).some(task => task && task.sessionId === sessionId
        && ["queued", "running", "starting", "stopping"].includes(task.status));
      if (session.stopState === "unconfirmed" || session.busy || relay.getJob(sessionId) || preparations.has(sessionId) || rebindOperations.has(sessionId) || hasPendingTasks) {
        throw Object.assign(fail(409, "切换期间会话状态已变化，本次切换未提交"), { code: "WRITE_LOCK_ACTIVE" });
      }
    };

    let transitionMode = "same_binding";
    let preCompaction = null;
    let handoffCapsule = null;

    try {
      assertSwitchActive();
      if (targetProtocol === "pi-sdk") {
        const { source, targetModel, resolvedEffort, nextSnapshot } = piValidation;
        const hasHistory = Array.isArray(session.messages) && session.messages.length > 0;
        const previousApi = session.piContextSnapshot?.binding?.api || null;
        const sameSourcePi = currentPiBinding
          && currentPiBinding.sourceConnectionId === source.id
          && Boolean(currentPiNativeId)
          && (!previousApi || previousApi === source.api)
          && body.forceNewBinding !== true;

        if (!hasHistory && !currentPiNativeId) {
          transitionMode = "draft_configure";
          await relay._closeRuntime(sessionId);
          assertSwitchActive();
          session.engine = "pi";
          session.sourceConnectionId = source.id;
          session.sourceConnectionRevision = source.revision;
          session.accountConnectionId = null;
          session.model = targetModel;
          session.effort = resolvedEffort;
          session.executionMode = requestedMode;
          delete session.piBinding;
          delete session.piContextSnapshot;
        } else if (sameSourcePi) {
          const sameExact = session.engine === "pi"
            && currentPiBinding.model === targetModel
            && currentPiBinding.sourceConnectionRevision === source.revision
            && session.executionMode === requestedMode
            && (session.effort || null) === resolvedEffort;
          if (sameExact) {
            op.status = "completed";
            op.mode = "noop";
            op.finishedAt = relay.now();
            recordSwitchReceipt(session, op, { toBinding: fromBinding, bindingSwitchSeq: session.bindingSwitchSeq || 0 });
            relay.saveNow();
            return { session, switched: false, mode: "noop", operationId: op.id, preCompaction: null, handoffCapsule: null };
          }
          let fallbackToNewBinding = false;
          let fallbackReason = null;
          const liveRuntime = relay.runtimes.get(sessionId);
          if (liveRuntime && !liveRuntime.releasing && !liveRuntime.adapter?.configurationInvalidated
            && liveRuntime.engine === "pi" && liveRuntime.nativeId === currentPiNativeId
            && liveRuntime.sourceConnectionId === source.id && liveRuntime.sourceConnectionRevision === source.revision
            && typeof liveRuntime.adapter?.switchModel === "function") {
            try {
              const switched = await liveRuntime.adapter.switchModel({
                sessionId: currentPiNativeId,
                model: targetModel,
                effort: resolvedEffort,
                piContextSnapshot: nextSnapshot,
                clampEffort: body.strictEffort !== true,
                preCompactTimeoutMs: body.preCompactTimeoutMs,
                signal: opController.signal,
              });
              assertSwitchActive();
              if (relay.runtimes.get(sessionId) !== liveRuntime) {
                throw Object.assign(fail(409, "运行环境在切换期间已变更，旧切换未提交"), { code: "SWITCH_SUPERSEDED" });
              }
              preCompaction = switched.preCompaction || null;
              liveRuntime.model = targetModel;
              liveRuntime.effort = resolvedEffort;
              liveRuntime.executionMode = requestedMode;
              liveRuntime.piContextFingerprint = crypto.createHash("sha256").update(JSON.stringify(nextSnapshot)).digest("hex");
              if (typeof liveRuntime.adapter.setExecutionMode === "function") {
                liveRuntime.adapter.setExecutionMode({ executionMode: requestedMode });
              }
              transitionMode = "same_source_native_switch";
            } catch (switchErr) {
              if (op.cancelled || op.superseded || switchOperations.get(sessionId) !== op) {
                if (relay.runtimes.get(sessionId) === liveRuntime) {
                  try { await relay._closeRuntime(sessionId); } catch (_) {}
                }
                assertSwitchActive();
              }
              if ((switchErr?.code === "PI_MODEL_SWITCH_WINDOW_EXCEEDED" || switchErr?.code === "PI_MODEL_SWITCH_PRECOMPACT_TIMEOUT")
                && body.allowCapsuleFallback !== false) {
                fallbackToNewBinding = true;
                fallbackReason = switchErr?.code === "PI_MODEL_SWITCH_PRECOMPACT_TIMEOUT" ? "window_precompact_timeout_fallback" : "window_downsize_fallback";
                preCompaction = switchErr.preCompaction || { attempted: true, status: "failed", error: String(switchErr.message || switchErr) };
              } else {
                // Any live switchModel failure leaves the warm runtime's SDK/index state suspect;
                // always evict so the next turn reloads cleanly from persisted binding.
                if (relay.runtimes.get(sessionId) === liveRuntime) {
                  try { await relay._closeRuntime(sessionId); } catch (_) {}
                }
                throw switchErr;
              }
            }
          } else {
            const lastUsedTokens = [...(session.messages || [])].reverse()
              .find(m => m?.role === "agent" && m.engine === "pi" && Number.isSafeInteger(m.contextUsage?.usedTokens))?.contextUsage?.usedTokens ?? null;
            const nextHard = nextSnapshot.effective.hardContextWindow ?? nextSnapshot.effective.contextWindow ?? Infinity;
            if (Number.isSafeInteger(lastUsedTokens) && lastUsedTokens + (nextSnapshot.effective.compaction?.reserveTokens || 1024) > nextHard
              && body.allowCapsuleFallback !== false && body.reason === "broken_model_fallback") {
              fallbackToNewBinding = true;
              fallbackReason = "broken_model_window_downsize";
            } else {
              await relay._closeRuntime(sessionId);
              assertSwitchActive();
              if (currentPiBinding.sourceConnectionRevision != null && currentPiBinding.sourceConnectionRevision !== source.revision) {
                session.piSourceRebind = {
                  fromRevision: session.piSourceRebind ? session.piSourceRebind.fromRevision : currentPiBinding.sourceConnectionRevision,
                  toRevision: source.revision,
                  at: relay.now(),
                };
              }
              if (currentPiBinding.model && currentPiBinding.model !== targetModel) {
                session.piModelSwitch = {
                  fromModel: session.piModelSwitch ? session.piModelSwitch.fromModel : currentPiBinding.model,
                  toModel: targetModel,
                  at: relay.now(),
                };
              }
              transitionMode = "same_source_cold_switch";
            }
          }

          if (!fallbackToNewBinding) {
            assertSwitchActive();
            session.engine = "pi";
            session.sourceConnectionId = source.id;
            session.sourceConnectionRevision = source.revision;
            session.accountConnectionId = null;
            session.model = targetModel;
            session.effort = resolvedEffort;
            session.executionMode = requestedMode;
            session.nativeIds = { ...(session.nativeIds || {}), pi: currentPiNativeId };
            session.nativeId = currentPiNativeId;
            session.piBinding = {
              sourceConnectionId: source.id,
              sourceConnectionRevision: source.revision,
              model: targetModel,
              executionMode: requestedMode,
              project: session.project,
            };
            applyExplicitPiContextRebind(session, nextSnapshot);
          } else {
            await relay._closeRuntime(sessionId);
            assertSwitchActive();
            session.piBindingsBySource ||= {};
            session.piBindingsBySource[`${currentPiBinding.sourceConnectionId}:${currentPiBinding.model}:${currentPiNativeId}`] = {
              ...currentPiBinding,
              nativeId: currentPiNativeId,
              piContextSnapshot: session.piContextSnapshot || null,
              archivedAt: relay.now(),
            };
            delete session.piModelSwitch;
            delete session.piSourceRebind;
            session.engine = "pi";
            session.sourceConnectionId = source.id;
            session.sourceConnectionRevision = source.revision;
            session.accountConnectionId = null;
            session.model = targetModel;
            session.effort = resolvedEffort;
            session.executionMode = requestedMode;
            session.nativeIds = { ...(session.nativeIds || {}), pi: null };
            session.nativeId = null;
            session.piBinding = {
              sourceConnectionId: source.id,
              sourceConnectionRevision: source.revision,
              model: targetModel,
              executionMode: requestedMode,
              project: session.project,
            };
            applyExplicitPiContextRebind(session, nextSnapshot);
            handoffCapsule = buildExecutionHandoffCapsule({
              session,
              fromBinding,
              toBinding: { engine: "pi", sourceConnectionId: source.id, sourceConnectionRevision: source.revision, model: targetModel, effort: resolvedEffort, executionMode: requestedMode },
              reason: fallbackReason || "window_downsize_fallback",
              artifactsMap: store.state.artifacts,
            });
            session.pendingHandoffCapsule = handoffCapsule;
            if (session.contextCursors) delete session.contextCursors.pi;
            transitionMode = "new_pi_binding_with_capsule";
          }
        } else {
          await relay._closeRuntime(sessionId);
          assertSwitchActive();
          if (currentPiBinding?.sourceConnectionId && currentPiNativeId) {
            session.piBindingsBySource ||= {};
            session.piBindingsBySource[currentPiBinding.sourceConnectionId] = {
              ...currentPiBinding,
              nativeId: currentPiNativeId,
              piContextSnapshot: session.piContextSnapshot || null,
              contextCursor: session.contextCursors?.pi || null,
              archivedAt: relay.now(),
            };
          }
          delete session.piModelSwitch;
          delete session.piSourceRebind;
          const resumable = !body.forceNewBinding && session.piBindingsBySource?.[source.id];
          const canResumePriorSource = Boolean(resumable
            && resumable.model === targetModel
            && resumable.sourceConnectionRevision === source.revision
            && resumable.nativeId);
          session.engine = "pi";
          session.sourceConnectionId = source.id;
          session.sourceConnectionRevision = source.revision;
          session.accountConnectionId = null;
          session.model = targetModel;
          session.effort = resolvedEffort;
          session.executionMode = requestedMode;
          session.piBinding = {
            sourceConnectionId: source.id,
            sourceConnectionRevision: source.revision,
            model: targetModel,
            executionMode: requestedMode,
            project: session.project,
          };
          if (canResumePriorSource) {
            session.nativeIds = { ...(session.nativeIds || {}), pi: resumable.nativeId };
            session.nativeId = resumable.nativeId;
            if (resumable.contextCursor) {
              session.contextCursors = { ...(session.contextCursors || {}), pi: resumable.contextCursor };
            }
            applyExplicitPiContextRebind(session, resumable.piContextSnapshot || nextSnapshot);
            transitionMode = "resumed_prior_pi_binding";
          } else {
            session.nativeIds = { ...(session.nativeIds || {}), pi: null };
            session.nativeId = null;
            if (session.contextCursors) delete session.contextCursors.pi;
            applyExplicitPiContextRebind(session, nextSnapshot);
            if (hasHistory) {
              handoffCapsule = buildExecutionHandoffCapsule({
                session,
                fromBinding,
                toBinding: { engine: "pi", sourceConnectionId: source.id, sourceConnectionRevision: source.revision, model: targetModel, effort: resolvedEffort, executionMode: requestedMode },
                reason: body.reason || "cross_source_pi_switch",
                artifactsMap: store.state.artifacts,
              });
              session.pendingHandoffCapsule = handoffCapsule;
            }
            transitionMode = "new_pi_binding";
          }
        }
        session.enginePrefs = {
          ...(session.enginePrefs || {}),
          pi: { ...(session.enginePrefs?.pi || {}), model: targetModel, effort: resolvedEffort, executionMode: requestedMode },
        };
      } else {
        await relay._closeRuntime(sessionId);
        assertSwitchActive();
        if (session.engine === "pi" && currentPiBinding?.sourceConnectionId && currentPiNativeId) {
          session.piBindingsBySource ||= {};
          session.piBindingsBySource[currentPiBinding.sourceConnectionId] = {
            ...currentPiBinding,
            nativeId: currentPiNativeId,
            piContextSnapshot: session.piContextSnapshot || null,
            contextCursor: session.contextCursors?.pi || null,
            archivedAt: relay.now(),
          };
        }
        const targetModel = body.model == null || body.model === "" ? null : String(body.model);
        const targetEffort = body.effort == null || body.effort === "" ? null : String(body.effort);
        const existingNativeId = (session.nativeIds && session.nativeIds[targetEngine]) || null;
        session.engine = targetEngine;
        session.sourceConnectionId = null;
        session.sourceConnectionRevision = null;
        session.accountConnectionId = body.accountConnectionId || session.accountConnectionId || "local-native";
        session.model = targetModel;
        session.effort = targetEffort;
        session.executionMode = requestedMode;
        session.nativeId = existingNativeId;
        session.enginePrefs = {
          ...(session.enginePrefs || {}),
          [targetEngine]: { ...(session.enginePrefs?.[targetEngine] || {}), model: targetModel, effort: targetEffort, executionMode: requestedMode },
        };
        const hasHistory = Array.isArray(session.messages) && session.messages.length > 0;
        const lastAgent = [...(session.messages || [])].reverse().find(m => m?.role === "agent" && m.kind !== "native_command");
        if (hasHistory && (!existingNativeId || (lastAgent && lastAgent.status !== "completed"))) {
          handoffCapsule = buildExecutionHandoffCapsule({
            session,
            fromBinding,
            toBinding: { engine: targetEngine, model: targetModel, effort: targetEffort, executionMode: requestedMode, nativeId: existingNativeId },
            reason: body.reason || (existingNativeId ? "return_to_native_binding" : "cross_runtime_switch"),
            artifactsMap: store.state.artifacts,
          });
          session.pendingHandoffCapsule = handoffCapsule;
        }
        transitionMode = existingNativeId ? "return_to_native_binding" : "new_native_binding";
      }

      session.bindingSwitchSeq = (session.bindingSwitchSeq || 0) + 1;
      const toBinding = {
        engine: session.engine,
        model: session.model || null,
        effort: session.effort || null,
        executionMode: session.executionMode || null,
        sourceConnectionId: session.sourceConnectionId || null,
        sourceConnectionRevision: session.sourceConnectionRevision ?? null,
        nativeId: (session.nativeIds && session.nativeIds[session.engine]) || session.nativeId || null,
      };
      session.executionBindings = [
        ...(Array.isArray(session.executionBindings) ? session.executionBindings : []),
        {
          id: newId("eb"),
          at: relay.now(),
          mode: transitionMode,
          from: fromBinding,
          to: toBinding,
          ...(preCompaction ? { preCompaction } : {}),
          ...(handoffCapsule ? { handoffCapsuleId: handoffCapsule.id } : {}),
        },
      ].slice(-64);

      op.status = "completed";
      op.mode = transitionMode;
      op.finishedAt = relay.now();
      recordSwitchReceipt(session, op, { toBinding, bindingSwitchSeq: session.bindingSwitchSeq });

      relay.touchSession(session);
      relay.saveNow();
      relay.emitSession(session, { changedMessageIds: [] });
      return {
        session,
        switched: true,
        operationId: op.id,
        mode: transitionMode,
        fromBinding,
        toBinding,
        preCompaction,
        handoffCapsule: handoffCapsule ? { id: handoffCapsule.id, reason: handoffCapsule.reason, coverage: handoffCapsule.coverage, structured: handoffCapsule.structured } : null,
      };
    } catch (err) {
      if (op.status === "running") {
        op.status = op.cancelled ? "cancelled" : op.superseded ? "superseded" : "failed";
        op.finishedAt = relay.now();
        op.error = redactString(String(err?.message || err));
      }
      recordSwitchReceipt(session, op, { errorCode: err?.code || null });
      throw err;
    } finally {
      if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
      if (!relay.closing && !relay.getJob(sessionId)) {
        relay._backendServices?.scheduler?.kick?.();
      }
    }
  };

  relay.reconcileDelivery = function reconcileDelivery(sessionId, query = {}) {
    const session = relay.getSession(sessionId);
    const clientRequestId = typeof query.clientRequestId === "string" && query.clientRequestId.trim() ? query.clientRequestId.trim() : null;
    const taskId = typeof query.taskId === "string" && query.taskId.trim() ? query.taskId.trim() : null;
    if (!clientRequestId && !taskId) throw fail(400, "请提供 clientRequestId 或 taskId 以核对投递状态");
    const task = taskId
      ? (store.state.tasks?.[taskId]?.sessionId === sessionId ? store.state.tasks[taskId] : null)
      : Object.values(store.state.tasks || {}).find(t => t && t.sessionId === sessionId && t.input?.clientRequestId === clientRequestId) || null;
    const userMsg = (session.messages || []).find(m => m && m.role === "user"
      && ((task && m.taskId === task.id) || (clientRequestId && m.clientRequestId === clientRequestId))) || null;
    const agentMsg = task?.responseMessageId
      ? (session.messages || []).find(m => m && m.id === task.responseMessageId) || null
      : (userMsg ? (session.messages || []).slice(session.messages.indexOf(userMsg) + 1).find(m => m && m.role === "agent") || null : null);
    if (!task && !userMsg && !agentMsg) {
      return {
        found: false,
        sessionId,
        clientRequestId,
        taskId,
        deliveryState: "not_delivered",
        canReplaySafely: session.stopState !== "unconfirmed",
        requiresConfirmation: session.stopState === "unconfirmed",
      };
    }
    const pub = task ? publicTask(task, files) : null;
    const deliveryState = agentMsg?.deliveryState || pub?.deliveryState
      || (session.stopState === "unconfirmed" ? "unknown" : (agentMsg?.status === "completed" ? "completed" : "accepted"));
    const canReplaySafely = deliveryState === "not_delivered" && session.stopState !== "unconfirmed";
    return {
      found: true,
      sessionId,
      clientRequestId: clientRequestId || task?.input?.clientRequestId || userMsg?.clientRequestId || null,
      taskId: task?.id || null,
      userMessageId: userMsg?.id || null,
      agentMessageId: agentMsg?.id || null,
      status: task?.status || agentMsg?.status || null,
      deliveryState,
      executionEnded: agentMsg ? (agentMsg.executionEnded ?? null) : (pub?.executionEnded ?? null),
      canReplaySafely,
      requiresConfirmation: deliveryState === "unknown" || session.stopState === "unconfirmed",
    };
  };

  relay.compactContext = function compactContext(sessionId, body) {
    const session = relay.getSession(sessionId);
    const maxChars = (body && body.maxChars) || settingsOf(store).contextMaxChars || DEFAULT_MAX_CHARS;
    const result = compactSessionContext(session, body || {}, { maxChars });
    relay.touchSession(session);
    relay.saveNow();
    relay.emitSession(session, { changedMessageIds: [] });
    return result;
  };

  function nativeHandoffCapsule(session, engine, nativeId, memberId, shareContext, reason = "native_media_budget_recovery") {
    const fromBinding = {
      engine, nativeId, model: session.model || null, effort: session.effort || null,
      executionMode: session.executionMode || null,
    };
    // Use the actual lane. A longer parent transcript may contain unrelated
    // members' results, and unsent drafts never belong to this transfer.
    const source = { ...session, draftAttachments: [] };
    if (!shareContext || memberId) {
      source.messages = session.messages.filter(m => m.role !== "agent"
        || (m.engine === engine && (m.memberId || null) === memberId && !m.laneSessionId));
      if (source.contextCompact?.source !== "user") source.contextCompact = null;
    }
    const capsule = buildExecutionHandoffCapsule({
      session: source, fromBinding, toBinding: { ...fromBinding, nativeId: null },
      reason, artifactsMap: store.state.artifacts,
    });
    return { ...capsule, textOnlyHistory: true, memberId };
  }

  function commitNativeHandoff(session, capsule, nextId = null, job = null) {
    relay.assertPersistenceWritable();
    const { engine, nativeId } = capsule.fromBinding;
    const reply = job && session.messages.findLast(m => m.id === job.agentMsgId);
    const task = job?.taskId && store.state.tasks[job.taskId];
    const previousTaskNativeId = task?.nativeId;
    // Replace nested objects so a failed synchronous save can restore the
    // exact old binding, including its history, cursor and pending capsule.
    const before = { ...session };
    if (nativeId) {
      session.archivedNativeIds = [
        ...(Array.isArray(session.archivedNativeIds) ? session.archivedNativeIds.slice(-15) : []),
        { engine, nativeId, archivedAt: relay.now(), reason: capsule.reason },
      ];
    }
    // Explicit handoff from a linked history must not bind the new thread
    // to the old source. Its original transcript stays on disk.
    if (engine === "antigravity" && nativeId) {
      if (session.nativeHistories?.[engine]?.nativeId === nativeId) {
        session.nativeHistories = { ...session.nativeHistories };
        delete session.nativeHistories[engine];
      }
      if (session.nativeHistory?.engine === engine && session.nativeHistory.nativeId === nativeId) session.nativeHistory = null;
    }
    session.nativeIds = { ...session.nativeIds, [engine]: nextId };
    if (session.engine === engine) session.nativeId = nextId;
    if (session.contextCursors) {
      session.contextCursors = { ...session.contextCursors };
      delete session.contextCursors[engine];
      if (capsule.memberId) delete session.contextCursors[`member:${capsule.memberId}`];
    }
    session.pendingHandoffCapsule = capsule;
    session.bindingSwitchSeq = (session.bindingSwitchSeq || 0) + 1;
    if (reply) reply.nativeId = nextId;
    if (task) task.nativeId = nextId;
    try {
      relay.touchSession(session);
      relay.saveNow();
    } catch (error) {
      if (reply) reply.nativeId = nativeId;
      if (task) task.nativeId = previousTaskNativeId;
      for (const key of Object.keys(session)) if (!Object.hasOwn(before, key)) delete session[key];
      Object.assign(session, before);
      throw error;
    }
    if (job) job.nativeId = nextId;
    relay.emitSession(session, { changedMessageIds: reply ? [reply.id] : [] });
  }

  relay.recoverNativeSession = async function recoverNativeSession(sessionId, body = {}) {
    relay.assertPersistenceWritable();
    const rootSession = relay.getSession(sessionId);
    const src = body && typeof body === "object" && !Array.isArray(body) ? body : {};
    const mode = src.mode === "compact" ? "compact" : "fresh-handoff";
    const memberId = typeof src.memberId === "string" && src.memberId.trim() ? src.memberId.trim() : null;
    const laneId = memberId && rootSession.groupLanes?.[memberId];
    const targetSession = laneId ? store.state.sessions[laneId] : rootSession;
    if (memberId && (laneId
      ? targetSession?.groupLane?.parentSessionId !== sessionId || targetSession.groupLane.memberId !== memberId
      : ![rootSession.groupParentMemberId, rootSession.memberId, rootSession.groupLane?.memberId].includes(memberId))) {
      throw fail(409, "成员会话绑定已变化，请刷新后再试");
    }
    const engine = (typeof src.engine === "string" && src.engine.trim()) || targetSession.engine || rootSession.engine || "antigravity";
    const bindingSeq = targetSession.bindingSwitchSeq || 0;
    const currentId = () => targetSession.nativeIds?.[engine] || (targetSession.engine === engine ? targetSession.nativeId : null) || null;
    const previousNativeId = currentId();
    if (src.expectedNativeId != null && previousNativeId !== src.expectedNativeId) {
      throw fail(409, "这条错误对应的原生会话已更换，请刷新后查看最新消息");
    }
    function assertRecoverable() {
      if (hasDirectSessionRun(targetSession, relay.getJob(targetSession.id)) || relay.isSessionPreparing(targetSession.id)
          || targetSession.stopState === "unconfirmed" || targetSession.unverifiedRestartRecovery) {
        throw fail(409, "当前会话正在执行或结束待核对，请先确认结束再恢复原生会话");
      }
      if ((targetSession.bindingSwitchSeq || 0) !== bindingSeq || currentId() !== previousNativeId
          || (laneId && rootSession.groupLanes?.[memberId] !== laneId)) throw fail(409, "会话绑定已变化，请刷新后再试");
    }
    assertRecoverable();
    await relay._closeRuntime(targetSession.id);
    assertRecoverable();

    if (mode === "compact") {
      if (engine !== "antigravity") throw fail(400, "原生磁盘压缩仅支持 Antigravity 会话");
      if (!previousNativeId || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,200}$/.test(previousNativeId)) {
        throw fail(400, "当前会话没有可压缩的 Antigravity 原生会话 ID");
      }
      const { execFile } = require("child_process");
      const { isAgyBinary, discoverHarnessCommand } = require("./harnesses");
      const conn = store.state.connections && store.state.connections.antigravity;
      const agyCmd = (conn && isAgyBinary(conn.command) && conn.command)
        || (conn && isAgyBinary(conn.acpCommand) && conn.acpCommand)
        || discoverHarnessCommand("antigravity");
      if (!agyCmd) throw fail(503, "未检测到 Antigravity CLI（agy）");
      const out = await new Promise((resolve, reject) => {
        execFile(agyCmd, ["conversations", "compact", "-y", previousNativeId], {
          windowsHide: true,
          timeout: 60_000,
          maxBuffer: 2 * 1024 * 1024,
        }, (err, stdout, stderr) => {
          const text = String(stdout || "") + (stderr ? "\n" + String(stderr) : "");
          if (err) reject(fail(502, `压缩 Antigravity 原生会话失败：${redactString(text || err.message).slice(0, 300)}`));
          else resolve(text.trim());
        });
      });
      const skippedRecent = /modified in the last|No conversations to compact/i.test(out);
      const failure = lastMediaFailure(targetSession, previousNativeId, memberId);
      if (!skippedRecent && failure) {
        assertRecoverable();
        failure.nativeMediaCompacted = true;
        relay.touchSession(targetSession);
        relay.saveNow();
        relay.emitSession(targetSession, { changedMessageIds: [failure.id] });
      }
      return {
        ok: !skippedRecent,
        mode: "compact",
        engine,
        sessionId: targetSession.id,
        nativeId: previousNativeId,
        skippedRecent,
        output: redactString(out).slice(0, 1000),
      };
    }

    const handoffCapsule = nativeHandoffCapsule(targetSession, engine, previousNativeId, memberId,
      settingFlag(store, null, "shareContext", true), src.reason || undefined);
    commitNativeHandoff(targetSession, handoffCapsule);
    return {
      ok: true,
      mode: "fresh-handoff",
      engine,
      sessionId: targetSession.id,
      rootSessionId: rootSession.id,
      memberId,
      previousNativeId,
      handoffChars: handoffCapsule && handoffCapsule.text ? handoffCapsule.text.length : 0,
    };
  };

  async function changeAntigravityAccount(operation, signal) {
    if (!relay.antigravityAccounts) throw fail(503, "antigravity_accounts_unavailable");
    const checkBusy = () => {
      const runningJob = [...relay.jobs.values()].some(j => j && j.engine === "antigravity");
      const runningTask = Object.values(store.state.tasks || {}).some(t =>
        t && ["running", "starting", "stopping"].includes(t.status)
        && ((t.engine || t.input?.engine || store.state.sessions?.[t.sessionId]?.engine) === "antigravity")
      );
      const preparing = [...preparations.values()].some(p => p.engine === "antigravity");
      if (runningJob || runningTask || preparing || relay.closing || relay.cliIsUpdating?.("antigravity")) {
        throw Object.assign(fail(409, "Antigravity 当前有任务正在运行，请等待完成或停止后再切换账号"), { code: "ANTIGRAVITY_SWITCH_BUSY" });
      }
    };
    const onBeforeSwitch = async () => {
      relay.invalidateAntigravityQuota?.();
      await relay.closeStandbyRuntimes?.("antigravity");
      for (const [sid, rt] of [...relay.runtimes.entries()]) {
        if (rt && rt.engine === "antigravity" && !relay.getJob(sid)) {
          const result = await relay._closeRuntime(sid, { retainOnUnverified: true });
          if (result?.cleanupVerified === false) {
            throw Object.assign(fail(409, "旧 CLI 进程退出尚未确认，请核对后再切换。"), { code: "ANTIGRAVITY_SWITCH_BUSY" });
          }
        }
      }
    };
    const onAfterSwitch = async () => {
      if (relay.modelsCache && typeof relay.modelsCache.invalidateEngine === "function") {
        relay.modelsCache.invalidateEngine("antigravity");
      }
      if (relay.harnessScanner && typeof relay.harnessScanner.scan === "function") {
        void relay.harnessScanner.scan(true).catch(() => {});
      }
    };
    try {
      return await operation(relay.antigravityAccounts, { checkBusy, onBeforeSwitch, onAfterSwitch, signal });
    } finally {
      if (!relay.antigravityAccounts.isCliChanging?.()) {
        relay.invalidateAntigravityQuota?.();
        if (!relay.closing) relay._backendServices?.scheduler?.kick?.();
      }
    }
  }
  relay.switchAntigravityAccount = id => changeAntigravityAccount((mgr, hooks) => mgr.switchAccount(id, hooks));
  relay.loginAntigravityAccount = (body, signal) =>
    changeAntigravityAccount((mgr, hooks) => mgr.cliLogin(body, hooks), signal);
  relay.captureAntigravityAccount = (body, signal) =>
    changeAntigravityAccount((mgr, hooks) => mgr.captureCurrentCliAccount(body, hooks), signal);

  relay.close = async function close(closeOptions) {
    if (relay._closePromise) return relay._closePromise;
    if (closeOptions?.discardWrites === true) {
      store.discardPendingWrites?.(); discardWrites = true;
      if (relay._saveTimer) { clearTimeout(relay._saveTimer); relay._saveTimer = null; }
    }
    // Only the writer's controlled host shutdown can request this. A window
    // relaunch must leave the live owner alone, as must an API opt-out.
    if (closeOptions?.resumeAfterRestart === true && !discardWrites && !relay._writerReleased &&
        !relay.closing && !relay.appExitScheduled) {
      try { relay.stageTaskRestart({ hostExit: true }); }
      catch (error) {
        relay.declineTaskRestart("RESTART_STAGE_FAILED");
        relay.emitGlobal("scheduler-error", { code: error.code || "RESTART_STAGE_FAILED" });
      }
    }
    relay.closing = true;
    relay.filterTaskRestartOnClose(preparations);
    for (const preparation of preparations.values()) {
      preparation.stopRequested = true;
      preparation.controller.abort({ source: "host", phase: "preparing" });
    }
    const finishClose = async () => {
    const closeErrors = [];
    const safelyClose = async (fn) => { try { await fn(); } catch (err) { closeErrors.push(err); } };
    // Immediately checkpoint any pending streaming text or deferred drafts BEFORE
    // waiting on slow browser/SSH/CLI teardowns, so abrupt OS shutdown kills cannot
    // discard recent messages still sitting in the debounce window.
    if (!discardWrites && !relay._writerReleased && relay.persistenceHealth().writable
      && (relay._saveTimer || streamSaveDirty || store.hasPendingDeferred?.())) {
      await safelyClose(() => relay.saveNow());
    }
    // Attempts already parked as "结束待核对" before this quit keep their own diagnosis.
    for (const job of relay.jobs.values()) job.parkedBeforeClose = Boolean(job.awaitingConfirmation);
    await relay.closeRuntimeResources();
    if (typeof relay.closeStandbyRuntimes === "function") await safelyClose(() => relay.closeStandbyRuntimes());
    await safelyClose(() => relay.managedBrowser.close());
    await safelyClose(() => relay.sshChat.close());
    await safelyClose(() => relay.sshWorkspace.closeAll());
    await safelyClose(() => relay.panelWorkspace.close());
    await safelyClose(() => relay.agentMemory.flush());
    await safelyClose(() => relay.contextEvidenceHost.close());
    await safelyClose(() => relay.webToolsMcpHost.close());
    await safelyClose(() => relay.webToolsHost.close());
    relay.recheckRestartJobs();
    // Some ACP adapters finish session/prompt with "cancelled" while close()
    // is still waiting for process-tree confirmation. Keep the exact attempts.
    const closingJobs = [...relay.jobs.values()];
    for (const job of closingJobs) {
      const preSession = store.state.sessions[job.sessionId];
      const preMsg = preSession?.messages?.find(m => m && m.id === job.agentMsgId);
      if (preMsg?.role === "agent" && preMsg.executionEnded === true) {
        job.settledBeforeClose = true;
      }
      job.stopRequested = true;
      job.closed = true;
      job.cancelConnect?.();
      job.awaitingStopTurn?.(null);
      for (const pending of [...job.pendingApprovals.values()]) relay._settlePending(pending, "close");
      relay._expireUserInputs(job, "close");
      relay._expireInteractionRequests(job, "close");
    }
    await safelyClose(() => relay.modelsCache.close());
    if (relay.antigravityAccounts && typeof relay.antigravityAccounts.close === "function") await safelyClose(() => relay.antigravityAccounts.close());
    if (relay.nativeHistory && typeof relay.nativeHistory.close === "function") await safelyClose(() => relay.nativeHistory.close());
    if (typeof relay.closeHarnesses === "function") await safelyClose(() => relay.closeHarnesses());
    if (relay.registry && typeof relay.registry.closeEngineDiscovery === "function") await safelyClose(() => relay.registry.closeEngineDiscovery());
    if (relay.registry && typeof relay.registry.closeTemporaryAdapters === "function") await safelyClose(() => relay.registry.closeTemporaryAdapters());
    for (const job of relay.jobs.values()) {
      if (job.adapter && !relay.runtimes.has(job.sessionId) && typeof job.adapter.close === "function") {
        await safelyClose(() => relay._closeAdapter(job.adapter));
      }
    }
    if (typeof relay.closeServices === "function") {
      await safelyClose(() => relay.closeServices());
    }
    for (const sessionId of [...relay.runtimes.keys()]) await safelyClose(() => relay._closeRuntime(sessionId));
    // A normal quit ends the turns this service owns: once an attempt's engine
    // process was closed here and its exit was confirmed, that attempt is over.
    // Record it, so the next start shows an interrupted turn that can be
    // continued. "结束待核对" stays for exits nobody observed (crash, kill, power
    // loss) and for a close that could not be confirmed.
    for (const job of closingJobs) {
      let verified = false;
      try {
        const result = job.adapter && typeof job.adapter.close === "function" ? await relay._closeAdapter(job.adapter) : null;
        relay.recordRestartExit(job, result);
        verified = !job.ranTurn && !job.adapter
          || Boolean(result && (result.cleanupVerified === true || !classifyRestartExit(result, job.protocol)));
      } catch (error) {
        relay.recordRestartExit(job, null);
        if (!closeErrors.includes(error)) closeErrors.push(error);
      }
      const session = store.state.sessions[job.sessionId];
      if (!verified || !session) continue;
      const at = relay.now();
      const msg = (session.messages || []).find(m => m && m.id === job.agentMsgId);
      const currentJob = relay.getJob(job.sessionId);
      if (currentJob && currentJob !== job) continue;
      const isActiveOwner = currentJob === job;
      const settledByShutdown = !job.parkedBeforeClose && !job.confirmedEndedByUserStop && !job.settledBeforeClose;
      if (!isActiveOwner && !settledByShutdown) continue;
      job.exitVerified = true;
      job.quitSettled = true;
      job.awaitingConfirmation = false;
      job.consumeEvents = false;
      if (isActiveOwner) relay.jobs.delete(job.sessionId);
      const msgMatches = Boolean(msg?.role === "agent" && msg.taskId === job.taskId);
      const cutShort = Boolean(
        msgMatches && settledByShutdown && msg.status !== "completed"
        && (msg.executionEnded !== true || msg.status === "failed")
      );
      if (cutShort) {
        endedByQuit(msg);
        msg.deliveryState = job.ranTurn ? "confirmed_ended" : "not_delivered";
      } else if (msgMatches && settledByShutdown && msg.status === "interrupted") {
        msg.executionEnded = true;
        if (!msg.executionEndConfirmation || (msg.executionEndConfirmation.by === "restart" && msg.executionEndConfirmation.verified === false)) {
          msg.executionEndConfirmation = { by: "runtime_closed", at };
        }
        if (msg.errorInfo && typeof msg.errorInfo === "object") msg.errorInfo.executionEnded = true;
        if (!msg.deliveryState || ["unknown", "preparing", "accepted"].includes(msg.deliveryState)) {
          msg.deliveryState = job.ranTurn ? "confirmed_ended" : "not_delivered";
        }
        msg.finishedAt = msg.finishedAt || at;
      }
      if (msgMatches && settledByShutdown && msg.status !== "completed" && msg.execution && Array.isArray(msg.execution.items)) {
        for (const item of msg.execution.items) {
          if (item && ["running", "in_progress", "inProgress", "pending"].includes(item.status)) {
            item.status = "interrupted";
          }
          if (item?.collaboration?.source === "claude-native" && ["running", "in_progress", "pending"].includes(item.collaboration.status)) {
            item.collaboration = { ...item.collaboration, status: "interrupted" };
          }
        }
        msg.executionSummary = summarizeExecution(msg.execution, msg.status);
      }
      const task = job.taskId && store.state.tasks ? store.state.tasks[job.taskId] : null;
      if (settledByShutdown && task && task.status !== "completed" && task.status !== "cancelled" && msg?.status !== "completed") {
        task.status = "interrupted";
        task.error = cutShort ? QUIT_NOTE : (task.error || QUIT_NOTE);
        delete task.errorInfo;
        task.executionEnded = true;
        task.deliveryState = job.ranTurn ? "confirmed_ended" : "not_delivered";
        task.queueReason = null;
        task.finishedAt = task.finishedAt || at;
        task.responseMessageId = task.responseMessageId || job.agentMsgId;
        if (job.ranTurn && job.nativeId && !task.nativeId) task.nativeId = job.nativeId;
        if (job.ranTurn && job.turnId && !task.turnId) task.turnId = job.turnId;
      }
      recordExecutionEnded(session, "runtime_closed", at, QUIT_NOTE);
      session.busy = false;
      session.stopState = null;
      session.stopError = null;
      relay.touchSession(session, { now: at });
      relay._mirrorGroupLane?.(session, { immediate: true });
      await safelyClose(() => relay._settlePendingGroupOutcome?.(session, job, msg));
    }
    if (relay.modelSources && typeof relay.modelSources.close === "function") await safelyClose(() => relay.modelSources.close());
    relay._closeSessionPush();
    relay.commitTaskRestart();
    if (!relay._writerReleased) await safelyClose(() => relay.saveNow());
    // A final control save fences every older stage; wait until those workers
    // have finished and removed their own temporary files before owner release.
    await safelyClose(() => store.closeDeferred?.());
    if (closeErrors.length) throw new AggregateError(closeErrors, "一个或多个运行资源未能完成关闭");
    store.close?.();
    relay._writerReleased = true;
    };
    const pendingClose = finishClose().catch(error => {
      if (relay._closePromise === pendingClose) relay._closePromise = null;
      throw error;
    });
    relay._closePromise = pendingClose;
    return pendingClose;
  };

  attachBackendServices(relay, opts);
  require("./project-relocation").attachProjectRelocation(relay, nativeHandoffCapsule);
  require("./task-restart").attachRestartRecovery(relay);
  require("./image-input").attachImageInput(relay);
  relay._resolveProxyFingerprint = typeof opts.resolveProxyFingerprint === "function"
    ? opts.resolveProxyFingerprint
    : (opts.createGrok || opts.createCodex ? async () => null : () => resolveSystemProxyFingerprintAsync(process.env));
  attachRuntimeResources(relay, opts);
  attachAntigravityPrewarm(relay, opts);
  attachRevert(relay, opts);
  attachSchedules(relay, opts);
  require("./skill-folders").attachSkillFolders(relay, opts);
  require("./mh-resource-files").attachMhResourceFiles(relay, opts);
  relay.systemPrompts = createSystemPrompts(relay, opts);
  attachSkillsMcp(relay, opts);
  attachNativeCatalogOverlay(relay);
  // Trusted launch/test configuration only; HTTP clients cannot supply runners or sources.
  attachCliUpdates(relay, opts.cliUpdates);
  attachNativeCommands(relay);
  attachNativeHistory(relay, opts);
  require("./session-deletion").attachSessionDeletion(relay, opts.sessionDeletion || {});
  relay.browseFolder = browseFolder;
  relay.agentMemory = require("./agent-memory").createAgentMemory({
    dataDir: store.dataDir,
    assertWritable: () => store.assertWritable(),
    listSessions: () => Object.values(store.state.sessions || {}),
    onChange: info => relay.emitGlobal("memory_updated", info),
  });
  relay.knowledgeVault = require("./knowledge-vault").createKnowledgeVault({ dataDir: store.dataDir });
  relay.sshWorkspace = require("./ssh-workspace").createSshWorkspace({
    dataDir: store.dataDir,
    assertWritable: () => store.assertWritable(),
    ...(!opts.usePersonalResourceDefaults ? { sshDir: path.join(store.dataDir, ".ssh") } : {}),
    ...opts.sshOptions,
  });
  const getWorkspaceSession = id => {
    relay.assertSessionContentAvailable(id);
    return relay.getSession(id);
  };
  relay.sshChat = require("./ssh-chat").createSshChat({ getSession: getWorkspaceSession, sshWorkspace: relay.sshWorkspace });
  relay.panelWorkspace = require("./panel-workspace").createPanelWorkspace({
    dataDir: store.dataDir, getSession: getWorkspaceSession, assertWritable: () => store.assertWritable(),
  });
  relay.managedAgents = createManagedAgents(relay);
  relay.managedBrowser = createManagedBrowserManager({ getSession: id => relay.getSession(id), getJob: id => relay.getJob(id),
    // Only signal the owning viewer. Browser state and capabilities stay
    // process-local; browser events never touch the conversation revision.
    onActivity: relay.emitBrowserActivity,
    browserOptions: opts.managedBrowserOptions, createBrowser: opts.createManagedBrowser, isMcpEnabled: relay.isBrowserMcpEnabled });
  attachModelToolRuntime(relay, opts);
  relay.getSessionAttachmentLifecycle = function getSessionAttachmentLifecycle(sessionId) {
    const session = relay.getSession(sessionId);
    const runtime = relay.runtimes.get(sessionId);
    const archivedIds = runtime?.adapter?.getArchivedAttachmentIds?.() || new Set();
    const modelSupportsVision = session.engine === "pi"
      ? (runtime?.adapter ? runtime.adapter.capabilities?.image !== false : true)
      : session.engine !== "dsh";
    const byId = new Map();
    const ensure = (id, hint) => {
      if (!id) return null;
      if (!byId.has(id)) {
        const rec = relay.files?.get?.(id) || null;
        const abs = rec ? (rec.absPath || relay.files?.absPath?.(id) || null) : null;
        let fileExists = false;
        if (abs) {
          try { fileExists = require("fs").existsSync(abs); } catch (_) { fileExists = false; }
        }
        byId.set(id, {
          id,
          name: rec?.name || hint?.name || id,
          kind: rec?.kind || hint?.kind || "unknown",
          mime: rec?.mime || hint?.mime || null,
          bytes: rec?.bytes ?? hint?.bytes ?? null,
          sha256: rec?.sha256 || null,
          fileState: rec && fileExists ? "stored" : rec ? "missing_disk_file" : "not_indexed",
          messageLinkState: "unlinked",
          linkedMessageIds: [],
          queuedTaskIds: [],
          deliveries: {},
          modelVisibility: !modelSupportsVision && (rec?.kind || hint?.kind) === "image" ? "omitted_non_vision" : archivedIds.has(id) ? "archived_re_readable" : "unlinked",
        });
      }
      return byId.get(id);
    };
    for (const d of session.draftAttachments || []) {
      const entry = ensure(d?.id, d);
      if (entry) entry.messageLinkState = "draft";
    }
    for (const t of Object.values(store.state.tasks || {})) {
      if (!t || t.sessionId !== sessionId || t.status !== "queued") continue;
      for (const id of t.input?.attachments || []) {
        const entry = ensure(id);
        if (entry) {
          entry.queuedTaskIds.push(t.id);
          if (entry.messageLinkState === "unlinked") entry.messageLinkState = "queued";
        }
      }
    }
    for (const m of session.messages || []) {
      if (!m || !Array.isArray(m.attachments)) continue;
      for (const a of m.attachments) {
        const entry = ensure(a?.id, a);
        if (!entry) continue;
        entry.messageLinkState = "linked_message";
        if (!entry.linkedMessageIds.includes(m.id)) entry.linkedMessageIds.push(m.id);
        if (m.attachmentDeliveries && typeof m.attachmentDeliveries === "object") {
          Object.assign(entry.deliveries, JSON.parse(JSON.stringify(m.attachmentDeliveries)));
        }
        if (modelSupportsVision || entry.kind !== "image") {
          entry.modelVisibility = archivedIds.has(entry.id)
            ? "archived_re_readable"
            : Object.keys(entry.deliveries).length > 0 ? "active" : "pending_delivery";
        }
      }
    }
    return [...byId.values()];
  };

  relay.webToolsMcpHost = createWebToolsMcpHost({
    getHost: id => {
      try { return relay.webToolsHost.forSession(id); }
      catch (error) { if (error.code === "WEB_BINDING_UNAVAILABLE") return null; throw error; }
    },
    getContext: (id, generation) => {
      const runtime = relay.runtimes.get(id), job = relay.getJob(id);
      if (relay.closing || !runtime || runtime.webToolsGeneration !== generation || runtime.releasing
        || !job || job.adapter !== runtime.adapter || !job.ranTurn || !job.consumeEvents || job.stopRequested || job.closed || !job.nativeId) return null;
      const turnId = job.protocol === "codex" ? job.turnId || runtime.adapter.activeTurn?.id : job.agentMsgId;
      if (!turnId) return null;
      return { sessionId: id, nativeSessionId: job.nativeId, turnId, taskId: job.taskId };
    },
    onResult: (web, context) => {
      const runtime = relay.runtimes.get(context.sessionId), job = relay.getJob(context.sessionId);
      if (!runtime || runtime.webToolsGeneration !== context.generation || job?.adapter !== runtime.adapter) return;
      relay._onAdapterEvent(context.sessionId, { type: "notification", method: "mh/web_result", params: {
        sessionId: context.nativeSessionId, threadId: context.nativeSessionId, turnId: context.turnId,
        ownerSessionId: context.sessionId, ...(context.taskId ? { taskId: context.taskId } : {}), attemptId: job.agentMsgId,
        correlation: "host_bridge", turnIdentity: job.protocol === "codex" ? "native_turn" : "accepted_attempt",
        normalized: { kind: "tool_result", toolCallId: web.callId, name: "mh_web_" + web.kind, result: { details: { web } }, status: web.status },
      } }, runtime.adapter, runtime.engine);
    },
  });

  return relay;
  } catch (error) {
    // No native attempt can have been accepted before construction returns.
    // A failed constructor must never flush its partially initialized snapshot.
    try { store.discardPendingWrites?.(); store.close?.(); } catch (_) {}
    throw error;
  }
}

module.exports = {
  createRelay,
  titleFrom,
  isForbiddenNativeId,
  nativeIdFromCodex,
};
