"use strict";

const { spawn } = require("child_process");
const readline = require("readline");
const { redactString } = require("./redact");
const { ownedProcesses } = require("./owned-process-tree");

// Raw transport diagnostics contain identity and lifecycle metadata only. The
// actual messages still reach their protocol handlers unchanged.
function diagnosticMessage(message) {
  const out = {};
  for (const key of ["jsonrpc", "id", "method"]) if (["string", "number"].includes(typeof message[key])) out[key] = message[key];
  const identity = source => {
    const result = {};
    if (!source || typeof source !== "object") return result;
    for (const key of ["threadId", "sessionId", "turnId", "itemId", "requestId", "status", "stopReason", "decision"]) {
      if (["string", "number"].includes(typeof source[key])) result[key] = source[key];
    }
    for (const key of ["thread", "turn"]) if (source[key] && typeof source[key] === "object") {
      result[key] = {};
      for (const field of ["id", "status"]) if (typeof source[key][field] === "string") result[key][field] = source[key][field];
    }
    if (Object.prototype.hasOwnProperty.call(source, "answers")) result.answers = "[REDACTED]";
    return result;
  };
  if (message.params) out.params = identity(message.params);
  if (message.result) out.result = identity(message.result);
  if (message.error) out.error = { code: typeof message.error.code === "number" ? message.error.code : null };
  return out;
}

class JsonRpcStdioClient {
  constructor(options) {
    this.command = options.command;
    this.args = options.args || [];
    this.cwd = options.cwd;
    this.env = options.env || process.env;
    this.includeJsonrpc = options.includeJsonrpc !== false;
    this.name = options.name || "rpc";
    this.onEvent = options.onEvent || (() => {});
    this.onNotification = options.onNotification || null;
    this.onServerRequest = options.onServerRequest || null;
    this.pending = new Map();
    // Retain only bounded correlation callbacks, never prompt contents. A local
    // deadline does not cancel an RPC already accepted by the native process.
    this.latePending = new Map();
    this.serverRequests = new Map();
    this.nextId = 1;
    this.proc = null;
    this.spawnState = null;
    this.rl = null;
    this.closed = false;
    this.transportError = null;
    this.stderrChunks = [];
    this.maxStderr = options.maxStderr || 256 * 1024;
    this.exitCode = null;
    this.exitSignal = null;
    this.fake = Boolean(options.fake);
    this.written = [];
    this.spawnedAt = null;
    this.processRegistry = options.processRegistry || ownedProcesses;
    this.ownedProcessTree = null;
    this.closePromise = null;
  }

  ingestLine(line) {
    this._onLine(line);
  }

  start() {
    if (this.proc) return;
    this.spawnedAt = Date.now();
    if (this.fake) {
      const self = this;
      this.proc = {
        pid: 0,
        stdin: {
          writable: true,
          write(s) {
            self.written.push(String(s));
            return true;
          },
        },
        stdout: { on() {} },
        stderr: { on() {} },
        kill(sig) {
          self.exitSignal = sig || "SIGTERM";
          self._failTransport(new Error(`${self.name} exited code=${self.exitCode} signal=${self.exitSignal}`));
          self.onEvent({ type: "process_exit", code: self.exitCode, signal: self.exitSignal });
          if (typeof self._onFakeExit === "function") self._onFakeExit(self.exitCode, self.exitSignal);
        },
        on(ev, cb) {
          if (ev === "exit") self._onFakeExit = cb;
        },
        once(ev, cb) {
          if (ev === "exit") self._onFakeExit = cb;
        },
      };
      this.onEvent({
        type: "process_spawn",
        command: this.command,
        args: this.args,
        cwd: this.cwd,
        pid: 0,
        fake: true,
      });
      return;
    }
    // Windows 上 .cmd/.bat shim 必须经 shell 启动（Node >=20.12 的 EINVAL 防护）
    const needsShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(String(this.command));
    this.proc = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: this.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: needsShell,
    });
    this.spawnState = this.proc.pid == null ? "pending" : "started";
    this.ownedProcessTree = this.processRegistry.track(this.proc, { startedAt: this.spawnedAt });
    this.onEvent({
      type: "process_spawn",
      command: this.command,
      args: this.args,
      cwd: this.cwd,
      pid: this.proc.pid,
    });
    this.proc.on("error", (err) => {
      // A failed spawn emits error and close, but never exit. Errors on a
      // child with a PID (including failed kills) are not evidence of exit.
      if (this.spawnState === "pending" && this.proc.pid == null) {
        this.spawnState = "failed";
        if (err.code === "ENOENT") {
          err = Object.assign(new Error("原生引擎启动失败（ENOENT），请检查项目目录和 CLI 路径是否存在", { cause: err }), { code: err.code });
        }
      }
      const already = this.closed;
      this._failTransport(err);
      this.onEvent({ type: "process_error", message: String(err) });
      if (!already) this._emitTransportClosed();
    });
    this.proc.on("exit", (code, signal) => {
      this.exitCode = code;
      this.exitSignal = signal;
      const already = this.closed;
      this._failTransport(new Error(`${this.name} exited code=${code} signal=${signal}`));
      this.onEvent({ type: "process_exit", code, signal });
      if (!already) this._emitTransportClosed();
      // Reap already-observed descendants even after an unexpected engine exit.
      void this.close().catch(() => this.onEvent({ type: "process_cleanup_error", message: "owned_process_cleanup_failed" }));
    });
    this.proc.stdin.on("error", (err) => {
      const already = this.closed;
      this._failTransport(err);
      this.onEvent({ type: "process_error", message: String(err) });
      if (!already) this._emitTransportClosed();
    });
    this.proc.stderr.on("data", (buf) => {
      const text = buf.toString("utf8");
      if (this.stderrChunks.join("").length < this.maxStderr) this.stderrChunks.push(text);
      this.onEvent({ type: "stderr", text: redactString(text).slice(0, 4000) });
    });
    this.rl = readline.createInterface({ input: this.proc.stdout });
    this.rl.on("line", (line) => this._onLine(line));
    this.rl.on("close", () => {
      if (this.closed) return;
      this._failTransport(new Error(`${this.name} output stream closed`));
      this._emitTransportClosed();
    });
  }

  get stderrText() {
    return redactString(this.stderrChunks.join("")).slice(0, this.maxStderr);
  }

  _onLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch (err) {
      this.onEvent({ type: "stdout_non_json", line: redactString(trimmed).slice(0, 2000) });
      return;
    }
    this.onEvent({ type: "rpc_in", message: diagnosticMessage(message) });
    if (!message.method && Object.prototype.hasOwnProperty.call(message, "id") && this.latePending.has(message.id)) {
      const onLateResponse = this.latePending.get(message.id);
      this.latePending.delete(message.id);
      onLateResponse(message.error ? { error: message.error } : { result: message.result });
      return;
    }
    if (Object.prototype.hasOwnProperty.call(message, "id") && message.method) {
      this._handleServerRequest(message);
      return;
    }
    if (Object.prototype.hasOwnProperty.call(message, "id") && this.pending.has(message.id)) {
      const pending = this.pending.get(message.id);
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(Object.assign(new Error(message.error.message || "rpc error"), { rpcError: message.error, id: message.id }));
      else pending.resolve(message.result);
      return;
    }
    if (message.method) {
      // The server can resolve a UI request on interruption or turn completion.
      // Mark it before notifying the relay, whose handler may settle the UI promise.
      if (message.method === "serverRequest/resolved" && message.params) {
        const request = this.serverRequests.get(message.params.requestId);
        if (request && request.threadId && request.threadId === message.params.threadId) request.resolved = true;
      }
      this.onEvent({ type: "notification", method: message.method, params: message.params });
      if (typeof this.onNotification === "function") {
        Promise.resolve(this.onNotification(message.method, message.params, message)).catch((err) => {
          this.onEvent({ type: "notification_handler_error", message: String(err) });
        });
      }
    }
  }

  async _handleServerRequest(message) {
    const { id, method, params } = message;
    const request = { threadId: params && params.threadId, resolved: false };
    this.serverRequests.set(id, request);
    try {
      if (!this.onServerRequest) {
        this.respondError(id, -32601, `Unhandled server request: ${method}`);
        return;
      }
      const result = await this.onServerRequest(method, params || {}, id);
      // A user can answer after cancellation or process exit. The original
      // connection is gone; never write that answer to a dead transport.
      if (this.closed || request.resolved) return;
      this.respond(id, result === undefined ? {} : result);
    } catch (err) {
      if (this.closed || request.resolved) return;
      try { this.respondError(id, err.code || -32000, err.message || String(err)); }
      catch (writeError) {
        this._failTransport(writeError);
        this.onEvent({ type: "process_error", message: String(writeError) });
      }
    } finally {
      if (this.serverRequests.get(id) === request) this.serverRequests.delete(id);
    }
  }

  sendRaw(obj) {
    if (this.closed) throw this.transportError || new Error(`${this.name} transport is closed`);
    if (!this.proc || !this.proc.stdin.writable) throw new Error(`${this.name} stdin is not writable`);
    const payload = { ...obj };
    if (this.includeJsonrpc && payload.jsonrpc == null) payload.jsonrpc = "2.0";
    const line = `${JSON.stringify(payload)}\n`;
    // User-input answers can contain secrets even when the question was not
    // labelled isSecret. Preserve the actual wire payload, never the answers in
    // diagnostic events (which are also retained in adapter.events).
    let logged = payload;
    if (payload.params && typeof payload.params === "object") {
      const privateParams = {};
      // Codex runtime config and ACP MCP launch data may contain arbitrary
      // environment/header names. Key-based secret guessing is insufficient.
      for (const key of ["config", "mcpServers"]) {
        if (Object.prototype.hasOwnProperty.call(payload.params, key)) privateParams[key] = "[REDACTED]";
      }
      if (Object.keys(privateParams).length) logged = { ...payload, params: { ...payload.params, ...privateParams } };
    }
    if (payload.result && typeof payload.result === "object") {
      if (Object.prototype.hasOwnProperty.call(payload.result, "answers")) {
        logged = { ...logged, result: { ...payload.result, answers: "[REDACTED]" } };
      } else if (["accept", "decline", "cancel"].includes(payload.result.action) || ["accept", "decline", "cancel"].includes(payload.result.outcome)) {
        // Codex action and Grok outcome answers can both carry arbitrary private
        // form fields. Redact the logged copy; the bytes written to the CLI stay intact.
        logged = { ...logged, result: { ...payload.result,
          ...(Object.prototype.hasOwnProperty.call(payload.result, "content") ? { content: "[REDACTED]" } : {}),
          ...(Object.prototype.hasOwnProperty.call(payload.result, "_meta") ? { _meta: "[REDACTED]" } : {}) } };
      }
    }
    this.onEvent({ type: "rpc_out", message: diagnosticMessage(logged) });
    this.proc.stdin.write(line);
  }

  notify(method, params) {
    const obj = { method, params };
    if (this.includeJsonrpc) obj.jsonrpc = "2.0";
    this.sendRaw(obj);
  }

  respond(id, result) {
    const obj = { id, result };
    if (this.includeJsonrpc) obj.jsonrpc = "2.0";
    this.sendRaw(obj);
  }

  respondError(id, code, message) {
    const obj = { id, error: { code, message } };
    if (this.includeJsonrpc) obj.jsonrpc = "2.0";
    this.sendRaw(obj);
  }

  request(method, params, timeoutMs = 30000, options = {}) {
    const id = this.nextId++;
    const obj = { id, method, params };
    return new Promise((resolve, reject) => {
      let remaining = timeoutMs;
      let runningSince = null;
      const pending = { resolve, reject, timer: null, method, refreshTimeout: null };
      const expire = () => {
        this.pending.delete(id);
        if (typeof options.onLateResponse === "function") {
          this.latePending.set(id, options.onLateResponse);
          if (this.latePending.size > 128) this.latePending.delete(this.latePending.keys().next().value);
        }
        const stderrLines = this.stderrText
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        const stderrTail = stderrLines.slice(-2).join(" | ").slice(0, 280);
        const detail = stderrTail ? `${method} timed out after ${timeoutMs}ms (${stderrTail})` : `${method} timed out after ${timeoutMs}ms`;
        reject(Object.assign(new Error(detail), {
          code: "REQUEST_TIMEOUT",
          ...(stderrTail ? { stderrTail } : {}),
          errorInfo: { category: "timeout", executionEnded: null },
        }));
      };
      const refreshTimeout = () => {
        clearTimeout(pending.timer);
        pending.timer = null;
        if (!this.pending.has(id) || timeoutMs === 0) return;
        const now = performance.now();
        if (runningSince !== null) remaining -= Math.max(0, now - runningSince);
        runningSince = null;
        if (options.pauseTimeout && options.pauseTimeout()) return;
        if (remaining <= 0) return expire();
        runningSince = now;
        pending.timer = setTimeout(() => {
          remaining = 0;
          runningSince = null;
          refreshTimeout();
        }, remaining);
      };
      pending.refreshTimeout = refreshTimeout;
      this.pending.set(id, pending);
      refreshTimeout();
      try {
        this.sendRaw(obj);
      } catch (err) {
        clearTimeout(pending.timer);
        this.pending.delete(id);
        reject(err);
        return;
      }
      options.onSent?.();
    });
  }

  refreshRequestTimeouts() {
    for (const pending of this.pending.values()) pending.refreshTimeout?.();
  }

  _rejectAll(err) {
    for (const [id, pending] of this.pending.entries()) {
      clearTimeout(pending.timer);
      pending.reject(err);
      this.pending.delete(id);
    }
  }

  _failTransport(err) {
    this.closed = true;
    this.transportError = this.transportError || err;
    for (const request of this.serverRequests.values()) request.resolved = true;
    this.serverRequests.clear();
    this._rejectAll(this.transportError);
  }

  _emitTransportClosed() {
    if (this.transportClosedNotified) return;
    this.transportClosedNotified = true;
    this.onEvent({ type: "transport_closed" });
  }

  close(signal = "SIGTERM") {
    if (!this.closePromise) this.closePromise = this._close(signal).then(result => {
      if (!result.processExitConfirmed) this.closePromise = null;
      return result;
    }, err => { this.closePromise = null; throw err; });
    return this.closePromise;
  }

  async _close(signal) {
    const already = this.closed;
    this._failTransport(new Error(`${this.name} transport closed by client`));
    if (!already) this._emitTransportClosed();
    try {
      if (this.rl) this.rl.close();
    } catch (_) {}
    // Capture children while their original parent is still identifiable.
    // Skip redundant pre-kill inventory when the root already exited: cleanup()
    // immediately samples right below.
    const rootStillRunning = () => this.proc && this.spawnState !== "failed" && this.exitCode == null && this.exitSignal == null;
    if (this.ownedProcessTree && rootStillRunning()) {
      try { await this.ownedProcessTree.snapshot(); }
      catch (_) { this.onEvent({ type: "process_inventory_error", message: "process_inventory_unavailable" }); }
    }
    // The root may have exited while the shared inventory was in flight.
    if (rootStillRunning()) {
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          if (this.spawnState !== "pending") {
            try { this.proc.kill("SIGKILL"); } catch (_) {}
          }
          resolve();
        }, 3000);
        const done = () => {
          clearTimeout(t);
          resolve();
        };
        // close() may race the asynchronous spawn error.
        if (this.spawnState === "pending") return this.proc.once("error", done);
        this.proc.once("exit", done);
        try {
          this.proc.kill(signal);
        } catch (_) {
          clearTimeout(t);
          resolve();
        }
      });
    }
    const processTree = this.ownedProcessTree ? await this.ownedProcessTree.cleanup() : null;
    const exited = !rootStillRunning();
    return {
      closeRequested: true,
      exited,
      exitCode: this.exitCode,
      exitSignal: this.exitSignal,
      rootProcessExitConfirmed: exited,
      processExitConfirmed: exited && (!processTree || !processTree.supported || processTree.observedReleased),
      processTree,
    };
  }
}

module.exports = { JsonRpcStdioClient };
