"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { requestViaSystemProxy } = require("./proxy-http");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");

const { createProtectedVault, createMemoryVault } = require("./model-sources");
const { withSystemProxyEnvAsync } = require("./system-proxy");
const { makeWindow, normalizeAntigravityQuota } = require("./account-quota");
const { redactString } = require("../../probes/lib/redact");
const winKeyring = require("./win-keyring");
const { atomicJson } = require("./store-persistence");
const { KEYRING_TARGETS, parseAgyLoginStatus, createCliBinding, bindingRequired } = require("./antigravity-cli-binding");
const { detectTier, parseTierOverride } = require("./antigravity-tier");
const { createAvatarCache, profilePicture } = require("./antigravity-avatar");

// Antigravity desktop OAuth client parameters (opt-in experimental feature only).
// Commercial & public releases MUST NOT bundle a third-party OAuth client secret;
// users opting into experimental OAuth must supply ANTIGRAVITY_OAUTH_CLIENT_SECRET
// (or options.oauthClientSecret) after self-assessing risk.
const DEFAULT_OAUTH_CLIENT_ID = process.env.ANTIGRAVITY_OAUTH_CLIENT_ID
  || "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
const DEFAULT_OAUTH_CLIENT_SECRET = "";
const OAUTH_CLIENT_SECRET_MISSING_CODE = "ANTIGRAVITY_OAUTH_SECRET_REQUIRED";
const OAUTH_CLIENT_SECRET_MISSING_MESSAGE =
  "尚未配置 Google OAuth Client Secret。公开发行版不内置第三方 OAuth 密钥；如自行评估风险后仍需使用实验性 Google OAuth / RT 刷新，请先设置环境变量 ANTIGRAVITY_OAUTH_CLIENT_SECRET（及可选 ANTIGRAVITY_OAUTH_CLIENT_ID），或优先使用官方本机 CLI 绑定（agy login）。";
const DEFAULT_OAUTH_SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
];
const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo";
const CLOUDCODE_ENDPOINTS = [
  "https://daily-cloudcode-pa.googleapis.com",
  "https://cloudcode-pa.googleapis.com",
];
const OAUTH_FLOW_TTL_MS = 10 * 60 * 1000;
const MAX_ACCOUNTS = 100;
const ACCOUNT_ID_RE = /^[A-Za-z0-9_-]{3,80}$/;
const OAUTH_EXPERIMENTAL_DISABLED_CODE = "ANTIGRAVITY_OAUTH_EXPERIMENTAL_DISABLED";
const OAUTH_EXPERIMENTAL_DISABLED_MESSAGE =
  "Google OAuth / RT 批量管理属于待启用风险功能，默认关闭。该方式调用公开桌面端 OAuth 客户端及内部配额接口，存在违反 Google Antigravity 官方服务条款或触发 403 封禁风险。请优先使用官方本机 CLI 绑定（agy login）；如自行评估风险后仍需使用，请在账号管理中手动启用此开关。";

function oauthExperimentalDisabledError() {
  return fail(403, OAUTH_EXPERIMENTAL_DISABLED_MESSAGE, OAUTH_EXPERIMENTAL_DISABLED_CODE);
}


function fail(statusCode, message, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

function nowIso(nowFn) {
  const val = typeof nowFn === "function" ? nowFn() : Date.now();
  return new Date(val).toISOString();
}

function cleanText(value, max = 200) {
  if (typeof value !== "string") return "";
  return value.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, max);
}

function normalizeEmail(value) {
  const s = cleanText(value, 160).toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : "";
}

function looksLikeRefreshToken(value) {
  if (typeof value !== "string") return false;
  const s = value.trim();
  return s.length >= 16 && s.length <= 2048 && !/[\s\x00-\x1f\x7f]/.test(s);
}

function tokenFingerprint(rt) {
  return crypto.createHash("sha256").update(String(rt || "").trim()).digest("hex").slice(0, 24);
}

function newAccountId() {
  return "ag_" + crypto.randomBytes(8).toString("hex");
}

function tierLabelOf(tierId, tierName) {
  return detectTier(tierId, tierName)?.tierLabel || null;
}

function platformTag() {
  if (process.platform === "win32") return process.arch === "arm64" ? "WINDOWS_ARM64" : "WINDOWS_AMD64";
  if (process.platform === "darwin") return process.arch === "arm64" ? "DARWIN_ARM64" : "DARWIN_AMD64";
  return process.arch === "arm64" ? "LINUX_ARM64" : "LINUX_AMD64";
}

// Parses Antigravity Tools / Antigravity Manager / RT Studio / raw line formats.
function parseRtImportPayload(input) {
  const entries = [];
  const errors = [];
  const addCandidate = (row, idxLabel) => {
    if (typeof row === "string") {
      const trimmed = row.trim();
      if (!trimmed) return;
      const rtMatch = trimmed.match(/(1\/\/[A-Za-z0-9._-]{16,})/);
      if (rtMatch) {
        const emailMatch = trimmed.match(/([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/);
        entries.push({
          email: emailMatch ? normalizeEmail(emailMatch[1]) : "",
          refreshToken: rtMatch[1],
          name: "",
          label: "",
          projectId: null,
        });
        return;
      }
      errors.push(`第 ${idxLabel} 行未找到有效的 Refresh Token（1//...）`);
      return;
    }
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      errors.push(`第 ${idxLabel} 项格式无效`);
      return;
    }
    const tokenObj = row.token && typeof row.token === "object" ? row.token
      : row.oauth_token && typeof row.oauth_token === "object" ? row.oauth_token
        : row.oauth_token_info && typeof row.oauth_token_info === "object" ? row.oauth_token_info
          : row.tokens && typeof row.tokens === "object" ? row.tokens : null;
    const rawRt = row.refresh_token || row.refreshToken || row.rt
      || (typeof row.token === "string" && /^1\/\//.test(row.token.trim()) ? row.token : "")
      || (tokenObj && (tokenObj.refresh_token || tokenObj.refreshToken || tokenObj.rt))
      || "";
    const refreshToken = typeof rawRt === "string" ? rawRt.trim() : "";
    if (!looksLikeRefreshToken(refreshToken)) {
      errors.push(`第 ${idxLabel} 项缺少有效的 refresh_token`);
      return;
    }
    const rawEmail = row.email || row.account_email || row.user_email
      || (row.account_info && row.account_info.email)
      || (tokenObj && tokenObj.email) || "";
    const rawName = row.name || row.display_name || row.displayName
      || (row.account_info && row.account_info.name) || "";
    const rawLabel = row.label || row.remark || row.note || row.alias || "";
    const rawProject = row.project_id || row.projectId || row.cloudaicompanionProject
      || (tokenObj && (tokenObj.project_id || tokenObj.projectId)) || null;
    entries.push({
      email: normalizeEmail(rawEmail),
      refreshToken,
      name: cleanText(rawName, 120),
      label: cleanText(rawLabel, 80),
      projectId: typeof rawProject === "string" && rawProject.trim() ? cleanText(rawProject, 120) : null,
    });
  };

  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) return { entries: [], errors: ["导入内容为空"] };
    let parsedJson = null;
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      try { parsedJson = JSON.parse(trimmed); } catch (_) { parsedJson = null; }
    }
    if (parsedJson != null) {
      return parseRtImportPayload(parsedJson);
    }
    const lines = trimmed.split(/\r?\n/);
    lines.forEach((line, i) => {
      if (line.trim() && !line.trim().startsWith("#")) addCandidate(line, i + 1);
    });
    return { entries, errors };
  }

  if (Array.isArray(input)) {
    input.forEach((item, i) => addCandidate(item, i + 1));
    return { entries, errors };
  }

  if (input && typeof input === "object") {
    const list = Array.isArray(input.accounts) ? input.accounts
      : Array.isArray(input.items) ? input.items
        : Array.isArray(input.data) ? input.data : null;
    if (list) {
      list.forEach((item, i) => addCandidate(item, i + 1));
      return { entries, errors };
    }
    addCandidate(input, 1);
    return { entries, errors };
  }

  return { entries: [], errors: ["无法识别导入数据格式，请提供 RT JSON 或每行一个 Refresh Token"] };
}

function normalizeCloudCodeQuota({ summaryData, modelsData, tierId, tierName, loadData }) {
  const minValidResetMs = Date.parse("2000-01-01T00:00:00Z");
  const validResetIso = (raw) => {
    if (typeof raw !== "string" || !raw.trim()) return null;
    const ms = Date.parse(raw.trim());
    return Number.isFinite(ms) && ms >= minValidResetMs ? new Date(ms).toISOString() : null;
  };

  let windows = [];
  if (summaryData && typeof summaryData === "object") {
    if (Array.isArray(summaryData.groups) && summaryData.groups.length) {
      const normalized = normalizeAntigravityQuota(summaryData);
      windows = normalized.windows || [];
    } else if (Array.isArray(summaryData.buckets) && summaryData.buckets.length) {
      for (const bucket of summaryData.buckets) {
        if (!bucket || typeof bucket !== "object") continue;
        const frac = Number(bucket.remainingFraction ?? bucket.remaining_fraction);
        if (!Number.isFinite(frac)) continue;
        const remainingPercent = Math.round(Math.max(0, Math.min(1, frac)) * 1000) / 10;
        const usedPercent = Math.round((100 - remainingPercent) * 10) / 10;
        const label = String(bucket.modelId || bucket.name || bucket.groupName || "Antigravity");
        const winStr = String(bucket.window || bucket.resetWindow || "").toLowerCase();
        const mins = winStr.includes("week") || winStr === "7d" ? 10080 : (winStr.includes("5h") ? 300 : null);
        windows.push(makeWindow({
          id: `antigravity:${bucket.id || label}:${winStr || windows.length}`,
          name: label,
          kind: mins === 10080 ? "secondary" : "primary",
          usedPercent,
          remainingPercent,
          windowDurationMins: mins,
          resetsAtIso: validResetIso(bucket.resetTime || bucket.reset_time),
          reached: remainingPercent <= 0,
        }));
      }
    }
  }

  const models = [];
  const rawModels = modelsData && typeof modelsData === "object"
    ? (modelsData.models && typeof modelsData.models === "object" && !Array.isArray(modelsData.models)
      ? Object.entries(modelsData.models).map(([id, info]) => ({ id, ...(info && typeof info === "object" ? info : {}) }))
      : Array.isArray(modelsData.models) ? modelsData.models : [])
    : [];
  for (const m of rawModels) {
    if (!m || typeof m !== "object") continue;
    const id = cleanText(m.id || m.modelId || m.model || "", 120);
    if (!id || /^MODEL_PLACEHOLDER_/i.test(id)) continue;
    const qi = m.quotaInfo || m.quota_info || null;
    const frac = qi != null ? Number(qi.remainingFraction ?? qi.remaining_fraction) : NaN;
    const remainingPercent = Number.isFinite(frac) ? Math.round(Math.max(0, Math.min(1, frac)) * 1000) / 10 : null;
    const resetsAtIso = qi ? validResetIso(qi.resetTime || qi.reset_time) : null;
    models.push({
      id,
      name: cleanText(m.displayName || m.display_name || m.name || id, 120),
      remainingPercent,
      resetsAtIso,
      reached: remainingPercent != null && remainingPercent <= 0,
    });
  }

  // When retrieveUserQuotaSummary didn't return grouped buckets, synthesize compact
  // Gemini / Claude & GPT group windows from fetchAvailableModels quotaInfo.
  if (!windows.length && models.length) {
    const withQuota = models.filter(m => m.remainingPercent != null);
    if (withQuota.length) {
      const groups = [
        { key: "gemini", name: "Gemini Models", match: (id) => /gemini/i.test(id) },
        { key: "3p", name: "Claude & GPT", match: (id) => /claude|gpt|opus|sonnet/i.test(id) },
      ];
      for (const grp of groups) {
        const matched = withQuota.filter(m => grp.match(m.id));
        if (!matched.length) continue;
        // Use the lowest remaining fraction in the family as conservative indicator.
        matched.sort((a, b) => a.remainingPercent - b.remainingPercent);
        const rep = matched[0];
        windows.push(makeWindow({
          id: `antigravity:${grp.key}:current`,
          name: grp.name,
          kind: "primary",
          remainingPercent: rep.remainingPercent,
          usedPercent: Math.round((100 - rep.remainingPercent) * 10) / 10,
          resetsAtIso: rep.resetsAtIso,
          reached: rep.remainingPercent <= 0,
          description: matched.map(x => `${x.name}: ${x.remainingPercent}%`).slice(0, 6).join(" · "),
        }));
      }
      if (!windows.length) {
        for (const m of withQuota.slice(0, 6)) {
          windows.push(makeWindow({
            id: `antigravity:model:${m.id}`,
            name: m.name,
            kind: "primary",
            remainingPercent: m.remainingPercent,
            usedPercent: Math.round((100 - m.remainingPercent) * 10) / 10,
            resetsAtIso: m.resetsAtIso,
            reached: m.remainingPercent <= 0,
          }));
        }
      }
    }
  }

  const plan = detectTier(loadData, tierId, tierName, summaryData, modelsData);
  return {
    engine: "antigravity",
    source: "oauth",
    available: windows.length > 0 || models.length > 0,
    auth: "google",
    plan: plan?.tier || null,
    planLabel: plan?.tierLabel || null,
    windows,
    models: models.slice(0, 32),
    products: [],
    resetCredits: null,
    usage: null,
    error: (windows.length || models.length) ? null : { code: "NO_ANTIGRAVITY_QUOTA", message: "未返回配额信息" },
    fetchedAt: new Date().toISOString(),
  };
}

function buildOpenBrowserInvocation(url, platform = process.platform) {
  if (typeof url !== "string") return null;
  const trimmed = url.trim();
  if (!trimmed || /[\x00-\x1f\x7f"'\s]/.test(trimmed)) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  const safeUrl = parsed.href;
  if (platform === "win32") {
    // Use rundll32 url.dll,FileProtocolHandler instead of `cmd.exe /c start "" <url>`.
    // Passing an unquoted URL containing `&` (e.g. OAuth query params) through cmd.exe
    // truncates everything after the first `&` and executes query keys as commands.
    return { command: "rundll32.exe", args: ["url.dll,FileProtocolHandler", safeUrl] };
  }
  if (platform === "darwin") return { command: "open", args: [safeUrl] };
  return { command: "xdg-open", args: [safeUrl] };
}

function openExternalBrowser(url) {
  const spec = buildOpenBrowserInvocation(url, process.platform);
  if (!spec) return false;
  try {
    const child = spawn(spec.command, spec.args, { windowsHide: true, detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch (_) {
    return false;
  }
}

// Runs `agy` via spawn and settles on `exit` + a short stdio drain grace period rather
// than waiting indefinitely for `close`. On Windows, `agy login` launches the browser
// via rundll32/ShellExecute (or spawns background helpers) which can inherit stdout/stderr
// pipe handles; execFile waits for `close` and hangs until timeout even after the browser
// shows "Sign-in complete" and `agy.exe` has already exited with status 0.
function runAgyProcess({
  cmd,
  args = [],
  env = process.env,
  timeoutMs = 15000,
  signal = null,
  maxBuffer = 2 * 1024 * 1024,
  exitDrainMs = 250,
} = {}) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let overflowed = false;
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let exitInfo = null;
    let timeoutTimer = null;
    let drainTimer = null;
    let killFallbackTimer = null;
    let child;

    const cleanup = () => {
      if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
      if (drainTimer) { clearTimeout(drainTimer); drainTimer = null; }
      if (killFallbackTimer) { clearTimeout(killFallbackTimer); killFallbackTimer = null; }
      signal?.removeEventListener("abort", onAbort);
    };

    const detachStreams = () => {
      for (const stream of [child?.stdout, child?.stderr]) {
        if (!stream) continue;
        stream.removeAllListeners("data");
        stream.on("error", () => {});
        try { stream.destroy(); } catch (_) {}
      }
    };

    const settleFromOutcome = (spawnErr = null) => {
      if (settled) return;
      settled = true;
      cleanup();
      detachStreams();
      const code = exitInfo ? exitInfo.code : null;
      const sig = exitInfo ? exitInfo.signal : null;
      if (!spawnErr && !timedOut && !aborted && !overflowed && code === 0 && !sig) {
        resolve({ stdout, stderr, exitCode: 0 });
        return;
      }
      const rawMsg = spawnErr?.message
        || (overflowed ? "agy stdout/stderr maxBuffer length exceeded" : "")
        || (timedOut ? `agy 命令超时（${timeoutMs}ms）` : "")
        || (aborted ? "agy 命令已取消" : "")
        || (stderr || stdout || `agy 命令失败（exit=${code ?? "unknown"}）`);
      const err = new Error(redactString(String(rawMsg).trim()));
      err.code = spawnErr?.code
        || (timedOut ? "ETIMEDOUT" : overflowed ? "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" : aborted ? "ABORT_ERR" : (code != null ? code : "AGY_FAILED"));
      err.killed = Boolean(timedOut || aborted || overflowed || sig);
      err.signal = sig || null;
      err.stdout = stdout;
      err.stderr = stderr;
      reject(err);
    };

    const terminate = () => {
      try { child?.kill(); } catch (_) {}
      if (!killFallbackTimer) {
        killFallbackTimer = setTimeout(() => {
          killFallbackTimer = null;
          settleFromOutcome();
        }, Math.max(500, Math.min(3000, exitDrainMs * 6)));
        if (typeof killFallbackTimer.unref === "function") killFallbackTimer.unref();
      }
    };

    const onAbort = () => {
      aborted = true;
      terminate();
    };

    try {
      child = spawn(cmd, args, {
        env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      settleFromOutcome(err);
      return;
    }

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timeoutTimer = null;
        timedOut = true;
        terminate();
      }, timeoutMs);
      if (typeof timeoutTimer.unref === "function") timeoutTimer.unref();
    }

    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
    }

    const onChunk = (which) => (chunk) => {
      if (settled || overflowed) return;
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const len = Buffer.byteLength(text, "utf8");
      if (which === "stdout") {
        stdoutBytes += len;
        if (stdoutBytes > maxBuffer) { overflowed = true; terminate(); return; }
        stdout += text;
      } else {
        stderrBytes += len;
        if (stderrBytes > maxBuffer) { overflowed = true; terminate(); return; }
        stderr += text;
      }
    };

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", onChunk("stdout"));
    child.stderr?.on("data", onChunk("stderr"));
    child.once("error", (err) => settleFromOutcome(err));
    child.once("exit", (code, sig) => {
      exitInfo = { code, signal: sig };
      if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
      if (settled) return;
      if (!drainTimer) {
        drainTimer = setTimeout(() => {
          drainTimer = null;
          settleFromOutcome();
        }, Math.max(0, Number.isFinite(exitDrainMs) ? exitDrainMs : 250));
        if (typeof drainTimer.unref === "function") drainTimer.unref();
      }
    });
    child.once("close", (code, sig) => {
      if (!exitInfo) exitInfo = { code, signal: sig };
      settleFromOutcome();
    });
  });
}

function oauthHtmlPage(ok, title, detail) {
  const esc = (s) => String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]));
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;background:#141416;color:#f4f4f5;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
.card{background:#1e1e22;border:1px solid #303036;border-radius:14px;padding:28px 32px;max-width:440px;text-align:center;box-shadow:0 16px 40px rgba(0,0,0,.35)}
.badge{display:inline-flex;width:44px;height:44px;border-radius:50%;align-items:center;justify-content:center;font-size:22px;margin-bottom:14px;background:${ok ? "rgba(34,197,94,.16);color:#4ade80" : "rgba(239,68,68,.16);color:#f87171"}}
h1{font-size:18px;margin:0 0 8px}p{font-size:13px;color:#a1a1aa;margin:0;line-height:1.6}</style></head>
<body><div class="card"><div class="badge">${ok ? "✓" : "!"}</div><h1>${esc(title)}</h1><p>${esc(detail)}</p></div></body></html>`;
}

function createAntigravityAccounts(options = {}) {
  if (typeof options.dataDir !== "string" || !options.dataDir) {
    throw fail(503, "antigravity_accounts_data_dir_missing");
  }
  const root = path.resolve(options.dataDir);
  const metadataFile = path.join(root, "accounts.json");
  const platform = options.platform || process.platform;
  const vault = options.vault || (platform === "win32" || platform === "darwin"
    ? createProtectedVault({ directory: path.join(root, "credentials"), platform, keychain: options.keychain })
    : createMemoryVault());
  const httpRequest = options.httpRequest || requestViaSystemProxy;
  const keyring = options.keyring || winKeyring;
  const resolveAgyCommand = typeof options.resolveAgyCommand === "function"
    ? options.resolveAgyCommand
    : () => {
      const { discoverHarnessCommand } = require("./harnesses");
      return discoverHarnessCommand("antigravity");
    };
  const runAgy = options.runAgy || (async (args, timeoutMs = 15000, signal) => {
    const cmd = resolveAgyCommand();
    if (!cmd) throw fail(503, "未检测到 Antigravity CLI（agy）", "NOT_INSTALLED");
    const env = await withSystemProxyEnvAsync(process.env);
    return runAgyProcess({ cmd, args, env, timeoutMs, signal });
  });
  let oauthExperimentalResolver = typeof options.isOAuthExperimentalEnabled === "function"
    ? options.isOAuthExperimentalEnabled
    : null;
  function isOAuthExperimentalEnabled(opts) {
    if (opts && typeof opts.oauthExperimentalEnabled === "boolean") return opts.oauthExperimentalEnabled;
    if (typeof oauthExperimentalResolver === "function") return Boolean(oauthExperimentalResolver());
    return options.oauthExperimentalEnabled === true;
  }
  function setOAuthExperimentalResolver(fn) {
    oauthExperimentalResolver = typeof fn === "function" ? fn : null;
  }
  function assertOAuthExperimentalEnabled(opts) {
    if (!isOAuthExperimentalEnabled(opts)) throw oauthExperimentalDisabledError();
  }
  const cli = createCliBinding({ runAgy, keyring });
  let cliOperation = null;
  let cliGeneration = 0;
  const openBrowser = options.openBrowser || openExternalBrowser;
  const oauthClientId = options.oauthClientId || process.env.ANTIGRAVITY_OAUTH_CLIENT_ID || DEFAULT_OAUTH_CLIENT_ID;
  const resolveOAuthClientSecret = () => {
    const explicit = typeof options.oauthClientSecret === "string" ? options.oauthClientSecret.trim() : "";
    if (explicit) return explicit;
    const fromEnv = typeof process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET === "string"
      ? process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET.trim()
      : "";
    return fromEnv || DEFAULT_OAUTH_CLIENT_SECRET;
  };
  const assertOAuthClientSecret = () => {
    const secret = resolveOAuthClientSecret();
    if (!secret) throw fail(400, OAUTH_CLIENT_SECRET_MISSING_MESSAGE, OAUTH_CLIENT_SECRET_MISSING_CODE);
    return secret;
  };
  const oauthScopes = Array.isArray(options.oauthScopes) && options.oauthScopes.length ? options.oauthScopes : DEFAULT_OAUTH_SCOPES;
  const nowFn = typeof options.now === "function" ? options.now : Date.now;

  let state = { version: 1, activeAccountId: null, accounts: [] };
  let tail = Promise.resolve();
  let closed = false;
  const oauthFlows = new Map();
  const refreshInFlight = new Map();

  function loadState() {
    if (!fs.existsSync(metadataFile)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(metadataFile, "utf8"));
      if (parsed && parsed.version === 1 && Array.isArray(parsed.accounts)) {
        state = {
          version: 1,
          activeAccountId: typeof parsed.activeAccountId === "string" ? parsed.activeAccountId : null,
          accounts: parsed.accounts.filter(a => a && typeof a === "object" && typeof a.id === "string" && ACCOUNT_ID_RE.test(a.id)),
        };
      }
    } catch (_) {
      // Keep empty in-memory state if file is unreadable; do not crash startup.
    }
  }
  loadState();
  const avatars = createAvatarCache({ root, httpRequest, now: nowFn, findAccount });

  function saveState(next = state) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    atomicJson(metadataFile, next);
    state = next;
  }

  function serialize(fn) {
    if (closed) return Promise.reject(fail(409, "账号服务已关闭", "ACCOUNTS_CLOSED"));
    const next = tail.then(fn, fn);
    tail = next.catch(() => {});
    return next;
  }

  async function readSecret(id) {
    const raw = await vault.get(id);
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  async function writeSecret(id, data) {
    await vault.set(id, JSON.stringify(data || {}));
  }

  function publicAccount(acc, activeId) {
    const picture = profilePicture(acc.picture);
    const auto = detectTier(acc.tier, acc.tierLabel, acc.quota);
    const manual = detectTier(acc.tierOverride);
    const plan = manual || auto;
    const cliReady = Boolean(acc.email && acc.hasCliSnapshot && !acc.cliBindingInvalid);
    return {
      id: acc.id,
      email: acc.email || "",
      name: acc.name || "",
      picture,
      avatarUrl: picture ? "/api/antigravity/accounts/" + encodeURIComponent(acc.id) + "/avatar" : null,
      label: acc.label || "",
      source: acc.source || "oauth",
      projectId: acc.projectId || null,
      tier: plan?.tier || null,
      tierLabel: plan?.tierLabel || null,
      tierSource: manual ? "manual" : auto ? "auto" : null,
      tierOverride: manual,
      cliReady,
      status: acc.status || "unknown",
      statusMessage: acc.statusMessage || null,
      hasRefreshToken: Boolean(acc.hasRefreshToken),
      hasCliSnapshot: Boolean(acc.hasCliSnapshot),
      isActive: acc.id === activeId,
      quota: acc.quota ? { ...acc.quota, plan: plan?.tier || null, planLabel: plan?.tierLabel || null } : null,
      createdAt: acc.createdAt || null,
      updatedAt: acc.updatedAt || null,
      lastUsedAt: acc.lastUsedAt || null,
      lastCheckedAt: acc.lastCheckedAt || null,
    };
  }

  function findAccount(id) {
    if (typeof id !== "string" || !ACCOUNT_ID_RE.test(id)) throw fail(400, "账号 ID 无效", "INVALID_ACCOUNT_ID");
    const acc = state.accounts.find(a => a.id === id);
    if (!acc) throw fail(404, "未找到该 Antigravity 账号", "ACCOUNT_NOT_FOUND");
    return acc;
  }

  const detectActiveCliEmail = cli.detect;

  async function listAccounts(opts = {}) {
    let activeCli = null;
    if (opts.detectCli && !cliOperation) {
      const generation = cliGeneration;
      const result = await detectActiveCliEmail();
      await serialize(() => {
        if (cliOperation || generation !== cliGeneration) return;
        activeCli = result;
        if (result.unavailable) return;
        const matched = result.signedIn && state.accounts.find(a => normalizeEmail(a.email) === result.email);
        const activeAccountId = matched?.id || null;
        if (state.activeAccountId !== activeAccountId) saveState({ ...state, activeAccountId });
      });
    }
    const activeId = state.activeAccountId;
    return {
      activeAccountId: activeId,
      activeCli,
      storage: vault.storage,
      oauthExperimentalEnabled: isOAuthExperimentalEnabled(opts),
      accounts: state.accounts.map(a => publicAccount(a, activeId)),
    };
  }

  async function exchangeToken(params) {
    const secret = assertOAuthClientSecret();
    const form = new URLSearchParams({
      client_id: oauthClientId,
      client_secret: secret,
      ...params,
    });
    const res = await httpRequest({
      url: GOOGLE_TOKEN_URL,
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
      timeoutMs: 15000,
      retries: 1,
    });
    if (!res || res.status >= 400 || !res.data || !res.data.access_token) {
      const errCode = res?.data?.error || `HTTP_${res?.status || 0}`;
      const errDesc = res?.data?.error_description || res?.text || "Google OAuth 令牌请求失败";
      const err = fail(res?.status === 400 || res?.status === 401 ? 401 : 502, `OAuth 令牌刷新失败（${errCode}）：${redactString(String(errDesc)).slice(0, 200)}`, errCode === "invalid_grant" ? "AUTH_EXPIRED" : "OAUTH_FAILED");
      err.oauthError = errCode;
      throw err;
    }
    const expiresIn = Number(res.data.expires_in) || 3500;
    return {
      accessToken: String(res.data.access_token),
      refreshToken: typeof res.data.refresh_token === "string" && res.data.refresh_token.trim() ? res.data.refresh_token.trim() : null,
      idToken: typeof res.data.id_token === "string" ? res.data.id_token : null,
      tokenType: String(res.data.token_type || "Bearer"),
      expiryMs: nowFn() + expiresIn * 1000,
    };
  }

  async function fetchGoogleUserInfo(accessToken) {
    const res = await httpRequest({
      url: GOOGLE_USERINFO_URL,
      method: "GET",
      headers: { Authorization: `Bearer ${accessToken}` },
      timeoutMs: 12000,
    });
    if (res?.status !== 200 || !res.data) return null;
    return {
      email: normalizeEmail(res.data.email),
      name: cleanText(res.data.name || res.data.given_name || "", 120),
      // Missing profile fields must not evict a previously usable photo.
      picture: res.data.picture === null || res.data.picture === "" ? null : profilePicture(res.data.picture) || undefined,
    };
  }

  async function postCloudCode(methodPath, accessToken, payload) {
    let lastErr = null;
    for (const base of CLOUDCODE_ENDPOINTS) {
      try {
        const res = await httpRequest({
          url: `${base}/v1internal:${methodPath}`,
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
            "User-Agent": "antigravity/1.6.0 (Huixin)",
          },
          body: JSON.stringify(payload || {}),
          timeoutMs: 15000,
          retries: 1,
        });
        if (res.status >= 200 && res.status < 300) return res;
        if (res.status === 401 || res.status === 403 || res.status === 429) return res;
        lastErr = fail(502, `Cloud Code ${methodPath} 返回 HTTP ${res.status}`, "CLOUDCODE_FAILED");
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || fail(502, `Cloud Code ${methodPath} 请求失败`, "CLOUDCODE_FAILED");
  }

  async function ensureFreshAccessToken(id) {
    const secret = await readSecret(id);
    if (secret.accessToken && Number.isFinite(secret.tokenExpiryMs) && secret.tokenExpiryMs - nowFn() > 120_000) {
      return { accessToken: secret.accessToken, refreshToken: secret.refreshToken || null, idToken: secret.idToken || null, tokenType: "Bearer", expiryMs: secret.tokenExpiryMs };
    }
    if (!secret.refreshToken) {
      throw fail(400, "该账号未保存 Refresh Token，无法直接刷新 OAuth 令牌", "NO_REFRESH_TOKEN");
    }
    const fresh = await exchangeToken({
      grant_type: "refresh_token",
      refresh_token: secret.refreshToken,
    });
    return serialize(async () => {
      // A login may have captured a new CLI profile while OAuth was in flight.
      findAccount(id);
      const current = await readSecret(id);
      if (current.refreshToken !== secret.refreshToken) throw fail(409, "账号授权已更新，请重新刷新", "ACCOUNT_CHANGED");
      const nextSecret = {
        ...current,
        accessToken: fresh.accessToken,
        tokenExpiryMs: fresh.expiryMs,
        ...(fresh.refreshToken ? { refreshToken: fresh.refreshToken } : {}),
        ...(fresh.idToken ? { idToken: fresh.idToken } : {}),
      };
      await writeSecret(id, nextSecret);
      return { ...fresh, refreshToken: nextSecret.refreshToken };
    });
  }

  async function upsertAccount({ email, name, picture, label, source, refreshToken, accessToken, tokenExpiryMs, idToken, projectId, cliKeyring, setActive, expectedId, cliUsage, check }) {
    return serialize(async () => {
      check?.();
      const cleanEmail = normalizeEmail(email);
      const rtFp = refreshToken ? tokenFingerprint(refreshToken) : null;
      let existing = null;
      if (cleanEmail) {
        existing = state.accounts.find(a => a.email && a.email.toLowerCase() === cleanEmail);
      }
      if (!existing && rtFp) {
        existing = state.accounts.find(a => a.rtFingerprint && a.rtFingerprint === rtFp);
      }
      if (expectedId && existing?.id !== expectedId) throw fail(409, "绑定目标已变化，请重新选择账号。", "ACCOUNT_CHANGED");
      const isNew = !existing;
      if (isNew && state.accounts.length >= MAX_ACCOUNTS) {
        throw fail(400, `最多支持保存 ${MAX_ACCOUNTS} 个 Antigravity 账号`, "ACCOUNT_LIMIT_REACHED");
      }
      const ts = nowIso(nowFn);
      const id = existing ? existing.id : newAccountId();
      const prevSecret = existing ? await readSecret(id) : {};
      if (cliKeyring && prevSecret.refreshToken) refreshToken = null;
      const nextSecret = {
        ...prevSecret,
        ...(refreshToken && refreshToken !== prevSecret.refreshToken
          ? { accessToken: null, tokenExpiryMs: null, idToken: null } : {}),
        ...(refreshToken ? { refreshToken } : {}),
        ...(accessToken ? { accessToken } : {}),
        ...(Number.isFinite(tokenExpiryMs) ? { tokenExpiryMs } : {}),
        ...(idToken ? { idToken } : {}),
        ...(cliKeyring ? { cliKeyring } : {}),
      };
      const rec = existing ? { ...existing } : {
        id,
        email: cleanEmail,
        name: "",
        picture: null,
        label: "",
        source: source || "oauth",
        projectId: null,
        tier: null,
        tierLabel: null,
        status: "unknown",
        statusMessage: null,
        hasRefreshToken: false,
        hasCliSnapshot: false,
        rtFingerprint: null,
        quota: null,
        createdAt: ts,
        updatedAt: ts,
        lastUsedAt: null,
        lastCheckedAt: null,
      };
      if (cleanEmail) rec.email = cleanEmail;
      if (name) rec.name = cleanText(name, 120);
      if (picture || (picture === null && source === "oauth" && cleanEmail)) rec.picture = profilePicture(picture);
      if (label) rec.label = cleanText(label, 80);
      if (projectId) rec.projectId = cleanText(projectId, 120);
      if (source && isNew) rec.source = source;
      if (cliUsage) {
        const plan = detectTier(cliUsage, rec.tier, rec.tierLabel);
        if (plan) Object.assign(rec, plan);
        if (cliUsage.available) {
          rec.quota = { ...cliUsage, plan: rec.tier, planLabel: rec.tierLabel, models: rec.quota?.models || [] };
          rec.lastCheckedAt = ts;
          rec.status = "ok";
          rec.statusMessage = null;
        }
      }
      rec.hasRefreshToken = Boolean(nextSecret.refreshToken);
      rec.hasCliSnapshot = Boolean(nextSecret.cliKeyring && nextSecret.cliKeyring.blobBase64);
      if (cliKeyring) delete rec.cliBindingInvalid;
      if (nextSecret.refreshToken) rec.rtFingerprint = tokenFingerprint(nextSecret.refreshToken);
      rec.updatedAt = ts;
      if (setActive) rec.lastUsedAt = ts;
      const accounts = isNew ? [...state.accounts, rec] : state.accounts.map(a => a.id === id ? rec : a);
      await writeSecret(id, nextSecret);
      try {
        check?.();
        saveState({ ...state, accounts, activeAccountId: setActive ? id : state.activeAccountId });
      } catch (err) {
        if (isNew) await vault.remove(id);
        else await writeSecret(id, prevSecret);
        throw err;
      }
      if (existing?.picture && rec.picture !== existing.picture) await avatars.invalidate(id, existing.picture);
      return { account: publicAccount(rec, state.activeAccountId), isNew, id: rec.id };
    });
  }

  // Useful after a CLI-only login: no desktop OAuth token is needed for usage.
  // A missing or unsupported usage command must not undo a verified login.
  async function readCliUsage(email, verified, signal) {
    try {
      const result = await runAgy(["usage", "--json"], signal ? 5000 : 15000, signal);
      const raw = JSON.parse(String(result.stdout || "").trim());
      const quota = normalizeAntigravityQuota(raw);
      if (quota.emailConflict || (quota.email && quota.email !== normalizeEmail(email))) return { conflict: true };
      if (!quota.email && !verified) return null;
      const data = raw.command?.data || raw;
      const profile = data.account || data.user || data.accountInfo || data.account_info;
      const picture = quota.email && profilePicture(profile?.picture || profile?.photoUrl || profile?.photo_url);
      // Some CLI versions return the account profile even when no usage
      // windows are available. Keep the photo without claiming a quota.
      if (!quota.available && !quota.plan) return picture ? { picture } : null;
      return { quota, picture };
    } catch {
      return null;
    }
  }

  async function refreshAccountQuota(id, opts = {}) {
    if (refreshInFlight.has(id)) return refreshInFlight.get(id);
    const work = (async () => {
      const acc = findAccount(id);
      const ts = nowIso(nowFn);
      let tokenInfo = null;
      let status = "ok";
      let statusMessage = null;
      let detected = null;
      let projectId = acc.projectId || null;
      let email = acc.email || "";
      let name = acc.name || "";
      let picture;
      let quota = null;

      const oauthEnabled = isOAuthExperimentalEnabled(opts);

      if (oauthEnabled && acc.hasRefreshToken) {
        try {
          tokenInfo = await ensureFreshAccessToken(id);
        } catch (err) {
          status = err.code === "AUTH_EXPIRED" || err.statusCode === 401 ? "auth_expired" : "error";
          statusMessage = redactString(String(err.message || err)).slice(0, 260);
        }
      }

      if (tokenInfo) {
        if (!email || !name || opts.refreshProfile) {
          let profile;
          try {
            profile = await fetchGoogleUserInfo(tokenInfo.accessToken);
          } catch { /* Quota can still be queried without the optional profile. */ }
          if (profile) {
            if (profile.email && email && profile.email !== normalizeEmail(email)) {
              throw fail(409, "授权账号与记录的邮箱不一致，请重新授权。", "ACCOUNT_EMAIL_MISMATCH");
            }
            if (profile.email) email = profile.email;
            if (profile.name) name = profile.name;
            if (profile.email && profile.picture !== undefined) picture = profile.picture;
          }
        }

        let loadRes = null;
        try {
          loadRes = await postCloudCode("loadCodeAssist", tokenInfo.accessToken, {
            metadata: { ideType: "ANTIGRAVITY", platform: platformTag() },
          });
        } catch (err) {
          status = "error";
          statusMessage = redactString(String(err.message || err)).slice(0, 260);
        }

        if (loadRes) {
          if (loadRes.status === 401) {
            status = "auth_expired";
            statusMessage = "Google OAuth 令牌已过期或被撤销，请重新授权登录";
          } else if (loadRes.status === 403) {
            status = "forbidden";
            const msg = loadRes.data?.error?.message || "账号无权访问 Antigravity 服务（403）";
            statusMessage = redactString(String(msg)).slice(0, 260);
          } else if (loadRes.status === 429) {
            status = "rate_limited";
            statusMessage = "账号触发限流（429），请稍后再试";
          } else if (loadRes.data && typeof loadRes.data === "object") {
            const ld = loadRes.data;
            const proj = ld.cloudaicompanionProject;
            if (typeof proj === "string" && proj.trim()) projectId = proj.trim();
            else if (proj && typeof proj === "object" && typeof proj.id === "string" && proj.id.trim()) projectId = proj.id.trim();
            const tierObj = ld.paidTier || ld.currentTier || null;
            detected = detectTier(ld);
            if (!detected && !tierObj && Array.isArray(ld.allowedTiers)) {
              const defTier = ld.allowedTiers.find(t => t && typeof t === "object" && t.isDefault === true);
              if (defTier) detected = detectTier({ currentTier: defTier });
            }
            if (Array.isArray(ld.ineligibleTiers) && ld.ineligibleTiers.length && !tierObj) {
              const reason = ld.ineligibleTiers[0];
              status = /VALIDATION/i.test(String(reason?.reasonCode || "")) ? "validation_required" : "forbidden";
              statusMessage = redactString(String(reason?.reasonMessage || reason?.reasonCode || "账号暂不符合资格")).slice(0, 260);
            }
          }
        }

        if (status === "ok") {
          const reqPayload = projectId ? { project: projectId } : {};
          const [summaryRes, modelsRes] = await Promise.all([
            postCloudCode("retrieveUserQuotaSummary", tokenInfo.accessToken, reqPayload).catch(() => null),
            postCloudCode("fetchAvailableModels", tokenInfo.accessToken, reqPayload).catch(() => null),
          ]);
          const summaryData = summaryRes && summaryRes.status >= 200 && summaryRes.status < 300 ? summaryRes.data : null;
          const modelsData = modelsRes && modelsRes.status >= 200 && modelsRes.status < 300 ? modelsRes.data : null;
          quota = normalizeCloudCodeQuota({ summaryData, modelsData, loadData: loadRes?.data });
          detected = detectTier(quota) || detected;
          if (summaryRes?.status === 429 || modelsRes?.status === 429) {
            status = "rate_limited";
            statusMessage = "查询配额触发限流（429）";
          } else if (quota.windows.length && quota.windows.every(w => w.reached)) {
            status = "rate_limited";
            statusMessage = "所有配额窗口已用尽，等待重置";
          }
        }
      }

      let isActiveCliTarget = id === state.activeAccountId;
      if (!isActiveCliTarget && !state.activeAccountId && !cliOperation && acc.email && acc.hasCliSnapshot && !acc.cliBindingInvalid) {
        try {
          const detectedCli = await detectActiveCliEmail();
          if (detectedCli?.signedIn && detectedCli.email === normalizeEmail(acc.email)) {
            isActiveCliTarget = true;
            await serialize(() => {
              if (!cliOperation && !state.activeAccountId) saveState({ ...state, activeAccountId: id });
            });
          }
        } catch (_) {}
      }
      if (!oauthEnabled && !isActiveCliTarget) {
        return serialize(() => publicAccount(findAccount(id), state.activeAccountId));
      }
      if ((!quota?.windows?.length || !detected || detected.tierLabel === "Google AI Ultra") &&
          isActiveCliTarget && !cliOperation) {
        const generation = cliGeneration;
        const usage = await readCliUsage(email, acc.hasCliSnapshot && !acc.cliBindingInvalid);
        const stillActive = generation === cliGeneration && id === state.activeAccountId;
        if (stillActive && picture === undefined && usage?.picture) picture = usage.picture;
        if (stillActive && usage?.quota) {
          detected = detectTier(detected, usage.quota);
          if (!quota?.windows?.length && usage.quota.available) {
            quota = { ...usage.quota, models: quota?.models || [] };
            status = "ok";
            statusMessage = null;
          }
        } else if (!quota?.available && status === "ok") {
          status = "error";
          statusMessage = "暂时无法核实当前账号的 CLI 配额，请稍后刷新。";
        }
      }

      return serialize(async () => {
        const cur = { ...findAccount(id) };
        if (cur.rtFingerprint !== acc.rtFingerprint || cur.email !== acc.email) {
          throw fail(409, "账号授权已更新，请重新刷新。", "ACCOUNT_CHANGED");
        }
        if (email) cur.email = email;
        if (name) cur.name = name;
        const previousPicture = cur.picture;
        if (picture !== undefined && previousPicture === acc.picture) cur.picture = picture;
        if (projectId) cur.projectId = projectId;
        if (detected) Object.assign(cur, detected);
        cur.status = status;
        cur.statusMessage = statusMessage;
        if (quota) cur.quota = { ...quota, plan: cur.tier || null, planLabel: cur.tierLabel || null };
        cur.lastCheckedAt = ts;
        cur.updatedAt = ts;
        saveState({ ...state, accounts: state.accounts.map(a => a.id === id ? cur : a) });
        if (previousPicture && previousPicture !== cur.picture) await avatars.invalidate(id, previousPicture);
        return publicAccount(cur, state.activeAccountId);
      });
    })().finally(() => {
      refreshInFlight.delete(id);
    });
    refreshInFlight.set(id, work);
    return work;
  }

  async function refreshAllQuotas(opts = {}) {
    const ids = state.accounts.map(a => a.id);
    const concurrency = Math.max(1, Math.min(4, Number(opts.concurrency) || 2));
    const results = [];
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, ids.length) }, async () => {
      while (cursor < ids.length) {
        const id = ids[cursor++];
        try {
          results.push(await refreshAccountQuota(id, opts));
        } catch (err) {
          results.push({ id, error: redactString(String(err.message || err)).slice(0, 200) });
        }
      }
    });
    await Promise.all(workers);
    return {
      activeAccountId: state.activeAccountId,
      refreshed: results.length,
      accounts: state.accounts.map(a => publicAccount(a, state.activeAccountId)),
    };
  }

  async function completeOAuthCode(flow, code) {
    if (flow.status !== "pending") return flow;
    if (!isOAuthExperimentalEnabled(oauthExperimentalResolver ? undefined : flow.oauthOpts)) {
      flow.status = "cancelled";
      flow.error = OAUTH_EXPERIMENTAL_DISABLED_MESSAGE;
      closeOAuthFlowServer(flow);
      return flow;
    }
    flow.status = "exchanging";
    try {
      const token = await exchangeToken({
        grant_type: "authorization_code",
        code: String(code).trim(),
        redirect_uri: flow.redirectUri,
      });
      if (!token.refreshToken) {
        throw fail(400, "Google 未返回 Refresh Token（请确保在授权页勾选全部权限，或移除旧授权后重试）", "NO_REFRESH_TOKEN");
      }
      const profile = await fetchGoogleUserInfo(token.accessToken);
      const saved = await upsertAccount({
        email: profile?.email || "",
        name: profile?.name || "",
        picture: profile?.picture,
        label: flow.label || "",
        source: "oauth",
        refreshToken: token.refreshToken,
        accessToken: token.accessToken,
        tokenExpiryMs: token.expiryMs,
        idToken: token.idToken,
        setActive: false,
      });
      let refreshed = saved.account;
      try {
        refreshed = await refreshAccountQuota(saved.id, { refreshProfile: true, oauthExperimentalEnabled: true });
      } catch (_) {}
      flow.status = "completed";
      flow.account = refreshed;
      flow.error = null;
      return flow;
    } catch (err) {
      flow.status = "failed";
      flow.error = redactString(String(err.message || err)).slice(0, 300);
      return flow;
    } finally {
      closeOAuthFlowServer(flow);
    }
  }

  function closeOAuthFlowServer(flow) {
    if (!flow) return;
    if (flow.timer) { clearTimeout(flow.timer); flow.timer = null; }
    if (flow.server) {
      try { flow.server.close(); } catch (_) {}
      try { flow.server.closeIdleConnections?.(); } catch (_) {}
      flow.server = null;
    }
    if (flow.serverV6) {
      try { flow.serverV6.close(); } catch (_) {}
      try { flow.serverV6.closeIdleConnections?.(); } catch (_) {}
      flow.serverV6 = null;
    }
  }

  function cancelAllOAuthFlows(reason = "已关闭实验性 Google OAuth 功能，授权流程已中止") {
    let cancelled = 0;
    for (const flow of oauthFlows.values()) {
      if (flow.status === "pending") {
        flow.status = "cancelled";
        flow.error = reason;
        cancelled += 1;
      }
      closeOAuthFlowServer(flow);
    }
    return { ok: true, cancelled };
  }

  async function startOAuthFlow(body = {}, opts = {}) {
    if (closed) throw fail(409, "账号服务已关闭", "ACCOUNTS_CLOSED");
    assertOAuthExperimentalEnabled(opts);
    assertOAuthClientSecret();
    // Cancel stale pending flows over 3 to avoid leaking sockets.
    for (const [fid, f] of oauthFlows.entries()) {
      if (f.expiresAtMs <= nowFn() || (f.status !== "pending" && nowFn() - f.createdAtMs > 120_000)) {
        closeOAuthFlowServer(f);
        oauthFlows.delete(fid);
      }
    }
    const flowId = "agoauth_" + crypto.randomBytes(10).toString("hex");
    const oauthState = crypto.randomBytes(24).toString("hex");
    const label = cleanText(body && body.label, 80);

    const handleCallback = (req, res) => {
      try {
        const u = new URL(req.url || "/", "http://127.0.0.1");
        if (u.pathname !== "/oauth-callback") {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", Connection: "close" });
          res.end("Not Found");
          return;
        }
        const flow = oauthFlows.get(flowId);
        if (!flow || flow.status !== "pending") {
          res.writeHead(409, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
          res.end(oauthHtmlPage(false, "授权会话已结束", "请返回彗心查看状态或重新发起授权。"));
          return;
        }
        const errParam = u.searchParams.get("error");
        const gotState = u.searchParams.get("state");
        const code = u.searchParams.get("code");
        if (errParam) {
          flow.status = "failed";
          flow.error = `Google 授权被取消或拒绝：${redactString(errParam).slice(0, 120)}`;
          closeOAuthFlowServer(flow);
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
          res.end(oauthHtmlPage(false, "授权未完成", flow.error));
          return;
        }
        if (!gotState || gotState !== flow.state) {
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
          res.end(oauthHtmlPage(false, "State 校验失败", "安全校验未通过，请重新发起授权。"));
          return;
        }
        if (!code) {
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
          res.end(oauthHtmlPage(false, "缺少授权码", "回调地址中未包含 code 参数。"));
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
        res.end(oauthHtmlPage(true, "授权成功，正在保存账号", "可以关闭此标签页并返回彗心查看账号额度。"));
        void completeOAuthCode(flow, code);
      } catch (_) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8", Connection: "close" });
        res.end("Internal Error");
      }
    };

    // Windows resolves `localhost` to IPv6 `::1` before IPv4 `127.0.0.1`.
    // Bind both `127.0.0.1` and `::1` on the same ephemeral port (retrying if another
    // local process already holds `[::1]:port`). If IPv6 loopback is unavailable, fall
    // back to an explicit `127.0.0.1` redirect URI so browsers never misroute `localhost`
    // callbacks to an unrelated `[::1]` listener.
    let server = null;
    let serverV6 = null;
    let port = 0;
    const maxAttempts = 3;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const candidateV4 = http.createServer(handleCallback);
      await new Promise((resolve, reject) => {
        candidateV4.once("error", reject);
        candidateV4.listen(0, "127.0.0.1", resolve);
      });
      const candidatePort = candidateV4.address().port;
      let candidateV6 = null;
      let v6Err = null;
      try {
        candidateV6 = http.createServer(handleCallback);
        await new Promise((resolve, reject) => {
          candidateV6.once("error", reject);
          candidateV6.listen({ port: candidatePort, host: "::1", ipv6Only: true }, resolve);
        });
      } catch (err) {
        v6Err = err;
        try { candidateV6?.close(); } catch (_) {}
        candidateV6 = null;
      }
      if (candidateV6) {
        server = candidateV4;
        serverV6 = candidateV6;
        port = candidatePort;
        break;
      }
      const retryableV6 = (v6Err?.code === "EADDRINUSE" || v6Err?.code === "EACCES") && attempt < maxAttempts - 1;
      if (retryableV6) {
        try { candidateV4.close(); } catch (_) {}
        try { candidateV4.closeIdleConnections?.(); } catch (_) {}
        continue;
      }
      server = candidateV4;
      serverV6 = null;
      port = candidatePort;
      break;
    }
    const redirectUri = serverV6
      ? `http://localhost:${port}/oauth-callback`
      : `http://127.0.0.1:${port}/oauth-callback`;
    const authParams = new URLSearchParams({
      client_id: oauthClientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: oauthScopes.join(" "),
      access_type: "offline",
      prompt: "consent select_account",
      state: oauthState,
    });
    const authUrl = `${GOOGLE_AUTH_URL}?${authParams.toString()}`;
    const createdAtMs = nowFn();
    const expiresAtMs = createdAtMs + OAUTH_FLOW_TTL_MS;
    const flow = {
      flowId,
      state: oauthState,
      redirectUri,
      authUrl,
      label,
      status: "pending",
      account: null,
      error: null,
      createdAtMs,
      expiresAtMs,
      oauthOpts: typeof opts?.oauthExperimentalEnabled === "boolean"
        ? { oauthExperimentalEnabled: opts.oauthExperimentalEnabled }
        : null,
      server,
      serverV6,
      timer: setTimeout(() => {
        if (flow.status === "pending") {
          flow.status = "expired";
          flow.error = "授权超时（10 分钟未完成），请重新发起";
        }
        closeOAuthFlowServer(flow);
      }, OAUTH_FLOW_TTL_MS),
    };
    if (typeof flow.timer.unref === "function") flow.timer.unref();
    oauthFlows.set(flowId, flow);

    const browserOpened = body && body.openBrowser === false ? false : openBrowser(authUrl);
    return {
      flowId,
      status: flow.status,
      authUrl,
      redirectUri,
      dualStack: Boolean(serverV6),
      browserOpened: Boolean(browserOpened),
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  function getOAuthFlow(flowId) {
    const flow = oauthFlows.get(String(flowId || ""));
    if (!flow) throw fail(404, "未找到该授权流程或已过期", "OAUTH_FLOW_NOT_FOUND");
    return {
      flowId: flow.flowId,
      status: flow.status,
      authUrl: flow.status === "pending" ? flow.authUrl : null,
      account: flow.account || null,
      error: flow.error || null,
      expiresAt: new Date(flow.expiresAtMs).toISOString(),
    };
  }

  async function completeOAuthFlow({ flowId, codeOrUrl }, opts = {}) {
    assertOAuthExperimentalEnabled(opts);
    const flow = oauthFlows.get(String(flowId || ""));
    if (!flow) throw fail(404, "未找到该授权流程或已过期", "OAUTH_FLOW_NOT_FOUND");
    if (flow.status !== "pending") return getOAuthFlow(flowId);
    const raw = String(codeOrUrl || "").trim();
    if (!raw) throw fail(400, "请粘贴回调链接或授权码", "MISSING_CODE");
    let code = raw;
    if (/^https?:\/\//i.test(raw) || raw.includes("code=")) {
      try {
        const u = new URL(/^https?:\/\//i.test(raw) ? raw : `http://localhost/?${raw.replace(/^\?/, "")}`);
        const gotState = u.searchParams.get("state");
        if (gotState && gotState !== flow.state) {
          throw fail(400, "粘贴链接的 state 与当前授权会话不匹配，请使用本次生成的授权链接", "STATE_MISMATCH");
        }
        code = u.searchParams.get("code") || "";
      } catch (err) {
        if (err.statusCode) throw err;
        throw fail(400, "无法解析回调链接，请完整粘贴浏览器地址栏 URL", "INVALID_CALLBACK_URL");
      }
    }
    if (!code.trim()) throw fail(400, "未在粘贴内容中找到 code 授权码", "MISSING_CODE");
    await completeOAuthCode(flow, code.trim());
    return getOAuthFlow(flowId);
  }

  function cancelOAuthFlow(flowId) {
    const flow = oauthFlows.get(String(flowId || ""));
    if (!flow) return { ok: true, cancelled: false };
    if (flow.status === "pending") {
      flow.status = "cancelled";
      flow.error = "已取消授权";
    }
    closeOAuthFlowServer(flow);
    return { ok: true, cancelled: true };
  }

  async function importAccounts(body = {}, opts = {}) {
    assertOAuthExperimentalEnabled(opts);
    const payload = body && Object.prototype.hasOwnProperty.call(body, "data") ? body.data
      : body && Object.prototype.hasOwnProperty.call(body, "text") ? body.text
        : body && Object.prototype.hasOwnProperty.call(body, "accounts") ? body.accounts
          : body;
    const { entries, errors } = parseRtImportPayload(payload);
    if (!entries.length) {
      throw fail(400, errors[0] || "未解析到有效的 Refresh Token", "IMPORT_EMPTY");
    }
    let imported = 0;
    let updated = 0;
    const touchedIds = [];
    const seenRt = new Set();
    for (const item of entries) {
      const fp = tokenFingerprint(item.refreshToken);
      if (seenRt.has(fp)) continue;
      seenRt.add(fp);
      const res = await upsertAccount({
        email: item.email,
        name: item.name,
        label: item.label,
        projectId: item.projectId,
        source: "rt_import",
        refreshToken: item.refreshToken,
        setActive: false,
      });
      if (res.isNew) imported += 1;
      else updated += 1;
      touchedIds.push(res.id);
    }

    const shouldVerify = body?.verify !== false;
    if (shouldVerify && touchedIds.length) {
      const concurrency = Math.min(3, touchedIds.length);
      let cursor = 0;
      const workers = Array.from({ length: concurrency }, async () => {
        while (cursor < touchedIds.length) {
          const id = touchedIds[cursor++];
          try { await refreshAccountQuota(id, { refreshProfile: true, oauthExperimentalEnabled: true }); } catch (_) {}
        }
      });
      await Promise.all(workers);
    }

    return {
      ok: true,
      imported,
      updated,
      skipped: errors.length,
      errors: errors.slice(0, 20),
      activeAccountId: state.activeAccountId,
      accounts: state.accounts.map(a => publicAccount(a, state.activeAccountId)),
    };
  }

  async function exportAccounts(body = {}, opts = {}) {
    assertOAuthExperimentalEnabled(opts);
    const format = body && body.format === "full" ? "full" : "rt";
    const idSet = Array.isArray(body && body.ids) && body.ids.length ? new Set(body.ids.map(String)) : null;
    const rows = [];
    const skippedNoRt = [];
    for (const acc of state.accounts) {
      if (idSet && !idSet.has(acc.id)) continue;
      const secret = await readSecret(acc.id);
      if (!secret.refreshToken) {
        skippedNoRt.push(acc.email || acc.id);
        continue;
      }
      if (format === "full") {
        rows.push({
          email: acc.email || "",
          name: acc.name || "",
          label: acc.label || "",
          refresh_token: secret.refreshToken,
          project_id: acc.projectId || null,
          tier: acc.tier || null,
          tier_label: acc.tierLabel || null,
          exported_at: nowIso(nowFn),
        });
      } else {
        rows.push({
          email: acc.email || "",
          refresh_token: secret.refreshToken,
          ...(acc.label ? { label: acc.label } : {}),
        });
      }
    }
    return {
      ok: true,
      format,
      count: rows.length,
      skippedNoRt,
      accounts: rows,
      json: JSON.stringify(rows, null, 2),
    };
  }

  function cliBusy() {
    return fail(409, "已有 CLI 登录或切换正在进行，请稍后重试。", "ANTIGRAVITY_SWITCH_BUSY");
  }

  function resultFor(account, method) {
    return {
      ok: true, method, account, verifiedEmail: account.email,
      activeCli: { signedIn: true, email: account.email, detail: "CLI 已登录" },
      activeAccountId: state.activeAccountId,
      accounts: state.accounts.map(a => publicAccount(a, state.activeAccountId)),
    };
  }

  function withCliOperation(hooks, action) {
    if (closed) throw fail(409, "账号服务已关闭", "ACCOUNTS_CLOSED");
    if (cliOperation) throw cliBusy();
    const controller = new AbortController();
    const signal = hooks.signal ? AbortSignal.any([controller.signal, hooks.signal]) : controller.signal;
    const check = () => {
      if (signal.aborted) throw fail(409, "已取消 CLI 登录。", "CLI_LOGIN_CANCELLED");
    };
    cliGeneration++;
    const operation = { controller };
    cliOperation = operation;
    operation.done = Promise.resolve().then(() => {
      check();
      return action(signal, check);
    }).finally(() => {
      cliGeneration++;
      cliOperation = null;
    });
    return operation.done;
  }

  function bindingTarget(body) {
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).some(k => !["accountId", "email", "label"].includes(k))) {
      throw fail(400, "CLI 登录参数无效。", "INVALID_CLI_LOGIN");
    }
    const target = Object.hasOwn(body, "accountId") ? findAccount(body.accountId) : null;
    const email = normalizeEmail(body.email);
    if (Object.hasOwn(body, "email") && (!email || (target && email !== normalizeEmail(target.email)))) {
      throw fail(400, "请核对需要绑定的账号。", "INVALID_CLI_LOGIN");
    }
    if (target && !normalizeEmail(target.email)) throw fail(409, "请先核实账号邮箱。", "CLI_ACCOUNT_UNVERIFIED");
    return { id: target?.id, email: normalizeEmail(target?.email) || email, label: cleanText(body.label, 80) };
  }

  function selectProfile(profiles, before, expected) {
    const available = profiles.filter(Boolean);
    if (available.length === 1) return available[0];
    if (!available.length) return null;
    if (before) {
      const changed = profiles.filter((p, i) => p && !cli.same(p, before[i]));
      if (changed.length === 1) return changed[0];
      if (changed.length > 1) {
        const unified = changed.find(p => p.targetName === KEYRING_TARGETS[0]);
        if (unified) return unified;
      }
    }
    const matched = expected && available.find(p => p.targetName === expected.targetName && cli.same(p, expected));
    if (matched) return matched;
    // Once the unified slot exists, agy prioritizes it over the legacy slot.
    return available.find(p => p.targetName === KEYRING_TARGETS[0]) || null;
  }

  async function captureCurrentCliAccount(body = {}, hooks = {}) {
    const result = await withCliOperation(hooks, async (signal, check) => {
      const target = bindingTarget(body);
      await hooks.checkBusy?.();
      await hooks.onBeforeSwitch?.();
      await hooks.checkBusy?.();
      const current = await cli.detect(signal);
      if (!current.signedIn) throw fail(400, "当前 CLI 尚未登录，请先使用「CLI 登录并收录」。", "CLI_NOT_LOGGED_IN");
      if (target.email && current.email !== target.email) throw accountMismatch();
      const existing = state.accounts.find(a => normalizeEmail(a.email) === current.email);
      const profiles = await cli.readAll();
      const known = existing && profiles.every(Boolean) && (await readSecret(existing.id)).cliKeyring;
      const entry = selectProfile(profiles, null, known);
      if (!entry) throw missingProfile();
      check();
      // Preserve the existing explicit "capture current" import contract. Never
      // replace web authorization, and never export tokens from /cli-login.
      const decoded = !existing?.hasRefreshToken && winKeyring.decodeCredentialBlobText(entry.blobBase64);
      const extracted = decoded?.json && winKeyring.extractRefreshTokenFromObject(decoded.json);
      const saved = await upsertAccount({
        email: current.email, expectedId: target.id, label: target.label,
        source: "cli_capture", refreshToken: extracted || null, cliKeyring: entry, setActive: true, check,
      });
      await hooks.onAfterSwitch?.(saved.account);
      return { ...resultFor(saved.account, "cli_capture"), captured: true, extractedRefreshToken: Boolean(extracted) };
    });
    const account = await refreshAccountQuota(result.account.id, { refreshProfile: true });
    return { ...result, account, ...await listAccounts(), activeCli: state.activeAccountId === account.id ? result.activeCli : null };
  }

  function accountMismatch() {
    return fail(409, "CLI 登录账号与所选账号不一致，请在登录时选择目标账号。", "CLI_ACCOUNT_MISMATCH");
  }

  function missingProfile() {
    return fail(502, "未能确定与登录账号对应的本机凭据，请检查 CLI 版本和系统凭据管理器。", "KEYRING_READ_UNAVAILABLE");
  }

  async function markBindingInvalid(id) {
    await serialize(() => {
      const accounts = state.accounts.map(a => a.id === id
        ? { ...a, cliBindingInvalid: true, updatedAt: nowIso(nowFn) } : a);
      saveState({ ...state, accounts });
    });
  }

  async function changeCli({ id, body }, hooks) {
    return withCliOperation(hooks, async (signal, check) => {
      const signingIn = body !== undefined;
      await hooks.checkBusy?.();
      if (!signingIn && !findAccount(id).hasCliSnapshot) throw bindingRequired();
      const target = bindingTarget(signingIn ? body : { accountId: id });
      let snapshot;
      if (!signingIn) {
        const account = findAccount(id);
        if (account.cliBindingInvalid) throw bindingRequired();
        snapshot = (await readSecret(id)).cliKeyring;
        if (!snapshot?.blobBase64 || !KEYRING_TARGETS.includes(snapshot.targetName)) {
          await markBindingInvalid(id);
          throw bindingRequired();
        }
      }
      check();
      await hooks.onBeforeSwitch?.();
      await hooks.checkBusy?.();
      const current = await cli.detect(signal);
      check();
      if (current.unavailable) throw fail(503, "无法检查本机 CLI 状态，请检查安装后重试。", "CLI_STATUS_UNAVAILABLE");
      const before = await cli.readAll();
      const alreadyActive = current.signedIn && current.email === target.email;
      const previous = current.signedIn && state.accounts.find(a => normalizeEmail(a.email) === current.email);
      const activeAccountId = previous?.id || null;
      if (state.activeAccountId !== activeAccountId) await serialize(() => saveState({ ...state, activeAccountId }));
      const known = previous && (await readSecret(previous.id)).cliKeyring;
      const original = selectProfile(before, null, known);
      if (!alreadyActive && previous && original && !cli.same(known, original)) {
        // agy may have rotated the old profile since its last successful login.
        await upsertAccount({ expectedId: previous.id, email: current.email, cliKeyring: original, check });
      }
      check();
      let changed = false;
      let saved;
      try {
        let status = current;
        let installed;
        if (!alreadyActive) {
          changed = true;
          if (signingIn) await cli.login(signal);
          else {
            // Older agy installations used the legacy slot. Once the unified
            // slot exists it shadows that slot. Keep the original bytes intact,
            // and require agy to verify any migration before committing it.
            installed = snapshot.targetName === KEYRING_TARGETS[1] && before[0]
              ? { ...before[0], blobBase64: snapshot.blobBase64 } : snapshot;
            await cli.install(installed);
          }
          check();
          status = await cli.detect(signal);
          check();
          if (status.unavailable) throw fail(503, "未能核验 CLI 登录状态，请稍后重试。", "CLI_STATUS_UNAVAILABLE");
          if (!status.signedIn || (target.email && status.email !== target.email)) {
            if (!signingIn) throw bindingRequired();
            if (status.signedIn) throw accountMismatch();
            throw fail(409, "CLI 未确认登录，请重新完成浏览器授权。", "CLI_LOGIN_FAILED");
          }
        }
        check();
        const usage = signingIn && await readCliUsage(status.email, true, signal);
        check();
        if (signingIn) {
          // usage may rotate the profile, or a second terminal may switch it.
          const latest = await cli.detect(signal);
          check();
          if (usage?.conflict || !latest.signedIn || latest.email !== status.email) throw accountMismatch();
        }
        const profiles = await cli.readAll();
        const entry = selectProfile(profiles, before, installed || original);
        if (!entry || (current.email !== status.email && profiles.every((item, i) => cli.same(item, before[i])))) {
          throw missingProfile();
        }
        saved = await upsertAccount({
          email: status.email, label: target.label, expectedId: target.id, check,
          source: "cli_login", cliKeyring: entry, setActive: true, picture: usage?.picture, cliUsage: usage?.quota,
        });
      } catch (error) {
        if (changed) {
          try {
            await cli.restore(before);
          } catch (rollback) {
            try { await serialize(() => saveState({ ...state, activeAccountId: null })); }
            catch (cause) {
              state.activeAccountId = null;
              rollback.cause = cause;
            }
            throw rollback;
          }
          if (!signingIn && error.code === "CLI_BINDING_REQUIRED") await markBindingInvalid(id);
        }
        throw error;
      }
      await hooks.onAfterSwitch?.(saved.account);
      const result = resultFor(saved.account, signingIn ? "cli_login" : "cli_snapshot");
      if (signingIn) Object.assign(result, {
        captured: true,
        message: !target.email && previous?.id === saved.id
          ? "CLI 仍登录原账号，已更新绑定，未新增账号。"
          : "已核验本机 CLI 登录并收录账号。",
      });
      return result;
    });
  }

  const cliLogin = (body = {}, hooks = {}) => changeCli({ body }, hooks);
  const switchAccount = (id, hooks = {}) => changeCli({ id }, hooks);

  async function updateAccount(id, body = {}) {
    return serialize(() => {
      const acc = { ...findAccount(id) };
      if (Object.hasOwn(body, "tier") || Object.hasOwn(body, "tierLabel")) {
        acc.tierOverride = parseTierOverride(body);
      }
      if (Object.prototype.hasOwnProperty.call(body, "label")) {
        acc.label = cleanText(body.label == null ? "" : String(body.label), 80);
      }
      acc.updatedAt = nowIso(nowFn);
      saveState({ ...state, accounts: state.accounts.map(a => a.id === id ? acc : a) });
      return {
        ok: true,
        account: publicAccount(acc, state.activeAccountId),
        activeAccountId: state.activeAccountId,
        accounts: state.accounts.map(a => publicAccount(a, state.activeAccountId)),
      };
    });
  }

  async function removeAccount(id) {
    return serialize(async () => {
      if (cliOperation) throw cliBusy();
      const removed = findAccount(id);
      state.accounts = state.accounts.filter(a => a.id !== id);
      if (state.activeAccountId === id) state.activeAccountId = null;
      await vault.remove(id);
      saveState();
      await avatars.invalidate(id, removed.picture);
      return {
        ok: true,
        removedId: id,
        activeAccountId: state.activeAccountId,
        accounts: state.accounts.map(a => publicAccount(a, state.activeAccountId)),
      };
    });
  }

  function getActiveAccount() {
    const active = state.accounts.find(a => a.id === state.activeAccountId) || null;
    return active ? publicAccount(active, state.activeAccountId) : null;
  }

  async function close() {
    if (cliOperation) {
      cliOperation.controller.abort();
      await cliOperation.done.catch(() => {});
    }
    closed = true;
    await avatars.close();
    for (const flow of oauthFlows.values()) closeOAuthFlowServer(flow);
    oauthFlows.clear();
    await tail.catch(() => {});
  }

  return {
    listAccounts,
    getAvatar: avatars.get,
    getActiveAccount,
    detectActiveCliEmail,
    isOAuthExperimentalEnabled,
    setOAuthExperimentalResolver,
    startOAuthFlow,
    getOAuthFlow,
    completeOAuthFlow,
    cancelOAuthFlow,
    cancelAllOAuthFlows,
    importAccounts,
    exportAccounts,
    captureCurrentCliAccount,
    cliLogin,
    isCliChanging: () => Boolean(cliOperation),
    switchAccount,
    refreshAccountQuota,
    refreshAllQuotas,
    updateAccount,
    removeAccount,
    close,
  };
}

module.exports = {
  createAntigravityAccounts,
  parseRtImportPayload,
  parseAgyLoginStatus,
  normalizeCloudCodeQuota,
  tierLabelOf,
  runAgyProcess,
  buildOpenBrowserInvocation,
  DEFAULT_OAUTH_CLIENT_ID,
  DEFAULT_OAUTH_SCOPES,
  KEYRING_TARGETS,
  OAUTH_EXPERIMENTAL_DISABLED_CODE,
  OAUTH_CLIENT_SECRET_MISSING_CODE,
};
