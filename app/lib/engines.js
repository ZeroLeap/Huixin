"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createHash } = require("node:crypto");
const { connectionBinding, bindingConflict } = require("./connection-binding");
const { redactString } = require("../../probes/lib/redact");
const { normalizeCodexQuota, fetchAntigravityAccountQuota } = require("./account-quota");
const { createEngineScanner } = require("./engine-discovery");
const { engineCapabilities } = require("./engine-capabilities");
const { assertEngineExecutionMode, engineExecutionMode } = require("./store");
const { withSystemProxyEnvAsync, withSystemProxyEnvSync } = require("./system-proxy");

const DEFAULT_CODEX_ARGS = ["app-server", "--listen", "stdio://", "-c", "skip_git_repo_check=true"];
const CUSTOM_CODEX_ARGS = ["app-server", "--listen", "stdio://"];

const TEMP_CLEANUP_ENDPOINT = "/api/runtimes/cleanup-temporary";
const IMAGE_CAPABILITY_TTL_MS = 540_000;

// One configured Antigravity entry can select two different ACP transports.
function imageWireKind(id, nativeId) {
  return id === "antigravity" && /^agy-\d+$/.test(nativeId || "") ? "legacy-shim" : "default";
}

async function waitForProbe(promise, signal) {
  if (!signal) return promise;
  const aborted = () => engineError("MODELS_ABORTED", "模型读取已取消");
  if (signal.aborted) throw aborted();
  let cancel;
  const stop = new Promise((_, reject) => { cancel = () => reject(aborted()); });
  signal.addEventListener("abort", cancel, { once: true });
  try { return await Promise.race([promise, stop]); }
  finally { signal.removeEventListener("abort", cancel); }
}

function engineError(code, message, extra) {
  const err = new Error(message);
  err.code = code;
  if (extra && typeof extra === "object") Object.assign(err, extra);
  return err;
}

function cleanupError(code, message, engineId) {
  return engineError(code, message, {
    statusCode: 409,
    status: 409,
    accepted: false,
    taskCreated: false,
    receiptUnknown: false,
    cleanupEndpoint: TEMP_CLEANUP_ENDPOINT,
    ...(engineId ? { engineId } : {}),
  });
}

function asConnectionMap(value) {
  if (!value) return {};
  if (Array.isArray(value)) {
    const out = {};
    for (const item of value) {
      if (item && item.id) out[item.id] = item;
    }
    return out;
  }
  if (typeof value === "object") return value;
  return {};
}

function commandLooksPresent(command) {
  if (!command || typeof command !== "string") return false;
  if (path.isAbsolute(command)) return fs.existsSync(command);
  return true;
}

function isInteractiveAuthMethod(id, adapterOrMethods) {
  const s = String(id || "").toLowerCase();
  if (s === "grok.com" || s === "browser" || s === "oauth" || s.startsWith("oauth-") || s.startsWith("oauth_")
    || s === "login" || s === "device-code" || s === "device_code") {
    return true;
  }
  const methods = Array.isArray(adapterOrMethods)
    ? adapterOrMethods
    : ((adapterOrMethods && adapterOrMethods.initializeResult && adapterOrMethods.initializeResult.authMethods) || []);
  const m = methods.find((x) => x && String(x.id) === String(id));
  const t = String((m && m.type) || "").toLowerCase();
  if (t === "terminal" || t === "browser") return true;
  const metaType = String((m && m._meta && m._meta["terminal-auth"] && m._meta["terminal-auth"].type) || "").toLowerCase();
  return metaType === "terminal" || metaType === "browser";
}

const EFFORT_LABELS = {
  low: "low",
  medium: "Medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
  ultra: "ultra",
  minimal: "minimal",
};

function effortKey(value) {
  return String(value || "").trim().toLowerCase().replace(/[_-\s]/g, "");
}

function shortEffortName(id, fallback) {
  const rawId = String(id || "").trim();
  const aliases = { extrahigh: "xhigh", extra: "xhigh", maximum: "max", min: "minimal" };
  const key = aliases[effortKey(rawId)] || effortKey(rawId);
  if (EFFORT_LABELS[key]) return EFFORT_LABELS[key];
  const fb = String(fallback || "").trim();
  const stripped = fb.replace(/\s+effort$/i, "").trim();
  const fbKey = aliases[effortKey(stripped)] || effortKey(stripped);
  if (EFFORT_LABELS[fbKey]) return EFFORT_LABELS[fbKey];
  if (stripped && stripped.length <= 16 && !/[.!?,]|reasoning|responses|tasks|problems/i.test(stripped)) {
    return stripped;
  }
  return rawId || stripped;
}

function supportedEffortsFrom(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    let id = null;
    let fallback = null;
    if (typeof item === "string" && item) {
      id = item;
      fallback = item;
    } else if (item && typeof item === "object") {
      id = item.value || item.reasoningEffort || item.id || null;
      if (id) {
        id = String(id);
        fallback = (typeof item.label === "string" && item.label)
          || (typeof item.name === "string" && item.name)
          || id;
      }
    }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: shortEffortName(id, fallback) });
  }
  return out;
}

function defaultEffortFrom(raw, supported) {
  if (raw && typeof raw.defaultReasoningEffort === "string" && raw.defaultReasoningEffort) {
    return raw.defaultReasoningEffort;
  }
  const list = (raw && raw._meta && raw._meta.reasoningEfforts) || raw.supportedReasoningEfforts || supported;
  if (Array.isArray(list)) {
    const marked = list.find((item) => item && typeof item === "object" && item.default === true);
    if (marked) return marked.value || marked.reasoningEffort || marked.id || null;
  }
  return null;
}

function currentEffortFromState(state) {
  if (!state || typeof state !== "object") return null;
  const current = state.currentModelId || state.currentModel;
  const list = Array.isArray(state.availableModels) ? state.availableModels : [];
  const entry = list.find((m) => m && String(m.modelId || m.id || m.model || "") === String(current || ""));
  if (entry && entry._meta && typeof entry._meta.reasoningEffort === "string") return entry._meta.reasoningEffort;
  if (state._meta && typeof state._meta.reasoningEffort === "string") return state._meta.reasoningEffort;
  return null;
}

function normalizeCodexModel(raw) {
  if (!raw || typeof raw !== "object") return null;
  const model = raw.model || raw.id || null;
  const id = raw.id || raw.model || null;
  if (!id && !model) return null;
  const supportedEfforts = supportedEffortsFrom(raw.supportedReasoningEfforts);
  return {
    id: model || id,
    model: model || id,
    name: raw.displayName || raw.name || model || id,
    description: raw.description || "",
    isDefault: Boolean(raw.isDefault),
    hidden: Boolean(raw.hidden),
    defaultEffort: defaultEffortFrom(raw, supportedEfforts),
    supportedEfforts,
    efforts: supportedEfforts.map((e) => e.id),
    inputModalities: Array.isArray(raw.inputModalities) ? raw.inputModalities : null,
  };
}

function normalizeAcpModel(raw) {
  if (typeof raw === "string" && raw) {
    return { id: raw, model: raw, name: raw, supportedEfforts: [], defaultEffort: null, efforts: [], isDefault: false };
  }
  if (!raw || typeof raw !== "object") return null;
  const id = raw.modelId || raw.id || raw.model || raw.name || null;
  if (!id) return null;
  const supportedEfforts = supportedEffortsFrom(raw.supportedReasoningEfforts || (raw._meta && raw._meta.reasoningEfforts));
  return {
    id: String(id),
    model: String(id),
    name: raw.name || raw.displayName || String(id),
    description: raw.description || "",
    isDefault: Boolean(raw.isDefault),
    hidden: Boolean(raw.hidden),
    defaultEffort: defaultEffortFrom(raw, supportedEfforts),
    supportedEfforts,
    efforts: supportedEfforts.map((e) => e.id),
    effortSupportKnown: Array.isArray(raw.supportedReasoningEfforts) || Array.isArray(raw._meta && raw._meta.reasoningEfforts)
      || typeof (raw._meta && raw._meta.supportsReasoningEffort) === "boolean",
  };
}

function modelsFromState(state) {
  const models = [];
  const seen = new Set();
  function add(item) {
    const n = normalizeAcpModel(item);
    if (!n || seen.has(n.id)) return;
    seen.add(n.id);
    models.push(n);
  }
  if (state && Array.isArray(state.availableModels)) {
    for (const item of state.availableModels) add(item);
  }
  const current = state && (state.currentModelId || state.currentModel);
  if (typeof current === "string" && current) add(current);
  return {
    models,
    currentModel: typeof current === "string" && current ? current : null,
    currentEffort: currentEffortFromState(state),
  };
}

function configValueId(value) {
  return typeof value === "string" ? value
    : value && typeof value === "object" && typeof value.value === "string" ? value.value : null;
}

function configSelectChoices(list, depth = 0) {
  if (!Array.isArray(list) || depth > 8) return [];
  return list.flatMap(choice => {
    if (!choice || typeof choice !== "object") return [];
    if (Array.isArray(choice.options)) return configSelectChoices(choice.options, depth + 1);
    const id = configValueId(choice.value);
    return id ? [{ id, name: typeof choice.name === "string" && choice.name ? choice.name : id }] : [];
  }).filter((choice, index, choices) => choices.findIndex(item => item.id === choice.id) === index);
}

function modelsFromConfigOptions(list) {
  if (!Array.isArray(list)) return { models: [], currentModel: null, currentEffort: null, effortOptions: null };
  let currentModel = null;
  let currentEffort = null;
  let effortOptions = null;
  const models = [];
  const walk = (opts) => {
    for (const o of opts || []) {
      if (!o) continue;
      const cat = String(o.category || "").toLowerCase();
      const id = String(o.id || "").toLowerCase();
      const name = String(o.name || "").toLowerCase();
      const isModel = cat === "model" || id === "model" || id === "modelid" || name === "model";
      const isEffort = cat === "thought_level" || cat === "effort" || cat === "reasoning" || id === "effort" || /reasoning[_-]?effort/.test(id) || name === "effort";
      if (isModel) {
        if (configValueId(o.currentValue) !== null) currentModel = configValueId(o.currentValue);
        for (const choice of configSelectChoices(o.options)) {
          const n = normalizeAcpModel(choice);
          if (n && !models.some((m) => m.id === n.id)) models.push(n);
        }
      }
      if (isEffort && (!o.type || o.type === "select")) {
        if (configValueId(o.currentValue) !== null) currentEffort = configValueId(o.currentValue);
        if (Array.isArray(o.options)) effortOptions = configSelectChoices(o.options);
      }
      if ((cat === "group" || o.type === "group") && Array.isArray(o.options)) walk(o.options);
    }
  };
  walk(list);
  return { models, currentModel, currentEffort, effortOptions };
}

function extractAcpModelState(result) {
  if (!result || typeof result !== "object") {
    return { models: [], currentModel: null, currentEffort: null, advertised: false };
  }
  const fromModels = modelsFromState(result.models || (result._meta && result._meta.modelState) || null);
  const fromConfig = modelsFromConfigOptions(result.configOptions || null);
  const advertised = Boolean(
    result.models
    || (result._meta && result._meta.modelState)
    || fromConfig.models.length
    || fromConfig.currentModel
  );
  const models = fromModels.models.length ? fromModels.models : fromConfig.models;
  const currentModel = fromConfig.currentModel || fromModels.currentModel || null;
  if (currentModel && !models.some(model => model.id === currentModel)) models.push(normalizeAcpModel(currentModel));
  if (currentModel && fromConfig.effortOptions !== null) {
    const selected = models.find(model => model.id === currentModel);
    selected.supportedEfforts = fromConfig.effortOptions;
    selected.efforts = fromConfig.effortOptions.map(option => option.id);
    selected.effortSupportKnown = true;
    if (!selected.efforts.includes(selected.defaultEffort)) selected.defaultEffort = null;
  }
  return {
    models,
    currentModel,
    currentEffort: fromConfig.currentEffort || fromModels.currentEffort || null,
    advertised,
  };
}

function summarizeLogin(loginStatus) {
  if (!loginStatus) return { status: "unknown" };
  const text = redactString(String((loginStatus.stdout || loginStatus.stderr || ""))).slice(0, 200);
  const lower = text.toLowerCase();
  let status = "unknown";
  if (/logged in/.test(lower)) status = "logged_in";
  else if (/not logged|logged out|unauthenticated/.test(lower)) status = "logged_out";
  return { status, detail: text || null };
}

async function defaultResolveEngines(scanner, force) {
  return scanner.scan(Boolean(force));
}

function makeCodexAdapter(connection, opts) {
  const { CodexAppServerAdapter } = require("../../probes/adapters/codex-app-server");
  const override = connection && connection.command;
  const command = override || null;
  if (!command) throw engineError("ENGINE_NOT_FOUND", "未找到 Codex CLI，请先重新检测");
  const args = Array.isArray(connection && connection.args) && connection.args.length
    ? connection.args
    : (connection && connection.id && connection.id !== "codex" ? CUSTOM_CODEX_ARGS : DEFAULT_CODEX_ARGS);
  const env = opts && (opts.fake || opts._systemProxyResolved)
    ? opts.env
    : withSystemProxyEnvSync((opts && opts.env) || process.env);
  return new CodexAppServerAdapter({
    command,
    args,
    cwd: opts.cwd,
    executionMode: opts.executionMode,
    model: opts.model,
    effort: opts.effort,
    env,
    onEvent: opts.onEvent,
    onApproval: opts.onApproval,
    onUserInput: opts.onUserInput,
    onInteractionRequest: opts.onInteractionRequest,
    onModelMetadata: opts.onModelMetadata,
    fake: opts.fake,
    metadataOnly: opts.metadataOnly === true,
  });
}

function resolveAntigravityConnection(connection, opts) {
  if (!connection || connection.id !== "antigravity") return connection;
  const { isAgyBinary, isInternalLegacyAgyWire, discoverHarnessCommand } = require("./harnesses");
  if (!isInternalLegacyAgyWire(connection)) return connection;
  const agyCmd = isAgyBinary(connection.command)
    ? connection.command
    : (opts && isAgyBinary(opts.scannedCommand) ? opts.scannedCommand
      : (!opts?.fake ? discoverHarnessCommand("antigravity") : null));
  if (!agyCmd) return connection;
  if (/^agy-\d+$/.test(String(opts && opts.nativeId || ""))) {
    return { ...connection, command: agyCmd, acpCommand: process.execPath, acpArgs: [path.join(__dirname, "agy-acp-shim.js")] };
  }
  return { ...connection, command: agyCmd, args: ["acp"], acpCommand: null, acpArgs: null };
}

function makeAcpAdapter(connection, opts, grokBuiltin) {
  const { GrokAcpAdapter } = require("../../probes/adapters/grok-acp");
  const { isAgyBinary } = require("./harnesses");
  const Adapter = connection && connection.id === "dsh" ? require("../../probes/adapters/dsh-acp").DshAcpAdapter : GrokAcpAdapter;
  connection = resolveAntigravityConnection(connection, opts);
  const override = connection && connection.command;
  let command = (connection && connection.acpCommand) || override || null;
  if (!command) throw engineError("ENGINE_NOT_FOUND", `未找到 ${connection && connection.name ? connection.name : "ACP"} CLI`);
  let args = connection && connection.acpArgs != null
    ? connection.acpArgs
    : (Array.isArray(connection && connection.args)
      ? connection.args
      : (grokBuiltin ? undefined : []));
  // Persisted default AGy connections have command=agy and empty/null args.
  // New conversations use native ACP; an old shim identity retains its bridge.
  // Explicit external ACP servers keep their configured wire.
  if (connection && connection.id === "antigravity"
    && isAgyBinary(command)
    && (!Array.isArray(args) || args.length === 0)) {
    if (/^agy-\d+$/.test(String(opts.nativeId || ""))) {
      command = process.execPath;
      args = [path.join(__dirname, "agy-acp-shim.js")];
    } else args = ["acp"];
  }
  let antigravityStorageRoot = null;
  if (connection && connection.id === "antigravity"
    && isAgyBinary(command)
    && Array.isArray(args) && args[0] === "acp"
    && !opts?.metadataOnly) {
    if (opts && opts.executionMode === "full" && !args.includes("--dangerously-skip-permissions")) {
      args = [...args, "--dangerously-skip-permissions"];
    }
    const rawRoot = opts && typeof opts.antigravityStorageRoot === "string" && path.isAbsolute(opts.antigravityStorageRoot)
      ? path.resolve(opts.antigravityStorageRoot) : null;
    if (rawRoot) {
      const defaultCliRoot = path.resolve(os.homedir(), ".gemini", "antigravity-cli");
      const sameRoot = process.platform === "win32"
        ? rawRoot.toLowerCase() === defaultCliRoot.toLowerCase()
        : rawRoot === defaultCliRoot;
      const hasCustomDirFlag = args.some(arg => /^--(?:app[-_]data[-_]dir|gemini[-_]dir)(?:=|$)/i.test(String(arg)));
      if (!sameRoot && !hasCustomDirFlag) {
        const geminiDir = path.dirname(rawRoot);
        const appDataDir = path.basename(rawRoot);
        if (geminiDir && appDataDir && geminiDir !== rawRoot) {
          args = [...args, "--gemini-dir", geminiDir, "--app-data-dir", appDataDir];
          antigravityStorageRoot = rawRoot;
        }
      }
    }
  }
  if (connection && connection.id === "dsh") {
    if (!args || !args.length) args = ["--profile", "acp"];
    const entry = require("./harnesses").dshBundledEntry(command);
    if (entry) { command = process.execPath; args = [entry, ...args]; }
  }
  const env = opts && (opts.fake || opts._systemProxyResolved)
    ? { ...(opts && opts.env || process.env) }
    : withSystemProxyEnvSync((opts && opts.env) || process.env);
  if (opts && opts.metadataOnly) delete env.AGY_YOLO;
  if (connection && connection.id === "antigravity" && override) env.AGY_BIN = override;
  if (opts && opts.executionMode === "full") env.AGY_YOLO = "1";
  const adapter = new Adapter({
    command,
    args,
    env,
    authPreference: grokBuiltin ? "grok" : "generic",
    cwd: opts.cwd,
    projectRoot: opts.cwd,
    executionMode: opts.executionMode,
    permissionMode: opts.executionMode === "full" ? "bypassPermissions" : "default",
    model: opts.model,
    effort: opts.effort,
    onEvent: opts.onEvent,
    onPermission: opts.onPermission,
    ...(connection && connection.id === "claude" && typeof opts.onUserInput === "function" ? { onUserInput: opts.onUserInput } : {}),
    onInteractionRequest: opts.onInteractionRequest,
    onModelMetadata: opts.onModelMetadata,
    fake: opts.fake,
    metadataOnly: opts.metadataOnly === true,
  });
  if (connection && connection.id === "antigravity") {
    adapter.antigravityTransport = Array.isArray(args) && args.some(arg => /(?:^|[\\/])agy-acp-shim\.js$/i.test(String(arg)))
      ? "legacy-shim"
      : /(?:^|[\\/])agy(?:\.(?:exe|cmd|bat))?$/i.test(String(command || "")) && args?.[0] === "acp" ? "native-acp" : "external-acp";
    adapter.antigravityStorageRoot = antigravityStorageRoot;
  }
  return adapter;
}

async function spawnCodexAdapter(connection, opts, scanner) {
  const command = await scanner.commandFor("codex", { command: opts.configuredCommand });
  if (require("./cli-updates").isCliUpdating(opts.engineId || "codex")) throw engineError("CLI_UPDATING", "该智能体正在更新，请稍后重试");
  const nextOpts = opts && opts.fake
    ? opts
    : { ...opts, env: await withSystemProxyEnvAsync((opts && opts.env) || process.env), _systemProxyResolved: true };
  return makeCodexAdapter({ ...connection, command }, nextOpts);
}

async function spawnAcpAdapter(connection, opts, grokBuiltin, scanner) {
  if (grokBuiltin) {
    const command = await scanner.commandFor("grok", { command: opts.configuredCommand });
    if (require("./cli-updates").isCliUpdating(opts.engineId || "grok")) throw engineError("CLI_UPDATING", "该智能体正在更新，请稍后重试");
    const nextOpts = opts && opts.fake
      ? opts
      : { ...opts, env: await withSystemProxyEnvAsync((opts && opts.env) || process.env), _systemProxyResolved: true };
    return makeAcpAdapter({ ...connection, command, acpCommand: command }, nextOpts, true);
  }
  const effective = resolveAntigravityConnection(connection, opts);
  const command = effective && (effective.acpCommand || effective.command);
  if (!await scanner.isFile(command)) throw engineError("ENGINE_NOT_FOUND", "未找到这个智能体的命令行，请检查接入配置");
  if (require("./cli-updates").isCliUpdating(opts.engineId || effective.id)) throw engineError("CLI_UPDATING", "该智能体正在更新，请稍后重试");
  const nextOpts = opts && opts.fake
    ? opts
    : { ...opts, env: await withSystemProxyEnvAsync((opts && opts.env) || process.env), _systemProxyResolved: true };
  return makeAcpAdapter(effective, nextOpts, false);
}

function createEngineRegistry(options) {
  const opts = options || {};
  const getConnections = typeof opts.getConnections === "function" ? opts.getConnections : () => ({});
  const getScanner = typeof opts.getHarnessScanner === "function" ? opts.getHarnessScanner : () => opts.harnessScanner;
  const engineScanner = opts.engineScanner || createEngineScanner({
    ...(opts.engineOptions || {}),
    ...(!opts.engineScanner && typeof opts.resolveEngines === "function" ? { resolveEngines: opts.resolveEngines } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });
  const configuredFound = new Map();
  const createCodex = typeof opts.createCodex === "function" ? opts.createCodex : null;
  const createGrok = typeof opts.createGrok === "function" ? opts.createGrok : null;
  const createPi = typeof opts.createPi === "function" ? opts.createPi : null;
  const piStatus = () => {
    if (createPi) return { found: true, version: "injected" };
    try { return require("../../probes/adapters/pi-sdk").detectPiRuntime(opts.piRuntimePath); }
    catch (_) { return { found: false, version: null }; }
  };
  const temporaryAdapters = new Map();
  const pendingAdapterCreations = new Set();
  let temporaryAdaptersClosed = false;
  let temporaryClosePromise;
  const temporaryWarnings = [];

  function readConnections() {
    try {
      return asConnectionMap(getConnections());
    } catch (_) {
      return {};
    }
  }

  function connectionOf(id) {
    const map = readConnections();
    if (map[id]) return { id, ...map[id], id };
    if (id === "codex") return { id: "codex", name: "Codex", protocol: "codex", enabled: true };
    if (id === "grok") return { id: "grok", name: "Grok", protocol: "acp", enabled: true };
    if (id === "pi") return { id: "pi", name: "Pi", protocol: "pi-sdk", enabled: true };
    return null;
  }

  function protocol(id) {
    if (id === "pi") return "pi-sdk";
    const conn = connectionOf(id);
    if (conn && (conn.protocol === "codex" || conn.protocol === "acp")) return conn.protocol;
    if (id === "codex") return "codex";
    try {
      const { catalogEntry } = require("./harnesses");
      const item = catalogEntry(id);
      if (item && (item.protocol === "codex" || item.protocol === "acp")) return item.protocol;
    } catch (_) {}
    if (id === "grok") return "acp";
    return null;
  }

  function modelResolutionKnown(id) {
    const conn = connectionOf(id);
    if (conn && conn.enabled === false) return true;
    if (protocol(id) === "codex" ? createCodex : createGrok) return true;
    if ((engineScanner.peek() || []).some(row => row && row.id === id && typeof row.found === "boolean")) return true;
    const scanner = getScanner();
    if ((scanner && scanner.peek() || []).some(row => row && row.id === id && typeof row.found === "boolean")) return true;
    return Boolean(conn && conn.command && configuredFound.has(conn.command));
  }

  function list() {
    const resolved = [];
    const harnessScanner = getScanner();
    const { publicHarness } = require("./harnesses");
    for (const row of harnessScanner && harnessScanner.peek() || []) if (row && row.id) resolved.push(publicHarness(row));
    for (const row of engineScanner.peek() || []) {
      if (!row || !row.id) continue;
      const { cli, ...publicRow } = row;
      resolved.push(publicRow);
    }
    const byId = new Map();
    const installedPi = piStatus();
    byId.set("pi", { id: "pi", name: "Pi", protocol: "pi-sdk", found: Boolean(installedPi.found || installedPi.installed && installedPi.compatible), versionText: installedPi.version || "", executionKind: "embedded" });
    for (const row of resolved) byId.set(row.id, row);
    // The metadata-only watcher may be newer than the execution scanner. Only
    // adopt its version for the same command (or explicitly configured command).
    const configured = readConnections();
    for (const row of harnessScanner && harnessScanner.peek() || []) {
      const target = byId.get(row.id), command = configured[row.id] && configured[row.id].command || target && target.command;
      if (target && row.versionText && row.command && command && path.resolve(row.command).toLowerCase() === path.resolve(command).toLowerCase()) target.versionText = row.versionText;
    }
    if (!byId.has("codex")) byId.set("codex", { id: "codex", name: "Codex", found: false, versionText: "" });
    if (!byId.has("grok")) byId.set("grok", { id: "grok", name: "Grok", found: false, versionText: "" });
    const codex = byId.get("codex");
    const grok = byId.get("grok");
    if (!codex.protocol) codex.protocol = "codex";
    if (!grok.protocol) grok.protocol = "acp";
    const map = readConnections();
    for (const [id, conn] of Object.entries(map)) {
      if (!conn) continue;
      if (id === "pi") {
        const row = byId.get(id);
        if (conn.name) row.name = conn.name;
        row.found = row.found && conn.enabled !== false;
        continue;
      }
      if (id === "codex" || id === "grok" || id === "pi") {
        const row = byId.get(id);
        const discoveredCommand = row.command;
        if (conn.name) row.name = conn.name;
        if (conn.command) row.command = conn.command;
        if (conn.enabled === false) row.found = false;
        else if (conn.command) row.found = configuredFound.has(conn.command) ? configuredFound.get(conn.command) : discoveredCommand === conn.command ? Boolean(row.found) : !path.isAbsolute(conn.command);
        row.protocol = id === "codex" ? "codex" : id === "pi" ? "pi-sdk" : "acp";
        continue;
      }
      const scanned = byId.get(id) || {};
      byId.set(id, {
        ...scanned,
        id,
        name: conn.name || id,
        found: conn.enabled === false ? false : conn.command ? scanned.command === conn.command ? Boolean(scanned.found) : configuredFound.has(conn.command) ? configuredFound.get(conn.command) : !path.isAbsolute(conn.command) : Boolean(scanned.found),
        versionText: scanned.command === conn.command && scanned.versionText ? scanned.versionText : conn.versionText || scanned.versionText || "",
        protocol: id === "pi" ? "pi-sdk" : conn.protocol === "codex" || conn.protocol === "acp" ? conn.protocol : null,
        command: conn.command || scanned.command || null,
      });
    }
    const out = [];
    for (const id of ["codex", "grok"]) {
      if (byId.has(id)) {
        out.push(byId.get(id));
        byId.delete(id);
      }
    }
    for (const row of byId.values()) out.push(row);
    return out.map((row) => {
      const capabilities = engineCapabilities(row.protocol, null, row.id, map[row.id] || row);
      return { ...row, capabilities, canSteer: capabilities.canSteer && !(map[row.id] && map[row.id].enabled === false) };
    });
  }

  async function listAsync(options) {
    const force = Boolean(options && (options.force || options.refresh));
    await defaultResolveEngines(engineScanner, force);
    const commands = [...new Set(Object.values(readConnections()).filter((connection) => connection && connection.command).map((connection) => connection.command))];
    const present = await Promise.all(commands.map((command) => engineScanner.isFile(command)));
    commands.forEach((command, index) => configuredFound.set(command, present[index]));
    return list();
  }

  function create(id, createOpts) {
    if (require("./cli-updates").isCliUpdating(id)) throw engineError("CLI_UPDATING", "该智能体正在更新，请稍后重试");
    let conn = connectionOf(id);
    if (!conn || conn.enabled === false) {
      throw engineError("ENGINE_UNAVAILABLE", `接入不可用：${id}`);
    }
    const proto = protocol(id);
    const scanner = getScanner();
    const scanned = (engineScanner.peek() || []).find((row) => row.id === id)
      || scanner && scanner.peek() && scanner.peek().find((row) => row.id === id);
    if (scanned && !conn.command) {
      conn = { ...conn, command: scanned.command, acpCommand: scanned.acpCommand, acpArgs: scanned.acpArgs };
    }
    assertEngineExecutionMode(id, createOpts && createOpts.executionMode);
    const executionMode = engineExecutionMode(id, createOpts && createOpts.executionMode, "read-only");
    const adapterOpts = {
      ...(createOpts || {}),
      cwd: createOpts && createOpts.cwd,
      projectRoot: createOpts && createOpts.cwd,
      executionMode,
      model: (createOpts && createOpts.model) || null,
      effort: (createOpts && createOpts.effort) || null,
      onEvent: createOpts && createOpts.onEvent,
      onApproval: createOpts && createOpts.onApproval,
      onUserInput: createOpts && createOpts.onUserInput,
      onInteractionRequest: createOpts && createOpts.onInteractionRequest,
      onPermission: createOpts && createOpts.onPermission,
      fake: createOpts && createOpts.fake,
      engineId: id,
      connection: conn,
      scannedCommand: scanned && scanned.command || null,
    };
    if (proto === "codex" && createCodex) return createCodex(adapterOpts);
    if (proto === "pi-sdk") return createPi ? createPi(adapterOpts) : new (require("../../probes/adapters/pi-sdk").PiSdkAdapter)(adapterOpts);
    if (proto === "acp" && createGrok) return createGrok(adapterOpts);
    if (proto === "codex") return makeCodexAdapter(conn, adapterOpts);
    if (proto === "acp") return makeAcpAdapter(conn, adapterOpts, id === "grok");
    throw engineError("UNKNOWN_PROTOCOL", `未知接入协议：${id}`);
  }

  async function createAsync(id, createOpts) {
    if (require("./cli-updates").isCliUpdating(id)) throw engineError("CLI_UPDATING", "该智能体正在更新，请稍后重试");
    const conn = connectionOf(id);
    if (!conn || conn.enabled === false) throw engineError("ENGINE_UNAVAILABLE", `接入不可用：${id}`);
    assertEngineExecutionMode(id, createOpts && createOpts.executionMode);
    const proto = protocol(id);
    if (proto === "pi-sdk") return create(id, createOpts);
    const factory = proto === "codex" ? createCodex : proto === "acp" ? createGrok : null;
    if (factory && !opts.engineScanner && !opts.engineOptions) return create(id, createOpts);
    const cached = (engineScanner.peek() || []).find((row) => row.id === id);
    const harnessScanner = getScanner();
    const harness = (harnessScanner && harnessScanner.peek() || []).find((row) => row.id === id);
    const connection = { ...conn, command: conn.command || cached && cached.command || harness && harness.command || null };
    if (!connection.acpCommand && harness && !(id === "antigravity" && conn.command)) { connection.acpCommand = harness.acpCommand; connection.acpArgs = harness.acpArgs; }
    const adapterOpts = {
      ...(createOpts || {}),
      executionMode: engineExecutionMode(id, createOpts && createOpts.executionMode, "read-only"),
      projectRoot: createOpts && createOpts.cwd,
      engineId: id, connection,
      scannedCommand: harness && harness.command || cached && cached.command || null,
      configuredCommand: conn.acpCommand || conn.command || null,
    };
    if (factory) {
      if (id === "codex" || id === "grok") {
        const command = await engineScanner.commandFor(id, { command: conn.command });
        adapterOpts.connection = { ...connection, command };
      }
      if (require("./cli-updates").isCliUpdating(id)) throw engineError("CLI_UPDATING", "该智能体正在更新，请稍后重试");
      return factory(adapterOpts);
    }
    if (proto === "codex") {
      if (id === "codex") return spawnCodexAdapter(connection, adapterOpts, engineScanner);
      if (!await engineScanner.isFile(connection.command)) throw engineError("ENGINE_NOT_FOUND", "未找到这个智能体的命令行，请检查接入配置");
      const nextOpts = adapterOpts.fake
        ? adapterOpts
        : { ...adapterOpts, env: await withSystemProxyEnvAsync(adapterOpts.env || process.env), _systemProxyResolved: true };
      return makeCodexAdapter(connection, nextOpts);
    }
    if (proto === "acp") return spawnAcpAdapter(connection, adapterOpts, id === "grok", engineScanner);
    throw engineError("UNKNOWN_PROTOCOL", `未知接入协议：${id}`);
  }

  async function withTempAdapter(id, inspectOpts, work) {
    const project = inspectOpts && inspectOpts.project;
    const signal = inspectOpts && inspectOpts.signal;
    const aborted = () => engineError("MODELS_ABORTED", "模型读取已取消");
    if (temporaryAdaptersClosed) throw engineError("ENGINE_CLOSED", "引擎服务已关闭");
    if (signal && signal.aborted) throw aborted();
    const staleHandles = [...temporaryAdapters.values()].filter(h => h.engineId === id && h.error);
    if (staleHandles.length) {
      await Promise.allSettled(staleHandles.map(h => h.close()));
      if (signal && signal.aborted) throw aborted();
      if ([...temporaryAdapters.values()].some(h => h.engineId === id && h.error)) {
        throw cleanupError("MODEL_DISCOVERY_CLEANUP_REQUIRED", "临时运行环境尚未释放，请先重试清理", id);
      }
    }
    let adapter;
    let closePromise;
    const handle = { engineId: id, state: "creating", error: null, close: null };
    const closeAdapter = () => {
      if (!adapter) return Promise.resolve();
      if (!closePromise) {
        handle.state = "closing";
        const operation = Promise.resolve().then(async () => {
          if (typeof adapter.close !== "function") throw cleanupError("MODEL_DISCOVERY_CLEANUP_FAILED", "临时运行环境不支持确认关闭", id);
          let result;
          let processAlreadyGone = false;
          try {
            result = await adapter.close();
          } catch (closeErr) {
            if (closeErr && (closeErr.code === "ESRCH" || closeErr.code === "ENOENT")) {
              processAlreadyGone = true;
            } else {
              throw closeErr;
            }
          }
          if (processAlreadyGone) {
            inspectOpts?.onUnverifiedCleanup?.();
            handle.state = "closed"; handle.error = null;
            temporaryAdapters.delete(adapter);
            temporaryWarnings.push({ engineId: id, code: "CLOSE_PROCESS_ALREADY_GONE", cleanupVerified: false });
            if (temporaryWarnings.length > 100) temporaryWarnings.shift();
            return;
          }
          const receipt = result && typeof result === "object" ? result : adapter.lastClose;
          const terminal = receipt && receipt.terminalCleanup, tree = receipt && receipt.processTree;
          const unknownTerminal = Boolean(terminal && terminal.rootProcessExitConfirmed === true && terminal.observedTargetsReleased === true
            && terminal.coverageIncomplete === true && Array.isArray(terminal.remaining) && terminal.remaining.length === 0);
          const nativeRootConfirmed = Boolean(receipt && (receipt.rootProcessExitConfirmed === true || receipt.exited === true));
          const unknownTree = Boolean(receipt && receipt.rootProcessExitConfirmed === true && tree && tree.terminalUnobservedExit === true
            && tree.coverageIncomplete === true && tree.observedReleased === false && Array.isArray(tree.remaining) && tree.remaining.length === 0 && !tree.error);
          const terminalUnverified = Boolean(terminal && (terminal.observedTargetsReleased === false || !Array.isArray(terminal.remaining) || terminal.remaining.length
            || terminal.processExitConfirmed !== true && !unknownTerminal));
          const terminalCleanupOk = !terminal || terminal.cleanupVerified === true || unknownTerminal;
          // On Windows, short-lived metadata probes (e.g. `agy acp` / `grok` during imageCapabilities)
          // frequently exit faster than PowerShell/WMI can sample their PID, permanently memoizing
          // `terminalUnobservedExit: true`. When root exit is natively confirmed with zero observed
          // remaining targets and no inventory error, release the dead handle with a warning instead
          // of permanently wedging `temporaryAdapters`.
          const deadRootUnobservedTree = Boolean(nativeRootConfirmed && receipt && receipt.exited === true
            && (unknownTree || unknownTerminal) && !terminalUnverified && terminalCleanupOk && (!tree || !tree.error));
          if (terminalUnverified
            || receipt && (receipt.exited === false || receipt.rootProcessExitConfirmed === false
              || receipt.processExitConfirmed === false && !(nativeRootConfirmed && (unknownTree || unknownTerminal)))
            || tree && Array.isArray(tree.remaining) && tree.remaining.length > 0
            || tree && tree.supported && tree.observedReleased === false && !unknownTree
            || id === "dsh" && receipt && receipt.nativeSessionsClosed === false
            || inspectOpts?.requireVerifiedCleanup && (!receipt
              || (!deadRootUnobservedTree && (receipt.cleanupVerified !== true || receipt.processExitConfirmed !== true)))) {
            throw cleanupError("MODEL_DISCOVERY_CLEANUP_FAILED", "临时运行环境退出尚未确认", id);
          }
          handle.state = "closed"; handle.error = null;
          temporaryAdapters.delete(adapter);
          if (!receipt || unknownTree || unknownTerminal) {
            inspectOpts?.onUnverifiedCleanup?.();
            temporaryWarnings.push({ engineId: id, code: !receipt ? "CLOSE_RECEIPT_UNKNOWN" : "PROCESS_TREE_UNOBSERVED", cleanupVerified: false });
            if (temporaryWarnings.length > 100) temporaryWarnings.shift();
          }
        }).catch(() => {
          handle.state = "close_failed"; handle.error = "MODEL_DISCOVERY_CLEANUP_FAILED";
          if (closePromise === operation) closePromise = null;
          throw cleanupError("MODEL_DISCOVERY_CLEANUP_FAILED", "临时运行环境退出尚未确认，保留句柄以便重试清理", id);
        });
        closePromise = operation;
      }
      return closePromise;
    };
    handle.close = closeAdapter;
    let rejectAbort;
    const abortPromise = new Promise((resolve, reject) => { rejectAbort = reject; });
    abortPromise.catch(() => {});
    const onAbort = () => { rejectAbort(aborted()); };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    const wait = (value) => Promise.race([value, abortPromise]);
    const creation = createAsync(id, {
      cwd: project,
      nativeId: inspectOpts && inspectOpts.nativeId,
      executionMode: id === "dsh" ? "native" : "read-only",
      metadataOnly: Boolean(inspectOpts && inspectOpts.metadataDiscovery),
      env: inspectOpts && inspectOpts.env,
      onEvent: () => {},
      onApproval: async () => "decline",
      onPermission: async () => ({ outcome: { outcome: "cancelled" } }),
      fake: inspectOpts && inspectOpts.fake,
    }).then(async (created) => {
      adapter = created;
      temporaryAdapters.set(adapter, handle);
      if (temporaryAdaptersClosed || signal && signal.aborted) {
        await closeAdapter();
        throw temporaryAdaptersClosed ? engineError("ENGINE_CLOSED", "引擎服务已关闭") : aborted();
      }
      handle.close = () => {
        rejectAbort(engineError("ENGINE_CLOSED", "引擎服务已关闭"));
        return closeAdapter();
      };
      handle.state = "active";
      return adapter;
    }).finally(() => { pendingAdapterCreations.delete(creation); });
    pendingAdapterCreations.add(creation);
    try {
      await wait(creation);
      if (temporaryAdaptersClosed) throw engineError("ENGINE_CLOSED", "引擎服务已关闭");
      if (signal && signal.aborted) { onAbort(); throw aborted(); }
      if (typeof adapter.start === "function") await wait(adapter.start());
      if (typeof adapter.initialize === "function") await wait(adapter.initialize());
      if (!(inspectOpts && inspectOpts.metadataDiscovery) && typeof adapter.pickAuthMethod === "function") {
        const method = adapter.pickAuthMethod();
        if (method && !isInteractiveAuthMethod(method, adapter) && typeof adapter.authenticate === "function") {
          try {
            await wait(adapter.authenticate());
          } catch (err) {
            adapter.authError = err;
          }
        }
      }
      if (signal && signal.aborted) throw aborted();
      return await wait(work(adapter));
    } finally {
      if (signal) signal.removeEventListener("abort", onAbort);
      await closeAdapter();
    }
  }

  function capabilitiesOf(id, adapter) {
    const proto = protocol(id);
    if (proto === "pi-sdk") return engineCapabilities(proto, adapter, id);
    if (proto === "acp") {
      const caps = typeof adapter.agentCapabilities === "function" ? adapter.agentCapabilities() : {};
      const prompt = (caps && (caps.promptCapabilities || caps.prompt)) || {};
      return {
        ...engineCapabilities(proto, adapter, id),
        protocol: "acp",
        canSteer: adapter.canSteer === true && typeof adapter.turnSteer === "function",
        loadSession: Boolean(caps.loadSession),
        image: engineCapabilities(proto, adapter, id).image,
        fsRead: id !== "dsh",
        fsWrite: id !== "dsh" && adapter.fsWriteMode !== "deny",
        terminal: id !== "dsh" && Boolean(adapter.terminalEnabled),
        promptCapabilities: caps.promptCapabilities || null,
        sessionCapabilities: caps.sessionCapabilities || null,
      };
    }
    const init = adapter.initializeResult || {};
    return {
      ...engineCapabilities(proto, adapter, id),
      protocol: "codex",
      canSteer: adapter.canSteer === true && typeof adapter.turnSteer === "function",
      platformOs: init.platformOs || null,
      platformFamily: init.platformFamily || null,
      userAgent: init.userAgent || null,
      modelList: typeof adapter.listModels === "function",
    };
  }

  const imageCache = new Map(), imageProbes = new Map();
  const imageClock = () => opts.now ? new Date(opts.now()).getTime() : Date.now();

  function imageBinding(id) {
    if (temporaryAdaptersClosed) throw engineError("ENGINE_CLOSED", "引擎服务已关闭");
    const conn = connectionOf(id);
    const updating = require("./cli-updates").isCliUpdating(id);
    if (!conn || conn.enabled === false || updating) {
      for (const [key, cached] of imageCache) if (cached.id === id) imageCache.delete(key);
      for (const entry of imageProbes.values()) if (entry.id === id) entry.controller.abort();
      if (updating) throw engineError("CLI_UPDATING", "该智能体正在更新，请稍后重试");
      throw engineError("ENGINE_UNAVAILABLE", "接入不可用", { statusCode: 409 });
    }
    return opts.getAcpPreviewBinding?.(id) ?? connectionBinding({ [id]: conn }, id, protocol(id));
  }

  function imageKey(id, options, binding) {
    // Include the discovered wire as well as configured arguments, without
    // retaining paths or CLI arguments in keys. Never trigger a scan here.
    const scannerWire = scanner => {
      const row = scanner?.peek?.()?.find(item => item.id === id);
      return row && [row.command, row.acpCommand, row.acpArgs, row.versionText];
    };
    return createHash("sha256").update(JSON.stringify([id, binding, imageWireKind(id, options.nativeId),
      options.project, options.sessionId, options.nativeId || null, !!options.fake,
      connectionOf(id)?.versionText, scannerWire(engineScanner), scannerWire(getScanner())])).digest("hex");
  }

  function imageResult(id, adapter) {
    const caps = capabilitiesOf(id, adapter);
    // Runtime arguments may contain private directory names or credentials.
    const command = adapter.command && path.basename(String(adapter.command));
    const wire = command ? command + (typeof adapter.argv === "function" && adapter.argv()?.[0] === "acp" ? " acp" : "") : null;
    return { image: caps.image === true, executionModes: caps.executionModes, transport: adapter.antigravityTransport || null, wire };
  }

  async function imageCapabilities(id, options = {}) {
    const { signal, sessionId, project, nativeId, force } = options;
    if (signal?.aborted) throw engineError("MODELS_ABORTED", "模型读取已取消");
    const binding = imageBinding(id);
    const key = imageKey(id, options, binding);
    const legacy = imageWireKind(id, nativeId) === "legacy-shim";
    const stale = [...temporaryAdapters.values()].some(h => h.engineId === id && h.error);
    const fresh = force || stale || options.env;
    if (fresh) imageCache.delete(key);
    if (!fresh) {
      // Read negotiated metadata only. Never claim, initialize, or release
      // another running turn's adapter during intake.
      if (sessionId && !options.fake) for (const rt of opts.getImageRuntimes?.() || []) {
        const a = rt.adapter;
        if (rt.engine !== id || rt.sessionId !== sessionId || rt.project !== project ||
            (rt.nativeId || null) !== (nativeId || null) || rt.nativeBindingHash !== binding ||
            rt.initializing || rt.releasing || rt.configurationInvalidated || !a || a.initializeResult === null ||
            a.client?.closed || a.client?.transportError || (a.antigravityTransport === "legacy-shim") !== legacy) continue;
        const liveRes = imageResult(id, a);
        if (liveRes.image && !options.env) {
          imageCache.delete(key);
          imageCache.set(key, { id, result: liveRes, expires: imageClock() + IMAGE_CAPABILITY_TTL_MS });
          if (imageCache.size > 128) imageCache.delete(imageCache.keys().next().value);
        } else {
          imageCache.delete(key);
        }
        return liveRes;
      }
      const cached = imageCache.get(key);
      if (cached && cached.expires > imageClock()) return structuredClone(cached.result);
      // On cache miss, borrow read-only negotiated metadata from any healthy,
      // already-initialized native-acp Antigravity runtime for the same project
      // and binding instead of spawning a cold temporary agy.EXE + MCP tree
      // synchronously on the HTTP submission path.
      if (!legacy && !options.fake && id === "antigravity") {
        for (const rt of opts.getImageRuntimes?.() || []) {
          const a = rt.adapter;
          if (rt.engine !== "antigravity" || rt.project !== project || rt.nativeBindingHash !== binding ||
              rt.initializing || rt.releasing || rt.configurationInvalidated || !a || a.initializeResult === null ||
              a.client?.closed || a.client?.transportError || a.antigravityTransport !== "native-acp") continue;
          const peerRes = imageResult(id, a);
          if (peerRes.image) {
            if (!options.env) {
              imageCache.delete(key);
              imageCache.set(key, { id, result: peerRes, expires: imageClock() + IMAGE_CAPABILITY_TTL_MS });
              if (imageCache.size > 128) imageCache.delete(imageCache.keys().next().value);
            }
            return structuredClone(peerRes);
          }
        }
      }
    }
    // A forced resume must not borrow a pending standby handshake. Its
    // predecessor may still finish for its callers, but cannot seed the cache.
    const forceKey = "fresh:" + key;
    if (fresh && imageProbes.has(key)) imageProbes.get(key).superseded = true;
    const pendingKey = options.env ? Symbol() : fresh || imageProbes.has(forceKey) ? forceKey : key;
    let entry = imageProbes.get(pendingKey);
    if (!entry || entry.controller.signal.aborted || entry.superseded) {
      const controller = new AbortController();
      entry = { id, controller, waiters: 0 };
      imageProbes.set(pendingKey, entry);
      entry.promise = (async () => {
        const shared = controller.signal;
        let result, verified = true;
        if (!fresh && !legacy && !options.fake && id === "antigravity" && opts.getImageStandby) {
          const standby = await waitForProbe(opts.getImageStandby({ project, nativeBindingHash: binding }), shared);
          if (standby) result = imageResult(id, standby);
        }
        if (!result) {
          result = await withTempAdapter(id, { ...options, signal: shared, metadataDiscovery: true, requireVerifiedCleanup: true,
            onUnverifiedCleanup: () => { verified = false; } }, adapter => imageResult(id, adapter));
        }
        if (imageBinding(id) !== binding) throw bindingConflict();
        if (verified && !entry.superseded && !shared.aborted && result.image && !options.env && imageKey(id, options, binding) === key) {
          imageCache.delete(key);
          imageCache.set(key, { id, result, expires: imageClock() + IMAGE_CAPABILITY_TTL_MS });
          if (imageCache.size > 128) imageCache.delete(imageCache.keys().next().value);
        }
        return result;
      })().finally(() => {
        if (imageProbes.get(pendingKey) === entry) imageProbes.delete(pendingKey);
      });
    }
    entry.waiters++;
    try { return structuredClone(await waitForProbe(entry.promise, signal)); }
    finally {
      // Only the last departing request can cancel the shared cold process.
      if (--entry.waiters === 0 && (entry.superseded || imageProbes.get(pendingKey) === entry)) {
        if (imageProbes.get(pendingKey) === entry) imageProbes.delete(pendingKey);
        entry.controller.abort();
      }
    }
  }

  function authOf(id, adapter) {
    if (id === "dsh") return { status: "unknown", methodId: null, methods: [], controlPlaneAuthentication: "not_required", providerAuthenticationVerified: false };
    if (protocol(id) === "acp") {
      const methods = ((adapter.initializeResult && adapter.initializeResult.authMethods) || []).map((m) => (m && m.id) || m).filter(Boolean);
      const method = typeof adapter.pickAuthMethod === "function" ? adapter.pickAuthMethod() : null;
      if (adapter.authResult) return { status: "ok", methodId: method, methods };
      if (adapter.authError) {
        return {
          status: "error",
          methodId: method,
          methods,
          detail: redactString(String(adapter.authError.message || adapter.authError)).slice(0, 200),
        };
      }
      if (isInteractiveAuthMethod(method, adapter)) return { status: "needs_login", methodId: method, methods };
      if (!method) return { status: methods.length ? "needs_login" : "none", methods };
      return { status: "unknown", methodId: method, methods };
    }
    const listed = list().find((row) => row.id === id);
    if (listed && listed.auth) return listed.auth;
    return { status: adapter.initializeResult ? "unknown" : "unknown" };
  }

  async function inspect(id, inspectOpts) {
    const meta = list().find((row) => row.id === id) || { id, name: id, found: false, versionText: "" };
    const proto = protocol(id);
    if (proto === "pi-sdk") {
      const sources = typeof opts.getModelSources === "function" ? opts.getModelSources() : null;
      const configured = sources ? await sources.list() : [];
      return { ...meta, connected: false, auth: { status: configured.some((s) => s.hasCredential) ? "configured_unverified" : "needs_configuration" }, capabilities: engineCapabilities(proto), error: meta.found ? null : { code: "PI_NOT_INSTALLED", message: "请安装 Pi 可选运行组件" } };
    }
    if (!proto) {
      return {
        id,
        name: meta.name || id,
        found: false,
        versionText: meta.versionText || "",
        protocol: null,
        currentModel: null,
        currentEffort: null,
        connected: false,
        auth: { status: "unknown" },
        capabilities: {},
        error: { code: "UNKNOWN_PROTOCOL", message: `未知接入协议：${id}` },
      };
    }
    try {
      return await withTempAdapter(id, inspectOpts, async (adapter) => {
        const initState = extractAcpModelState(adapter.initializeResult);
        const { readLocalAuthAsync } = require("./harnesses");
        const scanner = getScanner();
        const local = scanner
          ? await scanner.readLocalAuthAsync(id, meta.command || adapter.command)
          : await readLocalAuthAsync(id, meta.command || adapter.command);
        const acp = authOf(id, adapter);
        return {
          id,
          name: meta.name || id,
          found: meta.found !== false,
          versionText: meta.versionText || "",
          protocol: proto,
          command: adapter.command || meta.command || null,
          currentModel: adapter.currentModel || initState.currentModel || null,
          currentEffort: adapter.currentEffort || initState.currentEffort || null,
          connected: Boolean(adapter.initializeResult),
          auth: local && local.status === "ok" ? local
            : acp && (acp.status === "ok" || acp.status === "logged_in") ? acp
              : local && local.status ? local : acp,
          capabilities: capabilitiesOf(id, adapter),
          error: null,
        };
      });
    } catch (err) {
      return {
        id,
        name: meta.name || id,
        found: meta.found !== false,
        versionText: meta.versionText || "",
        protocol: proto,
        currentModel: null,
        currentEffort: null,
        connected: false,
        auth: { status: "error" },
        capabilities: {},
        error: { code: err && err.code || "INSPECT_FAILED", message: redactString(String(err && err.message || err)).slice(0, 500) },
      };
    }
  }

  function modelDiscoveryState(id) {
    const proto = protocol(id), connection = connectionOf(id);
    if (!proto || proto === "pi-sdk") return { status: "unsupported", canDiscover: false };
    if (!connection || connection.enabled === false) return { status: "unavailable", canDiscover: false };
    const injected = proto === "codex" ? createCodex : createGrok;
    const row = list().find(item => item.id === id);
    if (!injected && (!row || row.found !== true)) return { status: "unavailable", canDiscover: false };
    return { status: "not_started", canDiscover: true };
  }

  function modelDiscoveryError(error) {
    const code = error && (error.code != null ? error.code : error.rpcError && error.rpcError.code);
    const message = error && (error.message || error.rpcError && error.rpcError.message) || "";
    if (code === "CLI_UPDATING") return { status: "unavailable", code, message: "该智能体正在更新，请稍后重试" };
    // A cancelled read is not a failed one: keep its own code so callers do
    // not tell the user to check a connection that was never at fault.
    if (code === "MODELS_ABORTED") return { status: "failed", code, message: "模型读取已取消" };
    if (code === "MODEL_DISCOVERY_CLEANUP_FAILED" || code === "MODEL_DISCOVERY_CLEANUP_REQUIRED") return { status: "failed", code, message: "临时目录运行环境尚未释放，请重试清理" };
    if (code === "ENGINE_CLOSED" || code === "ENGINE_NOT_FOUND" || code === "ENGINE_UNAVAILABLE" || code === "ENOENT" || code === "EPERM") return { status: "unavailable", code, message: "智能体尚未安装、已停用或当前不可用" };
    if (code === "MODEL_LIST_UNSUPPORTED" || code === "UNKNOWN_PROTOCOL" || code === "ACP_VERSION_UNSUPPORTED" || code === -32601) return { status: "unsupported", code: "MODEL_LIST_UNSUPPORTED", message: "当前接入尚未提供可用的模型目录元数据" };
    if (code === "AUTH_REQUIRED" || code === "NO_AUTH_METHOD" || /auth|login required|not logged|未登录|authenticate/i.test(String(message))) return { status: "auth_required", code: "AUTH_REQUIRED", message: "请先通过该智能体支持的入口完成登录，再刷新模型目录" };
    return { status: "failed", code: "MODELS_FAILED", message: "模型目录读取失败，请检查接入后手动重试" };
  }

  async function models(id, inspectOpts) {
    const proto = protocol(id);
    if (proto === "pi-sdk") {
      const sources = typeof opts.getModelSources === "function" ? opts.getModelSources() : null;
      const models = sources ? await sources.getModels(inspectOpts && inspectOpts.sourceConnectionId) : [];
      return { engineId: id, id, protocol: proto, models, currentModel: null, currentEffort: null,
        capabilities: engineCapabilities(proto), complete: true, advertised: models.length > 0, configuredOnly: true,
        catalogOnly: true, authValidated: false, catalogScope: "source", catalogSource: "configured-model-sources", error: null };
    }
    const empty = {
      engineId: id,
      id,
      protocol: proto,
      currentModel: null,
      currentEffort: null,
      models: [],
      capabilities: {},
      complete: false,
      advertised: false,
      error: null,
    };
    if (!proto) {
      return { ...empty, discovery: { status: "unsupported", canDiscover: false }, error: { code: "UNKNOWN_PROTOCOL", message: "未知接入协议" } };
    }
    const project = (inspectOpts && inspectOpts.project) || os.homedir();
    const cacheOnly = Boolean(inspectOpts && inspectOpts.nativeCacheOnly);
    if (cacheOnly || id === "codex" && !(inspectOpts && inspectOpts.force) && (!createCodex || opts.nativeModelCatalogOptions)) {
      const { readLocalNativeCatalog } = require("./native-models");
      const local = await readLocalNativeCatalog(id, { ...(opts.nativeModelCatalogOptions || {}), signal: inspectOpts.signal });
      if (local) return { ...empty, ...local, capabilities: engineCapabilities(proto), complete: true, advertised: true,
        discovery: { status: "ready", canDiscover: modelDiscoveryState(id).canDiscover }, error: null };
    }
    if (cacheOnly) {
      return { ...empty, catalogOnly: true, authValidated: false, catalogScope: "project", catalogSource: "not-loaded",
        discovery: modelDiscoveryState(id), error: { code: "MODEL_CATALOG_NOT_LOADED", message: "尚无可用的本机模型目录缓存" } };
    }
    const availability = modelDiscoveryState(id);
    if (!availability.canDiscover) return { ...empty, discovery: availability, error: { code: "ENGINE_UNAVAILABLE", message: "智能体尚未安装、已停用或当前不可用" } };
    try {
      if (inspectOpts && inspectOpts.force) await retryTemporaryAdapterCleanup(id);
      const previewBinding = proto === "acp" ? opts.getAcpPreviewBinding?.(id) : null;
      let observedCommands = null;
      const result = await withTempAdapter(id, { ...(inspectOpts || {}), metadataDiscovery: true }, async (adapter) => {
        if (proto === "codex") {
          if (typeof adapter.listModels !== "function") throw engineError("MODEL_LIST_UNSUPPORTED", "接入未提供模型目录方法");
          const catalog = await adapter.listModels();
          const listModels = (catalog.data || []).map(normalizeCodexModel).filter(Boolean);
          return {
            engineId: id,
            id,
            protocol: proto,
            currentModel: adapter.currentModel || null,
            currentEffort: adapter.currentEffort || null,
            models: listModels,
            capabilities: capabilitiesOf(id, adapter),
            catalogOnly: true,
            authValidated: false,
            catalogScope: "project",
            catalogSource: "codex-model-list-rpc",
            complete: Boolean(catalog.complete),
            advertised: listModels.length > 0 || Boolean(adapter.currentModel),
            error: null,
          };
        }
        const initState = extractAcpModelState(adapter.initializeResult);
        let sessionState = { models: [], currentModel: null, currentEffort: null, advertised: false };
        if (!initState.models.length && typeof adapter.sessionNew === "function") {
          const created = await adapter.sessionNew({ cwd: project, yoloMode: false, mcpServers: [] });
          sessionState = extractAcpModelState(created);
          if (created?.sessionId) {
            // ACP can announce commands just after session/new resolves. Give
            // that notification a brief window before this metadata adapter closes.
            if (previewBinding && adapter.listCommands?.(created.sessionId) == null)
              await adapter.waitForCommandCatalog?.(created.sessionId, 200);
            observedCommands = adapter.listCommands?.(created.sessionId);
          }
        }
        if (!initState.models.length && !sessionState.advertised && typeof adapter.sessionNew !== "function") throw engineError("MODEL_LIST_UNSUPPORTED", "接入未提供模型目录方法");
        const chosen = sessionState.advertised ? sessionState : initState;
        const accountScopedAcp = ["antigravity", "grok", "claude", "gemini"].includes(id);
        return {
          engineId: id,
          id,
          protocol: proto,
          currentModel: adapter.currentModel || chosen.currentModel || null,
          currentEffort: adapter.currentEffort || chosen.currentEffort || null,
          models: chosen.models || [],
          capabilities: capabilitiesOf(id, adapter),
          catalogOnly: true,
          authValidated: false,
          catalogScope: accountScopedAcp ? "engine" : "project",
          catalogSource: "acp-session-model-state",
          complete: Boolean(chosen.advertised),
          advertised: Boolean(chosen.advertised),
          error: null,
        };
      });
      if (previewBinding && Array.isArray(observedCommands) && !inspectOpts?.signal?.aborted) {
        opts.onAcpCommandPreview?.(id, project, previewBinding, observedCommands);
      }
      return { ...result, discovery: { status: result.models.length ? "ready" : "empty", canDiscover: true } };
    } catch (err) {
      const problem = modelDiscoveryError(err);
      return {
        ...empty,
        discovery: { status: problem.status, canDiscover: problem.status !== "unavailable" && problem.status !== "unsupported" },
        error: { code: problem.code, message: problem.message },
      };
    }
  }

  async function accountQuota(id, inspectOpts) {
    if (id === "antigravity") {
      const quotaDeps = inspectOpts && inspectOpts.quotaDeps && typeof inspectOpts.quotaDeps === "object"
        ? inspectOpts.quotaDeps : {};
      let command = quotaDeps.command || null;
      if (!command && !quotaDeps.runCommand) {
        const { isAgyBinary, discoverHarnessCommand } = require("./harnesses");
        const conn = getConnections() && getConnections().antigravity;
        const scanner = typeof getHarnessScanner === "function" ? getHarnessScanner() : null;
        const scanned = scanner && typeof scanner.peek === "function"
          ? (scanner.peek() || []).find((row) => row && row.id === "antigravity") : null;
        command = (conn && isAgyBinary(conn.command) && conn.command)
          || (scanned && isAgyBinary(scanned.command) && scanned.command)
          || (conn && isAgyBinary(conn.acpCommand) && conn.acpCommand)
          || (!inspectOpts?.fake ? discoverHarnessCommand("antigravity") : null)
          || null;
      }
      if (!command && !quotaDeps.runCommand && inspectOpts && inspectOpts.skipIfNotInstalled) return null;
      return fetchAntigravityAccountQuota({ ...quotaDeps, command });
    }
    const proto = protocol(id);
    if (proto !== "codex") {
      return {
        engine: id,
        source: "cli",
        available: false,
        windows: [],
        error: { code: "UNSUPPORTED", message: "该终端没有 ChatGPT 账户配额接口" },
        fetchedAt: new Date().toISOString(),
      };
    }
    try {
      return await withTempAdapter(id, inspectOpts, async (adapter) => {
        if (typeof adapter.accountRateLimits !== "function") {
          throw engineError("QUOTA_UNSUPPORTED", "当前 Codex CLI 不支持账户配额读取");
        }
        const [account, rateLimits, usage] = await Promise.all([
          typeof adapter.accountRead === "function"
            ? adapter.accountRead({ refreshToken: false }, 12000).catch(() => null)
            : Promise.resolve(null),
          adapter.accountRateLimits(12000),
          typeof adapter.accountUsage === "function"
            ? adapter.accountUsage({}, 12000).catch(() => null)
            : Promise.resolve(null),
        ]);
        return normalizeCodexQuota({ account, rateLimits, usage });
      });
    } catch (err) {
      return {
        engine: id,
        source: "cli",
        available: false,
        auth: null,
        plan: null,
        planLabel: null,
        windows: [],
        products: [],
        resetCredits: null,
        usage: null,
        error: {
          code: (err && err.code) || "QUOTA_FAILED",
          message: redactString(String(err && err.message || err)).slice(0, 500),
        },
        fetchedAt: new Date().toISOString(),
      };
    }
  }

  async function consumeAccountResetCredit(id, { creditId = null, idempotencyKey } = {}, inspectOpts) {
    const proto = protocol(id);
    if (proto !== "codex") {
      const err = engineError("UNSUPPORTED", "当前仅 Codex 支持手动重置配额券");
      err.statusCode = 400;
      throw err;
    }
    return withTempAdapter(id, inspectOpts, async (adapter) => {
      if (typeof adapter.accountConsumeRateLimitResetCredit !== "function") {
        const err = engineError("RESET_CREDIT_UNSUPPORTED", "当前 Codex CLI 不支持手动消费重置券");
        err.statusCode = 501;
        throw err;
      }
      return adapter.accountConsumeRateLimitResetCredit({ creditId, idempotencyKey }, 20000);
    });
  }

  function temporaryAdapterStatus() {
    return { remaining: temporaryAdapters.size, handles: [...temporaryAdapters.values()].map(handle => ({ engineId: handle.engineId,
      state: handle.state, ...(handle.error ? { error: handle.error } : {}) })), warnings: temporaryWarnings.map(item => ({ ...item })) };
  }

  async function retryTemporaryAdapterCleanup(engineId) {
    const scope = typeof engineId === "string" && engineId.trim() ? engineId.trim() : null;
    const matches = handle => handle.error && (!scope || handle.engineId === scope);
    const targets = [...temporaryAdapters.values()].filter(matches);
    const results = await Promise.allSettled(targets.map(handle => handle.close()));
    if (results.some(result => result.status === "rejected") || [...temporaryAdapters.values()].some(matches)) {
      throw cleanupError("MODEL_DISCOVERY_CLEANUP_FAILED", "临时运行环境尚未释放，已保留句柄", scope);
    }
    return temporaryAdapterStatus();
  }

  function closeTemporaryAdapters() {
    if (temporaryClosePromise) return temporaryClosePromise;
    temporaryAdaptersClosed = true;
    imageCache.clear();
    for (const entry of imageProbes.values()) entry.controller.abort();
    const operation = Promise.allSettled([
      ...[...temporaryAdapters.values()].map(handle => handle.close()),
      ...pendingAdapterCreations,
    ]).then(results => {
      if (temporaryAdapters.size || results.some(result => result.status === "rejected" && result.reason && result.reason.code === "MODEL_DISCOVERY_CLEANUP_FAILED")) {
        throw cleanupError("MODEL_DISCOVERY_CLEANUP_FAILED", "临时运行环境尚未释放，已保留句柄以便重试");
      }
      return temporaryAdapterStatus();
    }).catch(error => {
      if (temporaryClosePromise === operation) temporaryClosePromise = null;
      throw error;
    });
    temporaryClosePromise = operation;
    return temporaryClosePromise;
  }

  return {
    list,
    listAsync,
    engineScanner,
    prewarmEngines: () => engineScanner.scan(false),
    closeEngineDiscovery: () => engineScanner.close(),
    resolveEngine: (id, options) => engineScanner.resolveEngine(id, options),
    resolveEngineCommand: (id, options) => engineScanner.commandFor(id, options),
    protocol,
    modelResolutionKnown,
    create,
    createAsync,
    sessionAction: (id, options) => {
      const methods = { archive: "threadArchive", restore: "threadUnarchive", delete: "threadDelete", read: "threadRead" };
      const method = methods[options && options.operation];
      if (protocol(id) !== "codex" || !method || !options.nativeId || typeof options.nativeId !== "string") {
        return Promise.reject(engineError("SESSION_ACTION_UNSUPPORTED", "当前引擎未接通该原生会话操作"));
      }
      return withTempAdapter(id, { project: options.cwd, env: options.env, metadataDiscovery: true }, adapter => {
        if (typeof adapter[method] !== "function") throw engineError("SESSION_ACTION_UNSUPPORTED", "当前引擎版本未提供该原生会话操作");
        return adapter[method]({ threadId: options.nativeId, ...(options.operation === "read" ? { includeTurns: false } : {}) });
      });
    },
    inspect,
    imageCapabilities,
    models,
    modelDiscoveryState,
    temporaryAdapterStatus,
    retryTemporaryAdapterCleanup,
    accountQuota,
    consumeAccountResetCredit,
    closeTemporaryAdapters,
  };
}

module.exports = {
  createEngineRegistry,
  imageWireKind,
  DEFAULT_CODEX_ARGS,
  normalizeCodexModel,
  extractAcpModelState,
  isInteractiveAuthMethod,
};
