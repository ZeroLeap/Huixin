"use strict";

const fs = require("fs");
const { JsonRpcStdioClient } = require("../lib/jsonrpc-stdio");
const { CLIENT_INFO, LIVE_LIMITS } = require("../lib/constants");
const { assertInsideAuthorized } = require("../lib/paths");
const { permissionOutcome, matchGrokPermission, ALLOW_ONCE, acpApprovalDecisions } = require("../lib/approval");
const { assembleGrokText, hasRealStreaming } = require("../lib/grok-events");
const { createTerminalManager } = require("../../app/lib/terminal");
const { normalizeErrorInfo } = require("../lib/error-info");
const { redactString } = require("../lib/redact");
const { selectAcpCommands } = require("../lib/acp-command-names");

function findConfigOption(list, predicate) {
  for (const o of list || []) {
    if (!o) continue;
    if (predicate(o)) return o;
    if (Array.isArray(o.options) && (o.category === "group" || o.type === "group")) {
      const nested = findConfigOption(o.options, predicate);
      if (nested) return nested;
    }
  }
  return null;
}

function isModelOption(o) {
  if (!o) return false;
  const cat = String(o.category || "").toLowerCase();
  const id = String(o.id || "").toLowerCase();
  const name = String(o.name || "").toLowerCase();
  return cat === "model" || id === "model" || id === "modelid" || name === "model";
}

function isEffortOption(o) {
  if (!o) return false;
  const cat = String(o.category || "").toLowerCase();
  const id = String(o.id || "").toLowerCase();
  const name = String(o.name || "").toLowerCase();
  return cat === "thought_level" || cat === "effort" || cat === "reasoning" || id === "effort" || name === "effort"
    || /reasoning[_-]?effort/.test(id);
}

function configValueId(value) {
  return typeof value === "string" ? value
    : value && typeof value === "object" && typeof value.value === "string" ? value.value : null;
}

function configChoiceIds(options, depth = 0) {
  if (!Array.isArray(options) || depth > 8) return [];
  return options.flatMap(option => {
    if (!option || typeof option !== "object") return [];
    if (Array.isArray(option.options)) return configChoiceIds(option.options, depth + 1);
    const id = configValueId(option.value);
    return id ? [id] : [];
  });
}

function splitCompositeModelEffort(modelId) {
  const m = String(modelId || "").trim().match(/^(.*)-(minimal|low|medium|high|xhigh|max)$/i);
  if (!m || !m[1]) return null;
  return { family: m[1], effort: m[2].toLowerCase() };
}

function onlyPlaceholderModels(ids) {
  if (!ids || !ids.size) return false;
  for (const id of ids) {
    if (!/^MODEL_PLACEHOLDER_/i.test(String(id))) return false;
  }
  return true;
}

function methodNotFound(err) {
  const code = (err && err.rpcError && err.rpcError.code) || (err && err.code);
  if (code === -32601) return true;
  return /method not found|not implemented|unsupported/i.test(String(err && err.message || ""));
}

const GROK_ELICIT = "x.ai/mcp/elicit";
const GROK_ELICIT_COMPLETE = "x.ai/mcp/elicit_complete";
const { readSessionMcpCatalog } = require("../lib/acp-mcp-catalog");

// A resumed native session can outlive its adapter. Don't reuse acp_turn_1
// for a different reply when reconnecting or switching runtimes.
let nativePromptSeq = Date.now() * 1000;

// agy acp 1.5.32 acknowledges a second session/prompt by returning end_turn
// for the displaced RPC. The replacement owns the remaining session/update
// stream and the terminal result. There is no separate steer RPC or ACK.
class AntigravityPrompt {
  constructor(client, sessionId, turnId, timeoutMs, options) {
    this.client = client;
    this.sessionId = sessionId;
    this.turnId = turnId;
    this.timeoutMs = timeoutMs;
    this.options = options;
    this.completion = Promise.withResolvers();
  }

  send(prompt, ack) {
    const request = { ack, sent: false };
    if (ack) this.pending = request;
    else this.active = request;
    const onResult = result => {
      // Process any explicit refusal in the same I/O batch before inferring
      // acceptance from the previous end_turn, including late responses.
      if (request === this.active && this.pending && !this.closed) {
        request.settling = true;
        setImmediate(() => this.settle(request, result));
      } else this.settle(request, result);
    };
    const options = {
      ...this.options,
      onSent: () => {
        request.sent = true;
        if (!ack) this.options.onSent?.();
      },
      onLateResponse: response => response.error
        ? this.settle(request, null, { rpcError: response.error }) : onResult(response.result),
    };
    let rpc;
    try {
      rpc = this.client.request("session/prompt", { sessionId: this.sessionId, prompt }, this.timeoutMs, options);
    } catch (error) {
      this.settle(request, null, error);
      return;
    }
    Promise.resolve(rpc).then(onResult, error => this.settle(request, null, error));
  }

  settle(request, result, error) {
    const reason = result?.stopReason || result?.stop_reason;
    const terminal = reason || error?.rpcError;
    if (request === this.pending) {
      if (error?.rpcError || (error && !request.sent && this.client instanceof JsonRpcStdioClient)) {
        // Explicit rejection or pre-write failure leaves the original RPC live.
        this.pending = null;
        request.ack.reject(Object.assign(error, { steerRejected: true }));
        const prior = this.active.unconfirmed;
        if (prior) this.settle(this.active, prior.result, prior.error);
        return;
      }
      // A timeout is not proof of handoff. Keep both identities for late
      // replies until the new RPC succeeds or the old one actually ends.
      if (terminal) {
        this.active = request;
        this.pending = null;
      }
    } else if (request !== this.active) return;

    if (request === this.active && this.pending) {
      if (!terminal) {
        // If the replacement is refused, a local timeout of the original
        // must still retain the slot until its own late terminal arrives.
        request.unconfirmed = { result, error };
        return;
      }
      this.active = this.pending;
      this.pending = null;
      if (reason === "end_turn" && !this.stopping) this.active.ack.resolve({ turnId: this.turnId });
      return;
    }
    if (this.closed) {
      if (terminal) this.options.onLateResponse({ result, error: error?.rpcError });
      return;
    }
    this.closed = true;
    if (reason && !this.stopping) request.ack?.resolve({ turnId: this.turnId });
    else request.ack?.reject(error || new Error("Antigravity 未确认接收补充消息"));
    if (error) this.completion.reject(error);
    else this.completion.resolve(result);
  }

  async steer(prompt, timeoutMs) {
    if (this.closed || this.stopping || this.pending || this.active.settling || this.client.closed) {
      throw Object.assign(new Error("原生轮次已关闭或正在接收上一条补充"), { steerRejected: true });
    }
    const ack = Promise.withResolvers();
    // Limit only the wait for handoff. Never resend or free the session on
    // timeout: the new RPC may already be running.
    const timer = setTimeout(() => ack.reject(new Error("Antigravity 补充消息回执超时，请核对原轮次")), timeoutMs);
    try {
      this.send(prompt, ack);
      return await ack.promise;
    } finally {
      clearTimeout(timer);
    }
  }
}

// grok 1.0.44 stores the unprefixed constant and prefixes "_" when it sends the
// ACP reverse request. Relay and recorded elicit events keep the canonical name.
function canonicalGrokMethod(method) {
  if (method === GROK_ELICIT || method === `_${GROK_ELICIT}`) return GROK_ELICIT;
  if (method === GROK_ELICIT_COMPLETE || method === `_${GROK_ELICIT_COMPLETE}`) return GROK_ELICIT_COMPLETE;
  return method;
}

class GrokAcpAdapter {
  constructor(options) {
    this.command = options.command;
    this.cwd = options.cwd;
    this.projectRoot = options.projectRoot || options.cwd;
    this.permissionMode = options.permissionMode || "default";
    this.onEvent = options.onEvent || (() => {});
    this.onPermission = options.onPermission || null;
    this.onUserInput = typeof options.onUserInput === "function" ? options.onUserInput : undefined;
    this.onInteractionRequest = options.onInteractionRequest || null;
    this._promptSeq = 0;
    this.permissionKind = options.permissionKind || ALLOW_ONCE;
    this.expectedPermission = options.expectedPermission || null;
    this.argsOverride = Array.isArray(options.args) ? options.args.slice() : null;
    this.env = options.env || process.env;
    this.authPreference = options.authPreference === "generic" ? "generic" : "grok";
    this.executionMode = options.executionMode || null;
    this.metadataOnly = options.metadataOnly === true;
    this.preferredModel = options.model || null;
    this.preferredEffort = options.effort || null;
    this.onModelMetadata = typeof options.onModelMetadata === "function" ? options.onModelMetadata : null;
    if (options.fsWriteMode) {
      this.fsWriteMode = options.fsWriteMode;
    } else if (options.executionMode === "read-only") {
      this.fsWriteMode = "deny";
    } else if (options.executionMode === "project" || options.executionMode === "full") {
      this.fsWriteMode = "allow-in-project";
    } else {
      this.fsWriteMode = "allow-in-project";
    }
    if (options.executionMode === "full" && !options.permissionMode) {
      this.permissionMode = "bypassPermissions";
    }
    if (options.terminalEnabled != null) {
      this.terminalEnabled = Boolean(options.terminalEnabled);
    } else {
      this.terminalEnabled = options.executionMode === "project" || options.executionMode === "full";
    }
    if (this.metadataOnly) {
      this.fsWriteMode = "deny";
      this.terminalEnabled = false;
    }
    this.client = null;
    this.events = [];
    this.permissions = [];
    this.initializeResult = null;
    this.authResult = null;
    this.sessionId = null;
    this.availableCommands = null;
    this.mcpCatalogRevision = 0;
    this.sessionCwd = this.cwd || this.projectRoot || null;
    this.sessionMcpServers = [];
    this.promptInFlight = false;
    this.pendingHumanRequests = new Set();
    this.lastClose = null;
    this.fake = Boolean(options.fake);
    this.protocol = "acp";
    this.antigravityTransport = options.antigravityTransport || null;
    this.currentModel = null;
    this.currentEffort = null;
    this.models = null;
    this.configOptions = null;
    this.terminals = null;
    this.terminalCleanup = null;
    this._lastLoadMethod = null;
    this._modelStateSeq = 0;
    this._modelStateWaiters = new Set();
    this._commandCatalogWaiters = new Set();
    this.loadReplayQuietMs = Number.isFinite(options.loadReplayQuietMs) ? options.loadReplayQuietMs : 300;
    this.loadReplayMaxMs = Number.isFinite(options.loadReplayMaxMs) ? options.loadReplayMaxMs : 2500;
    this._modelSwitch = {
      setModel: false,
      configOption: null,
      effortOption: null,
      availableIds: new Set(),
      configOptionIds: new Set(),
    };
  }

  setPermissionKind(kind) {
    this.permissionKind = kind;
  }

  getApprovalDecisions(method, params) {
    return method === "session/request_permission"
      ? acpApprovalDecisions(params && params.options)
      : [];
  }

  setExpectedPermission(expected) {
    this.expectedPermission = expected;
  }

  setFsWriteMode(mode) {
    this.fsWriteMode = mode;
  }

  _record(event) {
    if (event && event.type === "notification" && typeof event.method === "string") {
      const method = canonicalGrokMethod(event.method);
      if (/^_?x\.ai\/mcp\/(?:servers_updated|tools_changed|server_status)$/.test(method)) {
        const sessionId = event.params?.sessionId;
        if (sessionId && sessionId !== this.sessionId) return;
        this.mcpCatalogRevision++;
        // The global server notification contains stdio env and setup values.
        // Treat all directory pushes as invalidations and re-read by session ID.
        event = { type: "notification", method, params: sessionId ? { sessionId } : {} };
      }
      if (method !== event.method) event = { ...event, method };
    }
    if (this.sessionId) this._captureCommands(event, this.sessionId);
    if (event && (event.type === "transport_closed" || event.type === "process_exit")) {
      for (const wake of [...this._commandCatalogWaiters]) wake();
    }
    this.events.push({ ts: Date.now(), ...event });
    this.onEvent(event);
  }

  _captureCommands(event, nativeId) {
    const params = event?.params;
    if (event?.type !== "notification" || event.method !== "session/update" || params?.sessionId !== nativeId
      || params.update?.sessionUpdate !== "available_commands_update" || !Array.isArray(params.update.availableCommands)) return;
    this.commandModel = this.currentModel || null;
    this.commandEffort = this.currentEffort || null;
    this.availableCommands = selectAcpCommands(params.update.availableCommands).map(item => {
      const hint = typeof item.input?.hint === "string" ? item.input.hint.slice(0, 200) : "";
      return { name: item.name, description: typeof item.description === "string" ? item.description.slice(0, 500) : "",
        ...(item.input ? { input: { hint } } : {}) };
    });
    for (const wake of this._commandCatalogWaiters) wake();
  }

  _bindCommands(nativeId, beforeEvents) {
    // Commands may arrive before the response that confirms the session ID.
    this.availableCommands = null;
    for (let index = beforeEvents; index < this.events.length; index++) this._captureCommands(this.events[index], nativeId);
  }

  listCommands(nativeId) {
    if (this.antigravityTransport && (this.commandModel !== (this.currentModel || null) || this.commandEffort !== (this.currentEffort || null))) {
      this.availableCommands = null;
    }
    return nativeId && nativeId === this.sessionId ? this.availableCommands : null;
  }

  readSessionMcpCatalog(nativeId, engine) {
    return readSessionMcpCatalog(this, nativeId, engine);
  }

  async waitForCommandCatalog(nativeId, timeoutMs = 1200) {
    if (!nativeId || nativeId !== this.sessionId || this.listCommands(nativeId) != null || this.client?.closed) return;
    // available_commands_update may follow the session/new, session/resume or session/set_model response.
    await new Promise(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this._commandCatalogWaiters.delete(onUpdate);
        resolve();
      };
      const onUpdate = () => {
        if (this.listCommands(nativeId) != null || this.client?.closed || nativeId !== this.sessionId) finish();
      };
      const timer = setTimeout(finish, timeoutMs);
      this._commandCatalogWaiters.add(onUpdate);
      onUpdate();
    });
  }

  async refreshCommandCatalog(nativeId, { timeoutMs = 3500 } = {}) {
    if (!nativeId || nativeId !== this.sessionId || this.listCommands(nativeId) != null) return this.listCommands(nativeId);
    if (this.antigravityTransport !== "native-acp" || this.metadataOnly || this.promptInFlight
      || (this.client && this.client.closed) || !this._prefersSessionResume()) {
      return this.listCommands(nativeId);
    }
    const cwd = this.sessionCwd || this.cwd || this.projectRoot;
    if (!cwd) return this.listCommands(nativeId);
    const prevModel = this.currentModel || null;
    const prevEffort = this.currentEffort || null;
    const prevComposite = this.models?.currentModelId || null;
    await this._readBackSession(nativeId, cwd);
    const targetModel = this.preferredModel || prevComposite || prevModel;
    if (targetModel && !this.isModelActive(targetModel)) {
      await this.setModel({ sessionId: nativeId, model: targetModel });
    }
    const targetEffort = this.preferredEffort || prevEffort;
    if (targetEffort && this.currentEffort !== targetEffort && this._effortSwitchSupported()) {
      await this.setEffort({ sessionId: nativeId, effort: targetEffort });
    }
    await this.waitForCommandCatalog(nativeId, timeoutMs);
    return this.listCommands(nativeId);
  }

  async executeCommand({ name, nativeId, argument = "", attemptId, timeoutMs, onSent }) {
    if (this.metadataOnly) throw Object.assign(new Error("元数据预览会话不能执行命令"), { code: "COMMAND_UNSUPPORTED", executionEnded: true });
    if (!this.listCommands(nativeId)?.some(command => command.name === name)) {
      throw Object.assign(new Error("当前 ACP 会话没有声明此命令"), { code: "COMMAND_UNSUPPORTED", executionEnded: true });
    }
    if (typeof argument !== "string" || argument.length > 4000 || /[\x00-\x1f\x7f\u2028\u2029]/.test(argument)) {
      throw Object.assign(new Error("原生命令参数须为单行文本"), { code: "COMMAND_INVALID", executionEnded: true });
    }
    const turn = await this.sessionPrompt({ sessionId: nativeId, text: "/" + name + (argument ? " " + argument : ""), attemptId, onSent }, timeoutMs);
    return { acpTurn: turn };
  }

  argv() {
    if (this.argsOverride) return this.argsOverride;
    return [
      "--permission-mode",
      this.permissionMode,
      "--no-auto-update",
      "agent",
      "--no-leader",
      "stdio",
    ];
  }

  async start() {
    this.client = new JsonRpcStdioClient({
      name: "grok-acp",
      command: this.command || "grok",
      args: this.argv(),
      cwd: this.cwd,
      env: this.env,
      includeJsonrpc: true,
      fake: this.fake,
      onEvent: (e) => this._record(e),
      onNotification: async (method, params) => this._onNotification(method, params),
      onServerRequest: async (method, params, id) => this._onServerRequest(method, params, id),
    });
    this.client.start();
    if (this.terminalEnabled) {
      this.terminals = createTerminalManager({
        projectRoot: this.projectRoot || this.cwd,
        onEvent: (e) => this._record(e),
      });
    }
  }

  _onNotification(method, params) {
    method = canonicalGrokMethod(method);
    if (method === GROK_ELICIT_COMPLETE) {
      this._record({ type: "mcp_elicit_complete", sessionId: params && params.sessionId, elicitationId: params && params.elicitationId, serverName: params && params.serverName || null });
    }
    if (method !== "session/update") return;
    const update = params && params.update;
    if (!update) return;
    if (!this.sessionId || params.sessionId !== this.sessionId) return;
    const previousModel = this.currentModel;
    if (update.models) this._captureModelsObject(update.models);
    if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
      this.configOptions = update.configOptions;
      this._indexModelCapabilities();
      this._applyConfigValues(update.configOptions, true);
      this._modelStateSeq += 1;
      for (const wake of [...this._modelStateWaiters]) wake();
      this._publishModelMetadata("config_option_update");
    } else if (update.models) {
      if (previousModel !== this.currentModel) this.configOptions = null;
      this._indexModelCapabilities();
      this._modelStateSeq += 1;
      for (const wake of [...this._modelStateWaiters]) wake();
      this._publishModelMetadata("model_update");
    }
    if (this.antigravityTransport && (update.models || update.configOptions)) this.listCommands(this.sessionId);
  }

  _grokElicitWire(result) {
    if (!result || typeof result !== "object" || Array.isArray(result)) {
      const err = new Error("Grok MCP 表单回答格式无效");
      err.code = -32602;
      throw err;
    }
    if (result.outcome === "accept") {
      if (result.content != null && (!result.content || typeof result.content !== "object" || Array.isArray(result.content))) {
        const err = new Error("Grok MCP 表单内容必须是对象");
        err.code = -32602;
        throw err;
      }
      const extra = Object.keys(result).filter((key) => key !== "outcome" && key !== "content");
      if (extra.length) {
        const err = new Error("Grok MCP 表单回答含不支持的字段");
        err.code = -32602;
        throw err;
      }
      return result.content == null ? { outcome: "accept" } : { outcome: "accept", content: result.content };
    }
    if ((result.outcome === "decline" || result.outcome === "cancel") && Object.keys(result).length === 1) {
      return { outcome: result.outcome };
    }
    const err = new Error("Grok MCP 表单回答格式无效");
    err.code = -32602;
    throw err;
  }

  async _handleElicit(params, id) {
    const mode = params && params.mode;
    this._record({
      type: "server_request", method: GROK_ELICIT, id, mode: mode || null,
      serverName: params && params.serverName || null, toolCallId: params && params.toolCallId || null,
    });
    if (!params || params.sessionId !== this.sessionId || !this.sessionId) {
      const err = new Error("MCP elicitation session does not match the active Grok session");
      err.code = -32602;
      throw err;
    }
    if (typeof this.onInteractionRequest !== "function") {
      this._record({ type: "mcp_elicit_unhandled", id, mode: mode || null });
      return { outcome: "cancel" };
    }
    const result = await this.onInteractionRequest({ origin: "grok", method: GROK_ELICIT, id, params });
    const wire = this._grokElicitWire(result);
    this._record({ type: "mcp_elicit_response", id, outcome: wire.outcome, mode: mode || null, serverName: params.serverName || null });
    return wire;
  }

  async _handleUserInput(params, id) {
    this._record({ type: "server_request", method: "mh/request_user_input", id, itemId: params && params.itemId || null });
    if (!params || params.sessionId !== this.sessionId || !this.sessionId) {
      const err = new Error("User input session does not match the active ACP session");
      err.code = -32602;
      throw err;
    }
    if (typeof this.onUserInput !== "function" || !this.promptToken || !this.promptToken.id) {
      return { answers: {} };
    }
    const result = await this.onUserInput({
      method: "item/tool/requestUserInput",
      id,
      params: {
        threadId: this.sessionId,
        turnId: this.promptToken.id,
        itemId: String(params.itemId || `acp_ui_${id}`),
        questions: params.questions,
        isBlocking: params.isBlocking !== false,
      },
    });
    return { answers: result && result.answers && typeof result.answers === "object" ? result.answers : {} };
  }

  async _onServerRequest(method, params, id) {
    method = canonicalGrokMethod(method);
    // Catalog discovery must never service project/tool/interaction requests,
    // even when a server ignores the capabilities we advertised.
    if (this.metadataOnly) {
      this._record({ type: "metadata_request_denied", method, id });
      const err = new Error("ACP metadata-only discovery does not support server requests");
      err.code = -32601;
      throw err;
    }
    if (method === GROK_ELICIT) return this._withHumanRequest(params, () => this._handleElicit(params, id));
    if (method === "elicitation/create" && this.antigravityTransport === "native-acp") {
      if (params?.mode !== "form" || !this.sessionId || params.sessionId !== this.sessionId || !this.promptToken || !this.onInteractionRequest) {
        return { action: "cancel" };
      }
      return this._withHumanRequest(params, () => this.onInteractionRequest({
        origin: "antigravity", method, id, turnId: this.promptToken.id, params,
      }));
    }
    if (method === "mh/request_user_input") return this._withHumanRequest(params, () => this._handleUserInput(params, id));
    this._record({ type: "server_request", method, id, params });
    if (method === "session/request_permission") {
      return this._withHumanRequest(params, () => this._handlePermission(params, id));
    }
    if (method === "fs/read_text_file") return this._fsRead(params);
    if (method === "fs/write_text_file") return this._fsWrite(params);
    if (method.startsWith("terminal/")) return this._handleTerminal(method, params);
    const err = new Error(`Unhandled ACP server request: ${method}`);
    err.code = -32601;
    throw err;
  }

  async _withHumanRequest(params, handle) {
    const request = { sessionId: params && params.sessionId, promptToken: this.promptToken };
    this.pendingHumanRequests.add(request);
    this.client.refreshRequestTimeouts();
    try { return await handle(); }
    finally {
      this.pendingHumanRequests.delete(request);
      this.client.refreshRequestTimeouts();
    }
  }

  async _handleTerminal(method, params) {
    if (!this.terminalEnabled || !this.terminals) {
      const err = new Error("terminal capability not advertised; refusing");
      err.code = -32601;
      throw err;
    }
    const name = method.slice("terminal/".length);
    if (name === "create") return this.terminals.create(params || {});
    if (name === "output") return this.terminals.output(params || {});
    if (name === "wait_for_exit") return this.terminals.waitForExit(params || {});
    if (name === "kill") return this.terminals.kill(params || {});
    if (name === "release") return this.terminals.release(params || {});
    const err = new Error(`Unhandled ACP server request: ${method}`);
    err.code = -32601;
    throw err;
  }

  async _handlePermission(params, id) {
    if (typeof this.onPermission === "function") {
      const result = await this.onPermission({
        params: params || {},
        id,
        options: (params && params.options) || [],
        decisions: this.getApprovalDecisions("session/request_permission", params),
      });
      const outcome = (result && result.outcome) || { outcome: "cancelled" };
      const record = {
        id,
        kind: "ui",
        optionId: outcome.optionId || null,
        outcome,
        params,
        match: { source: "ui" },
        bound: { ok: true },
      };
      this.permissions.push(record);
      this._record({ type: "permission_response", ...record });
      return { outcome };
    }
    const bound = matchGrokPermission(params, this.expectedPermission || {
      sessionId: this.sessionId,
      projectRoot: this.projectRoot,
    });
    const selected = permissionOutcome(this.permissionKind, (params && params.options) || []);
    if (!bound.ok) {
      selected.ok = false;
      selected.reason = bound.reason;
      selected.outcome = { outcome: "cancelled" };
    }
    const record = {
      id,
      kind: this.permissionKind,
      optionId: selected.option && selected.option.optionId,
      outcome: selected.outcome,
      params,
      match: selected,
      bound,
    };
    this.permissions.push(record);
    this._record({ type: "permission_response", ...record });
    return { outcome: selected.outcome };
  }

  _assertInside(filePath, create) {
    const check = assertInsideAuthorized(this.projectRoot, filePath, { create });
    if (!check.ok) {
      const err = new Error(`path outside test project: ${filePath} (${check.reason})`);
      err.code = -32602;
      throw err;
    }
    return check;
  }

  _fsRead(params) {
    const filePath = params.path;
    this._assertInside(filePath, false);
    if (!fs.existsSync(filePath)) {
      const err = new Error(`file not found: ${filePath}`);
      err.code = -32004;
      throw err;
    }
    let content = fs.readFileSync(filePath, "utf8");
    if (params.line || params.limit) {
      const lines = content.split(/\r?\n/);
      const start = Math.max((params.line || 1) - 1, 0);
      const slice = params.limit ? lines.slice(start, start + params.limit) : lines.slice(start);
      content = slice.join("\n");
    }
    return { content };
  }

  _fsWrite(params) {
    if (this.fsWriteMode === "deny") {
      const err = new Error("fs write disabled for this run mode");
      err.code = -32603;
      throw err;
    }
    const filePath = params.path;
    const checked = this._assertInside(filePath, true);
    const content = params.content == null ? "" : String(params.content);
    let expected = null;
    try { expected = fs.lstatSync(checked.realPath, { bigint: true }); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    const deny = message => { const error = new Error(message); error.code = -32602; throw error; };
    const same = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;
    // Never use "w": it truncates before the opened inode can be checked.
    // Resolve the authorized target, then exclusively create or open without
    // truncation. O_NOFOLLOW is supplemental (not available on Windows).
    const flags = fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0)
      | (expected ? 0 : fs.constants.O_CREAT | fs.constants.O_EXCL);
    const fd = fs.openSync(checked.realPath, flags, 0o666);
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      if (!opened.isFile() || opened.nlink !== 1n) deny("ACP fs write denied: hard links or non-regular files are not writable");
      if (expected && !same(expected, opened)) deny("ACP fs write denied: file identity changed while opening");
      const current = this._assertInside(filePath, false);
      const currentStat = fs.statSync(current.realPath, { bigint: true });
      if (!same(currentStat, opened) || currentStat.nlink !== 1n) deny("ACP fs write denied: file identity or links changed after opening");
      fs.writeFileSync(fd, content, "utf8");
      fs.ftruncateSync(fd, Buffer.byteLength(content, "utf8"));
    } finally {
      fs.closeSync(fd);
    }
    return {};
  }

  _modelEntry(modelId) {
    const models = this.models;
    const list = models && Array.isArray(models.availableModels) ? models.availableModels : [];
    const want = modelId == null ? null : String(modelId);
    for (const item of list) {
      if (!item) continue;
      const id = item.modelId || item.id || item.model;
      if (want && id && String(id) === want) return item;
    }
    return null;
  }

  _captureModelsObject(models) {
    if (!models || typeof models !== "object") return;
    this.models = models;
    const current = models.currentModelId || models.currentModel;
    if (typeof current === "string" && current && current !== this.currentModel) this.currentEffort = null;
    if (typeof current === "string" && current) this.currentModel = current;
    const entry = this._modelEntry(this.currentModel);
    const effort = (entry && entry._meta && entry._meta.reasoningEffort)
      || (models._meta && models._meta.reasoningEffort);
    if (typeof effort === "string" && effort) this.currentEffort = effort;
  }

  _indexModelCapabilities() {
    const configOption = findConfigOption(this.configOptions, isModelOption);
    this._modelSwitch = {
      setModel: false,
      configOption,
      effortOption: findConfigOption(this.configOptions, option => isEffortOption(option) && (!option.type || option.type === "select")),
      availableIds: new Set(),
      configOptionIds: new Set(configOption && Array.isArray(configOption.options) ? configChoiceIds(configOption.options) : []),
    };
    const models = this.models;
    if (models && typeof models === "object") {
      if (models.currentModelId != null || Array.isArray(models.availableModels)) {
        this._modelSwitch.setModel = true;
      }
      for (const item of models.availableModels || []) {
        const id = item && (item.modelId || item.id || item.model);
        if (id) this._modelSwitch.availableIds.add(String(id));
      }
    }
  }

  _applyConfigValues(list, overwrite) {
    const modelOpt = findConfigOption(list, isModelOption);
    const model = modelOpt && configValueId(modelOpt.currentValue);
    let updated = false;
    if (model !== null && model !== undefined && (overwrite || this.currentModel == null)) {
      if (this.currentModel !== model) this.currentEffort = null;
      this.currentModel = model;
      updated = true;
    }
    const effortOpt = findConfigOption(list, isEffortOption);
    const effort = effortOpt && configValueId(effortOpt.currentValue);
    if (effort !== null && effort !== undefined && (overwrite || this.currentEffort == null)) {
      this.currentEffort = effort;
      updated = true;
    }
    if (updated && this.models && typeof this.models === "object") {
      const composite = this.currentModel && this.currentEffort ? `${this.currentModel}-${this.currentEffort}` : null;
      if (composite && this._modelSwitch.availableIds.has(composite)) {
        this.models.currentModelId = composite;
      } else if (this.currentModel && this._modelSwitch.availableIds.has(this.currentModel)) {
        this.models.currentModelId = this.currentModel;
      }
    }
  }

  _publishModelMetadata(source) {
    if (!this.onModelMetadata || !this.sessionId) return;
    const info = this.initializeResult && this.initializeResult.agentInfo;
    const context = { source, nativeId: this.sessionId, agentInfo: info ? {
      name: typeof info.name === "string" ? info.name.slice(0, 100) : null,
      version: typeof info.version === "string" ? info.version.slice(0, 100) : null,
    } : null };
    const warning = () => this._record({ type: "model_metadata_warning", code: "MODEL_METADATA_OBSERVE_FAILED" });
    try {
      Promise.resolve(this.onModelMetadata({ models: this.models, configOptions: this.configOptions }, context)).catch(warning);
    } catch (_) { warning(); }
  }

  _captureSessionModelState(result, source = "session/model-state") {
    if (!result || typeof result !== "object") return;
    const previousModel = this.currentModel;
    const meta = result._meta || {};
    const hasState = Boolean(result.models || meta.modelState || Array.isArray(result.configOptions));
    if (result.models) this._captureModelsObject(result.models);
    else if (meta.modelState) this._captureModelsObject(meta.modelState);
    if (Array.isArray(result.configOptions)) this.configOptions = result.configOptions;
    else if (previousModel !== this.currentModel) this.configOptions = null;
    this._indexModelCapabilities();
    this._applyConfigValues(this.configOptions, true);
    if (hasState) this._modelStateSeq += 1;
    if (hasState && this.antigravityTransport) this.listCommands(this.sessionId);
    this._publishModelMetadata(source);
  }

  _modelSwitchSupported() {
    return Boolean(this._modelSwitch.setModel || this._modelSwitch.configOption);
  }

  isModelActive(model) {
    if (!model || !this.sessionId) return false;
    const want = String(model);
    if (this.currentModel === want) return true;
    if (this.models && (this.models.currentModelId === want || this.models.currentModel === want)) return true;
    if (this.currentModel && this.currentEffort
      && `${this.currentModel}-${this.currentEffort}` === want
      && (this._modelSwitch.availableIds.has(want) || this._modelSwitch.configOptionIds?.has(this.currentModel))) {
      return true;
    }
    return false;
  }

  _effortViaSetModel() {
    if (!this._modelSwitch.setModel || !this.currentModel) return false;
    const entry = this._modelEntry(this.currentModel);
    if (!entry) return false;
    const meta = entry._meta || {};
    return Boolean(meta.supportsReasoningEffort || (Array.isArray(meta.reasoningEfforts) && meta.reasoningEfforts.length));
  }

  _advertisedEffortValues(modelId) {
    const entry = this._modelEntry(modelId);
    const list = entry && entry._meta && entry._meta.reasoningEfforts;
    if (!Array.isArray(list) || !list.length) return null;
    const ids = new Set();
    for (const item of list) {
      if (typeof item === "string" && item) ids.add(item);
      else if (item && (item.value || item.id)) ids.add(String(item.value || item.id));
    }
    return ids;
  }

  _effortSwitchSupported() {
    return this._effortViaSetModel() || Boolean(this._modelSwitch.effortOption);
  }

  _prefersSessionResume() {
    const caps = this.agentCapabilities();
    const sessionCaps = caps.sessionCapabilities || caps.session_capabilities;
    const resumeCap = sessionCaps && sessionCaps.resume;
    return Boolean(resumeCap && (resumeCap === true || typeof resumeCap === "object"));
  }

  supportsSessionList() {
    const caps = this.agentCapabilities();
    const sessionCaps = caps.sessionCapabilities || caps.session_capabilities;
    const listCap = sessionCaps && sessionCaps.list;
    return Boolean(listCap && (listCap === true || typeof listCap === "object"));
  }

  async sessionList(params = {}, timeoutMs = LIVE_LIMITS.handshakeTimeoutMs) {
    if (!this.supportsSessionList()) {
      const err = new Error("当前 ACP 接入未声明支持 session/list");
      err.code = "SESSION_LIST_UNSUPPORTED";
      throw err;
    }
    return this.client.request(
      "session/list",
      {
        ...(params && params.cwd != null ? { cwd: params.cwd } : {}),
        ...(params && params.cursor != null ? { cursor: params.cursor } : {}),
      },
      timeoutMs
    );
  }

  _isHistoryReplayUpdate(event, sessionId) {
    if (!event || event.type !== "notification" || event.method !== "session/update") return false;
    const params = event.params || {};
    const sid = params.sessionId || (params.update && params.update.sessionId);
    if (sessionId && sid && sid !== sessionId) return false;
    const kind = params.update && params.update.sessionUpdate;
    return kind === "user_message_chunk"
      || kind === "agent_thought_chunk"
      || kind === "tool_call"
      || kind === "tool_call_update"
      || kind === "agent_message_chunk"
      || kind === "agent_message";
  }

  async _drainLoadReplay(sessionId, beforeEvents) {
    const hadReplay = this.events.slice(beforeEvents).some((event) => this._isHistoryReplayUpdate(event, sessionId));
    if (!hadReplay) return;
    const quietMs = Number.isFinite(this.loadReplayQuietMs) && this.loadReplayQuietMs >= 0 ? this.loadReplayQuietMs : 300;
    const maxMs = Number.isFinite(this.loadReplayMaxMs) && this.loadReplayMaxMs >= 0 ? this.loadReplayMaxMs : 2500;
    if (quietMs === 0 || maxMs === 0) return;
    const started = Date.now();
    let lastIndex = this.events.length;
    let lastReplayAt = started;
    while (Date.now() - started < maxMs) {
      if (this.client && this.client.closed) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(40, quietMs)));
      if (this.events.length > lastIndex) {
        const added = this.events.slice(lastIndex);
        lastIndex = this.events.length;
        if (added.some((event) => this._isHistoryReplayUpdate(event, sessionId))) {
          lastReplayAt = Date.now();
        }
      }
      if (Date.now() - lastReplayAt >= quietMs) break;
    }
  }

  async _readBackSession(sessionId, cwd) {
    const method = this._prefersSessionResume() ? "session/resume" : "session/load";
    if (method === "session/load") this._assertLoadSession();
    const targetSessionId = sessionId || this.sessionId;
    const beforeEvents = this.events.length;
    const result = await this.client.request(
      method,
      {
        sessionId: targetSessionId,
        cwd,
        mcpServers: this._validatedMcpServers(this.sessionMcpServers),
        ...this._antigravityProfileParams(this.sessionSystemProfile),
      },
      LIVE_LIMITS.handshakeTimeoutMs
    );
    this._lastLoadMethod = method;
    if (method === "session/load") await this._drainLoadReplay(targetSessionId, beforeEvents);
    this._captureSessionModelState(result, method);
    this._bindCommands(targetSessionId, beforeEvents);
    return result;
  }

  async _confirmAfterSet(sessionId, response, expected = null) {
    this._captureSessionModelState(response || {}, "session/set_model");
    const isConfirmedInline = () => Boolean(
      expected
      && Number.isInteger(expected.seqBefore)
      && this._modelStateSeq > expected.seqBefore
      && (!expected.model || this.isModelActive(expected.model))
      && (!expected.effort || this.currentEffort === String(expected.effort))
    );
    if (isConfirmedInline()) return;
    const hasMetaOk = Boolean(response && response._meta && response._meta.model && response._meta.model.Ok);
    if (expected && !hasMetaOk && !(this.client && this.client.closed)) {
      // Some ACP servers (e.g. Antigravity agy acp) reply `{}` to session/set_model
      // and emit session/update (config_option_update) on the immediately following
      // stdout line. Yield briefly so that notification lands before triggering a
      // redundant session/resume + MCP preload.
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          this._modelStateWaiters.delete(onUpdate);
          resolve();
        };
        const onUpdate = () => { if (isConfirmedInline()) finish(); };
        const timer = setTimeout(finish, 150);
        if (typeof timer.unref === "function") timer.unref();
        this._modelStateWaiters.add(onUpdate);
        if (isConfirmedInline()) finish();
      });
      if (isConfirmedInline()) return;
    }
    const cwd = this.sessionCwd || this.cwd || this.projectRoot;
    if (cwd && (this.agentCapabilities().loadSession === true || this._prefersSessionResume())) {
      try {
        await this._readBackSession(sessionId, cwd);
        return;
      } catch (_) {}
    }
    const okModel = response && response._meta && response._meta.model && response._meta.model.Ok;
    if (typeof okModel === "string" && okModel) this.currentModel = okModel;
  }

  _wrapNative(err, kind) {
    const rpc = err && err.rpcError;
    const nativeCode = (rpc && rpc.code) || (err && err.code);
    const nativeMessage = (rpc && rpc.message) || (err && err.message) || String(err);
    if (methodNotFound(err) || nativeCode === "MODEL_SWITCH_UNSUPPORTED" || nativeCode === "EFFORT_UNSUPPORTED") {
      const label = kind === "effort" ? "思考强度" : "模型";
      const out = new Error(`不支持选择${label}：${nativeMessage}`);
      out.code = kind === "effort" ? "EFFORT_UNSUPPORTED" : "MODEL_SWITCH_UNSUPPORTED";
      out.nativeCode = nativeCode;
      out.rpcError = rpc || null;
      return out;
    }
    const out = new Error(kind === "model" ? `无法切换到模型：${nativeMessage}` : `无法切换思考强度：${nativeMessage}`);
    out.code = err && err.code ? err.code : "NATIVE_ERROR";
    out.nativeCode = nativeCode;
    out.rpcError = rpc || null;
    return out;
  }

  async initialize(timeoutMs = LIVE_LIMITS.handshakeTimeoutMs) {
    const clientCapabilities = {
      fs: {
        readTextFile: !this.metadataOnly,
        writeTextFile: !this.metadataOnly && this.fsWriteMode !== "deny",
      },
    };
    if (this.metadataOnly) clientCapabilities.terminal = false;
    else if (this.terminalEnabled) clientCapabilities.terminal = true;
    if (!this.metadataOnly && this.antigravityTransport === "native-acp" && this.onInteractionRequest) {
      clientCapabilities.elicitation = { form: {} };
    }
    this.initializeResult = await this.client.request(
      "initialize",
      {
        protocolVersion: 1,
        clientInfo: CLIENT_INFO,
        clientCapabilities,
      },
      timeoutMs
    );
    if (!this.initializeResult || this.initializeResult.protocolVersion !== 1) {
      const version = this.initializeResult && this.initializeResult.protocolVersion;
      const err = new Error(`ACP 协议版本不兼容：需要版本 1，收到 ${version == null ? "未声明版本" : String(version)}。请检查 CLI 或接入配置`);
      err.code = "ACP_VERSION_UNSUPPORTED";
      this.initializeResult = null;
      await this.close();
      throw err;
    }
    if (this.initializeResult && this.initializeResult._meta && this.initializeResult._meta.modelState) {
      this._captureModelsObject(this.initializeResult._meta.modelState);
      this._indexModelCapabilities();
    }
    return this.initializeResult;
  }

  pickAuthMethod() {
    const methods = ((this.initializeResult && this.initializeResult.authMethods) || []).map((m) => m.id);
    if (this.authPreference === "generic") return methods[0] || null;
    if (methods.includes("cached_token")) return "cached_token";
    if (process.env.XAI_API_KEY && methods.includes("xai.api_key")) return "xai.api_key";
    return methods[0] || null;
  }

  async authenticate(timeoutMs = LIVE_LIMITS.handshakeTimeoutMs) {
    const methodId = this.pickAuthMethod();
    if (!methodId) {
      const err = new Error(
        this.authPreference === "generic"
          ? "No ACP auth method available"
          : "No ACP auth method available (cached_token / xai.api_key)"
      );
      err.code = "NO_AUTH_METHOD";
      throw err;
    }
    const params = { methodId };
    if (this.authPreference !== "generic") params._meta = { headless: true };
    this.authResult = await this.client.request("authenticate", params, timeoutMs);
    return { methodId, result: this.authResult };
  }

  supportsAntigravitySystemProfile() {
    const caps = this.agentCapabilities();
    return this.initializeResult?.protocolVersion === 1 && caps?._meta?.antigravity?.systemPrompt?.append === true
      && (caps.loadSession === true || this._prefersSessionResume());
  }

  _antigravityProfileParams(value) {
    if (typeof value !== "string" || !this.supportsAntigravitySystemProfile()) return {};
    return { _meta: { antigravity: { systemPrompt: { append: value } } } };
  }

  async sessionNew(params, timeoutMs = LIVE_LIMITS.handshakeTimeoutMs) {
    const beforeEvents = this.events.length;
    const mcpServers = this._validatedMcpServers(params.mcpServers || []);
    const result = await this.client.request(
      "session/new",
      {
        cwd: params.cwd,
        mcpServers,
        model: this.preferredModel || undefined,
        effort: this.preferredEffort || undefined,
        _meta: {
          yoloMode: Boolean(params.yoloMode),
          model: this.preferredModel || undefined,
          effort: this.preferredEffort || undefined,
          ...(params.rules ? { rules: params.rules } : {}),
          ...this._antigravityProfileParams(params.antigravitySystemProfile)._meta,
        },
      },
      timeoutMs
    );
    this.sessionId = result && result.sessionId;
    this.sessionSystemProfile = params.antigravitySystemProfile;
    this.sessionMcpServers = mcpServers;
    this.sessionCwd = (params && params.cwd) || this.sessionCwd;
    this._captureSessionModelState(result, "session/new");
    this._bindCommands(this.sessionId, beforeEvents);
    if (this.preferredModel && !this.isModelActive(this.preferredModel)) {
      await this.setModel({ sessionId: this.sessionId, model: this.preferredModel });
    }
    if (this.preferredEffort && this.preferredEffort !== this.currentEffort) {
      await this.setEffort({ sessionId: this.sessionId, effort: this.preferredEffort });
    }
    return result;
  }

  async sessionLoad(params, timeoutMs = LIVE_LIMITS.handshakeTimeoutMs) {
    const method = this._prefersSessionResume() ? "session/resume" : "session/load";
    if (method === "session/load") this._assertLoadSession();
    const mcpServers = this._validatedMcpServers(params.mcpServers == null ? this.sessionMcpServers : params.mcpServers);
    const beforeEvents = this.events.length;
    const result = await this.client.request(
      method,
      {
        sessionId: params.sessionId,
        cwd: params.cwd,
        mcpServers,
        ...this._antigravityProfileParams(params.antigravitySystemProfile),
      },
      timeoutMs
    );
    this._lastLoadMethod = method;
    if (method === "session/load") await this._drainLoadReplay(params.sessionId, beforeEvents);
    this.sessionId = params.sessionId;
    this.sessionSystemProfile = params.antigravitySystemProfile;
    this.sessionMcpServers = mcpServers;
    this.sessionCwd = (params && params.cwd) || this.sessionCwd;
    this._captureSessionModelState(result, method);
    this._bindCommands(this.sessionId, beforeEvents);
    if (this.preferredModel && !this.isModelActive(this.preferredModel)) {
      await this.setModel({ sessionId: this.sessionId, model: this.preferredModel });
    }
    if (this.preferredEffort && this.preferredEffort !== this.currentEffort) {
      await this.setEffort({ sessionId: this.sessionId, effort: this.preferredEffort });
    }
    return result;
  }

  async setModel({ sessionId, model }) {
    const sid = sessionId || this.sessionId;
    if (!model) {
      const err = new Error("setModel requires model");
      err.code = "BAD_REQUEST";
      throw err;
    }
    if (!this._modelSwitchSupported()) {
      const err = new Error("不支持选择模型：当前 ACP 会话未广告模型切换");
      err.code = "MODEL_SWITCH_UNSUPPORTED";
      throw err;
    }
    const want = String(model);
    const availableIds = this._modelSwitch.availableIds || new Set();
    const configIds = this._modelSwitch.configOptionIds || new Set();
    const inAvailable = availableIds.has(want);
    const inConfig = Boolean(this._modelSwitch.configOption && configIds.has(want));

    if (!inAvailable && inConfig) {
      return this._setConfigAndReport(sid, this._modelSwitch.configOption.id, want, "model");
    }

    // Antigravity ACP advertises composite IDs in models.availableModels (e.g.
    // gemini-4-neon-xhigh) and split model + thought_level in configOptions
    // (gemini-4-neon + xhigh). If the composite ID is absent from availableModels
    // but the base family + effort are advertised in configOptions, switch via
    // configOptions cleanly without fabricating an unsupported model.
    if (!inAvailable && this._modelSwitch.configOption) {
      const split = splitCompositeModelEffort(want);
      if (split && configIds.has(split.family)) {
        const effortOpt = this._modelSwitch.effortOption;
        const allowedEfforts = effortOpt && Array.isArray(effortOpt.options) ? configChoiceIds(effortOpt.options) : null;
        if (effortOpt && (!allowedEfforts || allowedEfforts.includes(split.effort))) {
          await this._setConfigAndReport(sid, this._modelSwitch.configOption.id, split.family, "model");
          if (this.currentEffort !== split.effort) {
            await this.setEffort({ sessionId: sid, effort: split.effort });
          }
          return {
            ok: true,
            method: "session/set_config_option",
            currentModel: this.currentModel,
            currentEffort: this.currentEffort,
          };
        }
      }
    }

    if (onlyPlaceholderModels(availableIds) && !inConfig) {
      const err = new Error(`无法切换到模型 ${want}：当前引擎启动时未能拉取完整模型目录，请检查网络或代理后重试`);
      err.code = "UPSTREAM_UNAVAILABLE";
      throw err;
    }

    if (availableIds.size && !inAvailable) {
      const advertised = [...(configIds.size ? configIds : availableIds)].slice(0, 6);
      const hint = advertised.length ? `（当前可用：${advertised.join("、")}${(configIds.size || availableIds.size) > 6 ? " 等" : ""}）` : "";
      const err = new Error(`无法切换到模型 ${want}：当前会话未广告该模型${hint}`);
      err.code = "MODEL_UNAVAILABLE";
      err.advertisedModels = [...(configIds.size ? configIds : availableIds)];
      throw err;
    }
    if (this._modelSwitch.setModel) {
      try {
        const seqBefore = this._modelStateSeq;
        const response = await this.client.request(
          "session/set_model",
          { sessionId: sid, modelId: want },
          LIVE_LIMITS.handshakeTimeoutMs
        );
        await this._confirmAfterSet(sid, response, { seqBefore, model: want });
        return {
          ok: true,
          method: "session/set_model",
          currentModel: this.currentModel,
          currentEffort: this.currentEffort,
          response,
        };
      } catch (err) {
        if (methodNotFound(err) && this._modelSwitch.configOption) {
          return this._setConfigAndReport(sid, this._modelSwitch.configOption.id, want, "model");
        }
        throw this._wrapNative(err, "model");
      }
    }
    if (this._modelSwitch.configOption) {
      return this._setConfigAndReport(sid, this._modelSwitch.configOption.id, want, "model");
    }
    const err = new Error("不支持选择模型：当前 ACP 会话未广告模型切换");
    err.code = "MODEL_SWITCH_UNSUPPORTED";
    throw err;
  }

  async setEffort({ sessionId, effort }) {
    const sid = sessionId || this.sessionId;
    if (effort == null || effort === "") {
      const err = new Error("setEffort requires effort");
      err.code = "BAD_REQUEST";
      throw err;
    }
    if (!this._effortSwitchSupported()) {
      const err = new Error("不支持选择思考强度：当前 ACP 会话未广告 effort 配置项");
      err.code = "EFFORT_UNSUPPORTED";
      throw err;
    }
    if (this._modelSwitch.effortOption) {
      const option = this._modelSwitch.effortOption;
      if (Array.isArray(option.options) && !configChoiceIds(option.options).includes(String(effort))) {
        const err = new Error("当前模型未广告这个思考强度选项");
        err.code = "EFFORT_UNSUPPORTED";
        throw err;
      }
      // The locked ACP schema flattens SessionConfigOptionValue; select IDs
      // remain a scalar wire value. Do not infer a codec from UX categories.
      return this._setConfigAndReport(sid, option.id, effort, "effort");
    }
    if (this._effortViaSetModel()) {
      const allowed = this._advertisedEffortValues(this.currentModel);
      if (allowed && allowed.size && !allowed.has(String(effort))) {
        const err = new Error(`无法切换思考强度 ${effort}：当前模型未广告该强度`);
        err.code = "EFFORT_UNSUPPORTED";
        throw err;
      }
      try {
        const seqBefore = this._modelStateSeq;
        const response = await this.client.request(
          "session/set_model",
          { sessionId: sid, modelId: this.currentModel, _meta: { reasoningEffort: effort } },
          LIVE_LIMITS.handshakeTimeoutMs
        );
        await this._confirmAfterSet(sid, response, { seqBefore, effort });
        return {
          ok: true,
          method: "session/set_model",
          currentModel: this.currentModel,
          currentEffort: this.currentEffort,
          response,
        };
      } catch (err) {
        if (methodNotFound(err) && this._modelSwitch.effortOption) {
          return this._setConfigAndReport(sid, this._modelSwitch.effortOption.id, effort, "effort");
        }
        throw this._wrapNative(err, "effort");
      }
    }
    return this._setConfigAndReport(sid, this._modelSwitch.effortOption.id, effort, "effort");
  }

  async _setConfigAndReport(sessionId, configId, value, kind) {
    try {
      const response = await this.client.request(
        "session/set_config_option",
        { sessionId, configId, value },
        LIVE_LIMITS.handshakeTimeoutMs
      );
      if (response && Array.isArray(response.configOptions)) {
        this._captureSessionModelState(response, "session/set_config_option");
      }
      if (kind === "effort" && this.currentEffort !== String(value)) {
        const err = new Error("原生会话未确认所选思考强度，执行不会继续使用未确认的设置");
        err.code = "EFFORT_UNCONFIRMED";
        throw err;
      }
      return {
        ok: true,
        method: "session/set_config_option",
        currentModel: this.currentModel,
        currentEffort: this.currentEffort,
        response,
      };
    } catch (err) {
      throw this._wrapNative(err, kind);
    }
  }

  // Transport is selected by the registry after adapter construction. Other
  // ACP v1 clients must not expose this vendor-specific operation.
  get canSteer() {
    return this.antigravityTransport === "native-acp" && !this.metadataOnly;
  }

  get turnSteer() {
    return this.canSteer ? this._steerAntigravity : undefined;
  }

  async _steerAntigravity(params, timeoutMs = 15000) {
    const turn = this.promptToken?.native;
    if (!this.canSteer || !this.promptInFlight || !turn || turn.client !== this.client ||
        !params?.sessionId || params.sessionId !== this.sessionId || params.sessionId !== turn.sessionId ||
        params.expectedTurnId !== turn.turnId || (params.turnId != null && params.turnId !== turn.turnId)) {
      throw Object.assign(new Error("Antigravity 会话或轮次已改变"), { steerRejected: true });
    }
    const prompt = Array.isArray(params.prompt) && params.prompt.length ? params.prompt
      : typeof params.text === "string" && params.text.trim() ? [{ type: "text", text: params.text }] : null;
    if (!prompt) throw Object.assign(new Error("请输入补充内容"), { steerRejected: true });
    return turn.steer(prompt, timeoutMs);
  }

  async sessionPrompt(params, timeoutMs = params.timeoutMs ?? LIVE_LIMITS.turnTimeoutMs) {
    if (this.promptInFlight) {
      throw new Error("Grok ACP allows only one in-flight prompt per adapter");
    }
    this.promptInFlight = true;
    const promptToken = { id: `acp_turn_${this.canSteer ? ++nativePromptSeq : ++this._promptSeq}` };
    this.promptToken = promptToken;
    const sessionId = params.sessionId || this.sessionId;
    const beforeEvents = this.events.length;
    const beforePerms = this.permissions.length;
    let executionEnded = false;
    let sent = false;
    const onSent = params.onSent && (() => { sent = true; params.onSent(); });
    const onLateResponse = response => {
      if (this.promptToken !== promptToken) return;
      const result = response.result;
      const stopReason = result && (result.stopReason || result.stop_reason);
      if (!stopReason && !response.error) return;
      this.promptInFlight = false;
      delete promptToken.native;
      this._record({ type: "native_terminal", params: { sessionId, attemptId: params.attemptId },
        outcome: response.error ? { status: "failed", failed: true, error: redactString(response.error.message || "原生请求被拒绝"),
          errorInfo: normalizeErrorInfo(response.error.data?.errorInfo, { executionEnded: true }), executionEnded: true }
          : { stopReason, executionEnded: true, ...(result.errorInfo ? { errorInfo: normalizeErrorInfo(result.errorInfo, { executionEnded: true }) } : {}) } });
    };
    try {
      const prompt = Array.isArray(params.prompt) && params.prompt.length
        ? params.prompt
        : [{ type: "text", text: params.text }];
      const options = { onLateResponse, onSent,
        pauseTimeout: () => [...this.pendingHumanRequests].some(request => request.sessionId === sessionId && request.promptToken === promptToken) };
      let result;
      if (this.canSteer) {
        const turn = promptToken.native = new AntigravityPrompt(this.client, sessionId, promptToken.id, timeoutMs, options);
        turn.send(prompt);
        if (turn.active.sent || !(this.client instanceof JsonRpcStdioClient)) {
          params.onTurn?.({ nativeId: sessionId, turnId: promptToken.id });
        }
        result = await turn.completion.promise;
      } else {
        result = await this.client.request("session/prompt", { sessionId, prompt }, timeoutMs, options);
      }
      const window = this.events.slice(beforeEvents);
      const scope = { sessionId };
      const stopReason = result && (result.stopReason || result.stop_reason);
      executionEnded = Boolean(stopReason);
      return {
        result,
        text: assembleGrokText(window, scope),
        streamed: hasRealStreaming(window, scope),
        stopReason,
        executionEnded: executionEnded ? true : null,
        ...(result?.errorInfo ? { errorInfo: normalizeErrorInfo(result.errorInfo, { executionEnded: executionEnded ? true : null }) } : {}),
        events: window,
        permissions: this.permissions.slice(beforePerms),
        failed: !stopReason,
        currentModel: this.currentModel,
        currentEffort: this.currentEffort,
      };
    } catch (err) {
      if (onSent && !sent && this.client instanceof JsonRpcStdioClient) {
        executionEnded = true;
        throw err;
      }
      const window = this.events.slice(beforeEvents);
      executionEnded = Boolean(err.rpcError);
      return {
        result: null,
        text: assembleGrokText(window, { sessionId }),
        streamed: hasRealStreaming(window, { sessionId }),
        stopReason: null,
        events: window,
        permissions: this.permissions.slice(beforePerms),
        failed: true,
        waitError: redactString(String(err.message || err)),
        executionEnded: executionEnded ? true : null,
        errorInfo: normalizeErrorInfo(err.rpcError?.data?.errorInfo || err, { executionEnded: executionEnded ? true : null }),
        currentModel: this.currentModel,
        currentEffort: this.currentEffort,
      };
    } finally {
      // Local timeout/disconnect must not release the native prompt slot.
      if (executionEnded) {
        this.promptInFlight = false;
        delete promptToken.native;
      }
    }
  }

  sessionCancel(sessionId) {
    const id = sessionId || this.sessionId;
    if (!id || !this.client || this.client.closed || typeof this.client.notify !== "function") return false;
    const turn = this.promptToken?.native;
    if (turn && turn.sessionId === id) turn.stopping = true;
    this.client.notify("session/cancel", { sessionId: id });
    return true;
  }

  waitForFirstStream(timeoutMs, sinceIndex, sessionId) {
    const started = Date.now();
    const scope = { sessionId: sessionId || this.sessionId };
    return new Promise((resolve) => {
      const check = () => {
        const slice = this.events.slice(sinceIndex);
        const hit = hasRealStreaming(slice, scope);
        if (hit || (this.client && this.client.closed) || Date.now() - started > timeoutMs) {
          resolve(hit);
          return;
        }
        setTimeout(check, 40);
      };
      check();
    });
  }

  hasStreamingEvidence(sessionId) {
    return hasRealStreaming(this.events, { sessionId: sessionId || this.sessionId });
  }

  agentCapabilities() {
    return (this.initializeResult && (this.initializeResult.agentCapabilities || this.initializeResult.capabilities)) || {};
  }

  supportsMcpStdio() {
    // ACP protocol 1's baseline MCP transport is stdio; only HTTP/SSE need
    // optional mcpCapabilities flags. This proves configuration support, not
    // a successful MCP connection or an executed search.
    return this.initializeResult?.protocolVersion === 1;
  }

  _assertLoadSession() {
    if (this.agentCapabilities().loadSession !== true) {
      const err = new Error("当前 ACP 接入未声明支持恢复会话，请保留原任务并新建会话交接，不能自动接续最近一次会话");
      err.code = "SESSION_LOAD_UNSUPPORTED";
      throw err;
    }
  }

  _validatedMcpServers(servers) {
    if (!Array.isArray(servers)) {
      const err = new Error("MCP 接入列表格式无效");
      err.code = "BAD_REQUEST";
      throw err;
    }
    const caps = this.agentCapabilities().mcpCapabilities || {};
    for (const server of servers) {
      const type = server && server.type || "stdio";
      if (!server || !["stdio", "http", "sse"].includes(type)
        || (type !== "stdio" && caps[type] !== true)) {
        const err = new Error(`当前 ACP 接入未声明支持 MCP ${type} 传输，请选择兼容的工具服务`);
        err.code = "MCP_TRANSPORT_UNSUPPORTED";
        throw err;
      }
    }
    return JSON.parse(JSON.stringify(servers));
  }

  async close() {
    let terminalCleanup = this.terminalCleanup || { rootProcessExitConfirmed: true, observedTargetsReleased: true,
      processExitConfirmed: true, cleanupVerified: true, coverageIncomplete: false, remaining: [], terminals: [] };
    if (this.terminals) {
      try { terminalCleanup = await this.terminals.closeAll(); }
      catch (_) { terminalCleanup = { observedTargetsReleased: false, processExitConfirmed: false, error: "terminal_cleanup_failed" }; }
      if (terminalCleanup.observedTargetsReleased === true) this.terminals = null;
    }
    this.terminalCleanup = terminalCleanup;
    let nativeClose;
    try {
      nativeClose = this.client ? await this.client.close()
        : { closeRequested: false, exited: true, processExitConfirmed: true };
    } catch (_) {
      nativeClose = { closeRequested: true, exited: false, processExitConfirmed: false, error: "native_cleanup_failed" };
    }
    const terminalConfirmed = terminalCleanup.observedTargetsReleased === true;
    this.lastClose = { ...nativeClose, closeRequested: true, terminalCleanup,
      exited: nativeClose.exited === true && terminalConfirmed,
      processExitConfirmed: nativeClose.processExitConfirmed === true && terminalCleanup.processExitConfirmed === true,
      cleanupVerified: nativeClose.processExitConfirmed === true && terminalCleanup.cleanupVerified === true };
    return this.lastClose;
  }
}

module.exports = { GrokAcpAdapter };
