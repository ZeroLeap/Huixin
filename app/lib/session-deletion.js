"use strict";
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const { canonical, emptyBody } = require("./project-menu");
const { planNativeFiles, stageNativeFiles, restoreNativeFiles, purgeNativeFiles } = require("./native-session-files");
const { planSessionContentCleanup, executeSessionContentCleanup } = require("./session-content-cleanup");
const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const own = (obj, id) => Object.hasOwn(obj || {}, id);
const safeId = id => typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(id) && !["constructor", "prototype", "__proto__"].includes(id);

function attachSessionDeletion(relay, options = {}) {
  const store = relay.store, root = path.join(store.dataDir, "session-trash"), locks = new Set(), pending = new Map();
  const now = () => typeof options.now === "function" ? options.now() : new Date().toISOString();
  const save = () => relay.saveNow();
  function ensureRoot() {
    let current = path.parse(root).root;
    for (const part of path.relative(current, root).split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      if (!fs.existsSync(current)) fs.mkdirSync(current);
      const st = fs.lstatSync(current);
      if (!st.isDirectory() || st.isSymbolicLink() || canonical(fs.realpathSync(current)) !== canonical(current)) throw fail(409, "回收站存储路径不安全");
    }
  }
  function journalFile(key) { if (!safeId(key)) throw fail(400, "删除操作标识无效"); ensureRoot(); return path.join(root, key + ".json"); }
  function write(journal) {
    const file = journalFile(journal.id), temp = file + "." + crypto.randomBytes(6).toString("hex") + ".tmp";
    if (fs.existsSync(file) && (!fs.lstatSync(file).isFile() || fs.lstatSync(file).isSymbolicLink())) throw fail(409, "回收站清单不安全");
    try { fs.writeFileSync(temp, JSON.stringify(journal), { flag: "wx", mode: 0o600 }); fs.renameSync(temp, file); pending.set(journal.id, journal); }
    finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
  }
  function read(id) {
    const file = journalFile(id), st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 32 * 1024 * 1024) throw fail(409, "回收站清单无效");
    const result = JSON.parse(fs.readFileSync(file, "utf8"));
    if (result.id !== id || result.version !== 1 || !Array.isArray(result.native) || !Array.isArray(result.sessions)) throw fail(409, "回收站清单无效");
    return result;
  }
  function removeJournal(journal) { read(journal.id); fs.unlinkSync(journalFile(journal.id)); pending.delete(journal.id); }
  function project(id) { const p = own(store.state.projects, id) && store.state.projects[id]; if (!p || p.id !== id) throw fail(404, "项目不存在"); return p; }
  function matching(p) { return Object.values(store.state.sessions).filter(s => canonical(s.project) && canonical(s.project) === canonical(p.path)); }
  function projectAvailable(projectPath) {
    const normalized = canonical(projectPath);
    if (normalized && (Object.values(store.state.projects).some(p => canonical(p.path) === normalized && (p.trashedAt || locks.has("project:" + p.id)))
      || [...pending.values()].some(j => canonical(j.projectPath) === normalized))) throw fail(409, "项目会话内容正在回收站或删除处理中，请先完成恢复或清理");
  }
  function available(id, retryKey) {
    projectAvailable(store.state.sessions[id]?.project);
    if (locks.has(id) || [...pending.values()].some(j => j.id !== retryKey && j.sessions.some(s => s.id === id))) throw fail(409, "会话内容正在删除或恢复处理中，请先完成原操作");
  }
  relay.assertSessionContentAvailable = available;
  relay.assertProjectContentAvailable = projectAvailable;
  relay.assertNativeSourceAvailable = id => { if ([...pending.values()].some(j => j.native.some(r => r.id === id))) throw fail(409, "原生会话内容正在回收站或删除处理中"); };
  const createSession = relay.createSession;
  relay.createSession = function(body) { projectAvailable(body?.project || store.state.settings.defaultProject); if (body?.parentSessionId) available(String(body.parentSessionId)); return createSession.call(relay, body); };
  const patchSession = relay.patchSession;
  relay.patchSession = function(id, body, options) { available(id); return patchSession.call(relay, id, body, options); };
  async function locked(ids, work) {
    if (ids.some(id => locks.has(id))) throw fail(409, "会话内容操作正在进行，请稍后重试");
    for (const id of ids) relay.assertRevertProjectAvailable?.(id.startsWith("project:") ? store.state.projects[id.slice(8)]?.path : store.state.sessions[id]?.project);
    ids.forEach(id => locks.add(id));
    try { return await work(); } finally { ids.forEach(id => locks.delete(id)); }
  }
  async function closeRuntimes(ids) {
    for (const id of ids) {
      await relay.managedBrowser?.closeSession(id);
      await relay.sshChat?.closeSession(id);
      await relay.panelWorkspace?.closeSession(id);
      await relay.contextEvidenceHost?.closeSession(id);
      const result = await relay._closeRuntime(id); if (result?.cleanupVerified === false) throw fail(409, "运行资源释放尚未确认，未删除内容");
    }
  }
  const cleanupPlan = ids => ids.length ? planSessionContentCleanup(relay, ids) : null;
  function nativeRefs(session) {
    const refs = new Map(Object.entries(session.nativeIds || {}));
    if (session.engine && session.nativeId) refs.set(session.engine, session.nativeId);
    for (const r of [...Object.values(session.nativeHistories || {}), session.nativeHistory].filter(Boolean)) if (r.engine && r.nativeId) refs.set(r.engine, r.nativeId);
    return [...refs].filter(([, id]) => typeof id === "string" && id);
  }
  async function nativeEntries(sessions, p) {
    const snapshot = await relay.nativeCatalogSnapshot({ refresh: true });
    if (p && (snapshot.truncated || snapshot.statuses.some(s => !["ready", "missing", "unsupported"].includes(s.status)))) throw fail(409, "原生目录尚不完整，无法确认删除范围，未移动内容");
    const entries = new Map(p ? snapshot.items.filter(i => canonical(i.project) === canonical(p.path)).map(i => [i.id, i]) : []);
    for (const session of sessions) for (const [engine, nativeId] of nativeRefs(session)) {
      const binding = session.nativeHistories?.[engine] || (session.nativeHistory?.engine === engine ? session.nativeHistory : null);
      const entry = binding?.id ? snapshot.items.find(i => i.id === binding.id) : snapshot.items.find(i => i.engine === engine && i.nativeId === nativeId);
      if (!entry || entry.engine !== engine || entry.nativeId !== nativeId) throw fail(409, "无法定位精确原生会话，未删除彗心记录");
      entries.set(entry.id, entry);
    }
    const selected = new Set(sessions.map(s => s.id));
    for (const entry of entries.values()) for (const other of Object.values(store.state.sessions)) {
      if (!selected.has(other.id) && (nativeRefs(other).some(([engine, id]) => engine === entry.engine && id === entry.nativeId)
          || other.relocatedHistories?.some(ref => ref.id === entry.id))) throw fail(409, "原生会话仍由其他彗心会话引用，未作删除");
    }
    return [...entries.values()];
  }
  async function prepare(sessions, p, id) {
    const journal = { version: 1, id, projectId: p?.id || null, projectPath: p?.path || null, createdAt: now(), status: "planned", sessions: sessions.map(s => ({ id: s.id, archived: Boolean(s.archived), pinned: Boolean(s.pinned) })), native: [], irreversibleStarted: false };
    for (const entry of await nativeEntries(sessions, p)) {
      const source = await relay.nativeHistory.resolveMutationSource(entry.id);
      if (entry.engine === "codex") {
        if (!["sessions", "archived_sessions"].includes(path.basename(source.root))) throw fail(501, "此 Codex 来源目录未接通原生删除协议");
        journal.native.push({ kind: "codex", id: source.id, nativeId: source.nativeId, home: path.dirname(source.root), status: "planned" });
      } else journal.native.push({ kind: "files", id: source.id, manifest: await planNativeFiles(source, { operationId: id }), status: "planned" });
    }
    return journal;
  }
  async function codex(record, operation) {
    if (typeof options.nativeAction === "function") return options.nativeAction(record, operation);
    return relay.registry.sessionAction("codex", { operation, nativeId: record.nativeId, cwd: store.dataDir, env: { ...process.env, CODEX_HOME: record.home } });
  }
  const checkpoint = (journal, record) => ({ checkpoint: manifest => { record.manifest = manifest; write(journal); } });
  async function stage(journal) {
    write(journal);
    await relay.nativeHistory.forgetSources(journal.native.map(r => r.id));
    try {
      for (const record of journal.native) {
        record.status = "staging"; write(journal);
        if (record.kind === "codex") await codex(record, "archive");
        else record.manifest = await stageNativeFiles(record.manifest, checkpoint(journal, record));
        record.status = "staged"; write(journal);
      }
      journal.status = "staged"; write(journal); relay.nativeHistory.invalidate();
    } catch (error) {
      const active = journal.native.find(r => r.status === "staging");
      if (active && error.manifest) { active.manifest = error.manifest; active.unresolved = error.unresolved || []; active.status = error.unresolved?.length ? "recovery-required" : "restored"; }
      if (active?.kind === "codex" && !(error.status === 501 || error.statusCode === 501 || error.code === -32601)) active.status = "recovery-required";
      for (const record of [...journal.native].reverse().filter(r => r.status === "staged")) {
        try { if (record.kind === "codex") await codex(record, "restore"); else record.manifest = await restoreNativeFiles(record.manifest, checkpoint(journal, record)); record.status = "restored"; }
        catch (restoreError) { if (restoreError.manifest) record.manifest = restoreError.manifest; record.unresolved = restoreError.unresolved || []; record.status = "recovery-required"; journal.status = "recovery-required"; }
      }
      journal.status = journal.status === "recovery-required" || journal.native.some(r => r.status === "recovery-required") || error.unresolved?.length ? "recovery-required" : "failed-before-trash";
      write(journal); if (journal.status === "failed-before-trash") removeJournal(journal);
      relay.nativeHistory.invalidate(); throw Object.assign(fail(409, "会话移入回收站未完成，已保留原记录或恢复句柄"), { operationId: journal.id });
    }
  }
  function attachTrash(p, journal) {
    p.trash = { previousArchived: p.archived, previousPinned: p.pinned, sessions: journal.sessions, operationId: journal.id, blockedReason: journal.status === "recovery-required" ? "内容移动未完全确认，请核实或重试恢复" : null };
    p.trashedAt = now(); p.purgedAt = null; p.archived = true; p.pinned = false;
    for (const previous of journal.sessions) { const s = store.state.sessions[previous.id]; if (s) { s.archived = true; s.pinned = false; } }
    if (canonical(store.state.settings.defaultProject) === canonical(p.path)) store.state.settings.defaultProject = null;
    save();
  }
  relay.trashProject = async (id, body) => {
    emptyBody(body); const p = project(id); if (p.trashedAt) return { project: p, retainedSessionCount: p.trash?.sessions?.length || 0 };
    const initial = matching(p), plan = cleanupPlan(initial.map(s => s.id)), ids = plan?.removedSessionIds || [];
    return locked([...ids, "project:" + id], async () => {
      const sessions = ids.map(id => store.state.sessions[id]);
      const journal = await prepare(sessions, p, "op_" + crypto.randomBytes(12).toString("hex"));
      if (project(id) !== p || p.trashedAt) throw fail(409, "项目状态已变化");
      cleanupPlan(ids); await closeRuntimes(ids);
      try { await stage(journal); } catch (error) { if (journal.status === "recovery-required") attachTrash(p, journal); throw error; }
      attachTrash(p, journal); return { project: p, retainedSessionCount: sessions.length, nativeSessionsMoved: journal.native.length };
    });
  };
  relay.restoreTrashedProject = async (id, body) => {
    emptyBody(body); const p = project(id); if (!p.trashedAt || !p.trash?.operationId) throw fail(409, "回收站内容清单缺失，不能伪造恢复");
    const journal = read(p.trash.operationId);
    if (journal.projectId !== p.id || journal.projectPath !== p.path || journal.irreversibleStarted) throw fail(409, "删除已开始或清单不匹配，请核实或重试清理");
    return locked([...journal.sessions.map(s => s.id), "project:" + id], async () => {
      cleanupPlan(journal.sessions.map(s => s.id));
      try {
        for (const record of [...journal.native].reverse()) {
          if (record.status === "restored") continue;
          if (record.kind === "codex") await codex(record, "restore"); else record.manifest = await restoreNativeFiles(record.manifest, checkpoint(journal, record));
          record.status = "restored"; write(journal);
        }
      } catch (error) { const record = error.manifest && journal.native.find(r => r.manifest?.sourceId === error.manifest.sourceId); if (record) record.manifest = error.manifest; write(journal); throw fail(409, "恢复未完成，原位置可能被占用；清单保留以便重试"); }
      for (const previous of journal.sessions) { const s = store.state.sessions[previous.id]; if (s) { s.archived = previous.archived; s.pinned = previous.pinned; } }
      p.archived = p.trash.previousArchived; p.pinned = p.trash.previousPinned; p.trashedAt = null; p.trash = null;
      journal.status = "restored"; save(); write(journal); removeJournal(journal); relay.nativeHistory.invalidate();
      return { project: p, restoredSessionIds: journal.sessions.map(s => s.id), nativeSessionsRestored: journal.native.length };
    });
  };
  async function permanentlyRemove(journal) {
    const ids = journal.sessions.map(s => s.id), present = ids.filter(id => own(store.state.sessions, id));
    const plan = cleanupPlan(present); await closeRuntimes(present);
    journal.irreversibleStarted = true; journal.status = "purging"; write(journal);
    try {
      for (const record of journal.native) {
        if (record.status === "purged") continue;
        if (record.kind === "codex") await codex(record, "delete");
        else record.manifest = await purgeNativeFiles(record.manifest, checkpoint(journal, record));
        record.status = "purged"; write(journal);
      }
      const cleaned = plan ? executeSessionContentCleanup(relay, plan) : { removedSessionIds: [], filesDeleted: 0, bytesDeleted: 0, sharedFilesRetained: 0 };
      cleaned.filesDeleted += journal.result?.filesDeleted || 0; cleaned.bytesDeleted += journal.result?.bytesDeleted || 0;
      cleaned.removedSessionIds = journal.sessions.map(s => s.id);
      journal.status = "metadata-commit-pending"; journal.result = { ...cleaned, nativeSessionsDeleted: journal.native.length }; write(journal);
      store.saveAfterDeletion(ids); journal.status = "purged"; write(journal); relay.nativeHistory.invalidate();
      return { ...cleaned, nativeSessionsDeleted: journal.native.length, nativeFilesDeleted: journal.native.reduce((n, r) => n + (r.manifest?.counts?.removedFiles || 0), 0), mediaCoverage: journal.native.filter(r => r.manifest).map(r => ({ id: r.id, ...r.manifest.coverage })) };
    } catch (error) {
      if (error.manifest) { const r = journal.native.find(r => r.id === error.manifest.sourceId); if (r) r.manifest = error.manifest; }
      journal.status = "purge-failed"; journal.error = "会话内容删除未完成";
      if ((error.status === 501 || error.statusCode === 501 || error.code === -32601) && journal.native.every(r => r.status !== "purged")) journal.irreversibleStarted = false;
      write(journal); throw fail(409, "会话内容删除未完成，回收站和重试记录已保留");
    }
  }
  relay.purgeTrashedProject = async (id, body) => {
    emptyBody(body); const p = project(id); if (!p.trashedAt || !p.trash?.operationId) throw fail(409, "项目内容清单缺失，请先重新移入回收站");
    const journal = read(p.trash.operationId);
    if (journal.projectId !== id || journal.projectPath !== p.path) throw fail(409, "删除范围不匹配");
    return locked([...journal.sessions.map(s => s.id), "project:" + id], async () => {
      let result;
      try { result = journal.status === "purged" ? journal.result : await permanentlyRemove(journal); }
      catch (error) { p.trash.blockedReason = error.message; save(); throw error; }
      delete store.state.projects[id]; save();
      removeJournal(journal);
      return { ok: true, deletedProjects: 1, clearedProjects: 1, deletedMhSessions: result.removedSessionIds.length, ...result, scope: "project-session-content" };
    });
  };
  relay.purgeProjectTrash = async body => {
    emptyBody(body); const projects = Object.values(store.state.projects).filter(p => p.trashedAt);
    for (const p of projects) { if (!p.trash?.operationId) throw fail(409, "存在缺少内容清单的旧回收站项目"); cleanupPlan((p.trash.sessions || []).map(s => s.id).filter(id => own(store.state.sessions, id))); }
    const total = { ok: true, scope: "project-session-content", clearedProjects: 0, deletedProjects: 0, deletedMhSessions: 0, nativeSessionsDeleted: 0 };
    for (const p of projects) { const result = await relay.purgeTrashedProject(p.id, {}); for (const key of ["clearedProjects", "deletedProjects", "deletedMhSessions", "nativeSessionsDeleted"]) total[key] += result[key]; }
    return total;
  };
  relay.deleteSessionContents = async id => {
    if (!safeId(id)) throw fail(400, "会话标识无效"); available(id, "session_" + id);
    const key = "session_" + id, file = journalFile(key);
    const old = fs.existsSync(file) ? read(key) : null;
    const plan = old ? null : planSessionContentCleanup(relay, [id]);
    const ids = old ? old.sessions.map(s => s.id) : plan.removedSessionIds;
    return locked(ids, async () => {
      let journal = old;
      if (!journal) { journal = await prepare(ids.map(id => store.state.sessions[id]), null, key); await stage(journal); }
      const result = journal.status === "purged" ? journal.result : await permanentlyRemove(journal);
      removeJournal(journal); return { ok: true, ...result };
    });
  };
  // Recovery journals contain paths/identities only, never transcript copies.
  // Retain interrupted operations across restarts and keep affected chats locked.
  ensureRoot();
  for (const name of fs.readdirSync(root)) {
    if (!name.endsWith(".json")) continue;
    const journal = read(name.slice(0, -5)); pending.set(journal.id, journal);
    const p = journal.projectId && own(store.state.projects, journal.projectId) && store.state.projects[journal.projectId];
    const flagsRestored = journal.sessions.every(previous => { const s = store.state.sessions[previous.id]; return !s || s.archived === previous.archived && s.pinned === previous.pinned; });
    if (!p?.trashedAt && flagsRestored && (journal.status === "restored" || journal.native.length > 0 && journal.native.every(r => r.status === "restored"))) { removeJournal(journal); continue; }
    if (journal.status === "purged" && !p && journal.sessions.every(s => !own(store.state.sessions, s.id))) { removeJournal(journal); continue; }
    if (p && !p.trashedAt && journal.status !== "restored" && journal.status !== "purged") { journal.status = "recovery-required"; attachTrash(p, journal); }
  }
  relay.sessionDeletionStatus = () => ({ activeSessionIds: [...locks] });
}
module.exports = { attachSessionDeletion };
