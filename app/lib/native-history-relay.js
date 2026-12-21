"use strict";

const path = require("node:path");
const crypto = require("node:crypto");
const { newId, migrateSession } = require("./store");
const { messageResultText } = require("./message-result");
const { createNativeHistory } = require("./native-history");
const { readProjectFile } = require("./workspace-files");

function fail(statusCode, message) { return Object.assign(new Error(message), { statusCode }); }
function nativeOf(session, engine) {
  return session.nativeIds && session.nativeIds[engine] || (session.engine === engine ? session.nativeId : null)
    || session.nativeHistories?.[engine]?.nativeId || (session.nativeHistory?.engine === engine ? session.nativeHistory.nativeId : null);
}
function bindingOf(session, engine) {
  return session.nativeHistories?.[engine] || (session.nativeHistory?.engine === engine ? session.nativeHistory : null);
}
function sameRelocatedSource(ref, source) {
  const canonical = require("./project-menu").canonical;
  return Boolean(ref?.sourceRevision && ref.sourceRevision === source.sourceRevision &&
    ref.id === source.id && ref.engine === source.engine && ref.nativeId === source.nativeId &&
    canonical(ref.project) && canonical(ref.project) === canonical(source.project) &&
    (!ref.nativeFormat || ref.nativeFormat === source.nativeFormat));
}
function linked(relay, entry) {
  const sessions = Object.values(relay.store.state.sessions).filter(Boolean);
  const exact = sessions.find(session => bindingOf(session, entry.engine)?.id === entry.id);
  if (exact) return exact;
  return sessions.find(session => {
    if (nativeOf(session, entry.engine) !== entry.nativeId) return false;
    const binding = bindingOf(session, entry.engine);
    // Older MH bindings do not record format; retain their native-ID fallback.
    // A positively known different format cannot capture this source instead.
    return !(binding?.id !== entry.id && binding?.nativeFormat && entry.nativeFormat && binding.nativeFormat !== entry.nativeFormat);
  });
}
function textOf(message) { return message.role === "user" ? String(message.text || "") : messageResultText(message); }
function sameMessage(a, b, engine, nativeId) {
  if (a.role !== b.role || a.role === "agent" && a.engine && a.engine !== engine) return false;
  if (a.nativeId && a.nativeId !== nativeId) return false;
  return textOf(a).trim() === String(b.text || "").trim();
}

function activeSession(relay, session) {
  return Boolean(session && (session.busy || session.stopState === "unconfirmed" || session.stopState === "stopping" || relay.getJob(session.id) || relay.runtimes.get(session.id)?.initializing
    || Object.values(relay.store.state.tasks || {}).some(task => task.sessionId === session.id && ["queued", "running", "stopping"].includes(task.status))));
}

function hasMhEngineTurns(session, engine) {
  return Boolean(session && engine && (session.messages || []).some(m => m && m.role === "agent" && m.engine === engine && !m.nativeHistoryId));
}

function bindingPlan(relay, entry, session) {
  const previousBinding = session && relay.nativeHistoryBinding(session, entry.engine);
  const mhOwned = hasMhEngineTurns(session, entry.engine);
  const engineName = { codex: "Codex", grok: "Grok", claude: "Claude", kimi: "Kimi", pi: "Pi", dsh: "DeepSeek Harness", antigravity: "Antigravity", cursor: "Cursor" }[entry.engine];
  const oldFallbackTitle = engineName && `${engineName} · ${entry.nativeId.slice(0, 12)}`;
  const titleManaged = !session || Boolean(previousBinding && previousBinding.id === entry.id &&
    (previousBinding.titleManaged === true && session.title === previousBinding.observedTitle
      || previousBinding.observedTitle == null && oldFallbackTitle && session.title === oldFallbackTitle));
  const validProject = typeof entry.project === "string" && path.isAbsolute(entry.project);
  const sessionValidProject = Boolean(session && typeof session.project === "string" && path.isAbsolute(session.project));
  const allowed = relay._engineAllowed(entry.engine);
  const projectChanged = session && session.project && entry.project
    && path.resolve(session.project).toLowerCase() !== path.resolve(entry.project).toLowerCase();
  const canResume = (entry.canResume === true && validProject || mhOwned && (validProject || sessionValidProject)) && allowed && !projectChanged;
  const reason = projectChanged ? "原生记录的工作目录已变化，请先核对会话绑定" : canResume ? null : entry.reason || (!validProject ? "原会话没有有效工作目录" : !allowed ? "当前引擎未接通" : null);
  const sourceFingerprint = crypto.createHash("sha256").update(JSON.stringify({
    engine: entry.engine, nativeId: entry.nativeId, project: entry.project,
    sourceRevision: entry.sourceRevision || null,
    // Legacy readers without revision tokens still invalidate changed previews.
    ...(!entry.sourceRevision ? { messages: (entry.messages || []).map(message => [message.role, message.text]) } : {}),
  })).digest("hex");
  return { validProject, allowed, titleManaged, binding: { id: entry.id, engine: entry.engine, nativeId: entry.nativeId, nativeFormat: entry.nativeFormat || null,
    canResume, reason, sourceFingerprint, observedModel: entry.model || null,
    observedTitle: entry.title || null, titleManaged, titleSource: entry.titleSource || null,
    sourceUpdatedAt: entry.catalogUpdatedAt || null, coverage: entry.coverage || null, truncated: Boolean(entry.truncated) } };
}

function createTarget(relay, entry, plan, referenceOnly) {
  relay.assertProjectContentAvailable?.(entry.project);
  relay.assertNativeSourceAvailable?.(entry.id);
  if (!referenceOnly && plan.validProject && plan.allowed) {
    return relay.createSession({ title: entry.title, project: entry.project, engine: entry.engine,
      nativeId: entry.nativeId, model: null, effort: null, executionMode: "read-only" });
  }
  // Metadata references and sources with unavailable cwd do not inherit defaults
  // or create directories merely to make a historical transcript browseable.
  const session = migrateSession({ id: newId("s"), title: entry.title || "原生会话", project: entry.project || null,
    engine: entry.engine, nativeId: entry.nativeId, nativeIds: { [entry.engine]: entry.nativeId },
    model: null, effort: null, executionMode: "read-only", messages: [], originalTask: "",
    enginePrefs: {}, contextCursors: {}, draft: "", draftAttachments: [], pinned: false, archived: false,
    busy: false, unread: false, createdAt: entry.createdAt || null, updatedAt: entry.catalogUpdatedAt || entry.updatedAt || null });
  const directoryIdentity = relay.projectDirectoryIdentity?.(session.project);
  if (directoryIdentity) session.projectDirectoryIdentity = directoryIdentity;
  relay.store.state.sessions[session.id] = session;
  relay.store.state.order.unshift(session.id);
  return session;
}

function setBinding(session, engine, binding) {
  if (!session.nativeHistories) session.nativeHistories = {};
  if (session.nativeHistory && !session.nativeHistories[session.nativeHistory.engine]) session.nativeHistories[session.nativeHistory.engine] = session.nativeHistory;
  session.nativeHistories[engine] = binding;
  session.nativeHistory = session.nativeHistories[session.engine] || null;
}

function referenceBinding(source, plan) {
  return { ...plan.binding, mode: "reference", version: 1, project: source.project || null, sourceRevision: source.sourceRevision || null };
}

function sameBinding(previous, next) {
  if (!previous) return false;
  const comparable = { ...previous }; delete comparable.syncedAt;
  return JSON.stringify(comparable) === JSON.stringify(next);
}

// Keep only digests while the adapter finishes. A size increase alone does
// not identify the writer: another terminal can share the same native file.
function textDigest(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  return crypto.createHash("sha256").update(text.trim().replace(/\r\n/g, "\n")).digest("hex");
}

const branchChanges = new Set(["compacted", "context_compacted", "thread_rolled_back", "session_rollback", "rollback", "turn_aborted"]);

function matchesChunks(chunks, reply) {
  return ["", "\n", "\n\n"].some(separator => textDigest(chunks.join(separator)) === reply);
}

// Claude transcripts are trees. A writer may fork from any prior message
// without changing the file identity or even the session ID.
function matchesClaudeAppend(bytes, source, parent, result) {
  if (!parent || !source.project) return false;
  const seen = new Set([parent]), tools = new Set(), chunks = [];
  let received = false;
  for (const line of bytes.toString("utf8").split("\n")) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { return false; }
    if (!row || row.isSidechain || row.isMeta || row.isCompactSummary || row.teamName) return false;
    if (row.type === "file-history-snapshot" && !row.uuid) continue;
    if (!["user", "assistant"].includes(row.type) || row.sessionId !== source.nativeId ||
        typeof row.cwd !== "string" || !path.isAbsolute(row.cwd) || path.resolve(row.cwd) !== path.resolve(source.project) ||
        row.parentUuid !== parent || typeof row.uuid !== "string" || !row.uuid || seen.has(row.uuid) ||
        row.message?.role !== row.type) return false;
    parent = row.uuid;
    seen.add(parent);
    const content = row.message.content;
    const parts = typeof content === "string" ? [{ type: "text", text: content }] : content;
    if (!Array.isArray(parts) || !parts.length) return false;
    if (row.type === "user" && received) {
      // A second user-authored request always invalidates the proof. Tool
      // receipts are only valid for calls seen in this exact chain.
      if (!parts.every(p => p?.type === "tool_result" && tools.delete(p.tool_use_id))) return false;
      continue;
    }
    const texts = [];
    for (const part of parts) {
      if (part?.type === "text" && typeof part.text === "string") texts.push(part.text);
      else if (part?.type === "tool_use" && row.type === "assistant" && part.id) tools.add(part.id);
      else if (!["image", "thinking", "redacted_thinking"].includes(part?.type)) return false;
    }
    if (row.type === "user") {
      if (!result.inputs.has(textDigest(texts.join("\n"))) && !result.inputs.has(textDigest(texts.join("")))) return false;
      received = true;
    } else {
      if (!received) return false;
      for (const text of texts) chunks.push(text);
    }
  }
  return received && !tools.size && matchesChunks(chunks, result.reply);
}

function matchesCompletedTurn(bytes, source, turnId, result, previousUuid) {
  if (!bytes?.length || !result?.reply || !result.inputs.size) return false;
  const { engine } = source;
  if (engine === "claude") return matchesClaudeAppend(bytes, source, previousUuid, result);
  const { extractAdditional } = require("./native-history-additional");
  const users = new Set();
  const chunks = [];
  let lastAnswer, started = false, ended = false;
  for (const line of bytes.toString("utf8").split("\n")) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { return false; }
    if (!row || typeof row.type !== "string") return false;
    let role, text;
    const payload = row.payload;
    if (engine === "antigravity") {
      const message = extractAdditional(row, { engine });
      if (!message && row.type === "USER_INPUT") return false;
      if (!message) continue;
      ({ role, text } = message);
      if (role === "agent") chunks.push(row.content);
    } else if (engine === "codex") {
      if (row.type === "session_meta" || branchChanges.has(row.type) || branchChanges.has(payload?.type) ||
          (payload?.turn_id && turnId && payload.turn_id !== turnId)) return false;
      if (ended) {
        if (row.type === "event_msg" && payload?.type === "token_count") continue;
        return false;
      }
      if (row.type === "event_msg" && payload?.type === "task_started") {
        if (started || users.size) return false;
        started = true;
        continue;
      }
      if (row.type === "event_msg" && payload?.type === "task_complete") {
        if (!lastAnswer || (payload.last_agent_message && textDigest(payload.last_agent_message) !== result.reply)) return false;
        ended = true;
        continue;
      }
      if (row.type === "event_msg" && ["user_message", "agent_message"].includes(payload?.type)) {
        role = payload.type === "user_message" ? "user" : "agent";
        text = payload.message;
      } else if (row.type === "response_item" && payload?.type === "message" &&
                 ["user", "assistant"].includes(payload.role) && Array.isArray(payload.content)) {
        role = payload.role === "user" ? "user" : "agent";
        text = payload.content.map(item => item?.text).filter(Boolean).join("\n");
      } else continue;
    } else return false;
    // Codex can write one event and one response item for the same input.
    if (role === "user") {
      if (users.has(row.type) || lastAnswer || !result.inputs.has(textDigest(text))) return false;
      users.add(row.type);
    } else if (typeof text === "string" && text.trim()) {
      if (!users.size) return false;
      lastAnswer = textDigest(text);
    } else return false;
  }
  if (!users.size || (started && !ended)) return false;
  if (chunks.length > 1) {
    // ACP may split the returned answer at tool boundaries. Verify the
    // complete sequence, never just a matching suffix after another reply.
    return matchesChunks(chunks, result.reply);
  }
  return lastAnswer === result.reply;
}

function attachNativeHistory(relay, options) {
  const opts = options || {};
  // Roots are trusted server options only. HTTP callers can select indexed IDs,
  // never filenames, homes, native IDs or credentials.
  const configuredHistory = opts.nativeHistory || {};
  const effectiveCacheMs = Number.isFinite(configuredHistory.cacheMs) ? configuredHistory.cacheMs : 120000;
  const catalogCacheFile = configuredHistory.catalogCacheFile !== undefined
    ? configuredHistory.catalogCacheFile
    : (effectiveCacheMs > 0 && relay.store?.dataDir ? path.join(relay.store.dataDir, "native-catalog-cache.json") : null);
  const history = createNativeHistory({ ...configuredHistory, cacheMs: effectiveCacheMs, catalogCacheFile,
    piSessionRoots: [path.join(relay.store.dataDir, "pi-sessions"),
      ...(Array.isArray(configuredHistory.piSessionRoots) ? configuredHistory.piSessionRoots : [])] });
  const imports = new Map();
  const references = new Map();
  const runtimeSources = new WeakMap();
  const pendingFlush = new WeakMap();

  function historyWarning(sessionId, error) {
    // A failed optimization cannot interrupt terminal persistence or reveal
    // transcript paths. Ordinary revision conflicts use strict reload.
    if (![404, 409].includes(error?.statusCode) && !relay.closing) {
      relay.recordRuntimeWarning(sessionId, "NATIVE_HISTORY_APPEND_UNVERIFIED");
    }
  }

  async function verifyAppend(proof) {
    const { before, turnId, result } = proof;
    const { id, engine, nativeId } = before.source;
    const after = await history.verifyRuntimeAppend(before, (bytes, previousUuid) =>
      matchesCompletedTurn(bytes, before.source, turnId, result, previousUuid));
    if (after.fileIdentity !== before.fileIdentity || after.size <= before.size ||
        after.source.id !== id || after.source.engine !== engine || after.source.nativeId !== nativeId ||
        !after.source.sourceRevision || after.storageRoot !== before.storageRoot) return null;
    return after;
  }
  relay.nativeHistory = history;
  relay.nativeCatalogSnapshot = params => history.catalogSnapshot(params);
  relay.nativeLinkedSession = entry => linked(relay, entry);
  relay.listNativeSessions = async function listNativeSessions(params) {
    const canonical = require("./project-menu").canonical;
    let archivedIds, archivedPaths;
    const result = await history.list(params || {}, { visible: entry => {
      // Read markers after the asynchronous catalog scan, before pagination.
      // Explicit markers follow the source ID independently of the current cwd.
      if (!archivedIds) {
        const projects = Object.values(relay.store.state.projects || {});
        archivedIds = new Set(projects.flatMap(p => Object.keys(p.nativeArchivedIds || {})));
        archivedPaths = new Set(projects.filter(p => p.archived).map(p => canonical(p.path)).filter(Boolean));
      }
      return !archivedPaths.has(canonical(entry.project)) && !archivedIds.has(entry.id);
    } });
    return { ...result, items: result.items.map(entry => {
      const session = linked(relay, entry);
      return { ...entry, linkedSessionId: session && session.id || null,
        linkedArchived: Boolean(session && session.archived), linkedHidden: Boolean(session && session.parentSessionId) };
    }) };
  };
  relay.readNativeSession = id => { relay.assertNativeSourceAvailable?.(id); return history.read(id); };
  relay.readNativeSessionPage = (id, params) => { relay.assertNativeSourceAvailable?.(id); return history.readPage(id, params || {}); };
  relay.readNativeProjectFile = async function readNativeProjectFile(id, params = {}) {
    if (Object.keys(params).some(key => !["path", "ownerSessionId", "sourceRevision", "raw", "resolve", "preview", "offset", "previewRevision"].includes(key))
      || params.preview != null && (params.preview !== "1" || params.raw != null)
      || (params.offset != null || params.previewRevision != null) && params.preview !== "1"
      || typeof params.ownerSessionId !== "string" || !/^[a-zA-Z0-9_-]{1,160}$/.test(params.ownerSessionId)
      || typeof params.sourceRevision !== "string" || !/^[a-f0-9]{64}$/.test(params.sourceRevision)
      || params.raw != null && params.raw !== "1" || params.resolve != null && params.resolve !== "basename") throw fail(400, "原生文件需要准确的会话归属和来源版本");
    relay.assertNativeSourceAvailable?.(id);
    relay.assertSessionContentAvailable?.(params.ownerSessionId);
    const session = relay.store.state.sessions[params.ownerSessionId];
    if (!session) throw fail(404, "文件所属会话不存在");
    const source = await history.describe(id);
    const binding = bindingOf(session, source.engine);
    const projectMatches = (a, b) => typeof a === "string" && typeof b === "string" && path.isAbsolute(a) && path.isAbsolute(b)
      && (process.platform === "win32" ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));
    if (source.sourceRevision !== params.sourceRevision) throw fail(409, "原生历史来源已变化，请刷新历史后重新打开文件");
    if (nativeOf(session, source.engine) !== source.nativeId || binding?.id && binding.id !== id
      || binding?.nativeFormat && source.nativeFormat && binding.nativeFormat !== source.nativeFormat
      || !projectMatches(session.project, source.project) || binding?.project && !projectMatches(binding.project, source.project)) {
      throw fail(409, "文件的原生来源、会话或工作目录绑定不一致");
    }
    if (!binding?.id && (await history.describeNative(source.engine, source.nativeId)).id !== id) throw fail(409, "文件的原生来源身份不唯一，请重新选择历史来源");
    relay.assertProjectContentAvailable?.(source.project);
    relay.assertSessionProjectReady?.(session);
    const file = readProjectFile(source.project, params.path, {
      raw: params.raw === "1", resolveBasename: params.resolve === "basename",
      preview: params.preview === "1", offset: params.offset, previewRevision: params.previewRevision,
    });
    // Source changes cannot make a previously clicked history path silently point
    // at another cwd. Recheck around the ordinary workspace reader's own guards.
    const after = await history.describe(id);
    if (after.sourceRevision !== source.sourceRevision || !projectMatches(after.project, source.project)) throw fail(409, "原生历史来源已变化，请重新打开文件");
    const current = relay.store.state.sessions[session.id], currentBinding = current && bindingOf(current, source.engine);
    if (!current || nativeOf(current, source.engine) !== source.nativeId || !projectMatches(current.project, source.project)
      || currentBinding?.id && currentBinding.id !== id
      || currentBinding?.project && !projectMatches(currentBinding.project, source.project)) throw fail(409, "文件所属会话绑定已变化，请重新打开文件");
    relay.assertNativeSourceAvailable?.(id);
    relay.assertSessionContentAvailable?.(session.id);
    relay.assertSessionProjectReady?.(current);
    return { ...file, source: "native-workspace-current", sourceId: id, sourceRevision: source.sourceRevision,
      ownerSessionId: session.id, nativeId: source.nativeId, project: source.project };
  };
  relay.nativeSourcesForSession = async function nativeSourcesForSession(id) {
    // getSession performs migrations; this read route must not mutate MH state.
    const session = relay.store.state.sessions[id], refs = new Map();
    if (!session) throw fail(404, "会话不存在");
    for (const [engine, nativeId] of Object.entries(session.nativeIds || {})) if (typeof nativeId === "string" && nativeId) refs.set(engine, nativeId);
    if (session.engine && session.nativeId && !refs.has(session.engine)) refs.set(session.engine, session.nativeId);
    for (const binding of Object.values(session.nativeHistories || {})) if (binding?.engine && typeof binding.nativeId === "string" && binding.nativeId && !refs.has(binding.engine)) refs.set(binding.engine, binding.nativeId);
    if (session.nativeHistory?.engine && session.nativeHistory.nativeId && !refs.has(session.nativeHistory.engine)) refs.set(session.nativeHistory.engine, session.nativeHistory.nativeId);
    const sources = [], statuses = [];
    for (const [engine, nativeId] of refs) {
      try {
        const binding = bindingOf(session, engine);
        if (binding?.id && (binding.engine && binding.engine !== engine || binding.nativeId && binding.nativeId !== nativeId)) throw fail(409, "native_history_binding_changed");
        // Exact opaque source identity distinguishes different formats that use
        // the same engine/native ID. A missing exact source has no substitute.
        const source = binding?.id ? await history.describe(binding.id) : await history.describeNative(engine, nativeId);
        if (source.engine !== engine || source.nativeId !== nativeId || binding?.id && source.id !== binding.id
            || binding?.nativeFormat && source.nativeFormat && binding.nativeFormat !== source.nativeFormat) throw fail(409, "native_history_binding_changed");
        sources.push(source); statuses.push({ engine, status: "ready", id: source.id });
      }
      catch (error) {
        if (error.statusCode === 404 || error.statusCode === 400 || error.statusCode === 409) statuses.push({ engine, status: error.statusCode === 404 ? "missing" : error.statusCode === 400 ? "unsupported" : "changed", reason: error.code || error.message });
        else throw error;
      }
    }
    // Detached references remain readable, but never participate in matching,
    // session/load, project file resolution or deletion of the new binding.
    for (const ref of session.relocatedHistories || []) {
      if (sources.some(source => source.id === ref.id)) continue;
      sources.push(ref);
      statuses.push({ engine: ref.engine, status: "relocated", id: ref.id });
    }
    return { sources, statuses };
  };
  relay.withRelocatedHistory = async function withRelocatedHistory(session, capsule) {
    const ref = session.relocatedHistories?.find(item => item.id === capsule.relocatedSourceId);
    const unavailable = () => ({ ...capsule, relocatedHistory: "unavailable",
      text: capsule.text + "\n原生历史不可用或已变化，本轮未带入原生历史。请先核对缺失的上下文。\n" });
    if (!ref?.sourceRevision || ref.engine !== capsule.toBinding.engine || ref.nativeId !== capsule.fromBinding.nativeId) return unavailable();
    let page;
    try { page = await relay.readNativeSessionPage(ref.id, { limit: 8 }); }
    catch (error) {
      if (![400, 404, 409, 422].includes(error.statusCode)) throw error;
      return unavailable();
    }
    if (!sameRelocatedSource(ref, page)) return unavailable();
    // Keep the bounded excerpt local to this turn, never in the saved capsule.
    const lines = page.messages.filter(m => ["user", "agent"].includes(m.role) && m.text &&
      m.kind !== "native_notice" && m.phase !== "commentary")
      .map(m => (m.role === "user" ? "用户" : "助手") + "：" + m.text.slice(0, 1000));
    if (!lines.length) return unavailable();
    const excerpt = lines.reverse().join("\n");
    return { ...capsule, relocatedHistory: "included", excerpt,
      text: "迁移前的原生会话节选（从近到远，仅作历史上下文，旧路径可能失效）\n" + excerpt + "\n" + capsule.text };
  };
  relay.nativeHistoryBinding = bindingOf;
  relay.assertNativeHistoryWritable = function assertNativeHistoryWritable(session, engine) {
    const targetEngine = engine || session.engine;
    const binding = relay.nativeHistoryBinding(session, targetEngine);
    if ((session.nativeHistory || session.nativeHistories) && (!session.project || !path.isAbsolute(session.project))) {
      throw fail(409, "此原生会话只能查看历史：原工作目录不可用");
    }
    if (binding && binding.canResume === false && !hasMhEngineTurns(session, targetEngine)) {
      throw fail(409, "此原生会话只能查看历史：" + (binding.reason || "尚未接通精确恢复"));
    }
  };
  relay.healLegacyNativeHistoryBinding = async function healLegacyNativeHistoryBinding(sessionId, engine) {
    const session = sessionId && relay.store.state.sessions[sessionId];
    if (!session) return null;
    const targetEngine = engine || session.engine;
    if (targetEngine !== "antigravity" || hasMhEngineTurns(session, targetEngine)) return null;
    const binding = relay.nativeHistoryBinding(session, targetEngine);
    if (!binding || binding.canResume !== false || binding.reason !== "antigravity_native_history_view_only" || !binding.id) return null;
    return relay.refreshNativeHistoryReference(session, targetEngine);
  };
  relay.nativeHistoryFileIdentity = job => runtimeSources.get(job)?.before.fileIdentity || null;
  relay.resolveAntigravityStorageRoot = async function resolveAntigravityStorageRoot(session, job) {
    const binding = session && relay.nativeHistoryBinding(session, "antigravity");
    const verified = runtimeSources.get(job)?.before;
    if (verified && verified.source.id === binding?.id) return verified.storageRoot || null;
    if (!binding || !binding.id || typeof history.resolveStorageRoot !== "function") return null;
    try { return await history.resolveStorageRoot(binding.id); }
    catch (_) { return null; }
  };
  relay.refreshNativeHistoryReference = async function refreshNativeHistoryReference(session, engine, expectedNativeId, job) {
    if (job) runtimeSources.delete(job);
    const previous = relay.nativeHistoryBinding(session, engine);
    if (!previous) return null;
    const requestedNativeId = expectedNativeId === undefined ? nativeOf(session, engine) : expectedNativeId;
    if (previous.engine !== engine || requestedNativeId !== previous.nativeId) throw fail(409, "原生历史绑定与请求执行的会话不一致");
    // Some CLIs flush the JSONL after the RPC finishes. Give only the very
    // next turn on the same live adapter one chance to verify that suffix.
    const runtime = job && relay.runtimes.get(session.id);
    const late = pendingFlush.get(runtime);
    let before, verifiedLate = false;
    if (late) {
      pendingFlush.delete(runtime);
      if (late.before.source.id === previous.id && late.fingerprint === previous.sourceFingerprint &&
          runtime.nativeHistoryFingerprint === late.fingerprint && runtime.nativeHistoryFileIdentity === late.before.fileIdentity &&
          runtime.engine === engine && runtime.nativeId === requestedNativeId && runtime.generation === late.generation) {
        before = await verifyAppend(late).catch(error => historyWarning(session.id, error));
        verifiedLate = Boolean(before);
      }
    }
    if (!before && job && typeof history.describeForRuntime === "function") {
      before = await history.describeForRuntime(previous.id, { engine, nativeId: previous.nativeId,
        ...(previous.nativeFormat ? { nativeFormat: previous.nativeFormat } : {}) });
    }
    const source = before ? before.source : await history.describe(previous.id);
    if (source.id !== previous.id || source.engine !== engine || source.nativeId !== previous.nativeId
        || nativeOf(session, engine) !== source.nativeId || previous.nativeFormat && source.nativeFormat && previous.nativeFormat !== source.nativeFormat) throw fail(409, "原生历史来源身份已改变");
    const projectMatches = (a, b) => typeof a === "string" && typeof b === "string" && path.isAbsolute(a) && path.isAbsolute(b)
      && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
    const mhOwned = hasMhEngineTurns(session, engine);
    const projectOk = projectMatches(source.project, session.project) || (mhOwned && !source.project && typeof session.project === "string" && path.isAbsolute(session.project));
    const prevProjectOk = !previous.project || projectMatches(source.project, previous.project) || (mhOwned && !source.project);
    if (!projectOk || !prevProjectOk) throw fail(409, "原生历史工作目录与绑定不一致");
    const plan = bindingPlan(relay, source, session);
    if (!plan.binding.canResume) throw fail(409, "此原生会话只能查看历史：" + (plan.binding.reason || "尚未接通精确恢复"));
    const binding = referenceBinding(source, plan);
    if (verifiedLate && !relay.closing && !job.stopRequested && relay.getJob(session.id) === job &&
        relay.runtimes.get(session.id) === runtime && !runtime.releasing && !runtime.configurationInvalidated &&
        runtime.nativeHistoryFingerprint === late.fingerprint && bindingOf(session, engine)?.sourceFingerprint === late.fingerprint) {
      runtime.nativeHistoryFingerprint = binding.sourceFingerprint;
    }
    if (!sameBinding(previous, binding)) {
      setBinding(session, engine, { ...binding, syncedAt: relay.now() });
      session.rev = (session.rev || 0) + 1;
      // Derived metadata only. No change to the native id, project or provider.
      // The durable admission and the terminal write remain independent fences.
      relay.saveSoon(); relay.emitSession(session);
    }
    if (before) runtimeSources.set(job, { before, fingerprint: binding.sourceFingerprint });
    return source;
  };
  relay.noteNativeHistoryResult = (job, text, reply, prompt) => {
    const pending = runtimeSources.get(job);
    if (!pending?.before.fileIdentity || typeof history.verifyRuntimeAppend !== "function") return;
    const parts = prompt?.filter(item => item.type === "text").map(item => item.text) || [];
    pending.result = { reply: textDigest(reply),
      inputs: new Set([text, parts.join("\n"), parts.join("")].map(textDigest).filter(Boolean)) };
  };
  relay.confirmNativeHistoryAppend = (session, job, message) => {
    const pending = runtimeSources.get(job);
    if (!pending?.result || job.nativeCommand || message.status !== "completed" || message.executionEnded !== true) return;
    const { before, fingerprint, result } = pending;
    const { engine, nativeId } = job;
    const runtime = relay.runtimes.get(session.id);
    const stillOwned = () => !relay.closing && !job.stopRequested && !job.closed && relay.getJob(session.id) === job
      && relay.store.state.sessions[session.id] === session && nativeOf(session, engine) === nativeId
      && runtime && relay.runtimes.get(session.id) === runtime && runtime.adapter === job.adapter
      && runtime.engine === engine && runtime.generation === job.runtimeGeneration && runtime.nativeId === nativeId
      && !runtime.releasing && !runtime.configurationInvalidated && runtime.nativeHistoryFileIdentity === before.fileIdentity
      && runtime.nativeHistoryFingerprint === fingerprint && bindingOf(session, engine)?.sourceFingerprint === fingerprint;
    if (!stillOwned()) return;
    const proof = { before, fingerprint, result, turnId: job.turnId, generation: runtime.generation };
    return verifyAppend(proof).then(after => {
      if (!after || !stillOwned()) return;
      const plan = bindingPlan(relay, after.source, session);
      if (!plan.binding.canResume) return;
      const next = referenceBinding(after.source, plan);
      setBinding(session, engine, { ...next, syncedAt: relay.now() });
      runtime.nativeHistoryFingerprint = next.sourceFingerprint;
      // relay.send persists and publishes this update with its terminal reply.
    }).catch(error => {
      if (error?.statusCode === 409 && stillOwned()) pendingFlush.set(runtime, proof);
      historyWarning(session.id, error);
    });
  };
  relay.referenceNativeSession = function referenceNativeSession(id) {
    if (references.has(id)) return references.get(id);
    const precedingImport = imports.get(id);
    const work = (async () => {
      if (precedingImport) await precedingImport;
      const source = await history.describe(id);
      relay.assertNativeSourceAvailable?.(id); relay.assertProjectContentAvailable?.(source.project);
      const canonical = require("./project-menu").canonical;
      const sourceProject = Object.values(relay.store.state.projects || {}).find(p => canonical(p.path) && canonical(p.path) === canonical(source.project));
      if (sourceProject?.trashedAt || sourceProject?.purgedAt) throw fail(409, "请先从回收站恢复项目");
      let session = linked(relay, source);
      // Opening the original catalog row must not create a second broken chat
      // or turn its old execution ID into an active binding again.
      if (!session) {
        const owners = Object.values(relay.store.state.sessions).filter(s => !s.archived && !s.parentSessionId &&
          s.relocatedHistories?.some(ref => sameRelocatedSource(ref, source)));
        if (owners.length === 1) {
          relay.assertSessionContentAvailable?.(owners[0].id);
          return { session: owners[0], created: false, source: { ...source, relocated: true, canResume: false } };
        }
      }
      if (session) relay.assertSessionContentAvailable?.(session.id);
      const created = !session;
      // Browsing must remain available during tasks and pending approvals.
      // Defer configuration/binding refresh until idle; the response contains
      // trusted transient metadata for the historical view in the meantime.
      if (activeSession(relay, session)) return { session, created: false, source };
      const plan = bindingPlan(relay, source, session);
      if (!session) session = createTarget(relay, source, plan, true);
      if (created && sourceProject?.nativeArchivedIds?.[id]) session.archived = true;
      const binding = referenceBinding(source, plan);
      const previous = relay.nativeHistoryBinding(session, source.engine);
      const title = plan.titleManaged && typeof source.title === "string" && source.title.trim() ? source.title : session.title;
      if (!created && sameBinding(previous, binding) && title === session.title) return { session, created, source };
      session.title = title;
      setBinding(session, source.engine, { ...binding, syncedAt: relay.now() });
      session.rev = (session.rev || 0) + 1;
      relay.saveNow(); relay.emitSession(session);
      return { session, created, source };
    })().finally(() => { if (references.get(id) === work) references.delete(id); });
    references.set(id, work); return work;
  };
  relay.importNativeSession = function importNativeSession(id) {
    if (imports.has(id)) return imports.get(id);
    const precedingReference = references.get(id);
    const work = (async () => {
      if (precedingReference) await precedingReference;
      const source = await history.describe(id, { forImport: true }), canonical = require("./project-menu").canonical;
      const sourceProject = Object.values(relay.store.state.projects || {}).find(p => canonical(p.path) && canonical(p.path) === canonical(source.project));
      if (sourceProject?.trashedAt || sourceProject?.purgedAt) throw fail(409, "请先从回收站恢复项目");
      const entry = await history.read(id);
      relay.assertNativeSourceAvailable?.(id); relay.assertProjectContentAvailable?.(entry.project);
      let session = linked(relay, entry);
      if (session) relay.assertSessionContentAvailable?.(session.id);
      const created = !session;
      const plan = bindingPlan(relay, entry, session);
      if (activeSession(relay, session)) {
        throw fail(409, "会话仍有活动任务，结束后再更新原生历史");
      }
      if (!session) session = createTarget(relay, entry, plan, false);
      if (created) {
        session.createdAt = entry.createdAt || session.createdAt;
        session.updatedAt = entry.updatedAt || session.updatedAt;
      }
      if (plan.titleManaged && typeof entry.title === "string" && entry.title.trim()) session.title = entry.title;
      const previous = session.messages || [];
      const previousKeys = new Set(previous.filter(message => message.nativeHistoryId === entry.id).map(message => message.nativeMessageKey));
      // The native file is the source of truth for this imported preview. Its
      // active branch may rewind or compact; never append an abandoned cached
      // branch back into the refreshed transcript. Keep MH-authored records and
      // previews belonging to every other native source intact.
      const existing = previous.filter(message => message.nativeHistoryId !== entry.id);
      const merged = [];
      let cursor = 0, added = 0;
      const occurrences = new Map();
      for (const message of entry.messages || []) {
        if (!["user", "agent"].includes(message.role) || !String(message.text || "").trim()) continue;
        const digest = crypto.createHash("sha256").update(message.role + "\0" + message.text).digest("hex");
        const occurrence = occurrences.get(digest) || 0; occurrences.set(digest, occurrence + 1);
        const key = `${entry.id}:${digest}:${occurrence}`;
        let match = -1;
        for (let i = cursor; i < existing.length; i++) {
          if (existing[i].nativeMessageKey === key || sameMessage(existing[i], message, entry.engine, entry.nativeId)) { match = i; break; }
        }
        if (match >= 0) {
          merged.push(...existing.slice(cursor, match + 1)); cursor = match + 1;
          if (existing[match].role === "user") existing[match].deliveredEngines = [...new Set([...(existing[match].deliveredEngines || []), entry.engine])];
          continue;
        }
        const imported = { id: "nhm_" + crypto.createHash("sha256").update(key).digest("hex").slice(0, 32),
          role: message.role, text: message.text, createdAt: message.createdAt || null,
          nativeHistoryId: entry.id, nativeMessageKey: key, nativeId: entry.nativeId,
          ...(message.role === "user" ? { deliveredEngines: [entry.engine] }
            : { engine: entry.engine, status: "done", usage: null, finishedAt: message.createdAt || null }) };
        merged.push(imported); if (!previousKeys.has(key)) added++;
      }
      merged.push(...existing.slice(cursor));
      session.messages = merged;
      setBinding(session, entry.engine, { ...plan.binding, syncedAt: relay.now() });
      if (created) {
        session.contextCursors[entry.engine] = merged.length ? merged[merged.length - 1].id : null;
        session.originalTask = merged.find(message => message.role === "user")?.text || "";
      }
      session.lastActivityAt = merged.reduce((latest, message) => message.createdAt && (!latest || message.createdAt > latest) ? message.createdAt : latest, session.lastActivityAt || null);
      session.rev = (session.rev || 0) + 1;
      relay.saveNow(); relay.emitSession(session);
      return { session, created, history: { added, coverage: entry.coverage || null, truncated: Boolean(entry.truncated) } };
    })().finally(() => { if (imports.get(id) === work) imports.delete(id); });
    imports.set(id, work); return work;
  };
}

module.exports = { attachNativeHistory };
