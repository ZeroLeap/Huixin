"use strict";

const { spawn } = require("child_process");
const { withSystemProxyEnvAsync } = require("./system-proxy");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { parseModels, groupAgyModels } = require("./agy-acp-shim");

const cache = new Map();
const CACHE_MS = 5 * 60 * 1000;
const LOCAL_CATALOG_TTL_MS = 6 * 60 * 60 * 1000;
const LOCAL_CATALOG_MAX_BYTES = 4 * 1024 * 1024;

function catalogText(value, max = 256) {
  return typeof value === "string" && value.trim() && !/[\x00-\x1f]/.test(value) ? value.trim().slice(0, max) : null;
}

// Only a known non-auth catalog is read. In particular Grok's similarly named
// file contains api_key entries and must not be treated as a public model list.
async function readLocalNativeCatalog(id, options) {
  if (id !== "codex") return null;
  const opts = options || {};
  if (opts.signal && opts.signal.aborted) throw abortError(opts.signal);
  const home = opts.codexHome || process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  if (typeof home !== "string" || !home || home.includes("\0")) return null;
  const file = path.join(home, "models_cache.json");
  let handle;
  let raw;
  try {
    const stat = await fs.promises.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > LOCAL_CATALOG_MAX_BYTES) return null;
    handle = await fs.promises.open(file, "r");
    const buffer = Buffer.alloc(LOCAL_CATALOG_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > LOCAL_CATALOG_MAX_BYTES) return null;
    raw = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
  } catch (_) {
    return null;
  } finally {
    if (handle) await handle.close();
  }
  if (opts.signal && opts.signal.aborted) throw abortError(opts.signal);
  if (!raw || !Array.isArray(raw.models) || raw.models.length > 1000) return null;
  const models = [];
  const seen = new Set();
  for (const entry of raw.models) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const model = catalogText(entry.slug);
    if (!model || seen.has(model) || (!opts.includeHidden && entry.visibility && entry.visibility !== "list")) continue;
    seen.add(model);
    const supportedEfforts = [];
    for (const level of Array.isArray(entry.supported_reasoning_levels) ? entry.supported_reasoning_levels : []) {
      const effort = catalogText(typeof level === "string" ? level : level && level.effort, 64);
      if (effort && !supportedEfforts.some(existing => existing.id === effort)) supportedEfforts.push({ id: effort, name: effort });
    }
    const defaultEffort = catalogText(entry.default_reasoning_level, 64);
    models.push({ id: model, model, name: catalogText(entry.display_name) || model,
      description: catalogText(entry.description, 500) || "", isDefault: false, hidden: entry.visibility === "hide",
      defaultEffort: supportedEfforts.some(level => level.id === defaultEffort) ? defaultEffort : null,
      supportedEfforts, efforts: supportedEfforts.map(level => level.id),
      inputModalities: Array.isArray(entry.input_modalities) ? entry.input_modalities.map(value => catalogText(value, 64)).filter(Boolean) : null,
      supportsReasoningEffortUpdates: typeof entry.supports_reasoning_effort_updates === "boolean" ? entry.supports_reasoning_effort_updates : null,
      contextWindow: Number.isFinite(entry.context_window) && entry.context_window > 0 ? entry.context_window : null });
  }
  if (!models.length) return null;
  const fetched = typeof raw.fetched_at === "string" ? Date.parse(raw.fetched_at) : NaN;
  const now = typeof opts.now === "function" ? Number(new Date(opts.now())) : Date.now();
  const age = now - fetched;
  const ttl = Number.isFinite(opts.ttlMs) && opts.ttlMs >= 0 ? opts.ttlMs : LOCAL_CATALOG_TTL_MS;
  return { models, currentModel: null, currentEffort: null, catalogSource: "codex-local-cache", catalogScope: "engine",
    catalogFetchedAt: Number.isFinite(fetched) ? new Date(fetched).toISOString() : null,
    catalogVersion: catalogText(raw.client_version, 80), stale: !Number.isFinite(age) || age > ttl || age < -300000,
    catalogOnly: true, authValidated: false };
}

function parseGrokModels(text) {
  const models = [];
  let current = null;
  for (const line of String(text || "").split(/\r?\n/)) {
    const def = line.match(/Default model:\s+(\S+)/i);
    if (def) current = def[1];
    const m = line.match(/^\s*[\*\-]\s+([a-z0-9][a-z0-9._+-]*)/i);
    if (!m) continue;
    const id = m[1];
    models.push({
      id,
      model: id,
      name: id,
      isDefault: /\*/.test(line) || id === current,
      // The CLI's plain model list does not advertise per-model effort values.
      // Keep them unknown instead of copying one fixed list to every model.
      supportedEfforts: [],
      efforts: [],
      defaultEffort: null,
    });
  }
  return models;
}

function abortError(signal) {
  if (signal && signal.reason instanceof Error) return signal.reason;
  const err = new Error("模型列表读取已取消，请重新刷新");
  err.code = "ABORT_ERR";
  return err;
}

async function spawnList(command, args, timeoutMs, options) {
  const opts = options || {};
  const spawnChild = opts.spawn || spawn;
  const schedule = opts.setTimeout || setTimeout;
  const unschedule = opts.clearTimeout || clearTimeout;
  if (opts.signal && opts.signal.aborted) throw abortError(opts.signal);
  if (!command) return "";
  const env = opts.spawn ? (opts.env || process.env) : await withSystemProxyEnvAsync(opts.env || process.env);
  if (opts.signal && opts.signal.aborted) throw abortError(opts.signal);
  return new Promise((resolve, reject) => {
    if (opts.signal && opts.signal.aborted) return reject(abortError(opts.signal));
    const chunks = [];
    let child;
    try {
      child = spawnChild(command, args, {
        windowsHide: true,
        shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(String(command)),
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (_) {
      return resolve("");
    }
    let finished = false;
    let killed = false;
    let timer = null;
    const take = (buf) => { if (!finished) chunks.push(Buffer.from(buf)); };
    const finish = (text, error) => {
      if (finished) return;
      finished = true;
      if (timer != null) unschedule(timer);
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
      if (child.stdout) child.stdout.removeListener("data", take);
      if (child.stderr) child.stderr.removeListener("data", take);
      if (error) reject(error);
      else resolve(text);
    };
    const kill = () => {
      if (killed) return;
      killed = true;
      try { child.kill(); } catch (_) {}
    };
    const onAbort = () => {
      // A close event from kill must not turn cancellation into a successful read.
      finish("", abortError(opts.signal));
      kill();
    };
    if (child.stdout) child.stdout.on("data", take);
    if (child.stderr) child.stderr.on("data", take);
    child.on("error", () => finish(""));
    child.on("close", (code) => {
      finish(code === 0 ? (chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0)).toString("utf8") : "");
    });
    if (opts.signal) opts.signal.addEventListener("abort", onAbort, { once: true });
    timer = schedule(() => {
      // A process that ignores termination must not keep refresh requests open.
      finish("");
      kill();
    }, timeoutMs || 15000);
    if (opts.signal && opts.signal.aborted) onAbort();
  });
}

async function listNativeModels(id, command, options) {
  const opts = options || {};
  const now = typeof opts.now === "function" ? opts.now : Date.now;
  if (opts.signal && opts.signal.aborted) throw abortError(opts.signal);
  const key = id + "::" + String(command || "");
  const hit = cache.get(key);
  if (!opts.force && hit && now() - hit.at < CACHE_MS) return hit.models;
  let models = [];
  if (id === "antigravity") {
    const text = await spawnList(command, ["models"], 20000, opts);
    models = groupAgyModels(parseModels(text));
  } else if (id === "grok") {
    const text = await spawnList(command, ["models"], 12000, opts);
    models = parseGrokModels(text);
  }
  if (opts.signal && opts.signal.aborted) throw abortError(opts.signal);
  if (models.length) cache.set(key, { at: now(), models });
  return models;
}

module.exports = { parseGrokModels, listNativeModels, parseModels, readLocalNativeCatalog, LOCAL_CATALOG_TTL_MS };
