"use strict";
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { randomUUID } = require("node:crypto");
const { createRestrictedTools, within } = require("./pi-tools");
const { createManagedTools } = require("./pi-managed-tools");
const { createContextEvidenceTools } = require("./pi-context-evidence-tools");
const { createResourceTools } = require("./pi-resource-tools");
const { createWebTools } = require("./pi-web-tools");
const { normalizeErrorInfo } = require("../lib/error-info");
const { modelInput, validatePiImages } = require("../lib/pi-image-input");
const { PiRequestRecovery, MAX_RETRIES, MAX_AUTO_WAIT_MS, NO_CONTENT_MESSAGE, NO_CONTENT_UNCONFIRMED_MESSAGE } = require("../lib/pi-request-recovery");
const noContentMessage = info => info?.abortSource === "response_no_content"
  ? info.executionEnded === false ? NO_CONTENT_UNCONFIRMED_MESSAGE : NO_CONTENT_MESSAGE : null;
const { resolveReasoning } = require("../../app/lib/pi-model-reasoning");
const { legacyPiContext, resolvePiContext, validatePiContextSnapshot } = require("../../app/lib/pi-context-policy");
const { requestPolicyFromSnapshot, applyPiOutputPolicy } = require("../../app/lib/pi-output-policy");
const { buildPiContextDetails, loadPiContextEstimators } = require("../../app/lib/pi-context-components");
const { compactOldToolResults, planToolCycleConsolidation, sha256Text } = require("../lib/pi-context-transform");
const { createToolEvidenceStore, createEvidenceTool, isStableProjectionPolicy } = require("../lib/pi-tool-evidence");
const { createPiCacheObservation } = require("../lib/pi-cache-observation");
const { buildPiWorkInstructions } = require("../lib/pi-work-guidance");
const { sanitizeAssistantContextMessages, sanitizeProviderPayload } = require("../lib/pi-thinking-sanitize");

const PI_CAPABILITIES = Object.freeze({ resume: true, steer: true, approvals: true, fork: false, image: true, images: true,
  backgroundTasks: false, nativeSubagents: false, mcp: false, skills: false, sandbox: false,
  managedPlan: false, managedSubagents: false, contextEvidenceRead: false,
  permissionEnforcement: "host-tool-policy", livePermissions: true, shell: true, processStrategy: "embedded", supportedSdkVersion: "1.4.0" });
const CONTINUATION_CONTROL = "Continue the current answer from its exact stopping point. Do not restart or repeat earlier text. Do not call tools or repeat completed actions. Finish only the remaining answer.";
const IMAGE_REJECTION_CODE_MAP = Object.freeze({
  PI_IMAGE_UNSUPPORTED: "PI_IMAGE_UNSUPPORTED",
  IMAGE_NOT_SUPPORTED: "IMAGE_NOT_SUPPORTED",
  IMAGE_UNSUPPORTED: "IMAGE_UNSUPPORTED",
  UNSUPPORTED_IMAGE: "PI_IMAGE_UNSUPPORTED",
  VISION_NOT_SUPPORTED: "PI_IMAGE_UNSUPPORTED",
  MULTIMODAL_NOT_SUPPORTED: "PI_IMAGE_UNSUPPORTED",
  INVALID_IMAGE_INPUT: "PI_IMAGE_UNSUPPORTED",
});
function normalizeImageRejectionCode(value) {
  if (typeof value !== "string") return null;
  const key = value.trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return Object.prototype.hasOwnProperty.call(IMAGE_REJECTION_CODE_MAP, key) ? IMAGE_REJECTION_CODE_MAP[key] : null;
}
function extractImageRejectionCode(cause, fallbackText = "") {
  for (const cand of [cause?.code, cause?.errorCode, cause?.errorInfo?.code, cause?.error?.code, cause?.error?.type, cause?.cause?.code]) {
    const mapped = normalizeImageRejectionCode(cand);
    if (mapped) return mapped;
  }
  const texts = [typeof cause === "string" ? cause : null, cause?.errorMessage, cause?.message, cause?.error?.message, fallbackText]
    .filter(t => typeof t === "string" && t);
  for (const text of texts) {
    for (const m of text.matchAll(/"(?:code|errorCode|error_code|type)"\s*:\s*"([^"\\]{1,120})"/gi)) {
      const mapped = normalizeImageRejectionCode(m[1]);
      if (mapped) return mapped;
    }
    const token = text.match(/\b(PI_IMAGE_UNSUPPORTED|IMAGE_NOT_SUPPORTED|IMAGE_UNSUPPORTED|UNSUPPORTED_IMAGE|VISION_NOT_SUPPORTED|MULTIMODAL_NOT_SUPPORTED|INVALID_IMAGE_INPUT)\b/i);
    if (token) return normalizeImageRejectionCode(token[1]);
  }
  return null;
}
const assistantText = message => Array.isArray(message?.content) ? message.content.filter(part => part?.type === "text" && typeof part.text === "string").map(part => part.text).join("") : "";
const snapshotAnswer = message => Array.isArray(message?.content)
  ? { answer: { selection: "sdk_final_snapshot", source: "pi-sdk-message-end", issue: null } } : {};
const normalizedText = value => String(value || "").replace(/\s+/g, " ").trim();
const hasToolCall = message => message?.content?.some(part => part?.type === "toolCall") === true;
function replayedText(next, current, seen) {
  if (!next) return false;
  for (const previous of new Set([current, ...seen].filter(Boolean))) {
    if (previous.includes(next) || next.startsWith(previous)) return true;
    // A substantial suffix replay is also a restart, even if followed by new text.
    // Do not guess how to trim generated prose or silently rewrite the answer.
    const head = next.slice(0, 8192), tail = previous.slice(-8192), marker = head.slice(0, 32);
    if (marker.length < 32) continue;
    for (let offset = tail.indexOf(marker); offset !== -1; offset = tail.indexOf(marker, offset + 1)) {
      if (head.startsWith(tail.slice(offset))) return true;
    }
  }
  return false;
}
function error(code, message) { return Object.assign(new Error(message), { code }); }
function detectPiRuntime(runtimePath) {
  if (!runtimePath || !path.isAbsolute(runtimePath) || !fs.existsSync(runtimePath)) return { installed: false, version: null, compatible: false, reason: "PI_COMPONENT_MISSING" };
  try {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(path.dirname(runtimePath), "../package.json"), "utf8"));
    return { installed: true, version: pkg.version, compatible: pkg.name === "@earendil-works/pi-coding-agent" && pkg.version === "1.4.0", capabilities: PI_CAPABILITIES };
  } catch (_) { return { installed: true, version: null, compatible: false, reason: "PI_COMPONENT_INVALID" }; }
}
function isolatedLoader(sdk, instructions) {
  return { getExtensions: () => ({ extensions: [], errors: [], runtime: sdk.createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }), getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }), getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => buildPiWorkInstructions(instructions || undefined),
    getSystemPromptSource: () => undefined, getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [],
    extendResources: () => {}, reload: async () => {} };
}
class PiSdkAdapter {
  constructor(options = {}) {
    this.options = { ...options };
    this.explicitContextSnapshot = Boolean(options.piContextSnapshot);
    this.boundSessionSnapshot = null;
    delete this.options.modelSource;
    this.protocol = "pi-sdk";
    this.canSteer = true;
    this.supportsSessionApproval = false;
    this.capabilities = PI_CAPABILITIES;
    this.cwd = options.cwd || options.projectRoot;
    this.projectRoot = options.projectRoot || this.cwd;
    this.sessionRoot = options.sessionRoot;
    this.source = options.modelSource ? { ...options.modelSource } : null;
    // A host-owned runtime policy, independent of ambient SDK environment
    // defaults. Long retention remains opt-in and provider compatibility still
    // decides which HTTP fields are supported; no keepalive requests are added.
    this.cacheRetention = options.cacheRetention ?? "short";
    if (!["none", "short", "long"].includes(this.cacheRetention)) throw error("PI_CACHE_RETENTION_INVALID", "Unsupported Pi cache retention policy");
    this.toolResultProjection = options.toolResultProjection ?? "stable-v1";
    if (!["stable-v1", "legacy-v1"].includes(this.toolResultProjection)) throw error("PI_TOOL_PROJECTION_INVALID", "Unsupported Pi tool-result projection policy");
    this.executionMode = options.executionMode || "read-only";
    if (!["read-only", "project", "full"].includes(this.executionMode)) throw error("PI_PERMISSION_INVALID", "Unsupported Pi execution mode");
    this.permissionRevision = 0;
    this.toolControllers = new Set();
    this.activeToolCommands = new Map();
    this._watchedCommandCompletions = new Set();
    this.currentModel = options.model || null;
    this.currentEffort = null;
    this.onEvent = options.onEvent || (() => {});
    this.onApproval = options.onApproval;
    this.onUserInput = options.onUserInput;
    this.events = [];
    this._eventSequence = 0;
    this.sessionId = null;
    this.turnId = null;
    this.session = null;
    this.promptInFlight = false;
    this.inFlightRequests = 0;
    this._consolidatedToolCallIds = new Set();
    this._dedupedReadMap = new Map();
    this._archivedImageLookup = new Map();
    this.lastRequestBudget = null;
    this.lastCompactionSnapshot = null;
    this.closed = false;
  }
  getArchivedAttachmentIds() {
    return new Set([...this._archivedImageLookup.values()].map(x => x.attachmentId).filter(Boolean));
  }
  _inspectFinalRequestBudget(payload, policy) {
    const utf8 = val => (val == null ? 0 : Buffer.byteLength(typeof val === "string" ? val : JSON.stringify(val), "utf8"));
    const estTok = bytes => Math.ceil(bytes / 4);
    const bucket = () => ({ tokens: 0, utf8Bytes: 0 });
    const add = (b, bytes, tokOverride) => { b.utf8Bytes += bytes; b.tokens += tokOverride != null ? tokOverride : estTok(bytes); };
    const cats = {
      systemPrompt: bucket(),
      toolDefinitions: bucket(),
      projectContext: bucket(),
      checkpoint: bucket(),
      history: bucket(),
      newMessages: bucket(),
      newImages: bucket(),
      toolResults: bucket(),
      outputReserve: bucket(),
    };
    if (payload?.system !== undefined) add(cats.systemPrompt, utf8(payload.system));
    if (payload?.instructions !== undefined) add(cats.systemPrompt, utf8(payload.instructions));
    if (payload?.tools !== undefined) add(cats.toolDefinitions, utf8(payload.tools));

    const rawMsgs = Array.isArray(payload?.messages) ? payload.messages : Array.isArray(payload?.input) ? payload.input : [];
    let lastUserIdx = -1;
    for (let i = rawMsgs.length - 1; i >= 0; i--) {
      if (rawMsgs[i]?.role === "user") { lastUserIdx = i; break; }
    }
    const inspectParts = (msg, isLatestUser) => {
      const role = msg?.role || msg?.type || "";
      if (role === "system" || role === "developer") { add(cats.systemPrompt, utf8(msg)); return; }
      if (role === "tool" || role === "toolResult" || msg?.type === "function_call_output") {
        add(cats.toolResults, utf8(msg));
        return;
      }
      const text = typeof msg?.content === "string" ? msg.content : JSON.stringify(msg?.content ?? msg ?? "");
      if (/<summary>|compaction_summary|\[上下文摘要\]/i.test(text)) { add(cats.checkpoint, utf8(msg)); return; }
      if (/\[上下文结转\]|mh-context-evidence:|Workspace delta/i.test(text)) { add(cats.projectContext, utf8(msg)); return; }
      const parts = Array.isArray(msg?.content) ? msg.content : null;
      if (parts) {
        let nonImageBytes = 0;
        for (const p of parts) {
          if (p?.type === "image" || p?.type === "image_url" || p?.type === "input_image" || p?.source?.type === "base64") {
            const imgBytes = utf8(p);
            const imgTok = Math.max(1200, Math.ceil(imgBytes / 750));
            add(cats.newImages, imgBytes, imgTok);
          } else if (p?.type === "tool_result") {
            add(cats.toolResults, utf8(p));
          } else {
            nonImageBytes += utf8(p);
          }
        }
        if (nonImageBytes > 0) add(isLatestUser ? cats.newMessages : cats.history, nonImageBytes);
        return;
      }
      add(isLatestUser ? cats.newMessages : cats.history, utf8(msg));
    };
    rawMsgs.forEach((m, idx) => inspectParts(m, idx === lastUserIdx));

    const effective = this.options.piContextSnapshot?.effective || {};
    const selectedModel = this.source?.models?.find?.(m => m.id === this.currentModel);
    const hardContextWindow = effective.hardContextWindow ?? (Number.isSafeInteger(selectedModel?.contextWindow) && selectedModel.contextWindow > 0 ? selectedModel.contextWindow : null) ?? effective.contextWindow ?? this.model?.contextWindow ?? 32768;
    const workingBudgetTokens = effective.workingBudgetTokens ?? effective.compaction?.triggerTokens ?? effective.contextWindow ?? hardContextWindow;
    const reserveTok = Number.isSafeInteger(policy?.maxTokens) && policy.maxTokens > 0
      ? Math.min(policy.maxTokens, effective.compaction?.reserveTokens ?? policy.maxTokens)
      : (effective.compaction?.reserveTokens ?? 0);
    cats.outputReserve.tokens = reserveTok;

    const totalInputUtf8Bytes = utf8(payload);
    const totalInputTokens = cats.systemPrompt.tokens + cats.toolDefinitions.tokens + cats.projectContext.tokens
      + cats.checkpoint.tokens + cats.history.tokens + cats.newMessages.tokens + cats.newImages.tokens + cats.toolResults.tokens;
    const budget = {
      components: cats,
      totalInputTokens,
      totalInputUtf8Bytes,
      hardContextWindow,
      workingBudgetTokens,
      withinHardWindow: totalInputTokens + cats.outputReserve.tokens <= hardContextWindow,
      withinWorkingBudget: totalInputTokens <= workingBudgetTokens,
      checkedAt: new Date().toISOString(),
    };
    this.lastRequestBudget = budget;
    return budget;
  }
  getApprovalDecisions(method) { return method === "pi/tool/requestApproval" ? ["allow_once", "reject"] : []; }
  _commandUnconfirmed() {
    return Object.assign(error("PI_COMMAND_STOP_UNCONFIRMED", "命令进程树是否结束尚未确认；已保留执行保护，不能开始下一轮或释放运行时"),
      { errorInfo: normalizeErrorInfo({ category: "runtime", retryable: false, executionEnded: false }) });
  }
  _onCommandState(state) {
    if (!state || typeof state.key !== "string" || state.nativeSessionId !== this.sessionId) return;
    const verified = state.phase === "closed" && state.executionEnded === true && state.cleanupVerified === true;
    if (verified) {
      this.activeToolCommands.delete(state.key); this._watchedCommandCompletions.delete(state.key);
      const pending = this._unconfirmedToolTurn;
      if (!this.activeToolCommands.size && pending && pending.turnId === state.turnId) {
        this._unconfirmedToolTurn = null;
        const terminal = { type: "native_terminal", params: { sessionId: pending.sessionId, turnId: pending.turnId, attemptId: pending.attemptId },
          outcome: { ...pending.outcome, executionEnded: true, errorInfo: { ...pending.outcome.errorInfo, executionEnded: true } } };
        this.events.push(terminal); this.onEvent(terminal);
      }
      return;
    }
    this.activeToolCommands.set(state.key, state);
    if (state.completion && !this._watchedCommandCompletions.has(state.key)) {
      this._watchedCommandCompletions.add(state.key);
      Promise.resolve(state.completion).then(final => this._onCommandState(final), () => {
        // Rejected private cleanup cannot establish a terminal. Keep the handle.
        const current = this.activeToolCommands.get(state.key);
        if (current) this.activeToolCommands.set(state.key, { ...current, phase: "unconfirmed", executionEnded: false, cleanupVerified: false });
      });
    }
  }
  _rememberToolOutcome(outcome, params) {
    if (!this.activeToolCommands.size) return outcome;
    outcome.executionEnded = false;
    outcome.errorCode = "PI_COMMAND_STOP_UNCONFIRMED";
    outcome.errorInfo = normalizeErrorInfo({ ...outcome.errorInfo, category: outcome.errorInfo?.category || "runtime", retryable: false, executionEnded: false });
    this._unconfirmedToolTurn = { sessionId: this.sessionId, turnId: this.turnId, attemptId: params.attemptId,
      outcome: { status: outcome.status, failed: outcome.failed, errorCode: "PI_COMMAND_STOP_UNCONFIRMED", error: outcome.error || this._commandUnconfirmed().message,
        errorInfo: outcome.errorInfo } };
    return outcome;
  }
  async start() {
    if (this.closed) throw error("PI_CLOSED", "Pi adapter is closed");
    if (!this.sessionRoot || !path.isAbsolute(this.sessionRoot)) throw error("PI_SESSION_ROOT_REQUIRED", "Pi requires an explicit isolated session directory");
    if (!this.options.sdkLoader) {
      const detection = detectPiRuntime(this.options.runtimePath);
      if (!detection.installed) throw error("PI_COMPONENT_MISSING", "Install the optional Pi SDK component before running this engine");
      if (!detection.compatible) throw error("PI_VERSION_UNSUPPORTED", "This adapter requires Pi SDK 1.4.0");
    }
    this.sdk = this.options.sdkLoader ? await this.options.sdkLoader() : await import(pathToFileURL(this.options.runtimePath).href);
    this.contextEstimators = this.options.sdkLoader ? null : await loadPiContextEstimators(this.options.runtimePath, this.sdk.estimateTokens);
    if (!this.source || !this.source.id || !this.source.apiKey) throw error("MODEL_SOURCE_REQUIRED", "Select a configured model source with a credential");
    if (!["openai-completions", "openai-responses", "anthropic-messages"].includes(this.source.api)) throw error("MODEL_SOURCE_UNSUPPORTED", "This model source API is not supported");
    if (!Array.isArray(this.source.models) || !this.source.models.length) throw error("MODEL_SOURCE_REQUIRED", "Configure an explicit model list");
    this.currentModel = this.currentModel || this.source.models[0].id;
    if (!this.source.models.some(m => m.id === this.currentModel)) throw error("MODEL_UNAVAILABLE", "Selected model is not configured for this source");
    const selectedModel = this.source.models.find(m => m.id === this.currentModel);
    this.options.piContextSnapshot = this.options.piContextSnapshot
      ? validatePiContextSnapshot(this.options.piContextSnapshot) : legacyPiContext(selectedModel, this.source.api, this.source);
    const binding = this.options.piContextSnapshot.binding;
    if (binding.model !== this.currentModel || binding.api !== this.source.api || binding.sourceConnectionId !== this.source.id
      || binding.sourceConnectionRevision !== (this.source.revision || null)) throw error("PI_CONTEXT_BINDING_MISMATCH", "Pi context configuration does not match this model source");
    await fsp.mkdir(this.sessionRoot, { recursive: true });
    this.sessionRoot = await fsp.realpath(this.sessionRoot);
    this.cwd = await fsp.realpath(this.cwd);
    this.projectRoot = await fsp.realpath(this.projectRoot);
    if (this.cwd !== this.projectRoot) throw error("PI_PROJECT_MISMATCH", "Pi working directory must equal its authorized project root");
    // A fresh private directory ensures no ambient Pi auth/settings/extensions are read.
    this.agentDir = await fsp.mkdtemp(path.join(this.sessionRoot, ".runtime-"));
    this.provider = `mh-source-${this.source.id}`;
    const modelsPath = path.join(this.agentDir, "models.json");
    const models = this.source.models.map(m => {
      const reasoning = resolveReasoning(m, this.source.api, {baseUrl: this.source.baseUrl});
      const context = m.id === this.currentModel ? this.options.piContextSnapshot.effective : null;
      return { id: m.id, name: m.name || m.id, reasoning: reasoning.mode !== "disabled" && reasoning.effortSupportKnown, input: modelInput(m),
        thinkingLevelMap: reasoning.thinkingLevelMap, compat: reasoning.protocol,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: context ? context.contextWindow : reasoning.contextWindow, maxTokens: context ? context.maxTokens : reasoning.maxTokens };
    });
    this.reasoning = resolveReasoning(this.source.models.find(m => m.id === this.currentModel), this.source.api, {baseUrl: this.source.baseUrl});
    this.actualEffort = this._requestedEffort(this.options.effort);
    this.currentEffort = this.reasoning.levels.length ? this.actualEffort : null;
    await fsp.writeFile(modelsPath, JSON.stringify({ providers: { [this.provider]: { api: this.source.api, baseUrl: this.source.baseUrl, models } } }), { mode: 0o600 });
    this.modelRuntime = await this.sdk.ModelRuntime.create({ authPath: path.join(this.agentDir, "auth.json"), modelsPath,
      refreshOnCreate: false, allowModelNetwork: false });
    // Literal key, never provider config expressions (!command / $ENV).
    await this.modelRuntime.setRuntimeApiKey(this.provider, this.source.apiKey);
    this.model = this.modelRuntime.getModel(this.provider, this.currentModel);
    if (!this.model) throw error("MODEL_UNAVAILABLE", "Pi could not resolve the explicitly configured model");
    this.capabilities = { ...PI_CAPABILITIES, image: modelInput(this.model).includes("image"), images: modelInput(this.model).includes("image"),
      imageInputStatus: Array.isArray(selectedModel.input) ? selectedModel.input.includes("image") ? "declared" : "text-only" : "unknown" };
    // Both completion paths reach the SDK's final onPayload hook. Capacity refs
    // and compaction request options may set limits earlier; only this frozen
    // policy decides which HTTP output fields survive immediately before send.
    for (const method of ["stream", "streamSimple"]) {
      if (typeof this.modelRuntime[method] !== "function") continue;
      const stream = this.modelRuntime[method].bind(this.modelRuntime);
      this.modelRuntime[method] = (model, context, options = {}) => {
        if (this.activeToolCommands.size) throw this._commandUnconfirmed();
        if (this._blockOutputRequests) throw error("PI_OUTPUT_TRUNCATED", "自动文字续写已停止，不再提交请求");
        if (model.id !== this.currentModel || model.api !== this.source.api || model.provider !== this.provider) throw error("PI_OUTPUT_BINDING_MISMATCH", "Pi request model or API changed outside its frozen binding");
        const policy = requestPolicyFromSnapshot(this.options.piContextSnapshot);
        const onPayload = options.onPayload;
        const finalOptions = { ...options, cacheRetention: options.cacheRetention === "none" ? "none" : this.cacheRetention,
          ...(this.options.recoveryTransport?.fetch ? { fetch: this.options.recoveryTransport.fetch } : {}), onPayload: async (payload, requestModel) => {
          if (requestModel.id !== policy.modelId || requestModel.api !== policy.api || requestModel.provider !== this.provider) throw error("PI_OUTPUT_BINDING_MISMATCH", "Pi provider payload belongs to another frozen model binding");
          const transformed = await onPayload?.(payload, requestModel);
          const finalPayload = transformed === undefined ? payload : transformed;
          if (finalPayload?.model !== policy.modelId) throw error("PI_OUTPUT_BINDING_MISMATCH", "Pi final payload changed the explicitly selected model");
          try {
            const governed = applyPiOutputPolicy(finalPayload, policy, { completionKey: Object.hasOwn(payload, "max_completion_tokens") ? "max_completion_tokens" : "max_tokens" });
            const targetPayload = governed === undefined ? finalPayload : governed;
            sanitizeProviderPayload(targetPayload, requestModel.id, requestModel.api);
            this._inspectFinalRequestBudget(targetPayload, policy);
            return governed;
          }
          catch (cause) {
            if (this.requestRecovery && cause?.code?.startsWith("PI_OUTPUT_")) this.requestRecovery.errorInfo = normalizeErrorInfo({ category: "invalid_request", retryable: false, attempts: this.requestRecovery.attempts });
            throw cause;
          }
        } };
        if (!this.requestRecovery && this.requestObservation) finalOptions.fetch = this.requestObservation.wrapFetch(finalOptions.fetch || globalThis.fetch);
        const innerFetch = finalOptions.fetch || globalThis.fetch;
        finalOptions.fetch = async (...fetchArgs) => {
          this.inFlightRequests++;
          try { return await innerFetch(...fetchArgs); }
          finally { this.inFlightRequests = Math.max(0, this.inFlightRequests - 1); }
        };
        return stream(model, context, this.requestRecovery ? this.requestRecovery.options(finalOptions, this.turnAbort?.signal) : finalOptions);
      };
    }
  }
  async initialize() { if (!this.sdk) await this.start(); return { protocol: this.protocol, capabilities: this.capabilities, version: "1.4.0" }; }
  _safe(value, maxStringLength = 65536) {
    const secret = this.source?.apiKey;
    return JSON.parse(JSON.stringify(value, (key, v) => {
      if (/^(apiKey|authorization|headers|accessToken|refreshToken)$/i.test(key)) return "[redacted]";
      if (typeof v === "string") return (secret ? v.split(secret).join("[redacted]") : v).slice(0, maxStringLength);
      return v;
    }));
  }
  _emit(normalized, event) {
    // Raw SDK events may carry user prompts, images or growing transcripts.
    // Normalized deltas/tool records serve the UI; diagnostics keep names only.
    if (event) event = { type: String(event.type || "unknown").slice(0, 100),
      ...(event.assistantMessageEvent?.type ? { assistantMessageEvent: { type: String(event.assistantMessageEvent.type).slice(0, 100) } } : {}) };
    const record = this._safe({ type: "notification", method: "pi/event", params: { sessionId: this.sessionId, turnId: this.turnId,
      normalized: { ...normalized, sequence: ++this._eventSequence }, ...(event ? { event } : {}) } });
    // These two fields are the model's visible answer, not raw SDK context or
    // diagnostics. Preserve long output while keeping exact-key redaction and
    // the existing bounds on all other event fields.
    if (["message_snapshot", "message_delta", "answer_snapshot"].includes(normalized.kind) && typeof normalized.text === "string") {
      record.params.normalized.text = this._safe(normalized.text, Infinity);
    }
    if (normalized.kind === "message_snapshot" && Array.isArray(normalized.blocks)) record.params.normalized.blocks = normalized.blocks.map(block =>
      ({ contentIndex: block.contentIndex, text: this._safe(block.text, Infinity) }));
    if (normalized.kind === "message_snapshot" && Array.isArray(normalized.contentBlocks)) record.params.normalized.contentBlocks = normalized.contentBlocks.map(block =>
      ({ type: block.type, contentIndex: block.contentIndex, text: this._safe(block.text, block.type === "text" ? Infinity : 65536) }));
    this.events.push(record);
    if (this.events.length > 1000) this.events.shift();
    this.onEvent(record);
  }
  _emitAnswerSnapshot(status, executionEnded, stopReason) {
    this._emit({ kind: "answer_snapshot", authoritative: true, text: this._text || "", status, executionEnded,
      messageIndices: [...(this._acceptedAnswerMessageIndices || [])],
      phase: status === "completed" && executionEnded === true && stopReason === "stop" ? "final" : "partial",
      stopReason: ["stop", "toolUse", "length", "error", "aborted"].includes(stopReason) ? stopReason : null });
  }
  _acceptAnswerMessage() {
    const index = this._assistantMessageIndex || 0;
    this._acceptedAnswerMessageIndices ||= [];
    if (!this._acceptedAnswerMessageIndices.includes(index)) this._acceptedAnswerMessageIndices.push(index);
  }
  _emitAcceptedText(text) {
    this._acceptAnswerMessage();
    const content = this.lastAssistant?.content;
    const blocks = Array.isArray(content) && assistantText(this.lastAssistant) === text
      ? content.flatMap((part, contentIndex) => part?.type === "text" && typeof part.text === "string" ? [{ contentIndex, text: part.text }] : []) : [];
    if (blocks.length > 1) {
      this._emit({ kind: "message_snapshot", messageIndex: this._assistantMessageIndex || 0, text, blocks,
        contentBlocks: blocks.map(block => ({ type: "text", ...block })), authoritative: true,
        stopReason: this.lastAssistant.stopReason });
      return;
    }
    const indices = [...(this._segmentContentIndices || [])];
    this._emit({ kind: "message_delta", messageIndex: this._assistantMessageIndex || 0,
      ...(indices.length === 1 ? { contentIndex: indices[0] } : {}), text });
  }
  _emitContext(unknown = false) {
    if (!this.session || !this.sessionId || !this.turnId) return;
    let context, unavailable = false;
    try { context = this.session.getContextUsage?.(); } catch (_) { unavailable = true; }
    if (!context || typeof context !== "object") { context = {}; unavailable = true; }
    const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
    const capacity = unavailable ? count(this.model?.contextWindow ?? this.options.piContextSnapshot?.effective?.contextWindow) : count(context.contextWindow);
    const policy = this.options.piContextSnapshot?.effective || this.contextPolicy || this.options.contextPolicy;
    const policySource = policy && ["source_configured", "mh_fallback", "model_catalog", "provider_catalog", "user_override"].includes(policy.capacitySource) ? policy.capacitySource : null;
    const capacitySource = policySource || (["exact", "selected", "manual"].includes(this.reasoning?.match) ? "source_configured" : "mh_fallback");
    const usedTokens = unknown || unavailable ? null : count(context.tokens);
    const details = buildPiContextDetails({ session: this.session, model: this.model, usedTokens, capacityTokens: capacity > 0 ? capacity : null,
      ...this.contextEstimators, transformMessages: messages => compactOldToolResults(messages, this.sdk?.estimateTokens, {
        ownerSessionId: this.sessionId,
        consolidatedCallIds: this._consolidatedToolCallIds,
        dedupedReadMap: this._dedupedReadMap,
        archivedImageLookup: this._archivedImageLookup,
      }) });
    this._emit({ kind: "context_usage", usedTokens, capacityTokens: capacity > 0 ? capacity : null,
      configuredCapacityTokens: capacity > 0 ? capacity : null, providerCapacityTokens: null,
      estimated: true, capacitySource, capacityVerified: false, unavailable,
      ...(this.lastRequestBudget ? { lastRequestBudget: this.lastRequestBudget } : {}),
      ...details });
  }
  _accumulateUsage(usage) {
    this._usage ||= {};
    // Input excludes cache buckets; reasoning is already an output subset.
    for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"]) {
      if (Number.isSafeInteger(usage[key]) && usage[key] >= 0) this._usage[key] = (this._usage[key] || 0) + usage[key];
    }
    if (Number.isSafeInteger(usage.reasoning) && usage.reasoning >= 0) this._usage.reasoningOutputTokens = (this._usage.reasoningOutputTokens || 0) + usage.reasoning;
  }
  _startCacheObservation({ manualCompact = false } = {}) {
    this._cacheObservationManualCompact = manualCompact;
    this.requestObservation ||= createPiCacheObservation({ identity: { sourceId: this.options.sourceConnectionId || this.source?.id,
      revision: this.source?.revision, api: this.source?.api, provider: this.provider, model: this.currentModel, ownerSessionId: this.options.mhSessionId || null },
      getContext: () => ({ nativeSessionId: this.sessionId, cacheNamespace: this.sessionId, turnId: this.turnId,
        purpose: this._cacheObservationManualCompact || this._cacheCompactionActive ? "compaction" : this.promptInFlight && this.turnId ? "model_turn" : "unknown",
        coverage: this._cacheObservationManualCompact ? { state: "unknown", source: "sdk_context" }
          : this._contextCoverage?.omittedToolResults > 0 ? this._contextCoverage : this.options.getRequestContextCoverage?.() || this._contextCoverage,
        changeReasons: [...(this._cacheObservationManualCompact || this._cacheCompactionActive ? ["compaction_request"] : this._contextCoverage?.reasons || []),
          ...(this._pendingContextCompacted ? ["context_compacted"] : [])] }),
      onObservation: observation => {
        if (observation.sequence > (this._lastObservedRequestSequence || 0)) {
          this._lastObservedRequestSequence = observation.sequence;
          // Observer updates for an older in-flight request cannot consume a
          // later compaction commit. Only a newly begun actual fetch can do so.
          if (observation.declaredChangeReasons?.includes("context_compacted")) this._pendingContextCompacted = false;
        }
        this._emit({ kind: "request_observation", observation });
      }, cacheWarming: "off" });
    this._cacheObservationTurnId = this.turnId;
    this._cacheObservationStartSequence = this.requestObservation.snapshot().at(-1)?.sequence || 0;
  }
  _cacheAccounting(final = false) {
    const rows = this.requestObservation?.snapshot() || [], lastSequence = rows.at(-1)?.sequence || 0;
    const start = this._cacheObservationTurnId === this.turnId ? this._cacheObservationStartSequence : null;
    const requestCount = Number.isSafeInteger(start) && lastSequence >= start ? lastSequence - start : 0;
    const current = rows.filter(row => row.sequence > start && row.identity?.turnId === this.turnId);
    const coverageComplete = final && requestCount > 0 && current.length === requestCount
      && current.every((row, index) => row.sequence === start + index + 1 && row.payloadObserved === true && row.bindingMatches === true);
    const safeSum = key => {
      if (!coverageComplete || this._usageIncomplete || !current.every(row => row.usage?.finalUsageReported === true
        && row.usage.protocolTerminal === true && row.usage.conflicting !== true && ["ended", "sdk_closed_after_terminal"].includes(row.bodyState)
        && Number.isSafeInteger(row.usage.counts?.[key]) && row.usage.counts[key] >= 0)) return null;
      const value = current.reduce((total, row) => total + row.usage.counts[key], 0);
      return Number.isSafeInteger(value) ? value : null;
    };
    const promptInputTokens = safeSum("prompt"), freshInputTokens = safeSum("fresh"), cachedInputTokens = safeSum("read"), cacheWriteInputTokens = safeSum("write");
    return { version: 1, basis: "provider_request_observer", requestCount, coverageComplete,
      complete: coverageComplete && !this._usageIncomplete && current.every(row => row.usage?.complete === true)
        && promptInputTokens !== null && cachedInputTokens !== null,
      promptInputTokens, freshInputTokens, cachedInputTokens, cacheWriteInputTokens,
      promptKnown: promptInputTokens !== null, freshKnown: freshInputTokens !== null, readKnown: cachedInputTokens !== null, writeKnown: cacheWriteInputTokens !== null };
  }
  _emitUsage(event, final = false) {
    if (this._usage) this._usage.cacheAccounting = this._cacheAccounting(final);
    this._emit({ kind: "usage", usage: this._usage, costKnown: false, usageComplete: !this._usageIncomplete,
      ...(this._compactionAttempts ? { compactionUsageIncluded: !this._usageIncomplete } : {}) }, event);
  }
  _sdkEvent(event) {
    const contentIndex = event.assistantMessageEvent?.contentIndex;
    const contentIdentity = Number.isSafeInteger(contentIndex) && contentIndex >= 0 ? { contentIndex } : {};
    if (this._restoreStartupCompaction && event.type === "message_start" && event.message?.role === "user") {
      // The SDK's startup check has passed. Resume the configured policy for
      // this new user run; a fresh length event will suppress retries again.
      this._restoreStartupCompaction = false;
      this.session.setAutoCompactionEnabled(this._restoreCompactionAfterLength);
    }
    const compactionStart = ["compaction_start", "auto_compaction_start"].includes(event.type);
    const compactionEnd = ["compaction_end", "auto_compaction_end"].includes(event.type);
    // Manual compact awaits agent.abort() before creating its own controller.
    // A cancellation in that gap must abort the newly created controller too.
    if (compactionStart && this._prePromptCompaction && this.turnAbort?.signal.aborted) this.session.abortCompaction?.();
    if (compactionStart) { this._cacheCompactionActive = true; this._compactionAttempts = (this._compactionAttempts || 0) + 1; this._usageIncomplete = true; }
    if (compactionEnd) {
      this._cacheCompactionActive = false;
      if (event.aborted !== true && !event.errorMessage && typeof event.result?.summary === "string" && Number.isFinite(event.result.tokensBefore)) this._pendingContextCompacted = true;
      const usage = event.result?.usage;
      const pending = (this._compactionAttempts || 0) > (this._compactionCompleted || 0);
      if (pending) this._compactionCompleted = (this._compactionCompleted || 0) + 1;
      if (pending && usage && ["input", "output", "cacheRead", "cacheWrite", "totalTokens"].every(key => Number.isSafeInteger(usage[key]) && usage[key] >= 0)) {
        this._accumulateUsage(usage); this._compactionAccounted = (this._compactionAccounted || 0) + 1;
      }
      this._usageIncomplete = this._responseUsageIncomplete || (this._compactionAccounted || 0) < (this._compactionAttempts || 0);
      if (this._usage) this._emitUsage(event);
    }
    if (event.type === "message_start" && event.message?.role === "assistant") {
      this._assistantMessageIndex = (this._assistantMessageIndex || 0) + 1;
      this.lastAssistant = null; this._segmentText = ""; this._segmentContentIndices = new Set();
      // A tool round's commentary remains in display events, not the next
      // assistant's final answer. Accepted length continuations keep the prefix.
      if (!this._continuationRunning) { this._text = ""; this._acceptedAnswerMessageIndices = []; }
    }
    if (event.type === "message_update" && event.assistantMessageEvent?.type === "text_delta") {
      this._segmentText = (this._segmentText || "") + event.assistantMessageEvent.delta;
      if (Number.isSafeInteger(contentIndex) && contentIndex >= 0) { this._segmentContentIndices ||= new Set(); this._segmentContentIndices.add(contentIndex); }
      if (!this._continuationRunning) {
        this._text += event.assistantMessageEvent.delta;
        if (event.assistantMessageEvent.delta) this._acceptAnswerMessage();
        this._emit({ kind: "message_delta", messageIndex: this._assistantMessageIndex || 0, ...contentIdentity, text: event.assistantMessageEvent.delta }, event);
      }
    } else if (event.type === "message_update" && event.assistantMessageEvent?.type === "thinking_delta") {
      if (!this._continuationRunning && typeof event.assistantMessageEvent.delta === "string" && event.assistantMessageEvent.delta) {
        this._emit({ kind: "thinking_delta", messageIndex: this._assistantMessageIndex || 0, ...contentIdentity, text: event.assistantMessageEvent.delta }, event);
      }
    } else if (event.type === "message_update" && event.assistantMessageEvent?.type === "thinking_end") {
      if (!this._continuationRunning && typeof event.assistantMessageEvent.content === "string" && event.assistantMessageEvent.content) {
        this._emit({ kind: "thinking_end", messageIndex: this._assistantMessageIndex || 0, ...contentIdentity, text: event.assistantMessageEvent.content }, event);
      }
    } else if (this._continuationRunning && event.type === "message_update" && event.assistantMessageEvent?.type?.startsWith("toolcall_")) {
      this._stopSdkOutput("tool_call", this._lastLengthAssistant);
    } else if (event.type === "tool_execution_start") {
      this._activeTools?.add(event.toolCallId || event.toolName || "unknown");
      this._emit({ kind: "tool_start", toolCallId: event.toolCallId, name: event.toolName, title: event.toolName, detail: event.args, status: "running" }, event);
    } else if (event.type === "tool_execution_update") {
      // SDK partial results are snapshots, not completed tool results. Only
      // publish actual display text; arbitrary details/images/args stay private.
      if (!this._activeTools?.has(event.toolCallId)) return;
      let output = "", outputTruncated = false, parts = 0;
      for (const part of Array.isArray(event.partialResult?.content) ? event.partialResult.content : []) {
        if (part?.type !== "text" || typeof part.text !== "string") continue;
        const text = (parts++ ? "\n" : "") + this._safe(part.text, Infinity);
        const remaining = 32768 - output.length;
        if (text.length > remaining) { output += text.slice(0, remaining); outputTruncated = true; break; }
        output += text;
      }
      if (/[\uD800-\uDBFF]$/.test(output)) { output = output.slice(0, -1); outputTruncated = true; }
      this._emit({ kind: "tool_progress", toolCallId: event.toolCallId, name: event.toolName, status: "running",
        output, outputMode: "snapshot", executionEnded: false, outputTruncated }, event);
    } else if (event.type === "tool_execution_end") {
      this._activeTools?.delete(event.toolCallId || event.toolName || "unknown");
      let emittedResult = event.toolName === "AskUserQuestion" && !event.isError
        ? {
          content: [{ type: "text", text: event.result?.details?.answered ? "已收到用户回答" : "用户未回答或提问已结束" }],
          details: { answered: Boolean(event.result?.details?.answered), questionCount: event.result?.details?.questionCount || 0 },
        }
        : event.result;
      if (event.toolName === "mh_browse" && Array.isArray(emittedResult?.content))
        emittedResult = { ...emittedResult, content: emittedResult.content.filter(part => part.type !== "image") };
      this._emit({ kind: "tool_result", toolCallId: event.toolCallId, name: event.toolName, result: emittedResult, ...(Number.isFinite(event.durationMs) ? { durationMs: event.durationMs } : {}), status: event.isError ? "failed" : "completed" }, event);
    } else if (event.type === "message_end" && event.message?.role === "assistant") {
      this.lastAssistant = event.message;
      if (Array.isArray(event.message.content)) {
        // The pinned SDK emits the complete assistant message on done/error,
        // including providers that delivered no text_delta at all. Empty text
        // is authoritative too; never retain an older commentary/delta instead.
        this._segmentText = assistantText(event.message);
        this._segmentContentIndices = new Set(event.message.content.flatMap((part, contentIndex) => part?.type === "text" && typeof part.text === "string" ? [contentIndex] : []));
        if (!this._continuationRunning) {
          this._text = this._segmentText;
          this._acceptedAnswerMessageIndices = this._segmentText ? [this._assistantMessageIndex || 0] : [];
          const blocks = event.message.content.flatMap((part, contentIndex) => part?.type === "text" && typeof part.text === "string" ? [{ contentIndex, text: part.text }] : []);
          const contentBlocks = event.message.content.flatMap((part, contentIndex) =>
            part?.type === "text" && typeof part.text === "string" ? [{ type: "text", contentIndex, text: part.text }]
              : part?.type === "thinking" && typeof part.thinking === "string" ? [{ type: "thought", contentIndex, text: part.thinking }] : []);
          this._emit({ kind: "message_snapshot", messageIndex: this._assistantMessageIndex || 0,
            text: this._segmentText, blocks, contentBlocks, authoritative: true,
            stopReason: ["stop", "toolUse", "length", "error", "aborted"].includes(event.message.stopReason) ? event.message.stopReason : null }, event);
        }
      }
      if (!this._continuationRunning && Array.isArray(event.message.content)) {
        const blocks = event.message.content.flatMap((part, contentIndex) => part?.type === "thinking" && typeof part.thinking === "string"
          ? [{ contentIndex, text: part.thinking }] : []);
        // Preserve original content positions; text/tool blocks also occupy indices.
        // message_end is the SDK's trusted final snapshot even when this message failed.
        this._emit({ kind: "thinking_message", messageIndex: this._assistantMessageIndex || 0,
          thoughts: blocks.map(block => block.text), blocks, authoritative: true }, event);
      }
      const usage = event.message.usage;
      if (!usage || ["error", "aborted"].includes(event.message.stopReason)
        || event.message.content?.length && !["input", "output", "cacheRead", "cacheWrite", "reasoning"].some(key => Number.isSafeInteger(usage[key]) && usage[key] > 0)) {
        this._responseUsageIncomplete = true; this._usageIncomplete = true;
      }
      if (this.promptInFlight && event.message.stopReason === "length" && typeof this.session?.setAutoCompactionEnabled === "function") {
        // Capture once across all output segments. Restoring between segments
        // would let the SDK compact/retry and discard the truncated assistant.
        if (typeof this._restoreCompactionAfterLength !== "boolean") this._restoreCompactionAfterLength = this.session.autoCompactionEnabled;
        this.session.setAutoCompactionEnabled(false);
      }
      if (event.message.stopReason === "length") {
        this._hadLength = true;
        this._lastLengthAssistant = event.message;
        if (hasToolCall(event.message)) this._stopSdkOutput("tool_call", event.message);
      } else if (this._continuationRunning && hasToolCall(event.message)) this._stopSdkOutput("tool_call", this._lastLengthAssistant);
      if (event.message.usage) {
        // Source configuration has no price catalog. Never present the SDK's
        // placeholder zero prices as measured spend; aggregate token counters only.
        this._accumulateUsage(event.message.usage);
        this._emitUsage(event);
      }
    } else this._emit({ kind: "native_event", name: event.type, ...(compactionStart || compactionEnd ? { compaction: this._compactionRecord(event, compactionEnd) } : {}) }, event);
    // Read the SDK's existing in-memory estimate; never contact the provider.
    if (["message_end", "turn_end", "tool_execution_end"].includes(event.type) || compactionEnd) this._emitContext();
    else if (compactionStart) this._emitContext(true);
  }
  // What a compaction was and how it ended, so the conversation can show it.
  // Without this the context meter drops and the turn costs more for no
  // visible reason, and a failed automatic compaction is silent.
  _compactionRecord(event, ended) {
    const reason = this._prePromptCompaction ? "pre_prompt_threshold" : ["manual", "threshold", "overflow"].includes(event.reason) ? event.reason : null;
    if (!ended) return { phase: "start", reason };
    const message = typeof event.errorMessage === "string" && event.errorMessage.trim() ? event.errorMessage.trim().slice(0, 500) : null;
    const outcome = event.aborted === true ? "aborted" : message || !event.result ? "failed" : "completed";
    return { phase: "end", reason, outcome, ...(outcome === "failed" && message ? { error: message } : {}) };
  }
  _emitContinuation(active, reason) {
    this.outputContinuation = {...this.outputContinuation, active, reason};
    this._emit({kind: "output_continuation", status: "running", outputContinuation: this.outputContinuation});
  }
  _guardPreviousLength() {
    const previous = Array.isArray(this.session.messages) ? [...this.session.messages].reverse().find(message => message?.role === "assistant") : null;
    if (previous?.stopReason !== "length") return;
    if (typeof this.session.setAutoCompactionEnabled !== "function" || typeof this.session.autoCompactionEnabled !== "boolean") throw error("PI_OUTPUT_STARTUP_GUARD_UNAVAILABLE", "Pi 无法安全保留上一条截断回复，已阻止再次派发");
    this._restoreCompactionAfterLength = this.session.autoCompactionEnabled;
    this._restoreStartupCompaction = true;
    this.session.setAutoCompactionEnabled(false);
  }
  _stopSdkOutput(reason, message) {
    this._outputContinuationStopReason ||= reason;
    this._outputStopMessage ||= message || this._lastLengthAssistant;
    this._blockOutputRequests = true;
    if (!this._outputAbortPromise) {
      const failed = () => {this._outputAbortError = error("PI_OUTPUT_STOP_FAILED", "Pi 自动文字续写停止确认失败");};
      try {this._outputAbortPromise = Promise.resolve(this.session.abort()).catch(failed);}
      catch {failed();}
    }
  }
  stopOutputContinuation(reason = "new_input") {
    const wasContinuing = this._continuationRunning === true || this.promptInFlight && this._hadLength;
    this._outputContinuationStopReason ||= reason;
    if (wasContinuing) this._stopSdkOutput(reason, this._lastLengthAssistant);
    return {...this.outputContinuation, wasContinuing};
  }
  executionPolicy() {
    const policy = this.options.getExecutionPolicy?.() || { mode: this.executionMode, revision: this.permissionRevision };
    if (!["read-only", "project", "full"].includes(policy.mode)) throw error("PI_PERMISSION_INVALID", "Pi permission policy is unavailable");
    return { mode: policy.mode, revision: policy.revision || 0 };
  }
  // Synchronous by design: the host validates and persists the session PATCH in
  // one event-loop turn. No new tool can start with the old policy after its ACK.
  setExecutionMode({ executionMode } = {}) {
    if (this.closed || !["read-only", "project", "full"].includes(executionMode)) throw error("PI_PERMISSION_INVALID", "Cannot apply this Pi permission mode");
    if (executionMode !== this.executionMode) {
      this.executionMode = executionMode;
      this.permissionRevision++;
      for (const controller of this.toolControllers) controller.abort(error("PI_PERMISSION_CHANGED", "Permissions changed; the pending tool was cancelled. Retry under the current policy."));
    }
    return { executionMode: this.executionMode, revision: this.permissionRevision };
  }
  async _approve({ id, path: target, command, toolName = "mh_write_file", signal }) {
    if (!this.onApproval) throw error("PI_APPROVAL_REQUIRED", "No approval handler is connected");
    const turn = this.turnId;
    let listener;
    const abort = new Promise((_, reject) => {
      listener = () => reject(error("ABORT_ERR", "Approval cancelled"));
      if (signal?.aborted || this.turnAbort?.signal.aborted) listener();
      signal?.addEventListener("abort", listener, { once: true });
      this.turnAbort?.signal.addEventListener("abort", listener, { once: true });
    });
    try {
      const answer = await Promise.race([Promise.resolve().then(() => {
        if (signal?.aborted || this.turnAbort?.signal.aborted || this.closed) throw error("ABORT_ERR", "Approval cancelled before dispatch");
        return this.onApproval({ id,
        method: "pi/tool/requestApproval", decisions: ["allow_once", "reject"], params: { sessionId: this.sessionId, turnId: turn,
          toolCallId: id, toolName, title: command ? "Run shell command (not sandboxed)" : "Write project file", command: command || "", path: target, files: target ? [target] : [], cwd: this.cwd,
          options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }, { optionId: "reject", kind: "reject_once", name: "Reject" }] } }); }), abort]);
      if (this.closed || this.turnId !== turn || signal?.aborted || this.turnAbort?.signal.aborted) throw error("ABORT_ERR", "Approval is no longer current");
      if ((typeof answer === "string" ? answer : answer?.decision) !== "allow_once") throw error("PI_APPROVAL_DENIED", "User declined this tool operation");
    } finally { signal?.removeEventListener("abort", listener); this.turnAbort?.signal.removeEventListener("abort", listener); }
  }
  _assertSession(id) { if (!this.session || id !== this.sessionId) throw error("PI_SESSION_MISMATCH", "Pi session ID does not match this runtime"); }
  _requestedEffort(effort) {
    if (effort == null || effort === "default") {
      if (this.reasoning.levels.length && this.reasoning.defaultEffort == null) throw error("PI_EFFORT_DEFAULT_UNKNOWN", "Choose an explicit reasoning effort: the provider default has not been verified");
      return this.reasoning.defaultEffort || "off";
    }
    if (!this.reasoning.effortSupportKnown || !this.reasoning.levels.includes(effort)) throw error("PI_EFFORT_UNSUPPORTED", "Selected reasoning effort is not configured for this source and model");
    return effort;
  }
  async _applyEffort(effort) {
    if (typeof this.session.setThinkingLevel !== "function") throw error("PI_EFFORT_UNSUPPORTED", "Pi SDK does not expose reasoning effort control");
    await this.session.setThinkingLevel(effort, {persist: false});
    if (this.session.thinkingLevel !== effort) throw error("PI_EFFORT_MISMATCH", "Pi SDK did not retain the requested reasoning effort");
    this.actualEffort = effort;
    this.currentEffort = this.reasoning.levels.length ? effort : null;
  }
  _setContextSnapshot(value) {
    const snapshot = validatePiContextSnapshot(value), binding = snapshot.binding;
    if (binding.model !== this.currentModel || binding.api !== this.source.api || binding.sourceConnectionId !== this.source.id
      || binding.sourceConnectionRevision !== (this.source.revision || null)) throw error("PI_CONTEXT_BINDING_MISMATCH", "Pi context configuration does not match this model source");
    this.options.piContextSnapshot = snapshot;
    this.model.contextWindow = snapshot.effective.contextWindow;
    this.model.maxTokens = snapshot.effective.maxTokens;
  }
  async _saveIndex() {
    const indexPath = path.join(this.sessionRoot, `${this.sessionId}.index.json`);
    const payload = JSON.stringify({
      sessionId: this.sessionId,
      file: this.sessionFile,
      cwd: this.cwd,
      sourceId: this.source.id,
      sourceRevision: this.source.revision || null,
      model: this.currentModel,
      effort: this.actualEffort,
      executionMode: this.executionMode,
      piContextSnapshot: this.boundSessionSnapshot || this.options.piContextSnapshot,
    });
    const expectedBytes = Buffer.byteLength(payload, "utf8");
    const tmpPath = path.join(this.sessionRoot, `${this.sessionId}.index.${randomUUID()}.tmp`);
    try {
      await fsp.writeFile(tmpPath, payload, { mode: 0o600 });
      try {
        const handle = await fsp.open(tmpPath, "r+");
        try { await handle.sync(); } finally { await handle.close(); }
      } catch (_) {}
      const st = await fsp.stat(tmpPath);
      if (st.size !== expectedBytes) {
        throw error("PI_INDEX_WRITE_INCOMPLETE", `Pi session index write incomplete (${st.size} !== ${expectedBytes})`);
      }
      const parsed = JSON.parse(await fsp.readFile(tmpPath, "utf8"));
      if (!parsed || parsed.sessionId !== this.sessionId || parsed.model !== this.currentModel) {
        throw error("PI_INDEX_WRITE_CORRUPT", "Pi session index temp file failed integrity check");
      }
      await fsp.rename(tmpPath, indexPath);
    } catch (err) {
      try { await fsp.unlink(tmpPath); } catch (_) {}
      throw err;
    }
  }
  async setEffort(params = {}) {
    this._assertSession(params.sessionId || params.threadId);
    if (this.promptInFlight || this.closed) throw error("PI_BUSY", "Cannot change reasoning effort while a turn is running");
    const effort = this._requestedEffort(params.effort);
    await this._applyEffort(effort);
    await this._saveIndex();
    return {currentEffort: this.currentEffort};
  }
  async switchModel(params = {}) {
    this._assertSession(params.sessionId || params.threadId || this.sessionId);
    if (this.promptInFlight || this.compactionPromise || this.closed || this.activeToolCommands.size) {
      throw error("PI_BUSY", "Cannot switch model while a turn, compaction, or command is active");
    }
    const signal = params.signal || null;
    const throwIfAborted = () => {
      if (signal?.aborted) {
        throw Object.assign(error("SWITCH_CANCELLED", "模型切换已取消"), { cancelled: true });
      }
    };
    throwIfAborted();
    const targetId = typeof params.model === "string" ? params.model.trim() : "";
    const targetModelDef = this.source.models.find(m => m.id === targetId);
    if (!targetModelDef) throw error("MODEL_UNAVAILABLE", "Selected model is not configured for this source");
    const nextSnapshot = params.piContextSnapshot
      ? validatePiContextSnapshot(params.piContextSnapshot)
      : resolvePiContext(targetModelDef, this.source.api, this.options.piContextPolicy, this.source);
    const nextBinding = nextSnapshot.binding;
    if (nextBinding.model !== targetId || nextBinding.api !== this.source.api
      || nextBinding.sourceConnectionId !== this.source.id || nextBinding.sourceConnectionRevision !== (this.source.revision || null)) {
      throw error("PI_CONTEXT_BINDING_MISMATCH", "Target Pi context configuration does not match this model source");
    }
    const sdkModel = this.modelRuntime.getModel(this.provider, targetId);
    if (!sdkModel) throw error("MODEL_UNAVAILABLE", "Pi could not resolve the target model in runtime");
    const nextReasoning = resolveReasoning(targetModelDef, this.source.api, { baseUrl: this.source.baseUrl });
    let resolvedEffort;
    if (params.effort == null || params.effort === "default") {
      resolvedEffort = nextReasoning.defaultEffort || (nextReasoning.levels.length ? nextReasoning.levels[nextReasoning.levels.length - 1] : "off");
    } else if (nextReasoning.effortSupportKnown && nextReasoning.levels.includes(params.effort)) {
      resolvedEffort = params.effort;
    } else if (params.clampEffort === true) {
      resolvedEffort = nextReasoning.defaultEffort || (nextReasoning.levels.length ? nextReasoning.levels[nextReasoning.levels.length - 1] : "off");
    } else {
      throw error("PI_EFFORT_UNSUPPORTED", "Selected reasoning effort is not configured for this source and model");
    }

    const prevState = {
      currentModel: this.currentModel,
      model: this.model,
      reasoning: this.reasoning,
      boundSessionSnapshot: this.boundSessionSnapshot,
      currentEffort: this.currentEffort,
      capabilities: this.capabilities ? { ...this.capabilities } : null,
    };
    const restorePrevCompactionOverrides = () => {
      const prevCompaction = prevState.boundSessionSnapshot?.effective?.compaction;
      if (prevCompaction && typeof this.session.settingsManager?.applyOverrides === "function") {
        try {
          this.session.settingsManager.applyOverrides({
            compaction: {
              enabled: Boolean(prevCompaction.enabled),
              reserveTokens: prevCompaction.reserveTokens,
              keepRecentTokens: prevCompaction.keepRecentTokens,
            },
          });
        } catch (_) {}
      }
    };

    let preCompaction = { attempted: false, status: "not_needed" };
    if (targetId !== this.currentModel && params.preCompactIfNeeded !== false) {
      let usage = null;
      try { usage = this.session.getContextUsage?.(); } catch (_) {}
      const nextCompaction = nextSnapshot.effective.compaction || {};
      const nextTrigger = nextCompaction.triggerTokens;
      const nextHard = nextSnapshot.effective.hardContextWindow ?? nextSnapshot.effective.contextWindow ?? Infinity;
      const needsCompact = Number.isSafeInteger(usage?.tokens) && (
        (nextCompaction.enabled && Number.isSafeInteger(nextTrigger) && usage.tokens >= nextTrigger)
        || usage.tokens + (nextCompaction.reserveTokens || 1024) > nextHard
      );
      if (needsCompact && typeof this.session.compact === "function") {
        const snap = this._captureCompactionSnapshot("model_switch_downsize");
        this._emit({ kind: "compaction_start", reason: "model_switch_downsize", snapshotId: snap.snapshotId, coveredEntries: snap.entryCount });
        const rawTimeout = params.preCompactTimeoutMs ?? this.options.switchPreCompactTimeoutMs ?? 30000;
        const preCompactTimeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.max(20, rawTimeout) : 30000;
        let compactSettled = false;
        let compactTimer = null;
        let onAbort = null;
        try {
          if (typeof this.session.settingsManager?.applyOverrides === "function") {
            this.session.settingsManager.applyOverrides({
              compaction: {
                enabled: Boolean(nextCompaction.enabled),
                reserveTokens: nextCompaction.reserveTokens,
                keepRecentTokens: nextCompaction.keepRecentTokens,
              },
            });
          }
          const compactPromise = Promise.resolve().then(() => this.session.compact(
            `${snap.customInstructions} Switching to a model with contextWindow=${nextHard}; preserve all active user constraints, completed work, pending steps, modified/read file paths, and evidence references.`
          )).finally(() => { compactSettled = true; });
          const guards = [compactPromise];
          guards.push(new Promise((_, reject) => {
            compactTimer = setTimeout(() => {
              reject(Object.assign(error("PI_MODEL_SWITCH_PRECOMPACT_TIMEOUT", `模型切换预压缩等待超过 ${preCompactTimeoutMs}ms`), { timeout: true }));
            }, preCompactTimeoutMs);
          }));
          if (signal) {
            guards.push(new Promise((_, reject) => {
              onAbort = () => reject(Object.assign(error("SWITCH_CANCELLED", "模型切换已取消"), { cancelled: true }));
              signal.addEventListener("abort", onAbort, { once: true });
              if (signal.aborted) onAbort();
            }));
          }
          const res = await Promise.race(guards);
          this._finalizeCompactionSnapshot(snap, "completed");
          this._emit({ kind: "compaction_end", reason: "model_switch_downsize", snapshotId: snap.snapshotId, aborted: false });
          preCompaction = { attempted: true, status: "completed", snapshotId: snap.snapshotId, tokensBefore: res?.tokensBefore ?? usage.tokens };
        } catch (compErr) {
          if (!compactSettled) {
            this.configurationInvalidated = true;
            try { this.session.abortCompaction?.(); } catch (_) {}
          }
          restorePrevCompactionOverrides();
          const msg = this._safe(String(compErr.message || compErr));
          if (compErr?.cancelled || signal?.aborted) {
            this._finalizeCompactionSnapshot(snap, "cancelled", msg);
            this._emit({ kind: "compaction_end", reason: "model_switch_downsize", snapshotId: snap.snapshotId, error: msg, aborted: true });
            preCompaction = { attempted: true, status: "cancelled", snapshotId: snap.snapshotId, error: msg, tokensBefore: usage.tokens };
            throw Object.assign(error("SWITCH_CANCELLED", "模型切换已取消"), { cancelled: true, preCompaction });
          }
          if (/nothing to compact/i.test(msg)) {
            this._finalizeCompactionSnapshot(snap, "skipped_already_compact");
            this._emit({ kind: "compaction_end", reason: "model_switch_downsize", snapshotId: snap.snapshotId, aborted: false });
            preCompaction = { attempted: true, status: "already_compact", snapshotId: snap.snapshotId, tokensBefore: usage.tokens };
          } else {
            const status = compErr?.timeout ? "timeout" : "failed";
            this._finalizeCompactionSnapshot(snap, status, msg);
            this._emit({ kind: "compaction_end", reason: "model_switch_downsize", snapshotId: snap.snapshotId, error: msg, aborted: Boolean(compErr?.timeout) });
            preCompaction = { attempted: true, status, snapshotId: snap.snapshotId, error: msg, tokensBefore: usage.tokens };
            if (compErr?.timeout || (usage.tokens + (nextCompaction.reserveTokens || 1024) > nextHard && params.requireFitHardWindow !== false)) {
              throw Object.assign(error(compErr?.timeout ? "PI_MODEL_SWITCH_PRECOMPACT_TIMEOUT" : "PI_MODEL_SWITCH_WINDOW_EXCEEDED",
                compErr?.timeout
                  ? `切换到小窗口模型时预压缩超时（>${preCompactTimeoutMs}ms）：${msg}`
                  : `当前上下文（约 ${usage.tokens} tokens）超出目标模型硬窗口（${nextHard} tokens），且旧模型预压缩未完成：${msg}`),
                { preCompaction, usedTokens: usage.tokens, targetHardWindow: nextHard, timeout: Boolean(compErr?.timeout) });
            }
          }
        } finally {
          if (compactTimer) clearTimeout(compactTimer);
          if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        }
      }
    }

    throwIfAborted();
    const observedSdkModelId = () => this.session?.model?.id || this.session?.agent?.state?.model?.id || null;
    if (typeof this.session.setModel === "function") {
      try {
        await this.session.setModel(sdkModel);
      } catch (setModelErr) {
        // Real SDK setModel may mutate in-memory session.model to B before failing
        // while appending the model change entry to disk. Never trust this runtime
        // after a setModel failure: attempt rollback if diverged and invalidate so
        // the host discards and reloads cleanly from disk.
        const currentSdkId = observedSdkModelId();
        if (currentSdkId && currentSdkId !== prevState.currentModel && prevState.model) {
          try { await this.session.setModel(prevState.model); } catch (_) {}
        }
        restorePrevCompactionOverrides();
        this.configurationInvalidated = true;
        throw setModelErr;
      }
    }
    try {
      this.currentModel = targetId;
      this.model = sdkModel;
      this.reasoning = nextReasoning;
      this.boundSessionSnapshot = nextSnapshot;
      this._setContextSnapshot(nextSnapshot);
      await this._applyEffort(resolvedEffort);
      const supportsImage = modelInput(this.model).includes("image");
      this.capabilities = {
        ...this.capabilities,
        image: supportsImage,
        images: supportsImage,
        imageInputStatus: Array.isArray(targetModelDef.input) ? (targetModelDef.input.includes("image") ? "declared" : "text-only") : "unknown",
      };
      await this._saveIndex();
    } catch (commitErr) {
      let rolledBack = typeof this.session.setModel !== "function";
      if (!rolledBack && prevState.model) {
        try {
          await this.session.setModel(prevState.model);
          rolledBack = observedSdkModelId() === prevState.currentModel || observedSdkModelId() === null;
        } catch (_) {
          rolledBack = false;
        }
      }
      this.currentModel = prevState.currentModel;
      this.model = prevState.model;
      this.reasoning = prevState.reasoning;
      this.boundSessionSnapshot = prevState.boundSessionSnapshot;
      if (prevState.boundSessionSnapshot) this._setContextSnapshot(prevState.boundSessionSnapshot);
      this.currentEffort = prevState.currentEffort;
      if (prevState.capabilities) this.capabilities = prevState.capabilities;
      restorePrevCompactionOverrides();
      this.configurationInvalidated = true;
      throw commitErr;
    }
    this._emitContext();
    return { sessionId: this.sessionId, currentModel: this.currentModel, currentEffort: this.currentEffort, capabilities: this.capabilities, preCompaction };
  }
  async _bind(manager, restoredEffort) {
    if (this.session || this.closed) throw error("PI_ALREADY_BOUND", "This Pi runtime already has a session or was closed");
    this.sessionId = manager.getSessionId();
    this.boundSessionSnapshot ||= validatePiContextSnapshot(this.options.piContextSnapshot);
    this.toolEvidence = createToolEvidenceStore({ sessionRoot: this.sessionRoot, ownerSessionId: this.sessionId, mhSessionId: this.options.mhSessionId || null,
      ...(this.toolResultProjection === "stable-v1" ? { projectionPolicy: { version: 1, mode: "stable-v1", maxChars: 16384 } } : {}) });
    const tools = await createRestrictedTools({ projectRoot: this.projectRoot, sessionRoot: this.sessionRoot, executionMode: this.executionMode,
      ownerSessionId: this.sessionId, getExecutionContext: () => ({ ...this.options.getToolExecutionContext?.(), turnId: this.turnId }),
      onCommandState: state => this._onCommandState(state),
      supportsImage: () => this.capabilities?.image === true,
      getPolicy: () => this.executionPolicy(), approve: args => this._approve(args) });
    tools.push(createEvidenceTool(this.toolEvidence));
    tools.push(...createContextEvidenceTools({ host: this.options.contextEvidenceTools }));
    tools.push(...createResourceTools(this.options.contextEvidenceTools?.resourceTools, () => this.capabilities?.image === true));
    tools.push(...createWebTools({ host: this.options.webTools,
      getContext: toolCallId => {
        if (!this.promptInFlight || this.closed || this.turnAbort?.signal.aborted) throw error("WEB_OWNER_INVALID", "Web tools require the current active turn");
        return { ...this.options.getToolExecutionContext?.(), sessionId: this.options.mhSessionId,
          nativeSessionId: this.sessionId, turnId: this.turnId, toolCallId };
      },
    }));
    const managed = createManagedTools({ host: this.options.managedTools,
      getContext: toolCallId => {
        if (!this.promptInFlight || this.closed || this.turnAbort?.signal.aborted) throw error("PI_MANAGED_SCOPE_INVALID", "Managed tools require the current active turn");
        return { nativeSessionId: this.sessionId, turnId: this.turnId, toolCallId };
      },
      onPlan: plan => this._emit({ kind: "plan_updated", plan }),
    });
    tools.push(...managed);
    if (this.capabilities.image === true && typeof this.options.attachmentTools?.readImageAttachment === "function") {
      tools.push({
        name: "mh_view_attachment",
        label: "View session image attachment",
        description: "Re-read an image attachment belonging to this conversation by attachmentId when an earlier reference image was archived out of the active prompt window. Never accesses foreign sessions or arbitrary paths.",
        parameters: {
          type: "object",
          properties: {
            attachmentId: { type: "string", minLength: 1, maxLength: 64, description: "Owned session image attachment ID (e.g. 'a_...')." },
          },
          required: ["attachmentId"],
          additionalProperties: false,
        },
        execute: async (_id, params, signal) => {
          if (signal?.aborted) throw error("ABORT_ERR", "Attachment view cancelled");
          if (!params || typeof params !== "object" || Array.isArray(params) || typeof params.attachmentId !== "string" || !params.attachmentId.trim()) {
            throw error("PI_ATTACHMENT_INPUT_INVALID", "attachmentId must be a nonempty string");
          }
          const img = this.options.attachmentTools.readImageAttachment(params.attachmentId.trim());
          return {
            content: [
              { type: "text", text: `Loaded session image ${img.id} (${img.name}, ${img.mime}, ${img.bytes} bytes, sha256=${img.sha256})` },
              { type: "image", data: img.base64, mimeType: img.mime },
            ],
            details: { attachmentId: img.id, name: img.name, mime: img.mime, bytes: img.bytes, sha256: img.sha256 },
          };
        },
      });
    }
    if (typeof this.onUserInput === "function") {
      tools.push({
        name: "AskUserQuestion",
        label: "Ask user interactive questions",
        description: "Present an interactive UI question card in the conversation so the user can clarify ambiguous requirements, confirm design trade-offs, or answer grill-me interview questions before you build. Supports 1 to 12 questions per round, single-select or multiSelect checkboxes, option descriptions (place the recommended option first with '(Recommended)'), and a built-in free-text write-in field. Never ask questions the codebase already answers—inspect files first, then call AskUserQuestion for genuine requirement/preference decisions.",
        parameters: {
          type: "object",
          properties: {
            questions: {
              type: "array",
              minItems: 1,
              maxItems: 12,
              description: "Questions to display together on the interactive user-input card (prefer 1 to 4 focused questions per round).",
              items: {
                type: "object",
                properties: {
                  id: { type: "string", minLength: 1, maxLength: 120, description: "Optional unique question ID (auto-generated as q1, q2, ... if omitted)." },
                  header: { type: "string", maxLength: 120, description: "Short badge/heading for the question (e.g. '存储方式', '鉴权策略', 'Scope')." },
                  question: { type: "string", minLength: 1, maxLength: 4000, description: "Clear, concise question text for the user." },
                  multiSelect: { type: "boolean", description: "Set true when choices are not mutually exclusive so checkboxes are rendered." },
                  isOther: { type: "boolean", description: "Default true: include a free-text write-in input so the user can type their own answer." },
                  options: {
                    type: "array",
                    maxItems: 20,
                    description: "Selectable choices. Put your recommended answer first and suffix its label with '(Recommended)'. Omit options for an open-ended text question.",
                    items: {
                      type: "object",
                      properties: {
                        label: { type: "string", minLength: 1, maxLength: 400, description: "Option label shown to the user." },
                        description: { type: "string", maxLength: 1200, description: "Optional brief rationale or trade-off explanation for this option." },
                      },
                      required: ["label"],
                      additionalProperties: false,
                    },
                  },
                },
                required: ["question"],
                additionalProperties: false,
              },
            },
          },
          required: ["questions"],
          additionalProperties: false,
        },
        execute: async (toolCallId, params, signal) => {
          if (signal?.aborted) throw error("ABORT_ERR", "AskUserQuestion cancelled");
          if (!this.promptInFlight || this.closed || this.turnAbort?.signal.aborted || !this.sessionId || !this.turnId) {
            throw error("PI_USER_INPUT_SCOPE_INVALID", "AskUserQuestion requires an active turn");
          }
          if (!params || typeof params !== "object" || Array.isArray(params) || !Array.isArray(params.questions) || !params.questions.length || params.questions.length > 12) {
            throw error("PI_USER_INPUT_INVALID", "questions must be an array of 1 to 12 questions");
          }
          const seenIds = new Set();
          const normalizedQuestions = params.questions.map((rawQ, idx) => {
            if (!rawQ || typeof rawQ !== "object" || Array.isArray(rawQ) || typeof rawQ.question !== "string" || !rawQ.question.trim()) {
              throw error("PI_USER_INPUT_INVALID", `Question ${idx + 1} must include a non-empty question string`);
            }
            let baseId = typeof rawQ.id === "string" && rawQ.id.trim() ? rawQ.id.trim().slice(0, 120) : `q${idx + 1}`;
            let qid = baseId;
            let suffix = 2;
            while (seenIds.has(qid)) qid = `${baseId}_${suffix++}`;
            seenIds.add(qid);
            const rawOpts = Array.isArray(rawQ.options) ? rawQ.options : [];
            const seenLabels = new Set();
            const options = [];
            for (const opt of rawOpts.slice(0, 20)) {
              const labelRaw = typeof opt === "string" ? opt : (opt && typeof opt === "object" ? opt.label : "");
              const label = typeof labelRaw === "string" ? labelRaw.trim().slice(0, 400) : "";
              if (!label || seenLabels.has(label)) continue;
              seenLabels.add(label);
              const description = opt && typeof opt === "object" && typeof opt.description === "string" ? opt.description.trim().slice(0, 1200) : "";
              options.push({ label, description });
            }
            return {
              id: qid,
              header: typeof rawQ.header === "string" ? rawQ.header.trim().slice(0, 120) : "",
              question: rawQ.question.trim().slice(0, 4000),
              multiSelect: rawQ.multiSelect === true,
              isOther: rawQ.isOther !== false,
              isSecret: false,
              options,
            };
          });
          const itemId = typeof toolCallId === "string" && toolCallId.trim() ? toolCallId.trim().slice(0, 180) : `ask_${randomUUID()}`;
          const req = {
            id: `pi_uq_${itemId}_${randomUUID().slice(0, 8)}`,
            method: "item/tool/requestUserInput",
            params: {
              threadId: this.sessionId,
              turnId: this.turnId,
              itemId,
              isBlocking: true,
              questions: normalizedQuestions,
            },
          };
          const reply = await new Promise((resolve, reject) => {
            const onAbort = () => reject(error("ABORT_ERR", "AskUserQuestion cancelled"));
            if (signal?.aborted) return onAbort();
            signal?.addEventListener("abort", onAbort, { once: true });
            Promise.resolve()
              .then(() => this.onUserInput(req))
              .then(
                (res) => { signal?.removeEventListener("abort", onAbort); resolve(res); },
                (err) => { signal?.removeEventListener("abort", onAbort); reject(err); }
              );
          });
          const rawAnswers = reply && typeof reply === "object" && reply.answers && typeof reply.answers === "object" ? reply.answers : {};
          const answeredIds = Object.keys(rawAnswers);
          if (!answeredIds.length) {
            const cancelledPayload = { answered: false, cancelled: true, questionCount: normalizedQuestions.length };
            return {
              content: [{ type: "text", text: JSON.stringify(cancelledPayload) }],
              details: { answered: false, questionCount: normalizedQuestions.length },
            };
          }
          const formatted = {};
          for (const q of normalizedQuestions) {
            const entry = rawAnswers[q.id];
            const values = Array.isArray(entry?.answers) ? entry.answers : [];
            formatted[q.id] = {
              header: q.header || undefined,
              question: q.question,
              answers: values,
              answer: q.multiSelect ? values : (values[0] ?? ""),
            };
          }
          const payload = { answered: true, questionCount: normalizedQuestions.length, responses: formatted };
          return {
            content: [{ type: "text", text: JSON.stringify(payload) }],
            details: { answered: true, questionCount: normalizedQuestions.length },
          };
        },
      });
    }
    if (typeof this.options.skillTools?.loadSkill === "function") {
      tools.push({
        name: "mh_load_skill",
        label: "Load imported skill instructions",
        description: "Load the full SKILL.md instructions for an imported skill on demand (for example, pass name:'grill-me' or name:'grilling' to run a structured requirement/design interview with AskUserQuestion, or pass '' to list available imported skills). Automatically includes companion skills referenced by the loaded skill.",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string", maxLength: 160, description: "Skill name to load (e.g. 'grill-me', 'grilling'), or empty string '' to list available skills." },
          },
          required: ["name"],
          additionalProperties: false,
        },
        execute: async (_id, params, signal) => {
          if (signal?.aborted) throw error("ABORT_ERR", "Skill load cancelled");
          if (!params || typeof params !== "object" || Array.isArray(params) || typeof params.name !== "string") {
            throw error("PI_SKILL_INPUT_INVALID", "name must be a string");
          }
          const loaded = this.options.skillTools.loadSkill(params.name);
          return {
            content: [{ type: "text", text: loaded?.found && loaded.skillContext ? loaded.skillContext : JSON.stringify(loaded || { found: false }) }],
            details: { found: Boolean(loaded?.found), name: loaded?.name || params.name || "" },
          };
        },
      });
    }
    this.capabilities = { ...this.capabilities, managedPlan: managed.some(tool => tool.name === "mh_plan_write"),
      managedSubagents: managed.some(tool => tool.name === "mh_delegate_tasks" || tool.name === "mh_spawn_agent"),
      contextEvidenceRead: tools.some(tool => tool.name === "mh_read_context_evidence"),
      attachmentView: tools.some(tool => tool.name === "mh_view_attachment"),
      askUserQuestion: tools.some(tool => tool.name === "AskUserQuestion"),
      skills: tools.some(tool => tool.name === "mh_load_skill") };
    for (const tool of tools) {
      const execute = tool.execute;
      tool.execute = async (...args) => {
        if (this._continuationRunning) {
          this._stopSdkOutput("tool_call", this._lastLengthAssistant);
          throw error("PI_OUTPUT_TRUNCATED", "自动文字续写不能执行工具，当前内容仍不完整");
        }
        const controller = new AbortController(), upstream = args[2];
        const abort = () => controller.abort(upstream.reason);
        if (upstream?.aborted) abort(); else upstream?.addEventListener("abort", abort, {once: true});
        this.toolControllers.add(controller);
        try {
          const evidenceContext = { ...this.options.getToolExecutionContext?.(), turnId: this.turnId };
          const result = await execute(args[0], args[1], controller.signal, ...args.slice(3));
          if (["mh_read_file", "mh_read_files", "mh_run_command"].includes(tool.name)) {
            let proof;
            try { proof = await this.toolEvidence.capture({ turnId: evidenceContext.turnId, taskId: evidenceContext.taskId || null,
              toolCallId: args[0], toolName: tool.name, result }); }
            catch { proof = { ownerSessionId: this.sessionId, mhSessionId: this.options.mhSessionId || null, toolCallId: args[0], toolName: tool.name,
              turnId: evidenceContext.turnId, taskId: evidenceContext.taskId || null, recoverable: false, reason: "snapshot_capture_failed" }; }
            // Capture failure must not turn an already completed write/command
            // into a retryable tool failure. Its evidence limitation is explicit.
            return { ...result, details: { ...result?.details, toolEvidence: proof } };
          }
          return result;
        }
        finally { this.toolControllers.delete(controller); upstream?.removeEventListener("abort", abort); }
      };
    }
    const compaction = this.options.piContextSnapshot.effective.compaction;
    const result = await this.sdk.createAgentSession({ cwd: this.cwd, agentDir: this.agentDir, modelRuntime: this.modelRuntime, model: this.model,
      thinkingLevel: restoredEffort || this.actualEffort, sessionManager: manager, settingsManager: this.sdk.SettingsManager.inMemory({ cacheWarming: "off", images: { autoResize: false }, retry: { enabled: false, provider: { maxRetries: MAX_RETRIES, maxRetryDelayMs: MAX_AUTO_WAIT_MS } }, compaction: { enabled: compaction.enabled, reserveTokens: compaction.reserveTokens, keepRecentTokens: compaction.keepRecentTokens } }),
      resourceLoader: isolatedLoader(this.sdk, this.options.instructions), noTools: "builtin", tools: tools.map(t => t.name), customTools: tools });
    this.session = result.session;
    // Pi 1.4.0 Agent invokes this hook before convertToLlm on every provider request.
    // Compose with the SDK hook, preserving extensions and stored transcripts.
    if (this.session.agent) {
      const transform = this.session.agent.transformContext?.bind(this.session.agent);
      this.session.agent.transformContext = async (messages, signal) => {
        const original = transform ? await transform(messages, signal) : messages;
        const effective = this.options.piContextSnapshot?.effective || {};
        const workingBudget = effective.workingBudgetTokens ?? effective.compaction?.triggerTokens ?? effective.contextWindow ?? 64000;
        if (this.toolResultProjection === "stable-v1") {
          const toolBudget = Number.isSafeInteger(this.options.toolHistoryBudgetTokens) && this.options.toolHistoryBudgetTokens > 0
            ? this.options.toolHistoryBudgetTokens
            : Math.max(12000, Math.min(48000, Math.floor(workingBudget * 0.45)));
          const keepRecentTool = Number.isSafeInteger(this.options.keepRecentToolTokens) && this.options.keepRecentToolTokens > 0
            ? this.options.keepRecentToolTokens
            : Math.max(4000, Math.floor(toolBudget * 0.35));
          const plan = planToolCycleConsolidation(original, {
            ownerSessionId: this.sessionId,
            existingConsolidatedCallIds: this._consolidatedToolCallIds,
            existingDedupedReadMap: this._dedupedReadMap,
            toolHistoryBudgetTokens: toolBudget,
            keepRecentToolTokens: keepRecentTool,
          });
          if (plan.triggered) {
            this._consolidatedToolCallIds = plan.consolidatedCallIds;
            this._dedupedReadMap = plan.dedupedReadMap;
          }
        }
        const sanitizedOriginal = sanitizeAssistantContextMessages(original);
        this._planImageRetentionAtBoundary(sanitizedOriginal, workingBudget);
        const projected = compactOldToolResults(sanitizedOriginal, this.sdk.estimateTokens, {
          ownerSessionId: this.sessionId,
          consolidatedCallIds: this._consolidatedToolCallIds,
          dedupedReadMap: this._dedupedReadMap,
          archivedImageLookup: this._archivedImageLookup,
        });
        const omittedResults = projected.filter((message, index) => message.role === "toolResult" && message !== original[index]);
        const stableResults = omittedResults.filter(message => {
          if (this._consolidatedToolCallIds.has(message.toolCallId)) return false;
          const evidence = message.details?.toolEvidence;
          return isStableProjectionPolicy(evidence?.projectionPolicy) && evidence.ownerSessionId === this.sessionId && evidence.recoverable === true
            && /^ev_[a-f0-9]{64}$/.test(evidence.reference || "") && /^[a-f0-9]{64}$/.test(evidence.contentHash || "")
            && (message.toolName === "mh_read_tool_result" || evidence.toolCallId === message.toolCallId && evidence.toolName === message.toolName);
        }).length;
        const omitted = omittedResults.length;
        this._contextCoverage = { state: omitted ? "partial" : "unknown", source: "adapter_transform", includedMessages: projected.length,
          omittedMessages: 0, includedToolResults: projected.filter(message => message.role === "toolResult").length - omitted,
          omittedToolResults: omitted, reasons: [...(stableResults ? ["tool_result_stable_projection"] : []),
            ...(omitted > stableResults ? ["old_tool_result_compacted"] : [])] };
        if (this.turnSystemProfile) {
          // Pi 1.4.0 supports named sections on the leading system message.
          // Project the section into this request only, preserving the SDK's
          // original tools, instructions and persisted session transcript.
          const [head, ...tail] = projected;
          if (head?.role === "system") {
            return [{ ...head, sections: { ...head.sections, mhUserProfiles: this.turnSystemProfile } }, ...tail];
          }
          return [{ role: "system", content: "", sections: { mhUserProfiles: this.turnSystemProfile }, timestamp: 0 }, ...projected];
        }
        return projected;
      };
    }
    this.sessionFile = manager.getSessionFile();
    this.runtime = new this.sdk.AgentSessionRuntime(this.session, { cwd: this.cwd, agentDir: this.agentDir }, async () => { throw error("PI_REPLACEMENT_DISABLED", "Use the Huixin session lifecycle to replace a session"); });
    this.unsubscribe = this.session.subscribe(e => this._sdkEvent(e));
    await this._applyEffort(restoredEffort || this.actualEffort);
    await this._saveIndex();
    return { sessionId: this.sessionId, currentModel: this.currentModel, currentEffort: this.currentEffort, capabilities: this.capabilities };
  }
  async sessionNew(params = {}) {
    if (params.mcpServers?.length) throw error("PI_MCP_UNSUPPORTED", "Pi MCP support is not enabled in this adapter");
    if (!this.explicitContextSnapshot) this._setContextSnapshot(resolvePiContext(this.source.models.find(model => model.id === this.currentModel), this.source.api, this.options.piContextPolicy, this.source));
    return this._bind(this.sdk.SessionManager.create(this.cwd, this.sessionRoot));
  }
  async sessionLoad(params = {}) {
    if (params.mcpServers?.length) throw error("PI_MCP_UNSUPPORTED", "Pi MCP support is not enabled in this adapter");
    const id = params.sessionId;
    if (typeof id !== "string" || !/^[a-f0-9-]{36}$/i.test(id)) throw error("PI_SESSION_MISMATCH", "Invalid explicit Pi session ID");
    const indexPath = path.join(this.sessionRoot, `${id}.index.json`);
    if ((await fsp.lstat(indexPath)).isSymbolicLink()) throw error("PI_SESSION_MISMATCH", "Session index cannot be a symbolic link");
    const saved = JSON.parse(await fsp.readFile(indexPath, "utf8"));
    if (saved.sessionId !== id || saved.cwd !== this.cwd || saved.sourceId !== this.source.id
      || !saved.file || !within(this.sessionRoot, path.resolve(saved.file))) throw error("PI_SESSION_MISMATCH", "Saved Pi session ownership does not match");
    if ((await fsp.lstat(saved.file)).isSymbolicLink() || !within(this.sessionRoot, await fsp.realpath(saved.file))) throw error("PI_SESSION_MISMATCH", "Session file is outside isolated storage");
    const modelSwitch = this.options.piModelSwitch;
    const switchingModel = saved.model !== this.currentModel
      && Boolean(modelSwitch) && modelSwitch.fromModel === saved.model && modelSwitch.toModel === this.currentModel;
    if (saved.model !== this.currentModel && !switchingModel) throw error("PI_SESSION_MISMATCH", "Saved Pi model does not match the selected model");
    // A saved session follows a source edit only through the exact revision step
    // the user confirmed in the host; any other difference still refuses to load.
    const rebind = this.options.piSourceRebind;
    const adopting = saved.sourceRevision != null && saved.sourceRevision !== this.source.revision
      && Boolean(rebind) && rebind.fromRevision === saved.sourceRevision && rebind.toRevision === this.source.revision;
    if (saved.sourceRevision != null && saved.sourceRevision !== this.source.revision && !adopting) throw error("PI_SESSION_SOURCE_REVISION_CHANGED", "Model source changed since this Pi session was saved");
    this.boundSessionSnapshot = (adopting || switchingModel) ? validatePiContextSnapshot(this.options.piContextSnapshot)
      : saved.piContextSnapshot ? validatePiContextSnapshot(saved.piContextSnapshot)
      : legacyPiContext(this.source.models.find(model => model.id === this.currentModel), this.source.api, this.source);
    // A task accepted earlier owns its frozen policy for this attempt. Direct SDK
    // loads without that trusted task snapshot use the saved session default.
    if (!this.explicitContextSnapshot) this._setContextSnapshot(this.boundSessionSnapshot);
    else {
      const bound = this.boundSessionSnapshot.binding;
      if (bound.model !== this.currentModel || bound.api !== this.source.api || bound.sourceConnectionId !== this.source.id
        || bound.sourceConnectionRevision !== (this.source.revision || null)) throw error("PI_CONTEXT_BINDING_MISMATCH", "Saved Pi policy belongs to another model source binding");
    }
    let restoredEffort = saved.effort == null ? this._requestedEffort(this.options.effort) : saved.effort;
    // The edit or model switch may have recalibrated reasoning: a saved level the
    // model no longer lists gives way to the level chosen for this turn.
    if ((adopting || switchingModel) && !(restoredEffort === "off" && !this.reasoning.levels.length)
      && !(this.reasoning.effortSupportKnown && this.reasoning.levels.includes(restoredEffort))) restoredEffort = this._requestedEffort(this.options.effort);
    // Legacy unknown/default sessions may retain off; all other levels require current capability metadata.
    if (!(restoredEffort === "off" && !this.reasoning.levels.length)) this._requestedEffort(restoredEffort);
    const manager = this.sdk.SessionManager.open(saved.file, this.sessionRoot);
    if (manager.getSessionId() !== id || manager.getCwd() !== this.cwd) throw error("PI_SESSION_MISMATCH", "Pi session file identity does not match index");
    const bound = await this._bind(manager, restoredEffort);
    if (switchingModel && typeof this.session?.setModel === "function") {
      await this.session.setModel(this.model);
      await this._saveIndex();
    }
    return bound;
  }
  async sessionPrompt(params) {
    this._assertSession(params.sessionId);
    if (this.activeToolCommands.size) throw this._commandUnconfirmed();
    if (this.promptInFlight || this.compactionPromise || this.closed) throw error("PI_BUSY", "Pi runtime is unavailable or already executing");
    if (params.prompt?.some(p => p.type && p.type !== "text")) throw error("PI_INPUT_UNSUPPORTED", "This Pi adapter supports text input only");
    // 0/omitted = no application whole-turn deadline. Transport/tool budgets are independent.
    const timeoutMs = params.timeoutMs ?? 0;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 86400000) throw error("PI_TIMEOUT_INVALID", "Pi turn timeout must be 0 to 86400000 milliseconds");
    const images = validatePiImages(params.images, this.model);
    if (this.session.thinkingLevel !== this.actualEffort) throw error("PI_EFFORT_MISMATCH", "Pi reasoning effort changed outside the authorized turn settings");
    this.turnId = randomUUID(); this._text = ""; this._usage = null; this._usageIncomplete = false; this._compactionAttempts = 0; this._compactionAccounted = 0; this._compactionCompleted = 0; this.lastAssistant = null; this.promptInFlight = true;
    this._segmentText = ""; this._segmentContentIndices = new Set(); this._assistantMessageIndex = 0; this._acceptedAnswerMessageIndices = []; this._continuationRunning = false; this._activeTools = new Set(); this._lastLengthAssistant = null;
    this._seenOutputSegments = new Set();
    this._responseUsageIncomplete = false;
    this._hadLength = false; this._blockOutputRequests = false; this._outputStopMessage = null; this._outputAbortPromise = null; this._outputAbortError = null;
    this._outputContinuationStopReason = params.suppressOutputContinuation ? "new_input" : null;
    this._restoreCompactionAfterLength = null;
    this._restoreStartupCompaction = false;
    this.outputContinuation = {attempts: 0, maxAttempts: this.options.piContextSnapshot?.version === 3 ? this.options.piContextSnapshot.outputContinuation.maxAttempts : 0, active: false, reason: "completed"};
    this.turnAbort = new AbortController();
    this._startCacheObservation();
    this.requestRecovery = new PiRequestRecovery({ maxRetries: 4, recoveryBudgetMs: 300000, effort: this.currentEffort, noContentRetries: 4, ...this.options.recoveryTransport,
      fetch: this.requestObservation.wrapFetch(this.options.recoveryTransport?.fetch || globalThis.fetch),
      onWait: errorInfo => this._emit({ kind: "recovery_wait", status: "running", errorInfo }) });
    this._emit({ kind: "turn_started", status: "running" });
    try { this._emitContext(); } catch (_) {}
    let timeout, turnTimedOut = false;
    const timeoutError = () => ({ errorCode: "PI_TURN_TIMEOUT", error: `达到设置的 Pi 单轮任务时长上限（${timeoutMs / 1000} 秒）；已停止本轮，已完成的改动不会撤销。可在设置 → 协作 → Pi 任务时长中调整，0 表示不限时。` });
    const timeoutInfo = () => normalizeErrorInfo({ ...this.requestRecovery.errorInfo, category: "timeout", retryable: false,
      executionEnded: this.activeToolCommands.size ? false : true, attempts: this.requestRecovery.attempts, retries: this.requestRecovery.retries, abortSource: "turn_timeout", phase: "turn" });
    const timedTurnId = this.turnId, timedSessionId = this.sessionId;
    if (timeoutMs > 0) timeout = setTimeout(() => {
      if (!this.promptInFlight || this.turnId !== timedTurnId || this.turnAbort.signal.aborted) return;
      turnTimedOut = true;
      // Do not replay the prompt. Await the actual prompt's terminal before releasing this session.
      this.sessionCancel(timedSessionId, "turn_timeout").catch(() => {});
    }, timeoutMs);
    try {
      this._guardPreviousLength();
      this.turnSystemProfile = params.systemProfile || "";
      const preCompaction = this._compactBeforePrompt(params, images);
      if (preCompaction) await preCompaction;
      if (this.turnAbort.signal.aborted || this.closed) throw error("ABORT_ERR", "Pi turn cancelled before prompt");
      await this.session.prompt(params.text || "", images.length ? { images } : undefined);
      const seenText = new Set([normalizedText(Array.isArray(this.lastAssistant?.content) ? assistantText(this.lastAssistant) : this._segmentText)].filter(Boolean));
      this._seenOutputSegments = seenText;
      let continuationReason = "completed";
      while (this.lastAssistant?.stopReason === "length" && !this.turnAbort.signal.aborted) {
        const segment = assistantText(this.lastAssistant);
        if (this._outputContinuationStopReason) {continuationReason = this._outputContinuationStopReason; break;}
        if (hasToolCall(this.lastAssistant)) {continuationReason = "tool_call"; break;}
        if (this._activeTools.size) {continuationReason = "pending_tools"; break;}
        if (!normalizedText(segment) || !normalizedText(this._segmentText)) {continuationReason = "no_text"; break;}
        if (this.outputContinuation.attempts >= this.outputContinuation.maxAttempts) {continuationReason = this.outputContinuation.maxAttempts ? "limit" : "disabled"; break;}
        if (typeof this.session.sendCustomMessage !== "function" || this.session.isStreaming === true || this.session.isIdle === false) {continuationReason = "unsupported"; break;}
        this.outputContinuation.attempts++;
        this._continuationRunning = true;
        this._emitContinuation(true, "continuing");
        // Event consumers can synchronously accept a new input or cancel here.
        if (this.turnAbort.signal.aborted || this._outputContinuationStopReason) {
          this.outputContinuation.attempts--; this._continuationRunning = false;
          continuationReason = this.turnAbort.signal.aborted ? "cancelled" : this._outputContinuationStopReason; break;
        }
        this._segmentText = ""; this.lastAssistant = null;
        try {
          // Public SDK custom entry keeps prior assistant/tool results in context.
          // The small host control message is never the original user prompt.
          await this.session.sendCustomMessage({customType: "mh_output_continuation", display: false, content: CONTINUATION_CONTROL,
            details: {origin: "mh", kind: "output_continuation", attempt: this.outputContinuation.attempts, turnId: this.turnId}}, {triggerTurn: true});
        } finally {this._continuationRunning = false;}
        const text = this._segmentText, normalized = normalizedText(text);
        const repeated = replayedText(normalized, normalizedText(this._text), seenText);
        if (normalized && !repeated) {
          this._text += text; this._emitAcceptedText(text); seenText.add(normalized);
          const finalText = normalizedText(assistantText(this.lastAssistant)); if (finalText) seenText.add(finalText);
        }
        if (this.turnAbort.signal.aborted) {continuationReason = "cancelled"; break;}
        if (this._outputContinuationStopReason) {continuationReason = this._outputContinuationStopReason; break;}
        if (this.lastAssistant?.stopReason !== "length" && this.lastAssistant?.stopReason !== "stop") {continuationReason = "error"; break;}
        if (!normalized || repeated) {
          continuationReason = repeated ? "no_progress" : "no_text";
          this._outputContinuationStopReason = continuationReason; this._outputStopMessage = this._lastLengthAssistant;
          break;
        }
      }
      await this._outputAbortPromise;
      if (this._outputAbortError) throw this._outputAbortError;
      await this.requestRecovery?.settlePending();
      const terminal = this._outputStopMessage || this.lastAssistant;
      // A provider's generic "aborted" has no evidence that the host/user cancelled.
      const aborted = !turnTimedOut && this.requestRecovery?.errorInfo?.abortSource !== "response_no_content" && this.turnAbort.signal.aborted;
      const failed = turnTimedOut || Boolean(!aborted && (terminal?.stopReason !== "stop" || this._hadLength && this._outputContinuationStopReason || this.activeToolCommands.size));
      const status = aborted ? "interrupted" : failed ? "failed" : "completed";
      const truncated = Boolean(!turnTimedOut && !aborted && (terminal?.stopReason === "length" || this._hadLength && this._outputContinuationStopReason));
      this._emitContinuation(false, aborted ? "cancelled" : truncated ? this._outputContinuationStopReason || continuationReason : failed ? "error" : "completed");
      this._emitContext();
      const errorInfo = turnTimedOut ? timeoutInfo() : failed ? this._failureInfo(truncated ? {...terminal, stopReason: "length"} : terminal) : aborted ? this._failureInfo(terminal, true) : null;
      if (this._usage) this._emitUsage(undefined, true);
      const executionEnded = !this.activeToolCommands.size && errorInfo?.executionEnded !== false;
      this._emitAnswerSnapshot(status, executionEnded, terminal?.stopReason);
      this._emit({ kind: "turn_completed", status, executionEnded, ...(errorInfo ? { errorInfo } : {}) });
      const imageErrorCode = !turnTimedOut && failed
        ? (extractImageRejectionCode(terminal, terminal?.errorMessage) || normalizeImageRejectionCode(this.requestRecovery?.providerErrorCode))
        : null;
      return this._rememberToolOutcome({ sessionId: this.sessionId, turnId: this.turnId, text: this._text, status, stopReason: turnTimedOut ? "timeout" : aborted ? "cancelled" : truncated ? "length" : failed ? "error" : "end_turn",
        ...snapshotAnswer(terminal),
        outputContinuation: {...this.outputContinuation},
        ...(truncated ? { errorCode: "PI_OUTPUT_TRUNCATED", nativeStopReason: "length" } : !turnTimedOut && failed && (errorInfo?.abortSource === "response_no_content" || errorInfo?.category === "timeout") ? { errorCode: "TIMEOUT" } : imageErrorCode ? { errorCode: imageErrorCode } : {}),
        failed, executionEnded, ...(errorInfo ? { errorInfo } : {}), usage: this._usage, usageComplete: !this._usageIncomplete, ...(this._compactionAttempts ? { compactionUsageIncluded: !this._usageIncomplete } : {}),
        currentModel: this.currentModel, currentEffort: this.currentEffort, ...(failed ? { error: this._safe(this.activeToolCommands.size ? this._commandUnconfirmed().message : truncated ? "模型因输出长度限制停止，当前内容不完整；自动续写已停止，可人工续接" : noContentMessage(errorInfo) || terminal?.errorMessage || "Pi returned no successful assistant completion") } : {}), ...(turnTimedOut ? timeoutError() : {}) }, params);
    } catch (err) {
      await this.requestRecovery?.settlePending();
      const buffered = normalizedText(this._segmentText);
      if (this.outputContinuation.attempts && buffered && !replayedText(buffered, normalizedText(this._text), this._seenOutputSegments)) {
        this._text += this._segmentText; this._emitAcceptedText(this._segmentText);
      }
      this._usageIncomplete = true;
      const status = turnTimedOut || this.requestRecovery?.errorInfo?.abortSource === "response_no_content" ? "failed" : this.turnAbort.signal.aborted ? "interrupted" : "failed";
      const truncated = !turnTimedOut && status !== "interrupted" && this._hadLength && Boolean(this._outputContinuationStopReason);
      this._emitContinuation(false, status === "interrupted" ? "cancelled" : truncated ? this._outputContinuationStopReason : "error");
      const errorInfo = turnTimedOut ? timeoutInfo() : this._failureInfo(truncated ? {stopReason: "length"} : err, status === "interrupted");
      if (this._usage) this._emitUsage(undefined, true);
      const executionEnded = !this.activeToolCommands.size && errorInfo.executionEnded !== false;
      const failureText = noContentMessage(errorInfo) || this._safe(String(err.message || err));
      const imageErrorCode = !turnTimedOut && status === "failed"
        ? (extractImageRejectionCode(err, failureText) || normalizeImageRejectionCode(this.requestRecovery?.providerErrorCode))
        : null;
      this._emitAnswerSnapshot(status, executionEnded, this.lastAssistant?.stopReason);
      this._emit({ kind: "error", status, executionEnded, text: failureText, errorInfo });
      return this._rememberToolOutcome({ executionEnded, errorInfo, outputContinuation: {...this.outputContinuation}, usage: this._usage, usageComplete: !this._usageIncomplete,
        ...snapshotAnswer(this._outputStopMessage || this.lastAssistant),
        ...(truncated ? {errorCode: "PI_OUTPUT_TRUNCATED", nativeStopReason: "length"} : !turnTimedOut && status === "failed" && (errorInfo?.abortSource === "response_no_content" || errorInfo?.category === "timeout") ? {errorCode: "TIMEOUT"} : imageErrorCode ? { errorCode: imageErrorCode } : {}),
        sessionId: this.sessionId, turnId: this.turnId, text: this._text, status, stopReason: turnTimedOut ? "timeout" : status === "interrupted" ? "cancelled" : truncated ? "length" : "error", failed: status === "failed", error: failureText, ...(turnTimedOut ? timeoutError() : {}) }, params);
    } finally {
      this.turnSystemProfile = "";
      clearTimeout(timeout); this.requestRecovery?.close(); this.requestRecovery = null;
      if (typeof this._restoreCompactionAfterLength === "boolean") {
        this.session?.setAutoCompactionEnabled?.(this._restoreCompactionAfterLength);
        this._restoreCompactionAfterLength = null;
      }
      this.promptInFlight = false;
      this._continuationRunning = false; this._blockOutputRequests = false;
      this._restoreStartupCompaction = false;
    }
  }
  _planImageRetentionAtBoundary(messages, workingBudget) {
    if (!this.capabilities?.attachmentView || typeof this.options.attachmentTools?.listSessionImages !== "function") return;
    if (!Array.isArray(messages) || messages.length < 4) return;
    const imageTurns = [];
    let estTotalChars = 0;
    let latestUserText = "";
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (!m) continue;
      if (typeof m.content === "string") {
        estTotalChars += m.content.length;
        if (m.role === "user") latestUserText = m.content;
      } else if (Array.isArray(m.content)) {
        const imgs = [];
        for (const p of m.content) {
          if (p?.type === "text" && typeof p.text === "string") {
            estTotalChars += p.text.length;
            if (m.role === "user") latestUserText = p.text;
          } else if (p?.type === "image" && typeof p.data === "string") {
            const digest = sha256Text(p.data);
            if (!this._archivedImageLookup.has(digest)) {
              estTotalChars += Math.max(4800, Math.ceil(p.data.length / 180));
              imgs.push({ digest, dataLen: p.data.length });
            }
          }
        }
        if (m.role === "user" && imgs.length) imageTurns.push({ index: i, imgs });
      }
    }
    const imageBudgetTrigger = Number.isSafeInteger(this.options.imageRetentionTriggerTokens)
      ? this.options.imageRetentionTriggerTokens
      : Math.floor((workingBudget || 64000) * 0.8);
    if (imageTurns.length <= 2 || Math.ceil(estTotalChars / 4) <= imageBudgetTrigger) return;
    let catalog = [];
    try { catalog = this.options.attachmentTools.listSessionImages() || []; } catch (_) { return; }
    if (!catalog.length) return;
    const byB64Digest = new Map();
    for (const rec of catalog) {
      try {
        const full = this.options.attachmentTools.readImageAttachment(rec.id);
        const dg = sha256Text(full.base64);
        const list = byB64Digest.get(dg) || [];
        list.push({ attachmentId: rec.id, name: rec.name || rec.id });
        byB64Digest.set(dg, list);
      } catch (_) {}
    }
    const protectedDigests = new Set(imageTurns.slice(-2).flatMap(t => t.imgs.map(i => i.digest)));
    // Protect the latest 2 user image turns AND any image explicitly named in the latest user prompt
    const candidates = imageTurns.slice(0, -2);
    for (const turn of candidates) {
      for (const img of turn.imgs) {
        if (protectedDigests.has(img.digest)) continue;
        const metas = byB64Digest.get(img.digest);
        const meta = metas && metas[0];
        if (!meta) continue;
        if (latestUserText && (latestUserText.includes(meta.attachmentId) || (meta.name && latestUserText.includes(meta.name)))) continue;
        this._archivedImageLookup.set(img.digest, meta);
      }
    }
  }
  _captureCompactionSnapshot(reason) {
    let branch = [];
    try { branch = this.session?.sessionManager?.getBranch?.() || []; } catch (_) { branch = []; }
    const readFiles = new Set(), modifiedFiles = new Set(), attachmentIds = new Set();
    for (const entry of branch) {
      const msg = entry?.message || entry;
      if (msg?.role === "assistant" && Array.isArray(msg.content)) {
        for (const p of msg.content) {
          if (p?.type !== "toolCall") continue;
          if ((p.name === "mh_read_file" || p.name === "mh_list_directory") && typeof p.arguments?.path === "string") readFiles.add(p.arguments.path);
          else if (p.name === "mh_read_files" && Array.isArray(p.arguments?.files)) {
            for (const f of p.arguments.files) if (typeof f?.path === "string") readFiles.add(f.path);
          } else if (p.name === "mh_write_file" && typeof p.arguments?.path === "string") modifiedFiles.add(p.arguments.path);
          else if (p.name === "mh_view_attachment" && typeof p.arguments?.attachmentId === "string") attachmentIds.add(p.arguments.attachmentId);
        }
      }
    }
    if (typeof this.options.attachmentTools?.listSessionImages === "function") {
      try { for (const img of this.options.attachmentTools.listSessionImages() || []) if (img?.id) attachmentIds.add(img.id); } catch (_) {}
    }
    const hints = [
      "Compaction authority rules: Keep all active user constraints, scope boundaries, and explicit instructions intact; never relax permissions or mark failed/unverified checks as completed.",
    ];
    if (modifiedFiles.size) hints.push(`Modified project files in covered history: ${[...modifiedFiles].slice(0, 24).join(", ")}.`);
    if (readFiles.size) hints.push(`Read project files in covered history: ${[...readFiles].slice(0, 32).join(", ")}.`);
    if (attachmentIds.size) hints.push(`Session image attachments (re-readable via mh_view_attachment if needed): ${[...attachmentIds].slice(0, 16).join(", ")}.`);
    const snapshot = {
      snapshotId: `cs_${randomUUID().slice(0, 12)}`,
      reason,
      takenAt: new Date().toISOString(),
      branchLeafId: branch.at(-1)?.id || null,
      entryCount: branch.length,
      entryIds: branch.map(e => e?.id).filter(Boolean),
      modifiedFiles: [...modifiedFiles],
      readFiles: [...readFiles],
      attachmentIds: [...attachmentIds],
      customInstructions: hints.join(" "),
      outcome: "pending",
    };
    this.lastCompactionSnapshot = snapshot;
    return snapshot;
  }
  _finalizeCompactionSnapshot(snapshot, outcome, errText = null) {
    if (!snapshot) return;
    let branchAfter = [];
    try { branchAfter = this.session?.sessionManager?.getBranch?.() || []; } catch (_) { branchAfter = []; }
    const leafIdx = snapshot.branchLeafId ? branchAfter.findIndex(e => e?.id === snapshot.branchLeafId) : -1;
    const postSnapshotEntries = leafIdx >= 0
      ? branchAfter.slice(leafIdx + 1).filter(e => e?.type !== "compaction").map(e => e?.id).filter(Boolean)
      : [];
    snapshot.outcome = outcome;
    snapshot.completedAt = new Date().toISOString();
    snapshot.entryCountAfter = branchAfter.length;
    snapshot.postSnapshotEntryIds = postSnapshotEntries;
    snapshot.originalHistoryIntact = snapshot.entryIds.every(id => branchAfter.some(e => e?.id === id));
    if (errText) snapshot.error = errText;
  }
  _compactBeforePrompt(params = {}, images = []) {
    const effective = this.options.piContextSnapshot?.effective || {};
    const c = effective.compaction;
    let usage;
    try { usage = this.session.getContextUsage?.(); } catch { return; }
    if (this._restoreStartupCompaction || !c?.enabled || !Number.isSafeInteger(c.triggerTokens)
      || !Number.isSafeInteger(usage?.tokens) || typeof this.session.compact !== "function") return;
    const incomingTextTokens = Math.ceil((String(params?.text || "").length + (params?.systemProfile?.length || 0)) / 4);
    const incomingImageTokens = (Array.isArray(images) ? images : []).reduce((sum, img) => sum + Math.max(1200, Math.ceil(String(img?.data || "").length / 750)), 0);
    const extraLargeInputTokens = incomingImageTokens + (incomingTextTokens >= 512 ? incomingTextTokens : 0);
    const projectedTokens = usage.tokens + extraLargeInputTokens;
    const selectedModel = this.source?.models?.find?.(m => m.id === this.currentModel);
    const hardWindow = effective.hardContextWindow ?? (Number.isSafeInteger(selectedModel?.contextWindow) && selectedModel.contextWindow > 0 ? selectedModel.contextWindow : null) ?? effective.contextWindow ?? Infinity;
    if (projectedTokens < c.triggerTokens && projectedTokens + (c.reserveTokens || 1024) <= hardWindow) return;
    if (this.turnAbort.signal.aborted || this.closed) throw error("ABORT_ERR", "Pi turn cancelled before compaction");
    const snapshot = this._captureCompactionSnapshot("pre_prompt_threshold");
    this._emit({ kind: "compaction_start", reason: "pre_prompt_threshold", snapshotId: snapshot.snapshotId, coveredEntries: snapshot.entryCount });
    this._prePromptCompaction = true;
    const operation = Promise.resolve().then(() => {
      if (this.turnAbort.signal.aborted || this.closed) throw error("ABORT_ERR", "Pi turn cancelled before compaction");
      return this.session.compact(snapshot.customInstructions);
    });
    this.compactionPromise = operation;
    return (async () => {
      try {
        await operation;
        this._finalizeCompactionSnapshot(snapshot, this.turnAbort.signal.aborted ? "aborted" : "completed");
        this._emit({ kind: "compaction_end", reason: "pre_prompt_threshold", snapshotId: snapshot.snapshotId, aborted: this.turnAbort.signal.aborted });
      } catch (cause) {
        const msg = this._safe(String(cause.message || cause));
        this._finalizeCompactionSnapshot(snapshot, "failed", msg);
        this._emit({ kind: "compaction_end", reason: "pre_prompt_threshold", snapshotId: snapshot.snapshotId, error: msg, aborted: this.turnAbort.signal.aborted });
        if (this.turnAbort.signal.aborted || this.closed) throw cause;
      } finally {
        this._prePromptCompaction = false;
        if (this.compactionPromise === operation) this.compactionPromise = null;
        this._emitContext();
      }
    })();
  }
  _failureInfo(cause, cancelled = false) {
    let info = normalizeErrorInfo(cause?.errorInfo || this.requestRecovery?.errorInfo,
      { attempts: this.requestRecovery?.attempts ?? null, retries: this.requestRecovery?.retries, executionEnded: true, phase: "sdk_completion" });
    // The SDK only exposes some stream-level failures as text. Classification is
    // allowed; HTTP status and Retry-After are never inferred from that text.
    const message = String(cause?.errorMessage || cause?.message || "");
    if (info.phase === "response_headers" || info.streamState === "ended") info = { ...info, phase: "sdk_completion" };
    if (!cancelled && info.abortSource === "sdk") {
      const rest = { ...info };
      delete rest.abortSource;
      if (rest.streamState === "cancelled") delete rest.streamState;
      if (rest.category === "cancelled") rest.category = "unknown";
      info = rest;
    }
    if (cancelled) {
      const source = this.turnAbort?.signal.reason?.mhAbortSource;
      const firstSource = ["cancelled", "timeout"].includes(info.category) ? info.abortSource : null;
      info = { ...info, category: "cancelled", retryable: false, retryAt: null,
        abortSource: firstSource || (["user", "host_stop", "host_shutdown", "turn_timeout"].includes(source) ? source : "unknown") };
    }
    else if (cause?.stopReason === "length") info = { ...info, category: "runtime", retryable: false, retryAt: null };
    else if (extractImageRejectionCode(cause, message) || normalizeImageRejectionCode(this.requestRecovery?.providerErrorCode)) {
      info = { ...info, category: "unsupported_image", retryable: false, retryAt: null };
    }
    else if (/reasoning_extraction/i.test(message)) info = { ...info, category: "content_filter", retryable: true, retryAt: null };
    else if (cause?.rawStopReason === "content_filter" || /content_filter|claude refusal|Provider stopped with: sensitive/i.test(message)) info = { ...info, category: "content_filter", retryable: false, retryAt: null };
    else if (/http\/?2|stream.*(?:disconnect|interrupt|ended)|socket|fetch failed|connection.*(?:lost|reset)/i.test(message) && info.category === "unknown") info = { ...info, category: "transport", retryable: true };
    if (/abort/i.test(message) || cause?.stopReason === "aborted") info = { ...info, abortSource: info.abortSource || "unknown" };
    return { ...info, executionEnded: this.activeToolCommands.size || info.executionEnded === false ? false : true };
  }
  async turnSteer(params) {
    this._assertSession(params.sessionId || params.threadId);
    if (this.compactionPromise || this._cacheCompactionActive) {
      throw Object.assign(error("COMMAND_STEER_UNSUPPORTED", "原生压缩期间不能直接插话，请排入队列"), { fallback: "queue", steerRejected: true, delivered: false });
    }
    if (!this.promptInFlight || (params.turnId && params.turnId !== this.turnId)) {
      throw Object.assign(error("PI_NOT_RUNNING", "Pi turn is not running"), { fallback: "queue", steerRejected: true, delivered: false });
    }
    const continuation = this.stopOutputContinuation("new_input");
    if (continuation.wasContinuing) {
      throw Object.assign(error("PI_OUTPUT_CONTINUATION_NEW_INPUT", "自动续写已停止，请把新输入加入队列"), { fallback: "queue", steerRejected: true, delivered: false });
    }
    let images;
    try {
      images = Array.isArray(params.images) && params.images.length ? validatePiImages(params.images, this.model) : [];
    } catch (imgErr) {
      throw Object.assign(imgErr, { steerRejected: true, delivered: false });
    }
    await this.session.steer(params.text || "", images.length ? images : undefined);
    return { turnId: this.turnId };
  }
  async executeCommand({ name, nativeId, timeoutMs = 300000, attemptId, onTurn }) {
    this._assertSession(nativeId);
    if (name !== "compact" || typeof this.session.compact !== "function") throw error("COMMAND_UNSUPPORTED", "Pi SDK 未提供原生压缩");
    if (this.promptInFlight || this.compactionPromise) throw error("PI_BUSY", "Pi 当前正在执行");
    this.turnId = randomUUID(); this._usage = null; this._usageIncomplete = false; this._compactionAttempts = 0; this._compactionAccounted = 0; this._compactionCompleted = 0;
    this._responseUsageIncomplete = false; this._contextCoverage = null;
    this._startCacheObservation({ manualCompact: true });
    this.compactionCancelled = false; this.promptInFlight = true;
    this._emit({ kind: "turn_started", status: "running" });
    try { this._emitContext(); } catch (_) {}
    let timer;
    onTurn?.({ nativeId: this.sessionId, turnId: this.turnId });
    const snapshot = this._captureCompactionSnapshot("manual");
    const operation = Promise.resolve().then(() => this.session.compact(snapshot.customInstructions));
    this.compactionPromise = operation;
    const terminal = (status) => { if (attemptId) this.onEvent({ type: "native_terminal", params: { sessionId: this.sessionId, turnId: this.turnId, attemptId }, outcome: { status, executionEnded: true } }); };
    operation.then(result => terminal(this.compactionCancelled ? "interrupted" : result && typeof result.summary === "string" && Number.isFinite(result.tokensBefore) ? "completed" : "failed"), () => terminal(this.compactionCancelled ? "interrupted" : "failed"));
    // A timeout aborts the SDK operation, but does not claim that it stopped.
    const deadline = new Promise((_resolve, reject) => { timer = setTimeout(() => { this.session.abortCompaction(); reject(error("COMMAND_UNCONFIRMED", "Pi 压缩终态超时")); }, timeoutMs); });
    try {
      const result = await Promise.race([operation, deadline]);
      if (!result || typeof result.summary !== "string" || !Number.isFinite(result.tokensBefore)) throw error("COMMAND_UNCONFIRMED", "Pi SDK 未返回明确的压缩结果");
      this._finalizeCompactionSnapshot(snapshot, this.compactionCancelled ? "aborted" : "completed");
      if (this._usage) this._emitUsage(undefined, true);
      return { status: this.compactionCancelled ? "interrupted" : "completed", confirmed: true, executionEnded: true, snapshotId: snapshot.snapshotId };
    }
    catch (err) {
      this._finalizeCompactionSnapshot(snapshot, "failed", this._safe(String(err.message || err)));
      this._usageIncomplete = true;
      if (this._usage) this._emitUsage(undefined, true);
      if (this.compactionCancelled && err.code !== "COMMAND_UNCONFIRMED") return { status: "interrupted", confirmed: true };
      throw err;
    }
    finally { clearTimeout(timer); operation.then(() => { if (this.compactionPromise === operation) this.compactionPromise = null; }, () => { if (this.compactionPromise === operation) this.compactionPromise = null; }); this.promptInFlight = false; }
  }

  async sessionCancel(id, source = "host_stop") {
    this._assertSession(id);
    const reason = { mhAbortSource: ["user", "host_stop", "host_shutdown", "turn_timeout"].includes(source) ? source : "host_stop" };
    this.turnAbort?.abort(reason); for (const controller of this.toolControllers) controller.abort(reason); this.session.clearQueue();
    if (this.compactionPromise) {
      this.compactionCancelled = true; this.session.abortCompaction();
      let timer;
      try { await Promise.race([this.compactionPromise.catch(() => {}), new Promise((_resolve, reject) => { timer = setTimeout(() => reject(error("PI_COMPACTION_CANCEL_UNCONFIRMED", "Pi 压缩取消尚未确认")), 15000); })]); }
      finally { clearTimeout(timer); }
    }
    let stopTimer;
    const commands = [...this.activeToolCommands.values()];
    const operation = Promise.allSettled([...commands.map(state => Promise.resolve().then(() => state.stop?.(reason))), Promise.resolve().then(() => this.session.abort())]);
    try {
      const results = await Promise.race([operation, new Promise((_resolve, reject) => { stopTimer = setTimeout(() => reject(this._commandUnconfirmed()), 2000); })]);
      if (this.activeToolCommands.size) throw this._commandUnconfirmed();
      const failure = results.find(result => result.status === "rejected"); if (failure) throw failure.reason;
    } finally { clearTimeout(stopTimer); }
  }

  async close() {
    if (this._closing) return this._closing;
    this.closed = true;
    this._closing = (async () => {
      try {
        const failures = [];
        if (this.session) {
          try { await this.sessionCancel(this.sessionId, "host_shutdown"); } catch (e) { failures.push(e); }
          // Shutdown must still be attempted when cancellation fails. Keep handles
          // on failure so a later close can retry; never report a false release.
          if (this.activeToolCommands.size) failures.push(this._commandUnconfirmed());
          else try { await this.runtime.dispose(); } catch (e) { failures.push(e); }
        }
        if (failures.length) throw Object.assign(error("PI_CLEANUP_FAILED", `Pi runtime cleanup failed: ${failures.map(e => e.message).join("; ")}`),
          { errorInfo: normalizeErrorInfo({ category: "runtime", retryable: false, executionEnded: this.activeToolCommands.size ? false : null }) });
        if (this.modelRuntime && this.provider) await this.modelRuntime.removeRuntimeApiKey?.(this.provider);
        if (this.agentDir && path.dirname(this.agentDir) === this.sessionRoot && path.basename(this.agentDir).startsWith(".runtime-")) {
          await fsp.rm(this.agentDir, { recursive: true, force: true });
        }
        this.unsubscribe?.(); this.unsubscribe = null; this.session = null; this.runtime = null;
        this.modelRuntime = null; this.model = null; this.source = null;
        this.capabilities = { ...this.capabilities, managedPlan: false, managedSubagents: false, contextEvidenceRead: false };
        this.events.length = 0; this.lastAssistant = null; this._text = ""; this._usage = null; this.turnAbort = null;
        this.requestObservation?.close(); this.requestObservation = null;
        this.sdk = null; this.onApproval = null; this.onEvent = () => {};
        return { closeRequested: true, exited: true, embedded: true, processExitConfirmed: false };
      } catch (err) {
        this._closing = null;
        throw err;
      }
    })();
    return this._closing;
  }
}
// SDK errors may include provider responses or configuration fragments. Guard
// every public async boundary, including initialization (before a turn exists).
for (const method of ["start", "initialize", "sessionNew", "sessionLoad", "sessionPrompt", "executeCommand", "setEffort", "switchModel", "turnSteer", "sessionCancel", "close"]) {
  const implementation = PiSdkAdapter.prototype[method];
  PiSdkAdapter.prototype[method] = async function (...args) {
    const secret = this.source?.apiKey;
    try { return await implementation.apply(this, args); }
    catch (cause) {
      let message = String(cause?.message || cause);
      if (secret) message = message.split(secret).join("[redacted]");
      message = message.slice(0, 8192);
      // Rebuild the error to avoid leaking the original stack or nested cause,
      // while preserving safe structured control flags (fallback/rejection/cancel/timeout).
      throw Object.assign(
        error(cause?.code !== secret && /^[A-Z][A-Z0-9_]{0,80}$/.test(cause?.code) ? cause.code : "PI_RUNTIME_ERROR", message),
        {
          errorInfo: normalizeErrorInfo(cause),
          ...(cause?.fallback === "queue" ? { fallback: "queue" } : {}),
          ...(cause?.steerRejected === true ? { steerRejected: true } : {}),
          ...(cause?.delivered === false ? { delivered: false } : {}),
          ...(cause?.cancelled === true ? { cancelled: true } : {}),
          ...(cause?.timeout === true ? { timeout: true } : {}),
          ...(cause?.preCompaction && typeof cause.preCompaction === "object" ? { preCompaction: { ...cause.preCompaction } } : {}),
        },
      );
    }
  };
}
module.exports = { PiSdkAdapter, PI_CAPABILITIES, detectPiRuntime };
