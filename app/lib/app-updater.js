"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const WATCH_DIRS = [
  { rel: "app/lib", category: "backend", extensions: new Set([".js", ".cjs", ".mjs"]) },
  { rel: "probes", category: "backend", extensions: new Set([".js", ".cjs", ".mjs"]) },
  { rel: "v05", category: "frontend", extensions: new Set([".html", ".js", ".css"]) },
  { rel: "desktop", category: "desktop", extensions: new Set([".cjs", ".js"]) },
];

const WATCH_FILES = [
  { rel: "tools/mh-local-app.cjs", category: "backend" },
  { rel: "tools/start-mh-app.ps1", category: "backend" },
  { rel: "package.json", category: "backend" },
];

const SKIP_DIRS = new Set(["node_modules", ".git", ".artifacts", ".mh-local-app", "dist", "coverage"]);

function toPosix(relPath) {
  return String(relPath || "").replace(/\\/g, "/");
}

function sourceStamp(absPath) {
  try {
    const stat = fs.statSync(absPath);
    return stat.isFile() ? [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":") : null;
  } catch (_) {
    return null;
  }
}

function hashFileWithCache(absPath, statCache, stamp = sourceStamp(absPath)) {
  if (!stamp) {
    statCache.delete(absPath);
    return null;
  }
  const cached = statCache.get(absPath);
  if (cached?.stamp === stamp) return cached.sha256;
  let buf;
  try {
    buf = fs.readFileSync(absPath);
  } catch (_) {
    return null;
  }
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  statCache.set(absPath, { stamp, sha256 });
  return sha256;
}

function walkDir(rootDir, currentDir, extensions, category, out, readVersion) {
  let entries;
  try {
    entries = fs.readdirSync(currentDir, { withFileTypes: true });
  } catch (_) {
    return;
  }
  for (const entry of entries) {
    if (!entry || !entry.name) continue;
    if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
    const abs = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      walkDir(rootDir, abs, extensions, category, out, readVersion);
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!extensions.has(ext)) continue;
    const version = readVersion(abs);
    if (!version) continue;
    const rel = toPosix(path.relative(rootDir, abs));
    out.set(rel, { ...version, category, abs });
  }
}

function collectSources(workspaceRoot, readVersion) {
  const root = path.resolve(workspaceRoot);
  const files = new Map();
  for (const dirSpec of WATCH_DIRS) {
    const absDir = path.join(root, dirSpec.rel);
    if (fs.existsSync(absDir)) {
      walkDir(root, absDir, dirSpec.extensions, dirSpec.category, files, readVersion);
    }
  }
  for (const fileSpec of WATCH_FILES) {
    const abs = path.join(root, fileSpec.rel);
    const version = readVersion(abs);
    if (version) {
      files.set(toPosix(fileSpec.rel), { ...version, category: fileSpec.category, abs });
    }
  }
  return files;
}

function scanWorkspaceSources(workspaceRoot, statCache = new Map()) {
  return collectSources(workspaceRoot, abs => {
    const sha256 = hashFileWithCache(abs, statCache);
    return sha256 && { sha256 };
  });
}

function snapshotFingerprint(files) {
  const hash = crypto.createHash("sha256");
  const keys = [...files.keys()].sort();
  for (const key of keys) {
    hash.update(key);
    hash.update(":");
    const file = files.get(key);
    hash.update(file.stamp || file.sha256);
    hash.update("\n");
  }
  return hash.digest("hex").slice(0, 16);
}

function diffSnapshots(bootFiles, currentFiles) {
  const changed = [];
  let backendChanged = false;
  let frontendChanged = false;
  let desktopChanged = false;

  const markCategory = (category) => {
    if (category === "backend") backendChanged = true;
    else if (category === "frontend") frontendChanged = true;
    else if (category === "desktop") desktopChanged = true;
  };

  for (const [rel, cur] of currentFiles.entries()) {
    const prev = bootFiles.get(rel);
    if (!prev || (prev.stamp || prev.sha256) !== (cur.stamp || cur.sha256)) {
      changed.push({ rel, category: cur.category, abs: cur.abs, exists: true });
      markCategory(cur.category);
    }
  }
  for (const [rel, prev] of bootFiles.entries()) {
    if (!currentFiles.has(rel)) {
      changed.push({ rel, category: prev.category, abs: prev.abs, exists: false });
      markCategory(prev.category);
    }
  }
  changed.sort((a, b) => a.rel.localeCompare(b.rel));
  return {
    available: changed.length > 0,
    backendChanged,
    frontendChanged,
    desktopChanged,
    changedCount: changed.length,
    changedEntries: changed,
    changedFiles: changed.slice(0, 8).map((item) => item.rel),
    fingerprint: snapshotFingerprint(currentFiles),
  };
}

function validateJsSyntax(workspaceRoot, changedEntries) {
  for (const item of changedEntries || []) {
    if (!item.exists) continue;
    if (item.category !== "backend" && item.category !== "desktop") continue;
    if (!/\.(?:js|cjs)$/i.test(item.rel)) continue;
    const abs = item.abs || path.join(workspaceRoot, item.rel);
    let src;
    try {
      src = fs.readFileSync(abs, "utf8");
    } catch (err) {
      return { ok: false, file: item.rel, message: err && err.message || "无法读取文件" };
    }
    const stripped = src.replace(/^#!.*\r?\n/, "\n");
    try {
      new vm.Script(`(function(exports, require, module, __filename, __dirname){\n${stripped}\n})`, {
        filename: item.rel,
      });
    } catch (err) {
      return {
        ok: false,
        file: item.rel,
        message: err && err.message ? err.message : String(err),
      };
    }
  }
  return { ok: true };
}

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

async function waitForPidExit(pid, options = {}) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return true;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 15000;
  const pollMs = Number.isFinite(options.pollMs) ? options.pollMs : 50;
  const deadline = Date.now() + timeoutMs;
  while (isPidAlive(num)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return true;
}

function cleanRestartEnv(sourceEnv = process.env) {
  const blocked = new Set(["ELECTRON_RUN_AS_NODE", "ELECTRON_NO_ATTACH_CONSOLE", "NODE_OPTIONS"]);
  const seen = new Set();
  const out = {};
  for (const [key, value] of Object.entries(sourceEnv || {})) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (blocked.has(upper)) continue;
    if (process.platform === "win32") {
      if (seen.has(upper)) continue;
      seen.add(upper);
    }
    out[key] = value;
  }
  return out;
}

function createAppUpdateTracker(options = {}) {
  const workspaceRoot = path.resolve(options.workspaceRoot || path.resolve(__dirname, "../.."));
  const bootId = String(options.bootId || crypto.randomUUID());
  const onRestart = typeof options.onRestart === "function" ? options.onRestart : null;
  const onShutdown = typeof options.onShutdown === "function" ? options.onShutdown : null;
  const onRelaunchDesktop = typeof options.onRelaunchDesktop === "function" ? options.onRelaunchDesktop : null;
  const debounceMs = Number.isFinite(options.debounceMs) ? Math.max(50, options.debounceMs) : 800;
  const now = typeof options.now === "function" ? options.now : () => new Date().toISOString();
  const statCache = new Map();
  // Freeze the inventory before listening, but don't synchronously read every
  // source file. A change during warmup must never become the new baseline.
  const bootVersions = new Map();
  const bootFiles = collectSources(workspaceRoot, abs => {
    const stamp = sourceStamp(abs);
    if (stamp) bootVersions.set(abs, { stamp });
    return stamp && { stamp };
  });
  const bootFingerprint = snapshotFingerprint(bootFiles);
  const listeners = new Set();
  const watchers = [];
  let closed = false;
  let restarting = false;
  let pendingRestart = null;
  let pendingShutdown = null;
  let debounceTimer = null;
  let lastDiff = {
    available: false,
    backendChanged: false,
    frontendChanged: false,
    desktopChanged: false,
    changedCount: 0,
    changedEntries: [],
    changedFiles: [],
    fingerprint: bootFingerprint,
  };
  let detectedAt = null;

  async function warmBootHashes() {
    for (const [abs, original] of bootVersions) {
      if (closed) return;
      if (sourceStamp(abs) !== original.stamp) continue;
      let bytes;
      try {
        bytes = await fs.promises.readFile(abs);
      } catch (_) {
        // No trustworthy original bytes. Treat a later stamp change as a diff.
        continue;
      }
      if (closed) return;
      if (sourceStamp(abs) === original.stamp) {
        original.sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
      }
    }
  }

  function currentVersion(abs) {
    const stamp = sourceStamp(abs);
    if (!stamp) return null;
    const original = bootVersions.get(abs);
    if (original?.stamp === stamp) return { stamp };
    const sha256 = hashFileWithCache(abs, statCache, stamp);
    // A save/revert with identical contents restores the original fingerprint.
    if (sha256 && original?.sha256 === sha256) return { stamp: original.stamp };
    return sha256 ? { sha256 } : { stamp };
  }

  function publicStatus() {
    return {
      supported: true,
      canRestart: Boolean(onRestart),
      canShutdown: Boolean(onShutdown),
      canRelaunchDesktop: Boolean(onRelaunchDesktop),
      available: lastDiff.available,
      restarting,
      bootId,
      bootFingerprint,
      fingerprint: lastDiff.fingerprint,
      backendChanged: lastDiff.backendChanged,
      frontendChanged: lastDiff.frontendChanged,
      desktopChanged: lastDiff.desktopChanged,
      changedCount: lastDiff.changedCount,
      changedFiles: lastDiff.changedFiles.slice(),
      detectedAt,
    };
  }

  function notify() {
    const snap = publicStatus();
    for (const fn of [...listeners]) {
      try { fn(snap); } catch (_) {}
    }
  }

  function checkNow() {
    if (closed) return publicStatus();
    const prevKey = `${lastDiff.available}:${lastDiff.fingerprint}:${restarting}`;
    const currentFiles = collectSources(workspaceRoot, currentVersion);
    const next = diffSnapshots(bootFiles, currentFiles);
    if (next.available && !lastDiff.available) detectedAt = now();
    else if (!next.available) detectedAt = null;
    else if (next.fingerprint !== lastDiff.fingerprint) detectedAt = now();
    lastDiff = next;
    const nextKey = `${lastDiff.available}:${lastDiff.fingerprint}:${restarting}`;
    if (nextKey !== prevKey) notify();
    return publicStatus();
  }

  function scheduleCheck() {
    if (closed) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      checkNow();
    }, debounceMs);
    if (typeof debounceTimer.unref === "function") debounceTimer.unref();
  }

  function startWatching() {
    if (options.watch === false) return;
    const watchTargets = [
      ...WATCH_DIRS.map((d) => ({ dir: path.join(workspaceRoot, d.rel), recursive: true, filter: null })),
      { dir: path.join(workspaceRoot, "tools"), recursive: false, filter: /^(?:mh-local-app\.cjs|start-mh-app\.ps1)$/i },
      { dir: workspaceRoot, recursive: false, filter: /^package\.json$/i },
    ];
    for (const target of watchTargets) {
      if (!fs.existsSync(target.dir)) continue;
      try {
        const watcher = fs.watch(target.dir, { recursive: target.recursive }, (_eventType, filename) => {
          if (closed) return;
          if (target.filter && filename && !target.filter.test(path.basename(String(filename)))) return;
          scheduleCheck();
        });
        watcher.on("error", () => {});
        if (typeof watcher.unref === "function") watcher.unref();
        watchers.push(watcher);
      } catch (_) {
        // Recursive fs.watch may be unsupported on some platforms; GET checkNow remains functional.
      }
    }
  }

  startWatching();
  const warmup = setImmediate(warmBootHashes);
  warmup.unref?.();

  return {
    bootId,
    get canRestart() { return Boolean(onRestart); },
    get canShutdown() { return Boolean(onShutdown); },
    get canRelaunchDesktop() { return Boolean(onRelaunchDesktop); },
    status: publicStatus,
    checkNow,
    subscribe(fn) {
      if (typeof fn !== "function") return () => {};
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    validateBeforeRestart() {
      checkNow();
      // A restart can race the very first read. Include files for which we
      // cannot yet establish the original content, even on coarse timestamps.
      const entries = lastDiff.changedEntries.slice();
      const changed = new Set(entries.map(item => item.rel));
      for (const [rel, file] of bootFiles) {
        if (!changed.has(rel) && !bootVersions.get(file.abs).sha256) {
          entries.push({ ...file, rel, exists: true });
        }
      }
      return validateJsSyntax(workspaceRoot, entries);
    },
    triggerRestart(params = {}) {
      if (!onRestart) {
        const err = new Error("当前运行方式不支持应用内重启");
        err.statusCode = 501;
        err.code = "RESTART_UNSUPPORTED";
        throw err;
      }
      if (pendingShutdown) throw Object.assign(new Error("正在关闭后台服务"), { code: "MH_RESTART_BUSY", statusCode: 409 });
      if (restarting) return pendingRestart || publicStatus();
      restarting = true;
      notify();
      const failed = error => {
        pendingRestart = null;
        restarting = false;
        notify();
        throw error;
      };
      try {
        const launch = onRestart({ force: params.force === true, status: publicStatus() });
        if (launch && typeof launch.then === "function") {
          pendingRestart = Promise.resolve(launch).then(() => {
            pendingRestart = null;
            return publicStatus();
          }, failed);
          return pendingRestart;
        }
      } catch (err) {
        return failed(err);
      }
      return publicStatus();
    },
    triggerShutdown(params = {}) {
      if (!onShutdown) {
        const err = new Error("当前运行方式不支持应用内关闭服务");
        err.statusCode = 501;
        err.code = "SHUTDOWN_UNSUPPORTED";
        throw err;
      }
      if (restarting) throw Object.assign(new Error("正在重启后台服务"), { code: "MH_RESTART_BUSY", statusCode: 409 });
      if (pendingShutdown) return pendingShutdown;
      const shutdown = onShutdown({ force: params.force === true, status: publicStatus() });
      const accepted = { ok: true, shuttingDown: true };
      // Forward late failures to the HTTP owner so it can reopen admission.
      if (!shutdown || typeof shutdown.then !== "function") return accepted;
      pendingShutdown = Promise.resolve(shutdown).then(() => accepted)
        .finally(() => { pendingShutdown = null; });
      return pendingShutdown;
    },
    triggerRelaunchDesktop() {
      if (!onRelaunchDesktop) {
        const err = new Error("当前运行方式不支持自动切换桌面窗口");
        err.statusCode = 501;
        err.code = "RELAUNCH_DESKTOP_UNSUPPORTED";
        throw err;
      }
      const res = onRelaunchDesktop({ status: publicStatus() });
      return Object.assign({ ok: true, scheduled: true }, res && typeof res === "object" ? res : {});
    },
    close() {
      if (closed) return;
      closed = true;
      clearImmediate(warmup);
      if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
      for (const watcher of watchers.splice(0)) {
        try { watcher.close(); } catch (_) {}
      }
      listeners.clear();
    },
  };
}

module.exports = {
  createAppUpdateTracker,
  scanWorkspaceSources,
  diffSnapshots,
  validateJsSyntax,
  isPidAlive,
  waitForPidExit,
  cleanRestartEnv,
};
