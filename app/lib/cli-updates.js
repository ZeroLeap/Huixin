"use strict";

// CLI 版本检查与一键更新
// Installed versions are metadata-only; only fixed public latest metadata is cached.
// Updating is explicit, installation-bound, guarded, and verified after process cleanup.

const fs = require("fs");
const path = require("path");
const { catalogEntry, getDefaultHarnessScanner, npmBin, loginHarnessAsync } = require("./harnesses");
const { redactString } = require("../../probes/lib/redact");

const CHECK_TTL = 10 * 60 * 1000;
const checkCaches = new WeakMap();
const updating = new Map();
// Raw incomplete lines never enter API-visible progress objects.
const progressBuffers = new WeakMap();

function parseVer(text) {
  const m = String(text || "").match(/(?:^|[^\dA-Za-z])v?(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?(?=$|[^0-9A-Za-z.-])/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] || 0), ...(m[4] ? [m[4]] : [])] : null;
}

function cmpVer(a, b) {
  for (let i = 0; i < 3; i += 1) {
    const d = (a[i] || 0) - (b[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  if (!a[3] || !b[3]) return a[3] ? -1 : b[3] ? 1 : 0;
  const left = a[3].split("."), right = b[3].split(".");
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    if (left[i] === undefined || right[i] === undefined) return left[i] === undefined ? -1 : 1;
    if (left[i] === right[i]) continue;
    const ln = /^\d+$/.test(left[i]), rn = /^\d+$/.test(right[i]);
    return ln && rn ? Number(left[i]) > Number(right[i]) ? 1 : -1 : ln !== rn ? ln ? -1 : 1 : left[i] > right[i] ? 1 : -1;
  }
  return 0;
}

// 用于比对最新版本的 npm 包名；claude 用 npm 包名做版本比对，但更新走 `claude update` 自更新
function latestSourceFor(item) {
  if (item && item.install && item.install.kind === "npm") return item.install.package;
  if (item && item.id === "claude") return "@anthropic-ai/claude-code";
  return null;
}

function parseLatestJson(log) {
  const text = String(log || "").trim();
  if (!text) return null;
  const line = text.split(/\r?\n/).filter(Boolean).pop();
  try {
    const j = JSON.parse(line);
    const ver = j && (j.latestVersion || j.latest);
    return ver ? String(ver) : null;
  } catch (_) {
    return null;
  }
}

function stripAnsi(text) {
  return String(text || "").replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
}

function lastProgressLine(text) {
  const parts = stripAnsi(text)
    .split(/\r|\n/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  return parts.length ? parts[parts.length - 1].slice(0, 240) : "";
}

function redactUpdateLog(value) {
  return redactString(String(value || ""))
    .replace(/\bAuthorization\s*[:=]\s*[^\r\n]+/gi, "Authorization: [REDACTED]")
    .replace(/\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|ACCESS_KEY|COOKIE))\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1=[REDACTED]")
    .replace(/:\/\/[^\s/@]+@/g, "://[REDACTED]@");
}

function inferPhase(text) {
  const s = String(text || "").toLowerCase();
  if (/successfully updated|update complete|已更新到|updated from/.test(s)) return "done";
  if (/extract|unpack|installing|写入|解压|reify:link/.test(s)) return "install";
  if (/download|下载|fetch|reify:download/.test(s)) return "download";
  if (/check(?:ing)? for updates|查询最新|looking for/.test(s)) return "check";
  return "";
}

function extractPercent(text) {
  const src = stripAnsi(text);
  const pairs = [...src.matchAll(/(\d+(?:\.\d+)?)\s*(K|M|G)i?B\s*\/\s*(\d+(?:\.\d+)?)\s*(K|M|G)i?B/gi)];
  if (pairs.length) {
    const m = pairs[pairs.length - 1];
    const unit = { k: 1, m: 1024, g: 1024 * 1024 };
    const a = Number(m[1]) * (unit[m[2].toLowerCase()] || 1);
    const b = Number(m[3]) * (unit[m[4].toLowerCase()] || 1);
    if (b > 0) return Math.max(0, Math.min(99, Math.round((a / b) * 100)));
  }
  const pcts = [...src.matchAll(/(\d{1,3}(?:\.\d+)?)\s*%/g)]
    .map((m) => Number(m[1]))
    .filter((n) => Number.isFinite(n) && n >= 0 && n <= 100);
  if (pcts.length) return Math.round(pcts[pcts.length - 1]);
  return null;
}

function parseCliProgress(chunk, prev) {
  const cur = prev && typeof prev === "object" ? prev : {};
  const buffered = progressBuffers.get(cur) || { pending: "", suppressed: false };
  let pending = buffered.pending, suppressed = buffered.suppressed, text = "";
  for (const part of String(chunk || "").split(/([\r\n])/)) {
    if (part === "\r" || part === "\n") {
      text += suppressed ? "[更新输出行过长，已隐藏]\n" : pending + "\n";
      pending = ""; suppressed = false;
    } else if (!suppressed) {
      pending += part;
      if (pending.length > 16384) { pending = ""; suppressed = true; }
    }
  }
  text = stripAnsi(text);
  const log = ((cur.log || "") + redactUpdateLog(text)).slice(-4000);
  const line = lastProgressLine(log) || cur.line || "";
  const phase = inferPhase(text) || cur.phase || "run";
  let percent = cur.percent == null ? null : cur.percent;
  const extracted = extractPercent(text);
  if (extracted != null) percent = extracted;
  if (phase === "done") percent = 100;
  const result = { percent, line, phase, log };
  progressBuffers.set(result, { pending, suppressed });
  return result;
}

function snapshotUpdate(id) {
  const row = updating.get(id);
  if (!row || typeof row !== "object") return { id, running: false };
  return {
    id,
    running: true,
    percent: row.percent == null ? null : row.percent,
    phase: row.phase || "run",
    line: row.line || "",
    log: row.log || "",
    startedAt: row.at,
    elapsedMs: Date.now() - row.at,
    needsCleanup: Boolean(row.needsCleanup),
    ...(row.cleanup ? { cleanup: row.cleanup } : {}),
  };
}

function npmCommandFor(platform, options) {
  if (options && typeof options.npmCommand === "string" && options.npmCommand) return options.npmCommand;
  if (platform === "win32") return process.platform === "win32" ? npmBin() : "npm.cmd";
  return "npm";
}

function planCliUpdate(item, current, options = {}) {
  const platform = options.platform || process.platform;
  if (!item) return { error: "未知终端", statusCode: 404 };
  if (!current || !current.found) {
    return { error: "该终端未安装，无法更新；可用一键安装", statusCode: 400 };
  }
  if (item.selfUpdate && current.command) {
    return { command: current.command, args: ["update"] };
  }
  if (item.install && item.install.kind === "npm") {
    const prefix = npmInstallPrefix(item, current, options);
    if (!prefix) return { error: "当前可执行文件未证明属于已知 npm 安装目录", statusCode: 400 };
    return { command: npmCommandFor(platform, options), prefix, args: ["install", "-g", item.install.package + "@latest", "--prefix=" + prefix, "--registry=https://registry.npmjs.org"] };
  }
  if (item.install && item.install.kind === "ps1") {
    if (platform !== "win32") {
      return { error: "该终端当前平台不支持 PowerShell 更新脚本，请使用原生更新渠道", statusCode: 400 };
    }
    return {
      command: "powershell.exe",
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `irm ${item.install.url} | iex`],
    };
  }
  return { error: "该终端没有可用的更新渠道", statusCode: 400 };
}

function latestSpec(item, current, options = {}) {
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const installed = parseVer(current && current.versionText);
  const reference = installed && installed[3] ? { channel: "stable-reference" } : {};
  if (item.id === "kimi" && (!installed || installed[0] < 2)) return null;
  if (item.id === "opencode" && installed && installed[0] !== 1) return null;
  if (item.id === "grok") return installed && installed[3] ? null : { id: item.id, kind: "text", url: "https://x.ai/cli/stable", channel: "stable-reference" };
  if (item.id === "kimi") return { id: item.id, kind: "text", url: "https://code.kimi.com/kimi-code/latest", ...reference };
  if (item.id === "antigravity") {
    if (!["x64", "arm64"].includes(arch)) return null;
    const osTag = platform === "win32" ? "windows" : platform === "darwin" ? "darwin" : null;
    if (!osTag) return null;
    return {
      id: item.id,
      kind: "manifest",
      url: "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/" + osTag + "_" + (arch === "arm64" ? "arm64" : "amd64") + ".json",
      ...reference,
    };
  }
  const pkg = latestSourceFor(item);
  return pkg ? { id: item.id, kind: "npm", package: pkg, url: "https://registry.npmjs.org/" + encodeURIComponent(pkg) + "/latest", ...reference, ...(item.id === "claude" ? { channel: "stable-reference" } : {}) } : null;
}

// Fixed public endpoints only: no npm process, npmrc, CLI self-check, or auth headers.
async function readPublicLatest(spec) {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 8000);
  let response;
  try {
    response = await fetch(spec.url, { signal: controller.signal, redirect: "error", headers: { accept: spec.kind === "text" ? "text/plain" : "application/json" } });
    if (!response.ok || Number(response.headers.get("content-length") || 0) > 128 * 1024) return null;
    const reader = response.body.getReader(); const chunks = []; let length = 0;
    try { for (;;) { const value = await reader.read(); if (value.done) break; length += value.value.length; if (length > 128 * 1024) { await reader.cancel(); return null; } chunks.push(Buffer.from(value.value)); } }
    finally { reader.releaseLock(); }
    const text = Buffer.concat(chunks).toString("utf8").trim();
    return spec.kind === "text" ? text : JSON.parse(text).version || null;
  } catch (_) { return null; }
  finally { clearTimeout(timer); if (response && response.body && !response.body.locked) await response.body.cancel().catch(() => {}); }
}

function scannerFor(options) { return options && options.scanner || getDefaultHarnessScanner(); }
function cacheFor(scanner) { if (!checkCaches.has(scanner)) checkCaches.set(scanner, new Map()); return checkCaches.get(scanner); }
async function scanVersions(scanner, force, options, allowUpdatingId) {
  const getCommands = () => Object.fromEntries(Object.entries(options && typeof options.getConnections === "function" ? options.getConnections() : {}).filter(([, row]) => row && typeof row.command === "string" && row.command).map(([id, row]) => [id, row.command]));
  if (scanner.scanVersionsAsync) {
    const commands = getCommands(), rows = await scanner.scanVersionsAsync(Boolean(force), { commands, allowUpdatingId });
    const confirmed = getCommands();
    if (JSON.stringify(commands) !== JSON.stringify(confirmed)) return scanner.scanVersionsAsync(true, { commands: confirmed, allowUpdatingId });
    return rows;
  }
  throw Object.assign(new Error("当前探测器不支持无凭据版本检查"), { code: "CLI_VERSION_SCAN_UNSUPPORTED", statusCode: 501 });
}
async function latestFor(item, current, force, options, scanner) {
  const now = options && options.now || Date.now, spec = latestSpec(item, current, options);
  if (!spec) return { spec: null, version: null, error: "尚未确认当前安装渠道的最新版本来源" };
  const cache = cacheFor(scanner), key = spec.id + ":" + spec.url;
  let entry = cache.get(key);
  if (entry && entry.promise) return entry.promise;
  if (!force && entry && now() - entry.at < CHECK_TTL) return entry.value;
  entry = { at: now(), promise: null };
  entry.promise = Promise.resolve().then(async () => {
    let raw;
    try { raw = options && options.latestReader ? await options.latestReader(spec) : options && options.npmViewLatest && spec.kind === "npm" ? await options.npmViewLatest(spec.package) : await readPublicLatest(spec); }
    catch (_) { raw = null; }
    const version = typeof raw === "string" && /^v?\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(raw.trim()) && parseVer(raw) ? raw.trim().replace(/^v/, "") : null;
    entry.value = { spec, version, error: version ? null : "无法查询最新版本（离线、源不可用或版本格式未知）" }; entry.at = now(); entry.promise = null;
    return entry.value;
  });
  cache.set(key, entry); return entry.promise;
}

function extractPosixNpmPrefix(filePath, pkgName) {
  const normalized = path.posix.normalize(String(filePath || "").replace(/\\/g, "/"));
  if (!path.posix.isAbsolute(normalized)) return null;
  const marker = "/lib/node_modules/" + pkgName;
  const idx = normalized.indexOf(marker);
  if (idx <= 0) return null;
  const after = normalized.slice(idx + marker.length);
  if (after && !after.startsWith("/")) return null;
  const prefix = normalized.slice(0, idx);
  return prefix.length > 1 && path.posix.isAbsolute(prefix) ? prefix : null;
}

function npmInstallPrefix(item, current, options = {}) {
  if (!item || !item.install || item.install.kind !== "npm") return null;
  const rawCommand = current && typeof current.command === "string" ? current.command.trim() : "";
  if (!rawCommand) return null;
  const platform = options.platform || process.platform;
  if (platform === "win32") {
    const command = path.resolve(rawCommand).toLowerCase();
    const npmRoots = (item.knownPaths || []).filter(file => /[\\/]npm[\\/][^\\/]+\.cmd$/i.test(file)).map(file => path.dirname(path.resolve(file)));
    return npmRoots.find(root => command === path.join(root, item.bins[0] + ".cmd").toLowerCase() || command.startsWith(path.join(root, "node_modules", item.install.package).toLowerCase() + path.sep)) || null;
  }
  const normalized = path.posix.normalize(rawCommand.replace(/\\/g, "/"));
  if (!path.posix.isAbsolute(normalized)) return null;
  const directPrefix = extractPosixNpmPrefix(normalized, item.install.package);
  if (directPrefix) return directPrefix;

  const realpathSync = options.realpathSync || fs.realpathSync;
  try {
    const real = realpathSync(normalized);
    const resolvedPrefix = extractPosixNpmPrefix(real, item.install.package);
    if (resolvedPrefix) return resolvedPrefix;
  } catch (_) {}

  // Fallback for non-symlink POSIX bin shims under `<prefix>/bin/<bin>` whose
  // matching `<prefix>/lib/node_modules/<package>/package.json` is installed.
  const binDir = path.posix.dirname(normalized);
  const binName = path.posix.basename(normalized);
  const bins = Array.isArray(item.bins) ? item.bins : [];
  if (path.posix.basename(binDir) === "bin" && bins.includes(binName)) {
    const candidatePrefix = path.posix.dirname(binDir);
    if (candidatePrefix.length > 1 && path.posix.isAbsolute(candidatePrefix)) {
      const existsSync = options.existsSync || fs.existsSync;
      const pkgJson = path.posix.join(candidatePrefix, "lib/node_modules", item.install.package, "package.json");
      try {
        if (existsSync(pkgJson)) return candidatePrefix;
      } catch (_) {}
    }
  }
  return null;
}

function updateSupport(item, current, options = {}) {
  if (!current || !current.found) return { supported: false, reason: "尚未安装此智能体" };
  if (!latestSpec(item, current, options)) return { supported: false, reason: "当前安装渠道未确认，请在原生应用或官方渠道更新" };
  if (item.selfUpdate && current.command) return { supported: true, reason: null };
  if (item.install && item.install.kind === "npm") {
    if (parseVer(current.versionText) && parseVer(current.versionText)[3]) return { supported: false, reason: "当前为预发布渠道，请使用原安装渠道更新，不能自动切换到稳定版" };
    if (npmInstallPrefix(item, current, options)) return { supported: true, reason: null };
    return { supported: false, reason: "当前可执行文件未证明属于 npm 全局安装，请使用该安装渠道更新" };
  }
  return { supported: false, reason: "当前安装方式尚未接通受控更新" };
}

async function checkCliUpdates(force, options = {}) {
  const scanner = scannerFor(options), now = options.now || Date.now;
  const scanned = await scanVersions(scanner, force, options);
  const scanError = scanner.status && scanner.status().error;
  return Promise.all(scanned.map(async current => {
    const item = catalogEntry(current.id) || { id: current.id }, support = updateSupport(item, current, options);
    const out = { id: current.id, name: current.name, found: Boolean(current.found), installed: current.versionText || "", installedVer: parseVer(current.versionText),
      command: current.command || null, installedCommand: current.command || null, connectionCommand: current.connectionCommand || null, matchesConnection: Boolean(current.matchesConnection),
      package: latestSourceFor(item), latest: null, updateAvailable: false, updating: updating.has(current.id), needsCleanup: Boolean(updating.get(current.id) && updating.get(current.id).needsCleanup), checkedAt: new Date(now()).toISOString(), error: null,
      updateSupported: support.supported, updateReason: support.reason, checkState: current.found ? "unknown" : "not_installed" };
    if (!current.found) return out;
    const latest = await latestFor(item, current, force, options, scanner);
    out.latest = latest.version; out.error = latest.error; out.sourceKind = latest.spec && latest.spec.kind || "unsupported";
    out.versionChannel = latest.spec && latest.spec.channel || "default"; out.channelVerified = !(latest.spec && latest.spec.channel);
    if (latest.version && out.installedVer && !scanError) { out.updateAvailable = cmpVer(parseVer(latest.version), out.installedVer) > 0; out.checkState = out.channelVerified ? out.updateAvailable ? "available" : "up_to_date" : out.updateAvailable ? "stable_reference_available" : "stable_reference_current"; }
    if (scanError) { out.error = "本机版本读取失败，保留上次结果"; out.updateSupported = false; out.updateReason = out.error; }
    if (out.updating) out.checkState = "updating";
    return out;
  }));
}

async function updateCli(id, options) {
  const now = options && options.now || Date.now;
  const childRunner = options && options.runChild || require("./cli-update-runner").runCliUpdate;
  const item = catalogEntry(id);
  if (!item) {
    const err = new Error("未知终端");
    err.statusCode = 404;
    throw err;
  }
  const held = updating.get(id);
  if (options && options.cleanupOnly && !held) return { ok: false, verified: false, updated: false, cleaned: true, cleanupOnly: true, needsCleanup: false, retryUpdateRequired: true };
  if (held && held.needsCleanup && !held.cleanupRetrying) {
    held.cleanupRetrying = true;
    try {
      const cleanup = typeof held.retryCleanup === "function" ? await held.retryCleanup() : held.cleanup;
      held.cleanup = cleanup;
      if (cleanup && cleanup.verified) updating.delete(id);
      return { ok: false, verified: false, updated: false, cleaned: Boolean(cleanup && cleanup.verified), cleanupOnly: true, needsCleanup: !(cleanup && cleanup.verified), retryUpdateRequired: Boolean(cleanup && cleanup.verified), cleanup, error: cleanup && cleanup.verified ? "cleanup_complete_retry_update_explicitly" : "update_cleanup_incomplete" };
    } finally { held.cleanupRetrying = false; }
  }
  if (held) {
    const err = new Error("正在更新中");
    err.statusCode = 409;
    throw err;
  }
  const scanner = scannerFor(options);
  const assertIdle = options && options.assertIdle || (() => {});
  assertIdle(id);
  // Reserve synchronously, before any metadata request can yield to a second click.
  updating.set(id, {
    at: now(),
    percent: null,
    phase: "start",
    line: "正在启动更新…",
    log: "",
  });
  try {
    const current = (await scanVersions(scanner, true, options, id)).find(h => h.id === id);
    if (scanner.status && scanner.status().error) throw Object.assign(new Error("本机版本读取未确认，未启动更新"), {statusCode:503, code:"CLI_UPDATE_VERSION_UNKNOWN"});
    const support = updateSupport(item, current, options);
    if (!support.supported) throw Object.assign(new Error(support.reason), { statusCode: 400, code: "CLI_UPDATE_UNSUPPORTED" });
    const latest = await latestFor(item, current, false, options, scanner);
    if (!latest.version || !parseVer(current.versionText)) throw Object.assign(new Error("无法确认当前安装版本或最新版本，未启动更新"), { statusCode: 503, code: "CLI_UPDATE_VERSION_UNKNOWN" });
    const before = current.versionText || "";
    const channelInfo = { versionChannel: latest.spec && latest.spec.channel || "default", channelVerified: !(latest.spec && latest.spec.channel) };
    if (cmpVer(parseVer(before), parseVer(latest.version)) >= 0) return { ok: true, verified: true, updated: false, before, after: before, targetVersion: latest.version, ...channelInfo, exitCode: null, log: "当前已达到所查询来源版本" };
    const plan = planCliUpdate(item, current, options);
    if (plan.error) throw Object.assign(new Error(plan.error), { statusCode: plan.statusCode || 400 });
    if (id === "kimi") plan.args = ["upgrade", "--yes"];
    const liveConnections = options && options.getConnections && options.getConnections() || {};
    const liveCommand = liveConnections[id] && liveConnections[id].command || null;
    if ((current.connectionCommand || null) !== liveCommand) throw Object.assign(new Error("智能体命令配置已变化，请重新检查版本"), {statusCode:409,code:"CLI_UPDATE_BINDING_CHANGED"});
    assertIdle(id);
    let progress = {}, receivedOutput = false;
    const result = await childRunner(plan.command, plan.args, 300000, (chunk) => {
      receivedOutput = true;
      const cur = updating.get(id);
      if (!cur || typeof cur !== "object") return;
      progress = parseCliProgress(chunk, progress);
      updating.set(id, { ...cur, ...progress });
    });
    progress = parseCliProgress("\n", progress);
    const safeLog = receivedOutput ? progress.log : redactUpdateLog(result.log);
    const cleanup = result.cleanup || { verified: Number.isInteger(result.code) && !result.timedOut, rootProcessExitConfirmed: Number.isInteger(result.code), observedReleased: Number.isInteger(result.code),
      scope: "injected-runner-reported-root-exit-only", coverageIncomplete: true, unobservedDescendants: "unknown", remaining: [] };
    if (!cleanup.verified) {
      updating.set(id, { ...updating.get(id), phase: "cleanup_failed", needsCleanup: true, cleanup, retryCleanup: result.retryCleanup,
        line: "更新进程清理尚未确认，请重试清理", log: safeLog.slice(-4000) });
      return { ok: false, verified: false, before, after: "", targetVersion: latest.version, exitCode: result.code, error: "update_cleanup_incomplete", needsCleanup: true, cleanup, log: safeLog.slice(-8000) };
    }
    const detected = (await scanVersions(scanner, true, options, id)).find(h => h.id === id) || {};
    const after = detected.versionText || "";
    const platform = options && options.platform || process.platform;
    const sameCommand = typeof current.command === "string" && typeof detected.command === "string" && (
      platform === "win32"
        ? path.resolve(current.command).toLowerCase() === path.resolve(detected.command).toLowerCase()
        : path.posix.normalize(current.command) === path.posix.normalize(detected.command)
    );
    const verified = Boolean(result.ok && !result.timedOut && result.code === 0 && !(scanner.status && scanner.status().error) && sameCommand && parseVer(after) && cmpVer(parseVer(after), parseVer(latest.version)) >= 0);
    return {
      ok: verified,
      verified,
      versionVerified: verified,
      cleanup,
      updated: verified,
      targetVersion: latest.version,
      ...channelInfo,
      ...(!verified ? { error: result.ok ? "update_version_unconfirmed" : "update_process_failed" } : {}),
      exitCode: result.code,
      log: safeLog.slice(-8000),
      before,
      after,
      command: plan.command,
      args: plan.args,
    };
  } finally {
    if (!(updating.get(id) && updating.get(id).needsCleanup)) updating.delete(id);
  }
}

function assertCliIdle(relay, id) {
  const state = relay.store && relay.store.state || {};
  const taskEngine = task => task && (task.engine || task.input && task.input.engine || state.sessions && state.sessions[task.sessionId] && state.sessions[task.sessionId].engine);
  const activeTask = Object.values(state.tasks || {}).some(task => ["queued", "running", "stopping"].includes(task.status) && taskEngine(task) === id);
  const activeRuntime = [...(relay.runtimes && relay.runtimes.values() || [])].some(runtime => (runtime.engineId || runtime.engine || runtime.session && runtime.session.engine) === id);
  const activeJob = [...(relay.jobs && relay.jobs.values() || [])].some(job => (job.engineId || job.engine || job.task && taskEngine(job.task)) === id);
  const temporary = relay.registry && relay.registry.temporaryAdapterStatus ? relay.registry.temporaryAdapterStatus() : { remaining: 0, handles: [] };
  const helper = temporary.remaining && (!temporary.handles || !temporary.handles.length || temporary.handles.some(handle => handle.engineId === id));
  if (activeTask || activeRuntime || activeJob || helper || relay.harnessScanner && relay.harnessScanner.status && relay.harnessScanner.status().scanning) throw Object.assign(new Error("该智能体有任务、会话资源或探测正在使用，请空闲后更新"), { code: "CLI_UPDATE_BUSY", statusCode: 409 });
}

function attachCliUpdates(relay, options = {}) {
  const shared = { ...options, scanner: options.scanner || relay.harnessScanner, getConnections: () => {
    const configured = { ...(relay.store && relay.store.state.connections || {}) };
    for (const row of relay.registry && relay.registry.list ? relay.registry.list() : []) if (row && row.command && !(configured[row.id] && configured[row.id].command)) configured[row.id] = { ...(configured[row.id] || {}), command: row.command };
    return configured;
  } };
  relay.checkCliUpdates = opts => checkCliUpdates(Boolean(opts && opts.force), shared);
  relay.updateCli = async (id, request = {}) => {
    if (typeof relay.closeStandbyRuntimes === "function") await relay.closeStandbyRuntimes(id);
    if (relay.closing || relay.appExitScheduled || relay.store?.state?.restartRecovery) {
      throw Object.assign(new Error("服务正在关闭或重启，请稍后再更新终端"), { code: "CLI_UPDATE_BUSY", statusCode: 409 });
    }
    return updateCli(id, { ...shared, cleanupOnly: request.cleanupOnly === true, assertIdle: engine => assertCliIdle(relay, engine) });
  };
  relay.cliIsUpdating = id => updating.has(id);
  relay.cliUpdateSummary = () => ({ runningCount: updating.size, ids: [...updating.keys()], cleanupPendingIds: [...updating].filter(([, row]) => row.needsCleanup).map(([id]) => id) });
  relay.cliUpdateStatus = (id) => snapshotUpdate(id);
  relay.loginCli = (id) => loginHarnessAsync(id, { scanner: relay.harnessScanner });
}

module.exports = {
  attachCliUpdates,
  checkCliUpdates,
  updateCli,
  planCliUpdate,
  npmInstallPrefix,
  latestSpec,
  updateSupport,
  parseLatestJson,
  parseCliProgress,
  extractPercent,
  snapshotUpdate,
  assertCliIdle,
  isCliUpdating: id => updating.has(id),
  readPublicLatest,
};
