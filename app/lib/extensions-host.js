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
const ALLOWED_COMMANDS = new Set(["node", "node.exe", "python", "python.exe", "python3"]);

const MENU_ICONS = new Set(["plug", "puzzle", "globe", "calculator", "activity"]);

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
  try {
    const u = new URL(String(rawUrl || "").trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    if (u.username || u.password) return false;
    return Boolean(u.hostname);
  } catch {
    return false;
  }
}

/**
 * Inspect a local Antigravity-compatible plugin directory (or direct sidecar directory)
 * and extract its web UI sidecar metadata.
 */
function inspectSidecarPluginDir(pluginDir) {
  const absDir = path.resolve(String(pluginDir || ""));
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) return null;

  const pluginJsonPath = path.join(absDir, "plugin.json");
  const pluginMeta = readJsonSafe(pluginJsonPath) || {};

  // Locate sidecar.json either directly in absDir or under sidecars/<name>/sidecar.json
  let sidecarDir = null;
  let sidecarMeta = null;
  const directSidecar = path.join(absDir, "sidecar.json");
  if (fs.existsSync(directSidecar)) {
    const parsed = readJsonSafe(directSidecar);
    if (parsed && parsed.has_web_ui !== false) {
      sidecarDir = absDir;
      sidecarMeta = parsed;
    }
  } else {
    const sidecarsRoot = path.join(absDir, "sidecars");
    if (fs.existsSync(sidecarsRoot) && fs.statSync(sidecarsRoot).isDirectory()) {
      const entries = fs.readdirSync(sidecarsRoot, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        const candidateDir = path.join(sidecarsRoot, ent.name);
        const candidateJson = path.join(candidateDir, "sidecar.json");
        const parsed = readJsonSafe(candidateJson);
        if (parsed && parsed.has_web_ui) {
          sidecarDir = candidateDir;
          sidecarMeta = parsed;
          break;
        }
      }
    }
  }

  if (!sidecarDir || !sidecarMeta || typeof sidecarMeta.command !== "string") return null;

  const baseId = sanitizeId(pluginMeta.name || path.basename(absDir));
  if (!baseId) return null;

  const views = Array.isArray(sidecarMeta?.ui_config?.views) ? sidecarMeta.ui_config.views : [];
  const firstView = views[0] || {};
  const entryPath = typeof firstView.path === "string" && firstView.path.startsWith("/") ? firstView.path : "/";
  const menu = menuSettings(pluginMeta.huixin);

  return {
    id: baseId,
    kind: "sidecar",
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
    command: sidecarMeta.command,
    args: Array.isArray(sidecarMeta.args) ? sidecarMeta.args.map(String) : [],
    entryPath,
  };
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
  const raw = String(command || "").trim();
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
  if (path.isAbsolute(raw) && fs.existsSync(raw)) {
    const resolvedSidecar = path.resolve(sidecarDir);
    const resolvedCmd = path.resolve(raw);
    const rel = path.relative(resolvedSidecar, resolvedCmd);
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
      return { exe: resolvedCmd, extraEnv: {} };
    }
  }
  throw fail(400, `不受支持的插件启动命令：${raw}`, "UNSUPPORTED_EXTENSION_COMMAND");
}

function createExtensionsHost(options = {}) {
  const workspaceRoot = path.resolve(options.workspaceRoot || path.resolve(__dirname, "../.."));
  const bundledDir = path.resolve(options.bundledDir || path.join(workspaceRoot, "extensions"));
  const dataDir = options.dataDir ? path.resolve(options.dataDir) : path.join(workspaceRoot, ".mh-local-app", "data");
  const registryPath = path.join(dataDir, "huixin-extensions.json");
  const antigravityPluginsDir =
    options.antigravityPluginsDir || path.join(os.homedir(), ".gemini", "config", "plugins");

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

  function loadAllDefinitions() {
    const reg = loadRegistry();
    const byId = new Map();

    // Optional local plugins. A menu file alone cannot create a plugin.
    if (fs.existsSync(bundledDir)) {
      const menu = readJsonSafe(path.join(bundledDir, ".huixin-menu.json")) || {};
      let entries = [];
      try {
        entries = fs.readdirSync(bundledDir, { withFileTypes: true });
      } catch {}
      for (const ent of entries) {
        if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
        const inspected = inspectSidecarPluginDir(path.join(bundledDir, ent.name));
        if (!inspected) continue;
        byId.set(inspected.id, {
          ...inspected,
          ...menuSettings(Object.hasOwn(menu, inspected.id) ? menu[inspected.id] : null),
          source: "bundled",
          removable: false,
          enabled: reg.disabled[inspected.id] !== true,
        });
      }
    }

    // 2) User-registered custom extensions (imported Antigravity plugin dirs or custom Web URLs)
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
          version: "web",
          description: String(item.description || item.url).trim().slice(0, 240),
          icon: String(item.icon || "globe"),
          shortcut: null,
          order: 200,
          url: String(item.url).trim(),
          source: "custom-web",
          removable: true,
          enabled: reg.disabled[id] !== true,
        });
      } else if (item.kind === "sidecar" && item.dir) {
        const inspected = inspectSidecarPluginDir(item.dir);
        if (inspected) {
          byId.set(id, {
            ...inspected,
            id,
            displayName: String(item.displayName || inspected.displayName).trim().slice(0, 60),
            shortTitle: String(item.shortTitle || item.displayName || inspected.shortTitle).trim().slice(0, 24),
            source: "custom-sidecar",
            removable: true,
            enabled: reg.disabled[id] !== true,
          });
        } else {
          byId.set(id, {
            id,
            kind: "sidecar",
            name: id,
            displayName: String(item.displayName || id),
            shortTitle: String(item.displayName || id),
            version: "—",
            description: `目录不可用或缺少 sidecar.json：${item.dir}`,
            icon: "plug",
            shortcut: null,
            order: 250,
            pluginDir: item.dir,
            missing: true,
            source: "custom-sidecar",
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
    return {
      extensions: defs.map(toPublicInfo),
      bundledDir,
      antigravityPluginsDir,
    };
  }

  function getDefinition(id) {
    const clean = sanitizeId(id);
    if (!clean) return null;
    return loadAllDefinitions().find((d) => d.id === clean) || null;
  }

  function scanAntigravityPlugins() {
    const existing = new Set(loadAllDefinitions().map((d) => d.id));
    const discovered = [];
    if (!fs.existsSync(antigravityPluginsDir)) return { plugins: discovered, dir: antigravityPluginsDir };
    let entries = [];
    try {
      entries = fs.readdirSync(antigravityPluginsDir, { withFileTypes: true });
    } catch {}
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
      const fullDir = path.join(antigravityPluginsDir, ent.name);
      const inspected = inspectSidecarPluginDir(fullDir);
      if (!inspected) continue;
      discovered.push({
        id: inspected.id,
        displayName: inspected.displayName,
        version: inspected.version,
        description: inspected.description,
        dir: fullDir,
        alreadyInstalled: existing.has(inspected.id),
      });
    }
    return { plugins: discovered, dir: antigravityPluginsDir };
  }

  async function ensureRunning(id) {
    if (disposed) throw fail(503, "拓展插件服务正在关闭");
    const def = getDefinition(id);
    if (!def) throw fail(404, "未找到该拓展插件", "EXTENSION_NOT_FOUND");
    if (!def.enabled) throw fail(409, "该拓展插件已停用", "EXTENSION_DISABLED");
    if (def.missing) throw fail(409, "该拓展插件目录不存在或缺少 sidecar.json", "EXTENSION_MISSING");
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
      const baseId = sanitizeId(payload.id || displayName) || `web-${Date.now().toString(36)}`;
      const existingDefs = new Set(loadAllDefinitions().map((d) => d.id));
      let id = baseId;
      let suffix = 2;
      while (existingDefs.has(id)) {
        id = `${baseId}-${suffix++}`;
      }
      reg.custom.push({
        id,
        kind: "web",
        displayName,
        shortTitle: String(payload.shortTitle || displayName).trim().slice(0, 24),
        description: String(payload.description || rawUrl).trim().slice(0, 240),
        icon: "globe",
        url: rawUrl,
      });
      delete reg.disabled[id];
      saveRegistry(reg);
      return { ok: true, extension: toPublicInfo(getDefinition(id)) };
    }

    // Local Antigravity-compatible sidecar plugin directory
    const rawDir = String(payload.dir || "").trim();
    if (!rawDir || !path.isAbsolute(rawDir)) {
      throw fail(400, "请输入本机插件的绝对目录路径");
    }
    const inspected = inspectSidecarPluginDir(rawDir);
    if (!inspected) {
      throw fail(400, "该目录未检测到有效的 Web UI Sidecar 配置（需包含 sidecar.json 且 has_web_ui: true）");
    }
    // Validate spawn command upfront
    resolveSpawnCommand(inspected.command, inspected.sidecarDir);

    const existing = getDefinition(inspected.id);
    if (existing && !existing.removable) {
      throw fail(409, `本机拓展目录已有「${existing.displayName}」，无需重复导入`);
    }
    const nextEntry = {
      id: inspected.id,
      kind: "sidecar",
      dir: inspected.pluginDir,
      displayName: String(payload.displayName || inspected.displayName).trim().slice(0, 60),
      shortTitle: String(payload.shortTitle || payload.displayName || inspected.shortTitle).trim().slice(0, 24),
    };
    const idx = reg.custom.findIndex((c) => sanitizeId(c.id) === inspected.id);
    if (idx >= 0) reg.custom[idx] = nextEntry;
    else reg.custom.push(nextEntry);
    delete reg.disabled[inspected.id];
    saveRegistry(reg);
    return { ok: true, extension: toPublicInfo(getDefinition(inspected.id)) };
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
  inspectSidecarPluginDir,
  sanitizeId,
  isValidWebUrl,
};
