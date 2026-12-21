"use strict";

const { GrokAcpAdapter } = require("./grok-acp");
const { JsonRpcStdioClient } = require("../lib/jsonrpc-stdio");
const { LIVE_LIMITS } = require("../lib/constants");

function failure(code, message) { return Object.assign(new Error(message), { code }); }
function choices(options) {
  return (options || []).flatMap(item => Array.isArray(item && item.options)
    ? choices(item.options) : item && typeof item.value === "string" ? [item.value] : []);
}

// DSH's automation ACP deliberately excludes the interactive acp-app protocol.
// Reuse transport, semantic updates and approval plumbing, never Grok extensions.
class DshAcpAdapter extends GrokAcpAdapter {
  constructor(options = {}) {
    super({ ...options, command: options.command || "dsh", authPreference: "generic",
      terminalEnabled: false, fsWriteMode: "deny" });
    this.preferredEffort = options.effort == null ? null : String(options.effort);
    this.protocol = "acp";
    this.activeSessions = new Set();
    this.nativeSessionCloseResults = [];
    this.closePromise = null;
  }

  argv() { return this.argsOverride || ["--profile", "acp"]; }

  async start() {
    if (this.executionMode && this.executionMode !== "native" && this.executionMode !== "default") {
      throw failure("EXECUTION_MODE_UNSUPPORTED", "DSH ACP 不支持彗心的只读、项目或完全访问执行模式，请使用原生权限审批");
    }
    this.client = new JsonRpcStdioClient({
      name: "dsh-acp", command: this.command, args: this.argv(), cwd: this.cwd,
      env: this.env, includeJsonrpc: true, fake: this.fake,
      onEvent: event => this._record(event),
      onNotification: (method, params) => this._onNotification(method, params),
      onServerRequest: (method, params, id) => this._onServerRequest(method, params, id),
    });
    this.client.start();
  }

  async initialize(timeoutMs = LIVE_LIMITS.handshakeTimeoutMs) {
    // DSH tools execute server-side. Advertising client fs/terminal would not
    // enforce a sandbox and must not suggest those execution modes are covered.
    const previous = this.metadataOnly;
    this.metadataOnly = true;
    try { return await super.initialize(timeoutMs); }
    finally { this.metadataOnly = previous; }
  }

  async authenticate() {
    if (!this.initializeResult) throw failure("NOT_INITIALIZED", "DSH ACP 尚未初始化");
    const methods = this.initializeResult.authMethods || [];
    if (methods.length) throw failure("AUTH_METHOD_UNSUPPORTED", "DSH ACP 出现未支持的身份验证方法，无法假定已登录");
    // ACP server authentication is separate from provider/model credentials.
    this.authResult = { notRequired: true, providerAuthenticationVerified: false };
    return { methodId: null, result: this.authResult };
  }

  _assertSessionCapability(name) {
    const caps = this.agentCapabilities().sessionCapabilities || {};
    if (!caps[name] || typeof caps[name] !== "object") {
      throw failure(`SESSION_${name.toUpperCase()}_UNSUPPORTED`, `DSH ACP 未声明支持 session/${name}`);
    }
  }

  _validatedWorkspace(params) {
    if (params.yoloMode || params.rules) throw failure("EXECUTION_MODE_UNSUPPORTED", "DSH ACP 不支持 yolo 或动态 rules 扩展");
    return { cwd: params.cwd, mcpServers: this._validatedMcpServers(params.mcpServers || []) };
  }

  async _adoptSession(id, params, result, source, beforeEvents) {
    if (typeof id !== "string" || !id) throw failure("SESSION_ID_MISSING", "DSH ACP 未返回有效会话 ID");
    this.activeSessions.add(id);
    this.sessionId = id;
    this._bindCommands(id, beforeEvents);
    this.sessionCwd = params.cwd;
    this.sessionMcpServers = params.mcpServers;
    this.currentModel = null;
    this.currentEffort = null;
    this.models = null;
    this.configOptions = [];
    this._captureSessionModelState(result, source);
    if (this.preferredModel && this.preferredModel !== this.currentModel) await this.setModel({ model: this.preferredModel });
    if (this.preferredEffort !== null && this.preferredEffort !== this.currentEffort) await this.setEffort({ effort: this.preferredEffort });
    return result;
  }

  async sessionNew(params, timeoutMs = LIVE_LIMITS.handshakeTimeoutMs) {
    const workspace = this._validatedWorkspace(params);
    const beforeEvents = this.events.length;
    const result = await this.client.request("session/new", workspace, timeoutMs);
    return this._adoptSession(result && result.sessionId, workspace, result, "session/new", beforeEvents);
  }

  async sessionLoad(params, timeoutMs = LIVE_LIMITS.handshakeTimeoutMs) {
    this._assertSessionCapability("resume");
    if (!params.sessionId) throw failure("BAD_REQUEST", "session/resume requires an exact sessionId");
    const workspace = this._validatedWorkspace(params);
    const beforeEvents = this.events.length;
    const result = await this.client.request("session/resume", { sessionId: params.sessionId, ...workspace }, timeoutMs);
    if (result && result.sessionId != null && result.sessionId !== params.sessionId) throw failure("SESSION_ID_MISMATCH", "DSH 恢复返回的会话 ID 与请求不一致");
    // Standard resume returns configOptions without repeating the requested ID.
    // Expose the exact acknowledged binding to Relay, never create a substitute.
    return this._adoptSession(params.sessionId, workspace, { ...(result || {}), sessionId: params.sessionId }, "session/resume", beforeEvents);
  }

  async sessionList(params = {}, timeoutMs = LIVE_LIMITS.handshakeTimeoutMs) {
    this._assertSessionCapability("list");
    return this.client.request("session/list", {
      ...(params.cwd == null ? {} : { cwd: params.cwd }),
      ...(params.cursor == null ? {} : { cursor: params.cursor }),
    }, timeoutMs);
  }

  async sessionClose(sessionId = this.sessionId, timeoutMs = LIVE_LIMITS.handshakeTimeoutMs) {
    this._assertSessionCapability("close");
    if (!this.activeSessions.has(sessionId)) throw failure("SESSION_NOT_OWNED", "只能关闭此连接拥有的 DSH 会话");
    const result = await this.client.request("session/close", { sessionId }, timeoutMs);
    this.activeSessions.delete(sessionId);
    if (this.sessionId === sessionId) this.sessionId = null;
    this.nativeSessionCloseResults.push({ sessionId, ok: true });
    return result;
  }

  _indexModelCapabilities() {
    super._indexModelCapabilities();
    this._modelSwitch.setModel = false;
    this._modelSwitch.availableIds = new Set(choices(this._modelSwitch.configOption && this._modelSwitch.configOption.options));
  }

  async _setNativeConfig({ sessionId, value, kind }) {
    const option = kind === "model" ? this._modelSwitch.configOption : this._modelSwitch.effortOption;
    if (!option) throw failure(kind === "model" ? "MODEL_SWITCH_UNSUPPORTED" : "EFFORT_UNSUPPORTED", `DSH ACP 未广告 ${kind} 配置`);
    if (typeof value !== "string" || !choices(option.options).includes(value)) {
      throw failure(kind === "model" ? "MODEL_UNAVAILABLE" : "EFFORT_UNSUPPORTED", `DSH ACP 未广告所选 ${kind} 值`);
    }
    const response = await this.client.request("session/set_config_option", {
      sessionId: sessionId || this.sessionId, configId: option.id, value,
    }, LIVE_LIMITS.handshakeTimeoutMs);
    const confirmed = response && Array.isArray(response.configOptions)
      && response.configOptions.find(item => item && item.id === option.id);
    if (!confirmed || confirmed.currentValue !== value) throw failure(kind === "model" ? "MODEL_UNCONFIRMED" : "EFFORT_UNCONFIRMED", "DSH ACP 未确认所选配置");
    this.currentEffort = null;
    this._captureSessionModelState(response, "session/set_config_option");
    return { ok: true, method: "session/set_config_option", currentModel: this.currentModel, currentEffort: this.currentEffort, response };
  }

  setModel({ sessionId, model }) { return this._setNativeConfig({ sessionId, value: model, kind: "model" }); }
  setEffort({ sessionId, effort }) { return this._setNativeConfig({ sessionId, value: effort, kind: "effort" }); }

  sessionPrompt(params, timeoutMs) {
    if (this.metadataOnly) return Promise.reject(failure("METADATA_ONLY", "DSH 目录查询不能发起模型推理"));
    return super.sessionPrompt(params, timeoutMs);
  }

  async _onServerRequest(method, params, id) {
    if (!this.metadataOnly && method === "session/request_permission") {
      if (!params || params.sessionId !== this.sessionId || !this.activeSessions.has(params.sessionId)) {
        throw failure(-32602, "DSH permission request does not match the active session");
      }
      // DSH only supplies a toolCallId here. There is no verified command/path
      // binding from which a headless caller could infer safe automatic consent.
      if (!this.onPermission) {
        this._record({ type: "permission_response", id, kind: "unhandled", outcome: { outcome: "cancelled" } });
        return { outcome: { outcome: "cancelled" } };
      }
      return super._onServerRequest(method, params, id);
    }
    throw failure(-32601, this.metadataOnly ? "DSH metadata-only discovery rejects server requests" : `DSH ACP does not support client operation: ${method}`);
  }

  _isTransportUsable() {
    return Boolean(this.client && !this.client.closed && this.client.exitCode == null && this.client.exitSignal == null);
  }

  close(options = {}) {
    const force = Boolean(options && options.force === true);
    if (!this.closePromise || (force && !this._forceClosing)) {
      if (force) this._forceClosing = true;
      const work = this._closeDsh({ force }); this.closePromise = work;
      work.then(result => {
        const tree = result && result.processTree;
        const terminalUnobserved = Boolean(
          result && result.exited === true && result.rootProcessExitConfirmed === true
          && tree && tree.terminalUnobservedExit === true && tree.coverageIncomplete === true
          && !tree.error && (!Array.isArray(tree.remaining) || tree.remaining.length === 0)
        );
        const sessionReleased = result.nativeSessionsClosed === true || result.nativeSessionEndedByProcessExit === true;
        if (this.closePromise === work && (!sessionReleased || result.exited === false || result.rootProcessExitConfirmed === false
          || (result.processExitConfirmed === false && !terminalUnobserved)
          || (tree?.observedReleased === false && !terminalUnobserved)
          || tree?.remaining?.length)) {
          this.closePromise = null;
          this._forceClosing = false;
        }
      }, () => {
        if (this.closePromise === work) {
          this.closePromise = null;
          this._forceClosing = false;
        }
      });
    }
    return this.closePromise;
  }

  async _closeDsh({ force = false } = {}) {
    for (const sessionId of [...this.activeSessions]) {
      if (force || !this._isTransportUsable()) {
        const code = force ? "FORCED_STOP_CLOSE" : "TRANSPORT_CLOSED";
        const already = this.nativeSessionCloseResults.some(r => r && r.sessionId === sessionId && r.code === code);
        if (!already) {
          this.nativeSessionCloseResults.push({ sessionId, ok: false, code, ...(force ? { forced: true } : { transportClosed: true }) });
        }
        continue;
      }
      try { await this.sessionClose(sessionId); }
      catch (error) {
        const transportClosed = !this._isTransportUsable();
        this.nativeSessionCloseResults.push({
          sessionId,
          ok: false,
          code: error.code || error.rpcError && error.rpcError.code || (transportClosed ? "TRANSPORT_CLOSED" : "NATIVE_CLOSE_FAILED"),
          ...(transportClosed ? { transportClosed: true } : {}),
        });
      }
    }
    const nativeSessionsClosed = this.activeSessions.size === 0;
    if (!force && !nativeSessionsClosed && this._isTransportUsable()) {
      // Keep this live connection alive so the retained session handles can retry.
      this.lastClose = { closeRequested: true, exited: false, rootProcessExitConfirmed: false, processExitConfirmed: false,
        nativeSessionsClosed: false, nativeSessionEndedByProcessExit: false,
        nativeSessionCloseResults: this.nativeSessionCloseResults.slice(), cleanupVerified: false };
      return this.lastClose;
    }
    const transport = await super.close();
    const tree = transport && transport.processTree;
    const terminalUnobserved = Boolean(
      transport && transport.exited === true && transport.rootProcessExitConfirmed === true
      && tree && tree.terminalUnobservedExit === true && tree.coverageIncomplete === true
      && !tree.error && (!Array.isArray(tree.remaining) || tree.remaining.length === 0)
    );
    const processGone = (transport.exited === true && transport.processExitConfirmed === true) || terminalUnobserved;
    const nativeSessionEndedByProcessExit = !nativeSessionsClosed && processGone;
    if (nativeSessionEndedByProcessExit) {
      this.activeSessions.clear();
      this.sessionId = null;
    }
    this.lastClose = {
      ...transport,
      nativeSessionsClosed,
      nativeSessionEndedByProcessExit,
      nativeSessionCloseResults: this.nativeSessionCloseResults.slice(),
      cleanupVerified: transport.cleanupVerified === true && !terminalUnobserved && (nativeSessionsClosed || nativeSessionEndedByProcessExit),
    };
    return this.lastClose;
  }
}

module.exports = { DshAcpAdapter };
