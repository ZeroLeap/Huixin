"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const library = require("./library-sources");

const MAX_DIR_ENTRIES = 256;
const MAX_SKILL_STATS = 512;
const MAX_MCP_STATS = 256;

function statToken(targetPath) {
  const st = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (!st) return "0";
  const kind = st.isSymbolicLink() ? "L" : st.isDirectory() ? "D" : st.isFile() ? "F" : "O";
  return `${kind}:${st.dev}:${st.ino}:${st.size}:${Math.trunc(st.mtimeMs)}`;
}

function createLibraryWatcher({ relay, options, minIntervalMs = 10000, now = () => Date.now() } = {}) {
  const throttleMs = Number.isFinite(minIntervalMs) && minIntervalMs >= 0 ? minIntervalMs : 10000;
  let lastFingerprint = null;
  let lastCheckedAt = 0;
  let inFlight = null;

  function resolveOptions() {
    const base = typeof options === "function" ? (options() || {}) : (options || {});
    const libOpts = relay && relay._libraryOptions && typeof relay._libraryOptions === "object"
      ? relay._libraryOptions
      : {};
    return { ...base, ...libOpts };
  }

  function currentProjects() {
    if (typeof relay?.listProjects !== "function") return [];
    try {
      const listed = relay.listProjects();
      return Array.isArray(listed?.projects) ? listed.projects : [];
    } catch (_) {
      return [];
    }
  }

  function currentSummary(view) {
    const lib = view || (typeof relay?.listLibrary === "function" ? relay.listLibrary() : null);
    return {
      scannedAt: lib?.scannedAt || null,
      summary: {
        skills: lib?.skills?.summary || null,
        mcp: lib?.mcp?.summary || null,
      },
    };
  }

  function collectTargets() {
    const opts = resolveOptions();
    const projects = currentProjects();
    const skillRoots = Array.isArray(opts.skillRoots)
      ? opts.skillRoots.slice()
      : library.discoverRoots({ libraryHome: opts.libraryHome, libraryEnv: opts.libraryEnv }, projects);
    const customSkills = typeof relay?.customSkillRoots === "function" ? (relay.customSkillRoots() || []) : [];
    const customPlugins = typeof relay?.customPluginSkillRoots === "function" ? (relay.customPluginSkillRoots() || []) : [];
    const allSkillDirs = [];
    const seenDirs = new Set();
    for (const row of skillRoots.concat(customSkills, customPlugins)) {
      if (!row) continue;
      let dir;
      try { dir = library.location(row, "dir"); } catch (_) { continue; }
      const key = process.platform === "win32" ? dir.toLowerCase() : dir;
      if (seenDirs.has(key)) continue;
      seenDirs.add(key);
      allSkillDirs.push(dir);
    }

    const mcpSources = Array.isArray(opts.mcpSources)
      ? opts.mcpSources.slice()
      : library.discoverMcpSources({ libraryHome: opts.libraryHome, libraryEnv: opts.libraryEnv }, projects);
    const allMcpFiles = [];
    const seenFiles = new Set();
    for (const row of mcpSources) {
      if (!row) continue;
      let file;
      try { file = library.location(row, "file"); } catch (_) { continue; }
      const key = process.platform === "win32" ? file.toLowerCase() : file;
      if (seenFiles.has(key)) continue;
      seenFiles.add(key);
      allMcpFiles.push(file);
    }

    return { allSkillDirs: allSkillDirs.sort(), allMcpFiles: allMcpFiles.sort() };
  }

  // Zero content reads, zero persistent fs.watch handles.
  function computeFingerprint() {
    const { allSkillDirs, allMcpFiles } = collectTargets();
    const hash = crypto.createHash("sha256");

    // Hash MCP config files first with their own dedicated stat budget so large
    // skill trees can never starve MCP change detection.
    let mcpBudget = MAX_MCP_STATS;
    hash.update("mcp\0");
    for (const file of allMcpFiles) {
      if (mcpBudget <= 0) break;
      mcpBudget -= 1;
      hash.update(file + "|" + statToken(file) + "\n");
    }

    let skillBudget = MAX_SKILL_STATS;
    hash.update("skills\0");
    for (const dir of allSkillDirs) {
      if (skillBudget <= 0) break;
      skillBudget -= 1;
      const rootTok = statToken(dir);
      hash.update(dir + "|" + rootTok + "\n");
      if (!rootTok.startsWith("D:")) continue;
      let names;
      try {
        names = fs.readdirSync(dir).sort();
      } catch (_) {
        hash.update("err\n");
        continue;
      }
      const slice = names.slice(0, MAX_DIR_ENTRIES);
      hash.update("c:" + names.length + ":" + slice.join(",") + "\n");
      for (const child of slice) {
        if (skillBudget <= 0) break;
        if (child === ".system") continue;
        const childPath = path.join(dir, child);
        skillBudget -= 1;
        const childTok = statToken(childPath);
        hash.update("e:" + child + "|" + childTok + "\n");
        if (childTok.startsWith("D:") && skillBudget > 0) {
          skillBudget -= 1;
          hash.update("m:" + statToken(path.join(childPath, "SKILL.md")) + "\n");
        }
      }
    }

    return hash.digest("hex");
  }

  function refreshBaseline() {
    try {
      lastFingerprint = computeFingerprint();
    } catch (_) {
      // Keep previous baseline on transient FS errors.
    }
    return lastFingerprint;
  }

  function emitChanged(payload) {
    if (typeof relay?.broadcast === "function") {
      relay.broadcast("library:changed", payload);
    } else if (typeof relay?.emitGlobal === "function") {
      relay.emitGlobal("library:changed", payload);
    }
  }

  async function runSync() {
    if (typeof relay?.syncLibrary !== "function") return null;
    let view = await relay.syncLibrary({ auto: true });
    let batches = 1;
    while (view?.syncProgress?.pending && batches < 20) {
      view = await relay.syncLibrary({ auto: true });
      batches += 1;
    }
    return view;
  }

  async function checkForChanges({ force = false } = {}) {
    if (inFlight) return inFlight;

    const currentMs = now();
    if (!force && lastCheckedAt > 0 && (currentMs - lastCheckedAt) < throttleMs) {
      const info = currentSummary();
      return {
        ok: true,
        changed: false,
        synced: false,
        scannedAt: info.scannedAt,
        summary: info.summary,
      };
    }

    let settled = false;
    let task;
    task = (async () => {
      try {
        const currentFp = computeFingerprint();
        lastCheckedAt = now();
        const changed = lastFingerprint === null || currentFp !== lastFingerprint;

        if (!changed && !force) {
          const info = currentSummary();
          return {
            ok: true,
            changed: false,
            synced: false,
            scannedAt: info.scannedAt,
            summary: info.summary,
          };
        }

        // Prevent double SSE broadcasts if relay._onLibrarySynced already emits library:changed.
        let broadcastedBySyncHook = false;
        const prevHook = relay?._onLibrarySynced;
        if (relay && typeof prevHook === "function") {
          relay._onLibrarySynced = (...args) => {
            broadcastedBySyncHook = true;
            return prevHook(...args);
          };
        }
        let view;
        try {
          view = await runSync();
        } finally {
          if (relay && typeof prevHook === "function") {
            relay._onLibrarySynced = prevHook;
          }
        }

        const refreshed = computeFingerprint();
        lastFingerprint = refreshed;
        const info = currentSummary(view);
        const payload = {
          auto: true,
          changed,
          scannedAt: info.scannedAt || new Date(now()).toISOString(),
          summary: info.summary,
        };
        if (!broadcastedBySyncHook) {
          emitChanged(payload);
        }
        return {
          ok: true,
          changed,
          synced: true,
          scannedAt: payload.scannedAt,
          summary: payload.summary,
        };
      } finally {
        settled = true;
        if (inFlight === task) inFlight = null;
      }
    })();

    if (!settled) inFlight = task;
    return task;
  }

  return {
    computeFingerprint,
    refreshBaseline,
    checkForChanges,
  };
}

module.exports = {
  createLibraryWatcher,
};
