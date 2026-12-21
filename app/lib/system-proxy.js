"use strict";

const { execFile, execFileSync } = require("node:child_process");

const WIN_INTERNET_SETTINGS_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
const SCUTIL_BIN = "/usr/sbin/scutil";
const DEFAULT_CACHE_TTL_MS = 5000;
const REG_QUERY_TIMEOUT_MS = 4000;
const LAST_GOOD_FALLBACK_TTL_MS = 10 * 60 * 1000;
const REQUIRED_NO_PROXY = ["localhost", "127.0.0.1", "::1"];

let cache = { platform: null, at: 0, value: null, valid: false };
let lastGood = { platform: null, at: 0, value: null };
let inFlight = null;
let inFlightPlatform = null;

function findEnvKey(env, name) {
  if (!env || typeof env !== "object") return null;
  const target = String(name || "").toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === target) return key;
  }
  return null;
}

function getEnvInsensitive(env, name) {
  const key = findEnvKey(env, name);
  return key ? env[key] : undefined;
}

function systemProxyDisabled(env) {
  // A legacy opt-out must continue to work even with a new default of "0".
  return ["HUIXIN_DISABLE_SYSTEM_PROXY", "MH_DISABLE_SYSTEM_PROXY"]
    .some((name) => String(getEnvInsensitive(env, name) || "").trim() === "1");
}

function hasExplicitProxyEnv(env) {
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
    const value = getEnvInsensitive(env, name);
    if (typeof value === "string" && value.trim()) return true;
  }
  return false;
}

function normalizeProxyUrl(raw, defaultScheme = "http") {
  const text = String(raw || "").trim();
  if (!text || /[\r\n\0\s]/.test(text)) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `${defaultScheme}://${text}`;
  try {
    const parsed = new URL(withScheme);
    if (!parsed.hostname) return null;
    if (!["http:", "https:", "socks:", "socks4:", "socks4a:", "socks5:", "socks5h:"].includes(parsed.protocol.toLowerCase())) {
      return null;
    }
    return parsed.origin && (parsed.protocol === "http:" || parsed.protocol === "https:") && !parsed.username && !parsed.password && parsed.pathname === "/"
      ? parsed.origin
      : parsed.href.replace(/\/$/, "");
  } catch (_) {
    return null;
  }
}

function parseWindowsProxyServer(raw) {
  const text = String(raw || "").trim();
  if (!text) return null;
  if (!text.includes("=")) {
    const url = normalizeProxyUrl(text, "http");
    if (!url) return null;
    if (/^socks/i.test(url)) return { httpProxy: null, httpsProxy: null, allProxy: url };
    return { httpProxy: url, httpsProxy: url, allProxy: null };
  }
  const map = {};
  for (const part of text.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim().toLowerCase();
    const val = part.slice(idx + 1).trim();
    if (key && val) map[key] = val;
  }
  const httpProxy = map.http ? normalizeProxyUrl(map.http, "http") : null;
  // Windows registers `https=127.0.0.1:7890` for an HTTP CONNECT proxy unless a scheme is explicit.
  const httpsProxy = map.https ? normalizeProxyUrl(map.https, "http") : httpProxy;
  const socksRaw = map.socks || map.socks5 || map.socks4 || null;
  const allProxy = !httpProxy && !httpsProxy && socksRaw ? normalizeProxyUrl(socksRaw, "socks5") : null;
  if (!httpProxy && !httpsProxy && !allProxy) return null;
  return { httpProxy, httpsProxy, allProxy };
}

function convertOverrideToken(token) {
  const raw = String(token || "").trim();
  if (!raw || raw.toLowerCase() === "<local>") return null;
  if (/^127\.\*$/.test(raw)) return "127.0.0.0/8";
  if (/^10\.\*$/.test(raw)) return "10.0.0.0/8";
  if (/^192\.168\.\*$/.test(raw)) return "192.168.0.0/16";
  if (/^172\.(?:1[6-9]|2\d|3[01])\.\*$/.test(raw) || /^172\.2\*$/.test(raw)) return "172.16.0.0/12";
  // macOS scutil ExceptionsList often uses abbreviated IPv4 CIDRs like 169.254/16 or 10/8.
  const shortCidr = raw.match(/^(\d{1,3}(?:\.\d{1,3}){0,2})\/(\d{1,2})$/);
  if (shortCidr) {
    const octets = shortCidr[1].split(".");
    const prefixLen = Number(shortCidr[2]);
    if (octets.every((o) => Number(o) >= 0 && Number(o) <= 255) && prefixLen >= 0 && prefixLen <= 32) {
      while (octets.length < 4) octets.push("0");
      return `${octets.join(".")}/${prefixLen}`;
    }
    return null;
  }
  if (/^\*\./.test(raw)) {
    const suffix = raw.slice(1);
    return /^[.a-z0-9-]+$/i.test(suffix) ? suffix : null;
  }
  if (/^\*[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(raw)) {
    return `.${raw.slice(1)}`;
  }
  if (/^[a-z0-9.:[\]-]+(?:\/\d{1,3})?$/i.test(raw) && !raw.includes("*")) {
    return raw;
  }
  return null;
}

function buildHostPortProxyUrl(hostRaw, portRaw, defaultScheme = "http") {
  const host = String(hostRaw || "").trim();
  if (!host || /[\r\n\0\s]/.test(host)) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(host)) {
    return normalizeProxyUrl(host, defaultScheme);
  }
  const portText = portRaw == null ? "" : String(portRaw).trim();
  let target = host;
  if (portText) {
    if (!/^\d{1,5}$/.test(portText)) return null;
    const portNum = Number(portText);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
    const needsBrackets = host.includes(":") && !host.startsWith("[") && !host.endsWith("]");
    target = `${needsBrackets ? `[${host}]` : host}:${portNum}`;
  }
  return normalizeProxyUrl(target, defaultScheme);
}

function parseScutilProxyOutput(output) {
  if (typeof output !== "string" || !output.trim()) return null;
  const scalars = {};
  const exceptions = [];
  let inExceptionsArray = false;
  let arrayDepth = 0;

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (inExceptionsArray) {
      if (line === "}") {
        arrayDepth -= 1;
        if (arrayDepth <= 0) {
          inExceptionsArray = false;
          arrayDepth = 0;
        }
        continue;
      }
      if (line.endsWith("{")) {
        arrayDepth += 1;
        continue;
      }
      const itemMatch = line.match(/^\d+\s*:\s*(.+)$/);
      if (itemMatch) {
        const val = itemMatch[1].trim();
        if (val) exceptions.push(val);
      }
      continue;
    }

    if (/^ExceptionsList\s*:\s*<array>\s*\{$/i.test(line)) {
      inExceptionsArray = true;
      arrayDepth = 1;
      continue;
    }

    const kv = line.match(/^([A-Za-z0-9_]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    const val = kv[2].trim();
    if (!val || val.startsWith("<")) continue;
    scalars[key] = val;
  }

  const httpEnabled = scalars.HTTPEnable === "1";
  const httpsEnabled = scalars.HTTPSEnable === "1";
  const socksEnabled = scalars.SOCKSEnable === "1";

  const httpProxy = httpEnabled && scalars.HTTPProxy
    ? buildHostPortProxyUrl(scalars.HTTPProxy, scalars.HTTPPort, "http")
    : null;
  // macOS HTTPSProxy is an HTTP CONNECT proxy unless a scheme is explicitly provided.
  const httpsProxy = httpsEnabled && scalars.HTTPSProxy
    ? buildHostPortProxyUrl(scalars.HTTPSProxy, scalars.HTTPSPort, "http")
    : null;
  const socksProxy = socksEnabled && scalars.SOCKSProxy
    ? buildHostPortProxyUrl(scalars.SOCKSProxy, scalars.SOCKSPort, "socks5")
    : null;

  const allProxy = !httpProxy && !httpsProxy && socksProxy ? socksProxy : null;
  if (!httpProxy && !httpsProxy && !allProxy) return null;

  return {
    httpProxy,
    httpsProxy,
    allProxy,
    noProxy: parseWindowsProxyOverride(exceptions.join(",")),
  };
}

function parseWindowsProxyOverride(raw) {
  const out = [];
  const seen = new Set();
  const add = (entry) => {
    if (!entry) return;
    const key = entry.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(entry);
  };
  for (const required of REQUIRED_NO_PROXY) add(required);
  for (const token of String(raw || "").split(/[;,]/)) {
    add(convertOverrideToken(token));
  }
  return out.join(",");
}

function parseWindowsProxyOutput(output) {
  if (typeof output !== "string" || !output.trim()) return null;
  let proxyEnable = null;
  let proxyServer = null;
  let proxyOverride = "";
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^(ProxyEnable|ProxyServer|ProxyOverride)\s+REG_[A-Z_]+\s*(.*)$/i);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const val = (match[2] || "").trim();
    if (key === "proxyenable") proxyEnable = val;
    else if (key === "proxyserver") proxyServer = val;
    else if (key === "proxyoverride") proxyOverride = val;
  }
  const enabled = proxyEnable === "0x1" || proxyEnable === "1";
  if (!enabled || !proxyServer) return null;
  const parsed = parseWindowsProxyServer(proxyServer);
  if (!parsed) return null;
  return {
    ...parsed,
    noProxy: parseWindowsProxyOverride(proxyOverride),
  };
}

function mergeNoProxy(existing, extra) {
  const out = [];
  const seen = new Set();
  const addAll = (text) => {
    for (const part of String(text || "").split(/[;,]/)) {
      const cleaned = part.trim();
      if (!cleaned) continue;
      const key = cleaned.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(cleaned);
    }
  };
  addAll(existing);
  addAll(extra);
  for (const required of REQUIRED_NO_PROXY) addAll(required);
  return out.join(",");
}

function mergeSystemProxyEnv(baseEnv, proxyInfo) {
  const source = baseEnv && typeof baseEnv === "object" ? baseEnv : process.env;
  const out = { ...source };
  if (!proxyInfo || typeof proxyInfo !== "object") return out;
  if (systemProxyDisabled(out)) return out;
  if (hasExplicitProxyEnv(out)) return out;

  const setKey = (preferredName, value) => {
    if (!value) return;
    const existingKey = findEnvKey(out, preferredName);
    out[existingKey || preferredName] = value;
  };

  if (proxyInfo.httpProxy) setKey("HTTP_PROXY", proxyInfo.httpProxy);
  if (proxyInfo.httpsProxy) setKey("HTTPS_PROXY", proxyInfo.httpsProxy);
  if (proxyInfo.allProxy) setKey("ALL_PROXY", proxyInfo.allProxy);
  if (proxyInfo.httpProxy || proxyInfo.httpsProxy || proxyInfo.allProxy) {
    const existingNoProxyKey = findEnvKey(out, "NO_PROXY");
    const existingNoProxy = existingNoProxyKey ? out[existingNoProxyKey] : "";
    out[existingNoProxyKey || "NO_PROXY"] = mergeNoProxy(existingNoProxy, proxyInfo.noProxy);
  }
  return out;
}

function resetSystemProxyCache() {
  cache = { platform: null, at: 0, value: null, valid: false };
  lastGood = { platform: null, at: 0, value: null };
  inFlight = null;
  inFlightPlatform = null;
}

const resetWindowsSystemProxyCache = resetSystemProxyCache;

function recordProxySuccess(platform, parsed, now) {
  const ts = now();
  cache = { platform, at: ts, value: parsed, valid: true };
  // Clear lastGood when the OS genuinely reports proxy disabled so intentional
  // disable takes effect immediately; only transient command failures use lastGood.
  lastGood = parsed ? { platform, at: ts, value: parsed } : { platform, at: 0, value: null };
  return parsed;
}

function fallbackProxyOnError(platform, now) {
  cache = { platform, at: 0, value: null, valid: false };
  if (lastGood.platform === platform && lastGood.value && now() - lastGood.at <= LAST_GOOD_FALLBACK_TTL_MS) {
    return lastGood.value;
  }
  return null;
}

function readPlatformSystemProxyAsync(targetPlatform, command, args, parser, options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== targetPlatform) return Promise.resolve(null);
  const ttlMs = Number.isFinite(options.ttlMs) ? Math.max(0, options.ttlMs) : DEFAULT_CACHE_TTL_MS;
  const now = typeof options.now === "function" ? options.now : Date.now;
  if (!options.force && cache.valid && cache.platform === targetPlatform && now() - cache.at < ttlMs) {
    return Promise.resolve(cache.value);
  }
  if (inFlight && inFlightPlatform === targetPlatform && !options.force) return inFlight;
  const runner = options.execFile || execFile;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(100, options.timeoutMs) : REG_QUERY_TIMEOUT_MS;
  const queryOnce = () => new Promise((resolve) => {
    try {
      runner(command, args, {
        encoding: "utf8",
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 256 * 1024,
      }, (err, stdout) => {
        if (err) return resolve({ ok: false, parsed: null });
        resolve({ ok: true, parsed: parser(String(stdout || "")) });
      });
    } catch (_) {
      resolve({ ok: false, parsed: null });
    }
  });
  const p = (async () => {
    let attempt = await queryOnce();
    if (!attempt.ok) {
      attempt = await queryOnce();
    }
    if (attempt.ok) return recordProxySuccess(targetPlatform, attempt.parsed, now);
    return fallbackProxyOnError(targetPlatform, now);
  })().finally(() => {
    if (inFlight === p) {
      inFlight = null;
      inFlightPlatform = null;
    }
  });
  inFlight = p;
  inFlightPlatform = targetPlatform;
  return p;
}

function readPlatformSystemProxySync(targetPlatform, command, args, parser, options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== targetPlatform) return null;
  const ttlMs = Number.isFinite(options.ttlMs) ? Math.max(0, options.ttlMs) : DEFAULT_CACHE_TTL_MS;
  const now = typeof options.now === "function" ? options.now : Date.now;
  if (!options.force && cache.valid && cache.platform === targetPlatform && now() - cache.at < ttlMs) {
    return cache.value;
  }
  const runner = options.execFileSync || execFileSync;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(100, options.timeoutMs) : REG_QUERY_TIMEOUT_MS;
  try {
    const stdout = runner(command, args, {
      encoding: "utf8",
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
    });
    const parsed = parser(String(stdout || ""));
    return recordProxySuccess(targetPlatform, parsed, now);
  } catch (_) {
    return fallbackProxyOnError(targetPlatform, now);
  }
}

function readWindowsSystemProxyAsync(options = {}) {
  return readPlatformSystemProxyAsync("win32", "reg.exe", ["query", WIN_INTERNET_SETTINGS_KEY], parseWindowsProxyOutput, options);
}

function readWindowsSystemProxySync(options = {}) {
  return readPlatformSystemProxySync("win32", "reg.exe", ["query", WIN_INTERNET_SETTINGS_KEY], parseWindowsProxyOutput, options);
}

function readMacSystemProxyAsync(options = {}) {
  return readPlatformSystemProxyAsync("darwin", SCUTIL_BIN, ["--proxy"], parseScutilProxyOutput, options);
}

function readMacSystemProxySync(options = {}) {
  return readPlatformSystemProxySync("darwin", SCUTIL_BIN, ["--proxy"], parseScutilProxyOutput, options);
}

function readSystemProxyAsync(options = {}) {
  const platform = options.platform || process.platform;
  if (platform === "win32") return readWindowsSystemProxyAsync(options);
  if (platform === "darwin") return readMacSystemProxyAsync(options);
  return Promise.resolve(null);
}

function readSystemProxySync(options = {}) {
  const platform = options.platform || process.platform;
  if (platform === "win32") return readWindowsSystemProxySync(options);
  if (platform === "darwin") return readMacSystemProxySync(options);
  return null;
}

async function withSystemProxyEnvAsync(baseEnv, options = {}) {
  const source = baseEnv && typeof baseEnv === "object" ? baseEnv : process.env;
  if (options.disabled || systemProxyDisabled(source) || hasExplicitProxyEnv(source)) {
    return { ...source };
  }
  const proxyInfo = await readSystemProxyAsync(options);
  return mergeSystemProxyEnv(source, proxyInfo);
}

function withSystemProxyEnvSync(baseEnv, options = {}) {
  const source = baseEnv && typeof baseEnv === "object" ? baseEnv : process.env;
  if (options.disabled || systemProxyDisabled(source) || hasExplicitProxyEnv(source)) {
    return { ...source };
  }
  const proxyInfo = readSystemProxySync(options);
  return mergeSystemProxyEnv(source, proxyInfo);
}

function proxyEnvFingerprint(env) {
  const source = env && typeof env === "object" ? env : {};
  if (systemProxyDisabled(source)) return "disabled";
  const httpProxy = String(getEnvInsensitive(source, "HTTP_PROXY") || "").trim();
  const httpsProxy = String(getEnvInsensitive(source, "HTTPS_PROXY") || "").trim();
  const allProxy = String(getEnvInsensitive(source, "ALL_PROXY") || "").trim();
  const noProxy = String(getEnvInsensitive(source, "NO_PROXY") || "").trim();
  if (!httpProxy && !httpsProxy && !allProxy) return "direct";
  return JSON.stringify([httpProxy, httpsProxy, allProxy, noProxy]);
}

async function resolveSystemProxyFingerprintAsync(baseEnv, options = {}) {
  const resolved = await withSystemProxyEnvAsync(baseEnv, options);
  return proxyEnvFingerprint(resolved);
}

function redactProxyUrl(raw) {
  const normalized = normalizeProxyUrl(raw, "http");
  if (!normalized) return null;
  try {
    const parsed = new URL(normalized);
    const host = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
    return `${parsed.protocol}//${host}`;
  } catch (_) {
    return null;
  }
}

function countNoProxyEntries(raw) {
  let count = 0;
  for (const part of String(raw || "").split(/[;,]/)) {
    if (part.trim()) count += 1;
  }
  return count;
}

async function describeSystemProxyAsync(baseEnv, options = {}) {
  const sourceEnv = baseEnv && typeof baseEnv === "object" ? baseEnv : process.env;
  if (systemProxyDisabled(sourceEnv)) {
    return {
      enabled: false,
      source: "disabled",
      disabledByEnv: true,
      httpProxy: null,
      httpsProxy: null,
      allProxy: null,
      noProxyCount: 0,
    };
  }
  if (hasExplicitProxyEnv(sourceEnv)) {
    const httpProxy = redactProxyUrl(getEnvInsensitive(sourceEnv, "HTTP_PROXY"));
    const httpsProxy = redactProxyUrl(getEnvInsensitive(sourceEnv, "HTTPS_PROXY"));
    const allProxy = redactProxyUrl(getEnvInsensitive(sourceEnv, "ALL_PROXY"));
    const noProxy = String(getEnvInsensitive(sourceEnv, "NO_PROXY") || "");
    return {
      enabled: Boolean(httpProxy || httpsProxy || allProxy),
      source: "env",
      disabledByEnv: false,
      httpProxy,
      httpsProxy,
      allProxy,
      noProxyCount: countNoProxyEntries(noProxy),
    };
  }
  const platform = options.platform || process.platform;
  const sysProxy = await readSystemProxyAsync({ timeoutMs: 1200, ...options });
  if (sysProxy) {
    const httpProxy = redactProxyUrl(sysProxy.httpProxy);
    const httpsProxy = redactProxyUrl(sysProxy.httpsProxy);
    const allProxy = redactProxyUrl(sysProxy.allProxy);
    return {
      enabled: Boolean(httpProxy || httpsProxy || allProxy),
      source: platform === "darwin" ? "macos" : "windows",
      disabledByEnv: false,
      httpProxy,
      httpsProxy,
      allProxy,
      noProxyCount: countNoProxyEntries(sysProxy.noProxy),
    };
  }
  return {
    enabled: false,
    source: "direct",
    disabledByEnv: false,
    httpProxy: null,
    httpsProxy: null,
    allProxy: null,
    noProxyCount: countNoProxyEntries(getEnvInsensitive(sourceEnv, "NO_PROXY")),
  };
}

module.exports = {
  WIN_INTERNET_SETTINGS_KEY,
  SCUTIL_BIN,
  REQUIRED_NO_PROXY,
  hasExplicitProxyEnv,
  normalizeProxyUrl,
  redactProxyUrl,
  parseWindowsProxyServer,
  parseWindowsProxyOverride,
  parseWindowsProxyOutput,
  parseScutilProxyOutput,
  mergeSystemProxyEnv,
  proxyEnvFingerprint,
  resolveSystemProxyFingerprintAsync,
  describeSystemProxyAsync,
  readWindowsSystemProxyAsync,
  readWindowsSystemProxySync,
  readMacSystemProxyAsync,
  readMacSystemProxySync,
  readSystemProxyAsync,
  readSystemProxySync,
  withSystemProxyEnvAsync,
  withSystemProxyEnvSync,
  resetSystemProxyCache,
  resetWindowsSystemProxyCache,
};
