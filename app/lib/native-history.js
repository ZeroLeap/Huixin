"use strict";

// Local, read-only history discovery. No engine process, auth/config file, or
// provider request belongs in this module. Paths never come from HTTP clients.
const fs = require("node:fs/promises");
const constants = require("node:fs").constants;
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { fileURLToPath } = require("node:url");
const { createNativeHistoryPager } = require("./native-history-pages");
const { parsePiMetadata, parseKimi2Metadata, parseCursorMetadata, parseAntigravityMetadata, normalizeAgyStamp } = require("./native-history-additional");
const { createDshHistory } = require("./native-history-dsh");

const ENGINES = ["codex", "grok", "claude", "kimi", "pi", "dsh", "antigravity", "cursor"];
const RUNTIME_HISTORY_ENGINES = new Set(["codex", "antigravity", "claude"]);
const CACHE_SCHEMA_VERSION = 2;
const iso = value => { const n = typeof value === "string" ? Date.parse(value) : NaN; return Number.isFinite(n) ? new Date(n).toISOString() : null; };
const text = value => typeof value === "string" ? value : "";
const clean = value => text(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
const idOf = (engine, nativeId, format) => "nh_" + crypto.createHash("sha256").update(engine + "\0" + (format === "kimi2" ? "kimi2\0" : "") + nativeId).digest("hex");
const cmpPath = value => process.platform === "win32" ? value.toLowerCase() : value;
const inside = (root, file) => { const relative = path.relative(root, file); return !relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative); };
const fail = (statusCode, code) => Object.assign(new Error(code), { statusCode, code });
const sameStat = (a, b) => a && b && a.ino === b.ino && a.dev === b.dev && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
const pickStat = s => ({ dev: s.dev, ino: s.ino, size: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs });
function catalogStatus(status, truncated) {
  const row = { ...status, truncated: Boolean(truncated) };
  if (row.status === "partial" && !row.reason && row.skipped) row.reason = "native_history_entries_skipped";
  return row;
}

function cachedCatalogStatus(status) {
  if (typeof status.truncated === "boolean") return status;
  // Older v2 snapshots counted a damaged optional title index as one missing session.
  const row = { ...status };
  if (row.engine === "codex" && ["partial", "error"].includes(row.titleIndex?.status)) {
    row.skipped = Math.max(0, row.skipped - 1);
    if (row.reason === "native_history_title_index_partial") {
      row.reason = null;
      if (!row.skipped) row.status = "ready";
    }
  }
  return catalogStatus(row, row.reason === "native_history_scan_limit");
}

const cursorSlugOf = fsPath => String(fsPath || "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
function fileUriToProject(uri) {
  if (typeof uri !== "string" || !uri.startsWith("file://")) return null;
  try {
    let fsPath = path.normalize(fileURLToPath(uri));
    if (process.platform === "win32") fsPath = fsPath.replace(/^([a-z]):/, (_, drive) => drive.toUpperCase() + ":");
    return projectOf(fsPath);
  } catch (_) { return null; }
}

function parts(content) {
  if (typeof content === "string") return clean(content);
  if (!Array.isArray(content)) return "";
  return content.filter(p => p && ["text", "input_text", "output_text"].includes(p.type) && typeof p.text === "string").map(p => clean(p.text)).join("\n");
}
function lines(buffer, ignoreTrailingTruncated = false) {
  let slice = buffer;
  if (ignoreTrailingTruncated && slice.length > 0 && slice[slice.length - 1] !== 10) {
    const lastNl = slice.lastIndexOf(10);
    slice = lastNl >= 0 ? slice.subarray(0, lastNl) : slice;
  }
  const rows = []; let corrupt = 0;
  for (const line of slice.toString("utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { const row = JSON.parse(line); if (row && typeof row === "object" && !Array.isArray(row)) rows.push(row); else corrupt++; }
    catch (_) { corrupt++; }
  }
  return { rows, corrupt };
}
function projectOf(value) { return typeof value === "string" && path.isAbsolute(value) && !value.includes("\0") && !/^[\\/]{2}/.test(value) ? path.normalize(value) : null; }
function projectKeyOf(project) {
  if (!project) return "np_unassigned";
  const normalized = path.normalize(project), root = path.parse(normalized).root;
  const canonical = cmpPath(normalized.length > root.length ? normalized.replace(/[\\/]+$/, "") : normalized);
  return "np_" + crypto.createHash("sha256").update("cwd\0" + canonical).digest("hex");
}
function groupsOf(items) {
  const groups = new Map();
  for (const item of items) {
    let group = groups.get(item.projectKey);
    if (!group) {
      group = { key: item.projectKey, project: item.project, title: item.project ? clean(path.basename(item.project) || item.project) : "工作目录未知", count: 0, updatedAt: item.updatedAt, _engines: new Map() };
      groups.set(group.key, group);
    }
    group.count++;
    if (item.updatedAt > group.updatedAt) group.updatedAt = item.updatedAt;
    let eg = group._engines.get(item.engine);
    if (!eg) { eg = { engine: item.engine, count: 0, updatedAt: item.updatedAt }; group._engines.set(item.engine, eg); }
    eg.count++;
    if (item.updatedAt > eg.updatedAt) eg.updatedAt = item.updatedAt;
  }
  return [...groups.values()].map(({ _engines, ...group }) => ({
    ...group,
    engines: [..._engines.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.engine.localeCompare(b.engine)),
  })).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.key.localeCompare(b.key));
}
function titleOf(value) { return clean(value).replace(/\s+/g, " ").trim().slice(0, 120) || "未命名对话"; }
function firstText(...values) { return values.map(value => clean(value).trim()).find(Boolean) || ""; }
function message(role, value, stamp, engine, model) { return { role: role === "assistant" ? "agent" : role, text: clean(value), createdAt: iso(stamp), engine, model: model || null }; }

function codexParse(buffer, ignoreTrailingTruncated = false) {
  const parsed = lines(buffer, ignoreTrailingTruncated), meta = parsed.rows.find(r => r.type === "session_meta" && r.payload && typeof r.payload.id === "string");
  if (!meta) return null;
  const source = meta.payload.source;
  if (source && typeof source === "object" && !Array.isArray(source)
      && (Object.prototype.hasOwnProperty.call(source, "subagent") || Object.prototype.hasOwnProperty.call(source, "internal"))) {
    return { nativeId: meta.payload.id, project: projectOf(meta.payload.cwd), excluded: true };
  }
  const payload = meta.payload, messages = []; let model = null, partial = false;
  const hasUserEvents = parsed.rows.some(r => r.type === "event_msg" && r.payload?.type === "user_message");
  const hasAgentEvents = parsed.rows.some(r => r.type === "event_msg" && r.payload?.type === "agent_message");
  if (!hasUserEvents) partial = true; // Legacy response-only user rows lack canonical task provenance.
  if (!hasAgentEvents) partial = true;
  for (const row of parsed.rows) {
    if (row.type === "turn_context" && typeof row.payload?.model === "string") model = row.payload.model;
    const p = row.payload;
    if (["compacted", "context_compacted"].includes(row.type) || ["context_compacted", "compacted"].includes(p?.type)) partial = true;
    if (["thread_rolled_back", "session_rollback", "rollback"].includes(p?.type)) { messages.length = 0; partial = true; continue; }
    if (row.type === "event_msg" && p?.type === "user_message") { if (typeof p.message === "string" && p.message) messages.push(message("user", p.message, row.timestamp, "codex", model)); continue; }
    if (row.type === "event_msg" && p?.type === "agent_message") {
      if (typeof p.message === "string" && p.message) {
        const next = message("assistant", p.message, row.timestamp, "codex", model);
        if (["commentary", "final_answer"].includes(p.phase)) next.phase = p.phase;
        messages.push(next);
      }
      continue;
    }
    if (row.type !== "response_item" || p?.type !== "message" || !["user", "assistant"].includes(p.role)) continue;
    if (p.role === "user" && hasUserEvents) continue;
    if (p.role === "assistant" && hasAgentEvents) continue;
    const value = parts(p.content);
    if (value) {
      const next = message(p.role, value, row.timestamp, "codex", model);
      if (p.role === "assistant" && ["commentary", "final_answer"].includes(p.phase)) next.phase = p.phase;
      messages.push(next);
    }
  }
  return { nativeId: payload.id, project: projectOf(payload.cwd), createdAt: iso(payload.timestamp || meta.timestamp),
    title: hasUserEvents ? messages.find(m => m.role === "user")?.text || "" : "", titleSource: hasUserEvents ? "canonical-user" : "unavailable", model, messages, corrupt: parsed.corrupt, partial };
}

function claudeParse(buffer, fallbackId, ignoreTrailingTruncated = false) {
  const parsed = lines(buffer, ignoreTrailingTruncated), rows = parsed.rows, base = rows.find(r => typeof r.sessionId === "string" && !r.isSidechain);
  if (!base) return null;
  if (rows[0]?.isSidechain) return null;
  const messages = []; let model = null, project = projectOf(base.cwd), partial = false;
  const transcript = rows.filter(r => !r.isSidechain && !r.teamName && ["user", "assistant", "progress", "system", "attachment"].includes(r.type) && typeof r.uuid === "string");
  const byId = new Map(transcript.map(r => [r.uuid, r])), parents = new Set(transcript.map(r => r.parentUuid).filter(Boolean)), positions = new Map(transcript.map((r, i) => [r.uuid, i]));
  const leaves = [];
  for (const terminal of transcript.filter(r => !parents.has(r.uuid))) {
    let current = terminal; const seen = new Set();
    while (current && !seen.has(current.uuid)) {
      seen.add(current.uuid);
      if (["user", "assistant"].includes(current.type) && !current.isMeta) { leaves.push(current); break; }
      current = byId.get(current.parentUuid);
    }
  }
  const leaf = leaves.sort((a, b) => positions.get(b.uuid) - positions.get(a.uuid))[0], chain = [], seen = new Set(); let current = leaf;
  while (current && !seen.has(current.uuid)) {
    seen.add(current.uuid); chain.push(current);
    if (current.parentUuid && !byId.has(current.parentUuid)) partial = true;
    current = byId.get(current.parentUuid);
  }
  if (current) partial = true;
  chain.reverse();
  if (!transcript.length && rows.some(r => ["user", "assistant"].includes(r.type))) partial = true;
  for (const row of chain) {
    if (row.sessionId && row.sessionId !== base.sessionId) { partial = true; continue; }
    if (!project) project = projectOf(row.cwd);
    if (row.type === "summary" || row.type === "file-history-snapshot" || row.type === "system") continue;
    const role = row.message?.role;
    if (!["user", "assistant"].includes(role) || row.isMeta || row.isSidechain || row.teamName) continue;
    if (row.isCompactSummary) partial = true;
    if (typeof row.message.model === "string") model = row.message.model;
    const value = parts(row.message.content); if (value) messages.push(message(role, value, row.timestamp, "claude", model));
  }
  // Transcripts may contain branch/compaction history. Display is not a native
  // context reconstruction; exact native resume remains the adapter's job.
  const titles = [...rows].reverse();
  const nativeTitle = firstText(titles.find(r => typeof r.customTitle === "string")?.customTitle, titles.find(r => typeof r.aiTitle === "string")?.aiTitle);
  return { nativeId: base.sessionId || fallbackId, project, title: nativeTitle || messages.find(m => m.role === "user")?.text || "", titleSource: nativeTitle ? "native-summary" : "canonical-user", createdAt: iso(base.timestamp), model, messages, corrupt: parsed.corrupt, partial };
}

function claudePreviousUuid(bytes, prior) {
  // Only parse complete rows from the already verified end of the old file.
  const start = bytes.length === prior.size ? 0 : bytes.indexOf(10) + 1;
  if (bytes.length !== prior.size && !start) return null;
  const { rows, corrupt } = lines(bytes.subarray(start));
  if (corrupt) return null;
  let previous = null;
  for (const row of rows) {
    if (row.isSidechain || row.teamName || row.isMeta || !["user", "assistant", "system", "progress", "attachment"].includes(row.type)) continue;
    if (row.sessionId !== prior.nativeId || typeof row.uuid !== "string" || !row.uuid.trim() || row.uuid.length > 256
        || /[\u0000-\u001f]/.test(row.uuid) || row.parentUuid === row.uuid
        || row.cwd !== undefined && cmpPath(projectOf(row.cwd) || "") !== cmpPath(prior.project || "")) return null;
    previous = row.uuid;
  }
  return previous;
}

function kimiParse(buffer, nativeId, ignoreTrailingTruncated = false) {
  const parsed = lines(buffer, ignoreTrailingTruncated), messages = [];
  for (const row of parsed.rows) {
    if (!["user", "assistant"].includes(row.role)) continue;
    const value = parts(row.content); if (value) messages.push(message(row.role, value, row.timestamp, "kimi", null));
  }
  if (!messages.length) return null;
  // Legacy .kimi sessions hash the cwd. Do not read mixed user configuration or
  // pretend the hash is a working directory. History remains readable only.
  return { nativeId, project: null, createdAt: null, title: messages.find(m => m.role === "user")?.text || "", titleSource: "canonical-user", model: null, messages, corrupt: parsed.corrupt, partial: true };
}

function grokParse(buffer, nativeId, project, summary) {
  const parsed = lines(buffer), messages = []; let partial = false, current = null;
  const model = text(summary.current_model_id) || null;
  for (const raw of parsed.rows) {
    const row = raw.method === undefined ? raw : ["session/update", "_x.ai/session/update"].includes(raw.method) && raw.params && typeof raw.params === "object" ? raw.params : null;
    if (!row) continue;
    if (row.sessionId !== nativeId || !row.update || typeof row.update !== "object") { partial = true; continue; }
    const update = row.update, kind = update.sessionUpdate;
    if (kind === "rewind_marker") {
      // The append-only file contains abandoned branches. Without loading the
      // native checkpoint reducer, show only the branch after its last rewind.
      messages.length = 0; current = null; partial = true; continue;
    }
    if (kind === "compaction_checkpoint") { partial = true; current = null; continue; }
    if (kind !== "user_message_chunk" && kind !== "agent_message_chunk") { current = null; continue; }
    const role = kind === "user_message_chunk" ? "user" : "agent", value = parts([update.content]);
    if (!value) continue;
    if (current?.role === role) current.text += value;
    else { current = message(role, value, null, "grok", model); messages.push(current); }
  }
  return { nativeId, project, createdAt: iso(summary.created_at), title: firstText(summary.generated_title, summary.session_summary), titleSource: "native-summary", model, messages, corrupt: parsed.corrupt, partial };
}

function createNativeHistory(options = {}) {
  const home = path.resolve(options.home || os.homedir()), env = options.env || process.env;
  const expandHome = value => value === "~" ? home : typeof value === "string" && /^~[\\/]/.test(value) ? path.join(home, value.slice(2)) : value;
  const managedPiRoots = (Array.isArray(options.piSessionRoots) ? options.piSessionRoots : []).filter(root => typeof root === "string" && path.isAbsolute(root)).map(root => path.resolve(root));
  const defaults = {
    codex: [path.join(env.CODEX_HOME || path.join(home, ".codex"), "sessions")],
    grok: [path.join(env.GROK_HOME || path.join(home, ".grok"), "sessions")],
    claude: [path.join(env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), "projects")],
    kimi: [path.join(home, ".kimi", "sessions")],
    kimi2: [path.join(env.KIMI_CODE_HOME || path.join(home, ".kimi-code"), "sessions")],
    dsh: [path.join(expandHome(env.DSH_HOME?.trim()) || path.join(home, ".dsh"), "sessions")],
    pi: [...(env.PI_CODING_AGENT_SESSION_DIR ? [expandHome(env.PI_CODING_AGENT_SESSION_DIR)] : []), path.join(expandHome(env.PI_CODING_AGENT_DIR) || path.join(home, ".pi", "agent"), "sessions")],
    antigravity: [path.join(home, ".gemini", "antigravity"), path.join(home, ".gemini", "antigravity-cli")],
    cursor: [path.join(home, ".cursor", "projects")],
  };
  const configured = options.roots || defaults;
  const roots = Object.fromEntries(ENGINES.map(engine => [engine, (Array.isArray(configured[engine]) ? configured[engine] : []).filter(r => typeof r === "string" && path.isAbsolute(r)).map(r => path.resolve(r))]));
  roots.pi = [...new Set([...roots.pi, ...managedPiRoots])];
  const kimi2Roots = (Array.isArray(configured.kimi2) ? configured.kimi2 : []).filter(root => typeof root === "string" && path.isAbsolute(root)).map(root => path.resolve(root));
  const defaultCursorWs = options.roots ? [] : [path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "Cursor", "User", "workspaceStorage")];
  const cursorWorkspaceRoots = (Array.isArray(options.cursorWorkspaceRoots) ? options.cursorWorkspaceRoots : defaultCursorWs)
    .filter(r => typeof r === "string" && path.isAbsolute(r)).map(r => path.resolve(r));
  const cacheMs = Number.isFinite(options.cacheMs) ? Math.max(0, options.cacheMs) : 30000;
  const catalogCacheFile = cacheMs > 0 && typeof options.catalogCacheFile === "string" && path.isAbsolute(options.catalogCacheFile) ? path.resolve(options.catalogCacheFile) : null;
  const rootsHash = crypto.createHash("sha256").update(JSON.stringify({ roots, kimi2Roots, cursorWorkspaceRoots })).digest("hex");
  const maxFiles = Math.min(3000, Math.max(1, options.maxFiles || 1000));
  const maxEntries = Math.min(30000, Math.max(maxFiles, options.maxEntries || 12000));
  const maxHistoryBytes = Math.min(32 * 1024 * 1024, Math.max(1024, options.maxHistoryBytes || 8 * 1024 * 1024));
  const maxPrefixBytes = Math.min(maxHistoryBytes, 64 * 1024);
  // Long rollouts are hashed incrementally. The existing preview limit and
  // the amount that can be given to a turn verifier remain independent.
  const maxRuntimeHashBytes = Math.min(128 * 1024 * 1024, Number.isFinite(options.maxHistoryBytes) ? options.maxHistoryBytes : Infinity);
  const maxRuntimeTailBytes = 8 * 1024 * 1024;
  const maxIndexBytes = Math.min(8 * 1024 * 1024, Math.max(1024, options.maxIndexBytes || 2 * 1024 * 1024));
  const maxIndexRows = 20000;
  const now = typeof options.now === "function" ? options.now : Date.now;
  const fileMetaCache = cacheMs > 0 ? new Map() : null;
  let cache = null, pending = null, pendingForced = false, backgroundRefresh = null, pendingPersist = null, diskHydrated = false, generation = 0, closing = false;
  let diskLookup = null;
  const engineLookups = new Map();
  const lookupEntries = new Map(), runtimeBaselines = new WeakMap(), recentDigests = new Map();

  async function resumability(project, resumeCache) {
    if (!project) return { canResume: false, reason: "native_working_directory_unavailable" };
    const key = cmpPath(project);
    if (resumeCache && resumeCache.has(key)) return resumeCache.get(key);
    let result;
    try { const stat = await fs.lstat(project); result = stat.isDirectory() && !stat.isSymbolicLink() ? { canResume: true, reason: null } : { canResume: false, reason: "native_working_directory_unavailable" }; }
    catch (_) { result = { canResume: false, reason: "native_working_directory_unavailable" }; }
    if (resumeCache) resumeCache.set(key, result);
    return result;
  }

  async function antigravityHasTrajectory(root, convId, verifiedDirs) {
    if (!root || typeof convId !== "string" || !convId || /[\\/\u0000-\u001f]/.test(convId)) return false;
    const convDir = path.join(root, "conversations");
    for (const ext of [".db", ".pb"]) {
      try {
        const stat = await safeStat(root, path.join(convDir, convId + ext), verifiedDirs);
        if (stat.isFile()) return true;
      } catch (_) {}
    }
    return false;
  }

  async function antigravityResumability(root, convId, project, verifiedDirs, resumeCache, hasConvDir = true) {
    const base = await resumability(project, resumeCache);
    if (!base.canResume) return base;
    if (!hasConvDir) return { canResume: false, reason: "antigravity_trajectory_missing" };
    const hasTrajectory = await antigravityHasTrajectory(root, convId, verifiedDirs);
    return hasTrajectory ? { canResume: true, reason: null } : { canResume: false, reason: "antigravity_trajectory_missing" };
  }

  async function safeStat(root, file, verifiedDirs) {
    if (!inside(root, file)) throw fail(400, "native_history_path_outside_root");
    const rootKey = cmpPath(root);
    if (!verifiedDirs || !verifiedDirs.has(rootKey)) {
      const rootStat = await fs.lstat(root);
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw fail(403, "native_history_root_unsafe");
      if (cmpPath(await fs.realpath(root)) !== rootKey) throw fail(403, "native_history_root_unsafe");
      if (verifiedDirs) verifiedDirs.add(rootKey);
    }
    const rel = path.relative(root, file);
    if (!rel) return fs.lstat(root);
    const segments = rel.split(path.sep).filter(Boolean);
    let current = root;
    for (let i = 0; i < segments.length; i++) {
      current = path.join(current, segments[i]);
      const isLast = i === segments.length - 1;
      const key = cmpPath(current);
      if (!isLast && verifiedDirs && verifiedDirs.has(key)) continue;
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) throw fail(403, "native_history_link_unsafe");
      if (!isLast && verifiedDirs && stat.isDirectory()) {
        if (cmpPath(await fs.realpath(current)) !== key) throw fail(403, "native_history_link_unsafe");
        verifiedDirs.add(key);
      }
      if (isLast) {
        if (cmpPath(await fs.realpath(file)) !== cmpPath(file)) throw fail(403, "native_history_link_unsafe");
        if (verifiedDirs && stat.isDirectory()) verifiedDirs.add(key);
        return stat;
      }
    }
    return fs.lstat(file);
  }

  async function readBounded(root, file, maxBytes, tail = false, verifiedDirs) {
    const before = await safeStat(root, file, verifiedDirs);
    if (!before.isFile()) throw fail(403, "native_history_file_required");
    const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || before.ino !== opened.ino || before.dev !== opened.dev) throw fail(409, "native_history_source_changed");
      const count = Math.min(maxBytes, opened.size), buffer = Buffer.alloc(count), start = tail ? opened.size - count : 0;
      let startsMidLine = false;
      if (tail && start > 0) {
        const previous = Buffer.alloc(1), boundary = await handle.read(previous, 0, 1, start - 1);
        if (boundary.bytesRead !== 1) throw fail(409, "native_history_source_changed");
        startsMidLine = previous[0] !== 10;
      }
      let offset = 0;
      while (offset < count) { const next = await handle.read(buffer, offset, count - offset, start + offset); if (!next.bytesRead) break; offset += next.bytesRead; }
      const after = await safeStat(root, file, verifiedDirs);
      if (!sameStat(after, opened)) throw fail(409, "native_history_source_changed");
      return { buffer: buffer.subarray(0, offset), truncated: opened.size > count || offset < count, stat: opened, start, startsMidLine };
    } finally { await handle.close(); }
  }

  async function codexTitles(root) {
    const titles = new Map(), status = { status: "missing", skipped: 0, truncated: false };
    // The official index is a single fixed file beside the sessions directory.
    // Arbitrary injected root names do not broaden access into their parents.
    if (path.basename(root).toLowerCase() !== "sessions") return { titles, status: { ...status, status: "not_configured" } };
    try {
      const data = await readBounded(path.dirname(root), path.join(path.dirname(root), "session_index.jsonl"), maxIndexBytes, true);
      let buffer = data.buffer;
      if (data.startsMidLine) { const end = buffer.indexOf(10); buffer = end < 0 ? Buffer.alloc(0) : buffer.subarray(end + 1); }
      const rows = buffer.toString("utf8").split(/\r?\n/); let visited = 0;
      status.status = "ready"; status.truncated = data.truncated;
      // Native code scans from the physical end: updated_at can be unknown or
      // move backwards and must never decide which appended rename wins.
      for (let i = rows.length - 1; i >= 0; i--) {
        if (!rows[i].trim()) continue;
        if (++visited > maxIndexRows) { status.truncated = true; break; }
        let row;
        try { row = JSON.parse(rows[i]); } catch (_) { status.skipped++; continue; }
        if (!row || typeof row.id !== "string" || !row.id || row.id.length > 256 || /[\u0000-\u001f]/.test(row.id) || typeof row.thread_name !== "string" || typeof row.updated_at !== "string") { status.skipped++; continue; }
        const name = clean(row.thread_name).trim();
        if (name && !titles.has(row.id)) titles.set(row.id, name);
      }
      if (status.skipped || status.truncated) status.status = "partial";
    } catch (error) {
      if (error.code !== "ENOENT") { status.status = "error"; status.reason = "native_history_title_index_unavailable"; }
    }
    return { titles, status };
  }

  async function grokMetadata(source, data) {
    const summary = JSON.parse(data.buffer.toString("utf8"));
    if (!summary || typeof summary !== "object" || !summary.info || typeof summary.info !== "object") return null;
    const sessionDir = path.dirname(source.file), nativeId = path.basename(sessionDir);
    // Official Summary.info is Info { id, cwd }; cwd is authoritative after a
    // relocation, even when the on-disk bucket still has the previous name.
    if (summary.info.id !== nativeId) return null;
    const project = projectOf(summary.info.cwd);
    if (summary.hidden === true || ["subagent", "subagent_fork"].includes(summary.session_kind)) return null;
    return { nativeId, project, createdAt: iso(summary.created_at), title: firstText(summary.generated_title, summary.session_summary), titleSource: "native-summary", model: text(summary.current_model_id) || null,
      messages: [], corrupt: 0, partial: false, summary, historyFile: path.join(sessionDir, "updates.jsonl"), updatedAt: iso(summary.updated_at) };
  }

  async function loadCursorSlugMap() {
    const buckets = new Map();
    for (const wsRoot of cursorWorkspaceRoots) {
      try {
        const verified = new Set();
        await safeStat(wsRoot, wsRoot, verified);
        const dir = await fs.opendir(wsRoot);
        let count = 0;
        for await (const child of dir) {
          if (++count > 2000) break;
          if (!child.isDirectory() || child.isSymbolicLink()) continue;
          const wf = path.join(wsRoot, child.name, "workspace.json");
          try {
            const data = await readBounded(wsRoot, wf, 16 * 1024, false, verified);
            const parsed = JSON.parse(data.buffer.toString("utf8"));
            const fsPath = fileUriToProject(parsed?.folder);
            if (!fsPath) continue;
            const slug = cursorSlugOf(fsPath);
            if (!slug) continue;
            const key = slug.toLowerCase();
            if (!buckets.has(key)) buckets.set(key, []);
            buckets.get(key).push({ fsPath, mtimeMs: data.stat.mtimeMs });
          } catch (_) {}
        }
      } catch (_) {}
    }
    const resolved = new Map();
    for (const [key, list] of buckets) {
      const unique = new Map();
      for (const entry of list) {
        const pk = cmpPath(entry.fsPath);
        const old = unique.get(pk);
        if (!old || entry.mtimeMs > old.mtimeMs) unique.set(pk, entry);
      }
      const candidates = [...unique.values()];
      const existing = [];
      for (const c of candidates) {
        try { const st = await fs.lstat(c.fsPath); if (st.isDirectory() && !st.isSymbolicLink()) existing.push(c); } catch (_) {}
      }
      const pool = existing.length ? existing : candidates;
      // Prefer shortest existing path (closest match to slug root), tie-break by newest workspace.json mtime.
      pool.sort((a, b) => a.fsPath.length - b.fsPath.length || b.mtimeMs - a.mtimeMs);
      if (pool[0]) resolved.set(key, pool[0].fsPath);
    }
    return resolved;
  }

  async function discoverAntigravity(onlyId = null) {
    const entries = [], status = { engine: "antigravity", status: "ready", files: 0, skipped: 0, excluded: 0, reason: null };
    let missing = 0, hadRoot = false, truncated = false;
    const verifiedDirs = new Set();
    let DatabaseSync = null;
    try { ({ DatabaseSync } = require("node:sqlite")); } catch (_) {}
    for (const root of roots.antigravity) {
      try { await safeStat(root, root, verifiedDirs); hadRoot = true; }
      catch (error) { if (error.code === "ENOENT") missing++; else { status.skipped++; status.reason = "native_history_root_unavailable"; } continue; }
      const dbPath = path.join(root, "conversation_summaries.db");
      const brainDir = path.join(root, "brain");
      let summaryRows = null;
      if (DatabaseSync) {
        let db;
        try {
          const dbStat = await safeStat(root, dbPath, verifiedDirs);
          if (dbStat.isFile()) {
            db = new DatabaseSync(dbPath, { readOnly: true, readBigInts: true });
            const sql = "SELECT conversation_id, title, preview, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth FROM conversation_summaries";
            summaryRows = onlyId ? db.prepare(sql + " WHERE conversation_id = ? LIMIT 2").all(onlyId) : db.prepare(sql).all();
            if (onlyId && summaryRows.length > 1) throw fail(409, "native_history_identity_ambiguous");
            if (onlyId && !summaryRows.length && db.prepare("SELECT 1 FROM conversation_summaries LIMIT 1").get()) continue;
          }
        } catch (error) {
          if (onlyId && error.code !== "ENOENT") throw error.statusCode ? error : fail(409, "native_history_source_unavailable");
          summaryRows = null;
        }
        finally { try { db?.close(); } catch (_) {} }
      }
      const summaryById = new Map();
      if (Array.isArray(summaryRows)) {
        for (const row of summaryRows) {
          const id = typeof row.conversation_id === "string" ? row.conversation_id.trim() : "";
          if (!id || id.length > 256 || /[\\/\u0000-\u001f]/.test(id)) continue;
          const isChild = Boolean(row.parent_conversation_id && String(row.parent_conversation_id).trim()) || Number(row.nesting_depth || 0) > 0;
          let project = null;
          if (typeof row.workspace_uris === "string" && row.workspace_uris.trim()) {
            try {
              const uris = JSON.parse(row.workspace_uris);
              if (Array.isArray(uris)) {
                for (const uri of uris) { const p = fileUriToProject(uri); if (p) { project = p; break; } }
              }
            } catch (_) {}
          }
          summaryById.set(id, {
            id, isChild, project,
            title: typeof row.title === "string" ? row.title : "",
            preview: typeof row.preview === "string" ? row.preview : "",
            updatedAt: typeof row.last_modified_time === "string" ? row.last_modified_time : null,
          });
        }
      }
      // Enumerate conversations from DB if available, otherwise fall back to brain/ directories.
      const candidates = [];
      if (summaryById.size > 0) {
        for (const info of summaryById.values()) {
          if (info.isChild) { status.excluded++; continue; }
          if (candidates.length >= maxFiles) { truncated = true; break; }
          candidates.push({ id: info.id, summary: info });
        }
      } else if (onlyId) {
        candidates.push({ id: onlyId, summary: null });
      } else {
        try {
          await safeStat(root, brainDir, verifiedDirs);
          const dir = await fs.opendir(brainDir);
          let visited = 0;
          for await (const child of dir) {
            if (++visited > maxEntries) { truncated = true; break; }
            if (!child.isDirectory() || child.isSymbolicLink() || child.name.startsWith(".") || child.name === "tempmediaStorage") continue;
            if (candidates.length >= maxFiles) { truncated = true; break; }
            candidates.push({ id: child.name, summary: null });
          }
        } catch (error) {
          if (error.code !== "ENOENT") { status.skipped++; status.reason = "native_history_root_unavailable"; }
        }
      }
      let hasConvDir = false;
      try { hasConvDir = (await safeStat(root, path.join(root, "conversations"), verifiedDirs)).isDirectory(); } catch (_) {}
      const resumeCache = new Map();
      const concurrency = 8;
      let idx = 0;
      const foundResults = new Array(candidates.length);
      const worker = async () => {
        while (idx < candidates.length) {
          const i = idx++;
          const { id: convId, summary } = candidates[i];
          const logsDir = path.join(brainDir, convId, ".system_generated", "logs");
          let file = path.join(logsDir, "transcript_full.jsonl"), stat = null;
          try {
            stat = await safeStat(root, file, verifiedDirs);
            if (!stat.isFile()) stat = null;
          } catch (error) {
            if (onlyId && error.code !== "ENOENT") throw error.statusCode ? error : fail(409, "native_history_source_unavailable");
            file = path.join(logsDir, "transcript.jsonl");
            try {
              stat = await safeStat(root, file, verifiedDirs);
              if (!stat.isFile()) stat = null;
            } catch (error) {
              if (onlyId && error.code !== "ENOENT") throw error.statusCode ? error : fail(409, "native_history_source_unavailable");
              stat = null;
            }
          }
          if (!stat) continue;
          try {
            const cacheKey = "antigravity:" + file;
            const summarySig = summary ? `${summary.title}\0${summary.preview}\0${summary.project || ""}\0${summary.updatedAt || ""}` : "";
            const cached = fileMetaCache?.get(cacheKey);
            let parsed;
            if (!onlyId && cached && sameStat(cached.stat, stat) && cached.summarySig === summarySig) {
              parsed = cached.parsed;
            } else if (summary && (summary.title.trim() || summary.preview.trim())) {
              parsed = parseAntigravityMetadata([], convId, summary);
              if (fileMetaCache && parsed) fileMetaCache.set(cacheKey, { stat: pickStat(stat), summarySig, parsed });
            } else {
              const data = await readBounded(root, file, maxPrefixBytes, false, verifiedDirs);
              parsed = parseAntigravityMetadata(lines(data.buffer, data.truncated).rows, convId, summary);
              if (fileMetaCache && parsed) fileMetaCache.set(cacheKey, { stat: pickStat(data.stat), summarySig, parsed });
            }
            if (!parsed || !parsed.nativeId) { foundResults[i] = { skipped: true }; continue; }
            const updatedAt = parsed.updatedAt || stat.mtime.toISOString();
            const resume = await antigravityResumability(root, parsed.nativeId, parsed.project, verifiedDirs, resumeCache, hasConvDir);
            const item = {
              id: idOf("antigravity", parsed.nativeId), engine: "antigravity", nativeId: parsed.nativeId, nativeFormat: "antigravity",
              title: titleOf(parsed.title), titleSource: parsed.titleSource, project: parsed.project, projectKey: projectKeyOf(parsed.project),
              createdAt: parsed.createdAt, updatedAt, model: null, ...resume,
            };
            foundResults[i] = { entry: { item, source: { root, file, format: "antigravity", catalogStat: pickStat(stat) } } };
          } catch (_) { foundResults[i] = { skipped: true }; }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, candidates.length) }, worker));
      for (const r of foundResults) {
        if (!r) continue;
        status.files++;
        if (r.skipped) status.skipped++;
        else if (r.entry) entries.push(r.entry);
      }
    }
    if (!hadRoot) status.status = missing === roots.antigravity.length ? "missing" : "error";
    else if (status.skipped || truncated) status.status = "partial";
    if (truncated) status.reason = "native_history_scan_limit";
    return { entries, status, truncated };
  }

  async function discoverCursor() {
    const entries = [], status = { engine: "cursor", status: "ready", files: 0, skipped: 0, excluded: 0, reason: null };
    let missing = 0, hadRoot = false, truncated = false, visited = 0;
    const verifiedDirs = new Set();
    const found = [];
    let slugMap = null;
    for (const root of roots.cursor) {
      try { await safeStat(root, root, verifiedDirs); hadRoot = true; }
      catch (error) { if (error.code === "ENOENT") missing++; else { status.skipped++; status.reason = "native_history_root_unavailable"; } continue; }
      if (!slugMap) slugMap = await loadCursorSlugMap();
      try {
        const projects = await fs.opendir(root);
        for await (const projDir of projects) {
          if (++visited > maxEntries) { truncated = true; break; }
          if (!projDir.isDirectory() || projDir.isSymbolicLink() || projDir.name.startsWith(".")) continue;
          const transcriptsDir = path.join(root, projDir.name, "agent-transcripts");
          try {
            const tStat = await safeStat(root, transcriptsDir, verifiedDirs);
            if (!tStat.isDirectory()) continue;
          } catch (error) {
            if (error.code !== "ENOENT") { status.skipped++; status.reason = "native_history_root_unavailable"; }
            continue;
          }
          const projectPath = slugMap.get(projDir.name.toLowerCase()) || null;
          const tEntries = await fs.opendir(transcriptsDir);
          for await (const child of tEntries) {
            if (++visited > maxEntries) { truncated = true; break; }
            if (child.isSymbolicLink()) { status.skipped++; continue; }
            const transcript = child.isFile() && child.name.endsWith(".jsonl");
            const sessionDir = child.isDirectory() && child.name.toLowerCase() !== "subagents";
            if (!transcript && !sessionDir) continue;
            if (found.length >= maxFiles) { truncated = true; break; }
            if (transcript) {
              found.push({ root, file: path.join(transcriptsDir, child.name), nativeId: path.basename(child.name, ".jsonl"), projectPath });
            } else {
              const subFile = path.join(transcriptsDir, child.name, child.name + ".jsonl");
              found.push({ root, file: subFile, nativeId: child.name, projectPath });
            }
          }
          if (truncated) break;
        }
      } catch (_) { status.skipped++; status.reason = "native_history_root_unavailable"; }
    }
    const concurrency = 8;
    let idx = 0;
    const outcomes = new Array(found.length);
    const worker = async () => {
      while (idx < found.length) {
        const i = idx++;
        const src = found[i];
        try {
          const stat = await safeStat(src.root, src.file, verifiedDirs);
          if (!stat.isFile()) continue;
          const cacheKey = "cursor:" + src.file;
          const cached = fileMetaCache?.get(cacheKey);
          let parsed;
          if (cached && sameStat(cached.stat, stat) && cmpPath(cached.projectPath || "") === cmpPath(src.projectPath || "")) {
            parsed = cached.parsed;
          } else {
            const data = await readBounded(src.root, src.file, maxPrefixBytes, false, verifiedDirs);
            parsed = parseCursorMetadata(lines(data.buffer, data.truncated).rows, src.nativeId, src.projectPath);
            if (fileMetaCache) fileMetaCache.set(cacheKey, { stat: pickStat(data.stat), projectPath: src.projectPath || null, parsed: parsed || { empty: true } });
          }
          if (!parsed || parsed.empty || !parsed.nativeId) { outcomes[i] = { excluded: true }; continue; }
          const item = {
            id: idOf("cursor", parsed.nativeId), engine: "cursor", nativeId: parsed.nativeId, nativeFormat: "cursor",
            title: titleOf(parsed.title), titleSource: parsed.titleSource, project: parsed.project, projectKey: projectKeyOf(parsed.project),
            createdAt: parsed.createdAt, updatedAt: parsed.updatedAt || stat.mtime.toISOString(), model: null,
            canResume: false, reason: "cursor_native_history_view_only",
          };
          outcomes[i] = { entry: { item, source: { root: src.root, file: src.file, format: "cursor", catalogStat: pickStat(stat) } } };
        } catch (error) {
          if (error.code === "ENOENT") continue;
          outcomes[i] = { skipped: true };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, found.length) }, worker));
    for (const o of outcomes) {
      if (!o) continue;
      status.files++;
      if (o.excluded) status.excluded++;
      else if (o.skipped) status.skipped++;
      else if (o.entry) entries.push(o.entry);
    }
    if (!hadRoot) status.status = missing === roots.cursor.length ? "missing" : "error";
    else if (status.skipped || truncated) status.status = "partial";
    if (truncated) status.reason = "native_history_scan_limit";
    return { entries, status, truncated };
  }

  async function discoverEngine(engine) {
    if (engine === "dsh") {
      const result = await dsh.discover(roots.dsh, { metaCache: fileMetaCache });
      return { ...result, entries: result.entries.map(({ source, parsed }) => ({ source, item: {
        id: idOf("dsh", parsed.nativeId), engine: "dsh", nativeId: parsed.nativeId, nativeFormat: "dsh-v4",
        title: titleOf(parsed.title), titleSource: parsed.titleSource, project: parsed.project, projectKey: projectKeyOf(parsed.project),
        createdAt: parsed.createdAt, updatedAt: parsed.updatedAt, model: parsed.model, modelSelection: parsed.modelSelection,
        canResume: false, reason: "dsh_native_history_view_only",
      } })) };
    }
    if (engine === "antigravity") return discoverAntigravity();
    if (engine === "cursor") return discoverCursor();
    const entries = [], status = { engine, status: "ready", files: 0, skipped: 0, excluded: 0, reason: null }, found = [];
    const titleIndexes = new Map(), verifiedDirs = new Set(), resumeCache = new Map();
    let visited = 0, missing = 0, hadRoot = false, truncated = false;
    const maxDepth = engine === "claude" ? 1 : engine === "grok" ? 2 : 4;
    const scopes = [...roots[engine].map(root => ({ root, format: engine === "pi" ? "pi" : null })), ...(engine === "kimi" ? kimi2Roots.map(root => ({ root, format: "kimi2" })) : [])];
    for (const scope of scopes) {
      const { root, format } = scope;
      try { await safeStat(root, root, verifiedDirs); hadRoot = true; }
      catch (error) { if (error.code === "ENOENT") missing++; else { status.skipped++; status.reason = "native_history_root_unavailable"; } continue; }
      if (engine === "codex") titleIndexes.set(root, await codexTitles(root));
      async function walk(dir, depth) {
        if (depth > maxDepth || truncated) return;
        const children = [];
        try {
          await safeStat(root, dir, verifiedDirs);
          const directory = await fs.opendir(dir);
          for await (const child of directory) {
            if (children.length >= maxEntries - visited) { truncated = true; break; }
            children.push(child);
          }
        }
        catch (_) { status.skipped++; status.reason = "native_history_root_unavailable"; return; }
        children.sort((a, b) => b.name.localeCompare(a.name));
        for (const child of children) {
          if (++visited > maxEntries) { truncated = true; break; }
          if (child.isSymbolicLink()) { status.skipped++; continue; }
          const file = path.join(dir, child.name);
          if (child.isDirectory()) {
            if (depth < maxDepth && child.name.toLowerCase() !== ".mh-session-trash") await walk(file, depth + 1);
            continue;
          }
          if (!child.isFile()) continue;
          const selected = format === "kimi2" ? child.name === "state.json" && (depth === 2 || depth === 3 && path.basename(dir) === "session-meta") : engine === "grok" ? child.name === "summary.json" : engine === "kimi" ? child.name === "context.jsonl" || child.name.endsWith(".jsonl") && depth === 1 : child.name.endsWith(".jsonl");
          if (!selected) continue;
          if (format === "kimi2" && depth === 3) {
            try { await safeStat(root, path.join(path.dirname(dir), "state.json"), verifiedDirs); continue; }
            catch (error) { if (error.code !== "ENOENT") { status.skipped++; continue; } }
          }
          if (found.length >= maxFiles) { truncated = true; break; }
          found.push({ root, file, format });
        }
      }
      await walk(root, 0);
    }
    const concurrency = 8;
    let cursor = 0;
    const outcomes = new Array(found.length);
    const worker = async () => {
      while (cursor < found.length) {
        const i = cursor++;
        const source = found[i];
        try {
          const cacheKey = `${engine}:${source.format || ""}:${source.file}`;
          let stat = null, parsed = null, cached = fileMetaCache?.get(cacheKey);
          if (cached) {
            stat = await safeStat(source.root, source.file, verifiedDirs);
            if (stat.isFile() && sameStat(cached.stat, stat)) {
              parsed = cached.parsed;
              if (cached.historyFile) {
                source.historyFile = cached.historyFile;
                if (source.format === "kimi2" && !(await safeStat(source.root, source.historyFile, verifiedDirs)).isFile()) throw fail(409, "native_history_source_unavailable");
              }
            } else {
              cached = null;
            }
          }
          if (!cached) {
            const data = await readBounded(source.root, source.file, maxPrefixBytes, false, verifiedDirs);
            stat = data.stat;
            if (source.format === "pi") {
              let rows = lines(data.buffer, data.truncated).rows;
              if (data.truncated) {
                const tail = await readBounded(source.root, source.file, maxPrefixBytes, true, verifiedDirs);
                if (!sameStat(tail.stat, data.stat)) throw fail(409, "native_history_source_changed");
                let bytes = tail.buffer; if (tail.startsMidLine) { const cut = bytes.indexOf(10); bytes = cut < 0 ? Buffer.alloc(0) : bytes.subarray(cut + 1); }
                rows = rows.concat(lines(bytes).rows);
              }
              parsed = parsePiMetadata(rows);
            } else if (source.format === "kimi2") {
              const sessionDir = path.basename(path.dirname(source.file)) === "session-meta" ? path.dirname(path.dirname(source.file)) : path.dirname(source.file);
              parsed = parseKimi2Metadata(JSON.parse(data.buffer.toString("utf8")), path.basename(sessionDir));
              source.historyFile = path.join(sessionDir, "agents", "main", "wire.jsonl");
              if (parsed?.archived) {
                if (fileMetaCache) fileMetaCache.set(cacheKey, { stat: pickStat(stat), parsed: { excluded: true }, historyFile: source.historyFile });
                outcomes[i] = { excluded: true };
                continue;
              }
              if (!(await safeStat(source.root, source.historyFile, verifiedDirs)).isFile()) throw fail(409, "native_history_source_unavailable");
            } else if (engine === "codex") parsed = codexParse(data.buffer, data.truncated);
            else if (engine === "claude") parsed = claudeParse(data.buffer, path.basename(source.file, ".jsonl"), data.truncated);
            else if (engine === "kimi") parsed = kimiParse(data.buffer, path.basename(source.file) === "context.jsonl" ? path.basename(path.dirname(source.file)) : path.basename(source.file, ".jsonl"), data.truncated);
            else if (engine === "grok") parsed = await grokMetadata(source, data);
            else parsed = null;
            if (fileMetaCache && parsed) {
              // Persist lightweight catalog metadata only; never store transcript bodies.
              const light = parsed.excluded
                ? { excluded: true }
                : { nativeId: parsed.nativeId, project: parsed.project, createdAt: parsed.createdAt, updatedAt: parsed.updatedAt || null, title: parsed.title || "", titleSource: parsed.titleSource || null, model: parsed.model || null, corrupt: parsed.corrupt || 0 };
              fileMetaCache.set(cacheKey, { stat: pickStat(stat), parsed: light, historyFile: source.historyFile || null });
            }
          }
          if (parsed?.excluded) { outcomes[i] = { excluded: true }; continue; }
          if (!parsed || !parsed.nativeId || parsed.nativeId.length > 256 || /[\u0000-\u001f]/.test(parsed.nativeId)) { outcomes[i] = { skipped: true }; continue; }
          let resume = await resumability(parsed.project, resumeCache);
          if (source.format === "pi") {
            const managed = managedPiRoots.some(root => cmpPath(root) === cmpPath(source.root)); let hasBinding = false;
            if (managed) try { hasBinding = (await safeStat(source.root, path.join(source.root, `${parsed.nativeId}.index.json`), verifiedDirs)).isFile(); } catch (_) {}
            if (!managed || !hasBinding) resume = { canResume: false, reason: managed ? "pi_resume_binding_unavailable" : "pi_external_session_view_only" };
          }
          if (source.format === "kimi2") resume = { canResume: false, reason: "native_session_format_resume_not_confirmed" };
          const indexedTitle = titleIndexes.get(source.root)?.titles.get(parsed.nativeId);
          const title = firstText(indexedTitle, parsed.title), titleSource = !title ? "unavailable" : indexedTitle ? "native-index" : parsed.titleSource || "native-summary";
          const nativeFormat = source.format || (engine === "kimi" ? "kimi-legacy" : null);
          const item = { id: idOf(engine, parsed.nativeId, source.format), engine, nativeId: parsed.nativeId, ...(nativeFormat ? { nativeFormat } : {}), title: titleOf(title), titleSource, project: parsed.project, projectKey: projectKeyOf(parsed.project),
            createdAt: parsed.createdAt, updatedAt: parsed.updatedAt || stat.mtime.toISOString(), model: parsed.model || null, ...resume };
          source.catalogStat = pickStat(stat);
          outcomes[i] = { entry: { item, source }, corrupt: Boolean(parsed.corrupt) };
        } catch (_) { outcomes[i] = { skipped: true }; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, found.length) }, worker));
    for (const outcome of outcomes) {
      if (!outcome) continue;
      status.files++;
      if (outcome.excluded) status.excluded++;
      else if (outcome.skipped) status.skipped++;
      else if (outcome.entry) {
        entries.push(outcome.entry);
        if (outcome.corrupt) status.skipped++;
      }
    }
    if (engine === "codex") {
      // Titles have their own coverage. A rollout can be listed even if its optional rename index is unreadable.
      const indexStates = [...titleIndexes.values()].map(value => value.status);
      const severity = ["error", "partial", "ready", "missing", "not_configured"];
      status.titleIndex = { status: severity.find(value => indexStates.some(row => row.status === value)) || "missing", skipped: indexStates.reduce((sum, row) => sum + row.skipped, 0), truncated: indexStates.some(row => row.truncated) };
    }
    if (!hadRoot) status.status = missing === scopes.length ? "missing" : "error";
    else if (status.skipped || truncated) status.status = "partial";
    if (truncated) status.reason = "native_history_scan_limit";
    return { entries, status, truncated };
  }

  async function tryHydrateDiskCache(epoch) {
    if (diskHydrated || !catalogCacheFile || cacheMs <= 0) return null;
    diskHydrated = true;
    try {
      const raw = await fs.readFile(catalogCacheFile, "utf8");
      if (raw.length > 16 * 1024 * 1024) return null;
      const saved = JSON.parse(raw);
      if (generation !== epoch || !saved || saved.v !== CACHE_SCHEMA_VERSION || saved.rootsHash !== rootsHash || !Array.isArray(saved.entries) || !Array.isArray(saved.statuses)) return null;
      if (fileMetaCache && Array.isArray(saved.fileMeta)) {
        for (const pair of saved.fileMeta) {
          if (Array.isArray(pair) && typeof pair[0] === "string" && pair[1] && typeof pair[1] === "object") fileMetaCache.set(pair[0], pair[1]);
        }
      }
      const index = new Map();
      for (const entry of saved.entries) {
        if (entry?.item?.id && entry.source && typeof entry.source.root === "string") index.set(entry.item.id, entry);
      }
      return {
        at: typeof saved.at === "number" ? saved.at : 0,
        index,
        items: [...index.values()].map(e => e.item).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)),
        statuses: saved.statuses.map(cachedCatalogStatus),
        truncated: Boolean(saved.truncated),
      };
    } catch (_) { return null; }
  }

  // Reuse the persisted catalog as an index. Only directory requests should
  // launch a full background refresh when opening an existing source.
  async function loadDiskIndex() {
    if (cache || !catalogCacheFile || cacheMs <= 0 || pending) return;
    if (!diskLookup && !diskHydrated) {
      const epoch = generation;
      diskLookup = tryHydrateDiskCache(epoch).then(result => {
        if (result && generation === epoch && !cache && !closing) cache = { ...result, fromDisk: true };
      }).finally(() => { diskLookup = null; });
    }
    if (diskLookup) await diskLookup;
  }

  async function persistDiskCache(result) {
    if (!catalogCacheFile || cacheMs <= 0 || closing) return;
    try {
      const payload = JSON.stringify({
        v: CACHE_SCHEMA_VERSION,
        rootsHash,
        at: result.at,
        statuses: result.statuses,
        truncated: result.truncated,
        entries: [...result.index.values()],
        fileMeta: fileMetaCache ? [...fileMetaCache.entries()].slice(-6000) : [],
      });
      await fs.mkdir(path.dirname(catalogCacheFile), { recursive: true });
      const tmp = `${catalogCacheFile}.tmp.${process.pid}.${Date.now()}`;
      await fs.writeFile(tmp, payload, "utf8");
      await fs.rename(tmp, catalogCacheFile);
    } catch (_) {}
  }

  function runDiscovery(epoch) {
    return (async () => {
      const results = await Promise.all(ENGINES.map(discoverEngine));
      const index = new Map();
      for (const result of results) for (const entry of result.entries) {
        const old = index.get(entry.item.id);
        if (!old || entry.item.updatedAt > old.item.updatedAt) index.set(entry.item.id, entry);
      }
      const result = { at: now(), index, items: [...index.values()].map(e => e.item).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)), statuses: results.map(r => catalogStatus(r.status, r.truncated)), truncated: results.some(r => r.truncated) };
      if (generation === epoch) {
        lookupEntries.clear();
        cache = result;
        const p = persistDiskCache(result).catch(() => {}).finally(() => { if (pendingPersist === p) pendingPersist = null; });
        pendingPersist = p;
      }
      return result;
    })();
  }

  function triggerBackgroundRefresh() {
    if (closing || pending || backgroundRefresh) return;
    const epoch = generation;
    const work = runDiscovery(epoch).catch(() => {}).finally(() => { if (backgroundRefresh === work) backgroundRefresh = null; });
    backgroundRefresh = work;
  }

  async function snapshot(force) {
    if (force && pending && pendingForced) return pending;
    if (force) invalidate();
    if (!force && !cache && catalogCacheFile) await loadDiskIndex();
    if (!force && cache?.fromDisk) {
      delete cache.fromDisk;
      triggerBackgroundRefresh();
      return cache;
    }
    if (cache && now() - cache.at < cacheMs) return cache;
    if (!force && cache && catalogCacheFile && cacheMs > 0) {
      triggerBackgroundRefresh();
      return cache;
    }
    if (pending) return pending;
    const epoch = generation;
    const inflight = runDiscovery(epoch);
    pending = inflight; pendingForced = Boolean(force);
    try { return await inflight; } finally { if (pending === inflight) { pending = null; pendingForced = false; } }
  }

  async function catalogSnapshot(params = {}) {
    const data = await snapshot(params.refresh === true || params.refresh === "1");
    return { items: data.items.map(item => ({ ...item })), groups: groupsOf(data.items), statuses: data.statuses.map(row => ({ ...row, ...(row.titleIndex ? { titleIndex: { ...row.titleIndex } } : {}) })), truncated: data.truncated, capturedAt: new Date(data.at).toISOString() };
  }

  async function list(params = {}, trusted = {}) {
    const engine = typeof params.engine === "string" ? params.engine : null;
    if (engine && !ENGINES.includes(engine)) return { items: [], groups: [], nextCursor: null, statuses: [{ engine, status: "unsupported", reason: "native_history_format_not_connected", truncated: false }], truncated: false };
    const projectKey = params.projectKey == null || params.projectKey === "" ? null : params.projectKey;
    if (projectKey !== null && (typeof projectKey !== "string" || !/^np_(?:[a-f0-9]{64}|unassigned)$/.test(projectKey))) throw fail(400, "native_history_project_key_invalid");
    let offset = 0;
    let cursor = null;
    if (params.cursor != null && params.cursor !== "") {
      if (typeof params.cursor !== "string" || !(cursor = /^nc_([a-f0-9]{16})_([a-f0-9]{16})_(\d{1,6})$/.exec(params.cursor))) throw fail(400, "native_history_cursor_invalid");
      offset = Number(cursor[3]);
    }
    const limit = Math.max(1, Math.min(100, Number.isInteger(Number(params.limit)) && Number(params.limit) > 0 ? Number(params.limit) : 60));
    const data = await snapshot(params.refresh === true || params.refresh === "1"), scoped = data.items.filter(item => (!engine || item.engine === engine) && (!trusted.visible || trusted.visible(item))), groups = groupsOf(scoped);
    if (projectKey && !groups.some(group => group.key === projectKey)) throw fail(404, "native_history_project_not_found");
    const items = scoped.filter(item => !projectKey || item.projectKey === projectKey);
    const filterTag = crypto.createHash("sha256").update(JSON.stringify([engine, projectKey])).digest("hex").slice(0, 16);
    const versionTag = crypto.createHash("sha256").update(JSON.stringify(items.map(item => [item.id, item.projectKey, item.updatedAt, item.title]))).digest("hex").slice(0, 16);
    if (cursor && cursor[1] !== filterTag) throw fail(400, "native_history_cursor_filter_mismatch");
    if (cursor && cursor[2] !== versionTag) throw fail(409, "native_history_cursor_stale");
    const statuses = data.statuses.filter(row => !engine || row.engine === engine).map(row => ({ ...row, ...(row.titleIndex ? { titleIndex: { ...row.titleIndex } } : {}) }));
    return { items: items.slice(offset, offset + limit).map(item => ({ ...item })), groups, nextCursor: offset + limit < items.length ? `nc_${filterTag}_${versionTag}_${offset + limit}` : null,
      statuses, truncated: statuses.some(row => row.truncated) };
  }

  function revisionOf(item, metadataStat, historyStat) {
    const identity = stat => [String(stat.dev), String(stat.ino), stat.size, stat.mtimeMs, stat.ctimeMs];
    return crypto.createHash("sha256").update(JSON.stringify([item.engine, item.nativeId, metadataStat && identity(metadataStat), identity(historyStat)])).digest("hex");
  }

  async function resolveSource(id, lookupEntry = null) {
    if (typeof id !== "string" || !/^nh_[a-f0-9]{64}$/.test(id)) throw fail(400, "native_history_id_invalid");
    const entry = lookupEntry || (await snapshot()).index.get(id);
    if (!entry) throw fail(404, "native_history_not_found");
    if (entry.item.engine === "dsh") return dsh.resolve(entry);
    let file = entry.source.file, metadataStat = null, historyStat, project = entry.item.project;
    try {
      if (entry.source.format === "kimi2") {
        if (path.basename(path.dirname(entry.source.file)) === "session-meta") {
          const preferred = path.join(path.dirname(path.dirname(entry.source.file)), "state.json");
          try { await safeStat(entry.source.root, preferred); throw fail(409, "native_history_source_changed"); }
          catch (error) { if (error.code !== "ENOENT") throw error; }
        }
        const metadata = await readBounded(entry.source.root, entry.source.file, maxPrefixBytes), sessionDir = path.basename(path.dirname(entry.source.file)) === "session-meta" ? path.dirname(path.dirname(entry.source.file)) : path.dirname(entry.source.file);
        const parsed = parseKimi2Metadata(JSON.parse(metadata.buffer.toString("utf8")), path.basename(sessionDir));
        if (!parsed || parsed.archived || parsed.nativeId !== entry.item.nativeId || cmpPath(parsed.project || "") !== cmpPath(project || "")) throw fail(409, "native_history_source_changed");
        metadataStat = metadata.stat; file = entry.source.historyFile;
      } else if (entry.item.engine === "grok") {
        const metadata = await readBounded(entry.source.root, entry.source.file, maxPrefixBytes), parsed = await grokMetadata(entry.source, metadata);
        if (!parsed || parsed.nativeId !== entry.item.nativeId || cmpPath(parsed.project || "") !== cmpPath(project || "")) throw fail(409, "native_history_source_changed");
        metadataStat = metadata.stat; file = parsed.historyFile;
      }
      historyStat = await safeStat(entry.source.root, file);
      if (!historyStat.isFile()) throw fail(409, "native_history_source_changed");
      if (!metadataStat && (lookupEntry && ["codex", "claude"].includes(entry.item.engine) || entry.source.catalogStat && !sameStat(entry.source.catalogStat, historyStat))) {
        const header = await readBounded(entry.source.root, file, maxPrefixBytes), rows = lines(header.buffer).rows;
        if (entry.source.format === "pi") {
          const meta = parsePiMetadata(rows);
          if (!meta || meta.nativeId !== entry.item.nativeId || cmpPath(meta.project || "") !== cmpPath(project || "")) throw fail(409, "native_history_source_changed");
        } else if (entry.item.engine === "codex") {
          const meta = rows.find(row => row.type === "session_meta")?.payload;
          if (!meta || meta.id !== entry.item.nativeId || cmpPath(projectOf(meta.cwd) || "") !== cmpPath(project || "")) throw fail(409, "native_history_source_changed");
          const source = meta.source;
          if (source && typeof source === "object" && (Object.hasOwn(source, "subagent") || Object.hasOwn(source, "internal"))) throw fail(404, "native_history_not_found");
        } else if (entry.item.engine === "claude") {
          const owner = rows.find(row => typeof row.sessionId === "string");
          if (lookupEntry && (rows[0]?.isSidechain || rows[0]?.teamName || owner?.isSidechain || owner?.teamName)) throw fail(404, "native_history_not_found");
          if (lookupEntry && owner?.sessionId !== entry.item.nativeId) throw fail(409, "native_history_source_changed");
          const meta = rows.find(row => typeof row.sessionId === "string" && typeof row.cwd === "string" && !row.isSidechain && !row.teamName)
            || (lookupEntry && !project ? owner : null);
          if (!meta || meta.sessionId !== entry.item.nativeId || cmpPath(projectOf(meta.cwd) || "") !== cmpPath(project || "")) throw fail(409, "native_history_source_changed");
        }
        if (!sameStat(historyStat, header.stat)) throw fail(409, "native_history_source_changed");
      }
      if (metadataStat && !sameStat(metadataStat, await safeStat(entry.source.root, entry.source.file))) throw fail(409, "native_history_source_changed");
    } catch (error) { if (error.statusCode) throw error; throw fail(409, "native_history_source_unavailable"); }
    let resume = await resumability(project);
    if (entry.source.format === "kimi2") resume = { canResume: false, reason: "native_session_format_resume_not_confirmed" };
    if (entry.source.format === "cursor") resume = { canResume: false, reason: "cursor_native_history_view_only" };
    if (entry.source.format === "antigravity") resume = await antigravityResumability(entry.source.root, entry.item.nativeId, project);
    if (entry.source.format === "pi") {
      const managed = managedPiRoots.some(root => cmpPath(root) === cmpPath(entry.source.root)); let hasBinding = false;
      if (managed) try { hasBinding = (await safeStat(entry.source.root, path.join(entry.source.root, `${entry.item.nativeId}.index.json`))).isFile(); } catch (_) {}
      if (!managed || !hasBinding) resume = { canResume: false, reason: managed ? "pi_resume_binding_unavailable" : "pi_external_session_view_only" };
    }
    const sourceRevision = revisionOf(entry.item, metadataStat, historyStat);
    const publicEntry = { ...entry.item, ...resume, catalogUpdatedAt: entry.item.updatedAt, updatedAt: historyStat.mtime.toISOString(), sourceRevision };
    return { ...publicEntry, root: entry.source.root, file, metadataFile: metadataStat ? entry.source.file : null, metadataStat, historyStat, size: historyStat.size, format: entry.source.format || null, public: publicEntry };
  }

  async function checkSource(context) {
    if (context.engine === "dsh") return dsh.check(context);
    try {
      if (!sameStat(context.historyStat, await safeStat(context.root, context.file))) throw fail(409, "native_history_source_changed");
      if (context.metadataStat && !sameStat(context.metadataStat, await safeStat(context.root, context.metadataFile))) throw fail(409, "native_history_source_changed");
    } catch (error) { if (error.statusCode) throw error; throw fail(409, "native_history_source_unavailable"); }
  }

  async function openSource(context) {
    await checkSource(context);
    let handle;
    try { handle = await fs.open(context.file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0)); }
    catch (_) { throw fail(409, "native_history_source_unavailable"); }
    if (!sameStat(context.historyStat, await handle.stat())) { await handle.close(); throw fail(409, "native_history_source_changed"); }
    return handle;
  }

  const dsh = createDshHistory({ ...options, maxFiles, maxEntries, safeStat, readBounded, parts, titleOf });
  const pager = createNativeHistoryPager({ ...options, resolve: resolveSource, open: openSource, check: checkSource });
  async function readPage(id, params = {}) {
    if (closing) throw fail(503, "native_history_reader_closed");
    if (typeof id !== "string" || !/^nh_[a-f0-9]{64}$/.test(id)) throw fail(400, "native_history_id_invalid");
    // Keep the existing pager's lease before its source reads. Re-discovery
    // here for an already-known non-DSH source would move I/O outside that lease.
    let entry = cache?.index.get(id);
    if (!entry || entry.item.engine === "dsh") entry = (await snapshot()).index.get(id);
    if (!entry) throw fail(404, "native_history_not_found");
    // Use this captured catalog entry: another snapshot inside the serialized
    // DSH reader could wait on its own discovery when the catalog expires.
    return entry.item.engine === "dsh" ? dsh.readPage(id, params, () => dsh.resolve(entry)) : pager.readPage(id, params);
  }
  function assertOwner(item, expected) {
    if (expected.engine && item.engine !== expected.engine || expected.nativeId && item.nativeId !== expected.nativeId
        || expected.nativeFormat && item.nativeFormat !== expected.nativeFormat) throw fail(409, "native_history_source_changed");
    if (expected.project !== undefined && cmpPath(item.project || "") !== cmpPath(expected.project || "")) throw fail(409, "native_history_project_changed");
  }

  async function lookupSource(id, expected = {}, retry = true) {
    if (closing) throw fail(503, "native_history_reader_closed");
    if (typeof id !== "string" || !/^nh_[a-f0-9]{64}$/.test(id)) throw fail(400, "native_history_id_invalid");
    const epoch = generation;
    await loadDiskIndex();
    let entry = cache?.index.get(id) || lookupEntries.get(id);
    const hint = expected.engine && expected.nativeId && RUNTIME_HISTORY_ENGINES.has(expected.engine);
    const fetched = !entry && !hint;
    if (fetched) entry = (await snapshot()).index.get(id);
    if (fetched && !entry) throw fail(404, "native_history_not_found");
    const { engine, nativeId } = entry?.item || expected;
    if (entry) assertOwner(entry.item, expected);
    // For known owners only inspect their original source. Never accept a path
    // supplied by a caller, or let an old index point at an unconfigured root.
    if (!RUNTIME_HISTORY_ENGINES.has(engine)) {
      const source = await resolveSource(id, fetched ? entry : null);
      assertOwner(source, expected);
      return source;
    }
    if (typeof nativeId !== "string" || !nativeId || nativeId.length > 256 || /[\u0000-\u001f]/.test(nativeId)
        || idOf(engine, nativeId) !== id) throw fail(409, "native_history_source_changed");
    if (engine === "antigravity") {
      if (/[\\/:]/.test(nativeId) || nativeId.startsWith(".") || nativeId === "tempmediaStorage") throw fail(409, "native_history_source_changed");
      // The SQLite workspace/parent binding can change without any log write.
      const { entries } = await discoverAntigravity(nativeId);
      if (entries.length > 1) throw fail(409, "native_history_identity_ambiguous");
      if (entry && entries.length) {
        assertOwner(entries[0].item, entry.item);
        if (entry.source.root !== entries[0].source.root || entry.source.file !== entries[0].source.file) throw fail(409, "native_history_source_changed");
      }
      entry = entries[0];
    } else if (!entry) {
      // Cold bindings only supply opaque IDs. Share discovery within the
      // requested engine without mixing simultaneous Claude and Codex scans.
      if (!engineLookups.has(engine)) {
        const scan = discoverEngine(engine).finally(() => { if (engineLookups.get(engine) === scan) engineLookups.delete(engine); });
        engineLookups.set(engine, scan);
      }
      const matches = (await engineLookups.get(engine)).entries.filter(candidate => candidate.item.id === id);
      if (matches.length > 1) throw fail(409, "native_history_identity_ambiguous");
      entry = matches[0];
    }
    if (!entry) throw fail(404, "native_history_not_found");
    const { root, file } = entry.source;
    if (entry.item.id !== id || !roots[engine].includes(root) || typeof file !== "string" || !inside(root, file)
        || !file.endsWith(".jsonl") || path.relative(root, file).toLowerCase().split(path.sep).includes(".mh-session-trash")
        || engine !== "antigravity" && entry.source.format
        || engine === "claude" && path.relative(root, file).split(path.sep).length > 2) throw fail(409, "native_history_source_changed");
    assertOwner(entry.item, expected);
    const context = await resolveSource(id, entry);
    if (closing) throw fail(503, "native_history_reader_closed");
    if (epoch !== generation) {
      // A forced sidebar refresh must not interrupt a valid task. Retry once,
      // but never follow a re-bound owner or a removed source.
      if (pendingForced && pending) await pending;
      const current = cache?.index.get(id);
      if (!retry || !current || current.source.root !== root || current.source.file !== file) throw fail(409, "native_history_source_changed");
      assertOwner(current.item, entry.item);
      return lookupSource(id, expected, false);
    }
    if (!cache?.index.has(id)) {
      if (lookupEntries.size >= 128) lookupEntries.delete(lookupEntries.keys().next().value);
      lookupEntries.set(id, entry);
    }
    return context;
  }

  async function describe(id, params = {}) {
    // Explicit legacy imports follow the same catalog as read(). A relocated
    // project can then be shown read-only without retargeting a live binding.
    const context = params.forImport === true ? await resolveSource(id) : await lookupSource(id);
    return context.public;
  }

  // Server-only. The public DTO never includes a local root or a reusable
  // proof. Proofs stay bound to this reader and retain no transcript bytes.
  async function runtimeDescription(context, prior, verifyTail) {
    const { id, engine, nativeId, project, sourceRevision, root, file, size } = context;
    const result = { source: context.public, storageRoot: root || null, fileIdentity: null, size };
    const changed = () => fail(409, "native_history_source_changed");
    if (!RUNTIME_HISTORY_ENGINES.has(engine) || engine === "claude" && !project || !size || size > maxRuntimeHashBytes) {
      if (prior) throw changed();
      return result;
    }
    if (prior && (size <= prior.size || size - prior.size > maxRuntimeTailBytes || prior.sourceRevision === sourceRevision)) throw changed();
    const handle = await openSource(context);
    try {
      // Number-valued inode IDs can lose precision on Windows. Use exact
      // handle identifiers and bind even a valid append to the original path.
      const stat = await handle.stat({ bigint: true });
      if (!stat.ino || stat.nlink !== 1n || stat.size !== BigInt(size)) {
        if (prior) throw changed();
        return result;
      }
      const fileIdentity = crypto.createHash("sha256").update(JSON.stringify([
        id, engine, nativeId, project, root, file, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)
      ])).digest("hex");
      if (prior && prior.fileIdentity !== fileIdentity) throw changed();
      const version = [fileIdentity, sourceRevision, stat.ctimeNs, stat.mtimeNs].join(":");
      const memo = recentDigests.get(id);
      let digest = !prior && memo?.version === version ? memo.digest : null, tail, previousUuid;
      if (!digest) {
        const hash = crypto.createHash("sha256");
        const prefixSize = prior ? prior.size : size;
        const block = Buffer.allocUnsafe(Math.min(128 * 1024, prefixSize));
        const boundary = prior && engine === "claude" ? Buffer.allocUnsafe(block.length) : null;
        let offset = 0, lastByte;
        while (offset < prefixSize) {
          const { bytesRead } = await handle.read(block, 0, Math.min(block.length, prefixSize - offset), offset);
          if (!bytesRead) throw changed();
          lastByte = block[bytesRead - 1];
          hash.update(block.subarray(0, bytesRead));
          if (boundary && offset + bytesRead > prefixSize - boundary.length) {
            const relative = offset - (prefixSize - boundary.length);
            block.copy(boundary, Math.max(0, relative), Math.max(0, -relative), bytesRead);
          }
          offset += bytesRead;
        }
        if (prior) {
          if (hash.copy().digest("hex") !== prior.digest) throw changed();
          if (boundary) {
            previousUuid = claudePreviousUuid(boundary, prior);
            if (!previousUuid || !verifyTail) throw changed();
          }
          tail = Buffer.alloc(size - offset);
          while (offset < size) {
            const { bytesRead } = await handle.read(tail, offset - prefixSize, size - offset, offset);
            if (!bytesRead) throw changed();
            offset += bytesRead;
          }
          if (lastByte !== 10 && tail[0] !== 10 && !(tail[0] === 13 && tail[1] === 10)) throw changed();
          hash.update(tail);
        }
        digest = hash.digest("hex");
      }
      await checkSource(context);
      const after = await fs.lstat(file, { bigint: true });
      if (closing || after.dev !== stat.dev || after.ino !== stat.ino || after.size !== stat.size
          || after.ctimeNs !== stat.ctimeNs || after.mtimeNs !== stat.mtimeNs || after.nlink !== 1n) throw changed();
      if (verifyTail && (engine === "claude" ? verifyTail(tail, previousUuid) : verifyTail(tail)) !== true) throw changed();
      if (recentDigests.size >= 128) recentDigests.delete(recentDigests.keys().next().value);
      recentDigests.set(id, { version, digest });
      result.fileIdentity = fileIdentity;
      runtimeBaselines.set(result, { id, engine, nativeId, project, sourceRevision, fileIdentity, size, digest });
      return result;
    } catch (error) {
      throw error.statusCode ? error : fail(409, "native_history_source_unavailable");
    } finally { await handle.close(); }
  }

  async function describeForRuntime(id, expected = {}) {
    return runtimeDescription(await lookupSource(id, expected));
  }

  async function verifyRuntimeAppend(before, verifyTail) {
    const prior = runtimeBaselines.get(before);
    if (!prior || arguments.length > 1 && typeof verifyTail !== "function") throw fail(409, "native_history_append_unverified");
    const source = await lookupSource(prior.id, prior);
    return runtimeDescription(source, prior, verifyTail);
  }

  async function describeNative(engine, nativeId) {
    if (!ENGINES.includes(engine)) throw fail(400, "native_history_format_not_connected");
    if (typeof nativeId !== "string" || !nativeId || nativeId.length > 256 || /[\u0000-\u001f]/.test(nativeId)) throw fail(400, "native_history_id_invalid");
    const matches = (await snapshot()).items.filter(item => item.engine === engine && item.nativeId === nativeId);
    if (!matches.length) throw fail(404, "native_history_not_found");
    if (matches.length > 1) throw fail(409, "native_history_identity_ambiguous");
    return describe(matches[0].id);
  }

  // Compatibility preview only. New history views use describe/readPage and
  // never persist this body projection into MH state.
  async function read(id) {
    if (typeof id !== "string" || !/^nh_[a-f0-9]{64}$/.test(id)) throw fail(400, "native_history_id_invalid");
    const data = await snapshot(), entry = data.index.get(id); if (!entry) throw fail(404, "native_history_not_found");
    // The legacy import route persists this preview. DSH is source-backed only;
    // callers must use metadata references and transient message pages.
    if (entry.item.engine === "dsh") throw fail(501, "dsh_history_reference_required");
    if (entry.source.format) {
      const page = await readPage(id, { limit: 50 });
      return { ...page, preview: true, truncated: Boolean(page.nextCursor), coverage: { ...page.coverage, history: page.nextCursor ? "partial" : page.coverage.history, truncated: Boolean(page.nextCursor) } };
    }
    let loaded, parsed, metadataStat = null;
    try {
      if (entry.item.engine === "grok") {
        const metadata = await readBounded(entry.source.root, entry.source.file, maxPrefixBytes), source = await grokMetadata(entry.source, metadata);
        if (!source || source.nativeId !== entry.item.nativeId) throw fail(409, "native_history_source_changed");
        metadataStat = metadata.stat;
        loaded = await readBounded(entry.source.root, source.historyFile, maxHistoryBytes);
        if (!sameStat(metadataStat, await safeStat(entry.source.root, entry.source.file))) throw fail(409, "native_history_source_changed");
        parsed = grokParse(loaded.buffer, source.nativeId, source.project, source.summary);
      } else loaded = await readBounded(entry.source.root, entry.source.file, maxHistoryBytes);
    }
    catch (error) { if (error.statusCode) throw error; throw fail(404, "native_history_source_unavailable"); }
    if (!parsed) parsed = entry.item.engine === "codex" ? codexParse(loaded.buffer) : entry.item.engine === "claude" ? claudeParse(loaded.buffer) : entry.item.engine === "kimi" ? kimiParse(loaded.buffer, entry.item.nativeId) : null;
    if (parsed?.excluded) throw fail(404, "native_history_not_found");
    if (!parsed || idOf(entry.item.engine, parsed.nativeId) !== id) throw fail(409, "native_history_source_changed");
    if (cmpPath(parsed.project || "") !== cmpPath(entry.item.project || "")) throw fail(409, "native_history_project_changed");
    const resume = await resumability(parsed.project);
    const statIdentity = stat => [String(stat.dev), String(stat.ino), stat.size, stat.mtimeMs, stat.ctimeMs];
    const sourceRevision = crypto.createHash("sha256").update(JSON.stringify([entry.item.engine, entry.item.nativeId, metadataStat && statIdentity(metadataStat), statIdentity(loaded.stat)])).digest("hex");
    const truncated = loaded.truncated || Boolean(parsed.corrupt) || parsed.messages.length > 500;
    let total = 0;
    const messages = parsed.messages.slice(0, 500).map(m => { const value = m.text.slice(0, Math.min(128000, Math.max(0, 1024 * 1024 - total))); total += value.length; return { ...m, text: value }; }).filter(m => m.text);
    const limited = truncated || total >= 1024 * 1024 || parsed.messages.some(m => m.text.length > 128000);
    return { ...entry.item, catalogUpdatedAt: entry.item.updatedAt, project: parsed.project, ...resume, model: parsed.model || entry.item.model, updatedAt: loaded.stat.mtime.toISOString(), sourceRevision, messages, preview: true, truncated: limited, coverage: { history: limited || parsed.partial ? "partial" : "complete", truncated: limited, toolDetails: "not_imported" } };
  }
  async function resolveMutationSource(id) {
    await snapshot();
    const source = await resolveSource(id);
    await checkSource(source);
    if (source.engine === "dsh") return dsh.mutation(source);
    return source; // Server-only descriptor. Never include this object in HTTP DTOs.
  }
  async function resolveStorageRoot(id) {
    const source = await lookupSource(id);
    return source.root || null; // Server-only path. Never include in HTTP DTOs.
  }
  async function resolveStorageRootByNative(engine, nativeId) {
    if (!ENGINES.includes(engine)) return null;
    if (typeof nativeId !== "string" || !nativeId || nativeId.length > 256 || /[\u0000-\u001f]/.test(nativeId)) return null;
    if (engine === "antigravity") {
      try { return (await lookupSource(idOf(engine, nativeId), { engine, nativeId })).root || null; }
      catch (error) { if (error.statusCode === 404 || error.code === "native_history_identity_ambiguous") return null; throw error; }
    }
    const matches = (await snapshot()).items.filter(item => item.engine === engine && item.nativeId === nativeId);
    if (matches.length !== 1) return null;
    return resolveStorageRoot(matches[0].id);
  }
  function invalidate() { generation++; cache = null; pending = null; pendingForced = false; diskHydrated = true; lookupEntries.clear(); engineLookups.clear(); recentDigests.clear(); }
  return { list, catalogSnapshot, read, describe, describeNative, describeForRuntime, verifyRuntimeAppend, resolveMutationSource, resolveStorageRoot, resolveStorageRootByNative, invalidate, forgetSources: pager.forgetSources, readPage, close: async () => { closing = true; try { await backgroundRefresh; } catch (_) {} try { await pendingPersist; } catch (_) {} await pager.close(); await dsh.close(); } };
}

module.exports = { createNativeHistory };
