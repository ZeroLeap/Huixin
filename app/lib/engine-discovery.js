"use strict";

const fs = require("fs");
const path = require("path");
const { createAsyncCliResolver } = require("../../probes/lib/resolve-cli");
const { redactString } = require("../../probes/lib/redact");

const ENGINE_SCAN_TTL_MS = 60000;

function loginSummary(result) {
  const text = redactString(String(result && (result.stdout || result.stderr) || "")).slice(0, 200);
  const lower = text.toLowerCase();
  return { status: /not logged|logged out|unauthenticated/.test(lower) ? "logged_out" : /logged in/.test(lower) ? "logged_in" : "unknown", detail: text || null };
}

function createEngineScanner(options) {
  const opts = options || {};
  const clock = opts.now || opts.resolverOptions && opts.resolverOptions.now || Date.now;
  const resolver = opts.resolver || createAsyncCliResolver({ ...(opts.resolverOptions || {}), ...(opts.fs ? { fs: opts.fs } : {}) });
  const filesystem = opts.fs || opts.resolverOptions && opts.resolverOptions.fs || fs;
  const resolveRows = typeof opts.resolveEngines === "function" ? opts.resolveEngines : null;
  let cache = { rows: null, at: 0 };
  const probes = new Map();
  const partial = new Map();
  let inFlight = null;
  let error = null;
  let closed = false;
  let closePromise;
  let rejectClosed;
  const closedResult = new Promise((resolve, reject) => { rejectClosed = reject; });
  closedResult.catch(() => {});

  function normalizeRows(rows) {
    return (Array.isArray(rows) ? rows : []).filter((row) => row && row.id).map((row) => ({
      ...row,
      command: row.command || row.spawnCommand || null,
      cli: row.cli || { ...row, spawnCommand: row.spawnCommand || row.command || null },
    }));
  }

  function peek() {
    return cache.rows || (partial.size ? [...partial.values()] : null);
  }

  // A task only needs its own CLI. Share that lookup with inventory scans
  // without marking a partial inventory as freshly scanned.
  function probe(id) {
    if (probes.has(id)) return probes.get(id);
    const pending = Promise.race([Promise.resolve().then(() => {
      if (closed) throw new Error("引擎探测已关闭");
      return id === "codex" ? resolver.resolveCodexAsync() : resolver.resolveGrokAsync();
    }), closedResult]).then(cli => {
      if (closed) throw new Error("引擎探测已关闭");
      const row = {
        id, name: id === "codex" ? "Codex" : "Grok", found: Boolean(cli.found),
        command: cli.found ? cli.spawnCommand : null, versionText: cli.versionText || "", cli,
        ...(id === "codex" ? { protocol: "codex", auth: loginSummary(cli.loginStatus) } : { protocol: "acp" }),
      };
      if (!cache.rows) partial.set(id, row);
      return row;
    }).finally(() => probes.delete(id));
    probes.set(id, pending);
    return pending;
  }

  async function readRows() {
    if (resolveRows) return normalizeRows(await resolveRows());
    const results = await Promise.allSettled([probe("codex"), probe("grok")]);
    const failed = results.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
    return results.map((result) => result.value);
  }

  function status() {
    return { scannedAt: cache.rows ? new Date(cache.at).toISOString() : null, scanning: Boolean(inFlight || probes.size), ...(error ? { error } : {}) };
  }

  function refresh(work) {
    if (inFlight) return inFlight;
    if (closed) return Promise.reject(new Error("引擎探测已关闭"));
    inFlight = Promise.resolve().then(() => Promise.race([work === undefined ? readRows() : work, closedResult])).then((rows) => {
      if (closed) throw new Error("引擎探测已关闭");
      cache = { at: clock(), rows: normalizeRows(rows) };
      partial.clear();
      error = null;
      return cache.rows;
    }).catch((failure) => {
      error = "引擎探测失败：" + String(failure && failure.message || failure).slice(0, 300) + "，请重新检测";
      if (cache.rows && !closed) return cache.rows;
      throw new Error(error);
    }).then((rows) => { inFlight = null; return rows; }, (failure) => { inFlight = null; throw failure; });
    return inFlight;
  }

  function scan(force) {
    if (closed) return Promise.reject(new Error("引擎探测已关闭"));
    if (!force && cache.rows) {
      if (clock() - cache.at >= ENGINE_SCAN_TTL_MS) refresh().catch(() => {});
      return Promise.resolve(cache.rows);
    }
    return refresh();
  }

  async function isFile(command) {
    if (!command) return false;
    if (!path.isAbsolute(command)) return true;
    if (!opts.fs && typeof resolver.isFile === "function") return resolver.isFile(command);
    try {
      if (filesystem.promises && typeof filesystem.promises.stat === "function") return (await filesystem.promises.stat(command)).isFile();
      if (!filesystem.existsSync(command)) return false;
      return typeof filesystem.statSync !== "function" || filesystem.statSync(command).isFile();
    } catch (_) { return false; }
  }

  async function resolveEngine(id, options) {
    if (closed) throw new Error("引擎探测已关闭");
    const command = options && options.command;
    if (command && await isFile(command)) {
      const cached = peek()?.find((row) => row.id === id && row.command === command);
      return cached ? { ...cached.cli, found: true, spawnCommand: command } : { found: true, spawnCommand: command, nativeExe: /\.exe$/i.test(command) ? command : null };
    }
    if (command) {
      const failure = new Error("配置的命令行文件不存在，请检查接入配置或清空命令路径后重新检测");
      failure.code = "ENGINE_NOT_FOUND";
      throw failure;
    }
    let row = peek()?.find((item) => item.id === id);
    if (row?.found && await isFile(row.command)) return { ...row.cli, found: true, spawnCommand: row.command };
    if (!resolveRows && (id === "codex" || id === "grok")) {
      try {
        row = await probe(id);
      } catch (failure) {
        throw new Error("引擎探测失败：" + String(failure && failure.message || failure).slice(0, 300) + "，请重新检测");
      }
      if (cache.rows) cache.rows = cache.rows.map(item => item.id === id ? row : item);
    } else {
      const rows = await scan(Boolean(cache.rows));
      row = rows.find((item) => item.id === id);
    }
    if (!row || !row.found || !await isFile(row.command)) {
      const failure = new Error(id === "codex" ? "未找到 Codex CLI，请安装后重新检测" : id === "grok" ? "未找到 Grok CLI，请安装后重新检测" : "未找到这个智能体的命令行，请检查接入配置");
      failure.code = "ENGINE_NOT_FOUND";
      throw failure;
    }
    return { ...row.cli, found: true, spawnCommand: row.command };
  }

  function close() {
    if (closePromise) return closePromise;
    closed = true;
    rejectClosed(new Error("引擎探测已关闭"));
    inFlight = null;
    closePromise = Promise.resolve().then(async () => {
      if (typeof resolver.close === "function") await resolver.close();
      // An injected reader may never settle; invalidating closed prevents its late result from being cached.
    });
    return closePromise;
  }

  // Old programmatic registry tests inject a synchronous fake resolver. Prime it
  // exactly once so list() can remain synchronous while only reading this cache.
  if (resolveRows) {
    try {
      const initial = resolveRows();
      if (Array.isArray(initial)) cache = { rows: normalizeRows(initial), at: clock() };
      else if (initial && typeof initial.then === "function") refresh(initial).catch(() => {});
    } catch (failure) { error = "引擎探测失败：" + String(failure && failure.message || failure).slice(0, 300) + "，请重新检测"; }
  }

  return { scan, peek, status, isFile, resolveEngine, commandFor: async (id, options) => (await resolveEngine(id, options)).spawnCommand, close };
}

module.exports = { createEngineScanner, ENGINE_SCAN_TTL_MS };
