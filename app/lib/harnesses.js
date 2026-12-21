"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const { discoverVsCodeCodexPaths, discoverVsCodeCodexPathsAsync, discoverCodexFallbackPaths, discoverCodexFallbackPathsAsync, isCodexRunnableResult, recordCodexProbeFailure } = require("../../probes/lib/resolve-cli");

const HOME = os.homedir();
const NPM_BIN = path.join(HOME, "AppData", "Roaming", "npm");
const LOCAL_APP_DATA = process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local");
const PROGRAM_FILES = process.env.ProgramFiles || process.env.PROGRAMFILES || "";

function resolveDshKnownPaths(env = process.env) {
  const candidates = [];
  const dshHome = String((env && (env.HUIXIN_DSH_HOME || env.DSH_HOME)) || "").trim();
  if (dshHome) {
    candidates.push(
      path.join(dshHome, "resources", "runtime", "cli", "bin", "dsh.cmd"),
      path.join(dshHome, "resources", "runtime", "cli", "bin", "dsh"),
      path.join(dshHome, "bin", "dsh.cmd"),
      path.join(dshHome, "bin", "dsh"),
    );
  }
  const localAppData = String((env && env.LOCALAPPDATA) || LOCAL_APP_DATA || "").trim();
  if (localAppData) {
    candidates.push(path.join(localAppData, "Programs", "DSH", "resources", "runtime", "cli", "bin", "dsh.cmd"));
  }
  const programFiles = String((env && (env.ProgramFiles || env.PROGRAMFILES)) || PROGRAM_FILES || "").trim();
  if (programFiles) {
    candidates.push(path.join(programFiles, "DSH", "resources", "runtime", "cli", "bin", "dsh.cmd"));
  }
  candidates.push(
    path.join(NPM_BIN, "dsh.cmd"),
    path.join(HOME, ".dsh", "bin", "dsh"),
    path.join(HOME, ".local", "bin", "dsh"),
  );
  return [...new Set(candidates.filter(Boolean))];
}

const CATALOG = [
  {
    id: "dsh", name: "DSH", provider: "DeepSeek", protocol: "acp",
    bins: ["dsh"], args: ["--profile", "acp"], loginCmd: null,
    tagline: "DeepSeek Harness 原生 ACP；模型与 API Key 由 DSH 管理",
    icon: null,
    knownPaths: resolveDshKnownPaths(),
  },
  {
    id: "codex",
    name: "ChatGPT",
    provider: "OpenAI",
    protocol: "codex",
    bins: ["codex"],
    args: ["app-server", "--listen", "stdio://", "-c", "skip_git_repo_check=true"],
    loginCmd: "codex login",
    tagline: "本机 ChatGPT / Codex CLI",
    icon: "/icons/chatgpt.svg",
    knownPaths: [
      path.join(NPM_BIN, "codex.cmd"),
      path.join(NPM_BIN, "node_modules", "@openai", "codex", "node_modules", "@openai", "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe"),
    ],
    install: { kind: "npm", package: "@openai/codex" },
  },
  {
    id: "grok",
    name: "Grok",
    provider: "xAI",
    protocol: "acp",
    bins: ["grok"],
    args: null,
    loginCmd: "grok",
    tagline: "本机 Grok CLI（ACP）",
    icon: "/icons/grok.svg",
    knownPaths: [path.join(HOME, ".grok", "bin", "grok.exe")],
    install: { kind: "npm", package: "@xai-official/grok" },
    selfUpdate: true,
  },
  {
    id: "claude",
    name: "Claude Code",
    provider: "Anthropic",
    protocol: "acp",
    bins: ["claude"],
    args: [],
    loginCmd: "claude",
    tagline: "Claude Code 原生流式协议桥接",
    icon: "/icons/claude.svg",
    knownPaths: [
      path.join(HOME, ".local", "bin", "claude.exe"),
      path.join(NPM_BIN, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"),
      path.join(HOME, "AppData", "Local", "claude", "claude.exe"),
    ],
    install: { kind: "ps1", url: "https://claude.ai/install.ps1" },
    selfUpdate: true,
  },
  {
    id: "kimi",
    name: "Kimi Code",
    provider: "Moonshot",
    protocol: "acp",
    bins: ["kimi"],
    args: ["acp"],
    loginCmd: "kimi login",
    tagline: "月之暗面 Kimi Code，ACP 接入",
    icon: "/icons/kimi.svg",
    knownPaths: [path.join(HOME, ".kimi-code", "bin", "kimi.EXE"), path.join(NPM_BIN, "kimi.cmd")],
    install: { kind: "npm", package: "@moonshot-ai/kimi-code" },
    selfUpdate: true,
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    provider: "Google",
    protocol: "acp",
    bins: ["gemini"],
    args: ["--acp"],
    loginCmd: "gemini",
    tagline: "Google Gemini CLI，ACP 接入",
    icon: "/icons/gemini.svg",
    knownPaths: [path.join(NPM_BIN, "gemini.cmd")],
    install: { kind: "npm", package: "@google/gemini-cli" },
  },
  {
    id: "antigravity",
    name: "反重力",
    provider: "Google",
    protocol: "acp",
    bins: ["agy"],
    args: ["acp"],
    loginCmd: "agy",
    tagline: "Google 反重力 CLI（agy），Google 账号授权",
    icon: "/icons/antigravity.svg",
    knownPaths: [
      path.join(HOME, "AppData", "Local", "agy", "bin", "agy.EXE"),
      path.join(HOME, "AppData", "Local", "agy", "bin", "agy.exe"),
      path.join(HOME, ".local", "bin", "agy"),
    ],
    acpKnownPaths: [
      path.join(__dirname, "..", "..", ".artifacts", "app-data", "bin", "agy_acp_server.exe"),
    ],
    install: { kind: "ps1", url: "https://antigravity.google/cli/install.ps1" },
    selfUpdate: true,
  },
  {
    id: "copilot",
    name: "GitHub Copilot",
    provider: "GitHub",
    protocol: "acp",
    bins: ["copilot"],
    args: ["--acp"],
    loginCmd: "copilot",
    tagline: "GitHub Copilot CLI，ACP 接入",
    icon: "/icons/copilot.svg",
    knownPaths: [path.join(NPM_BIN, "copilot.cmd")],
    install: { kind: "npm", package: "@github/copilot" },
  },
  {
    id: "qwen",
    name: "Qwen Code",
    provider: "Alibaba",
    protocol: "acp",
    bins: ["qwen"],
    args: ["--acp"],
    loginCmd: "qwen",
    tagline: "通义 Qwen Code，ACP 接入",
    icon: "/icons/qwen.svg",
    knownPaths: [path.join(NPM_BIN, "qwen.cmd")],
    install: { kind: "npm", package: "@qwen-code/qwen-code" },
  },
  {
    id: "opencode",
    name: "OpenCode",
    provider: "OpenCode",
    protocol: "acp",
    bins: ["opencode"],
    args: ["acp"],
    loginCmd: "opencode",
    tagline: "OpenCode，ACP 接入",
    icon: "/icons/opencode.svg",
    knownPaths: [path.join(NPM_BIN, "opencode.cmd")],
    install: { kind: "npm", package: "opencode-ai" },
  },
];

const installing = new Map();
let scanCache = { at: 0, rows: null };
const SCAN_TTL_MS = 60000;

// Only these Windows launch formats are supported by our direct spawn / cmd shell
// paths. PowerShell scripts require a different launcher and must not win PATH lookup.
function windowsCommandExtensions(environment) {
  return String(environment.PATHEXT || ".COM;.EXE;.BAT;.CMD")
    .split(";").map((value) => value.trim()).filter((value) => /^\.(com|exe|bat|cmd)$/i.test(value));
}

function where(command) {
  const name = String(command || "").trim();
  if (!name) return [];
  if (process.platform !== "win32") {
    const r = spawnSync("which", ["-a", name], { encoding: "utf8", timeout: 8000 });
    if (r.status !== 0) return [];
    return String(r.stdout || "").split(/\n/).map((s) => s.trim()).filter(Boolean);
  }
  // Walk PATH here. Spawning where.exe still flashes Windows Terminal even with windowsHide.
  const hits = [];
  const seen = new Set();
  const hasExt = path.extname(name) !== "";
  if (hasExt && !/^\.(com|exe|bat|cmd)$/i.test(path.extname(name))) return [];
  const exts = hasExt
    ? [""]
    : windowsCommandExtensions(process.env);
  const dirs = [process.cwd(), ...String(process.env.PATH || "").split(path.delimiter)];
  for (const raw of dirs) {
    const dir = String(raw || "").trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    const names = hasExt ? [name] : exts.map((ext) => name + ext);
    for (const file of names) {
      const full = path.resolve(dir, file);
      const key = full.toLowerCase();
      if (seen.has(key)) continue;
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          seen.add(key);
          hits.push(full);
        }
      } catch {}
    }
  }
  return hits;
}

function firstExisting(paths) {
  for (const p of paths || []) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function dshBundledEntry(command) {
  if (typeof command !== "string" || !/[\\/]resources[\\/]runtime[\\/]cli[\\/]bin[\\/]dsh\.cmd$/i.test(command)) return null;
  const entry = path.resolve(path.dirname(command), "..", "..", "..", "app", "dsh", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
  try { return fs.statSync(entry).isFile() ? entry : null; } catch (_) { return null; }
}

function probeCliSync(command, args) {
  if (!command) return { status: null, stdout: "", stderr: "" };
  const needsShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(String(command));
  return spawnSync(command, args, { encoding: "utf8", timeout: 4000, windowsHide: true, shell: needsShell });
}

function versionFromProbe(result) {
  return result.status === 0 ? String(result.stdout || result.stderr || "").trim().slice(0, 200) : "";
}

function formatCliLoginCmd(item, row, platform) {
  const base = item && item.loginCmd;
  if (!base) return null;
  const cmd = row && row.command;
  const useResolved = Boolean(
    row && row.found && row.id === "codex" && cmd && path.isAbsolute(cmd)
    && (row.resolvedViaFallback === true || /[\\/]\.vscode(?:-insiders)?[\\/]/i.test(cmd))
  );
  if (!useResolved) return base;
  const sub = String(base).replace(/^codex(?:\s+|$)/i, "").trim();
  const hasSpace = /\s/.test(cmd);
  const p = platform || process.platform;
  const invoked = hasSpace ? (p === "win32" ? `& "${cmd}"` : `"${cmd}"`) : cmd;
  return sub ? `${invoked} ${sub}` : invoked;
}

function detectOne(item) {
  const hits = [];
  for (const bin of item.bins) hits.push(...where(bin));
  const native = firstExisting([...(item.knownPaths || []), ...hits]);
  let command = native || hits[0] || null;
  let found = Boolean(command && (path.isAbsolute(command) ? fs.existsSync(command) : hits.length));
  let versionText = found ? versionFromProbe(probeCliSync(command, ["--version"])) : "";
  let resolvedViaFallback = false;
  const probeDiagnostics = {};
  if (item.id === "codex") {
    const tried = new Set(command ? [path.normalize(command).toLowerCase()] : []);
    const extras = [];
    for (const candidate of [...(item.knownPaths || []), ...hits, ...discoverCodexFallbackPaths()]) {
      if (!candidate) continue;
      const key = path.normalize(candidate).toLowerCase();
      if (tried.has(key)) continue;
      if (!path.isAbsolute(candidate) || fs.existsSync(candidate)) {
        tried.add(key);
        extras.push(candidate);
      }
    }
    const primaryAppServer = found ? probeCliSync(command, ["app-server", "--help"]) : null;
    const primaryAppServerOk = primaryAppServer?.status === 0;
    if (!found || !versionText || !primaryAppServerOk) {
      if (found && !primaryAppServerOk) recordCodexProbeFailure(probeDiagnostics, command, primaryAppServer);
      for (const candidate of extras) {
        const verProbe = probeCliSync(candidate, ["--version"]);
        const ver = versionFromProbe(verProbe);
        if (!ver) { recordCodexProbeFailure(probeDiagnostics, candidate, verProbe); continue; }
        const appHelp = probeCliSync(candidate, ["app-server", "--help"]);
        if (!isCodexRunnableResult({ status: 0, stdout: ver }, appHelp)) {
          recordCodexProbeFailure(probeDiagnostics, candidate, appHelp);
          continue;
        }
        command = candidate;
        found = true;
        versionText = ver;
        resolvedViaFallback = true;
        break;
      }
      if (found && !resolvedViaFallback && !primaryAppServerOk) {
        found = false;
        command = null;
      }
    }
  }
  let acpCommand = null;
  let acpArgs = item.args;
  if (item.id === "dsh" && found) {
    const entry = dshBundledEntry(command);
    if (entry) { acpCommand = process.execPath; acpArgs = [entry, "--profile", "acp"]; }
  }
  if (item.id === "claude" && found) {
    acpCommand = process.execPath;
    acpArgs = [path.join(__dirname, "claude-acp-shim.js"), command];
  }
  if (item.id === "antigravity" && found) {
    acpCommand = command;
    acpArgs = ["acp"];
  }
  const row = {
    ...item,
    found,
    command: found ? command : null,
    acpCommand,
    acpArgs,
    versionText,
    installing: installing.has(item.id),
    installable: Boolean(item.install),
    auth: found ? readLocalAuth(item.id, command, { live: false }) : undefined,
    ...(resolvedViaFallback ? { resolvedViaFallback: true } : {}),
    ...(Object.keys(probeDiagnostics).length ? { probeDiagnostics } : {}),
  };
  row.loginCmd = formatCliLoginCmd(item, row);
  return row;
}

function scanHarnesses(force) {
  if (!force && scanCache.rows && Date.now() - scanCache.at < SCAN_TTL_MS) return scanCache.rows;
  const rows = CATALOG.map(detectOne);
  scanCache = { at: Date.now(), rows };
  return rows;
}

function formatInstallCmd(install) {
  if (!install || typeof install !== "object") return null;
  if (install.kind === "npm" && install.package) return `npm install -g ${install.package}`;
  if (install.kind === "ps1" && install.url) return `irm ${install.url} | iex`;
  return null;
}

function publicHarness(row) {
  const item = catalogEntry(row.id) || row;
  return {
    id: row.id,
    name: row.name,
    provider: row.provider,
    protocol: row.protocol,
    found: Boolean(row.found),
    command: row.command || null,
    args: row.args,
    versionText: row.versionText || "",
    loginCmd: formatCliLoginCmd(item, row) || row.loginCmd || null,
    tagline: row.tagline || "",
    icon: row.icon || null,
    installing: Boolean(row.installing),
    installable: Boolean(row.installable),
    installCmd: row.installCmd || formatInstallCmd(row.install) || null,
    auth: row.auth || null,
    ...(row.probeDiagnostics ? { probeDiagnostics: row.probeDiagnostics } : {}),
  };
}

function catalogEntry(id) {
  return CATALOG.find((x) => x.id === id) || null;
}

// Command lookup for synchronous registry APIs; it never launches a process.
// Version and login metadata are supplied by the asynchronous scanner instead.
function discoverHarnessCommand(id) {
  const item = catalogEntry(id);
  if (!item) return null;
  const known = firstExisting(item.knownPaths || []);
  if (known) return known;
  const dirs = [process.cwd(), ...String(process.env.PATH || "").split(path.delimiter)];
  const extensions = process.platform === "win32"
    ? windowsCommandExtensions(process.env) : [""];
  for (const bin of item.bins || []) {
    if (process.platform === "win32" && path.extname(bin) && !/^\.(com|exe|bat|cmd)$/i.test(path.extname(bin))) continue;
    const exts = path.extname(bin) ? [""] : extensions;
    for (const raw of dirs) {
      const dir = String(raw || "").trim().replace(/^"(.*)"$/, "$1");
      if (!dir) continue;
      for (const ext of exts) {
        const file = path.resolve(dir, bin + ext);
        try {
          if (fs.existsSync(file) && fs.statSync(file).isFile()) return file;
        } catch (_) {}
      }
    }
  }
  if (id === "codex") return discoverCodexFallbackPaths()[0] || null;
  return null;
}

function parseCmdkeyHasTarget(text, target) {
  const t = String(target || "").toLowerCase();
  if (!t) return false;
  return String(text || "").toLowerCase().includes(t);
}

function hasWindowsGenericCred(target) {
  if (process.platform !== "win32") return false;
  const r = spawnSync("cmdkey", ["/list"], { encoding: "utf8", timeout: 8000, windowsHide: true });
  return parseCmdkeyHasTarget(String(r.stdout || "") + String(r.stderr || ""), target);
}

function jsonGet(obj, dotted) {
  let cur = obj;
  for (const part of String(dotted).split(".")) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = cur[part];
  }
  return cur;
}

function emailFromJwt(token) {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1] || parts[1].length > 16384) return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4 ? "=".repeat(4 - (b64.length % 4)) : "";
    const payload = JSON.parse(Buffer.from(b64 + pad, "base64").toString("utf8"));
    const mail = payload && typeof payload.email === "string" ? payload.email.trim() : "";
    return mail && mail.length < 80 && /@[^\s@]+\.[^\s@]+/.test(mail) ? mail : null;
  } catch (_) {
    return null;
  }
}

function collectAuthHints(value, out, depth) {
  if (!out) out = {};
  if (value == null || depth > 4) return out;
  if (typeof value === "string") {
    if (!out.email && value.includes("@") && value.length < 80 && /@[^\s@]+\.[^\s@]+/.test(value)) out.email = value;
    return out;
  }
  if (typeof value !== "object") return out;
  for (const [k, v] of Object.entries(value)) {
    const key = String(k).toLowerCase();
    if (typeof v === "string" && v.length >= 12 && /refresh_token|accesstoken|access_token|id_token|api_key|apikey|oauth/.test(key)) {
      out.token = true;
      if (!out.email && /id_token/.test(key)) {
        const jwtEmail = emailFromJwt(v);
        if (jwtEmail) out.email = jwtEmail;
      }
    }
    collectAuthHints(v, out, (depth || 0) + 1);
  }
  return out;
}

function inspectAuthBlob(raw) {
  const text = String(raw || "");
  if (!text.trim()) return { ok: false };
  try {
    const j = JSON.parse(text);
    const hints = collectAuthHints(j, {}, 0);
    const hasPath = ["tokens.access_token", "tokens.refresh_token", "claudeAiOauth.accessToken", "claudeAiOauth.refreshToken"]
      .some((p) => typeof jsonGet(j, p) === "string" && jsonGet(j, p).length >= 8);
    if (hasPath || hints.token) return { ok: true, email: hints.email || null };
  } catch (_) {}
  if (/^(?:export\s+)?(?:GEMINI_API_KEY|GOOGLE_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY)=.+/m.test(text)) {
    const empty = /^(?:export\s+)?(?:GEMINI_API_KEY|GOOGLE_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY)=\s*$/m.test(text);
    if (!empty) return { ok: true, email: null };
  }
  return { ok: false };
}

const LOCAL_AUTH = {
  codex: { files: [path.join(HOME, ".codex", "auth.json")] },
  grok: { files: [path.join(HOME, ".grok", "auth.json")] },
  claude: { files: [path.join(HOME, ".claude", ".credentials.json")] },
  kimi: {
    files: [
      path.join(HOME, ".kimi-code", "auth.json"),
      path.join(HOME, ".kimi-cli", "credentials.json"),
      path.join(HOME, ".config", "kimi-cli", "credentials.json"),
    ],
    keyring: ["kimi", "moonshot", "kimi-code"],
  },
  gemini: {
    files: [
      path.join(HOME, ".gemini", ".env"),
      path.join(HOME, ".gemini", "oauth_creds.json"),
      path.join(HOME, ".gemini", "google_accounts.json"),
    ],
  },
  antigravity: { keyring: ["gemini:antigravity"] },
  copilot: {
    files: [path.join(HOME, ".copilot", "hosts.json"), path.join(HOME, ".config", "github-copilot", "hosts.json")],
    keyring: ["git:https://github.com", "gh:github.com", "github.com"],
  },
  qwen: {
    files: [path.join(HOME, ".qwen", "oauth_creds.json"), path.join(HOME, ".qwen", ".env")],
  },
  opencode: {
    files: [
      path.join(HOME, ".local", "share", "opencode", "auth.json"),
      path.join(HOME, ".config", "opencode", "auth.json"),
    ],
  },
};

function relHome(p) {
  const home = HOME.replace(/\\/g, "/");
  return String(p || "").replace(/\\/g, "/").replace(home, "~");
}

function readLocalAuth(id, command, opts) {
  void command;
  const options = opts || {};
  if (id === "dsh") return { status: "unknown", methodId: null, detail: "ACP 控制面无需登录；模型认证由 DSH 管理，彗心未读取或验证其 API Key" };
  const spec = LOCAL_AUTH[id];
  if (!spec) return { status: "needs_login", methodId: "local", detail: "未配置本机凭证探测" };
  const hits = [];
  let email = null;
  for (const file of spec.files || []) {
    if (!file || !fs.existsSync(file)) continue;
    let raw = "";
    try { raw = fs.readFileSync(file, "utf8"); } catch (_) { continue; }
    const blob = inspectAuthBlob(raw);
    if (blob.ok) {
      hits.push(relHome(file));
      if (blob.email) email = blob.email;
    }
  }
  for (const target of spec.keyring || []) {
    const present = Object.prototype.hasOwnProperty.call(options, "cmdkeyText")
      ? parseCmdkeyHasTarget(options.cmdkeyText, target)
      : hasWindowsGenericCred(target);
    if (present) hits.push("钥匙串 " + target);
  }
  if (!hits.length) {
    return { status: "needs_login", methodId: "local", detail: "未发现本机登录凭证" };
  }
  const detail = (email ? email + " · " : "") + hits[0];
  return { status: "ok", methodId: "local", detail };
}

function readAntigravityAuth(command, opts) {
  return readLocalAuth("antigravity", command, opts);
}

// Each relay owns a scanner so fake clocks, child processes and shutdown stay isolated.
// Synchronous discovery above remains available only for older programmatic callers.
function createHarnessScanner(options) {
  const opts = options || {};
  const spawnChild = opts.spawn || spawn;
  const clock = opts.now || Date.now;
  const schedule = opts.setTimeout || (opts.timers && opts.timers.setTimeout) || setTimeout;
  const unschedule = opts.clearTimeout || (opts.timers && opts.timers.clearTimeout) || clearTimeout;
  const platform = opts.platform || process.platform;
  const filesystem = opts.fs || fs;
  const catalog = opts.catalog || CATALOG;
  const environment = opts.env || process.env;
  const currentDir = typeof opts.cwd === "function" ? opts.cwd : () => opts.cwd || process.cwd();
  const authSpecs = opts.authSpecs || LOCAL_AUTH;
  const children = new Map();
  const terminations = new Set();
  const listeners = new Set();
  let cache = { at: 0, rows: null, hasLocalAuth: opts.readLocalAuth !== false };
  let inFlight = null;
  let inFlightMode = null;
  let inFlightCommands = null;
  let inFlightUpdatingId = null;
  let authRefreshFlight = null;
  let credentialFlight = null;
  let credentialCache = null;
  let scanError = null;
  let closed = false;

  function terminateChild(child) {
    if (platform !== "win32" || !Number.isInteger(child.pid) || child.pid <= 0) {
      try {
        if (platform !== "win32" && Number.isInteger(child.pid) && child.pid > 0) {
          (opts.killProcess || process.kill)(-child.pid, "SIGKILL");
        } else child.kill();
      } catch (_) { try { child.kill(); } catch (_) {} }
      return;
    }
    // Killing cmd.exe alone would leave its .cmd/.bat version probe running.
    let killer;
    try {
      killer = spawnChild("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true, stdio: "ignore", env: environment,
      });
    } catch (_) { try { child.kill(); } catch (_) {} return; }
    let timer;
    const done = new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer != null) unschedule(timer);
        try { child.kill(); } catch (_) {}
        resolve();
      };
      killer.once("error", finish);
      killer.once("close", finish);
      timer = schedule(() => { try { killer.kill(); } catch (_) {} finish(); }, 1000);
    });
    terminations.add(done);
    done.then(() => terminations.delete(done));
  }

  function runProbe(command, args, timeoutMs) {
    return new Promise((resolve) => {
      if (closed) { resolve({ ok: false, stdout: "", stderr: "", error: "检测已关闭" }); return; }
      let child;
      let timer;
      let settled = false;
      let stdout = "";
      let stderr = "";
      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer != null) unschedule(timer);
        if (child) children.delete(child);
        resolve({ stdout, stderr, ...result });
      };
      try {
        child = spawnChild(command, args, {
          windowsHide: true,
          shell: platform === "win32" && /\.(cmd|bat)$/i.test(String(command)),
          detached: platform !== "win32",
          env: environment,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        finish({ ok: false, error: String(err && err.message || err) });
        return;
      }
      const cancel = () => {
        terminateChild(child);
        finish({ ok: false, error: "检测已关闭" });
      };
      children.set(child, cancel);
      if (child.stdout) child.stdout.on("data", (buf) => { stdout = (stdout + String(buf)).slice(-65536); });
      if (child.stderr) child.stderr.on("data", (buf) => { stderr = (stderr + String(buf)).slice(-65536); });
      child.once("error", (err) => finish({ ok: false, error: String(err && err.message || err) }));
      child.once("close", (code) => finish({ ok: code === 0, code }));
      timer = schedule(() => {
        finish({ ok: false, timeout: true });
        terminateChild(child);
      }, timeoutMs);
    });
  }

  async function exists(file) {
    if (!file) return false;
    if (filesystem.promises && typeof filesystem.promises.stat === "function") {
      try { return (await filesystem.promises.stat(file)).isFile(); } catch (_) { return false; }
    }
    try { return filesystem.existsSync(file) && filesystem.statSync(file).isFile(); } catch (_) { return false; }
  }

  async function firstExistingAsync(paths) {
    const present = await Promise.all((paths || []).map(exists));
    return (paths || []).find((file, index) => present[index]) || null;
  }

  async function whereAsync(command) {
    const name = String(command || "").trim();
    if (!name) return [];
    if (platform !== "win32") {
      const result = await runProbe("which", ["-a", name], 8000);
      return result.ok ? result.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
    }
    const hasExt = path.extname(name) !== "";
    if (hasExt && !/^\.(com|exe|bat|cmd)$/i.test(path.extname(name))) return [];
    const exts = hasExt ? [""] : windowsCommandExtensions(environment);
    const dirs = [currentDir(), ...String(environment.PATH || "").split(";")];
    const candidates = [];
    const seen = new Set();
    for (const raw of dirs) {
      const dir = String(raw || "").trim().replace(/^"(.*)"$/, "$1");
      if (!dir) continue;
      for (const ext of exts) {
        const file = path.resolve(dir, name + ext);
        const key = file.toLowerCase();
        if (!seen.has(key)) { seen.add(key); candidates.push(file); }
      }
    }
    const present = await Promise.all(candidates.map(exists));
    return candidates.filter((file, index) => present[index]);
  }

  async function runVersionAsync(command) {
    if (!command) return "";
    const result = await runProbe(command, ["--version"], 4000);
    return result.ok ? String(result.stdout || result.stderr || "").trim().slice(0, 200) : "";
  }

  function credentials(force, allowLocalAuth) {
    if (opts.readLocalAuth === false && allowLocalAuth !== true) return Promise.resolve("");
    if (platform !== "win32") return Promise.resolve("");
    if (credentialFlight) return credentialFlight;
    if (!force && credentialCache && clock() - credentialCache.at < SCAN_TTL_MS) {
      return Promise.resolve(credentialCache.text);
    }
    credentialFlight = runProbe("cmdkey", ["/list"], 8000).then((result) => {
      const text = result.ok ? result.stdout + result.stderr : "";
      credentialCache = { at: clock(), text };
      return text;
    }).finally(() => { credentialFlight = null; });
    return credentialFlight;
  }

  async function hasWindowsGenericCredAsync(target, context) {
    const allowAuth = Boolean(context && context.allowLocalAuth === true);
    if (opts.readLocalAuth === false && !allowAuth) return false;
    if (platform !== "win32") return false;
    const text = context && Object.prototype.hasOwnProperty.call(context, "cmdkeyText")
      ? await context.cmdkeyText : await credentials(false, allowAuth);
    return parseCmdkeyHasTarget(text, target);
  }

  async function readLocalAuthAsync(id, command, context) {
    void command;
    const allowAuth = Boolean(context && context.allowLocalAuth === true);
    if (id === "dsh") return { status: "unknown", methodId: null, detail: "ACP 控制面无需登录；模型认证由 DSH 管理，彗心未读取或验证其 API Key" };
    if (opts.readLocalAuth === false && !allowAuth) return { status: "unknown", methodId: "local", detail: "未读取本机登录文件或钥匙串；认证由原生引擎自行处理" };
    const spec = authSpecs[id];
    if (!spec) return { status: "needs_login", methodId: "local", detail: "未配置本机凭证探测" };
    const hits = [];
    let email = null;
    for (const file of spec.files || []) {
      let raw;
      try {
        raw = filesystem.promises && typeof filesystem.promises.readFile === "function"
          ? await filesystem.promises.readFile(file, "utf8") : filesystem.readFileSync(file, "utf8");
      } catch (_) { continue; }
      const blob = inspectAuthBlob(raw);
      if (blob.ok) { hits.push(relHome(file)); if (blob.email) email = blob.email; }
    }
    const cmdkeyText = context && Object.prototype.hasOwnProperty.call(context, "cmdkeyText")
      ? await context.cmdkeyText : ((spec.keyring || []).length ? await credentials(false, allowAuth) : "");
    for (const target of spec.keyring || []) {
      if (parseCmdkeyHasTarget(cmdkeyText, target)) hits.push("钥匙串 " + target);
    }
    if (!hits.length) return { status: "needs_login", methodId: "local", detail: "未发现本机登录凭证" };
    return { status: "ok", methodId: "local", detail: (email ? email + " · " : "") + hits[0] };
  }

  async function detectOneAsync(item, context) {
    if (require("./cli-updates").isCliUpdating(item.id) && (!context || context.allowUpdatingId !== item.id)) {
      const cached = cache.rows && cache.rows.find(row => row.id === item.id);
      return cached || { ...item, found: false, command: null, versionText: "", installing: false, installable: Boolean(item.install) };
    }
    const configured = context && context.commands && context.commands[item.id];
    const hits = (await Promise.all((configured ? [configured] : item.bins || []).map(whereAsync))).flat();
    let command = configured ? path.isAbsolute(configured) ? await firstExistingAsync([configured]) : hits[0] || null : await firstExistingAsync([...(item.knownPaths || []), ...hits]) || hits[0] || null;
    let found = Boolean(command && (path.isAbsolute(command) ? await exists(command) : hits.length));
    let versionText = "";
    let auth;
    let resolvedViaFallback = false;
    const probeDiagnostics = {};
    if (!configured && item.id === "codex") {
      const hasExplicitHome = Object.prototype.hasOwnProperty.call(opts, "homeDir")
        || Boolean(opts.env && (opts.env.USERPROFILE || opts.env.HOME));
      const hasExplicitWindowsApps = Object.prototype.hasOwnProperty.call(opts, "windowsAppsDir")
        || Boolean(opts.env && (opts.env.ProgramFiles || opts.env.PROGRAMFILES));
      const allowVsCodeFallback = !opts.catalog || hasExplicitHome || hasExplicitWindowsApps;
      const tried = new Set(command ? [path.normalize(command).toLowerCase()] : []);
      const extraCandidates = [];
      for (const p of [...(item.knownPaths || []), ...hits]) {
        if (!p) continue;
        const key = path.normalize(p).toLowerCase();
        if (tried.has(key)) continue;
        if (!path.isAbsolute(p) || await exists(p)) {
          tried.add(key);
          extraCandidates.push(p);
        }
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
        for (const p of vsCodeFallback) {
          const key = path.normalize(p).toLowerCase();
          if (tried.has(key)) continue;
          tried.add(key);
          extraCandidates.push(p);
        }
      }
      const primaryVerProbe = found ? await runProbe(command, ["--version"], 4000) : null;
      versionText = primaryVerProbe && primaryVerProbe.ok ? String(primaryVerProbe.stdout || primaryVerProbe.stderr || "").trim().slice(0, 200) : "";
      const primaryAppServer = found ? await runProbe(command, ["app-server", "--help"], 4000) : null;
      const primaryAppServerOk = primaryAppServer?.ok === true;
      if (!found || !versionText || !primaryAppServerOk) {
        if (found && !primaryAppServerOk) recordCodexProbeFailure(probeDiagnostics, command, primaryAppServer);
        for (const candidate of extraCandidates) {
          const verProbe = await runProbe(candidate, ["--version"], 4000);
          const ver = verProbe.ok ? String(verProbe.stdout || verProbe.stderr || "").trim().slice(0, 200) : "";
          if (!ver) { recordCodexProbeFailure(probeDiagnostics, candidate, verProbe); continue; }
          const appHelp = await runProbe(candidate, ["app-server", "--help"], 4000);
          if (!isCodexRunnableResult(
            { status: 0, stdout: ver },
            { status: appHelp.ok ? 0 : (appHelp.code ?? 1), stdout: appHelp.stdout, stderr: appHelp.stderr },
          )) {
            recordCodexProbeFailure(probeDiagnostics, candidate, appHelp);
            continue;
          }
          command = candidate;
          found = true;
          versionText = ver;
          resolvedViaFallback = true;
          break;
        }
        if (found && !resolvedViaFallback && !primaryAppServerOk) {
          found = false;
          command = null;
        }
      }
      const previous = cache.rows && cache.rows.find(row => row.id === item.id && row.command === command);
      auth = found ? (context && context.versionsOnly ? previous && previous.auth : await readLocalAuthAsync(item.id, command, context)) : undefined;
    } else {
      const previous = cache.rows && cache.rows.find(row => row.id === item.id && row.command === command);
      [versionText, auth] = found
        ? await Promise.all([runVersionAsync(command), context && context.versionsOnly ? previous && previous.auth : readLocalAuthAsync(item.id, command, context)]) : ["", undefined];
    }
    let acpCommand = null;
    let acpArgs = item.args;
    if (item.id === "dsh" && found) {
      const entry = dshBundledEntry(command);
      if (entry) { acpCommand = process.execPath; acpArgs = [entry, "--profile", "acp"]; }
    }
    if (item.id === "claude" && found) {
      acpCommand = process.execPath;
      acpArgs = [path.join(__dirname, "claude-acp-shim.js"), command];
    }
    if (item.id === "antigravity" && found) {
      acpCommand = command;
      acpArgs = ["acp"];
    }
    const row = {
      ...item, found, command: found ? command : null, acpCommand, acpArgs, versionText,
      installing: installing.has(item.id), installable: Boolean(item.install), auth,
      ...(resolvedViaFallback ? { resolvedViaFallback: true } : {}),
      ...(Object.keys(probeDiagnostics).length ? { probeDiagnostics } : {}),
      ...(context && context.versionsOnly ? { versionScannedAt: new Date(clock()).toISOString(), connectionCommand: configured || null, matchesConnection: Boolean(configured && command) } : {}),
    };
    row.loginCmd = formatCliLoginCmd(item, row, platform);
    return row;
  }

  function status() {
    return {
      scannedAt: cache.rows ? new Date(cache.at).toISOString() : null,
      scanning: Boolean(inFlight),
      ...(scanError ? { error: scanError } : {}),
    };
  }

  function refreshAuthOnly(force) {
    if (authRefreshFlight) return authRefreshFlight;
    if (closed) return Promise.reject(new Error("本机智能体检测已关闭"));
    if (!cache.rows) return refresh(false, undefined, undefined, true);
    authRefreshFlight = Promise.resolve().then(async () => {
      const cmdkeyText = credentials(Boolean(force), true);
      const nextRows = await Promise.all(cache.rows.map(async (row) => {
        if (!row || !row.found) return row;
        const auth = await readLocalAuthAsync(row.id, row.command, { cmdkeyText, allowLocalAuth: true });
        return { ...row, auth };
      }));
      await cmdkeyText;
      if (closed) throw new Error("本机智能体检测已关闭");
      const changed = JSON.stringify(cache.rows) !== JSON.stringify(nextRows);
      cache = { at: cache.at || clock(), rows: nextRows, hasLocalAuth: true };
      if (changed) {
        for (const fn of listeners) { try { fn(nextRows, status()); } catch (_) {} }
      }
      return nextRows;
    }).finally(() => { authRefreshFlight = null; });
    return authRefreshFlight;
  }

  function refresh(versionsOnly = false, commands, allowUpdatingId, allowLocalAuth = false) {
    if (inFlight) {
      if (!versionsOnly && inFlightMode === "versions") return inFlight.then(() => refresh(false, commands, allowUpdatingId, allowLocalAuth));
      if (allowLocalAuth && !cache.hasLocalAuth) return inFlight.then(() => refreshAuthOnly(false));
      return inFlight;
    }
    if (closed) return Promise.reject(new Error("本机智能体检测已关闭"));
    const effectiveAllowAuth = Boolean(allowLocalAuth || cache.hasLocalAuth);
    // Set inFlight before starting work: prewarm and simultaneous HTTP requests join it.
    inFlightMode = versionsOnly ? "versions" : "full";
    inFlightCommands = JSON.stringify(Object.entries(commands || {}).sort(([a], [b]) => a.localeCompare(b)));
    inFlightUpdatingId = allowUpdatingId || null;
    inFlight = Promise.resolve().then(async () => {
      const cmdkeyText = versionsOnly ? Promise.resolve("") : credentials(true, effectiveAllowAuth);
      const [results] = await Promise.all([
        Promise.allSettled(catalog.map((item) => detectOneAsync(item, { cmdkeyText, versionsOnly, commands, allowUpdatingId, allowLocalAuth: effectiveAllowAuth }))),
        cmdkeyText,
      ]);
      const failed = results.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
      const rows = results.map((result) => result.value);
      if (closed) throw new Error("本机智能体检测已关闭");
      const changed = !cache.rows || JSON.stringify(cache.rows) !== JSON.stringify(rows);
      cache = { at: clock(), rows, hasLocalAuth: opts.readLocalAuth !== false || effectiveAllowAuth };
      scanError = null;
      return { rows, changed };
    }).catch((err) => {
      scanError = "本机智能体检测失败：" + String(err && err.message || err).slice(0, 300) + "，请重新检测";
      if (cache.rows && !closed) return { rows: cache.rows, changed: false };
      throw new Error(scanError);
    }).then((result) => {
      inFlight = null;
      inFlightMode = null;
      inFlightCommands = null;
      inFlightUpdatingId = null;
      if (result.changed) {
        for (const fn of listeners) { try { fn(result.rows, status()); } catch (_) {} }
      }
      return result.rows;
    }, (err) => { inFlight = null; inFlightMode = null; inFlightCommands = null; inFlightUpdatingId = null; throw err; });
    return inFlight;
  }

  function scanHarnessesAsync(force, scanOpts) {
    if (closed) return Promise.reject(new Error("本机智能体检测已关闭"));
    const allowLocalAuth = Boolean(scanOpts && scanOpts.allowLocalAuth === true);
    const needAuthUpgrade = allowLocalAuth && opts.readLocalAuth === false && !cache.hasLocalAuth;
    if (!force && cache.rows && !needAuthUpgrade) {
      if (clock() - cache.at >= SCAN_TTL_MS) refresh(false, undefined, undefined, allowLocalAuth || cache.hasLocalAuth).catch(() => {});
      return Promise.resolve(cache.rows);
    }
    if (!force && cache.rows && needAuthUpgrade) {
      return refreshAuthOnly(false);
    }
    return refresh(false, undefined, undefined, allowLocalAuth || cache.hasLocalAuth);
  }

  function scanVersionsAsync(force, settings = {}) {
    if (closed) return Promise.reject(new Error("本机智能体检测已关闭"));
    const commands = settings.commands || {};
    const signature = JSON.stringify(Object.entries(commands).sort(([a], [b]) => a.localeCompare(b)));
    if (inFlight) return inFlightMode === "versions" && inFlightCommands === signature && inFlightUpdatingId === (settings.allowUpdatingId || null) ? inFlight : inFlight.then(() => scanVersionsAsync(force, settings));
    const sameCommands = cache.rows && cache.rows.every(row => (row.connectionCommand || null) === (commands[row.id] || null));
    if (!force && sameCommands && clock() - cache.at < SCAN_TTL_MS) return Promise.resolve(cache.rows);
    return refresh(true, commands, settings.allowUpdatingId);
  }

  async function close() {
    if (closed) return;
    closed = true;
    listeners.clear();
    for (const cancel of [...children.values()]) cancel();
    if (inFlight) await inFlight.catch(() => {});
    await Promise.allSettled([...terminations]);
  }

  return {
    scanHarnessesAsync, scanVersionsAsync, runVersionAsync, whereAsync, hasWindowsGenericCredAsync, readLocalAuthAsync,
    status, peek: () => cache.rows, close,
    subscribe(fn) { if (typeof fn !== "function") return () => {}; listeners.add(fn); return () => listeners.delete(fn); },
  };
}

let defaultScanner;
function getDefaultHarnessScanner() {
  if (!defaultScanner) defaultScanner = createHarnessScanner();
  return defaultScanner;
}
function scanHarnessesAsync(force) { return getDefaultHarnessScanner().scanHarnessesAsync(force); }
function runVersionAsync(command) { return getDefaultHarnessScanner().runVersionAsync(command); }
function whereAsync(command) { return getDefaultHarnessScanner().whereAsync(command); }
function hasWindowsGenericCredAsync(target, context) { return getDefaultHarnessScanner().hasWindowsGenericCredAsync(target, context); }
function readLocalAuthAsync(id, command, context) { return getDefaultHarnessScanner().readLocalAuthAsync(id, command, context); }

async function loginHarnessAsync(id, options) {
  const item = catalogEntry(id);
  if (!item) {
    const err = new Error("未知终端"); err.statusCode = 404; throw err;
  }
  const scanner = options && options.scanner || getDefaultHarnessScanner();
  const current = (await scanner.scanHarnessesAsync(true)).find((row) => row.id === id);
  const plan = planCliLogin(item, current);
  if (plan.error) { const err = new Error(plan.error); err.statusCode = plan.statusCode || 400; throw err; }
  const auth = current.auth || await scanner.readLocalAuthAsync(id, plan.command);
  return { ok: auth.status === "ok", opened: false, already: auth.status === "ok", auth, command: plan.command, loginCmd: plan.loginCmd };
}

function planCliLogin(item, current) {
  if (!item) return { error: "未知终端", statusCode: 404 };
  if (!current || !current.found || !current.command) {
    return { error: "该终端未安装，无法登录", statusCode: 400 };
  }
  if (item.id === "dsh") return { error: "请在 DSH 的模型设置中管理 API Key；其 ACP 控制面不提供登录入口", statusCode: 501 };
  return { command: current.command, loginCmd: formatCliLoginCmd(item, current) || item.loginCmd || current.command };
}

function loginHarness(id) {
  const item = catalogEntry(id);
  const current = item ? detectOne(item) : null;
  const plan = planCliLogin(item, current);
  if (plan.error) {
    const err = new Error(plan.error);
    err.statusCode = plan.statusCode || 400;
    throw err;
  }
  const auth = readLocalAuth(id, plan.command, { live: false });
  return {
    ok: auth.status === "ok",
    opened: false,
    already: auth.status === "ok",
    auth,
    command: plan.command,
    loginCmd: plan.loginCmd,
  };
}

function npmBin() {
  return process.platform === "win32" ? "npm.cmd" : "npm";
}

function resolveSpawnCommand(command) {
  const cmd = String(command || "");
  if (process.platform !== "win32") return cmd;
  const lower = cmd.toLowerCase();
  if (lower === "npm" || lower === "npx") return `${lower}.cmd`;
  return cmd;
}

async function runChild(command, args, timeoutMs, onChunk) {
  const env = await require("./system-proxy").withSystemProxyEnvAsync(process.env);
  return new Promise((resolve) => {
    const chunks = [];
    const resolved = resolveSpawnCommand(command);
    // Windows 上 .cmd/.bat（如 npm.cmd）必须经 shell 启动
    const needsShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(resolved);
    const child = spawn(resolved, args, {
      windowsHide: true,
      shell: needsShell,
      env,
    });
    const timer = setTimeout(() => {
      try { child.kill(); } catch (_) {}
    }, timeoutMs);
    const take = (buf) => {
      chunks.push(buf);
      if (chunks.reduce((n, b) => n + b.length, 0) > 200000) chunks.shift();
      if (typeof onChunk === "function") {
        try { onChunk(buf.toString("utf8")); } catch (_) {}
      }
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, code: 1, log: String(err.message || err) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        ok: code === 0,
        code: code == null ? 1 : code,
        log: Buffer.concat(chunks).toString("utf8").slice(-8000),
      });
    });
  });
}

const installCleanups = new Map();

async function installHarness(id, options) {
  const childRunner = options && options.runChild || runChild;
  const now = options && options.now || Date.now;
  const item = catalogEntry(id);
  if (!item || !item.install) {
    const err = new Error("该终端不支持一键安装");
    err.statusCode = 400;
    throw err;
  }
  if (installCleanups.has(id)) {
    const err = new Error("上一次安装存在待清理状态，请先执行安装清理");
    err.statusCode = 409;
    err.code = "INSTALL_CLEANUP_REQUIRED";
    throw err;
  }
  if (installing.has(id)) {
    const err = new Error("正在安装中");
    err.statusCode = 409;
    throw err;
  }
  installing.set(id, now());
  try {
    let result;
    if (item.install.kind === "npm") {
      result = await childRunner(npmBin(), ["install", "-g", item.install.package], 300000);
    } else if (item.install.kind === "ps1") {
      const cmd = `irm ${item.install.url} | iex`;
      result = await childRunner("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", cmd], 300000);
    } else {
      const err = new Error("未知安装方式");
      err.statusCode = 400;
      throw err;
    }
    scanCache = { at: 0, rows: null };
    installing.delete(id);
    const scanner = options && options.scanner || getDefaultHarnessScanner();
    const detected = (await scanner.scanHarnessesAsync(true)).find((row) => row.id === id) || { ...item, found: false, command: null, versionText: "" };
    if (result && result.cleanup && result.cleanup.verified === false) {
      installCleanups.set(id, {
        at: now(),
        needsCleanup: true,
        cleanup: result.cleanup,
        retryCleanup: typeof result.retryCleanup === "function" ? result.retryCleanup : null,
        retrying: false,
      });
      return {
        ...publicHarness(detected),
        ok: false,
        commandOk: false,
        needsCleanup: true,
        cleanup: result.cleanup,
        error: "install_cleanup_incomplete",
        log: result.log,
        exitCode: result.code,
      };
    }
    const runnable = Boolean(detected && detected.found && (detected.id !== "codex" || detected.versionText));
    return { ...publicHarness(detected), ok: Boolean(result.ok && runnable), commandOk: Boolean(result.ok), log: result.log, exitCode: result.code };
  } finally {
    installing.delete(id);
  }
}

async function cleanupHarnessInstall(id) {
  const item = catalogEntry(id);
  if (!item) {
    const err = new Error("未知终端");
    err.statusCode = 404;
    throw err;
  }
  if (!item.install) {
    const err = new Error("该终端不支持安装或安装清理");
    err.statusCode = 400;
    throw err;
  }
  if (installing.has(id)) {
    const err = new Error("正在安装中，无法执行安装清理");
    err.statusCode = 409;
    throw err;
  }
  const pending = installCleanups.get(id);
  if (!pending || !pending.needsCleanup) {
    const err = new Error("当前没有待清理的安装状态");
    err.statusCode = 409;
    err.code = "NO_INSTALL_CLEANUP_PENDING";
    throw err;
  }
  if (pending.retrying) {
    const err = new Error("正在执行安装清理中");
    err.statusCode = 409;
    throw err;
  }
  pending.retrying = true;
  try {
    const cleanup = typeof pending.retryCleanup === "function" ? await pending.retryCleanup() : pending.cleanup;
    pending.cleanup = cleanup;
    const verified = Boolean(cleanup && cleanup.verified === true);
    if (verified) installCleanups.delete(id);
    return {
      ok: false,
      verified: false,
      operation: "install",
      cleanupOnly: true,
      needsCleanup: !verified,
      cleaned: verified,
      retryInstallRequired: verified,
      cleanup,
      ...(verified ? {} : { error: "install_cleanup_incomplete" }),
    };
  } finally {
    pending.retrying = false;
  }
}

function isAgyBinary(cmd) {
  return /(?:^|[\\/])agy(?:\.(?:exe|cmd|bat))?$/i.test(String(cmd || ""));
}

function isInternalLegacyAgyWire(conn) {
  if (!conn || (conn.id && conn.id !== "antigravity")) return false;
  const cmds = [String(conn.acpCommand || ""), String(conn.command || "")];
  const argLists = [Array.isArray(conn.acpArgs) ? conn.acpArgs : [], Array.isArray(conn.args) ? conn.args : []];
  if (argLists.some((list) => list.some((arg) => /(?:^|[\\/])agy[-_]acp[-_]shim(?:\.js)?$/i.test(String(arg || ""))))) return true;
  if (cmds.some((cmd) => /(?:^|[\\/])agy[-_]acp(?:[-_]server)?(?:\.exe)?$/i.test(cmd))) return true;
  if (isAgyBinary(conn.acpCommand) && (!Array.isArray(conn.acpArgs) || conn.acpArgs.length === 0)) return true;
  return false;
}

function syncHarnessRows(connections, scanned, options) {
  const map = connections && typeof connections === "object" ? connections : {};
  const preserve = Boolean(options && options.preserveConfigured);
  for (const row of scanned) {
    const cur = map[row.id] || { id: row.id };
    // Auto-heal MH's own obsolete internal AGy bridges (agy-acp-shim.js / agy_acp_server.exe)
    // to official native `agy acp` once `agy` is available, while preserving any
    // user-configured external ACP server untouched.
    const healLegacyAgy = row.id === "antigravity" && row.found && isInternalLegacyAgyWire(cur);
    const keepAgy = row.id === "antigravity" && !healLegacyAgy && Boolean(cur.command || cur.acpCommand);
    map[row.id] = {
      id: row.id,
      name: cur.name || row.name,
      protocol: (preserve || keepAgy) && cur.protocol ? cur.protocol : row.protocol,
      command: healLegacyAgy ? row.command : (preserve || keepAgy) && cur.command ? cur.command : (row.found ? row.command : (cur.command || null)),
      args: healLegacyAgy ? ["acp"] : keepAgy ? (cur.args ?? null) : preserve && cur.args != null ? cur.args : row.args,
      acpCommand: healLegacyAgy ? null : keepAgy ? (cur.acpCommand || null) : row.acpCommand || null,
      acpArgs: healLegacyAgy ? null : keepAgy ? (cur.acpArgs ?? null) : row.acpArgs,
      enabled: cur.enabled !== false,
    };
    if (!row.found && !((preserve || keepAgy) && cur.command)) map[row.id].command = null;
  }
  return { connections: map, harnesses: scanned.map(publicHarness) };
}

function syncToConnections(connections) {
  return syncHarnessRows(connections, scanHarnesses());
}

async function syncToConnectionsAsync(connections, options) {
  const scanner = options && options.scanner || getDefaultHarnessScanner();
  const rows = await scanner.scanHarnessesAsync(Boolean(options && options.force));
  return { ...syncHarnessRows(connections, rows, options), ...scanner.status() };
}

module.exports = {
  CATALOG,
  where,
  scanHarnesses,
  SCAN_TTL_MS,
  createHarnessScanner,
  getDefaultHarnessScanner,
  scanHarnessesAsync,
  runVersionAsync,
  whereAsync,
  hasWindowsGenericCredAsync,
  readLocalAuthAsync,
  publicHarness,
  formatInstallCmd,
  formatCliLoginCmd,
  installHarness,
  cleanupHarnessInstall,
  syncToConnections,
  syncToConnectionsAsync,
  syncHarnessRows,
  catalogEntry,
  discoverHarnessCommand,
  dshBundledEntry,
  runChild,
  npmBin,
  resolveSpawnCommand,
  planCliLogin,
  loginHarness,
  loginHarnessAsync,
  parseCmdkeyHasTarget,
  inspectAuthBlob,
  readLocalAuth,
  readAntigravityAuth,
  isAgyBinary,
  isInternalLegacyAgyWire,
};
