"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { redactString } = require("../../probes/lib/redact");

const MODELS_TTL_MS = 6 * 60 * 60 * 1000;
const ENGINE_CATALOG_SOURCES = new Set(["codex-local-cache", "grok-cli-model-list", "antigravity-cli-model-list"]);
const NATIVE_METADATA_SOURCES = new Set(["session/new", "session/load", "session/resume", "config_option_update", "model_update", "session/set_config_option", "session/set_model"]);
const DISCOVERY_STATUSES = new Set(["not_started", "running", "ready", "empty", "failed", "unsupported", "auth_required", "unavailable"]);
let metadataWindow = Promise.resolve();
function inMetadataWindow(work) {
  const operation = metadataWindow.then(work, work);
  metadataWindow = operation.catch(() => {});
  return operation;
}

function fail(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function connectionChanged() {
  return Object.assign(fail(409, "模型目录读取期间接入配置已变化，请重新确认"), { code: "MODELS_CONNECTION_CHANGED" });
}

function isRecord(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalizeProjectPath(value, fallback) {
  if (value == null || value === "") value = fallback || os.homedir();
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
    throw fail(400, "项目路径必须是有效的字符串，请重新选择项目目录");
  }
  return path.resolve(value);
}

function keyOf(engineId, project) {
  // Windows paths are case insensitive; retain the original spelling for the CLI.
  return JSON.stringify([engineId, process.platform === "win32" ? project.toLowerCase() : project]);
}

function refreshError(error) {
  const message = error && error.message ? error.message : String(error || "未能读取模型列表");
  return {
    code: error && error.code ? String(error.code) : "MODELS_REFRESH_FAILED",
    message: `模型列表刷新失败：${redactString(String(message)).slice(0, 500)}，请稍后刷新重试`,
  };
}

function validData(data, engineId) {
  return isRecord(data) && Array.isArray(data.models) && !data.error
    && (data.engineId == null || data.engineId === engineId)
    && (data.id == null || data.id === engineId);
}

function metadataText(value, limit = 256) {
  return typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= limit && !/[\x00-\x1f\x7f]/.test(value) ? value : null;
}

// Native config can contain unrelated settings or private extension fields.
// Cache only the projected model IDs and exact explicitly advertised choices.
function nativeData(engineId, state, context) {
  if (!isRecord(state) || !Array.isArray(state.models) || state.models.length > 1000
    || !isRecord(context) || !NATIVE_METADATA_SOURCES.has(context.source)
    || !metadataText(context.nativeId) || !metadataText(context.bindingVersion, 128)
    || context.agentVersion != null && !metadataText(context.agentVersion, 128)) throw fail(400, "原生模型元数据或作用域无效");
  const models = [], seen = new Set();
  for (const raw of state.models) {
    if (!isRecord(raw) || raw.hidden === true) continue;
    const id = metadataText(raw.id || raw.model);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const supportedEfforts = [], efforts = Array.isArray(raw.supportedEfforts) ? raw.supportedEfforts : raw.efforts;
    for (const value of Array.isArray(efforts) ? efforts.slice(0, 32) : []) {
      const effort = metadataText(typeof value === "string" ? value : value && value.id, 64);
      if (effort && !supportedEfforts.some(item => item.id === effort)) supportedEfforts.push({ id: effort, name: metadataText(value && value.name) || effort });
    }
    models.push({ id, model: id, name: metadataText(raw.name) || id, supportedEfforts,
      efforts: supportedEfforts.map(item => item.id), defaultEffort: supportedEfforts.some(item => item.id === raw.defaultEffort) ? raw.defaultEffort : null,
      ...(typeof raw.effortSupportKnown === "boolean" ? { effortSupportKnown: raw.effortSupportKnown } : {}) });
  }
  const currentModel = models.some(model => model.id === state.currentModel) ? state.currentModel : null;
  const current = models.find(model => model.id === currentModel);
  return { engineId, id: engineId, protocol: "acp", models, currentModel,
    currentEffort: current && current.efforts.includes(state.currentEffort) ? state.currentEffort : null,
    complete: state.complete === true, advertised: models.length > 0, error: null,
    catalogSource: "native-session-config", catalogScope: "project", catalogOnly: true, authValidated: false,
    nativeMetadata: { source: context.source, nativeId: context.nativeId, bindingVersion: context.bindingVersion,
      agentVersion: context.agentVersion || null, scope: "project" } };
}

// Bootstrap is a public boundary, not a serialization of stored RPC/config data.
function publicCatalog(data, namesOnly = false) {
  const models = [], seen = new Set();
  for (const raw of Array.isArray(data.models) ? data.models.slice(0, 1000) : []) {
    if (!isRecord(raw) || raw.hidden === true) continue;
    const id = metadataText(raw.id || raw.model);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const row = { id, model: id, name: metadataText(raw.name) || id };
    if (!namesOnly) {
      const choices = Array.isArray(raw.supportedEfforts) ? raw.supportedEfforts : raw.efforts;
      row.supportedEfforts = [];
      for (const value of Array.isArray(choices) ? choices.slice(0, 32) : []) {
        const effort = metadataText(typeof value === "string" ? value : value && value.id, 64);
        if (effort && !row.supportedEfforts.some(item => item.id === effort)) row.supportedEfforts.push({ id: effort, name: metadataText(value && value.name) || effort });
      }
      row.efforts = row.supportedEfforts.map(item => item.id);
      row.defaultEffort = row.efforts.includes(raw.defaultEffort) ? raw.defaultEffort : null;
      for (const key of ["effortSupportKnown", "isDefault", "hidden"]) if (typeof raw[key] === "boolean") row[key] = raw[key];
      if (metadataText(raw.description, 2000)) row.description = raw.description;
      if (Array.isArray(raw.inputModalities)) row.inputModalities = raw.inputModalities.filter(value => metadataText(value, 64)).slice(0, 32);
    }
    models.push(row);
  }
  const currentModel = !namesOnly && models.some(row => row.id === data.currentModel) ? data.currentModel : null;
  const current = models.find(row => row.id === currentModel);
  return { models, currentModel, currentEffort: current && current.efforts.includes(data.currentEffort) ? data.currentEffort : null,
    catalogOnly: true, authValidated: false,
    ...Object.fromEntries(["protocol", "catalogSource", "catalogScope"].filter(key => metadataText(data[key], 128)).map(key => [key, data[key]])),
    complete: !namesOnly && data.complete === true, advertised: models.length > 0 };
}

function createModelsCache(options) {
  const opts = options || {};
  const readModels = opts.readModels || opts.reader;
  if (typeof readModels !== "function") throw new TypeError("模型缓存需要 readModels 读取函数");
  if (typeof opts.dataDir !== "string" || !opts.dataDir || opts.dataDir.includes("\0")) {
    throw new TypeError("模型缓存需要有效的 dataDir 数据目录");
  }
  const file = path.join(opts.dataDir, "cache", "models.json");
  const now = typeof opts.now === "function" ? opts.now : Date.now;
  const ttlMs = Number.isFinite(opts.ttlMs) && opts.ttlMs >= 0 ? opts.ttlMs : MODELS_TTL_MS;
  const entries = new Map();
  const runtimeEntries = new Map();
  const errors = new Map();
  const pending = new Map();
  const discoveryAttempts = new Map();
  const discovering = new Map();
  let closed = false;
  let writes = Promise.resolve();

  const ready = (async () => {
    let saved;
    try {
      saved = JSON.parse(await fs.promises.readFile(file, "utf8"));
    } catch (_) {
      // The catalog can be rebuilt when the file is absent or damaged.
      return;
    }
    if (closed || !isRecord(saved) || saved.version !== 1 || !Array.isArray(saved.entries)) return;
    for (const row of saved.entries) {
      if (!isRecord(row) || typeof row.engineId !== "string" || !row.engineId.trim()
        || row.engineId.includes("\0") || typeof row.project !== "string"
        || !path.isAbsolute(row.project) || row.project.includes("\0")
        || typeof row.fetchedAt !== "string" || !Number.isFinite(Date.parse(row.fetchedAt))
        || !validData(row.data, row.engineId)) continue;
      const project = normalizeProjectPath(row.project);
      const key = keyOf(row.engineId, project);
      const previous = entries.get(key);
      if (previous && Date.parse(previous.fetchedAt) > Date.parse(row.fetchedAt)) continue;
      const bindingVersion = metadataText(row.bindingVersion, 128);
      const data = bindingVersion
        && row.engineId === "antigravity"
        && row.data.catalogSource === "acp-session-model-state"
        && row.data.catalogScope === "project"
        ? { ...row.data, catalogScope: "engine" }
        : row.data;
      entries.set(key, {
        engineId: row.engineId,
        project,
        fetchedAt: new Date(row.fetchedAt).toISOString(),
        data,
        ...(bindingVersion ? { bindingVersion } : {}),
        ...(metadataText(row.configuredBindingVersion, 128) ? { configuredBindingVersion: row.configuredBindingVersion } : {}),
      });
    }
    for (const row of Array.isArray(saved.runtimeEntries) ? saved.runtimeEntries : []) {
      if (!isRecord(row) || !metadataText(row.engineId) || !isRecord(row.data) || !isRecord(row.data.nativeMetadata)
        || typeof row.project !== "string" || !path.isAbsolute(row.project) || row.project.includes("\0")
        || !Number.isFinite(Date.parse(row.fetchedAt))) continue;
      try {
        const project = normalizeProjectPath(row.project);
        const data = nativeData(row.engineId, row.data, row.data.nativeMetadata);
        runtimeEntries.set(keyOf(row.engineId, project), { engineId: row.engineId, project, fetchedAt: new Date(row.fetchedAt).toISOString(), data,
          ...(metadataText(row.configuredBindingVersion, 128) ? { configuredBindingVersion: row.configuredBindingVersion } : {}) });
      } catch (_) { /* Invalid cached metadata never becomes an advertised capability. */ }
    }
    for (const row of Array.isArray(saved.discoveries) ? saved.discoveries : []) {
      if (!isRecord(row) || !metadataText(row.engineId) || typeof row.project !== "string" || !path.isAbsolute(row.project)
        || row.project.includes("\0") || !DISCOVERY_STATUSES.has(row.status)
        || row.bindingVersion != null && !metadataText(row.bindingVersion, 128)) continue;
      const req = { engineId: row.engineId, project: normalizeProjectPath(row.project), bindingVersion: row.bindingVersion || null };
      req.key = keyOf(req.engineId, req.project);
      const interrupted = row.status === "running";
      discoveryAttempts.set(discoveryKey(req), { engineId: req.engineId, project: req.project, bindingVersion: req.bindingVersion,
        ...(metadataText(row.configuredBindingVersion, 128) ? { configuredBindingVersion: row.configuredBindingVersion } : {}),
        status: interrupted ? "failed" : row.status, attemptedAt: Number.isFinite(Date.parse(row.attemptedAt)) ? row.attemptedAt : null,
        completedAt: Number.isFinite(Date.parse(row.completedAt)) ? row.completedAt : null,
        ...(interrupted ? { error: { code: "MODEL_DISCOVERY_INTERRUPTED", message: "上次目录获取因服务退出而中断，请手动刷新" } }
          : row.error ? { error: discoveryProblem(row.error, row.status).error } : {}) });
    }
  })();

  function request(engineId, options) {
    if (closed) throw fail(503, "模型缓存已关闭，请重新启动服务后重试");
    if (typeof engineId !== "string" || !engineId.trim() || engineId.includes("\0")) {
      throw fail(400, "请指定有效的智能体");
    }
    if (options != null && !isRecord(options)) {
      throw fail(400, "模型列表请求参数必须是对象");
    }
    const project = normalizeProjectPath(options && options.project, defaultProject());
    const bindingVersion = typeof opts.getBindingVersion === "function" ? opts.getBindingVersion(engineId) : options && options.bindingVersion;
    return { engineId, project, key: keyOf(engineId, project), options: options || {}, bindingVersion,
      configuredBindingVersion: bindingIdentity(engineId).configuredBindingVersion };
  }

  function defaultProject() {
    return typeof opts.getDefaultProject === "function" ? opts.getDefaultProject() : opts.defaultProject;
  }

  function bindingIdentity(engineId) {
    if (typeof opts.getBindingIdentity !== "function") return { configuredBindingVersion: null,
      resolvedBindingVersion: typeof opts.getBindingVersion === "function" ? opts.getBindingVersion(engineId) : null };
    const value = opts.getBindingIdentity(engineId);
    return { configuredBindingVersion: metadataText(value && value.configuredBindingVersion, 128),
      resolvedBindingVersion: metadataText(value && value.resolvedBindingVersion, 128) };
  }

  function entryFor(req) {
    const direct = entries.get(req.key);
    const bindingOk = (entry) => configuredMatches(req, entry)
      && (!(entry.bindingVersion || connectionScoped(entry.data)) || sameBinding(req, entry.bindingVersion));
    const shareableLocal = (entry) => entry.data.catalogScope === "engine" && ENGINE_CATALOG_SOURCES.has(entry.data.catalogSource);
    const shareableBound = (entry) => entry.data.catalogScope === "engine" && bindingOk(entry);
    if (direct && !shareableLocal(direct) && !shareableBound(direct) && bindingOk(direct)) return direct;
    return [...entries.values()].reverse()
      .filter((entry) => entry.engineId === req.engineId && (shareableLocal(entry) || shareableBound(entry)))
      .sort((a, b) => Date.parse(b.fetchedAt) - Date.parse(a.fetchedAt))[0];
  }

  function connectionScoped(data, metadataDiscovery = false) {
    const localEngineCatalog = data.catalogScope === "engine" && ENGINE_CATALOG_SOURCES.has(data.catalogSource);
    return !localEngineCatalog && (metadataDiscovery || data.protocol === "acp" || data.catalogSource === "acp-session-model-state" || data.catalogSource === "codex-model-list-rpc");
  }

  function sameBinding(req, bindingVersion) {
    const current = typeof opts.getBindingVersion === "function" ? opts.getBindingVersion(req.engineId) : req.bindingVersion;
    const identity = bindingIdentity(req.engineId);
    return Boolean(metadataText(bindingVersion, 128) && bindingVersion === req.bindingVersion && bindingVersion === current
      && (typeof opts.getBindingIdentity !== "function" || bindingVersion === identity.resolvedBindingVersion
        && req.configuredBindingVersion === identity.configuredBindingVersion));
  }

  function configuredMatches(req, row) {
    return !row.configuredBindingVersion || row.configuredBindingVersion === bindingIdentity(req.engineId).configuredBindingVersion;
  }

  function identityPending(req) {
    const identity = bindingIdentity(req.engineId);
    return typeof opts.getBindingIdentity === "function" && identity.configuredBindingVersion && !identity.resolvedBindingVersion;
  }

  function pendingResponse(req) {
    const identity = bindingIdentity(req.engineId);
    if (!identityPending(req)) return null;
    const directRows = [entries.get(req.key), runtimeEntries.get(req.key)].filter(row => row
      && row.configuredBindingVersion === identity.configuredBindingVersion);
    const sharedRows = directRows.length ? [] : [...entries.values()].filter(row => row && row.engineId === req.engineId
      && row.data && row.data.catalogScope === "engine"
      && (ENGINE_CATALOG_SOURCES.has(row.data.catalogSource) || row.engineId === "antigravity")
      && row.configuredBindingVersion === identity.configuredBindingVersion);
    const rows = directRows.length ? directRows : sharedRows;
    const models = new Map();
    for (const row of rows) for (const model of publicCatalog(row.data, true).models) models.set(model.id, model);
    const last = rows.at(-1);
    const attempt = [...discoveryAttempts.values()].reverse().find(row => keyOf(row.engineId, row.project) === req.key
      && row.configuredBindingVersion === identity.configuredBindingVersion);
    const terminal = attempt && !["not_started", "running", "ready"].includes(attempt.status);
    const error = terminal && attempt.error ? discoveryProblem(attempt.error, attempt.status).error : null;
    return { engineId: req.engineId, id: req.engineId, project: req.project, models: [...models.values()], currentModel: null, currentEffort: null,
      catalogOnly: true, catalogScope: "project", authValidated: false, cached: true, stale: true, error,
      fetchedAt: last && last.fetchedAt || null, configuredBindingVersion: identity.configuredBindingVersion,
      observedBindingVersion: last && (last.bindingVersion || last.data.nativeMetadata && last.data.nativeMetadata.bindingVersion) || null,
      identityVerification: "pending", discovery: { status: terminal ? attempt.status : "not_started", canDiscover: false, identityPending: true,
        ...(terminal ? { attemptedAt: attempt.attemptedAt, completedAt: attempt.completedAt || null } : {}), ...(error ? { error } : {}) } };
  }

  function runtimeFor(req) {
    const entry = runtimeEntries.get(req.key);
    return entry && configuredMatches(req, entry) && sameBinding(req, entry.data.nativeMetadata.bindingVersion) ? entry : null;
  }

  function responseEntry(req) {
    const base = entryFor(req), runtime = runtimeFor(req);
    if (!runtime) return base;
    const models = new Map((base && base.data.models || []).map(model => [model.id || model.model, model]));
    for (const model of runtime.data.models) models.set(model.id, model);
    return { ...runtime, data: { ...(base && base.data || {}), ...runtime.data, models: [...models.values()] } };
  }

  function discoveryKey(req) { return JSON.stringify([req.key, req.bindingVersion || null]); }

  function availability(req) {
    const value = typeof opts.getDiscoveryState === "function" ? opts.getDiscoveryState(req.engineId) : null;
    return value && typeof value.canDiscover === "boolean" ? { canDiscover: value.canDiscover,
      status: DISCOVERY_STATUSES.has(value.status) ? value.status : "not_started" } : { status: "not_started", canDiscover: true };
  }

  function discoveryProblem(error, hint) {
    const code = error && error.code;
    let status = "failed", safeCode = "MODELS_FAILED", message = "模型目录刷新失败，请检查接入后手动重试";
    if (["AUTH_REQUIRED", "NO_AUTH_METHOD"].includes(code) || /auth|login required|not logged|未登录|authenticate/i.test(String(error && error.message || ""))) {
      status = "auth_required"; safeCode = "AUTH_REQUIRED"; message = "模型目录刷新失败，请先通过该智能体支持的入口完成登录";
    } else if (["MODEL_LIST_UNSUPPORTED", "UNKNOWN_PROTOCOL", "UNSUPPORTED", "ACP_VERSION_UNSUPPORTED", -32601].includes(code)) {
      status = "unsupported"; safeCode = "MODEL_LIST_UNSUPPORTED"; message = "当前接入尚未提供模型目录元数据";
    } else if (["ENGINE_NOT_FOUND", "ENGINE_UNAVAILABLE", "ENGINE_CLOSED", "ENOENT", "EPERM"].includes(code)) {
      status = "unavailable"; safeCode = code; message = "模型目录刷新失败，智能体尚未安装、已停用或当前不可用";
    } else if (code === "NO_MODELS") {
      status = "empty"; safeCode = code; message = "模型目录刷新失败，接入尚未返回模型";
    } else if (code === "MODELS_INVALID_DATA") {
      safeCode = code; message = "模型目录读取结果无效，请检查接入后手动刷新";
    } else if (["MODEL_DISCOVERY_CLEANUP_FAILED", "MODEL_DISCOVERY_CLEANUP_REQUIRED", "MODELS_CACHE_WRITE_FAILED", "MODEL_DISCOVERY_INTERRUPTED", "MODELS_CONNECTION_CHANGED"].includes(code)) {
      safeCode = code; message = code.startsWith("MODEL_DISCOVERY_CLEANUP") ? "临时目录运行环境尚未释放，已保留句柄以便重试清理" : "模型目录缓存保存失败或获取中断，请检查后手动刷新";
    } else if (DISCOVERY_STATUSES.has(hint) && !["not_started", "running", "ready"].includes(hint)) {
      status = hint;
    }
    return { status, error: { code: safeCode, message } };
  }

  function discoveryFor(req, catalog) {
    const supported = availability(req), attempt = discoveryAttempts.get(discoveryKey(req));
    let status = attempt ? attempt.status : catalog && catalog.models && catalog.models.length ? "ready" : "not_started";
    if (!attempt && catalog?.catalogSource === "codex-model-list-rpc" && catalog.complete === true && catalog.models?.length === 0) status = "empty";
    let error = attempt && attempt.error;
    if (!supported.canDiscover) status = supported.status === "unsupported" ? "unsupported" : "unavailable";
    if (status === "ready" && !(catalog && catalog.models && catalog.models.length)) {
      status = "failed"; error = { code: "MODEL_CATALOG_MISSING", message: "已获取的模型目录缓存不可用，请手动刷新" };
    }
    return { status, canDiscover: supported.canDiscover && status !== "unsupported" && status !== "unavailable",
      ...(attempt ? { attemptedAt: attempt.attemptedAt, completedAt: attempt.completedAt || null } : {}), ...(error ? { error: clone(error) } : {}) };
  }

  function withDiscovery(req, catalog) { return { ...catalog, discovery: discoveryFor(req, catalog) }; }
  function availableResponse(req) {
    const attempt = discoveryAttempts.get(discoveryKey(req));
    if (responseEntry(req)) {
      const response = cachedResponse(req);
      if (attempt && attempt.error) response.error = clone(attempt.error);
      else if (attempt) response.error = null;
      return response;
    }
    return withDiscovery(req, { engineId: req.engineId, id: req.engineId, models: [], currentModel: null, currentEffort: null,
      catalogOnly: true, authValidated: false, error: attempt && attempt.error ? clone(attempt.error) : null, cached: true });
  }

  function cachedResponse(req, cached = true) {
    const entry = responseEntry(req);
    const age = new Date(now()).getTime() - Date.parse(entry.fetchedAt);
    const response = { ...clone(entry.data), cached, fetchedAt: entry.fetchedAt, stale: Boolean(entry.data.stale) || age > ttlMs };
    if (entry.data.catalogSource === "codex-model-list-rpc") response.catalogExpiresAt = new Date(Date.parse(entry.fetchedAt) + ttlMs).toISOString();
    if (errors.has(req.key)) response.error = clone(errors.get(req.key));
    return withDiscovery(req, response);
  }

  function persist() {
    // Capture each complete snapshot and serialize writes so concurrent engines
    // cannot let an older snapshot replace a newer one.
    const snapshot = JSON.stringify({ version: 1, entries: [...entries.values()], runtimeEntries: [...runtimeEntries.values()], discoveries: [...discoveryAttempts.values()] }, null, 2);
    const write = writes.then(async () => {
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      const temporary = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
      try {
        await fs.promises.writeFile(temporary, snapshot, { flag: "wx" });
        await fs.promises.rename(temporary, file);
      } finally {
        await fs.promises.unlink(temporary).catch(() => {});
      }
    });
    writes = write.catch(() => {});
    return write;
  }

  function notifyUpdated(req, response) {
    if (closed || typeof opts.onUpdated !== "function") return;
    // An event listener failure must not turn a successful catalog read into a
    // failed refresh or produce an unhandled rejection in the background.
    try {
      Promise.resolve(opts.onUpdated({ ...clone(response), engineId: req.engineId, project: req.project })).catch(() => {});
    } catch (_) {}
  }

  function read(req, allowLive = false) {
    if (closed) return Promise.reject(fail(503, "模型缓存已关闭，请重新启动服务后重试"));
    if (allowLive && req.options.metadataDiscovery && typeof opts.getBindingVersion === "function" && opts.getBindingVersion(req.engineId) !== req.bindingVersion) return Promise.reject(connectionChanged());
    const inflight = pending.get(req.key);
    if (inflight) {
      if (allowLive && !inflight.allowLive) return inflight.promise.then(() => read(req, true), () => read(req, true));
      return inflight.promise.then(clone);
    }
    const controller = new AbortController();
    let abortListener;
    const aborted = new Promise((resolve, reject) => {
      abortListener = () => reject(controller.signal.reason || fail(503, "模型缓存已关闭，请重新启动服务后重试"));
      controller.signal.addEventListener("abort", abortListener, { once: true });
    });
    const promise = (async () => {
      try {
        const raw = await Promise.race([
          Promise.resolve().then(() => readModels(req.engineId, { ...req.options, project: req.project, nativeCacheOnly: !allowLive, signal: controller.signal })),
          aborted,
        ]);
        if (closed) throw fail(503, "模型缓存已关闭，请重新启动服务后重试");
        if (isRecord(raw) && raw.error) {
          if (!responseEntry(req)) return withDiscovery(req, clone(raw));
          errors.set(req.key, refreshError(raw.error));
          return cachedResponse(req);
        }
        if (!validData(raw, req.engineId)) {
          throw Object.assign(fail(500, "模型列表读取结果无效，请检查智能体接入后重试"), { code: "MODELS_INVALID_DATA" });
        }
        const data = clone(raw);
        delete data.cached;
        delete data.fetchedAt;
        if (connectionScoped(data, req.options.metadataDiscovery) && typeof opts.getBindingVersion === "function" && opts.getBindingVersion(req.engineId) !== req.bindingVersion) {
          throw connectionChanged();
        }
        const entry = { engineId: req.engineId, project: req.project, fetchedAt: new Date(now()).toISOString(), data,
          ...(req.configuredBindingVersion ? { configuredBindingVersion: req.configuredBindingVersion } : {}),
          ...(connectionScoped(data, req.options.metadataDiscovery) && metadataText(req.bindingVersion, 128) ? { bindingVersion: req.bindingVersion } : {}) };
        // Keep successful refresh order when timestamps happen within one ms.
        entries.delete(req.key);
        entries.set(req.key, entry);
        errors.delete(req.key);
        try {
          await persist();
        } catch (err) {
          errors.set(req.key, {
            code: "MODELS_CACHE_WRITE_FAILED",
            message: `模型列表已读取，但缓存保存失败：${redactString(String(err && err.message || err)).slice(0, 300)}，请检查数据目录权限或磁盘空间后重试`,
          });
        }
        if (closed) throw fail(503, "模型缓存已关闭，请重新启动服务后重试");
        if (connectionScoped(data, req.options.metadataDiscovery) && typeof opts.getBindingVersion === "function" && opts.getBindingVersion(req.engineId) !== req.bindingVersion) {
          throw connectionChanged();
        }
        const response = responseEntry(req) ? cachedResponse(req, false)
          : { ...clone(data), cached: false, fetchedAt: entry.fetchedAt, stale: Boolean(data.stale) };
        if (errors.has(req.key)) response.error = clone(errors.get(req.key));
        notifyUpdated(req, response);
        return withDiscovery(req, response);
      } catch (err) {
        if (err && err.code === "MODELS_CONNECTION_CHANGED") throw err;
        if (closed || !responseEntry(req)) throw err;
        errors.set(req.key, refreshError(err));
        return cachedResponse(req);
      } finally {
        controller.signal.removeEventListener("abort", abortListener);
        pending.delete(req.key);
      }
    })();
    pending.set(req.key, { promise, controller, allowLive });
    return promise.then(clone);
  }

  async function get(engineId, options) {
    const req = request(engineId, options);
    await ready;
    if (closed) throw fail(503, "模型缓存已关闭，请重新启动服务后重试");
    const unverified = pendingResponse(req);
    if (unverified) return unverified;
    if (discoveryAttempts.has(discoveryKey(req))) return availableResponse(req);
    // Observed session configuration is learned from an existing user session.
    // A passive menu read must never create another session to refresh it.
    if (runtimeFor(req)) return cachedResponse(req);
    const entry = entryFor(req);
    if (!entry) return read(req);
    const age = new Date(now()).getTime() - Date.parse(entry.fetchedAt);
    if (age > ttlMs) read(req).catch(() => {});
    return cachedResponse(req);
  }

  async function refresh(engineId, options) {
    return discover(engineId, options, true);
  }

  async function discover(engineId, options, force = false) {
    const req = request(engineId, options);
    req.options = { ...req.options, metadataDiscovery: true, ...(force ? { force: true } : {}) };
    await ready;
    if (closed) throw fail(503, "模型缓存已关闭，请重新启动服务后重试");
    const unverified = pendingResponse(req);
    if (unverified) return force ? { ...unverified, error: { code: "MODELS_IDENTITY_PENDING", message: "正在核实本机接入，本次尚未刷新模型目录，请稍后再试" } } : unverified;
    const key = discoveryKey(req), inflight = discovering.get(key);
    if (inflight) {
      if (!force || inflight.force) return inflight.promise.then(clone);
      // An automatic discovery can return the catalog it already holds. An
      // explicit refresh must run the native reader with force=true afterwards.
      try { await inflight.promise; } catch (error) {
        if (closed || error?.code === "MODELS_CONNECTION_CHANGED") throw error;
      }
      if (typeof opts.getBindingVersion === "function" && opts.getBindingVersion(engineId) !== req.bindingVersion) throw connectionChanged();
      return discover(engineId, { ...options, project: req.project }, true);
    }
    if (!force && discoveryAttempts.has(key)) return availableResponse(req);
    const supported = availability(req), cached = responseEntry(req);
    const attempt = { engineId, project: req.project, bindingVersion: req.bindingVersion || null,
      ...(req.configuredBindingVersion ? { configuredBindingVersion: req.configuredBindingVersion } : {}),
      status: !supported.canDiscover ? supported.status === "unsupported" ? "unsupported" : "unavailable"
        : !force && cached && cached.data.models.length ? "ready" : "running",
      attemptedAt: new Date(now()).toISOString(), completedAt: null };
    discoveryAttempts.set(key, attempt);
    if (force && !supported.canDiscover) attempt.error = discoveryProblem(
      { code: supported.status === "unsupported" ? "MODEL_LIST_UNSUPPORTED" : "ENGINE_UNAVAILABLE" }, attempt.status).error;
    const operation = (async () => {
      try {
        if (attempt.status !== "running") attempt.completedAt = attempt.attemptedAt;
        await persist();
        if (closed) throw fail(503, "模型缓存已关闭，请重新启动服务后重试");
        if (typeof opts.getBindingVersion === "function" && opts.getBindingVersion(engineId) !== req.bindingVersion) throw connectionChanged();
        if (attempt.status !== "running") return availableResponse(req);
        notifyUpdated(req, availableResponse(req));
        return await inMetadataWindow(async () => {
          if (closed) throw fail(503, "模型缓存已关闭，请重新启动服务后重试");
          if (typeof opts.getBindingVersion === "function" && opts.getBindingVersion(engineId) !== req.bindingVersion) throw connectionChanged();
          let result, problem;
          try { result = await read(req, true); }
          catch (error) {
            if (closed || error && error.code === "MODELS_CONNECTION_CHANGED") throw error;
            problem = discoveryProblem(error);
          }
          if (!problem && result && result.error) problem = discoveryProblem(result.error, result.discovery && result.discovery.status);
          attempt.status = problem ? problem.status : result && result.models && result.models.length ? "ready" : "empty";
          attempt.completedAt = new Date(now()).toISOString();
          if (problem) attempt.error = problem.error; else delete attempt.error;
          try { await persist(); }
          catch (_) { attempt.status = "failed"; attempt.error = { code: "MODELS_CACHE_WRITE_FAILED", message: "模型目录缓存保存失败，请检查数据目录后手动刷新" }; }
          if (closed) throw fail(503, "模型缓存已关闭，请重新启动服务后重试");
          if (typeof opts.getBindingVersion === "function" && opts.getBindingVersion(engineId) !== req.bindingVersion) throw connectionChanged();
          const response = availableResponse(req);
          response.cached = result && typeof result.cached === "boolean" ? result.cached : Boolean(problem);
          response.error = problem ? clone(attempt.error) : attempt.error ? clone(attempt.error) : null;
          notifyUpdated(req, response);
          return response;
        });
      } catch (error) {
        if (!closed && error && error.code === "MODELS_CONNECTION_CHANGED") {
          attempt.status = "failed"; attempt.completedAt = new Date(now()).toISOString();
          attempt.error = { code: "MODELS_CONNECTION_CHANGED", message: "目录获取期间接入配置已变化，请重新确认" };
          try { await persist(); } catch (_) { error.cachePersisted = false; }
        }
        if (!closed && error && error.code !== "MODELS_CONNECTION_CHANGED") {
          attempt.status = "failed"; attempt.completedAt = new Date(now()).toISOString();
          attempt.error = { code: "MODELS_CACHE_WRITE_FAILED", message: "模型目录获取状态未能保存，请检查数据目录后手动刷新" };
        }
        throw error;
      } finally {
        if (discovering.get(key)?.promise === operation) discovering.delete(key);
      }
    })();
    discovering.set(key, { promise: operation, force });
    return operation.then(clone);
  }

  async function observeNative(engineId, state, context) {
    const req = request(engineId, context);
    const data = nativeData(engineId, state, context);
    const hidden = new Set(state.models.filter(row => row?.hidden === true).map(row => row.id || row.model));
    if (req.bindingVersion !== context.bindingVersion) throw fail(409, "原生模型元数据的接入配置已变化");
    await ready;
    if (closed) throw fail(503, "模型缓存已关闭，请重新启动服务后重试");
    if (!sameBinding(req, data.nativeMetadata.bindingVersion)) throw fail(409, "原生模型元数据的接入配置已变化");
    const previous = runtimeFor(req);
    if (previous && previous.data.nativeMetadata.agentVersion === data.nativeMetadata.agentVersion) {
      const models = new Map(previous.data.models.filter(model => !hidden.has(model.id)).map(model => [model.id, model]));
      for (const model of data.models) models.set(model.id, model);
      // Never persist a merged snapshot too large for nativeData to reload.
      if (models.size > 1000) {
        const fresh = new Set(data.models.map(model => model.id));
        for (const id of models.keys()) {
          if (models.size <= 1000) break;
          if (!fresh.has(id)) models.delete(id);
        }
      }
      data.models = [...models.values()];
    }
    runtimeEntries.set(req.key, { engineId, project: req.project, fetchedAt: new Date(now()).toISOString(), data,
      ...(req.configuredBindingVersion ? { configuredBindingVersion: req.configuredBindingVersion } : {}) });
    errors.delete(req.key);
    try { await persist(); }
    catch (_) { errors.set(req.key, { code: "MODELS_CACHE_WRITE_FAILED", message: "原生会话的模型选项已读取，但缓存保存失败，请检查数据目录后重试" }); }
    if (closed) throw fail(503, "模型缓存已关闭，请重新启动服务后重试");
    if (!sameBinding(req, data.nativeMetadata.bindingVersion)) throw fail(409, "原生模型元数据的接入配置已变化");
    const response = cachedResponse(req, false);
    notifyUpdated(req, response);
    return response;
  }

  async function close() {
    closed = true;
    for (const operation of pending.values()) {
      operation.controller.abort(fail(503, "模型缓存已关闭，请重新启动服务后重试"));
    }
    await ready;
    await writes;
  }

  async function publicSnapshot() {
    await ready;
    if (closed) throw fail(503, "模型缓存已关闭，请重新启动服务后重试");
    const scopes = new Map();
    for (const row of [...entries.values(), ...runtimeEntries.values(), ...discoveryAttempts.values()]) scopes.set(keyOf(row.engineId, row.project), row);
    const catalogs = [], pendingCatalogs = [];
    let backfilled = false;
    for (const row of scopes.values()) {
      const req = request(row.engineId, { project: row.project }), identity = bindingIdentity(row.engineId);
      const unverified = pendingResponse(req);
      if (unverified) {
        // A legacy row lacking its configured identity cannot be attributed while
        // the scanner is cold. Even model names must wait for a full match.
        if (unverified.models.length || unverified.discovery.status !== "not_started") pendingCatalogs.push(unverified);
        continue;
      }
      const entry = responseEntry(req), attempt = discoveryAttempts.get(discoveryKey(req));
      if (!entry && !attempt) continue;
      const response = entry ? cachedResponse(req) : availableResponse(req);
      const exempt = entry && entry.data.catalogScope === "engine" && ENGINE_CATALOG_SOURCES.has(entry.data.catalogSource);
      catalogs.push({ engineId: req.engineId, id: req.engineId, project: req.project,
        ...publicCatalog(response), cached: true, fetchedAt: entry && entry.fetchedAt || null,
        ...(response.catalogExpiresAt ? { catalogExpiresAt: response.catalogExpiresAt } : {}),
        stale: response.stale === true, discovery: clone(response.discovery), error: response.discovery.error ? clone(response.discovery.error) : null,
        configuredBindingVersion: identity.configuredBindingVersion, bindingVersion: exempt ? null : identity.resolvedBindingVersion,
        identityVerification: exempt ? "binding_exempt" : "verified", ...(exempt ? { bindingExempt: true } : {}) });
      if (identity.configuredBindingVersion && identity.resolvedBindingVersion) {
        for (const old of [entries.get(req.key), runtimeEntries.get(req.key), attempt]) {
          const binding = old && (old.bindingVersion || old.data && old.data.nativeMetadata && old.data.nativeMetadata.bindingVersion);
          if (old && !old.configuredBindingVersion && binding === identity.resolvedBindingVersion) {
            old.configuredBindingVersion = identity.configuredBindingVersion; backfilled = true;
          }
        }
      }
    }
    if (backfilled) await persist();
    // Identity may have changed while a legacy marker was being persisted.
    // Recompute rather than publishing a stale full-capability snapshot.
    if (backfilled && (catalogs.some(row => !row.bindingExempt && (bindingIdentity(row.engineId).resolvedBindingVersion !== row.bindingVersion
      || bindingIdentity(row.engineId).configuredBindingVersion !== row.configuredBindingVersion))
      || pendingCatalogs.some(row => bindingIdentity(row.engineId).resolvedBindingVersion
        || bindingIdentity(row.engineId).configuredBindingVersion !== row.configuredBindingVersion))) return publicSnapshot();
    return { catalogs, pendingCatalogs, defaultProject: normalizeProjectPath(null, defaultProject()) };
  }

  // Admission is synchronous and never starts discovery. Local CLI caches
  // and an incomplete model/list are hints for display only.
  function currentCodexTeamModels(engineId, project) {
    if (closed) return null;
    const req = request(engineId, { project });
    const entry = entries.get(req.key);
    if (!entry || entry.data.catalogSource !== "codex-model-list-rpc" ||
        entry.data.catalogScope !== "project" || entry.data.complete !== true || entry.data.stale ||
        !sameBinding(req, entry.bindingVersion) || !configuredMatches(req, entry) ||
        errors.has(req.key)) return null;
    const discovery = discoveryFor(req, entry.data);
    if (discovery.error || discovery.status !== (entry.data.models.length ? "ready" : "empty")) return null;
    const age = new Date(now()).getTime() - Date.parse(entry.fetchedAt);
    return age >= 0 && age <= ttlMs ? entry.data.models : null;
  }

  function invalidateEngine(engineId) {
    if (!engineId) return;
    let changed = false;
    for (const [key, row] of entries.entries()) {
      if (row && row.engineId === engineId) { entries.delete(key); changed = true; }
    }
    for (const [key, row] of runtimeEntries.entries()) {
      if (row && row.engineId === engineId) { runtimeEntries.delete(key); changed = true; }
    }
    for (const key of [...errors.keys()]) {
      if (String(key).startsWith(`${engineId}::`)) errors.delete(key);
    }
    if (changed && !closed) void persist().catch(() => {});
  }

  return { get, refresh, discover, observeNative, invalidateEngine, publicSnapshot, bootstrapCatalogs: publicSnapshot, currentCodexTeamModels, close };
}

module.exports = { createModelsCache, normalizeProjectPath, MODELS_TTL_MS };
