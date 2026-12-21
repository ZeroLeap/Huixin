"use strict";

const process = require("node:process");
const crypto = require("node:crypto");
const { JsonRpcStdioClient } = require("../lib/jsonrpc-stdio");
const { CLIENT_INFO, LIVE_LIMITS } = require("../lib/constants");
const {
  assembleAgentText,
  extractFinalAgentAnswer,
  hasRealStreaming,
  isTurnCompleted,
  rpcParts,
} = require("../lib/codex-events");
const { isBusinessEvent } = require("../lib/business-events");
const { matchCodexApproval, indexFileChangeItem } = require("../lib/approval");
const { normalizeErrorInfo } = require("../lib/error-info");
const { redactString } = require("../lib/redact");
const { validCommandArgument } = require("../lib/native-command-argument");

const APPROVAL_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
]);
const INTERACTION_METHODS = new Set([
  "item/permissions/requestApproval",
  "mcpServer/elicitation/request",
]);
const isRecord = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value));

function interactionResponse(method, params, result) {
  const invalid = () => {
    const err = new Error("交互回答格式无效，请重新确认请求内容");
    err.code = -32602;
    throw err;
  };
  if (!isRecord(result)) return invalid();
  if (method === "item/permissions/requestApproval") {
    const scope = result.scope === undefined ? "turn" : result.scope;
    if (!isRecord(result.permissions) || !["turn", "session"].includes(scope)
      || (result.strictAutoReview != null && typeof result.strictAutoReview !== "boolean")
      || Object.keys(result).some((key) => !["permissions", "scope", "strictAutoReview"].includes(key))) return invalid();
    return { permissions: result.permissions, scope,
      ...(result.strictAutoReview == null ? {} : { strictAutoReview: result.strictAutoReview }) };
  }
  if (!["accept", "decline", "cancel"].includes(result.action)
    || Object.keys(result).some((key) => !["action", "content", "_meta"].includes(key))) return invalid();
  const content = result.content == null ? null : result.content;
  // Unknown form extensions may still be cancelled so the UI can show why
  // they are unsupported. Never accept or grant data for an unimplemented mode.
  if (!["form", "url"].includes(params.mode) && result.action === "accept") return invalid();
  if (result.action !== "accept" && content !== null) return invalid();
  if (params.mode === "url" && content !== null) return invalid();
  if (content !== null && !isRecord(content)) return invalid();
  return { action: result.action, content, _meta: result._meta == null ? null : result._meta };
}

class CodexAppServerAdapter {
  constructor(options) {
    this.command = options.command;
    this.args = options.args || ["app-server", "--listen", "stdio://"];
    this.cwd = options.cwd;
    this.env = options.env || process.env;
    this.onEvent = options.onEvent || (() => {});
    this.onApproval = options.onApproval || null;
    this.onUserInput = options.onUserInput || null;
    this.onInteractionRequest = options.onInteractionRequest || null;
    this.expectedApproval = options.expectedApproval || null;
    this.executionMode = options.executionMode || null;
    this.metadataOnly = options.metadataOnly === true;
    this.preferredModel = options.model || null;
    this.preferredEffort = options.effort || null;
    this.setNativeWebSearchMode(options.nativeWebSearchMode);
    this.preferredSandbox = options.executionMode === "full"
      ? "danger-full-access"
      : options.executionMode === "project"
        ? "workspace-write"
        : options.executionMode === "read-only"
          ? "read-only"
          : null;
    this.client = null;
    this.events = [];
    this.eventOffset = 0;
    this.maxRetainedEvents = Number.isInteger(options.maxRetainedEvents) && options.maxRetainedEvents > 0
      ? options.maxRetainedEvents : 2000;
    this.approvals = [];
    this.initializeResult = null;
    this.activeTurn = null;
    this.currentThreadId = null;
    this.startingThread = false;
    this.lastClose = null;
    this.itemIndex = new Map();
    this.fake = Boolean(options.fake);
    this.protocol = "codex";
    // Verified with codex-cli 0.162.1's stable app-server v2 JSON schemas.
    this.canSteer = options.canSteer !== false;
    this.supportsSessionApproval = options.supportsSessionApproval !== false;
    this.currentModel = null;
    this.currentEffort = null;
    this._threadModelId = null;
    this.modelCatalog = null;
    this.waiters = new Set();
    this.pendingUserInputs = new Set();
    // A wrapper existing in this client does not prove that an installed CLI
    // implements the RPC. Only successful/unknown-method responses update this.
    this.nativeCapabilities = Object.create(null);
  }

  setExpectedApproval(expected) {
    this.expectedApproval = expected;
  }

  getApprovalDecisions(method) {
    if (!APPROVAL_METHODS.has(method)) return [];
    return this.supportsSessionApproval
      ? ["allow_once", "allow_session", "reject"]
      : ["allow_once", "reject"];
  }

  _eventCursor() {
    return this.eventOffset + this.events.length;
  }

  _eventsSince(logicalIndex) {
    const idx = Number.isInteger(logicalIndex) ? logicalIndex : 0;
    return this.events.slice(Math.max(0, idx - this.eventOffset));
  }

  _trimEvents(keepCount) {
    if (this.waiters.size > 0 || this.compactionInFlight || this.activeTurn || this.awaitingTurnStartAck || this._inFlightTurn) return;
    const cap = Math.max(0, Number.isInteger(keepCount) ? keepCount : this.maxRetainedEvents);
    if (this.events.length <= cap) return;
    const drop = this.events.length - cap;
    this.events.splice(0, drop);
    this.eventOffset += drop;
  }

  _record(event) {
    if (event && event.type === "notification" && event.method === "turn/started" && this.awaitingTurnStartAck) {
      event = { ...event, params: { ...event.params, nativeStartUnconfirmed: true } };
    }
    const p = event && event.params;
    if (event && event.type === "notification" && event.method === "turn/completed"
      && p && p.threadId === this.currentThreadId && this.activeTurn
      && p.turn && p.turn.id === this.activeTurn.id
      && ["completed", "failed", "interrupted", "cancelled", "cancel"].includes(p.turn.status)) {
      this.executionUnconfirmed = false;
      if (!this._inFlightTurn && this.waiters.size === 0) {
        this._lateCompletedTurnId = this.activeTurn.id;
        this.activeTurn = null;
        this.awaitingTurnStartAck = false;
      }
    }
    this.events.push({ ts: Date.now(), ...event });
    this.onEvent(event);
    // A failed write can close the transport with only a process_error.
    // Wake pending turns without treating a diagnostic as a completed turn.
    const disconnected = this.client?.closed && (event?.type === "process_error" || event?.type === "process_exit");
    if (disconnected || isBusinessEvent(event) || event?.type === "transport_closed" || event?.type === "native_terminal") {
      this._checkWaiters();
    }
    if (!this.activeTurn && !this.awaitingTurnStartAck && !this._inFlightTurn && !this.compactionInFlight && this.waiters.size === 0 && this.events.length > this.maxRetainedEvents) {
      this._trimEvents(this.maxRetainedEvents);
    }
  }

  _checkWaiters() {
    for (const check of [...this.waiters]) check();
  }

  _applyModelState(source, threadId) {
    if (!source || typeof source !== "object") return;
    const got = this._extractConfirmed(source);
    const boundThread = threadId || source.threadId || (source.thread && source.thread.id) || this.currentThreadId || null;
    if (got.model) {
      this.currentModel = got.model;
      if (boundThread) this._threadModelId = boundThread;
    }
    if (got.effort) {
      this.currentEffort = got.effort;
      if (boundThread) this._threadModelId = boundThread;
    }
  }

  _isCurrentThread(params) {
    if (this.startingThread) return false;
    const expected = this.currentThreadId || (this.expectedApproval && this.expectedApproval.threadId);
    // Unbound inspection clients historically receive settings notifications
    // without starting a thread. Once a task is bound, require an exact source.
    if (!expected) return true;
    const source = params && (params.threadId || (params.thread && params.thread.id)
      || (params.turn && params.turn.threadId) || (params.item && params.item.threadId));
    return source === expected;
  }

  _extractConfirmed(source) {
    if (!source || typeof source !== "object") return { model: null, effort: null };
    const settings = source.threadSettings || source.thread_settings || source;
    const model = source.toModel || source.model || settings.model || null;
    const effort = source.reasoningEffort || source.reasoning_effort || source.effort
      || settings.reasoningEffort || settings.reasoning_effort || settings.effort
      || null;
    return {
      model: typeof model === "string" && model ? model : null,
      effort: typeof effort === "string" && effort ? effort : null,
    };
  }

  _mergeConfirmed(into, source) {
    const got = this._extractConfirmed(source);
    if (got.model) into.model = got.model;
    if (got.effort) into.effort = got.effort;
  }

  _confirmedFromTurnWindow(events, scope, start, completed) {
    const confirmed = { model: null, effort: null };
    this._mergeConfirmed(confirmed, start && start.turn ? start.turn : start);
    for (const event of events || []) {
      const { method, params } = rpcParts(event);
      if (!params) continue;
      if (method === "thread/settings/updated") {
        const tid = params.threadId || (params.thread && params.thread.id);
        if (scope && scope.threadId && tid !== scope.threadId) continue;
        this._mergeConfirmed(confirmed, params);
        continue;
      }
      if (method === "model/rerouted" || method === "model/safetyBuffering/updated") {
        const tid = params.threadId;
        const uid = params.turnId;
        if (scope && scope.threadId && tid !== scope.threadId) continue;
        if (scope && scope.turnId && uid && uid !== scope.turnId) continue;
        this._mergeConfirmed(confirmed, params);
        continue;
      }
      if (method === "turn/started" || method === "turn/completed") {
        const turn = params.turn || params;
        const tid = params.threadId || turn.threadId;
        const uid = (turn && turn.id) || params.turnId;
        if (scope && scope.threadId && tid !== scope.threadId) continue;
        if (scope && scope.turnId && uid && uid !== scope.turnId) continue;
        this._mergeConfirmed(confirmed, turn);
      }
    }
    this._mergeConfirmed(confirmed, completed);
    return confirmed;
  }

  async start() {
    this.nativeCapabilities = Object.create(null);
    this.client = new JsonRpcStdioClient({
      name: "codex-app-server",
      command: this.command || "codex",
      args: this.args,
      cwd: this.cwd,
      env: this.env,
      includeJsonrpc: false,
      fake: this.fake,
      onEvent: (e) => this._record(e),
      onNotification: async (method, params) => {
        // Native child-agent events share this transport. Keep them in the event
        // log, but never let them replace the parent turn, model or approval index.
        if (!this._isCurrentThread(params)) return;
        if (method === "serverRequest/resolved") {
          for (const request of this.pendingUserInputs) {
            if (request.id === params.requestId && request.threadId === params.threadId) this.pendingUserInputs.delete(request);
          }
          this._checkWaiters();
        }
        indexFileChangeItem(this.itemIndex, params || {}, method);
        if (method === "turn/started" && params && params.turn && !this.awaitingTurnStartAck
          && (!this.activeAttemptToken || this.activeTurn && this.activeTurn.id === params.turn.id)) {
          this.activeTurn = params.turn;
          this._applyModelState(params.turn);
          if (this.expectedApproval && !this.expectedApproval.turnId && params.turn.id) {
            this.expectedApproval = { ...this.expectedApproval, turnId: params.turn.id };
          }
        }
        if (method === "thread/settings/updated") {
          this._applyModelState(params);
        }
        if (method === "model/rerouted" || method === "model/safetyBuffering/updated") {
          this._applyModelState(params);
        }
        if (method === "thread/started") {
          this._applyModelState(params && (params.thread || params));
        }
      },
      onServerRequest: async (method, params, id) => this._onServerRequest(method, params, id),
    });
    this.client.start();
  }

  async _onServerRequest(method, params, id) {
    if (this.metadataOnly) {
      this._record({ type: "metadata_request_denied", method, id });
      const err = new Error("Codex metadata-only discovery does not support server requests");
      err.code = -32601;
      throw err;
    }
    this._record({ type: "server_request", method, id, params });
    if (INTERACTION_METHODS.has(method) && typeof this.onInteractionRequest === "function") {
      const request = { id, threadId: params && params.threadId,
        turnId: (params && params.turnId) || (this._isCurrentThread(params) && this.activeTurn && this.activeTurn.id) || null,
        blocking: true };
      this.pendingUserInputs.add(request);
      this._checkWaiters();
      try {
        const result = await this.onInteractionRequest({ method, params: params || {}, id });
        return interactionResponse(method, params || {}, result);
      } finally {
        this.pendingUserInputs.delete(request);
        this._checkWaiters();
      }
    }
    if (method === "item/tool/requestUserInput" && typeof this.onUserInput === "function") {
      const request = { id, threadId: params && params.threadId, turnId: params && params.turnId,
        blocking: !params || params.isBlocking !== false };
      this.pendingUserInputs.add(request);
      this._checkWaiters();
      try {
        const result = await this.onUserInput({ method, params: params || {}, id });
        if (!result || typeof result.answers !== "object" || result.answers === null || Array.isArray(result.answers)
          || Object.values(result.answers).some((value) => !value || !Array.isArray(value.answers)
            || value.answers.some((answer) => typeof answer !== "string"))) {
          const err = new Error("用户回答格式无效");
          err.code = -32602;
          throw err;
        }
        return { answers: result.answers };
      } finally {
        this.pendingUserInputs.delete(request);
        this._checkWaiters();
      }
    }
    if (APPROVAL_METHODS.has(method)) {
      if (typeof this.onApproval === "function") {
        const request = { id, threadId: params && params.threadId,
          turnId: (params && params.turnId) || (this._isCurrentThread(params) && this.activeTurn && this.activeTurn.id) || null,
          blocking: true };
        this.pendingUserInputs.add(request);
        this._checkWaiters();
        try {
          const decisions = this.getApprovalDecisions(method, params);
          const decisionRaw = await this.onApproval({
            method,
            params: params || {},
            id,
            itemIndex: this.itemIndex,
            activeTurn: this.activeTurn,
            decisions,
          });
          const decision = decisionRaw === "accept"
            || (decisionRaw === "acceptForSession" && decisions.includes("allow_session"))
            ? decisionRaw : "decline";
          const record = { method, id, decision, params, match: { source: "ui" } };
          this.approvals.push(record);
          this._record({ type: "approval_response", ...record });
          return { decision };
        } finally {
          this.pendingUserInputs.delete(request);
          this._checkWaiters();
        }
      }
      const expected = this.expectedApproval && this.activeTurn && !this.expectedApproval.turnId
        ? { ...this.expectedApproval, turnId: this.activeTurn.id }
        : this.expectedApproval;
      const matched = matchCodexApproval(params, expected, this.itemIndex);
      const decision = matched.decision;
      const record = { method, id, decision, params, match: matched };
      this.approvals.push(record);
      this._record({ type: "approval_response", ...record });
      return { decision };
    }
    this._record({ type: "server_request_unhandled", method, id });
    const err = new Error(`Unhandled Codex server request: ${method}`);
    err.code = -32601;
    throw err;
  }

  async initialize(timeoutMs = LIVE_LIMITS.handshakeTimeoutMs) {
    this.initializeResult = await this.client.request(
      "initialize",
      { clientInfo: CLIENT_INFO },
      timeoutMs
    );
    this.client.notify("initialized", {});
    return this.initializeResult;
  }

  async listModels({ limit = 100, includeHidden = false, maxPages = 10, timeoutMs } = {}) {
    if (!this.client) throw new Error("adapter not started");
    const data = [];
    let cursor;
    let complete = false;
    const timeout = timeoutMs || LIVE_LIMITS.handshakeTimeoutMs;
    for (let page = 0; page < maxPages; page += 1) {
      const params = { limit, includeHidden };
      if (cursor) params.cursor = cursor;
      const result = await this.client.request("model/list", params, timeout);
      // An invalid page cannot establish that a model is absent from this catalog.
      if (!Array.isArray(result?.data) || (result.nextCursor != null && typeof result.nextCursor !== "string")
        || !result.data.every(row => isRecord(row) && typeof (row.model || row.id) === "string" && (row.model || row.id).trim())) {
        throw Object.assign(new Error("Codex 返回的模型目录格式无效，请重新读取"), { code: "MODEL_LIST_INVALID" });
      }
      for (const row of result.data) if (includeHidden || row.hidden !== true) data.push(row);
      cursor = result.nextCursor;
      if (!cursor) {
        complete = true;
        break;
      }
    }
    this.modelCatalog = data;
    return { data, complete, nextCursor: cursor || null };
  }

  async accountRead(params, timeoutMs = 20000) {
    if (!this.client) throw new Error("adapter not started");
    return this.client.request("account/read", params || {}, timeoutMs);
  }

  async accountRateLimits(timeoutMs = 20000) {
    if (!this.client) throw new Error("adapter not started");
    return this.client.request("account/rateLimits/read", {}, timeoutMs);
  }

  async accountConsumeRateLimitResetCredit({ creditId = null, idempotencyKey } = {}, timeoutMs = 20000) {
    if (!this.client) throw new Error("adapter not started");
    const key = typeof idempotencyKey === "string" && idempotencyKey.trim()
      ? idempotencyKey.trim()
      : crypto.randomUUID();
    const params = { idempotencyKey: key };
    if (typeof creditId === "string" && creditId.trim()) params.creditId = creditId.trim();
    return this.client.request("account/rateLimitResetCredit/consume", params, timeoutMs);
  }

  async accountUsage(params, timeoutMs = 20000) {
    if (!this.client) throw new Error("adapter not started");
    return this.client.request("account/usage/read", params || {}, timeoutMs);
  }

  async _optionalRequest(method, params, timeoutMs = 20000) {
    if (!this.client) throw new Error("智能体尚未连接，请稍后再试");
    if (this.nativeCapabilities[method] === false) {
      const err = new Error(`当前 Codex 版本不支持 ${method}，请升级 CLI 后重新连接`);
      err.status = 501;
      err.code = -32601;
      err.capability = method;
      throw err;
    }
    try {
      const result = await this.client.request(method, params, timeoutMs);
      this.nativeCapabilities[method] = true;
      return result;
    } catch (err) {
      const code = (err && err.rpcError && err.rpcError.code) || (err && err.code);
      if (code === -32601) {
        this.nativeCapabilities[method] = false;
        err.status = 501;
        err.capability = method;
        err.message = `当前 Codex 版本不支持 ${method}，请升级 CLI 后重新连接`;
      }
      throw err;
    }
  }

  skillsList(params = {}, timeoutMs = 20000) {
    return this._optionalRequest("skills/list", params, timeoutMs);
  }

  threadArchive(params, timeoutMs = 20000) { return this._optionalRequest("thread/archive", params, timeoutMs); }
  threadUnarchive(params, timeoutMs = 20000) { return this._optionalRequest("thread/unarchive", params, timeoutMs); }
  threadDelete(params, timeoutMs = 20000) { return this._optionalRequest("thread/delete", params, timeoutMs); }
  threadRead(params, timeoutMs = 20000) { return this._optionalRequest("thread/read", params, timeoutMs); }

  mcpServerStatusList(params = {}, timeoutMs = 20000) {
    return this._optionalRequest("mcpServerStatus/list", params, timeoutMs);
  }

  mcpServerToolCall(params, timeoutMs = LIVE_LIMITS.turnTimeoutMs) {
    if (!params || !params.threadId || !params.server || !params.tool) {
      const err = new Error("MCP 工具调用需要明确的线程、服务器和工具");
      err.status = 400;
      return Promise.reject(err);
    }
    return this._optionalRequest("mcpServer/tool/call", params, timeoutMs);
  }

  reloadMcpConfig(timeoutMs = 20000) {
    // App-server declares Option<()>; omit params instead of sending an object.
    return this._optionalRequest("config/mcpServer/reload", undefined, timeoutMs);
  }

  setNativeWebSearchMode(mode) {
    if (mode === false) mode = "disabled";
    if (mode != null && !["disabled", "cached", "live"].includes(mode)) throw Object.assign(new Error("CODEX_WEB_SEARCH_MODE_INVALID"), { code: "CODEX_WEB_SEARCH_MODE_INVALID" });
    this.nativeWebSearchMode = mode || null;
  }

  _withNativeWebSearch(params) {
    const p = { ...(params || {}) };
    // Config overrides are thread-scoped RPC data, never CLI arguments or a
    // persistent edit of the user's Codex configuration. Explicit disable wins.
    if (this.nativeWebSearchMode && p.config?.web_search !== "disabled" && p.config?.web_search !== false) {
      p.config = { ...(p.config || {}), web_search: this.nativeWebSearchMode };
    } else if (p.config?.web_search === false) p.config = { ...p.config, web_search: "disabled" };
    return p;
  }

  async threadStart(params, timeoutMs = LIVE_LIMITS.handshakeTimeoutMs) {
    const p = this._withNativeWebSearch(params);
    if (p.model == null && this.preferredModel) p.model = this.preferredModel;
    if (p.sandbox == null && this.preferredSandbox) p.sandbox = this.preferredSandbox;
    this.startingThread = true;
    this.activeTurn = null;
    this.currentModel = null;
    this.currentEffort = null;
    this._threadModelId = null;
    let result;
    try {
      result = await this.client.request("thread/start", p, timeoutMs);
      this.currentThreadId = (result && result.thread && result.thread.id) || (result && result.threadId) || null;
    } finally {
      this.startingThread = false;
    }
    this._applyModelState(result, this.currentThreadId);
    if (result && result.thread) this._applyModelState(result.thread, this.currentThreadId);
    return result;
  }

  async threadResume(params, timeoutMs = LIVE_LIMITS.resumeTimeoutMs) {
    const p = this._withNativeWebSearch(params);
    this.currentThreadId = p.threadId || null;
    this.activeTurn = null;
    this.currentModel = null;
    this.currentEffort = null;
    this._threadModelId = null;
    if (p.model == null && this.preferredModel) p.model = this.preferredModel;
    if (p.sandbox == null && this.preferredSandbox) p.sandbox = this.preferredSandbox;
    const result = await this.client.request("thread/resume", p, timeoutMs);
    this._applyModelState(result, this.currentThreadId);
    if (result && result.thread) this._applyModelState(result.thread, this.currentThreadId);
    return result;
  }

  async turnStart(params, timeoutMs = LIVE_LIMITS.turnTimeoutMs, options) {
    return this.client.request("turn/start", params, timeoutMs, options);
  }

  async turnInterrupt(params, timeoutMs = 15000) {
    return this.client.request("turn/interrupt", params, timeoutMs);
  }

  async executeCommand({ name, nativeId, argument = "", timeoutMs = LIVE_LIMITS.turnTimeoutMs, onTurn }) {
    const failure = (code, message) => Object.assign(new Error(message), { code });
    if (!nativeId || nativeId !== this.currentThreadId || !this.client || this.compactionInFlight) throw failure("COMMAND_BINDING_CHANGED", "Codex 原生命令会话未精确绑定或已有命令运行");
    if (name === "goal") {
      if (!validCommandArgument(argument, true)) throw failure("COMMAND_INVALID", "目标最多 4000 个字符，可包含换行和制表符");
      const objective = argument.trim();
      const method = objective ? "thread/goal/set" : "thread/goal/get";
      const params = objective ? { threadId: nativeId, objective, origin: "user" } : { threadId: nativeId };
      let response;
      try {
        response = await this._optionalRequest(method, params, timeoutMs > 0 ? Math.min(timeoutMs, 30000) : 30000);
      } catch (err) {
        if ((err.rpcError?.code ?? err.code) === -32601) throw Object.assign(failure("COMMAND_UNSUPPORTED", err.message), { errorInfo: { executionEnded: true } });
        throw err;
      }
      if (!objective && response?.goal === null) return { status: "completed", confirmed: true, text: "当前 Codex 线程尚未设置目标" };
      const goal = response?.goal;
      const statuses = { active: "进行中", paused: "已暂停", blocked: "受阻", usageLimited: "用量受限", budgetLimited: "预算受限", complete: "已完成" };
      if (goal?.threadId !== nativeId || typeof goal.objective !== "string" || !goal.objective.trim()
        || (objective && goal.objective !== objective) || !Object.hasOwn(statuses, goal.status)) {
        throw failure("COMMAND_UNCONFIRMED", "Codex 返回的目标与当前线程或请求不符，请用 /goal 重新查询");
      }
      return { status: "completed", confirmed: true, text: "当前目标（" + statuses[goal.status] + "）\n" + goal.objective };
    }
    if (name !== "compact" || this.nativeCapabilities.compact === false) throw failure("COMMAND_UNSUPPORTED", "此 Codex 版本不支持此原生命令");
    const before = this._eventCursor();
    let finish, timer;
    const pending = new Promise((resolve, reject) => {
      let settled = false;
      finish = (err, value) => { if (settled) return; settled = true; clearTimeout(timer); this.waiters.delete(check); err ? reject(err) : resolve(value); };
      const check = () => {
        const records = this._eventsSince(before).map(rpcParts).filter(row => row.params?.threadId === nativeId);
        const started = records.filter(row => row.method === "item/started" && row.params.item?.type === "contextCompaction" && row.params.turnId && row.params.item.id);
        const identities = new Set(started.map(row => row.params.turnId + ":" + row.params.item.id));
        if (identities.size > 1) return finish(failure("COMMAND_UNCONFIRMED", "压缩事件身份冲突"));
        if (started.length) {
          const source = started[0].params, turnId = source.turnId;
          if (this.compactionInFlight) this.compactionInFlight.turnId = turnId;
          onTurn?.({ nativeId, turnId });
          const terminal = records.find(row => row.method === "turn/completed" && row.params.turn?.id === turnId);
          if (terminal && ["failed", "interrupted"].includes(terminal.params.turn.status)) return finish(null, { status: terminal.params.turn.status, confirmed: true });
          const itemDone = records.some(row => row.method === "item/completed" && row.params.turnId === turnId && row.params.item?.id === source.item.id && row.params.item?.type === "contextCompaction");
          if (itemDone && terminal?.params.turn.status === "completed") return finish(null, { status: "completed", confirmed: true, turnId });
        }
        if (this.client.closed) finish(failure("COMMAND_UNCONFIRMED", "Codex 连接已断开，压缩结果未确认"));
      };
      this.waiters.add(check);
      if (timeoutMs > 0) timer = setTimeout(() => finish(failure("COMMAND_UNCONFIRMED", "等待原生压缩终态超时")), timeoutMs);
    });
    // Attach rejection handling before the RPC: fast notifications may precede
    // the empty acknowledgement; that acknowledgement alone is never success.
    const observed = pending.then(value => ({ value }), err => ({ err }));
    this.compactionInFlight = { threadId: nativeId };
    try {
      await this.client.request("thread/compact/start", { threadId: nativeId }, timeoutMs > 0 ? Math.min(timeoutMs, 30000) : 30000);
      this.nativeCapabilities.compact = true;
      this._checkWaiters();
      const result = await observed;
      if (result.err) throw result.err;
      return result.value;
    } catch (err) {
      finish(err); await observed;
      const rpcCode = err?.rpcError?.code;
      const observedNativeStart = this._eventsSince(before).map(rpcParts).some(row => row.params?.threadId === nativeId
        && (["turn/started", "turn/completed"].includes(row.method)
          || ["item/started", "item/completed"].includes(row.method) && row.params.item?.type === "contextCompaction"));
      // These protocol validation failures reject the request before dispatch.
      // Internal errors, transport failures and contradictory start evidence
      // cannot prove that the native compaction did not run.
      if (!observedNativeStart && [-32600, -32601, -32602].includes(rpcCode)) {
        err.errorInfo = { ...normalizeErrorInfo(err), category: "invalid_request", retryable: false, executionEnded: true };
        if (rpcCode === -32601) {
          this.nativeCapabilities.compact = false;
          throw Object.assign(failure("COMMAND_UNSUPPORTED", "此 Codex 版本不支持 thread/compact/start"), { errorInfo: err.errorInfo });
        }
      } else if (observedNativeStart) err.errorInfo = { ...normalizeErrorInfo(err), executionEnded: null };
      throw err;
    } finally { this.compactionInFlight = null; }
  }

  async turnSteer(params, timeoutMs = 15000) {
    if (this.compactionInFlight) throw Object.assign(new Error("原生压缩期间不能插话"), { code: "COMMAND_STEER_UNSUPPORTED", fallback: "queue" });
    if (!this.canSteer) {
      const err = new Error("这个智能体不支持运行中插话");
      err.status = 409;
      err.fallback = "queue";
      throw err;
    }
    if (!this.client) throw new Error("智能体尚未连接，请稍后再试");
    if (!params || typeof params.threadId !== "string" || !params.threadId
      || typeof params.expectedTurnId !== "string" || !params.expectedTurnId
      || !Array.isArray(params.input) || !params.input.length) {
      const err = new Error("运行中插话需要会话 ID、正在执行的轮次 ID 和输入内容");
      err.status = 400;
      throw err;
    }
    try {
      return await this.client.request("turn/steer", params, timeoutMs);
    } catch (err) {
      const code = (err && err.rpcError && err.rpcError.code) || (err && err.code);
      if (code === -32601) {
        this.canSteer = false;
        err.message = "这个智能体不支持运行中插话";
        err.status = 409;
        err.fallback = "queue";
      }
      throw err;
    }
  }

  waitForTurnCompleted(timeoutMs, sinceIndex, scope) {
    return new Promise((resolve, reject) => {
      let timer = null;
      let remaining = timeoutMs;
      let runningSince = null;
      let settled = false;
      let cursor = Math.max(0, Number.isInteger(sinceIndex) ? sinceIndex : 0);
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.waiters.delete(check);
        if (error) reject(error);
        else resolve(value);
      };
      const check = () => {
        if (settled) return;
        clearTimeout(timer);
        timer = null;
        const now = performance.now();
        if (runningSince !== null) remaining -= Math.max(0, now - runningSince);
        runningSince = null;
        const total = this._eventCursor();
        if (cursor < this.eventOffset) cursor = this.eventOffset;
        for (; cursor < total; cursor += 1) {
          const ev = this.events[cursor - this.eventOffset];
          if (isTurnCompleted(ev, scope)) {
            const { params } = rpcParts(ev);
            const rawTurn = params.turn && typeof params.turn === "object" ? { ...params.turn } : { ...params };
            if (params.errorInfo && !rawTurn.errorInfo) rawTurn.errorInfo = params.errorInfo;
            if (params.error && !rawTurn.error) rawTurn.error = params.error;
            finish(null, rawTurn);
            return;
          }
        }
        if (this.client && this.client.closed) {
          finish(Object.assign(new Error("Codex 连接已断开，执行结果尚未确认；请检查已产生的改动后再继续"), { errorInfo: { category: "transport", executionEnded: null } }));
          return;
        }
        // Only time spent running the agent counts toward its turn deadline.
        // Human latency is excluded for blocking interactions in this exact turn;
        // unrelated or nonblocking requests cannot keep a dead task alive.
        const waitingForUser = scope && scope.threadId && scope.turnId
          && [...this.pendingUserInputs].some((request) => request.blocking
            && request.threadId === scope.threadId && request.turnId === scope.turnId);
        if (waitingForUser) return;
        if (timeoutMs === 0) return;
        if (remaining <= 0) {
          finish(Object.assign(new Error("timed out waiting for turn/completed"), { code: "REQUEST_TIMEOUT", errorInfo: { category: "timeout", executionEnded: null } }));
          return;
        }
        runningSince = now;
        timer = setTimeout(check, remaining);
      };
      this.waiters.add(check);
      check();
    });
  }

  waitForFirstStream(timeoutMs, sinceIndex, scope) {
    const started = Date.now();
    let cursor = Math.max(0, Number.isInteger(sinceIndex) ? sinceIndex : 0);
    return new Promise((resolve) => {
      const check = () => {
        const total = this._eventCursor();
        if (cursor < this.eventOffset) cursor = this.eventOffset;
        if (cursor < total) {
          const added = this.events.slice(cursor - this.eventOffset, total - this.eventOffset);
          cursor = total;
          if (hasRealStreaming(added, scope)) {
            resolve(true);
            return;
          }
        }
        if ((this.client && this.client.closed) || Date.now() - started > timeoutMs) {
          resolve(false);
          return;
        }
        setTimeout(check, 40);
      };
      check();
    });
  }

  async runTurn({ threadId, text, input, timeoutMs, summary, model, effort, attemptId }) {
    if (this.executionUnconfirmed) throw Object.assign(new Error("原生执行结果尚未确认，不能派发重叠回合"), { errorInfo: normalizeErrorInfo(null, { executionEnded: null }) });
    const attemptToken = {};
    this.activeAttemptToken = attemptToken;
    this.activeAttemptId = attemptId;
    this.currentThreadId = threadId;
    this.activeTurn = null;
    this._lateCompletedTurnId = null;
    this._trimEvents(Math.min(64, this.maxRetainedEvents));
    this.awaitingTurnStartAck = true;
    this._inFlightTurn = true;
    const before = this._eventCursor();
    const approvalsBefore = this.approvals.length;
    let confirmedModel = null;
    let confirmedEffort = null;
    const payload = Array.isArray(input) && input.length ? input : [{ type: "text", text }];
    const params = { threadId, input: payload };
    if (summary) params.summary = summary;
    const useModel = model != null && model !== "" ? model : this.preferredModel;
    const useEffort = effort != null && effort !== "" ? effort : this.preferredEffort;
    if (useModel) params.model = useModel;
    if (useEffort) params.effort = useEffort;
    this.executionUnconfirmed = true;
    try {
    let start;
    try { start = await this.turnStart(params, 30000, { onLateResponse: response => {
      if (this.activeAttemptToken !== attemptToken) return;
      if (response.error) {
        this.executionUnconfirmed = false;
        this.awaitingTurnStartAck = false;
        this.activeTurn = null;
        this._record({ type: "native_terminal", params: { threadId, attemptId }, outcome: {
          status: "failed", failed: true, executionEnded: true,
          error: redactString(response.error.message || "原生请求被拒绝"),
          errorInfo: normalizeErrorInfo(response.error.data?.errorInfo, { executionEnded: true }),
        } });
        return;
      }
      const lateTurn = response.result && (response.result.turn || response.result);
      if (lateTurn && lateTurn.id) {
        this.awaitingTurnStartAck = false;
        this.activeTurn = lateTurn;
        this._record({ type: "notification", method: "turn/started", params: { threadId, turn: lateTurn, attemptId } });
      }
    } }); } catch (error) {
      // An explicit rejection of turn/start proves it did not start. Transport
      // and wait failures cannot prove that the server rejected the request.
      if (error.rpcError && this.activeAttemptToken === attemptToken) this.executionUnconfirmed = false;
      error.errorInfo = normalizeErrorInfo(error.rpcError?.data?.errorInfo || error, { executionEnded: error.rpcError ? true : null });
      throw error;
    }
    this.awaitingTurnStartAck = false;
    const turn = (start && start.turn) || start || {};
    const turnId = turn.id;
    this._applyModelState(turn);
    if (start && start !== turn) this._applyModelState(start);
    if (turnId) this.activeTurn = turn;
    if (turnId) this._record({ type: "notification", method: "turn/started", params: { threadId, turn, attemptId } });
    if (this.expectedApproval && turnId) {
      this.expectedApproval = { ...this.expectedApproval, turnId, threadId: threadId || this.expectedApproval.threadId };
    }
    const scope = { threadId, turnId };
    let completed = null;
    let waitError = null;
    let errorInfo = null;
    try {
      completed = await this.waitForTurnCompleted(timeoutMs ?? LIVE_LIMITS.turnTimeoutMs, before, scope);
    } catch (err) {
      waitError = redactString(String(err.message || err));
      errorInfo = normalizeErrorInfo(err, { category: err.code === "REQUEST_TIMEOUT" ? "timeout" : "transport", executionEnded: null });
    }
    const newEvents = this._eventsSince(before);
    const status = (completed && completed.status) || null;
    const executionEnded = ["completed", "failed", "interrupted", "cancelled", "cancel"].includes(status);
    if (this.activeAttemptToken === attemptToken) {
      this.executionUnconfirmed = !executionEnded;
      if (executionEnded) this.activeTurn = null;
    }
    const rawCompletedErr = completed && (typeof completed.error === "string"
      ? completed.error
      : completed.error?.message || completed.errorMessage || null);
    const completedErrorText = rawCompletedErr ? redactString(String(rawCompletedErr)) : null;
    if (completed && completedErrorText) {
      completed = {
        ...completed,
        error: typeof completed.error === "object" && completed.error !== null
          ? { ...completed.error, message: completedErrorText }
          : { message: completedErrorText },
      };
    }
    const rawErrorInfo = completed?.errorInfo || completed?.error?.errorInfo || completed?.error?.codexErrorInfo
      || (status === "failed" && (completed?.error || completedErrorText) ? (completed.error || { message: completedErrorText }) : null);
    if (rawErrorInfo) errorInfo = normalizeErrorInfo(rawErrorInfo, { executionEnded: executionEnded ? true : null });
    const finalAnswer = extractFinalAgentAnswer(newEvents, scope);
    const { text: finalText, ...answer } = finalAnswer;
    const answerError = status === "completed" && answer.issue ? { code: answer.issue,
      message: answer.issue === "CODEX_FINAL_ANSWER_CONFLICT"
        ? "Codex 最终回复存在冲突，不能将其视为已确认成果"
        : "Codex 已结束，但没有收到声明为 final_answer 的完整最终回复" } : null;
    this._applyModelState(completed, threadId);
    const confirmed = this._confirmedFromTurnWindow(newEvents, scope, start, completed);
    const sameCI = (a, b) => Boolean(a && b && String(a).trim().toLowerCase() === String(b).trim().toLowerCase());
    const threadBound = Boolean(threadId && this._threadModelId === threadId);
    const needModelRead = !confirmed.model && (!threadBound || !this.currentModel || (useModel && !sameCI(this.currentModel, useModel)));
    const needEffortRead = !confirmed.effort && (!threadBound || !this.currentEffort || (useEffort && !sameCI(this.currentEffort, useEffort)));
    // Codex Turn schema omits model/effort; when thread/start state is missing or
    // turn/start overrode model/effort, read the engine's authoritative thread state.
    if ((needModelRead || needEffortRead) && executionEnded && threadId && (!this.fake || this.reconcileThreadModelOnTurnEnd === true)
      && this.client && !this.client.closed && this.nativeCapabilities["thread/read"] !== false) {
      try {
        const readRes = await this.threadRead({ threadId }, 3000);
        const readThread = readRes && (readRes.thread || readRes);
        if (readThread && (!readThread.id || readThread.id === threadId)) {
          this._applyModelState(readThread, threadId);
          this._mergeConfirmed(confirmed, readThread);
        }
      } catch (_) {}
    }
    if (!confirmed.model && this.currentModel && this._threadModelId === threadId
      && (!useModel || sameCI(this.currentModel, useModel))) {
      confirmed.model = this.currentModel;
    }
    if (!confirmed.effort && this.currentEffort && this._threadModelId === threadId
      && (!useEffort || sameCI(this.currentEffort, useEffort))) {
      confirmed.effort = this.currentEffort;
    }
    confirmedModel = confirmed.model;
    confirmedEffort = confirmed.effort;
    const result = {
      start,
      turnId,
      threadId,
      completed,
      waitError,
      ...(completedErrorText && !waitError ? { error: completedErrorText } : {}),
      executionEnded: executionEnded ? true : null,
      ...(errorInfo ? { errorInfo } : {}),
      failed: Boolean(waitError) || status === "failed" || Boolean(answerError),
      status,
      text: finalText,
      displayText: assembleAgentText(newEvents, scope),
      answer,
      answerError,
      streamed: hasRealStreaming(newEvents, scope),
      events: newEvents,
      approvals: this.approvals.slice(approvalsBefore),
      currentModel: this.currentModel,
      currentEffort: this.currentEffort,
      confirmedModel,
      confirmedEffort,
    };
    return result;
    } finally {
      if (this.activeAttemptToken === attemptToken) {
        this.awaitingTurnStartAck = false;
        this._inFlightTurn = false;
        this._trimEvents(this.maxRetainedEvents);
      }
    }
  }

  confirmExecutionEnded({ threadId, turnId, attemptId }) {
    if (threadId !== this.currentThreadId || attemptId !== this.activeAttemptId || !turnId) return false;
    if (this.activeTurn && this.activeTurn.id !== turnId) return false;
    if (!this.activeTurn && this._lateCompletedTurnId && this._lateCompletedTurnId !== turnId) return false;
    this.executionUnconfirmed = false;
    if (!this._inFlightTurn && this.waiters.size === 0) {
      if (this.activeTurn && this.activeTurn.id === turnId) {
        this._lateCompletedTurnId = turnId;
        this.activeTurn = null;
      }
      this.awaitingTurnStartAck = false;
      this._trimEvents(this.maxRetainedEvents);
    }
    return true;
  }

  hasStreamingEvidence(scope) {
    return hasRealStreaming(this.events, scope);
  }

  async close() {
    this.lastClose = this.client
      ? await this.client.close()
      : { closeRequested: false, exited: true, processExitConfirmed: false };
    return this.lastClose;
  }
}

module.exports = { CodexAppServerAdapter, APPROVAL_METHODS };
