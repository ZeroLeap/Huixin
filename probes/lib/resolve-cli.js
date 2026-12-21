"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const { KNOWN_CODEX_PATHS, KNOWN_GROK_PATHS } = require("./constants");

function vsCodeCodexHomeDir(options) {
  const opts = options || {};
  if (Object.prototype.hasOwnProperty.call(opts, "homeDir")) return opts.homeDir || null;
  if (Object.prototype.hasOwnProperty.call(opts, "env")) {
    const env = opts.env || {};
    return env.USERPROFILE || env.HOME || null;
  }
  return os.homedir();
}

function vsCodeCodexSubpaths(platform, arch) {
  const p = platform || process.platform;
  const a = arch || process.arch;
  if (p === "win32") {
    return a === "arm64"
      ? [path.join("bin", "windows-aarch64", "codex.exe"), path.join("bin", "windows-x86_64", "codex.exe")]
      : [path.join("bin", "windows-x86_64", "codex.exe"), path.join("bin", "windows-aarch64", "codex.exe")];
  }
  if (p === "darwin") {
    return a === "arm64"
      ? [path.join("bin", "macos-aarch64", "codex"), path.join("bin", "macos-x86_64", "codex")]
      : [path.join("bin", "macos-x86_64", "codex"), path.join("bin", "macos-aarch64", "codex")];
  }
  return a === "arm64"
    ? [path.join("bin", "linux-aarch64", "codex"), path.join("bin", "linux-x86_64", "codex")]
    : [path.join("bin", "linux-x86_64", "codex"), path.join("bin", "linux-aarch64", "codex")];
}

function parseVsCodeExtVer(name) {
  const m = String(name || "").match(/^openai\.chatgpt-(\d+(?:\.\d+)*)/i);
  return m ? m[1].split(".").map(Number) : [];
}

function compareVsCodeExtNamesDesc(a, b) {
  const va = parseVsCodeExtVer(a), vb = parseVsCodeExtVer(b);
  const len = Math.max(va.length, vb.length);
  for (let i = 0; i < len; i += 1) {
    const d = (vb[i] || 0) - (va[i] || 0);
    if (d) return d;
  }
  return String(b).localeCompare(String(a));
}

function discoverVsCodeCodexPaths(options) {
  const homeDir = vsCodeCodexHomeDir(options);
  if (!homeDir) return [];
  const filesystem = (options && options.fs) || fs;
  if (typeof filesystem.readdirSync !== "function") return [];
  const subpaths = vsCodeCodexSubpaths(options && options.platform, options && options.arch);
  const roots = [
    path.join(homeDir, ".vscode", "extensions"),
    path.join(homeDir, ".vscode-insiders", "extensions"),
  ];
  const extDirs = [];
  for (const root of roots) {
    let entries;
    try { entries = filesystem.readdirSync(root); } catch (_) { continue; }
    for (const name of entries) {
      if (/^openai\.chatgpt-/i.test(String(name || ""))) extDirs.push({ root, dirName: String(name) });
    }
  }
  extDirs.sort((a, b) => compareVsCodeExtNamesDesc(a.dirName, b.dirName));
  const hits = [];
  const seen = new Set();
  // Prefer current CPU architecture across all installed extensions before trying secondary architectures.
  for (const rel of subpaths) {
    for (const { root, dirName } of extDirs) {
      const candidate = path.join(root, dirName, rel);
      const key = path.normalize(candidate).toLowerCase();
      if (seen.has(key)) continue;
      try {
        if (filesystem.existsSync(candidate) && (typeof filesystem.statSync !== "function" || filesystem.statSync(candidate).isFile())) {
          seen.add(key);
          hits.push(candidate);
        }
      } catch (_) {}
    }
  }
  return hits;
}

async function discoverVsCodeCodexPathsAsync(options) {
  const homeDir = vsCodeCodexHomeDir(options);
  if (!homeDir) return [];
  const filesystem = (options && options.fs) || fs;
  const subpaths = vsCodeCodexSubpaths(options && options.platform, options && options.arch);
  const roots = [
    path.join(homeDir, ".vscode", "extensions"),
    path.join(homeDir, ".vscode-insiders", "extensions"),
  ];
  const isRegularFile = async (file) => {
    try {
      if (filesystem.promises && typeof filesystem.promises.stat === "function") {
        return (await filesystem.promises.stat(file)).isFile();
      }
      if (typeof filesystem.existsSync !== "function" || !filesystem.existsSync(file)) return false;
      return typeof filesystem.statSync !== "function" || filesystem.statSync(file).isFile();
    } catch (_) { return false; }
  };
  const readDir = async (dir) => {
    try {
      if (filesystem.promises && typeof filesystem.promises.readdir === "function") return await filesystem.promises.readdir(dir);
      if (typeof filesystem.readdirSync === "function") return filesystem.readdirSync(dir);
    } catch (_) {}
    return [];
  };
  const extDirs = [];
  for (const root of roots) {
    const entries = await readDir(root);
    for (const name of entries) {
      if (/^openai\.chatgpt-/i.test(String(name || ""))) extDirs.push({ root, dirName: String(name) });
    }
  }
  extDirs.sort((a, b) => compareVsCodeExtNamesDesc(a.dirName, b.dirName));
  const hits = [];
  const seen = new Set();
  // Prefer current CPU architecture across all installed extensions before trying secondary architectures.
  for (const rel of subpaths) {
    for (const { root, dirName } of extDirs) {
      const candidate = path.join(root, dirName, rel);
      const key = path.normalize(candidate).toLowerCase();
      if (seen.has(key)) continue;
      if (await isRegularFile(candidate)) {
        seen.add(key);
        hits.push(candidate);
      }
    }
  }
  return hits;
}

function windowsAppsRoot(options) {
  const opts = options || {};
  if (Object.prototype.hasOwnProperty.call(opts, "windowsAppsDir")) return opts.windowsAppsDir || null;
  if (Object.prototype.hasOwnProperty.call(opts, "env")) {
    const env = opts.env || {};
    const pf = env.ProgramFiles || env.PROGRAMFILES || "";
    return pf ? path.join(pf, "WindowsApps") : null;
  }
  if (Object.prototype.hasOwnProperty.call(opts, "homeDir")) return null;
  return path.join(process.env.ProgramFiles || "C:\\Program Files", "WindowsApps");
}

function parseCodexPackageVer(text) {
  const m = String(text || "").match(/(?:OpenAI\.Codex_|openai\.chatgpt-)(\d+(?:\.\d+)*)/i);
  return m ? m[1].split(".").map(Number) : [];
}

function compareCodexPackageVerDesc(a, b) {
  const va = parseCodexPackageVer(a), vb = parseCodexPackageVer(b);
  const len = Math.max(va.length, vb.length);
  for (let i = 0; i < len; i += 1) {
    const d = (vb[i] || 0) - (va[i] || 0);
    if (d) return d;
  }
  return 0;
}

function codexPathArchRank(candidate, arch) {
  const a = arch || process.arch;
  const s = String(candidate || "").toLowerCase();
  const isArm = /arm64|aarch64/.test(s);
  const isX64 = /_x64_|x86_64|win32-x64/.test(s);
  if (a === "arm64") return isArm ? 0 : isX64 ? 2 : 1;
  return isX64 ? 0 : isArm ? 2 : 1;
}

function extractConfigCodexCliPaths(raw) {
  const out = [];
  const text = String(raw || "");
  const re = /^\s*CODEX_CLI_PATH\s*=\s*(?:'([^'\r\n]+)'|"([^"\r\n]+)")/gm;
  let m;
  while ((m = re.exec(text)) !== null) {
    const val = (m[1] || m[2] || "").replace(/\\\\/g, "\\").trim();
    if (val && /\.exe$/i.test(val) && path.isAbsolute(val)) out.push(val);
  }
  return out;
}

function discoverWindowsCodexAppPaths(options) {
  const opts = options || {};
  const platform = opts.platform || process.platform;
  if (platform !== "win32") return [];
  const filesystem = opts.fs || fs;
  const hits = [];
  const seen = new Set();
  const addIfFile = (candidate) => {
    if (!candidate) return;
    const key = path.normalize(candidate).toLowerCase();
    if (seen.has(key)) return;
    try {
      if (typeof filesystem.existsSync === "function" && filesystem.existsSync(candidate) &&
          (typeof filesystem.statSync !== "function" || filesystem.statSync(candidate).isFile())) {
        seen.add(key);
        hits.push(candidate);
      }
    } catch (_) {}
  };
  const appsDir = windowsAppsRoot(opts);
  if (appsDir && typeof filesystem.readdirSync === "function") {
    let entries = [];
    try { entries = filesystem.readdirSync(appsDir); } catch (_) { entries = []; }
    const pkgDirs = entries
      .map((name) => String(name || ""))
      .filter((name) => /^OpenAI\.Codex_/i.test(name))
      .sort((a, b) => codexPathArchRank(a, opts.arch) - codexPathArchRank(b, opts.arch) || compareCodexPackageVerDesc(a, b) || b.localeCompare(a));
    for (const dirName of pkgDirs) {
      addIfFile(path.join(appsDir, dirName, "app", "resources", "codex.exe"));
      addIfFile(path.join(appsDir, dirName, "resources", "codex.exe"));
      addIfFile(path.join(appsDir, dirName, "codex.exe"));
    }
  }
  const homeDir = vsCodeCodexHomeDir(opts);
  if (homeDir && typeof filesystem.readFileSync === "function") {
    try {
      const cfg = path.join(homeDir, ".codex", "config.toml");
      if (typeof filesystem.existsSync !== "function" || filesystem.existsSync(cfg)) {
        for (const candidate of extractConfigCodexCliPaths(filesystem.readFileSync(cfg, "utf8"))) {
          addIfFile(candidate);
        }
      }
    } catch (_) {}
  }
  return hits;
}

async function discoverWindowsCodexAppPathsAsync(options) {
  const opts = options || {};
  const platform = opts.platform || process.platform;
  if (platform !== "win32") return [];
  const filesystem = opts.fs || fs;
  const isRegularFile = async (file) => {
    try {
      if (filesystem.promises && typeof filesystem.promises.stat === "function") return (await filesystem.promises.stat(file)).isFile();
      if (typeof filesystem.existsSync !== "function" || !filesystem.existsSync(file)) return false;
      return typeof filesystem.statSync !== "function" || filesystem.statSync(file).isFile();
    } catch (_) { return false; }
  };
  const hits = [];
  const seen = new Set();
  const addIfFile = async (candidate) => {
    if (!candidate) return;
    const key = path.normalize(candidate).toLowerCase();
    if (seen.has(key)) return;
    if (await isRegularFile(candidate)) {
      seen.add(key);
      hits.push(candidate);
    }
  };
  const appsDir = windowsAppsRoot(opts);
  if (appsDir) {
    let entries = [];
    try {
      if (filesystem.promises && typeof filesystem.promises.readdir === "function") entries = await filesystem.promises.readdir(appsDir);
      else if (typeof filesystem.readdirSync === "function") entries = filesystem.readdirSync(appsDir);
    } catch (_) { entries = []; }
    const pkgDirs = entries
      .map((name) => String(name || ""))
      .filter((name) => /^OpenAI\.Codex_/i.test(name))
      .sort((a, b) => codexPathArchRank(a, opts.arch) - codexPathArchRank(b, opts.arch) || compareCodexPackageVerDesc(a, b) || b.localeCompare(a));
    for (const dirName of pkgDirs) {
      await addIfFile(path.join(appsDir, dirName, "app", "resources", "codex.exe"));
      await addIfFile(path.join(appsDir, dirName, "resources", "codex.exe"));
      await addIfFile(path.join(appsDir, dirName, "codex.exe"));
    }
  }
  const homeDir = vsCodeCodexHomeDir(opts);
  if (homeDir) {
    try {
      const cfg = path.join(homeDir, ".codex", "config.toml");
      const raw = filesystem.promises && typeof filesystem.promises.readFile === "function"
        ? await filesystem.promises.readFile(cfg, "utf8")
        : (typeof filesystem.readFileSync === "function" ? filesystem.readFileSync(cfg, "utf8") : "");
      for (const candidate of extractConfigCodexCliPaths(raw)) {
        await addIfFile(candidate);
      }
    } catch (_) {}
  }
  return hits;
}

function mergeCodexFallbacks(desktopPaths, vsCodePaths, arch) {
  const tagged = [];
  const seen = new Set();
  const push = (list, priority) => {
    for (const p of list || []) {
      const key = path.normalize(p).toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      tagged.push({ path: p, priority, archRank: codexPathArchRank(p, arch), hasVer: parseCodexPackageVer(p).length > 0 });
    }
  };
  push(desktopPaths, 0);
  push(vsCodePaths, 1);
  tagged.sort((a, b) => {
    if (a.archRank !== b.archRank) return a.archRank - b.archRank;
    if (a.hasVer && b.hasVer) {
      const vc = compareCodexPackageVerDesc(a.path, b.path);
      if (vc) return vc;
    }
    return a.priority - b.priority;
  });
  return tagged.map((x) => x.path);
}

function discoverCodexFallbackPaths(options) {
  const opts = options || {};
  return mergeCodexFallbacks(discoverWindowsCodexAppPaths(opts), discoverVsCodeCodexPaths(opts), opts.arch);
}

async function discoverCodexFallbackPathsAsync(options) {
  const opts = options || {};
  const [desktop, vsCode] = await Promise.all([
    discoverWindowsCodexAppPathsAsync(opts),
    discoverVsCodeCodexPathsAsync(opts),
  ]);
  return mergeCodexFallbacks(desktop, vsCode, opts.arch);
}

function where(command) {
  const r = spawnSync("where.exe", [command], { encoding: "utf8" });
  if (r.status !== 0) return [];
  return r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

function firstExisting(paths) {
  for (const p of paths) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function runHelp(command, args) {
  // Windows 上 .cmd/.bat shim 必须经 shell 启动（Node >=20.12 的 EINVAL 防护）
  const needsShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(String(command));
  const r = spawnSync(command, args, {
    encoding: "utf8",
    timeout: 20000,
    windowsHide: true,
    shell: needsShell,
  });
  return {
    status: r.status,
    stdout: (r.stdout || "").slice(0, 8000),
    stderr: (r.stderr || "").slice(0, 4000),
    error: r.error ? String(r.error) : null,
    ...(r.error && r.error.code === "ETIMEDOUT" ? { timedOut: true } : {}),
  };
}

function parseCodexVersion(text) {
  const m = String(text || "").match(/(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function versionCmp(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function nativeExePaths(knownPaths, whereHits) {
  const seen = new Set();
  const out = [];
  for (const p of [...(knownPaths || []), ...(whereHits || [])]) {
    if (!p || !/\.exe$/i.test(p)) continue;
    const key = path.normalize(p).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

function pickNewestNativeExe(candidates, versionTextOf) {
  let best = null;
  let bestVer = null;
  for (const exe of candidates || []) {
    const ver = parseCodexVersion(versionTextOf(exe));
    if (!ver) continue;
    if (!bestVer || versionCmp(ver, bestVer) > 0) {
      best = exe;
      bestVer = ver;
    }
  }
  return best;
}

function isCodexRunnableResult(versionResult, appServerHelpResult) {
  const versionText = versionResult && versionResult.status === 0
    ? String(versionResult.stdout || versionResult.stderr || "").trim()
    : "";
  if (!versionText) return false;
  if (appServerHelpResult === undefined) return true;
  return Boolean(appServerHelpResult && appServerHelpResult.status === 0);
}

function recordCodexProbeFailure(diagnostics, command, probe) {
  const timedOut = probe && (probe.timedOut || probe.timeout || probe.error?.code === "ETIMEDOUT");
  const key = timedOut ? "timedOutCandidates" : "failedCandidates";
  (diagnostics[key] ||= []).push(command);
}

function resolveCodex() {
  const fromWhere = where("codex");
  const knownNative = KNOWN_CODEX_PATHS.filter((p) => p.endsWith(".exe"));
  const cmdShim = firstExisting(KNOWN_CODEX_PATHS.filter((p) => p.endsWith(".cmd")));
  const jsEntry = firstExisting(KNOWN_CODEX_PATHS.filter((p) => p.endsWith(".js")));
  const candidates = nativeExePaths(KNOWN_CODEX_PATHS, fromWhere).filter((p) => fs.existsSync(p));
  const syncVersionOf = (r) => (r && r.status === 0 ? (r.stdout || r.stderr || "").trim() : "");
  let nativeExe =
    pickNewestNativeExe(candidates, (exe) => syncVersionOf(runHelp(exe, ["--version"]))) || firstExisting(knownNative);
  let spawnCommand = nativeExe || cmdShim || fromWhere[0] || "codex";
  let found = Boolean(nativeExe || cmdShim || fromWhere.length);
  let version = found ? runHelp(spawnCommand, ["--version"]) : { status: null, stdout: "", stderr: "", error: "未找到命令行" };
  let versionText = syncVersionOf(version);
  let appServerHelp = found ? runHelp(spawnCommand, ["app-server", "--help"]) : { status: null, stdout: "", stderr: "", error: "未找到命令行" };
  let resolvedViaFallback = false;
  const probeDiagnostics = {};
  if (!found || !isCodexRunnableResult(version, appServerHelp)) {
    const tried = new Set(found && spawnCommand ? [path.normalize(spawnCommand).toLowerCase()] : []);
    if (found && appServerHelp.status !== 0) recordCodexProbeFailure(probeDiagnostics, spawnCommand, appServerHelp);
    const fallbacks = [];
    for (const alt of [...fromWhere, ...candidates, cmdShim]) {
      if (!alt) continue;
      const key = path.normalize(alt).toLowerCase();
      if (tried.has(key)) continue;
      tried.add(key);
      fallbacks.push(alt);
    }
    for (const candidate of discoverCodexFallbackPaths()) {
      const key = path.normalize(candidate).toLowerCase();
      if (tried.has(key)) continue;
      tried.add(key);
      fallbacks.push(candidate);
    }
    for (const candidate of fallbacks) {
      const probeVer = runHelp(candidate, ["--version"]);
      if (!isCodexRunnableResult(probeVer)) {
        recordCodexProbeFailure(probeDiagnostics, candidate, probeVer);
        continue;
      }
      const probeAppServer = runHelp(candidate, ["app-server", "--help"]);
      if (!isCodexRunnableResult(probeVer, probeAppServer)) {
        recordCodexProbeFailure(probeDiagnostics, candidate, probeAppServer);
        continue;
      }
      spawnCommand = candidate;
      if (/\.exe$/i.test(candidate) || /[\\/]\.vscode(?:-insiders)?[\\/]/i.test(candidate)) nativeExe = candidate;
      found = true;
      version = probeVer;
      versionText = syncVersionOf(probeVer);
      appServerHelp = probeAppServer;
      resolvedViaFallback = true;
      break;
    }
    if (found && !resolvedViaFallback && appServerHelp.status !== 0) {
      found = false;
      nativeExe = null;
      spawnCommand = "codex";
    }
  }
  const help = found ? runHelp(spawnCommand, ["--help"]) : { status: null, stdout: "", stderr: "", error: "未找到命令行" };
  return {
    found,
    spawnCommand,
    nativeExe,
    cmdShim,
    jsEntry,
    where: fromWhere,
    versionText,
    helpHead: (help.stdout || "").slice(0, 1500),
    appServerHelpHead: (appServerHelp.stdout || "").slice(0, 1500),
    loginStatus: found ? runHelp(spawnCommand, ["login", "status"]) : { status: null, stdout: "", stderr: "", error: "未找到命令行" },
    ...(resolvedViaFallback ? { resolvedViaFallback: true } : {}),
    ...(Object.keys(probeDiagnostics).length ? { probeDiagnostics } : {}),
  };
}

function resolveGrok() {
  const fromWhere = where("grok");
  const nativeExe = firstExisting(KNOWN_GROK_PATHS);
  const spawnCommand = nativeExe || fromWhere[0] || "grok";
  const version = runHelp(spawnCommand, ["--version"]);
  const help = runHelp(spawnCommand, ["--help"]);
  const agentHelp = runHelp(spawnCommand, ["agent", "--help"]);
  const stdioHelp = runHelp(spawnCommand, ["agent", "stdio", "--help"]);
  return {
    found: Boolean(nativeExe || fromWhere.length),
    spawnCommand,
    nativeExe,
    where: fromWhere,
    versionText: (version.stdout || version.stderr || "").trim(),
    helpHead: (help.stdout || "").slice(0, 1500),
    agentHelpHead: (agentHelp.stdout || "").slice(0, 1500),
    stdioHelpHead: (stdioHelp.stdout || "").slice(0, 800),
  };
}

// Shared asynchronous resolver used by the HTTP service. Each service instance
// owns one resolver so injected processes and shutdown cannot affect another.
function createAsyncCliResolver(options) {
  const opts = options || {};
  const launch = opts.spawn || spawn;
  const schedule = opts.setTimeout || setTimeout;
  const unschedule = opts.clearTimeout || clearTimeout;
  const filesystem = opts.fs || fs;
  const platform = opts.platform || process.platform;
  const environment = opts.env || process.env;
  const codexPaths = opts.knownCodexPaths || KNOWN_CODEX_PATHS;
  const grokPaths = opts.knownGrokPaths || KNOWN_GROK_PATHS;
  const active = new Map();
  const terminations = new Set();
  let closed = false;
  let closePromise;

  function terminate(child) {
    if (platform !== "win32" || !Number.isInteger(child.pid) || child.pid <= 0) {
      try {
        if (platform !== "win32" && Number.isInteger(child.pid) && child.pid > 0) {
          (opts.killProcess || process.kill)(-child.pid, "SIGKILL");
        } else child.kill();
      } catch (_) { try { child.kill(); } catch (_) {} }
      return;
    }
    let killer;
    try {
      killer = launch("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
        env: environment, windowsHide: true, stdio: "ignore",
      });
    } catch (_) { try { child.kill(); } catch (_) {} return; }
    let timer;
    const completion = new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        if (timer != null) unschedule(timer);
        try { child.kill(); } catch (_) {}
        resolve();
      };
      killer.once("close", finish);
      killer.once("error", finish);
      timer = schedule(() => { try { killer.kill(); } catch (_) {} finish(); }, 1000);
    });
    terminations.add(completion);
    completion.then(() => terminations.delete(completion));
  }

  function run(command, args, timeoutMs) {
    return new Promise((resolve) => {
      let child;
      let timer;
      let done = false;
      let stdout = "";
      let stderr = "";
      const finish = (status, error, discard, timedOut) => {
        if (done) return;
        done = true;
        if (timer != null) unschedule(timer);
        if (child) active.delete(child);
        resolve({ status, stdout: discard ? "" : stdout.slice(0, 8000), stderr: discard ? "" : stderr.slice(0, 4000), error: error || null, ...(timedOut ? { timedOut: true } : {}) });
      };
      if (closed) { finish(null, "命令行探测已关闭", true); return; }
      try {
        child = launch(command, args, {
          windowsHide: true,
          shell: platform === "win32" && /\.(cmd|bat)$/i.test(String(command)),
          detached: platform !== "win32",
          env: environment,
          ...(opts.cwd ? { cwd: typeof opts.cwd === "function" ? opts.cwd() : opts.cwd } : {}),
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) { finish(null, String(err && err.message || err), true); return; }
      const cancel = (message, timedOut) => {
        // Settle before kill: a fake child may synchronously emit close in kill().
        finish(null, message, true, timedOut);
        terminate(child);
      };
      active.set(child, () => cancel("命令行探测已关闭"));
      if (child.stdout) child.stdout.on("data", (buf) => { stdout = (stdout + String(buf)).slice(0, 8000); });
      if (child.stderr) child.stderr.on("data", (buf) => { stderr = (stderr + String(buf)).slice(0, 4000); });
      child.once("error", (err) => finish(null, String(err && err.message || err), true));
      child.once("close", (code) => finish(code, code === 0 ? null : "命令行探测未成功"));
      timer = schedule(() => cancel("命令行探测超时", true), timeoutMs);
    });
  }

  async function isFile(file) {
    if (!file) return false;
    try {
      if (filesystem.promises && typeof filesystem.promises.stat === "function") {
        return (await filesystem.promises.stat(file)).isFile();
      }
      if (!filesystem.existsSync(file)) return false;
      return typeof filesystem.statSync !== "function" || filesystem.statSync(file).isFile();
    } catch (_) { return false; }
  }

  async function firstPresent(paths) {
    const found = await Promise.all((paths || []).map(isFile));
    return (paths || []).find((file, index) => found[index]) || null;
  }

  async function whereAsync(command) {
    const name = String(command || "").trim();
    if (!name) return [];
    const result = await run(platform === "win32" ? "where.exe" : "which", platform === "win32" ? [name] : ["-a", name], 8000);
    return result.status === 0 ? result.stdout.split(/\r?\n/).map((value) => value.trim()).filter(Boolean) : [];
  }

  function runHelpAsync(command, args) { return run(command, args, 20000); }
  function emptyHelp() { return { status: null, stdout: "", stderr: "", error: "未找到命令行" }; }
  function versionOf(result) { return result && result.status === 0 ? String(result.stdout || result.stderr || "").trim() : ""; }
  function codexLoginStatus(command) {
    // Installation/version discovery does not need to inspect an account.
    if (opts.readLoginStatus === false) return Promise.resolve({ status: null, stdout: "", stderr: "", error: null, skipped: true, reason: "login_status_probe_disabled" });
    return runHelpAsync(command, ["login", "status"]);
  }

  async function resolveCodexAsync() {
    const [fromWhere, cmdShim, jsEntry, knownNative] = await Promise.all([
      whereAsync("codex"),
      firstPresent(codexPaths.filter((file) => /\.cmd$/i.test(file))),
      firstPresent(codexPaths.filter((file) => /\.js$/i.test(file))),
      firstPresent(codexPaths.filter((file) => /\.exe$/i.test(file))),
    ]);
    const allNative = nativeExePaths(codexPaths, fromWhere);
    const present = await Promise.all(allNative.map(isFile));
    const candidates = allNative.filter((file, index) => present[index]);
    const candidateVersions = candidates.map((file) => runHelpAsync(file, ["--version"]));
    const certainCommand = candidates.length === 1 && (knownNative === candidates[0] || (!cmdShim && fromWhere[0] === candidates[0])) ? candidates[0] : null;
    // When the command is already determined, its version/help/login run together.
    // Multiple native candidates need version comparison before choosing a command.
    const earlyDetails = certainCommand ? Promise.all([
      runHelpAsync(certainCommand, ["--help"]),
      runHelpAsync(certainCommand, ["app-server", "--help"]),
      codexLoginStatus(certainCommand),
    ]) : null;
    const versions = await Promise.all(candidateVersions);
    let nativeExe = pickNewestNativeExe(candidates, (file) => versionOf(versions[candidates.indexOf(file)])) || knownNative;
    const hasExplicitHome = Object.prototype.hasOwnProperty.call(opts, "homeDir")
      || Boolean(opts.env && (opts.env.USERPROFILE || opts.env.HOME));
    const hasExplicitWindowsApps = Object.prototype.hasOwnProperty.call(opts, "windowsAppsDir")
      || Boolean(opts.env && (opts.env.ProgramFiles || opts.env.PROGRAMFILES));
    const allowVsCodeFallback = !opts.knownCodexPaths || hasExplicitHome || hasExplicitWindowsApps;
    let spawnCommand = nativeExe || cmdShim || fromWhere[0] || "codex";
    let found = Boolean(nativeExe || cmdShim || fromWhere.length);
    const savedVersion = candidates.indexOf(spawnCommand);
    const primaryDetails = earlyDetails && spawnCommand === certainCommand ? earlyDetails : found ? Promise.all([
      runHelpAsync(spawnCommand, ["--help"]),
      runHelpAsync(spawnCommand, ["app-server", "--help"]),
      codexLoginStatus(spawnCommand),
    ]) : Promise.resolve([emptyHelp(), emptyHelp(), emptyHelp()]);
    let [version, detailRows] = found ? await Promise.all([
      savedVersion >= 0 ? versions[savedVersion] : runHelpAsync(spawnCommand, ["--version"]),
      primaryDetails,
    ]) : [emptyHelp(), await primaryDetails];
    let [help, appServerHelp, loginStatus] = detailRows;
    let versionText = versionOf(version);
    let resolvedViaFallback = false;
    const probeDiagnostics = {};
    // If primary candidate is absent OR fails --version OR fails app-server --help,
    // probe all remaining PATH entries (even when fromWhere.length === 1) and VS Code extensions.
    // Never mark an unrunnable fallback candidate as found=true.
    if (!found || !isCodexRunnableResult(version, appServerHelp)) {
      const tried = new Set(found && spawnCommand ? [path.normalize(spawnCommand).toLowerCase()] : []);
      if (found && appServerHelp.status !== 0) recordCodexProbeFailure(probeDiagnostics, spawnCommand, appServerHelp);
      const fallbackCandidates = [];
      for (const alt of [...fromWhere, ...candidates, cmdShim]) {
        if (!alt) continue;
        const key = path.normalize(alt).toLowerCase();
        if (tried.has(key)) continue;
        tried.add(key);
        fallbackCandidates.push(alt);
      }
      if (allowVsCodeFallback) {
        const vsCodeFallback = await discoverCodexFallbackPathsAsync({
          fs: filesystem,
          platform,
          arch: opts.arch,
          ...(Object.prototype.hasOwnProperty.call(opts, "windowsAppsDir") ? { windowsAppsDir: opts.windowsAppsDir } : {}),
          ...(Object.prototype.hasOwnProperty.call(opts, "homeDir") ? { homeDir: opts.homeDir } : {}),
          ...(Object.prototype.hasOwnProperty.call(opts, "env") ? { env: opts.env } : {}),
        });
        for (const candidate of vsCodeFallback) {
          const key = path.normalize(candidate).toLowerCase();
          if (tried.has(key)) continue;
          tried.add(key);
          fallbackCandidates.push(candidate);
        }
      }
      for (const candidate of fallbackCandidates) {
        const probeVer = await runHelpAsync(candidate, ["--version"]);
        if (!isCodexRunnableResult(probeVer)) {
          recordCodexProbeFailure(probeDiagnostics, candidate, probeVer);
          continue;
        }
        const probeAppServer = await runHelpAsync(candidate, ["app-server", "--help"]);
        if (!isCodexRunnableResult(probeVer, probeAppServer)) {
          recordCodexProbeFailure(probeDiagnostics, candidate, probeAppServer);
          continue;
        }
        spawnCommand = candidate;
        if (/\.exe$/i.test(candidate) || /[\\/]\.vscode(?:-insiders)?[\\/]/i.test(candidate)) nativeExe = candidate;
        found = true;
        version = probeVer;
        versionText = versionOf(probeVer);
        appServerHelp = probeAppServer;
        resolvedViaFallback = true;
        [help, loginStatus] = await Promise.all([
          runHelpAsync(spawnCommand, ["--help"]),
          codexLoginStatus(spawnCommand),
        ]);
        break;
      }
      if (found && !resolvedViaFallback && appServerHelp.status !== 0) {
        found = false;
        nativeExe = null;
        spawnCommand = "codex";
      }
    }
    if (earlyDetails && spawnCommand !== certainCommand) { await earlyDetails.catch(() => {}); }
    return {
      found, spawnCommand, nativeExe, cmdShim, jsEntry, where: fromWhere,
      versionText, helpHead: help.stdout.slice(0, 1500),
      appServerHelpHead: appServerHelp.stdout.slice(0, 1500), loginStatus,
      ...(resolvedViaFallback ? { resolvedViaFallback: true } : {}),
      ...(Object.keys(probeDiagnostics).length ? { probeDiagnostics } : {}),
    };
  }

  async function resolveGrokAsync() {
    const [fromWhere, nativeExe] = await Promise.all([whereAsync("grok"), firstPresent(grokPaths)]);
    const spawnCommand = nativeExe || fromWhere[0] || "grok";
    const found = Boolean(nativeExe || fromWhere.length);
    const [version, help, agentHelp, stdioHelp] = found ? await Promise.all([
      runHelpAsync(spawnCommand, ["--version"]), runHelpAsync(spawnCommand, ["--help"]),
      runHelpAsync(spawnCommand, ["agent", "--help"]), runHelpAsync(spawnCommand, ["agent", "stdio", "--help"]),
    ]) : [emptyHelp(), emptyHelp(), emptyHelp(), emptyHelp()];
    return {
      found, spawnCommand, nativeExe, where: fromWhere,
      versionText: versionOf(version), helpHead: help.stdout.slice(0, 1500),
      agentHelpHead: agentHelp.stdout.slice(0, 1500), stdioHelpHead: stdioHelp.stdout.slice(0, 800),
    };
  }

  function close() {
    if (closePromise) return closePromise;
    closed = true;
    for (const cancel of [...active.values()]) cancel();
    closePromise = Promise.allSettled([...terminations]);
    return closePromise;
  }

  return { resolveCodexAsync, resolveGrokAsync, whereAsync, runHelpAsync, isFile, close };
}

async function resolveCodexAsync(options) {
  const resolver = createAsyncCliResolver(options);
  try { return await resolver.resolveCodexAsync(); } finally { await resolver.close(); }
}
async function resolveGrokAsync(options) {
  const resolver = createAsyncCliResolver(options);
  try { return await resolver.resolveGrokAsync(); } finally { await resolver.close(); }
}
async function whereAsync(command, options) {
  const resolver = createAsyncCliResolver(options);
  try { return await resolver.whereAsync(command); } finally { await resolver.close(); }
}
async function runHelpAsync(command, args, options) {
  const resolver = createAsyncCliResolver(options);
  try { return await resolver.runHelpAsync(command, args); } finally { await resolver.close(); }
}

function resolveNode() {
  const r = spawnSync("node", ["-v"], { encoding: "utf8" });
  return {
    found: r.status === 0,
    version: (r.stdout || "").trim(),
    execPath: process.execPath,
  };
}

function authFileExists(rel) {
  const p = path.join(require("os").homedir(), rel);
  return { path: p, exists: fs.existsSync(p), bytes: fs.existsSync(p) ? fs.statSync(p).size : 0 };
}

module.exports = {
  where,
  resolveCodex,
  resolveGrok,
  createAsyncCliResolver,
  resolveCodexAsync,
  resolveGrokAsync,
  whereAsync,
  runHelpAsync,
  resolveNode,
  authFileExists,
  runHelp,
  parseCodexVersion,
  nativeExePaths,
  pickNewestNativeExe,
  discoverVsCodeCodexPaths,
  discoverVsCodeCodexPathsAsync,
  discoverWindowsCodexAppPaths,
  discoverWindowsCodexAppPathsAsync,
  discoverCodexFallbackPaths,
  discoverCodexFallbackPathsAsync,
  isCodexRunnableResult,
  recordCodexProbeFailure,
};
