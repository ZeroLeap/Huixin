"use strict";

// Server-only trusted source descriptors. No request path or transcript body is
// accepted here. The caller durably saves returned manifests (also on errors).
const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { encodeSegment: dshSegment, projectKey: dshProjectKey, generationOf: dshGeneration } = require("./native-history-dsh");
const VERSION = 1;
const DEFAULT_LIMITS = { maxEntries: 10000, maxBytes: 1024 * 1024 * 1024, maxDepth: 24 };
const cmp = value => process.platform === "win32" ? value.toLowerCase() : value;
const inside = (root, file) => { const rel = path.relative(root, file); return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel); };
const error = code => Object.assign(new Error(code), { code, statusCode: 409 });
const clone = value => JSON.parse(JSON.stringify(value));
const identity = s => ({ dev: String(s.dev), ino: String(s.ino), size: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs, nlink: s.nlink });
const same = (a, b, anchor = false) => a && b && String(a.dev) === String(b.dev) && String(a.ino) === String(b.ino)
  && (anchor || ["size", "mtimeMs", "ctimeMs", "nlink"].every(k => a[k] === b[k]));
function absolute(value) {
  if (typeof value !== "string" || !path.isAbsolute(value) || value.includes("\0") || /^[\\/]{2}/.test(value) || cmp(path.resolve(value)) !== cmp(value)) throw error("native_files_path_invalid");
  return value;
}
function component(value) { if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(value)) throw error("native_files_component_invalid"); return value; }
async function missing(file) { try { await fs.lstat(file); return false; } catch (e) { if (e.code === "ENOENT") return true; throw e; } }
async function safe(root, file) {
  absolute(root); absolute(file);
  if (!inside(root, file)) throw error("native_files_outside_root");
  let current = root;
  const segments = ["", ...path.relative(root, file).split(path.sep).filter(Boolean)];
  let stat;
  for (const segment of segments) {
    if (segment) current = path.join(current, segment);
    stat = await fs.lstat(current);
    if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) throw error("native_files_link_or_special");
    if (cmp(await fs.realpath(current)) !== cmp(current)) throw error("native_files_realpath_changed");
    if (current !== file && !stat.isDirectory()) throw error("native_files_parent_invalid");
    if (stat.isFile() && stat.nlink !== 1) throw error("native_files_hardlink");
  }
  return stat;
}
function protectedTarget(project, target) {
  // A source cwd and all its ancestors must survive, even when cwd is inside
  // what a format would otherwise identify as a session-owned directory.
  if (project && inside(target, project)) throw error("native_files_project_protected");
}
async function anchors(root, file) {
  const result = []; let current = root;
  for (const segment of ["", ...path.relative(root, path.dirname(file)).split(path.sep).filter(Boolean)]) {
    if (segment) current = path.join(current, segment);
    const stat = await safe(root, current);
    if (!stat.isDirectory()) throw error("native_files_parent_invalid");
    result.push({ path: current, identity: identity(stat) });
  }
  return result;
}
async function checkAnchors(manifest, list) {
  for (const entry of list) if (!same(entry.identity, identity(await safe(manifest.root, entry.path)), true)) throw error("native_files_parent_changed");
}
async function inventory(root, target, limits, budget) {
  const entries = [];
  async function walk(file, relative, depth) {
    if (depth > limits.maxDepth || ++budget.entries > limits.maxEntries) throw error("native_files_entry_limit");
    const stat = await safe(root, file), kind = stat.isDirectory() ? "directory" : "file";
    if (budget.dev !== undefined && String(stat.dev) !== budget.dev) throw error("native_files_filesystem_mismatch");
    if (kind === "file" && (budget.bytes += stat.size) > limits.maxBytes) throw error("native_files_byte_limit");
    entries.push({ relative, kind, identity: identity(stat), removed: false });
    if (kind === "directory") {
      const dir = await fs.opendir(file);
      for await (const child of dir) await walk(path.join(file, child.name), relative ? path.join(relative, child.name) : child.name, depth + 1);
    }
  }
  await walk(target, "", 0);
  return entries;
}
function validManifest(m) {
  if (!m || m.version !== VERSION || !/^nh_[a-f0-9]{64}$/.test(m.sourceId) || !Array.isArray(m.targets) || !m.targets.length) throw error("native_files_manifest_invalid");
  absolute(m.root); component(m.operationId);
  const quarantine = path.join(m.root, ".mh-session-trash", m.operationId, m.sourceId);
  if (m.quarantine !== quarantine) throw error("native_files_manifest_invalid");
  if (m.project !== null) absolute(m.project);
  if (m.projectReal !== null) absolute(m.projectReal);
  if (!same(m.rootIdentity, m.rootIdentity) || !Array.isArray(m.anchors)) throw error("native_files_manifest_invalid");
  const all = new Set();
  for (let i = 0; i < m.targets.length; i++) {
    const target = m.targets[i]; absolute(target.original); protectedTarget(m.project, target.original); protectedTarget(m.projectReal, target.original);
    if (!inside(m.root, target.original) || target.original === m.root || inside(path.join(m.root, ".mh-session-trash"), target.original)
        || target.quarantined !== path.join(quarantine, "payload-" + i) || !Array.isArray(target.entries) || !target.entries.length) throw error("native_files_manifest_invalid");
    for (const entry of target.entries) {
      if (typeof entry.relative !== "string" || path.isAbsolute(entry.relative) || !inside(target.original, path.resolve(target.original, entry.relative))
          || !["file", "directory"].includes(entry.kind) || !entry.identity || all.has(target.original + "\0" + entry.relative)) throw error("native_files_manifest_invalid");
      all.add(target.original + "\0" + entry.relative);
    }
    if (target.entries[0].relative !== "") throw error("native_files_manifest_invalid");
  }
  for (const a of m.targets) for (const b of m.targets) if (a !== b && inside(a.original, b.original)) throw error("native_files_manifest_invalid");
  for (const a of m.anchors) if (!inside(m.root, absolute(a.path))) throw error("native_files_manifest_invalid");
}
async function checkRoot(m) {
  if (!same(m.rootIdentity, identity(await safe(m.root, m.root)), true)) throw error("native_files_root_changed");
  if (m.project) {
    let current;
    try { current = await fs.realpath(m.project); } catch (e) { if (e.code !== "ENOENT") throw e; }
    if (current) for (const target of m.targets) protectedTarget(current, target.original);
  }
}
async function checkTarget(m, target, base, purge = false, renamedRoot = false) {
  for (const entry of target.entries) {
    const file = path.join(base, entry.relative);
    if (entry.removed) { if (!await missing(file)) throw error("native_files_removed_target_replaced"); continue; }
    const stat = await safe(m.root, file);
    const observed = identity(stat), expected = renamedRoot && entry.relative === "" ? { ...entry.identity, ctimeMs: observed.ctimeMs } : entry.identity;
    if ((entry.kind === "directory") !== stat.isDirectory() || !same(expected, observed, purge && entry.kind === "directory")) throw error("native_files_identity_changed");
  }
  // Added entries must not ride along with a directory rename or be silently
  // left out of a claimed purge. No transcript/media contents are read.
  const expected = new Set(target.entries.filter(e => !e.removed).map(e => e.relative));
  for (const entry of target.entries.filter(e => e.kind === "directory" && !e.removed)) {
    const dir = await fs.opendir(path.join(base, entry.relative));
    for await (const child of dir) if (!expected.has(entry.relative ? path.join(entry.relative, child.name) : child.name)) throw error("native_files_directory_changed");
  }
}
async function refresh(m, target, base) {
  for (const entry of target.entries) entry.identity = identity(await safe(m.root, path.join(base, entry.relative)));
}
function counts(m) {
  const files = m.targets.flatMap(t => t.entries).filter(e => e.kind === "file");
  m.counts = { files: files.length, bytes: files.reduce((n, e) => n + e.identity.size, 0), removedFiles: files.filter(e => e.removed).length,
    removedBytes: files.filter(e => e.removed).reduce((n, e) => n + e.identity.size, 0) };
  return m;
}

async function planNativeFiles(d, options = {}) {
  if (!d || !/^nh_[a-f0-9]{64}$/.test(d.id) || !["codex", "grok", "claude", "kimi", "pi", "dsh"].includes(d.engine)) throw error("native_files_source_invalid");
  const operationId = component(options.operationId), root = absolute(d.root), file = absolute(d.file), project = d.project ? absolute(d.project) : null;
  let projectReal = null;
  if (project) { try { projectReal = await fs.realpath(project); } catch (e) { if (e.code !== "ENOENT") throw e; } }
  const limits = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(limits)) if (options.limits?.[key] !== undefined) {
    const value = options.limits[key]; if (!Number.isSafeInteger(value) || value < 1 || value > limits[key]) throw error("native_files_limit_invalid"); limits[key] = value;
  }
  const history = await safe(root, file);
  if (!history.isFile() || !same(identity(d.historyStat || {}), identity(history))) throw error("native_files_source_changed");
  let metadata = null;
  if (d.metadataFile) {
    metadata = absolute(d.metadataFile); const stat = await safe(root, metadata);
    if (!stat.isFile() || !same(identity(d.metadataStat || {}), identity(stat))) throw error("native_files_source_changed");
  }
  let candidates = [file, ...(metadata && metadata !== file ? [metadata] : [])], ownedDirectory = false;
  if (d.engine === "dsh") {
    const dir = absolute(d.sourceOwnedDirectory), rows = d.generationInventory;
    const ownerCwd = d.sourceOwnerCwd;
    if (d.format !== "dsh-v4" || metadata || typeof d.nativeId !== "string" || !d.nativeId || !Array.isArray(rows) || !rows.length
        || (ownerCwd !== null && (typeof ownerCwd !== "string" || !path.isAbsolute(ownerCwd) || ownerCwd.includes("\0") || /^[\\/]{2}/.test(ownerCwd)))
        || (ownerCwd === null ? null : path.resolve(ownerCwd)) !== project
        || path.dirname(path.dirname(dir)) !== root || path.dirname(file) !== dir || path.basename(dir) !== dshSegment(d.nativeId)
        || path.basename(path.dirname(dir)) !== (ownerCwd === null ? "_no-cwd" : dshProjectKey(ownerCwd))
        || !d.generationRevision || d.sourceRevision !== d.generationRevision) throw error("native_files_dsh_owner_invalid");
    const fresh = [];
    for (const child of await fs.readdir(dir, { withFileTypes: true })) {
      if (fresh.length >= limits.maxEntries) throw error("native_files_entry_limit");
      const generation = dshGeneration(child.name);
      // Until another DSH artifact contract is verified, unknown files cannot
      // acquire ownership merely by sitting beside the canonical generations.
      if (!generation || !child.isFile() || child.isSymbolicLink()) throw error("native_files_dsh_owner_unproven");
      const generationFile = path.join(dir, child.name), stat = await safe(root, generationFile);
      fresh.push({ ...generation, file: generationFile, stat });
    }
    fresh.sort((a, b) => a.version - b.version);
    if (fresh.length !== rows.length || new Set(fresh.map(row => row.compression)).size !== 1
        || fresh.at(-1)?.file !== file || fresh.at(-1)?.version !== 4) throw error("native_files_source_changed");
    for (let i = 0; i < fresh.length; i++) if (fresh[i].file !== rows[i].file || fresh[i].version !== rows[i].version || fresh[i].compression !== rows[i].compression
        || !same(identity(rows[i].stat || {}), identity(fresh[i].stat))) throw error("native_files_source_changed");
    const revision = crypto.createHash("sha256").update(JSON.stringify(fresh.map(row => [row.file, row.version, row.compression,
      [String(row.stat.dev), String(row.stat.ino), row.stat.size, row.stat.mtimeMs, row.stat.ctimeMs]]))).digest("hex");
    if (revision !== d.generationRevision) throw error("native_files_source_changed");
    candidates = [dir]; ownedDirectory = true;
  }
  const nativeId = typeof d.nativeId === "string" && /^[a-zA-Z0-9_-]{1,256}$/.test(d.nativeId) ? d.nativeId : null;
  if (d.engine === "grok" && metadata && path.basename(metadata) === "summary.json" && path.dirname(file) === path.dirname(metadata)
      && nativeId && path.basename(path.dirname(file)) === nativeId) { candidates = [path.dirname(file)]; ownedDirectory = true; }
  if (d.engine === "kimi" && d.format !== "kimi2" && path.basename(file) === "context.jsonl" && nativeId && path.basename(path.dirname(file)) === nativeId) {
    candidates = [path.dirname(file)]; ownedDirectory = true;
  }
  if (d.format === "kimi2" && metadata && nativeId) {
    const dir = path.basename(path.dirname(metadata)) === "session-meta" ? path.dirname(path.dirname(metadata)) : path.dirname(metadata);
    if (path.basename(metadata) === "state.json" && path.basename(dir) === nativeId && file === path.join(dir, "agents", "main", "wire.jsonl")) { candidates = [dir]; ownedDirectory = true; }
  }
  if (d.engine === "claude" && nativeId && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(nativeId)
      && path.basename(file) === nativeId + ".jsonl") {
    const sidecar = path.join(path.dirname(file), nativeId);
    if (!await missing(sidecar)) { if (!(await safe(root, sidecar)).isDirectory()) throw error("native_files_sidecar_invalid"); candidates.push(sidecar); }
  }
  const quarantine = path.join(root, ".mh-session-trash", operationId, d.id), budget = { entries: 0, bytes: 0 };
  const m = { version: VERSION, status: "planned", sourceId: d.id, engine: d.engine, nativeId: d.nativeId, operationId, root, quarantine, project, projectReal,
    sourceRevision: d.sourceRevision || null, rootIdentity: identity(await safe(root, root)), anchors: [], targets: [], limits,
    coverage: { history: "exact-source", sessionOwnedMedia: ownedDirectory || d.engine === "claude" ? "known-session-locations" : "unproven", externalMedia: "unproven",
      limitations: ["Project outputs, external references and shared caches are not proven session-owned and remain untouched.", "Filesystem path checks cannot provide kernel-atomic protection against hostile concurrent path swaps."] } };
  budget.dev = m.rootIdentity.dev;
  for (const original of [...new Set(candidates)]) {
    protectedTarget(project, original); protectedTarget(projectReal, original);
    if (original === root || inside(path.join(root, ".mh-session-trash"), original)) throw error("native_files_target_invalid");
    m.anchors.push(...await anchors(root, original));
    m.targets.push({ original, quarantined: path.join(quarantine, "payload-" + m.targets.length), location: "original", entries: await inventory(root, original, limits, budget) });
  }
  if (d.engine === "dsh") {
    // Rebind the actual rename inventory, not just the earlier directory scan:
    // an unproven file added between those reads must never enter the manifest.
    const entries = m.targets[0].entries, generations = d.generationInventory;
    if (entries.length !== generations.length + 1 || entries.slice(1).some(entry => {
      const generation = generations.find(row => row.file === path.join(d.sourceOwnedDirectory, entry.relative));
      return entry.kind !== "file" || !generation || !same(entry.identity, identity(generation.stat));
    })) throw error("native_files_source_changed");
  }
  validManifest(m); return counts(m);
}

async function checkpoint(m, options, event) {
  counts(m);
  if (options.checkpoint !== undefined && typeof options.checkpoint !== "function") throw error("native_files_checkpoint_invalid");
  if (options.checkpoint) {
    try { await options.checkpoint(clone(m), event); }
    catch (cause) { throw Object.assign(error("native_files_checkpoint_failed"), { cause }); }
  }
}
function handles(m) { return m.targets.map(t => ({ original: t.original, quarantined: t.quarantined, location: t.location })); }
function locationStatus(m, direction) {
  if (m.targets.every(t => t.location === "original")) return direction === "restore" ? "restored" : "planned";
  if (m.targets.every(t => t.location === "quarantine")) return "staged";
  if (m.targets.every(t => t.location === "removed")) return "purged";
  return "recovery-required";
}
async function createQuarantine(m, options) {
  if (m.quarantineIdentity) { await checkQuarantine(m); return; }
  let current = m.root;
  for (const part of [".mh-session-trash", m.operationId]) {
    current = path.join(current, part);
    try { await fs.mkdir(current); } catch (e) { if (e.code !== "EEXIST") throw e; }
    if (!(await safe(m.root, current)).isDirectory()) throw error("native_files_quarantine_invalid");
  }
  m.operationIdentity = identity(await safe(m.root, path.dirname(m.quarantine)));
  m.pending = { kind: "mkdir-quarantine" };
  await checkpoint(m, options, { operation: "stage", phase: "before-quarantine" });
  await fs.mkdir(m.quarantine); // exclusive per source; no reuse of stale payloads
  m.quarantineIdentity = identity(await safe(m.root, m.quarantine));
  delete m.pending;
  await checkpoint(m, options, { operation: "stage", phase: "after-quarantine" });
}
async function checkQuarantine(m) {
  if (m.cleanup?.quarantine === "removed") {
    if (!await missing(m.quarantine)) throw error("native_files_removed_target_replaced");
    return;
  }
  if (!same(m.quarantineIdentity, identity(await safe(m.root, m.quarantine)), true)) throw error("native_files_quarantine_changed");
}
async function cleanupQuarantine(m, options) {
  m.cleanup ||= {};
  for (const level of ["quarantine", "operation"]) {
    const file = level === "quarantine" ? m.quarantine : path.dirname(m.quarantine);
    const expected = level === "quarantine" ? m.quarantineIdentity : m.operationIdentity;
    if (!expected) continue; // an earliest planned-only manifest owns no directory
    if (m.cleanup[level] === "removed") {
      if (!await missing(file)) throw error("native_files_removed_target_replaced");
      continue;
    }
    await checkRoot(m);
    const stat = await safe(m.root, file);
    if (!stat.isDirectory() || !same(expected, identity(stat), true)) throw error("native_files_cleanup_identity_changed");
    m.pending = { kind: "cleanup", level };
    await checkpoint(m, options, { operation: m.resumeOperation || "cleanup", phase: "before-cleanup", level });
    const fresh = await safe(m.root, file);
    if (!fresh.isDirectory() || !same(expected, identity(fresh), true)) throw error("native_files_cleanup_identity_changed");
    try { await fs.rmdir(file); m.cleanup[level] = "removed"; }
    catch (e) {
      if (level !== "operation" || !["ENOTEMPTY", "EEXIST"].includes(e.code)) throw e;
      // The operation directory can contain other sessions; it is shared.
      m.cleanup[level] = "shared";
    }
    delete m.pending;
    await checkpoint(m, options, { operation: m.resumeOperation || "cleanup", phase: "after-cleanup", level });
  }
}
async function reconcileInPlace(m) {
  await checkRoot(m); await checkAnchors(m, m.anchors);
  const pending = m.pending;
  if (pending?.kind === "mkdir-quarantine") {
    if (!await missing(m.quarantine)) {
      const stat = await safe(m.root, m.quarantine);
      if (!stat.isDirectory()) throw error("native_files_quarantine_invalid");
      const dir = await fs.opendir(m.quarantine);
      for await (const _ of dir) throw error("native_files_quarantine_unproven");
      m.quarantineIdentity = identity(stat);
    }
    delete m.pending;
  }
  if (pending?.kind === "cleanup") {
    const level = pending.level;
    if (!["quarantine", "operation"].includes(level)) throw error("native_files_pending_invalid");
    const file = level === "quarantine" ? m.quarantine : path.dirname(m.quarantine), expected = level === "quarantine" ? m.quarantineIdentity : m.operationIdentity;
    if (!expected) throw error("native_files_pending_invalid");
    if (await missing(file)) { m.cleanup ||= {}; m.cleanup[level] = "removed"; }
    else if (!same(expected, identity(await safe(m.root, file)), true)) throw error("native_files_cleanup_identity_changed");
  }
  if (m.quarantineIdentity) await checkQuarantine(m);
  if (pending && !["mkdir-quarantine", "rename", "remove", "cleanup"].includes(pending.kind)) throw error("native_files_pending_invalid");
  if (pending && ["rename", "remove"].includes(pending.kind) && (!Number.isInteger(pending.target) || !m.targets[pending.target])) throw error("native_files_pending_invalid");
  if (pending?.kind === "remove") {
    const target = m.targets[pending.target], entry = target?.entries[pending.entry];
    if (!entry || pending.base !== target.quarantined || !m.quarantineIdentity) throw error("native_files_pending_invalid");
    const file = path.join(target.quarantined, entry.relative);
    if (await missing(file)) entry.removed = true;
    else {
      const stat = await safe(m.root, file);
      if (!same(entry.identity, identity(stat), entry.kind === "directory") || (entry.kind === "directory") !== stat.isDirectory()) throw error("native_files_identity_changed");
    }
  }
  for (let index = 0; index < m.targets.length; index++) {
    const target = m.targets[index];
    const originalExists = !await missing(target.original), quarantineExists = !await missing(target.quarantined);
    if (target.entries.every(e => e.removed)) {
      if (quarantineExists) throw error("native_files_removed_target_replaced");
      target.location = "removed"; continue;
    }
    if (originalExists && quarantineExists) throw error("native_files_restore_conflict");
    if (!originalExists && !quarantineExists) throw error("native_files_occurrence_ambiguous");
    const location = originalExists ? "original" : "quarantine", base = originalExists ? target.original : target.quarantined;
    const intent = pending?.kind === "rename" && pending.target === index ? pending : null;
    if (intent && (!["original", "quarantine"].includes(intent.from) || !["original", "quarantine"].includes(intent.to) || intent.from === intent.to)) throw error("native_files_pending_invalid");
    if (location !== target.location && (!intent || location !== intent.to || target.location !== intent.from)) throw error("native_files_occurrence_unproven");
    if (location === "quarantine" && !m.quarantineIdentity) throw error("native_files_quarantine_unproven");
    await checkTarget(m, target, base, m.resumeOperation === "purge" || target.entries.some(e => e.removed) || pending?.kind === "remove", Boolean(intent && location === intent.to));
    if (intent && location === intent.to) await refresh(m, target, base);
    target.location = location;
  }
  delete m.pending;
  m.status = locationStatus(m, m.resumeOperation);
  return counts(m);
}
async function reconcileNativeFiles(manifest, options = {}) {
  const m = clone(manifest); validManifest(m);
  try { await reconcileInPlace(m); await checkpoint(m, options, { operation: "reconcile", phase: "after" }); return m; }
  catch (e) { m.status = "recovery-required"; throw Object.assign(e, { manifest: counts(m), unresolved: handles(m) }); }
}
async function renameTarget(m, target, fromLocation, toLocation, options, operation) {
  const from = fromLocation === "original" ? target.original : target.quarantined, to = toLocation === "original" ? target.original : target.quarantined;
  await checkRoot(m); await checkAnchors(m, m.anchors); await checkQuarantine(m); await checkTarget(m, target, from);
  if (!await missing(to)) throw error(toLocation === "original" ? "native_files_restore_conflict" : "native_files_quarantine_conflict");
  const index = m.targets.indexOf(target);
  m.pending = { kind: "rename", target: index, from: fromLocation, to: toLocation, operation };
  await checkpoint(m, options, { operation, phase: "before", target: index });
  // The persistence callback can take time; revalidate immediately after it.
  await checkRoot(m); await checkAnchors(m, m.anchors); await checkQuarantine(m); await checkTarget(m, target, from);
  if (!await missing(to)) throw error(toLocation === "original" ? "native_files_restore_conflict" : "native_files_quarantine_conflict");
  await fs.rename(from, to); target.location = toLocation; await refresh(m, target, to); delete m.pending;
  await checkpoint(m, options, { operation, phase: "after", target: index });
}
async function rollback(m, completed, direction, options) {
  const unresolved = [];
  for (const target of [...completed].reverse()) {
    try {
      await renameTarget(m, target, direction === "stage" ? "quarantine" : "original", direction === "stage" ? "original" : "quarantine", options, "rollback");
    } catch (e) { unresolved.push({ original: target.original, quarantined: target.quarantined, code: e.code || "native_files_rollback_failed" }); }
  }
  return unresolved;
}
async function move(manifest, direction, options = {}) {
  const m = clone(manifest); validManifest(m);
  const allowed = direction === "stage" ? ["planned", "staged", "recovery-required"] : ["planned", "staged", "restored", "recovery-required"];
  if (!allowed.includes(m.status)) throw error("native_files_state_invalid");
  let initial = null, contentRestored = false;
  try {
    await reconcileInPlace(m); initial = m.targets.map(t => t.location); m.resumeOperation = direction;
    if (m.targets.some(t => t.entries.some(e => e.removed))) throw error("native_files_restore_after_purge_forbidden");
    for (const target of m.targets) {
      await checkTarget(m, target, target.location === "original" ? target.original : target.quarantined);
    }
    if (direction === "stage") await createQuarantine(m, options);
    for (const target of m.targets) {
      const destination = direction === "stage" ? "quarantine" : "original";
      if (target.location !== destination) await renameTarget(m, target, target.location, destination, options, direction);
    }
    m.status = direction === "stage" ? "staged" : "restored";
    if (direction === "restore") { contentRestored = true; await cleanupQuarantine(m, options); }
    await checkpoint(m, options, { operation: direction, phase: "complete" }); return counts(m);
  } catch (e) {
    if (contentRestored) {
      m.status = "recovery-required";
      try { await checkpoint(m, options, { operation: direction, phase: "failed-cleanup" }); } catch (_) {}
      throw Object.assign(e, { manifest: counts(m), unresolved: handles(m) });
    }
    let unresolved = [];
    try { await reconcileInPlace(m); }
    catch (recoveryError) { unresolved = handles(m).map(handle => ({ ...handle, code: recoveryError.code })); }
    if (!unresolved.length && initial) unresolved = await rollback(m, m.targets.filter((target, index) => target.location !== initial[index]), direction, options);
    m.status = unresolved.length ? "recovery-required" : locationStatus(m, direction === "stage" ? null : "restore");
    if (!initial && !m.pending && e.code === "native_files_restore_conflict" && m.targets.every(t => t.location === "quarantine")) m.status = "staged";
    try { await checkpoint(m, options, { operation: direction, phase: "failed" }); }
    catch (_) { m.status = "recovery-required"; if (!unresolved.length) unresolved = handles(m); }
    throw Object.assign(e, { manifest: counts(m), unresolved });
  }
}
async function purgeNativeFiles(manifest, options = {}) {
  let m = clone(manifest); validManifest(m);
  if (!["planned", "staged", "purge-failed", "purged", "recovery-required"].includes(m.status)) throw error("native_files_state_invalid");
  try {
    m.resumeOperation = "purge";
    await reconcileInPlace(m);
    if (m.targets.some(t => t.location === "original")) m = await stageNativeFilesForPurge(m, options);
    m.resumeOperation = "purge";
    await checkRoot(m); await checkQuarantine(m);
    for (const target of m.targets) await checkTarget(m, target, target.quarantined, true);
    for (const target of m.targets) {
      const ordered = [...target.entries].sort((a, b) => b.relative.split(path.sep).length - a.relative.split(path.sep).length || Number(a.kind === "directory") - Number(b.kind === "directory"));
      // The target itself always comes last, including an empty directory.
      ordered.sort((a, b) => a.relative === "" ? 1 : b.relative === "" ? -1 : 0);
      for (const entry of ordered) {
        if (entry.removed) continue;
        await checkRoot(m); await checkQuarantine(m);
        const file = path.join(target.quarantined, entry.relative), stat = await safe(m.root, file);
        if (!same(entry.identity, identity(stat), entry.kind === "directory") || (entry.kind === "directory") !== stat.isDirectory()) throw error("native_files_identity_changed");
        const index = m.targets.indexOf(target), entryIndex = target.entries.indexOf(entry);
        m.pending = { kind: "remove", target: index, entry: entryIndex, base: target.quarantined };
        await checkpoint(m, options, { operation: "purge", phase: "before", target: index, entry: entryIndex });
        await checkRoot(m); await checkQuarantine(m);
        const fresh = await safe(m.root, file);
        if (!same(entry.identity, identity(fresh), entry.kind === "directory") || (entry.kind === "directory") !== fresh.isDirectory()) throw error("native_files_identity_changed");
        if (entry.kind === "directory") await fs.rmdir(file); else await fs.unlink(file);
        entry.removed = true; delete m.pending;
        await checkpoint(m, options, { operation: "purge", phase: "after", target: index, entry: entryIndex });
      }
      target.location = "removed";
    }
    m.status = "purged"; await cleanupQuarantine(m, options); await checkpoint(m, options, { operation: "purge", phase: "complete" }); return counts(m);
  } catch (e) {
    // A nested recovery-stage can itself have moved/rolled back payloads. Its
    // observed manifest must survive; replacing it with our older input loses
    // the only exact recovery handles and pending intent.
    if (e.manifest) m = e.manifest;
    m.status = "purge-failed";
    throw Object.assign(e, { manifest: counts(m), unresolved: handles(m) });
  }
}
async function stageNativeFilesForPurge(m, options) {
  if (m.targets.some(t => t.entries.some(e => e.removed))) throw error("native_files_mixed_purge_recovery_unsafe");
  m.status = "recovery-required";
  return move(m, "stage", options);
}

module.exports = { planNativeFiles, stageNativeFiles: (plan, options) => move(plan, "stage", options), restoreNativeFiles: (manifest, options) => move(manifest, "restore", options), purgeNativeFiles, reconcileNativeFiles };
