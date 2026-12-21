"use strict";

// Reclassify one existing sample using only its managed Pi transcript. Never
// instantiate SessionManager: opening an old file can migrate and rewrite it.
const fs = require("node:fs/promises");
const {constants} = require("node:fs");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const {buildPiContextDetails, normalizePiContextDetails, loadPiContextEstimators} = require("./pi-context-components");
const {validatePiContextSnapshot} = require("./pi-context-policy");
const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const fail = (statusCode, code) => Object.assign(new Error(code), {statusCode, code});
const sameStat = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
const inside = (root, file) => {const rel = path.relative(root, file); return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);};

async function checkedRead(root, file, maxBytes) {
  if (!inside(root, file)) throw fail(409, "pi_context_source_mismatch");
  if (await fs.realpath(root) !== root) throw fail(409, "pi_context_source_mismatch");
  let current = root;
  for (const part of path.relative(root, file).split(path.sep)) {
    current = path.join(current, part);
    if ((await fs.lstat(current)).isSymbolicLink()) throw fail(409, "pi_context_source_mismatch");
  }
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) throw fail(409, "pi_context_source_unavailable");
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const {bytesRead} = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size || !sameStat(stat, await handle.stat()) || !sameStat(stat, await fs.lstat(file))) throw fail(409, "pi_context_source_changed");
    return {text: buffer.toString("utf8"), stat};
  } finally {await handle.close();}
}

async function loadProjectionTools(runtimePath) {
  try {
    if (typeof runtimePath !== "string" || !path.isAbsolute(runtimePath)) throw Error("missing runtime");
    const base = path.dirname(runtimePath);
    const [manager, compaction] = await Promise.all([
      import(pathToFileURL(path.join(base, "core/session-manager.js")).href),
      import(pathToFileURL(path.join(base, "core/compaction/compaction.js")).href),
    ]);
    const estimators = await loadPiContextEstimators(runtimePath, compaction.estimateTokens);
    if (!estimators || typeof manager.buildSessionProjection !== "function") throw Error("missing estimator");
    return {...estimators, buildSessionProjection: manager.buildSessionProjection};
  } catch (_) {throw fail(503, "pi_context_estimators_unavailable");}
}

function attachPiContextRecompute(relay, options = {}) {
  const running = new Set();
  const runtimePath = options.runtimePath;
  const load = options.loadProjectionTools || (() => loadProjectionTools(runtimePath));
  relay.recomputePiContextUsage = async id => {
    if (running.has(id)) throw fail(409, "pi_context_recompute_busy");
    running.add(id);
    try {
      const session = relay.getSession(id);
      if (!session) throw fail(404, "session_not_found");
      const busy = () => session.busy || relay.getJob?.(id) || relay.jobs?.get(id)
        || Object.values(relay.store.state.tasks || {}).some(task => task?.sessionId === id && ["queued", "starting", "running", "stopping"].includes(task.status));
      if (busy()) throw fail(409, "pi_context_session_busy");
      const message = [...(session.messages || [])].reverse().find(row => row?.role === "agent" && row.engine === "pi");
      const usage = message?.contextUsage;
      if (!usage || usage.source !== "pi_sdk_estimate" || usage.unavailable || !Number.isSafeInteger(usage.usedTokens) || usage.usedTokens < 0
        || !Number.isSafeInteger(usage.capacityTokens) || usage.capacityTokens <= 0) throw fail(409, "pi_context_sample_unavailable");
      const nativeId = session.nativeIds?.pi || (session.engine === "pi" ? session.nativeId : null);
      const binding = session.piBinding || session;
      const model = message.confirmedModel || message.model;
      if (!UUID.test(nativeId || "") || message.nativeId !== nativeId || usage.nativeSessionId !== nativeId || usage.engine !== "pi"
        || !model || usage.model !== model || binding.model !== model || usage.project !== session.project
        || usage.sourceConnectionId !== binding.sourceConnectionId || usage.sourceConnectionRevision !== binding.sourceConnectionRevision) throw fail(409, "pi_context_binding_mismatch");
      const before = JSON.stringify(session);
      const root = path.resolve(relay.store.dataDir, "pi-sessions");
      const indexPath = path.join(root, `${nativeId}.index.json`);
      const indexRead = await checkedRead(root, indexPath, 64 * 1024);
      const index = JSON.parse(indexRead.text);
      if (!index || typeof index !== "object" || Array.isArray(index) || index.sessionId !== nativeId || index.cwd !== session.project || index.sourceId !== usage.sourceConnectionId
        || index.sourceRevision !== usage.sourceConnectionRevision || index.model !== model || typeof index.file !== "string" || !path.isAbsolute(index.file)) throw fail(409, "pi_context_binding_mismatch");
      const transcriptPath = path.resolve(index.file);
      const transcript = await checkedRead(root, transcriptPath, MAX_TRANSCRIPT_BYTES);
      const rows = transcript.text.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line));
      const header = rows.shift();
      if (header?.type !== "session" || header.version !== 3 || header.id !== nativeId || header.cwd !== session.project) throw fail(409, "pi_context_source_mismatch");
      const byId = new Map();
      for (const row of rows) {
        if (!row || typeof row.id !== "string" || byId.has(row.id) || row.parentId !== null && !byId.has(row.parentId)) throw fail(409, "pi_context_source_invalid");
        byId.set(row.id, row);
      }
      const leafId = rows.at(-1)?.id || null, branch = [];
      for (let row = byId.get(leafId); row; row = byId.get(row.parentId)) branch.unshift(row);
      const tools = await load();
      const projection = tools.buildSessionProjection(rows, leafId, byId);
      const estimate = tools.estimateProjectedContextTokens(projection, branch);
      if (estimate?.tokens !== usage.usedTokens) throw fail(409, "pi_context_sample_changed");
      let snapshot;
      try {snapshot = validatePiContextSnapshot(message.piContextSnapshot);}
      catch (_) {throw fail(409, "pi_context_budget_unavailable");}
      const compaction = snapshot?.effective?.compaction;
      if (!compaction || snapshot.effective.contextWindow !== usage.capacityTokens || snapshot.binding?.model !== model
        || snapshot.binding.sourceConnectionId !== usage.sourceConnectionId || snapshot.binding.sourceConnectionRevision !== usage.sourceConnectionRevision) throw fail(409, "pi_context_budget_unavailable");
      const {compactOldToolResults} = require("../../probes/lib/pi-context-transform");
      const details = normalizePiContextDetails(buildPiContextDetails({
        session: {sessionManager: {buildSessionProjection: () => projection, getBranch: () => branch},
          settingsManager: {getCompactionSettings: () => compaction}},
        model: {id: model, contextWindow: usage.capacityTokens}, usedTokens: usage.usedTokens, capacityTokens: usage.capacityTokens, ...tools,
        transformMessages: messages => compactOldToolResults(messages, tools.estimateTokens, { ownerSessionId: nativeId }),
      }), usage.usedTokens, usage.capacityTokens);
      if (!details.components || details.components.method === "unavailable" || !details.budget) throw fail(409, "pi_context_classification_unavailable");
      if (!sameStat(indexRead.stat, await fs.lstat(indexPath)) || !sameStat(transcript.stat, await fs.lstat(transcriptPath))) throw fail(409, "pi_context_source_changed");
      if (busy() || relay.getSession(id) !== session || JSON.stringify(session) !== before) throw fail(409, "pi_context_sample_changed");
      message.contextUsage = {...usage, components: details.components, budget: details.budget};
      try {if (relay.saveNow) relay.saveNow(); else relay.store.save();}
      catch (error) {message.contextUsage = usage; throw error;}
      relay.emitSession?.(session);
      return {updated: true, messageId: message.id, contextUsage: message.contextUsage};
    } catch (error) {
      if (error.statusCode) throw error;
      if (error instanceof SyntaxError) throw fail(409, "pi_context_source_invalid");
      if (["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code)) throw fail(409, "pi_context_source_unavailable");
      throw error;
    } finally {running.delete(id);}
  };
  return relay;
}

module.exports = {attachPiContextRecompute, loadProjectionTools};
