"use strict";

const path = require("node:path");
const crypto = require("node:crypto");
const { normalizeProject, normalizeProjectDefaults, newId, isExecutionMode, assertEngineExecutionMode } = require("./store");

function fail(statusCode, message) { return Object.assign(new Error(message), { statusCode }); }
function canonical(value) { return typeof value === "string" && path.isAbsolute(value) ? (process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value)) : null; }
function object(value) { return value && typeof value === "object" && !Array.isArray(value); }
function hasMarker(ids, id) { return typeof id === "string" && /^nh_[a-f0-9]{64}$/.test(id) && object(ids) && Object.hasOwn(ids, id) && typeof ids[id] === "string"; }
function emptyBody(body) { if (!object(body) || Object.keys(body).length) throw fail(400, "请求体必须是空对象"); }
function metadata(body, existing) {
  if (!object(body)) throw fail(400, "项目字段无效");
  const allowed = new Set(["path", "label", "defaults", "archived", "pinned", "section"]);
  if (Object.keys(body).some(key => !allowed.has(key))) throw fail(400, "未知项目字段");
  if ("path" in body && (typeof body.path !== "string" || !canonical(body.path.trim()))) throw fail(400, "项目路径必须是绝对路径");
  if ("label" in body && (typeof body.label !== "string" || !body.label.trim() || body.label.trim().length > 80)) throw fail(400, "项目名称须为1至80字符");
  if ("section" in body && body.section !== null && (typeof body.section !== "string" || body.section.trim().length > 80)) throw fail(400, "分区须为80字符以内文字");
  for (const key of ["pinned", "archived"]) if (key in body && typeof body[key] !== "boolean") throw fail(400, "项目开关字段无效");
  const next = { ...existing };
  if ("path" in body) {
    if (existing && canonical(existing.path) !== canonical(body.path.trim())) throw fail(409, "请从项目菜单中选择“重新关联文件夹”来修复路径");
    next.path = body.path.trim();
  }
  if ("label" in body) next.label = body.label.trim();
  if ("section" in body) next.section = body.section === null ? null : body.section.trim() || null;
  for (const key of ["pinned", "archived"]) if (key in body) next[key] = body[key];
  if (Object.hasOwn(body, "defaults")) {
    const { defaults } = body;
    if (!object(defaults)) throw fail(400, "项目默认值无效");
    if (Object.hasOwn(defaults, "engine") && defaults.engine !== null &&
        (typeof defaults.engine !== "string" || !defaults.engine.trim())) throw fail(400, "项目默认智能体无效");
    next.defaults = normalizeProjectDefaults(defaults, existing?.defaults);
    if (Object.hasOwn(defaults, "executionMode")) {
      const mode = defaults.executionMode;
      if (mode !== null && !isExecutionMode(mode)) throw fail(400, "项目执行模式无效");
      assertEngineExecutionMode(next.defaults.engine, mode);
    }
  }
  return next;
}

function attachProjectMenu(relay, options = {}) {
  const store = relay.store;
  const save = () => relay.saveNow ? relay.saveNow() : store.save();
  const now = () => typeof options.now === "function" ? options.now() : new Date().toISOString();
  const get = id => { const p = Object.hasOwn(store.state.projects, id) && store.state.projects[id]; if (!object(p) || p.id !== id) throw fail(404, "项目不存在"); return p; };
  const same = (a, b) => canonical(a) !== null && canonical(a) === canonical(b);
  const sessionsFor = project => Object.values(store.state.sessions).filter(s => s && same(s.project, project.path));
  function active(id, seen = new Set()) {
    if (seen.has(id)) return false; seen.add(id);
    const s = store.state.sessions[id], job = relay.getJob?.(id), runtime = relay.runtimes?.get(id);
    if (s?.busy || s?.stopState === "unconfirmed" || s?.stopState === "stopping" || job || runtime?.initializing) return true;
    if ((s?.messages || []).some(m => ["approvals", "userInputs", "interactionRequests"].some(key => (m[key] || []).some(a => a?.status === "pending")))) return true;
    if (Object.values(store.state.tasks || {}).some(t => t.sessionId === id && ["queued", "running", "starting", "stopping"].includes(t.status))) return true;
    if (Object.values(store.state.workflows || {}).some(w => w.sessionId === id && ["running", "waiting_user", "waiting_approval"].includes(w.status))) return true;
    return Object.values(store.state.sessions).some(child => child?.parentSessionId === id && active(child.id, seen));
  }
  function assertIdle(sessions) { if (sessions.some(s => active(s.id))) throw fail(409, "项目仍有运行、排队或等待审批的任务，未作变更"); }
  function clearDefault(project) { if (same(store.state.settings.defaultProject, project.path)) store.state.settings.defaultProject = null; }
  function touch(s) { s.rev = (s.rev || 0) + 1; }
  function coverage(snapshot) { return { scope: "bounded_native_catalog", native: snapshot.truncated || snapshot.statuses.some(s => !["ready", "missing", "unsupported"].includes(s.status)) ? "partial" : "complete", statuses: snapshot.statuses, remoteActivity: "unknown" }; }
  async function sourceSnapshot(project) {
    const snapshot = await relay.nativeCatalogSnapshot({ refresh: true });
    // Archived transcripts keep their original cwd even after the project moves.
    return { ...snapshot, items: snapshot.items.filter(item => same(item.project, project.path) || hasMarker(project.nativeArchivedIds, item.id)) };
  }
  relay.createProject = function createProject(body) {
    const next = metadata(body, null);
    if (!next.path) throw fail(400, "请填写项目的绝对路径");
    if (Object.values(store.state.projects).some(p => same(p.path, next.path))) throw fail(409, "该项目路径已存在");
    const stamp = now(), project = normalizeProject({ ...next, id: newId("p"), createdAt: stamp, updatedAt: stamp,
      directoryIdentity: relay.projectDirectoryIdentity?.(next.path) });
    store.state.projects[project.id] = project; save(); return project;
  };
  relay.patchProject = function patchProject(id, body) {
    const project = get(id), next = metadata(body, project);
    if (project.trashedAt && body.archived === false) throw fail(409, "请从回收站恢复项目");
    if (project.purgedAt && body.archived === false) { next.purgedAt = null; next.trash = null; }
    Object.assign(project, next, { updatedAt: now() });
    if (project.archived) clearDefault(project);
    save(); return project;
  };
  relay.archiveProjectChats = async function archiveProjectChats(id, body) {
    emptyBody(body); const project = get(id);
    if (project.trashedAt || project.purgedAt) throw fail(409, "请先恢复项目");
    const snapshot = await sourceSnapshot(project), sessions = sessionsFor(project);
    if (get(id) !== project || project.trashedAt || project.purgedAt) throw fail(409, "项目状态已变化");
    assertIdle(sessions); // Everything after this check is synchronous: no partial batch.
    const archivedSessionIds = sessions.filter(s => !s.archived).map(s => s.id);
    const ids = { ...(project.nativeArchivedIds || {}) }; let nativeArchivedCount = 0;
    for (const item of snapshot.items) if (!hasMarker(ids, item.id)) { ids[item.id] = now(); nativeArchivedCount++; }
    for (const session of sessions) if (!session.archived) { session.archived = true; touch(session); }
    project.nativeArchivedIds = ids; save();
    const observed = coverage(snapshot);
    return { project, mhArchivedCount: archivedSessionIds.length, nativeArchivedCount, archivedSessionIds, partial: observed.native !== "complete", coverage: observed };
  };
  relay.listProjectArchivedChats = async function listProjectArchivedChats(id, params = {}) {
    const project = get(id), snapshot = await sourceSnapshot(project);
    const items = sessionsFor(project).filter(s => s.archived).map(session => ({ kind: "mh", session }));
    const detached = new Set(items.flatMap(({ session }) => (session.relocatedHistories || []).map(ref => ref.id)));
    for (const item of snapshot.items) if (hasMarker(project.nativeArchivedIds, item.id) && !detached.has(item.id) && !relay.nativeLinkedSession(item)) items.push({ kind: "native", native: item });
    items.sort((a, b) => String((b.session || b.native).updatedAt || "").localeCompare(String((a.session || a.native).updatedAt || "")) || (a.session || a.native).id.localeCompare((b.session || b.native).id));
    const rawLimit = params.get ? params.get("limit") : params.limit, rawCursor = params.get ? params.get("cursor") : params.cursor;
    const limit = rawLimit == null || rawLimit === "" ? 30 : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw fail(400, "归档分页数量无效");
    const tag = crypto.createHash("sha256").update(JSON.stringify([id, items.map(i => [i.kind, (i.session || i.native).id])])).digest("hex").slice(0, 16);
    let offset = 0;
    if (rawCursor) { const m = /^pa_([a-f0-9]{16})_(\d{1,8})$/.exec(rawCursor); if (!m) throw fail(400, "归档游标无效"); if (m[1] !== tag) throw fail(409, "归档列表已变化"); offset = Number(m[2]); }
    const observed = coverage(snapshot);
    return { project, items: items.slice(offset, offset + limit), nextCursor: offset + limit < items.length ? `pa_${tag}_${offset + limit}` : null, partial: observed.native !== "complete", coverage: observed };
  };
  relay.restoreProjectChat = async function restoreProjectChat(id, body) {
    const project = get(id); if (!object(body)) throw fail(400, "恢复字段无效");
    if (project.trashedAt || project.purgedAt) throw fail(409, "请先恢复项目");
    let sessions = [], nativeRestoredCount = 0, restoreNativeIds = [], expectedRevision = null;
    const originalNativeIds = { ...(project.nativeArchivedIds || {}) };
    if (body.kind === "mh" && Object.keys(body).every(k => ["kind", "sessionId"].includes(k))) {
      if (typeof body.sessionId !== "string" || !body.sessionId || body.sessionId.length > 160) throw fail(400, "会话标识无效");
      const s = Object.hasOwn(store.state.sessions, body.sessionId) && store.state.sessions[body.sessionId]; if (!s || !s.archived || !same(s.project, project.path)) throw fail(404, "归档会话不存在"); sessions = [s]; expectedRevision = s.rev;
      const snapshot = await sourceSnapshot(project);
      for (const entry of snapshot.items) if (hasMarker(project.nativeArchivedIds, entry.id) &&
        (relay.nativeLinkedSession(entry)?.id === s.id || s.relocatedHistories?.some(ref => ref.id === entry.id))) restoreNativeIds.push(entry.id);
    } else if (body.kind === "native" && Object.keys(body).every(k => ["kind", "nativeId"].includes(k))) {
      if (!hasMarker(originalNativeIds, body.nativeId)) throw fail(404, "归档原生会话不存在");
      const snapshot = await sourceSnapshot(project), entry = snapshot.items.find(e => e.id === body.nativeId);
      if (!entry || !hasMarker(project.nativeArchivedIds, entry.id)) throw fail(404, "归档原生会话不存在");
      const s = relay.nativeLinkedSession(entry); if (s) sessions = [s];
      restoreNativeIds = [entry.id];
    } else throw fail(400, "恢复字段无效");
    if (get(id) !== project || project.trashedAt || project.purgedAt || sessions.some(s => store.state.sessions[s.id] !== s || !same(s.project, project.path))
        || expectedRevision !== null && sessions[0].rev !== expectedRevision || restoreNativeIds.some(key => originalNativeIds[key] !== project.nativeArchivedIds?.[key])) throw fail(409, "项目或会话状态已变化");
    assertIdle(sessions); for (const key of restoreNativeIds) delete project.nativeArchivedIds[key]; nativeRestoredCount = restoreNativeIds.length;
    for (const s of sessions) { s.archived = false; touch(s); } save();
    return { project, ...(sessions[0] ? { session: sessions[0] } : {}), restoredSessionIds: sessions.map(s => s.id), nativeRestoredCount };
  };
  relay.listProjectTrash = () => ({ items: Object.values(store.state.projects).filter(p => p.trashedAt && !p.purgedAt).sort((a,b) => b.trashedAt.localeCompare(a.trashedAt)), settings: { ...store.state.settings.projectTrash }, cleanup: relay.projectTrashTimerStatus() });
  relay.patchProjectTrashSettings = body => {
    if (!object(body) || Object.keys(body).some(k => !["enabled", "retentionDays"].includes(k)) || "enabled" in body && typeof body.enabled !== "boolean" || "retentionDays" in body && (!Number.isInteger(body.retentionDays) || body.retentionDays < 1 || body.retentionDays > 3650)) throw fail(400, "回收站设置无效");
    store.state.settings.projectTrash = { ...store.state.settings.projectTrash, ...body }; save(); refreshTimer(); return { ...store.state.settings.projectTrash };
  };
  relay.sweepProjectTrash = async () => {
    const total = { scope: "project-session-content", clearedProjects: 0, deletedProjects: 0, deletedMhSessions: 0, nativeSessionsDeleted: 0, blockedProjects: [] };
    if (!store.state.settings.projectTrash.enabled || relay.closing) return total;
    const cutoff = Date.parse(now()) - store.state.settings.projectTrash.retentionDays * 86400000;
    for (const project of Object.values(store.state.projects)) {
      if (!project.trashedAt || project.purgedAt || !Number.isFinite(Date.parse(project.trashedAt)) || Date.parse(project.trashedAt) > cutoff) continue;
      try {
        const result = await relay.purgeTrashedProject(project.id, {});
        for (const key of ["clearedProjects", "deletedProjects", "deletedMhSessions", "nativeSessionsDeleted"]) total[key] += result[key];
      } catch (error) {
        if (error.statusCode !== 409) throw error;
        if (project.trash) project.trash.blockedReason = error.message;
        total.blockedProjects.push({ id: project.id, reason: error.message }); save();
      }
    }
    return total;
  };
  let timer = null, closed = false, sweeping = null;
  function refreshTimer() {
    if (timer) { clearInterval(timer); timer = null; }
    if (closed || options.timer === false || !store.state.settings.projectTrash.enabled) return;
    timer = setInterval(() => {
      if (sweeping) return;
      sweeping = relay.sweepProjectTrash().catch(error => { relay.projectTrashTimerError = { message: error.message, at: now() }; }).finally(() => { sweeping = null; });
    }, Math.max(20, Number(options.intervalMs) || 60000)); timer.unref?.();
  }
  const closeServices = relay.closeServices;
  relay.closeServices = async function closeProjectServices() { closed = true; if (timer) clearInterval(timer); timer = null; if (sweeping) await sweeping; await closeServices.call(relay); };
  relay.projectTrashTimerStatus = () => ({ enabled: Boolean(timer), closed, error: relay.projectTrashTimerError || null });
  relay.refreshProjectTrashTimer = refreshTimer;
  refreshTimer();
  relay.projectMenuActive = active;
}

module.exports = { attachProjectMenu, canonical, emptyBody };
