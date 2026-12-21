"use strict";

const { spawn } = require("child_process");
const crypto = require("crypto");
const path = require("path");
const { assertInsideAuthorized } = require("../../probes/lib/paths");
const { ownedProcesses } = require("../../probes/lib/owned-process-tree");

const DEFAULT_OUTPUT_LIMIT = 1024 * 1024;

function rpcError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function envFrom(params) {
  const env = { ...process.env };
  const extra = params && params.env;
  if (Array.isArray(extra)) {
    for (const item of extra) {
      if (!item || typeof item.name !== "string" || !item.name) continue;
      env[item.name] = item.value == null ? "" : String(item.value);
    }
  } else if (extra && typeof extra === "object") {
    for (const [name, value] of Object.entries(extra)) {
      if (!name) continue;
      env[name] = value == null ? "" : String(value);
    }
  }
  return env;
}

function settleWaiters(rec) {
  const status = { exitCode: rec.exitCode, signal: rec.signal || null };
  const waiters = rec.waiters;
  rec.waiters = [];
  for (const waiter of waiters) {
    try { waiter(status); } catch (_) {}
  }
}

function appendOutput(rec, chunk) {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
  if (!buf.length) return;
  rec.bytes += buf.length;
  if (rec.interactive) {
    const tail = buf.subarray(-rec.limit);
    const keep = Math.max(0, rec.limit - tail.length);
    rec.output = Buffer.concat([rec.output.subarray(Math.max(0, rec.output.length - keep)), tail]);
    rec.truncated = rec.bytes > rec.limit;
    return;
  }
  if (rec.output.length >= rec.limit) {
    rec.truncated = true;
    return;
  }
  const room = rec.limit - rec.output.length;
  if (buf.length > room) {
    rec.output = Buffer.concat([rec.output, buf.slice(0, room)]);
    rec.truncated = true;
    return;
  }
  rec.output = Buffer.concat([rec.output, buf]);
}

function createTerminalManager(options) {
  const opts = options || {};
  const projectRoot = opts.projectRoot;
  const onEvent = opts.onEvent || (() => {});
  const terminals = new Map();
  const coverageWarnings = new Map();
  const spawnProcess = opts.spawn || spawn;
  const processRegistry = opts.processRegistry || ownedProcesses;
  const defaultTimeout = Number(opts.closeTimeoutMs) > 0 ? Number(opts.closeTimeoutMs) : 3000;
  let closing = false;

  function owned(terminalId) {
    const rec = terminals.get(terminalId);
    if (!rec) throw rpcError(-32602, `unknown terminal: ${terminalId}`);
    return rec;
  }

  function create(params) {
    if (closing) throw rpcError(-32603, "terminal manager is closing");
    const p = params || {};
    const command = p.command;
    if (!command || typeof command !== "string") {
      throw rpcError(-32602, "terminal/create requires command");
    }
    const args = Array.isArray(p.args) ? p.args.map((a) => String(a)) : [];
    const requestedCwd = p.cwd || projectRoot;
    const check = assertInsideAuthorized(projectRoot, requestedCwd, { create: false });
    if (!check.ok) {
      throw rpcError(-32602, `cwd outside project: ${check.reason || "refused"}`);
    }
    const cwd = check.realPath || path.resolve(requestedCwd);
    const limit = Number(p.outputByteLimit) > 0 ? Number(p.outputByteLimit) : DEFAULT_OUTPUT_LIMIT;
    const terminalId = `term_${crypto.randomBytes(8).toString("hex")}`;
    let proc;
    const startedAt = Date.now();
    try {
      proc = spawnProcess(command, args, {
        cwd,
        env: envFrom(p),
        stdio: [opts.interactiveInput ? "pipe" : "ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      throw rpcError(-32603, `failed to create terminal: ${err && err.message ? err.message : err}`);
    }
    const rec = {
      terminalId,
      interactive: opts.interactiveInput === true,
      command,
      args,
      cwd,
      proc,
      output: Buffer.alloc(0),
      bytes: 0,
      limit,
      truncated: false,
      exited: false,
      exitCode: null,
      signal: null,
      waiters: [],
      processTree: processRegistry.track(proc, { startedAt }),
      cleanupPromise: null,
    };
    terminals.set(terminalId, rec);
    if (rec.interactive) {
      rec.started = new Promise((resolve, reject) => {
        proc.once("spawn", resolve);
        proc.once("error", reject);
      });
      rec.started.catch(() => {});
    }
    onEvent({ type: "terminal_create", terminalId, command, cwd, pid: proc.pid });
    proc.stdout.on("data", (buf) => appendOutput(rec, buf));
    proc.stderr.on("data", (buf) => appendOutput(rec, buf));
    if (rec.interactive) proc.stdin.on("error", err => { rec.inputError = err; });
    proc.on("error", (err) => {
      rec.spawnError = String(err && err.message ? err.message : err);
      // An error can be a failed kill on a still-running child. Only an actual
      // spawn failure (no PID was ever created) proves there is no root to reap.
      if (!Number.isInteger(proc.pid) || proc.pid <= 0) {
        rec.spawnFailed = true;
        rec.exited = true;
        rec.exitCode = 1;
        rec.signal = null;
        settleWaiters(rec);
      }
    });
    proc.on("exit", (code, signal) => {
      rec.exited = true;
      rec.exitCode = code;
      rec.signal = signal;
      settleWaiters(rec);
      onEvent({ type: "terminal_exit", terminalId, exitCode: code, signal });
    });
    return { terminalId };
  }

  function output(params) {
    const rec = owned(params && params.terminalId);
    return {
      output: rec.output.toString("utf8"),
      ...(rec.interactive ? { bytes: rec.bytes, error: rec.spawnError || null } : {}),
      truncated: Boolean(rec.truncated),
      exitStatus: rec.exited ? { exitCode: rec.exitCode, signal: rec.signal || null } : null,
    };
  }

  async function write(params) {
    const rec = owned(params.terminalId);
    if (!rec.interactive || rec.exited || rec.cleanupPromise || rec.inputError || !rec.proc.stdin.writable) throw rpcError(-32602, "终端输入已关闭");
    await new Promise((resolve, reject) => rec.proc.stdin.write(params.input, err => err ? reject(err) : resolve()));
  }

  function waitForExit(params) {
    const rec = owned(params && params.terminalId);
    if (rec.exited) return { exitCode: rec.exitCode, signal: rec.signal || null };
    return new Promise((resolve) => {
      rec.waiters.push(resolve);
    });
  }

  function waitExit(rec, timeoutMs) {
    if (rec.exited) return Promise.resolve(true);
    return new Promise(resolve => {
      const done = () => { clearTimeout(timer); rec.proc.removeListener("exit", done); resolve(rec.exited); };
      const timer = setTimeout(done, timeoutMs);
      rec.proc.once("exit", done);
      if (rec.exited) done();
    });
  }

  function cleanup(rec, timeoutMs = defaultTimeout) {
    if (!rec.cleanupPromise) rec.cleanupPromise = (async () => {
      // Inventory before requesting root exit preserves observed ancestry.
      try { await rec.processTree.snapshot(); } catch (_) {}
      if (!rec.exited) {
        try { rec.proc.kill("SIGTERM"); } catch (_) {}
        if (!await waitExit(rec, timeoutMs)) {
          try { rec.proc.kill("SIGKILL"); } catch (_) {}
        }
      }
      let processTree;
      try { processTree = await rec.processTree.cleanup(); }
      catch (_) { processTree = { supported: true, observedReleased: false, error: "process_inventory_unavailable" }; }
      if (!rec.exited) await waitExit(rec, timeoutMs);
      const rootProcessExitConfirmed = rec.exited;
      // A root that really exited before its first inventory has no remaining
      // observed target. Release its dead host handle with an explicit unknown
      // tree boundary; do not turn that boundary into full cleanup success.
      const coverageIncomplete = !rec.spawnFailed && (processTree.supported === false
        || processTree.terminalUnobservedExit === true || processTree.coverageIncomplete === true);
      const terminalUnobservedExit = processTree.terminalUnobservedExit === true
        && processTree.coverageIncomplete === true && Array.isArray(processTree.remaining)
        && processTree.remaining.length === 0;
      const observedTargetsReleased = rootProcessExitConfirmed && (rec.spawnFailed
        || processTree.supported === false || processTree.observedReleased === true
        || terminalUnobservedExit);
      const processExitConfirmed = observedTargetsReleased && !coverageIncomplete;
      const result = { terminalId: rec.terminalId, rootProcessExitConfirmed, processExitConfirmed,
        observedTargetsReleased, cleanupVerified: processExitConfirmed, coverageIncomplete,
        spawnFailed: Boolean(rec.spawnFailed), processTree,
        descendants: coverageIncomplete ? "unknown" : "observed_best_effort" };
      rec.lastCleanup = result;
      if (coverageIncomplete && observedTargetsReleased) coverageWarnings.set(rec.terminalId, result);
      return result;
    })().finally(() => { rec.cleanupPromise = null; });
    return rec.cleanupPromise;
  }

  async function kill(params) {
    const result = await cleanup(owned(params && params.terminalId));
    if (!result.observedTargetsReleased) throw cleanupError(result);
    return {};
  }

  function cleanupError(result) {
    return Object.assign(rpcError(-32603, "terminal process release is unconfirmed; retry cleanup"),
      { cleanup: result, cleanupCode: "TERMINAL_EXIT_UNCONFIRMED" });
  }

  async function release(params) {
    const rec = owned(params && params.terminalId);
    const result = await cleanup(rec);
    if (!result.observedTargetsReleased) throw cleanupError(result);
    terminals.delete(rec.terminalId);
    return {};
  }

  async function closeAll(timeoutMs = defaultTimeout) {
    closing = true;
    const recs = [...terminals.values()];
    const results = await Promise.all(recs.map(async rec => {
      const result = await cleanup(rec, timeoutMs);
      if (result.observedTargetsReleased) terminals.delete(rec.terminalId);
      return result;
    }));
    const summaries = [...new Map([...coverageWarnings, ...results.map(result => [result.terminalId, result])]).values()];
    const observedTargetsReleased = terminals.size === 0;
    const coverageIncomplete = summaries.some(result => result.coverageIncomplete);
    const processExitConfirmed = observedTargetsReleased && summaries.every(result => result.processExitConfirmed);
    return { rootProcessExitConfirmed: summaries.every(result => result.rootProcessExitConfirmed),
      observedTargetsReleased, processExitConfirmed, cleanupVerified: processExitConfirmed, coverageIncomplete,
      descendants: coverageIncomplete ? "unknown" : "observed_best_effort",
      remaining: [...terminals.keys()], terminals: summaries };
  }

  return {
    create,
    output,
    write,
    waitStarted(params) { return owned(params.terminalId).started; },
    waitForExit,
    kill,
    release,
    closeAll,
    has(id) { return terminals.has(id); },
    size() { return terminals.size; },
  };
}

module.exports = {
  createTerminalManager,
  DEFAULT_OUTPUT_LIMIT,
};
