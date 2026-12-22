"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const REGISTRY_VERSION = 1;
const READY_TIMEOUT_MS = 12000;
const HEALTH_POLL_MS = 120;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_ARGS_COUNT = 64;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ARG_FORBIDDEN_RE = /[\0\r\n]/;
const ALLOWED_COMMANDS = new Set(["node", "node.exe", "python", "python.exe", "python3"]);

const MENU_ICONS = new Set([
  "plug", "puzzle", "globe", "calculator", "activity",
  "terminal", "code", "layers", "database", "browser",
  "file-text", "search", "calendar", "chart", "sliders",
  "zap", "folder", "clock", "sparkles",
]);
const SKIP_SCAN_DIRS = new Set(["node_modules", ".git", ".svn", ".hg", "dist", "build", "sidecars"]);
const MAX_SCAN_VISITS = 500;
const SOURCE_LABELS = Object.freeze({
  bundled: "内置工具",
  huixin: "彗心扩展",
  "huixin-plugin": "彗心插件",
  antigravity: "Antigravity",
  claude: "Claude",
  codex: "Codex",
  "custom-sidecar": "本地扩展",
  "custom-web": "网页工具",
});

// Menu preferences must never override launch arguments, paths or permissions.
function menuSettings(raw) {
  const menu = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return menu;
  if (typeof raw.shortTitle === "string" && raw.shortTitle.trim()) menu.shortTitle = raw.shortTitle.trim().slice(0, 24);
  if (MENU_ICONS.has(raw.icon)) menu.icon = raw.icon;
  if (Number.isSafeInteger(raw.order)) menu.order = raw.order;
  const keys = raw.shortcut;
  if (Array.isArray(keys) && keys.length === 3 && keys[0] === "Alt" && keys[1] === "Shift"
      && typeof keys[2] === "string" && /^[A-Z]$/.test(keys[2])) menu.shortcut = keys;
  return menu;
}

function fail(statusCode, message, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

function sanitizeId(raw) {
  const s = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return s;
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function atomicWriteJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

function isValidWebUrl(rawUrl) {
  if (typeof rawUrl !== "string") return false;
  if (CONTROL_CHAR_RE.test(rawUrl)) return false;
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    if (u.username || u.password) return false;
    if (CONTROL_CHAR_RE.test(u.href)) return false;
    return Boolean(u.hostname);
  } catch {
    return false;
  }
}

function isPathInside(parentDir, targetPath) {
  if (!parentDir || !targetPath) return false;
  const p = path.resolve(parentDir);
  const t = path.resolve(targetPath);
  const rel = path.relative(p, t);
  if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || rel.startsWith("../") || path.isAbsolute(rel)) {
    return false;
  }
  return true;
}

function safeRealpath(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return null;
  }
}

function hasSymlinkBetween(baseDir, targetPath) {
  const absBase = path.resolve(baseDir);
  const absTarget = path.resolve(targetPath);
  const rel = path.relative(absBase, absTarget);
  if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) return true;
  if (!rel) return false;
  let cur = absBase;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, part);
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function readManifestJsonSafe(filePath, realRootDir) {
  try {
    const lst = fs.lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_MANIFEST_BYTES) return null;
    if (realRootDir) {
      const realFile = fs.realpathSync(filePath);
      if (!isPathInside(realRootDir, realFile)) return null;
    }
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function sanitizeSpawnArgs(rawArgs) {
  if (rawArgs === undefined || rawArgs === null) return [];
  if (!Array.isArray(rawArgs) || rawArgs.length > MAX_ARGS_COUNT) return null;
  const out = [];
  for (const item of rawArgs) {
    if (typeof item !== "string" || ARG_FORBIDDEN_RE.test(item)) return null;
    out.push(item);
  }
  return out;
}

function isCommandAllowed(command, sidecarDir) {
  try {
    resolveSpawnCommand(command, sidecarDir);
    return true;
  } catch {
    return false;
  }
}

function fallbackDirName(absDir) {
  const base = path.basename(absDir);
  if (/^v?\d+\.\d+(?:\.\d+)?(?:[-+][a-zA-Z0-9._-]+)?$/i.test(base)) {
    const parent = path.basename(path.dirname(absDir));
    if (parent && parent !== "cache" && parent !== "plugins" && parent !== "extensions") {
      return parent;
    }
  }
  return base;
}

function resolveOptionalDir(override, fallback) {
  if (override === null || override === false || override === "") return "";
  return path.resolve(override || fallback);
}

/**
 * Inspect a lightweight Huixin extension manifest (`huixin-ext.json`).
 * Supports `kind: "sidecar"` (local node/python service) and `kind: "web"` (safe http/https URL).
 */
function inspectHuixinExtManifest(absDir, realAbsDir) {
  const manifestPath = path.join(absDir, "huixin-ext.json");
  const meta = readManifestJsonSafe(manifestPath, realAbsDir);
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;

  let kind = "";
  if (meta.kind === "web") kind = "web";
  else if (meta.kind === "sidecar") kind = "sidecar";
  else if (!meta.kind && typeof meta.url === "string" && meta.url.trim() && !meta.command) kind = "web";
  else if (!meta.kind && typeof meta.command === "string" && meta.command.trim()) kind = "sidecar";
  else return null;

  const baseId = sanitizeId(meta.id || meta.name || fallbackDirName(absDir));
  if (!baseId) return null;

  const nestedMenu = menuSettings(meta.huixin);
  const directMenu = menuSettings(meta);
  const menu = { ...nestedMenu, ...directMenu };

  const displayName = String(meta.displayName || meta.name || baseId).trim().slice(0, 60);
  const shortTitle = String(menu.shortTitle || displayName).trim().slice(0, 24);
  const version = String(meta.version || "1.0.0").trim().slice(0, 32);

  if (kind === "web") {
    if (typeof meta.url !== "string" || !isValidWebUrl(meta.url)) return null;
    const rawUrl = meta.url.trim();
    return {
      id: baseId,
      kind: "web",
      manifestType: "huixin-ext",
      name: String(meta.name || baseId),
      displayName,
      shortTitle,
      version,
      description: String(meta.description || rawUrl).trim().slice(0, 240),
      icon: menu.icon || "globe",
      shortcut: menu.shortcut || null,
      order: menu.order ?? 100,
      pluginDir: absDir,
      url: rawUrl,
    };
  }

  if (typeof meta.command !== "string" || CONTROL_CHAR_RE.test(meta.command)) return null;
  const command = meta.command.trim();
  if (!command) return null;

  const args = sanitizeSpawnArgs(meta.args);
  if (!args) return null;

  let sidecarDir = absDir;
  if (typeof meta.cwd === "string" && meta.cwd.trim()) {
    if (CONTROL_CHAR_RE.test(meta.cwd)) return null;
    const candidate = path.resolve(absDir, meta.cwd.trim());
    if (candidate !== absDir) {
      if (!isPathInside(absDir, candidate) || hasSymlinkBetween(absDir, candidate)) return null;
      let candLstat;
      try {
        candLstat = fs.lstatSync(candidate);
      } catch {
        return null;
      }
      if (candLstat.isSymbolicLink() || !candLstat.isDirectory()) return null;
      const realCandidate = safeRealpath(candidate);
      if (!realCandidate || (realCandidate !== realAbsDir && !isPathInside(realAbsDir, realCandidate))) {
        return null;
      }
      sidecarDir = candidate;
    }
  }

  if (!isCommandAllowed(command, sidecarDir)) return null;

  const rawEntry = typeof meta.entryPath === "string" ? meta.entryPath.trim() : "/";
  const entryPath = rawEntry.startsWith("/") && !rawEntry.startsWith("//") && !CONTROL_CHAR_RE.test(rawEntry)
    ? rawEntry
    : "/";

  return {
    id: baseId,
    kind: "sidecar",
    manifestType: "huixin-ext",
    name: String(meta.name || baseId),
    displayName,
    shortTitle,
    version,
    description: String(meta.description || "").trim().slice(0, 240),
    icon: menu.icon || "plug",
    shortcut: menu.shortcut || null,
    order: menu.order ?? 100,
    pluginDir: absDir,
    sidecarDir,
    command,
    args,
    entryPath,
  };
}

/**
 * Inspect a local extension directory (supports Huixin `huixin-ext.json`
 * as well as Antigravity / Claude / Codex compatible `sidecar.json` web UI plugins).
 */
function inspectExtensionDir(pluginDir) {
  const absDir = path.resolve(String(pluginDir || ""));
  let dirLstat;
  try {
    dirLstat = fs.lstatSync(absDir);
  } catch {
    return null;
  }
  if (dirLstat.isSymbolicLink() || !dirLstat.isDirectory()) return null;
  const realAbsDir = safeRealpath(absDir);
  if (!realAbsDir) return null;

  const huixinManifestPath = path.join(absDir, "huixin-ext.json");
  let hasHuixinManifest = false;
  try {
    fs.lstatSync(huixinManifestPath);
    hasHuixinManifest = true;
  } catch {}
  if (hasHuixinManifest) {
    return inspectHuixinExtManifest(absDir, realAbsDir);
  }

  const pluginJsonPath = path.join(absDir, "plugin.json");
  const pluginMeta = readManifestJsonSafe(pluginJsonPath, realAbsDir) || {};

  // Locate sidecar.json either directly in absDir or under sidecars/<name>/sidecar.json
  let sidecarDir = null;
  let sidecarMeta = null;
  const directSidecar = path.join(absDir, "sidecar.json");
  let hasDirectSidecar = false;
  try {
    fs.lstatSync(directSidecar);
    hasDirectSidecar = true;
  } catch {}
  if (hasDirectSidecar) {
    const parsed = readManifestJsonSafe(directSidecar, realAbsDir);
    if (parsed && parsed.has_web_ui !== false) {
      sidecarDir = absDir;
      sidecarMeta = parsed;
    }
  } else {
    const sidecarsRoot = path.join(absDir, "sidecars");
    let sidecarsLstat = null;
    try {
      sidecarsLstat = fs.lstatSync(sidecarsRoot);
    } catch {}
    if (sidecarsLstat && !sidecarsLstat.isSymbolicLink() && sidecarsLstat.isDirectory()) {
      const realSidecarsRoot = safeRealpath(sidecarsRoot);
      if (realSidecarsRoot && isPathInside(realAbsDir, realSidecarsRoot)) {
        let entries = [];
        try {
          entries = fs.readdirSync(sidecarsRoot, { withFileTypes: true });
        } catch {}
        for (const ent of entries) {
          if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
          const candidateDir = path.join(sidecarsRoot, ent.name);
          let candLstat;
          try {
            candLstat = fs.lstatSync(candidateDir);
          } catch {
            continue;
          }
          if (candLstat.isSymbolicLink() || !candLstat.isDirectory()) continue;
          const realCand = safeRealpath(candidateDir);
          if (!realCand || !isPathInside(realAbsDir, realCand)) continue;
          const candidateJson = path.join(candidateDir, "sidecar.json");
          const parsed = readManifestJsonSafe(candidateJson, realCand);
          if (parsed && parsed.has_web_ui) {
            sidecarDir = candidateDir;
            sidecarMeta = parsed;
            break;
          }
        }
      }
    }
  }

  if (!sidecarDir || !sidecarMeta || typeof sidecarMeta.command !== "string" || CONTROL_CHAR_RE.test(sidecarMeta.command)) {
    return null;
  }
  const command = sidecarMeta.command.trim();
  const args = sanitizeSpawnArgs(sidecarMeta.args);
  if (!command || !args || !isCommandAllowed(command, sidecarDir)) return null;

  const baseId = sanitizeId(pluginMeta.name || fallbackDirName(absDir));
  if (!baseId) return null;

  const views = Array.isArray(sidecarMeta?.ui_config?.views) ? sidecarMeta.ui_config.views : [];
  const firstView = views[0] || {};
  const rawEntry = typeof firstView.path === "string" ? firstView.path.trim() : "/";
  const entryPath = rawEntry.startsWith("/") && !rawEntry.startsWith("//") && !CONTROL_CHAR_RE.test(rawEntry)
    ? rawEntry
    : "/";
  const menu = menuSettings(pluginMeta.huixin);

  return {
    id: baseId,
    kind: "sidecar",
    manifestType: "sidecar",
    name: String(pluginMeta.name || baseId),
    displayName: String(
      pluginMeta.displayName || sidecarMeta.display_name || sidecarMeta?.ui_config?.display_name || baseId
    ).trim(),
    shortTitle: String(
      menu.shortTitle || firstView.title || pluginMeta.displayName || sidecarMeta.display_name || baseId
    ).trim(),
    version: String(pluginMeta.version || "1.0.0"),
    description: String(pluginMeta.description || sidecarMeta.description || "").trim(),
    icon: menu.icon || "plug",
    shortcut: menu.shortcut || null,
    order: menu.order ?? 100,
    pluginDir: absDir,
    sidecarDir,
    command,
    args,
    entryPath,
  };
}

function inspectSidecarPluginDir(pluginDir) {
  return inspectExtensionDir(pluginDir);
}

function probeHealthz(port, token, timeoutMs = 1000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (!settled) {
        settled = true;
        resolve(ok);
      }
    };
    const req = http.get(
      {
        hostname: "127.0.0.1",
        port,
        path: "/healthz",
        timeout: timeoutMs,
        headers: token ? { "X-Sidecar-Token": token } : {},
      },
      (res) => {
        res.resume();
        res.once("end", () => done(res.statusCode >= 200 && res.statusCode < 300));
        res.once("error", () => done(false));
      }
    );
    req.once("timeout", () => {
      req.destroy();
      done(false);
    });
    req.once("error", () => done(false));
  });
}

function resolveSpawnCommand(command, sidecarDir) {
  if (typeof command !== "string" || CONTROL_CHAR_RE.test(command)) {
    throw fail(400, "不受支持的插件启动命令", "UNSUPPORTED_EXTENSION_COMMAND");
  }
  const raw = command.trim();
  const low = raw.toLowerCase();
  if (low === "node" || low === "node.exe") {
    const isElectron = Boolean(process.versions && process.versions.electron);
    return {
      exe: process.execPath,
      extraEnv: isElectron ? { ELECTRON_RUN_AS_NODE: "1" } : {},
    };
  }
  if (ALLOWED_COMMANDS.has(low)) {
    return { exe: raw, extraEnv: {} };
  }
  if (path.isAbsolute(raw) && sidecarDir) {
    const resolvedSidecar = path.resolve(sidecarDir);
    const resolvedCmd = path.resolve(raw);
    if (isPathInside(resolvedSidecar, resolvedCmd) && !hasSymlinkBetween(resolvedSidecar, resolvedCmd)) {
      let cmdLstat;
      try {
        cmdLstat = fs.lstatSync(resolvedCmd);
      } catch {
        cmdLstat = null;
      }
      if (cmdLstat && !cmdLstat.isSymbolicLink() && cmdLstat.isFile()) {
        const realSidecar = safeRealpath(resolvedSidecar);
        const realCmd = safeRealpath(resolvedCmd);
        if (realSidecar && realCmd && isPathInside(realSidecar, realCmd)) {
          return { exe: realCmd, extraEnv: {} };
        }
      }
    }
  }
  throw fail(400, `不受支持的插件启动命令：${raw}`, "UNSUPPORTED_EXTENSION_COMMAND");
}

function createExtensionsHost(options = {}) {
  const workspaceRoot = path.resolve(options.workspaceRoot || path.resolve(__dirname, "../.."));
  const bundledDir = path.resolve(options.bundledDir || path.join(workspaceRoot, "extensions"));
  const dataDir = options.dataDir ? path.resolve(options.dataDir) : path.join(workspaceRoot, ".mh-local-app", "data");
  const registryPath = path.join(dataDir, "huixin-extensions.json");
  const homeDir = options.homeDir ? path.resolve(options.homeDir) : os.homedir();
  const huixinExtensionsDir = resolveOptionalDir(
    options.huixinExtensionsDir,
    path.join(homeDir, ".huixin", "extensions")
  );
  const huixinPluginsDir = resolveOptionalDir(
    options.huixinPluginsDir,
    path.join(homeDir, ".huixin", "plugins")
  );
  const antigravityPluginsDir = resolveOptionalDir(
    options.antigravityPluginsDir,
    path.join(homeDir, ".gemini", "config", "plugins")
  );
  const claudePluginsDir = resolveOptionalDir(
    options.claudePluginsDir,
    path.join(homeDir, ".claude", "plugins", "cache")
  );
  const codexPluginsDir = resolveOptionalDir(
    options.codexPluginsDir,
    path.join(homeDir, ".codex", "plugins", "cache")
  );

  function getScanDirSpecs() {
    const specs = [
      { source: "huixin", label: "彗心扩展目录", sourceLabel: SOURCE_LABELS.huixin, dir: huixinExtensionsDir, maxDepth: 1, autoLoad: true },
      { source: "huixin-plugin", label: "彗心插件目录", sourceLabel: SOURCE_LABELS["huixin-plugin"], dir: huixinPluginsDir, maxDepth: 2, autoLoad: false },
      { source: "antigravity", label: "Antigravity 插件", sourceLabel: SOURCE_LABELS.antigravity, dir: antigravityPluginsDir, maxDepth: 2, autoLoad: false },
      { source: "claude", label: "Claude 插件缓存", sourceLabel: SOURCE_LABELS.claude, dir: claudePluginsDir, maxDepth: 3, autoLoad: false },
      { source: "codex", label: "Codex 插件缓存", sourceLabel: SOURCE_LABELS.codex, dir: codexPluginsDir, maxDepth: 3, autoLoad: false },
    ];
    return specs
      .filter((s) => Boolean(s.dir))
      .map((s) => ({
        ...s,
        exists: fs.existsSync(s.dir),
      }));
  }

  function detectDirSource(dir) {
    if (isPathInside(huixinExtensionsDir, dir)) return "huixin";
    if (isPathInside(huixinPluginsDir, dir)) return "huixin-plugin";
    if (isPathInside(antigravityPluginsDir, dir)) return "antigravity";
    if (isPathInside(claudePluginsDir, dir)) return "claude";
    if (isPathInside(codexPluginsDir, dir)) return "codex";
    return "custom-sidecar";
  }

  // Running sidecar processes: id -> { proc, port, token, starting, status, error, startedAt, logs }
  const runtimes = new Map();
  let disposed = false;

  function loadRegistry() {
    const raw = readJsonSafe(registryPath);
    if (!raw || typeof raw !== "object") {
      return { version: REGISTRY_VERSION, disabled: {}, custom: [] };
    }
    const disabled = raw.disabled && typeof raw.disabled === "object" && !Array.isArray(raw.disabled) ? raw.disabled : {};
    const custom = Array.isArray(raw.custom) ? raw.custom.filter((x) => x && typeof x === "object" && x.id) : [];
    return { version: REGISTRY_VERSION, disabled, custom };
  }

  function saveRegistry(reg) {
    atomicWriteJson(registryPath, {
      version: REGISTRY_VERSION,
      disabled: reg.disabled || {},
      custom: reg.custom || [],
    });
  }

  function loadAutoDirectory(rootDir, source, byId, reg) {
    if (!rootDir || !fs.existsSync(rootDir)) return;
    const realRoot = safeRealpath(rootDir);
    if (!realRoot) return;
    const menu = readManifestJsonSafe(path.join(rootDir, ".huixin-menu.json"), realRoot) || {};
    let entries = [];
    try {
      entries = fs.readdirSync(rootDir, { withFileTypes: true });
    } catch {}
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.isSymbolicLink() || ent.name.startsWith(".")) continue;
      const fullDir = path.join(rootDir, ent.name);
      let lst;
      try {
        lst = fs.lstatSync(fullDir);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
      const realDir = safeRealpath(fullDir);
      if (!realDir || !isPathInside(realRoot, realDir)) continue;
      const inspected = inspectExtensionDir(fullDir);
      if (!inspected || byId.has(inspected.id)) continue;
      byId.set(inspected.id, {
        ...inspected,
        ...menuSettings(Object.hasOwn(menu, inspected.id) ? menu[inspected.id] : null),
        source,
        removable: false,
        enabled: reg.disabled[inspected.id] !== true,
      });
    }
  }

  function loadAllDefinitions() {
    const reg = loadRegistry();
    const byId = new Map();

    // 1) Bundled workspace extensions & 2) Huixin user extensions (~/.huixin/extensions).
    // A menu file alone can never create an extension or override launch arguments/permissions.
    loadAutoDirectory(bundledDir, "bundled", byId, reg);
    if (huixinExtensionsDir && path.resolve(huixinExtensionsDir) !== path.resolve(bundledDir)) {
      loadAutoDirectory(huixinExtensionsDir, "huixin", byId, reg);
    }

    // 3) User-registered custom extensions (imported local dirs or custom Web URLs)
    for (const item of reg.custom) {
      const id = sanitizeId(item.id);
      if (!id) continue;
      if (item.kind === "web" && isValidWebUrl(item.url)) {
        byId.set(id, {
          id,
          kind: "web",
          name: id,
          displayName: String(item.displayName || id).trim().slice(0, 60),
          shortTitle: String(item.shortTitle || item.displayName || id).trim().slice(0, 24),
          version: String(item.version || "web"),
          description: String(item.description || item.url).trim().slice(0, 240),
          icon: MENU_ICONS.has(item.icon) ? item.icon : "globe",
          shortcut: null,
          order: 200,
          url: String(item.url).trim(),
          source: "custom-web",
          removable: true,
          enabled: reg.disabled[id] !== true,
        });
      } else if (item.kind === "sidecar" && item.dir) {
        const inspected = inspectExtensionDir(item.dir);
        if (inspected) {
          byId.set(id, {
            ...inspected,
            id,
            displayName: String(item.displayName || inspected.displayName).trim().slice(0, 60),
            shortTitle: String(item.shortTitle || item.displayName || inspected.shortTitle).trim().slice(0, 24),
            description: String(item.description || inspected.description || "").trim().slice(0, 240),
            source: item.source || detectDirSource(inspected.pluginDir),
            removable: true,
            enabled: reg.disabled[id] !== true,
          });
        } else {
          byId.set(id, {
            id,
            kind: "sidecar",
            name: id,
            displayName: String(item.displayName || id),
            shortTitle: String(item.shortTitle || item.displayName || id),
            version: "—",
            description: `目录不可用或缺少有效扩展清单（huixin-ext.json / sidecar.json）：${item.dir}`,
            icon: "plug",
            shortcut: null,
            order: 250,
            pluginDir: item.dir,
            missing: true,
            source: item.source || "custom-sidecar",
            removable: true,
            enabled: false,
          });
        }
      }
    }

    // A duplicate shortcut must not silently target whichever plugin sorted first.
    const owners = new Map();
    for (const def of byId.values()) {
      if (!def.shortcut) continue;
      if (!def.enabled) { def.shortcut = null; continue; }
      const key = def.shortcut[2];
      if (owners.has(key)) {
        owners.get(key).shortcut = null;
        def.shortcut = null;
      } else owners.set(key, def);
    }
    return Array.from(byId.values()).sort((a, b) => (a.order - b.order) || a.displayName.localeCompare(b.displayName, "zh-CN"));
  }

  function toPublicInfo(def) {
    const rt = runtimes.get(def.id);
    const isRunning = Boolean(rt && rt.port && rt.proc && !rt.proc.killed && rt.status === "running");
    const isStarting = Boolean(rt && rt.starting);
    return {
      id: def.id,
      kind: def.kind,
      name: def.name,
      displayName: def.displayName,
      shortTitle: def.shortTitle || def.displayName,
      version: def.version || "1.0.0",
      description: def.description || "",
      icon: def.icon || "plug",
      shortcut: def.shortcut || null,
      source: def.source,
      removable: Boolean(def.removable),
      enabled: Boolean(def.enabled),
      missing: Boolean(def.missing),
      entryUrl: def.kind === "web" ? def.url : `/ext/${encodeURIComponent(def.id)}/`,
      status: def.missing
        ? "missing"
        : def.kind === "web"
          ? (def.enabled ? "ready" : "disabled")
          : isRunning
            ? "running"
            : isStarting
              ? "starting"
              : (rt && rt.error ? "error" : "stopped"),
      running: isRunning,
      startedAt: rt?.startedAt || 0,
      error: rt?.error || "",
      dir: def.pluginDir || "",
      url: def.url || "",
    };
  }

  function list() {
    const defs = loadAllDefinitions();
    const scanDirs = getScanDirSpecs().map(({ source, label, sourceLabel, dir, exists, autoLoad }) => ({
      source,
      label,
      sourceLabel,
      dir,
      exists,
      autoLoad,
    }));
    return {
      extensions: defs.map(toPublicInfo),
      bundledDir,
      huixinExtensionsDir,
      antigravityPluginsDir,
      scanDirs,
    };
  }

  function getDefinition(id) {
    const clean = sanitizeId(id);
    if (!clean) return null;
    return loadAllDefinitions().find((d) => d.id === clean) || null;
  }

  function walkScanDir(rootDir, maxDepth, seenRealDirs) {
    const found = [];
    if (!rootDir || !fs.existsSync(rootDir)) return found;
    const realRoot = safeRealpath(rootDir);
    if (!realRoot) return found;
    let visits = 0;

    function visit(currentDir, depth) {
      if (depth > maxDepth || visits >= MAX_SCAN_VISITS) return;
      let entries = [];
      try {
        entries = fs.readdirSync(currentDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (visits >= MAX_SCAN_VISITS) break;
        if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
        if (ent.name.startsWith(".") || SKIP_SCAN_DIRS.has(ent.name)) continue;
        const fullDir = path.join(currentDir, ent.name);
        let lst;
        try {
          lst = fs.lstatSync(fullDir);
        } catch {
          continue;
        }
        if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
        const realDir = safeRealpath(fullDir);
        if (!realDir || !isPathInside(realRoot, realDir)) continue;
        if (seenRealDirs.has(realDir)) continue;
        seenRealDirs.add(realDir);
        visits += 1;

        const inspected = inspectExtensionDir(fullDir);
        if (inspected) {
          found.push({ fullDir, inspected });
          continue;
        }
        if (depth < maxDepth) {
          visit(fullDir, depth + 1);
        }
      }
    }

    visit(rootDir, 1);
    return found;
  }

  function scanLocalExtensions() {
    const existingDefs = loadAllDefinitions();
    const existingIds = new Set(existingDefs.map((d) => d.id));
    const existingDirs = new Set(
      existingDefs.map((d) => (d.pluginDir ? path.resolve(d.pluginDir) : "")).filter(Boolean)
    );
    const specs = getScanDirSpecs();
    const seenRealDirs = new Set();
    const discovered = [];

    for (const spec of specs) {
      if (!spec.exists) continue;
      const matches = walkScanDir(spec.dir, spec.maxDepth, seenRealDirs);
      for (const { fullDir, inspected } of matches) {
        const installed = existingIds.has(inspected.id) || existingDirs.has(path.resolve(fullDir));
        discovered.push({
          id: inspected.id,
          kind: inspected.kind,
          manifestType: inspected.manifestType || "sidecar",
          displayName: inspected.displayName,
          shortTitle: inspected.shortTitle || inspected.displayName,
          version: inspected.version,
          description: inspected.description,
          dir: fullDir,
          url: inspected.url || "",
          source: spec.source,
          sourceLabel: spec.sourceLabel,
          alreadyInstalled: installed,
          autoLoaded: spec.autoLoad === true && installed,
        });
      }
    }

    return {
      plugins: discovered,
      dir: huixinExtensionsDir || antigravityPluginsDir,
      dirs: specs.map(({ source, label, dir, exists }) => ({ source, label, dir, exists })),
    };
  }

  function scanAntigravityPlugins() {
    return scanLocalExtensions();
  }

  async function ensureRunning(id) {
    if (disposed) throw fail(503, "拓展插件服务正在关闭");
    const def = getDefinition(id);
    if (!def) throw fail(404, "未找到该拓展插件", "EXTENSION_NOT_FOUND");
    if (!def.enabled) throw fail(409, "该拓展插件已停用", "EXTENSION_DISABLED");
    if (def.missing) throw fail(409, "该拓展插件目录不存在或缺少有效扩展清单（huixin-ext.json / sidecar.json）", "EXTENSION_MISSING");
    if (def.kind !== "sidecar") return { kind: "web", url: def.url };

    const existing = runtimes.get(def.id);
    if (existing && existing.status === "running" && existing.port && existing.proc && !existing.proc.killed) {
      return existing;
    }
    if (existing && existing.starting) {
      return existing.starting;
    }

    const token = crypto.randomBytes(24).toString("hex");
    const { exe, extraEnv } = resolveSpawnCommand(def.command, def.sidecarDir);

    const rt = {
      id: def.id,
      proc: null,
      port: 0,
      token,
      entryPath: def.entryPath || "/",
      status: "starting",
      error: "",
      startedAt: 0,
      logs: [],
      starting: null,
    };
    runtimes.set(def.id, rt);

    const pushLog = (line) => {
      const s = String(line || "").trim();
      if (!s) return;
      rt.logs.push(s.slice(0, 300));
      if (rt.logs.length > 24) rt.logs.shift();
    };

    rt.starting = new Promise((resolve, reject) => {
      let settled = false;
      let detectedPort = 0;
      let healthTimer = null;

      const finishErr = (err) => {
        if (settled) return;
        settled = true;
        if (healthTimer) clearTimeout(healthTimer);
        clearTimeout(overallTimer);
        rt.starting = null;
        rt.status = "error";
        rt.error = err.message || String(err);
        try {
          if (rt.proc && !rt.proc.killed) rt.proc.kill();
        } catch {}
        reject(err);
      };

      const finishOk = (portNum) => {
        if (settled) return;
        settled = true;
        if (healthTimer) clearTimeout(healthTimer);
        clearTimeout(overallTimer);
        rt.port = portNum;
        rt.status = "running";
        rt.error = "";
        rt.startedAt = Date.now();
        rt.starting = null;
        resolve(rt);
      };

      const overallTimer = setTimeout(() => {
        finishErr(fail(504, `拓展插件「${def.displayName}」启动超时`, "EXTENSION_START_TIMEOUT"));
      }, READY_TIMEOUT_MS);
      if (typeof overallTimer.unref === "function") overallTimer.unref();

      const pollReady = async () => {
        if (settled || !detectedPort) return;
        const ok = await probeHealthz(detectedPort, token, 900);
        if (settled) return;
        if (ok) {
          finishOk(detectedPort);
          return;
        }
        healthTimer = setTimeout(pollReady, HEALTH_POLL_MS);
        if (typeof healthTimer.unref === "function") healthTimer.unref();
      };

      const scanChunk = (buf) => {
        const text = buf.toString("utf8");
        for (const line of text.split(/\r?\n/)) {
          pushLog(line);
          if (!detectedPort) {
            const m = line.match(/https?:\/\/(?:127\.0\.0\.1|localhost):(\d{2,5})/i);
            if (m) {
              const p = Number(m[1]);
              if (Number.isInteger(p) && p > 0 && p <= 65535) {
                detectedPort = p;
                pollReady();
              }
            }
          }
        }
      };

      let child;
      try {
        child = spawn(exe, def.args, {
          cwd: def.sidecarDir,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            ...extraEnv,
            PORT: "0",
            HUIXIN_EXT_PORT: "0",
            HUIXIN_EXT_UI_TOKEN: token,
            ANTIGRAVITY_SIDECAR_WEB_PORT: "0",
            ANTIGRAVITY_SIDECAR_UI_TOKEN: token,
          },
        });
      } catch (err) {
        finishErr(fail(500, `启动拓展插件进程失败：${err.message || err}`, "EXTENSION_SPAWN_FAILED"));
        return;
      }

      rt.proc = child;
      child.stdout?.on("data", scanChunk);
      child.stderr?.on("data", scanChunk);
      child.once("error", (err) => {
        finishErr(fail(500, `插件进程错误：${err.message || err}`, "EXTENSION_SPAWN_ERROR"));
      });
      child.once("exit", (code, signal) => {
        const lastLog = rt.logs[rt.logs.length - 1] || "";
        if (!settled) {
          finishErr(
            fail(
              502,
              `插件「${def.displayName}」意外退出 (${signal || code})${lastLog ? `：${lastLog}` : ""}`,
              "EXTENSION_EXITED"
            )
          );
        } else if (runtimes.get(def.id) === rt) {
          rt.status = "stopped";
          rt.port = 0;
          rt.proc = null;
        }
      });
    });

    return rt.starting;
  }

  async function stop(id) {
    const clean = sanitizeId(id);
    const rt = runtimes.get(clean);
    if (!rt) return { ok: true, stopped: false };
    runtimes.delete(clean);
    const proc = rt.proc;
    rt.status = "stopped";
    rt.port = 0;
    rt.proc = null;
    if (!proc || proc.killed || proc.exitCode !== null) return { ok: true, stopped: true };
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (!done) {
          done = true;
          clearTimeout(killTimer);
          resolve();
        }
      };
      proc.once("exit", finish);
      try {
        proc.kill("SIGTERM");
      } catch {
        finish();
        return;
      }
      const killTimer = setTimeout(() => {
        try {
          if (!proc.killed && proc.exitCode === null) proc.kill("SIGKILL");
        } catch {}
        finish();
      }, 1500);
      if (typeof killTimer.unref === "function") killTimer.unref();
    });
    return { ok: true, stopped: true };
  }

  async function restart(id) {
    await stop(id);
    await ensureRunning(id);
    const def = getDefinition(id);
    return { ok: true, extension: def ? toPublicInfo(def) : null };
  }

  async function setEnabled(id, enabled) {
    const def = getDefinition(id);
    if (!def) throw fail(404, "未找到该拓展插件", "EXTENSION_NOT_FOUND");
    const reg = loadRegistry();
    if (enabled) delete reg.disabled[def.id];
    else reg.disabled[def.id] = true;
    saveRegistry(reg);
    if (!enabled) await stop(def.id);
    const updated = getDefinition(def.id);
    return { ok: true, extension: toPublicInfo(updated) };
  }

  function registerExtension(payload) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw fail(400, "插件注册参数必须是对象");
    }
    const kind = payload.kind === "web" ? "web" : "sidecar";
    const reg = loadRegistry();

    if (kind === "web") {
      const displayName = String(payload.displayName || "").trim().slice(0, 60);
      const rawUrl = String(payload.url || "").trim();
      if (!displayName) throw fail(400, "请输入插件名称");
      if (!isValidWebUrl(rawUrl)) throw fail(400, "请输入有效的 http:// 或 https:// 网址（不含内嵌账号密码）");
      const rawExplicitId = typeof payload.id === "string" ? payload.id.trim() : "";
      const explicitId = rawExplicitId ? sanitizeId(rawExplicitId) : "";
      if (rawExplicitId && !explicitId) throw fail(400, "插件标识格式无效");
      let id = explicitId;
      if (id) {
        const existing = getDefinition(id);
        if (existing && !existing.removable) {
          throw fail(409, `本机拓展目录已有「${existing.displayName}」，无法覆盖该标识`);
        }
      } else {
        const baseId = sanitizeId(displayName) || `web-${Date.now().toString(36)}`;
        const existingDefs = new Set(loadAllDefinitions().map((d) => d.id));
        id = baseId;
        let suffix = 2;
        while (existingDefs.has(id)) {
          id = `${baseId}-${suffix++}`;
        }
      }
      const nextEntry = {
        id,
        kind: "web",
        displayName,
        shortTitle: String(payload.shortTitle || displayName).trim().slice(0, 24),
        description: String(payload.description || rawUrl).trim().slice(0, 240),
        icon: MENU_ICONS.has(payload.icon) ? payload.icon : "globe",
        url: rawUrl,
        source: "custom-web",
      };
      const idx = reg.custom.findIndex((c) => sanitizeId(c.id) === id);
      if (idx >= 0) reg.custom[idx] = nextEntry;
      else reg.custom.push(nextEntry);
      delete reg.disabled[id];
      saveRegistry(reg);
      return { ok: true, extension: toPublicInfo(getDefinition(id)) };
    }

    // Local extension directory (supports huixin-ext.json and sidecar.json)
    const rawDir = String(payload.dir || "").trim();
    if (!rawDir || !path.isAbsolute(rawDir)) {
      throw fail(400, "请输入本机扩展的绝对目录路径");
    }
    const inspected = inspectExtensionDir(rawDir);
    if (!inspected) {
      throw fail(400, "该目录未检测到有效的扩展配置（需包含 huixin-ext.json 或 sidecar.json 且 has_web_ui: true）");
    }
    if (inspected.kind === "sidecar") {
      // Validate spawn command upfront
      resolveSpawnCommand(inspected.command, inspected.sidecarDir);
    }

    const rawExplicitId = typeof payload.id === "string" ? payload.id.trim() : "";
    const targetId = rawExplicitId ? sanitizeId(rawExplicitId) : inspected.id;
    if (!targetId) throw fail(400, "插件标识格式无效");

    const existing = getDefinition(targetId);
    if (existing && !existing.removable) {
      throw fail(409, `本机拓展目录已有「${existing.displayName}」，无需重复导入`);
    }
    const nextEntry = {
      id: targetId,
      kind: "sidecar",
      dir: inspected.pluginDir,
      source: detectDirSource(inspected.pluginDir),
      displayName: String(payload.displayName || inspected.displayName).trim().slice(0, 60),
      shortTitle: String(payload.shortTitle || payload.displayName || inspected.shortTitle).trim().slice(0, 24),
      description: typeof payload.description === "string" && payload.description.trim()
        ? payload.description.trim().slice(0, 240)
        : "",
    };
    const idx = reg.custom.findIndex((c) => sanitizeId(c.id) === targetId);
    if (idx >= 0) reg.custom[idx] = nextEntry;
    else reg.custom.push(nextEntry);
    delete reg.disabled[targetId];
    saveRegistry(reg);
    return { ok: true, extension: toPublicInfo(getDefinition(targetId)) };
  }

  async function removeExtension(id) {
    const def = getDefinition(id);
    if (!def) throw fail(404, "未找到该拓展插件");
    if (!def.removable) throw fail(409, "本机拓展目录中的插件可在列表中停用，源文件需自行管理");
    await stop(def.id);
    const reg = loadRegistry();
    reg.custom = reg.custom.filter((c) => sanitizeId(c.id) !== def.id);
    delete reg.disabled[def.id];
    saveRegistry(reg);
    return { ok: true, removedId: def.id };
  }

  async function dispose() {
    disposed = true;
    const ids = Array.from(runtimes.keys());
    await Promise.all(ids.map((id) => stop(id).catch(() => {})));
  }

  return {
    list,
    getDefinition,
    toPublicInfo,
    scanLocalExtensions,
    scanAntigravityPlugins,
    ensureRunning,
    stop,
    restart,
    setEnabled,
    registerExtension,
    removeExtension,
    dispose,
  };
}

module.exports = {
  createExtensionsHost,
  inspectExtensionDir,
  inspectSidecarPluginDir,
  sanitizeId,
  isValidWebUrl,
};
