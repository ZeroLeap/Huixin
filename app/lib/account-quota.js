"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const { redactString } = require("../../probes/lib/redact");
const { withSystemProxyEnvAsync } = require("./system-proxy");
const { requestViaSystemProxy } = require("./proxy-http");
const { detectTier } = require("./antigravity-tier");

const GROK_BILLING_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
const GROK_USER_URL = "https://cli-chat-proxy.grok.com/v1/user?include=subscription";

const PLAN_LABELS = {
  plus: "Plus",
  pro: "Pro",
  prolite: "Pro Lite",
  team: "Team",
  enterprise: "Enterprise",
  free: "Free",
  go: "Go",
  SuperGrok: "SuperGrok",
  SuperGrokLite: "SuperGrok Lite",
  SuperGrokPro: "SuperGrok Pro",
  SuperGrokPlus: "SuperGrok Plus",
  SuperGrokHeavy: "SuperGrok Heavy",
};

function planLabel(id) {
  if (id == null || id === "") return null;
  const key = String(id);
  return PLAN_LABELS[key] || key;
}

function windowLabel(mins) {
  const n = Number(mins);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n % 10080 === 0) return n / 10080 === 1 ? "7d" : `${n / 1440}d`;
  if (n % 1440 === 0) return `${n / 1440}d`;
  if (n % 60 === 0) return `${n / 60}h`;
  return `${Math.round(n)}m`;
}

function clampPercent(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, n));
}

function unixToIso(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n * 1000).toISOString();
}

function formatResetIn(isoOrUnix, nowMs = Date.now()) {
  let ms = null;
  if (typeof isoOrUnix === "number") ms = isoOrUnix * 1000;
  else if (isoOrUnix) ms = Date.parse(isoOrUnix);
  if (!Number.isFinite(ms)) return null;
  const diff = ms - nowMs;
  if (diff <= 0) return "已到重置时间";
  const mins = Math.round(diff / 60000);
  if (mins < 60) return `${mins} 分钟后重置`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours} 小时后重置`;
  const days = Math.round(hours / 24);
  return `${days} 天后重置`;
}

function formatExpiresIn(isoOrUnix, nowMs = Date.now()) {
  let ms = null;
  if (typeof isoOrUnix === "number") ms = isoOrUnix * 1000;
  else if (isoOrUnix) ms = Date.parse(isoOrUnix);
  if (!Number.isFinite(ms)) return null;
  const diff = ms - nowMs;
  if (diff <= 0) return "已过期";
  const mins = Math.round(diff / 60000);
  if (mins < 60) return `${mins} 分钟后到期`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours} 小时后到期`;
  const days = Math.round(hours / 24);
  return `${days} 天后到期`;
}

function formatGrantedAgo(isoOrUnix, nowMs = Date.now()) {
  let ms = null;
  if (typeof isoOrUnix === "number") ms = isoOrUnix * 1000;
  else if (isoOrUnix) ms = Date.parse(isoOrUnix);
  if (!Number.isFinite(ms)) return null;
  const diff = nowMs - ms;
  if (diff < 60000) return "刚刚获得";
  const mins = Math.round(diff / 60000);
  if (mins < 60) return `${mins} 分钟前获得`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours} 小时前获得`;
  const days = Math.round(hours / 24);
  return `${days} 天前获得`;
}

function normalizeResetCredits(creditsObj, nowMs = Date.now()) {
  if (!creditsObj || typeof creditsObj !== "object") return null;
  const availableCount = Number(creditsObj.availableCount) || 0;
  const rawList = Array.isArray(creditsObj.credits) ? creditsObj.credits : null;
  const credits = rawList
    ? rawList
      .filter((row) => row && typeof row === "object" && typeof row.id === "string" && row.id.trim())
      .map((row) => {
        const grantedAt = Number.isFinite(Number(row.grantedAt)) && Number(row.grantedAt) > 0 ? Number(row.grantedAt) : null;
        const expiresAt = Number.isFinite(Number(row.expiresAt)) && Number(row.expiresAt) > 0 ? Number(row.expiresAt) : null;
        const grantedAtIso = unixToIso(grantedAt);
        const expiresAtIso = unixToIso(expiresAt);
        return {
          id: row.id.trim(),
          resetType: typeof row.resetType === "string" ? row.resetType : "codexRateLimits",
          status: typeof row.status === "string" ? row.status : "available",
          grantedAt,
          grantedAtIso,
          grantedAgo: grantedAtIso ? formatGrantedAgo(grantedAtIso, nowMs) : null,
          expiresAt,
          expiresAtIso,
          expiresIn: expiresAtIso ? formatExpiresIn(expiresAtIso, nowMs) : null,
          title: typeof row.title === "string" && row.title.trim() ? row.title.trim() : null,
          description: typeof row.description === "string" && row.description.trim() ? row.description.trim() : null,
        };
      })
      .sort((a, b) => {
        if (a.expiresAt != null && b.expiresAt != null && a.expiresAt !== b.expiresAt) return a.expiresAt - b.expiresAt;
        if (a.expiresAt != null && b.expiresAt == null) return -1;
        if (a.expiresAt == null && b.expiresAt != null) return 1;
        return (a.grantedAt || 0) - (b.grantedAt || 0);
      })
    : null;
  const next = Array.isArray(credits)
    ? credits.find((c) => c.status === "available" && c.expiresAtIso) || credits.find((c) => c.expiresAtIso) || null
    : null;
  return {
    availableCount,
    ...(credits !== null ? { credits } : {}),
    ...(next ? { nextExpiresAt: next.expiresAt, nextExpiresAtIso: next.expiresAtIso, nextExpiresIn: next.expiresIn } : {}),
  };
}

// API 等值：GPT-5.6 Sol / GPT-5.5 公开价约 输入 $5 / 输出 $30 每百万 token。
// 下限按纯输入；上限按约 10% 输出的编码混合（0.9*5 + 0.1*30 = $7.5）。
// 套餐内周额度按算力百分比，不是固定 token 包，也不是账单。
const EST_USD_PER_MILLION_TOKENS = 5;
const EST_USD_PER_MILLION_OUTPUT_BLEND = 7.5;

function isoDay(ms) {
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10);
}

function sumBucketTokens(buckets, startMs, endMs) {
  if (!Array.isArray(buckets) || startMs == null || endMs == null) return null;
  const from = isoDay(startMs);
  const to = isoDay(endMs);
  if (!from || !to) return null;
  let sum = 0;
  let hit = false;
  let firstDay = null;
  let lastDay = null;
  for (const row of buckets) {
    const day = row && row.startDate;
    const tokens = Number(row && row.tokens);
    if (!day || !Number.isFinite(tokens)) continue;
    if (day < from || day > to) continue;
    hit = true;
    sum += tokens;
    if (!firstDay || day < firstDay) firstDay = day;
    if (!lastDay || day > lastDay) lastDay = day;
  }
  return hit ? { tokens: sum, from: firstDay, to: lastDay } : null;
}

function estimateWindowSpend(win, buckets, opts) {
  const usedPct = win.usedPercent;
  let tokensUsed = null;
  let tokensFrom = null;
  let tokensTo = null;
  const canUseBuckets = opts && opts.useAccountBuckets && Number(win.windowDurationMins) >= 1440;
  if (canUseBuckets && win.resetsAt && win.windowDurationMins) {
    const endMs = Number(win.resetsAt) * 1000;
    const startMs = endMs - Number(win.windowDurationMins) * 60 * 1000;
    const summed = sumBucketTokens(buckets, startMs, Math.min(endMs, Date.now()));
    if (summed) {
      tokensUsed = summed.tokens;
      tokensFrom = summed.from;
      tokensTo = summed.to;
    }
  }
  if (usedPct === 0) tokensUsed = tokensUsed == null ? 0 : tokensUsed;
  let tokensRemaining = null;
  if (usedPct != null && usedPct >= 100) tokensRemaining = 0;
  else if (usedPct != null && usedPct > 0 && tokensUsed != null && tokensUsed > 0) {
    const cap = tokensUsed / (usedPct / 100);
    tokensRemaining = Math.max(0, Math.round(cap - tokensUsed));
  }
  const costUsd = tokensUsed == null ? null : Math.round((tokensUsed / 1e6) * EST_USD_PER_MILLION_TOKENS * 100) / 100;
  const costUsdHigh = tokensUsed == null ? null : Math.round((tokensUsed / 1e6) * EST_USD_PER_MILLION_OUTPUT_BLEND * 100) / 100;
  return {
    ...win,
    tokensUsed,
    tokensFrom,
    tokensTo,
    tokensRemaining,
    costUsd,
    costUsdHigh,
    costEstimated: costUsd != null,
  };
}

function makeWindow(src) {
  const used = src.usedPercent != null ? clampPercent(src.usedPercent)
    : (src.remainingPercent != null ? clampPercent(Math.round((100 - Number(src.remainingPercent)) * 10) / 10) : null);
  const remaining = src.remainingPercent != null ? clampPercent(Math.round(Number(src.remainingPercent) * 10) / 10)
    : (used == null ? null : Math.max(0, Math.round((100 - used) * 10) / 10));
  const resetsIso = src.resetsAtIso || unixToIso(src.resetsAt);
  const resetsUnix = src.resetsAt != null && Number.isFinite(Number(src.resetsAt))
    ? Number(src.resetsAt)
    : (resetsIso && Number.isFinite(Date.parse(resetsIso)) ? Math.floor(Date.parse(resetsIso) / 1000) : null);
  const reached = Boolean(src.reached) || (used != null && used >= 100) || (remaining != null && remaining <= 0);
  return {
    id: src.id,
    name: src.name || src.id,
    kind: src.kind || "primary",
    usedPercent: used,
    remainingPercent: remaining,
    windowDurationMins: src.windowDurationMins == null ? null : Number(src.windowDurationMins),
    windowLabel: src.windowLabel || windowLabel(src.windowDurationMins),
    resetsAt: resetsUnix,
    resetsAtIso: resetsIso || null,
    resetsIn: formatResetIn(resetsIso || resetsUnix),
    reached,
    ...(src.description ? { description: String(src.description) } : {}),
    ...(src.groupDescription ? { groupDescription: String(src.groupDescription) } : {}),
    tokensUsed: src.tokensUsed == null ? null : src.tokensUsed,
    tokensFrom: src.tokensFrom || null,
    tokensTo: src.tokensTo || null,
    tokensRemaining: src.tokensRemaining == null ? null : src.tokensRemaining,
    costUsd: src.costUsd == null ? null : src.costUsd,
    costUsdHigh: src.costUsdHigh == null ? null : src.costUsdHigh,
    costEstimated: Boolean(src.costEstimated),
  };
}

function snapshotWindows(snapshot, fallbackId) {
  if (!snapshot || typeof snapshot !== "object") return [];
  const limitId = snapshot.limitId || fallbackId || "codex";
  const name = snapshot.limitName || (limitId === "codex" ? "Codex" : String(limitId));
  const reachedType = snapshot.rateLimitReachedType;
  const out = [];
  if (snapshot.primary) {
    out.push(makeWindow({
      id: `${limitId}:primary`,
      name,
      kind: "primary",
      usedPercent: snapshot.primary.usedPercent,
      windowDurationMins: snapshot.primary.windowDurationMins,
      resetsAt: snapshot.primary.resetsAt,
      reached: reachedType === "rate_limit_reached" && !snapshot.secondary,
    }));
  }
  if (snapshot.secondary) {
    out.push(makeWindow({
      id: `${limitId}:secondary`,
      name,
      kind: "secondary",
      usedPercent: snapshot.secondary.usedPercent,
      windowDurationMins: snapshot.secondary.windowDurationMins,
      resetsAt: snapshot.secondary.resetsAt,
      reached: reachedType === "rate_limit_reached",
    }));
  }
  return out;
}

function unavailable(engine, code, message) {
  return {
    engine,
    source: "cli",
    available: false,
    auth: null,
    plan: null,
    planLabel: null,
    windows: [],
    products: [],
    resetCredits: null,
    usage: null,
    error: { code, message: redactString(String(message || code)).slice(0, 300) },
    fetchedAt: new Date().toISOString(),
  };
}

function normalizeCodexQuota({ account, rateLimits, usage } = {}) {
  const acc = account && account.account && typeof account.account === "object"
    ? account.account
    : (account && typeof account === "object" ? account : null);
  const snapshot = rateLimits && rateLimits.rateLimits;
  const byId = (rateLimits && rateLimits.rateLimitsByLimitId) || {};
  const plan = (acc && acc.planType)
    || (snapshot && snapshot.planType)
    || null;
  const windows = [];
  const ids = Object.keys(byId);
  if (ids.length) {
    const order = ["codex", ...ids.filter((id) => id !== "codex")];
    const seen = new Set();
    for (const id of order) {
      if (!byId[id] || seen.has(id)) continue;
      seen.add(id);
      windows.push(...snapshotWindows(byId[id], id));
    }
  } else if (snapshot) {
    windows.push(...snapshotWindows(snapshot, "codex"));
  }
  const buckets = Array.isArray(usage && usage.dailyUsageBuckets) ? usage.dailyUsageBuckets : [];
  const priced = windows.map((win) => estimateWindowSpend(win, buckets, {
    useAccountBuckets: String(win.id || "").startsWith("codex:"),
  }));
  windows.length = 0;
  windows.push(...priced);
  const credits = rateLimits && rateLimits.rateLimitResetCredits;
  const snapshotCredits = (snapshot && snapshot.credits)
    || (rateLimits && rateLimits.rateLimits && rateLimits.rateLimits.credits)
    || null;
  const summary = usage && usage.summary;
  const today = new Date().toISOString().slice(0, 10);
  const todayRow = buckets.find((row) => row && row.startDate === today);
  return {
    engine: "codex",
    source: "cli",
    available: windows.length > 0,
    auth: (acc && acc.type) || "chatgpt",
    plan,
    planLabel: planLabel(plan),
    windows,
    products: [],
    resetCredits: normalizeResetCredits(credits),
    extraCredits: snapshotCredits && typeof snapshotCredits === "object"
      ? {
        hasCredits: Boolean(snapshotCredits.hasCredits),
        unlimited: Boolean(snapshotCredits.unlimited),
        balance: snapshotCredits.balance == null ? null : String(snapshotCredits.balance),
      }
      : null,
    usage: summary ? {
      lifetimeTokens: Number.isFinite(Number(summary.lifetimeTokens)) ? Number(summary.lifetimeTokens) : null,
      peakDailyTokens: Number.isFinite(Number(summary.peakDailyTokens)) ? Number(summary.peakDailyTokens) : null,
      todayTokens: todayRow && Number.isFinite(Number(todayRow.tokens)) ? Number(todayRow.tokens) : null,
    } : null,
    error: windows.length ? null : { code: "NO_RATE_LIMITS", message: "ChatGPT 未返回配额窗口" },
    fetchedAt: new Date().toISOString(),
  };
}

function normalizeGrokQuota(billing, user) {
  const cfg = billing && billing.config && typeof billing.config === "object"
    ? billing.config
    : (billing && typeof billing === "object" ? billing : null);
  const period = cfg && cfg.currentPeriod;
  const used = cfg && cfg.creditUsagePercent != null ? clampPercent(cfg.creditUsagePercent) : null;
  const windows = [];
  if (used != null || (period && period.end)) {
    windows.push(estimateWindowSpend(makeWindow({
      id: "grok:weekly",
      name: "Grok",
      kind: "period",
      usedPercent: used,
      windowDurationMins: 10080,
      resetsAtIso: period && period.end,
      reached: used != null && used >= 100,
    }), [], { useAccountBuckets: false }));
  }
  const products = Array.isArray(cfg && cfg.productUsage)
    ? cfg.productUsage
      .filter((row) => row && row.product && row.usagePercent != null)
      .map((row) => ({
        product: String(row.product),
        usedPercent: clampPercent(row.usagePercent),
      }))
    : [];
  const tier = user && user.subscriptionTier;
  return {
    engine: "grok",
    source: "cli",
    available: windows.length > 0,
    auth: "oidc",
    plan: tier || null,
    planLabel: planLabel(tier),
    windows,
    products,
    resetCredits: null,
    usage: null,
    error: windows.length ? null : { code: "NO_GROK_QUOTA", message: "Grok 未返回用量" },
    fetchedAt: new Date().toISOString(),
  };
}

function readGrokAuthFile() {
  const file = path.join(os.homedir(), ".grok", "auth.json");
  if (!fs.existsSync(file)) return null;
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (_) {
    return null;
  }
  const entries = Object.values(raw || {}).filter((row) => row && typeof row === "object" && row.key);
  entries.sort((a, b) => String(b.expires_at || "").localeCompare(String(a.expires_at || "")));
  const picked = entries[0];
  if (!picked || !picked.key) return null;
  return { key: String(picked.key), expiresAt: picked.expires_at || null };
}

async function fetchGrokAccountQuota(deps) {
  const readAuth = deps?.readAuth || readGrokAuthFile;
  if (deps?.signal?.aborted) return unavailable("grok", "GROK_QUOTA_FAILED", "Grok 配额查询已取消");
  let auth;
  try {
    auth = readAuth();
  } catch {
    return unavailable("grok", "AUTH_READ_FAILED", "无法读取 Grok 登录信息");
  }
  if (!auth || !auth.key) {
    return unavailable("grok", "NOT_LOGGED_IN", "未检测到 Grok 登录，请在终端运行 grok login");
  }
  const headers = {
    Authorization: `Bearer ${auth.key}`,
    Accept: "application/json",
  };
  const controller = new AbortController();
  const signal = deps?.signal ? AbortSignal.any([deps.signal, controller.signal]) : controller.signal;
  const httpGet = deps?.httpGet || ((url, headers, timeoutMs) =>
    requestViaSystemProxy({ url, headers, timeoutMs, signal, env: deps?.env }));
  const timeoutMs = deps?.timeoutMs || 10000;
  let billing;
  let user;
  try {
    [billing, user] = await Promise.all([
      httpGet(GROK_BILLING_URL, headers, timeoutMs),
      httpGet(GROK_USER_URL, headers, timeoutMs).catch(() => null),
    ]);
    signal.throwIfAborted();
  } catch (err) {
    // Cancel a pending profile request on billing failure. Never return raw transport errors.
    controller.abort();
    const message = deps?.signal?.aborted ? "Grok 配额查询已取消"
      : err?.code === "TIMEOUT" ? "Grok 配额查询超时" : "无法获取 Grok 配额，请检查网络或系统代理";
    return unavailable("grok", "GROK_QUOTA_FAILED", message);
  }
  if (billing?.status === 401 || billing?.status === 403) {
    return unavailable("grok", "AUTH_EXPIRED", "Grok 登录已过期，请在终端运行 grok login");
  }
  if (!billing?.data || !(billing.status >= 200 && billing.status < 300)) {
    const status = Number.isInteger(billing?.status) ? billing.status : "错误";
    return unavailable("grok", "GROK_QUOTA_FAILED", `Grok 配额接口返回 ${status}`);
  }
  return normalizeGrokQuota(billing.data, user?.status >= 200 && user.status < 300 ? user.data : null);
}

// Only use explicit CLI identity fields for matching, never descriptions or model names.
function antigravityIdentity(raw, data) {
  const emails = new Set();
  for (const scope of new Set([data, raw])) {
    if (!scope || typeof scope !== "object") continue;
    for (const value of [scope.email, scope.accountEmail, scope.account_email,
      scope.userEmail, scope.user_email, scope.account?.email, scope.user?.email,
      scope.accountInfo?.email, scope.account_info?.email]) {
      if (value == null || value === "") continue;
      if (typeof value !== "string" || value.length > 254 ||
        !/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(value.trim())) return { emailConflict: true };
      emails.add(value.trim().toLowerCase());
    }
  }
  if (emails.size > 1) return { emailConflict: true };
  return emails.size ? { email: emails.values().next().value } : {};
}

function normalizeAntigravityQuota(raw) {
  // This is also called directly by the account manager's CLI fallback. A
  // failed command with partial data must not overwrite a valid subscription.
  const status = raw?.status;
  if (raw?.error || (status && status !== 200 && !(typeof status === "string" && /^(?:success|ok|200)$/i.test(status)))) {
    return antigravityQuotaError(raw.error?.message || raw.error || raw.message || raw.response || status);
  }
  const data = (raw && raw.command && raw.command.data && typeof raw.command.data === "object")
    ? raw.command.data
    : (raw && typeof raw === "object" ? raw : null);
  const tier = detectTier(raw);
  const groups = Array.isArray(data && data.groups) ? data.groups : [];
  const windows = [];
  const minValidResetMs = Date.parse("2000-01-01T00:00:00Z");
  for (const group of groups) {
    if (!group || typeof group !== "object") continue;
    const groupName = typeof group.name === "string" && group.name.trim() ? group.name.trim() : "Antigravity";
    const groupDescription = typeof group.description === "string" && group.description.trim() ? group.description.trim() : null;
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    for (const bucket of buckets) {
      if (!bucket || typeof bucket !== "object") continue;
      const frac = Number(bucket.remaining_fraction);
      if (!Number.isFinite(frac)) continue;
      const clampedFrac = Math.max(0, Math.min(1, frac));
      const remainingPercent = Math.round(clampedFrac * 1000) / 10;
      const usedPercent = Math.round((100 - remainingPercent) * 10) / 10;
      const winKey = String(bucket.window || "").toLowerCase();
      const windowDurationMins = winKey === "weekly" || winKey === "7d" ? 10080
        : (winKey === "5h" ? 300 : null);
      const kind = winKey === "weekly" || winKey === "7d" ? "secondary" : "primary";
      const rawReset = typeof bucket.reset_time === "string" ? bucket.reset_time.trim() : "";
      const resetMs = rawReset ? Date.parse(rawReset) : NaN;
      const resetsAtIso = Number.isFinite(resetMs) && resetMs >= minValidResetMs ? new Date(resetMs).toISOString() : null;
      const bucketId = typeof bucket.id === "string" && bucket.id.trim()
        ? `antigravity:${bucket.id.trim()}`
        : `antigravity:${groupName}:${winKey || windows.length}`;
      windows.push(makeWindow({
        id: bucketId,
        name: groupName,
        kind,
        usedPercent,
        remainingPercent,
        windowDurationMins,
        resetsAtIso,
        reached: remainingPercent <= 0,
        description: typeof bucket.description === "string" && bucket.description.trim() ? bucket.description.trim() : null,
        groupDescription,
      }));
    }
  }
  const quota = {
    engine: "antigravity",
    source: "cli",
    available: windows.length > 0,
    auth: "google",
    plan: tier?.tier || null,
    planLabel: tier?.tierLabel || null,
    windows,
    products: [],
    resetCredits: null,
    usage: null,
    error: windows.length ? null : { code: "NO_ANTIGRAVITY_QUOTA", message: "Antigravity 未返回配额信息" },
    fetchedAt: new Date().toISOString(),
  };
  // Internal account matching hints must not leak through JSON or object spread.
  for (const [key, value] of Object.entries(antigravityIdentity(raw, data))) {
    Object.defineProperty(quota, key, { value, enumerable: false });
  }
  return quota;
}

async function defaultRunAntigravityUsage(command, timeoutMs) {
  const env = await withSystemProxyEnvAsync(process.env);
  return new Promise((resolve, reject) => {
    execFile(command, ["usage", "--json"], {
      env,
      timeout: timeoutMs || 15000,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) {
        const err = new Error(String(stderr || stdout || error.message || "agy usage 失败").trim());
        err.code = error.killed || error.signal === "SIGTERM" || error.code === "ETIMEDOUT" ? "TIMEOUT" : (error.code || "ANTIGRAVITY_QUOTA_FAILED");
        reject(err);
        return;
      }
      resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}

function antigravityQuotaError(detail, code) {
  // agy errors can include URLs, credential values or the complete subprocess
  // command line, so do not echo the original text, even for JSON failures.
  if (typeof detail === "string" &&
    /not logged in|unauthenticated|login|sign in|authenticate|unauthorized|401|expired or revoked|invalid_grant/i.test(detail)) {
    return unavailable("antigravity", "NOT_LOGGED_IN", "Antigravity 尚未登录或授权已失效，请重新登录");
  }
  if (code === "TIMEOUT" || code === "ETIMEDOUT") {
    return unavailable("antigravity", "TIMEOUT", "读取 Antigravity 额度超时，请稍后重试");
  }
  return unavailable("antigravity", "ANTIGRAVITY_QUOTA_FAILED", "读取 Antigravity 额度失败，请检查 CLI 登录状态和网络连接");
}

async function fetchAntigravityAccountQuota(deps) {
  const command = deps && deps.command;
  const runCommand = (deps && deps.runCommand) || defaultRunAntigravityUsage;
  const timeoutMs = (deps && deps.timeoutMs) || 15000;
  if (!command && !(deps && deps.runCommand)) {
    return unavailable("antigravity", "NOT_INSTALLED", "未检测到 Antigravity CLI（agy）");
  }
  let rawOut;
  try {
    rawOut = await runCommand(command, timeoutMs);
  } catch (err) {
    return antigravityQuotaError(err?.message || err, err?.code);
  }
  const stdout = typeof rawOut === "string" ? rawOut : String((rawOut && rawOut.stdout) || "");
  let parsed = null;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch (_) {
    const start = stdout.indexOf("{");
    const end = stdout.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try { parsed = JSON.parse(stdout.slice(start, end + 1)); } catch (_) { parsed = null; }
    }
  }
  if (!parsed || typeof parsed !== "object") {
    return unavailable("antigravity", "INVALID_JSON", "Antigravity 额度返回格式无法解析");
  }
  return normalizeAntigravityQuota(parsed);
}

module.exports = {
  PLAN_LABELS,
  planLabel,
  windowLabel,
  formatExpiresIn,
  formatGrantedAgo,
  normalizeResetCredits,
  makeWindow,
  normalizeCodexQuota,
  normalizeGrokQuota,
  normalizeAntigravityQuota,
  fetchGrokAccountQuota,
  fetchAntigravityAccountQuota,
  readGrokAuthFile,
  GROK_BILLING_URL,
  GROK_USER_URL,
  EST_USD_PER_MILLION_TOKENS,
  EST_USD_PER_MILLION_OUTPUT_BLEND,
};
