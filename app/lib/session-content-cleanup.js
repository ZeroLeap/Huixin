"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { writeJson } = require("../../probes/lib/files");
const { peekMessages } = require("./cold-sessions");
const { attachmentFilename } = require("./attachments");

const plans = new WeakMap();
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj || {}, key);
const ACTIVE = new Set(["queued", "running", "starting", "stopping", "initializing", "waiting", "waiting_approval", "waiting_input"]);
const HASH = /^[a-f0-9]{64}$/;

function fail(status, message) {
  const error = new Error(message);
  error.statusCode = status;
  return error;
}

function validId(id, prefix) {
  if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(id)
      || ["__proto__", "prototype", "constructor"].includes(id)
      || (prefix && (!id.startsWith(`${prefix}_`) || id.length <= prefix.length + 1))) throw fail(400, "清理记录 ID 无效");
  return id;
}

function inside(root, target) {
  const rel = path.relative(root, target);
  return !rel || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`));
}

function samePath(left, right) {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

// lstat every existing ancestor, including roots: a junction which points back
// inside the store is still rejected. Missing files/directories are retry-safe.
function inspect(abs, directory) {
  const parsed = path.parse(abs);
  let cursor = parsed.root;
  let missing = false;
  const parts = path.relative(parsed.root, abs).split(path.sep).filter(Boolean);
  let stat = null;
  for (const [index, part] of parts.entries()) {
    cursor = path.join(cursor, part);
    if (missing) continue;
    try { stat = fs.lstatSync(cursor); } catch (error) {
      if (error.code !== "ENOENT") throw error;
      missing = true; stat = null; continue;
    }
    if (stat.isSymbolicLink() || !samePath(fs.realpathSync.native(cursor), cursor)) {
      throw fail(400, "清理路径包含符号链接或重解析路径");
    }
    if ((index < parts.length - 1 || directory) && !stat.isDirectory()) throw fail(400, "清理父路径不是目录");
  }
  if (!missing && !directory && stat && !stat.isFile()) throw fail(400, "清理内容不是普通文件");
  return missing ? null : stat;
}

function storageRoots(relay) {
  const raw = relay && relay.store && relay.store.dataDir;
  if (typeof raw !== "string" || !path.isAbsolute(raw) || /[\0]/.test(raw) || /^[\\/]{2}/.test(raw)
      || process.platform === "win32" && raw.slice(path.parse(raw).root.length).includes(":")
      || raw.split(/[\\/]/).includes("..")) throw fail(400, "清理数据目录无效");
  const dataDir = path.resolve(raw);
  if (samePath(dataDir, path.parse(dataDir).root)) throw fail(400, "不能清理文件系统根目录");
  const files = path.join(dataDir, "files");
  const artifacts = path.join(dataDir, "artifacts");
  const panelPages = path.join(dataDir, "panel-pages");
  if (relay.files && relay.files.dir && !samePath(path.resolve(relay.files.dir), files)) throw fail(400, "附件目录与数据目录不一致");
  for (const session of Object.values(relay.store.state.sessions || {})) {
    if (!session || !session.project || !path.isAbsolute(session.project)) continue;
    const project = path.resolve(session.project);
    if (inside(files, project) || inside(artifacts, project) || inside(panelPages, project) || samePath(dataDir, project)) {
      throw fail(400, "清理存储目录与项目源码目录冲突");
    }
  }
  inspect(dataDir, true); inspect(files, true); inspect(artifacts, true);
  inspect(path.join(dataDir, "attachments.json"), false);
  return { dataDir, files, artifacts, panelPages };
}

function sessionScope(state, requested) {
  if (!Array.isArray(requested) || !requested.length) throw fail(400, "需要清理会话 ID");
  const ids = new Set(requested.map(id => validId(id)));
  const sessions = state.sessions || {};
  let changed = true;
  while (changed) {
    changed = false;
    for (const [id, session] of Object.entries(sessions)) {
      if (!session || !ids.has(session.parentSessionId)) continue;
      validId(id);
      if (session.id !== id) throw fail(400, "会话归属 ID 不一致");
      if (!ids.has(id)) { ids.add(id); changed = true; }
    }
  }
  // A cycle in a selected node's ancestry is also unsafe (including a cycle
  // crossing the requested root's parent boundary).
  for (const id of ids) {
    const visited = new Set();
    let cursor = id;
    while (hasOwn(sessions, cursor)) {
      if (visited.has(cursor)) throw fail(409, "会话父子关系存在循环");
      visited.add(cursor);
      const session = sessions[cursor];
      if (!session || session.id !== cursor) throw fail(400, "会话归属 ID 不一致");
      cursor = session.parentSessionId;
    }
  }
  return ids;
}

function busyPreflight(relay, ids) {
  const state = relay.store.state;
  for (const id of ids) {
    const session = state.sessions && state.sessions[id];
    if (session && (session.busy || session.stopState === "unconfirmed" || session.stopState === "stopping" || ACTIVE.has(session.status))) throw fail(409, "会话仍有活动任务或原生执行结束待核对");
    const job = typeof relay.getJob === "function" && relay.getJob(id);
    if (job || relay.jobs instanceof Map && relay.jobs.has(id) || relay.job && relay.job.sessionId === id) throw fail(409, "会话仍有运行任务");
    const runtime = relay.runtimes instanceof Map ? relay.runtimes.get(id) : relay.runtime && relay.runtime.sessionId === id ? relay.runtime : null;
    if (runtime && (runtime.initializing || ACTIVE.has(runtime.status))) throw fail(409, "会话运行时尚未空闲");
    for (const message of session && session.messages || []) {
      if (message && (["streaming", "stopping"].includes(message.status)
          || ["approvals", "userInputs", "interactionRequests"].some(key => (message[key] || []).some(item => item && item.status === "pending")))) {
        throw fail(409, "会话仍有等待中的交互");
      }
    }
    if (session && session.workflowId) {
      const owner = state.workflows && state.workflows[session.workflowId];
      if (owner && !ids.has(owner.sessionId)) throw fail(409, "会话仍被范围外工作流拥有");
    }
  }
  for (const task of Object.values(state.tasks || {})) {
    if (!task || !ids.has(task.sessionId)) continue;
    if (ACTIVE.has(task.status)) throw fail(409, "会话仍有运行或排队中的任务");
    const owner = task.workflowId && state.workflows && state.workflows[task.workflowId];
    if (owner && !ids.has(owner.sessionId)) throw fail(409, "会话任务属于范围外工作流");
  }
  for (const workflow of Object.values(state.workflows || {})) {
    if (!workflow) continue;
    if (!ids.has(workflow.sessionId)) {
      if ((workflow.steps || []).some(step => step && ids.has(step.sessionId))) throw fail(409, "会话仍被范围外工作流引用");
      continue;
    }
    if (ACTIVE.has(workflow.status) || (workflow.steps || []).some(step => step && ACTIVE.has(step.status))) throw fail(409, "会话工作流仍有活动步骤");
  }
}

function referencesForScope(state, ids, selected) {
  const attachmentIds = new Set();
  const artifactIds = new Set();
  const add = list => { for (const entry of list || []) if (typeof entry === "string") attachmentIds.add(entry); else if (entry && entry.id) attachmentIds.add(entry.id); };
  for (const [id, session] of Object.entries(state.sessions || {})) {
    if (!session || ids.has(id) !== selected) continue;
    add(session.draftAttachments);
    // Check shared references in retained histories without permanently
    // loading them. An unreadable body must still veto destructive cleanup.
    for (const message of peekMessages(session) || []) {
      if (!message) continue;
      add(message.attachments);
      for (const artId of message.artifacts || []) artifactIds.add(artId);
      for (const artId of message.artifactCapture && message.artifactCapture.ids || []) artifactIds.add(artId);
    }
  }
  for (const task of Object.values(state.tasks || {})) {
    if (!task || ids.has(task.sessionId) !== selected) continue;
    add(task.input && task.input.attachments); add(task.input && task.input.references);
    for (const artId of task.artifactIds || []) artifactIds.add(artId);
  }
  for (const workflow of Object.values(state.workflows || {})) {
    if (!workflow || ids.has(workflow.sessionId) !== selected) continue;
    add(workflow.attachments); add(workflow.references);
    const runs = [...(workflow.parallelRuns || []), workflow.reviewLoop && workflow.reviewLoop.attachmentRun].filter(Boolean);
    for (const run of runs) {
      add(run.fileIds);
      for (const copied of Object.values(run.attachmentsByStep || {})) {
        if (copied) { add(copied.ids); add(copied.references); }
      }
    }
  }
  return { attachmentIds, artifactIds };
}

function outsideCaptureMayBeActive(relay, ids) {
  // The artifact service's pendingBaselines map is private. A running outside
  // turn can pin a blob before its artifact record exists; fail closed until
  // that turn settles rather than unlinking a possibly shared baseline.
  const jobs = relay.jobs instanceof Map ? [...relay.jobs.entries()] : relay.job ? [[relay.job.sessionId, relay.job]] : [];
  if (jobs.some(([id, job]) => job && !ids.has(job.sessionId || id))) return true;
  if (relay.runtimes instanceof Map && [...relay.runtimes.entries()].some(([id, runtime]) => runtime && runtime.initializing && !ids.has(id))) return true;
  return Object.values(relay.store.state.sessions || {}).some(session => session && !ids.has(session.id) && (session.busy || session.stopState === "unconfirmed" || session.stopState === "stopping"))
    || Object.values(relay.store.state.tasks || {}).some(task => task && !ids.has(task.sessionId) && ACTIVE.has(task.status));
}

function planSessionContentCleanup(relay, sessionIds) {
  if (!relay || !relay.store || !relay.store.state) throw fail(400, "需要会话存储");
  const state = relay.store.state;
  const roots = storageRoots(relay);
  const ids = sessionScope(state, sessionIds);
  busyPreflight(relay, ids);
  const retained = referencesForScope(state, ids, false);
  const selected = referencesForScope(state, ids, true);
  // Shared resources keep their original owner metadata while that owner's
  // conversation is removed. On a later deletion, an actual selected
  // reference can claim an orphaned record for cleanup. A live outside owner
  // always wins; unreferenced/unrelated orphans are never swept here.
  const inScope = (record, id, references) => ids.has(record.sessionId)
    || !hasOwn(state.sessions, record.sessionId) && references.has(id);
  const attachmentIds = [], artifactIds = [], contentFiles = [];
  const shared = new Set();
  const addFile = abs => {
    const stat = inspect(abs, false);
    contentFiles.push({ path: abs, bytes: stat ? stat.size : 0 });
  };
  for (const sessionId of ids) {
    const page = path.join(roots.panelPages, sessionId + ".json");
    const stat = inspect(page, false);
    if (stat) contentFiles.push({ path: page, bytes: stat.size });
  }
  for (const [id, record] of Object.entries(relay.files && relay.files.index || {})) {
    if (!record || !inScope(record, id, selected.attachmentIds)) continue;
    validId(record.sessionId);
    validId(id, "a");
    if (record.id !== id) throw fail(400, "附件归属 ID 不一致");
    const abs = path.join(roots.files, attachmentFilename(id, record));
    const stat = inspect(abs, false);
    if (retained.attachmentIds.has(id)) { if (stat) shared.add(abs); continue; }
    attachmentIds.push(id); addFile(abs);
  }
  const deletedHashes = new Set(), retainedHashes = new Set();
  for (const [id, record] of Object.entries(state.artifacts || {})) {
    if (!record) continue;
    if (!inScope(record, id, selected.artifactIds)) {
      if (record.beforeBlob && HASH.test(record.beforeSha256 || "")) retainedHashes.add(record.beforeSha256);
      continue;
    }
    if (record.beforeBlob && !HASH.test(record.beforeSha256 || "")) throw fail(400, "产物基线内容哈希无效");
    validId(record.sessionId);
    validId(id, "art");
    if (record.id !== id) throw fail(400, "产物归属 ID 不一致");
    // rec.path / absoluteSource / sourcePath are project files, never deletion targets.
    const abs = path.join(roots.artifacts, id);
    const stat = inspect(abs, false);
    if (retained.artifactIds.has(id)) {
      if (stat) shared.add(abs);
      if (record.beforeBlob) retainedHashes.add(record.beforeSha256);
      continue;
    }
    artifactIds.push(id); addFile(abs);
    if (record.beforeBlob) deletedHashes.add(record.beforeSha256);
  }
  for (const hash of deletedHashes) {
    const abs = path.join(roots.artifacts, "blobs", hash.slice(0, 2), hash);
    const stat = inspect(abs, false);
    if (retainedHashes.has(hash)) { if (stat) shared.add(abs); }
    else {
      if (outsideCaptureMayBeActive(relay, ids)) throw fail(409, "其他会话仍可能引用待清理的产物基线，请稍后重试");
      addFile(abs);
    }
  }
  const plan = Object.freeze({
    sessionIds: Object.freeze([...ids]),
    removedSessionIds: Object.freeze([...ids].filter(id => hasOwn(state.sessions, id))),
    attachmentIds: Object.freeze(attachmentIds), artifactIds: Object.freeze(artifactIds),
    files: Object.freeze(contentFiles.map(item => Object.freeze(item))),
    sharedFilesRetained: shared.size,
  });
  const signature = JSON.stringify({ roots, ids: [...ids], attachmentIds, artifactIds, files: contentFiles.map(item => item.path), shared: [...shared] });
  plans.set(plan, { relay, roots, requested: sessionIds.slice(), signature });
  return plan;
}

function saveIndexAtomically(dataDir, index) {
  const target = path.join(dataDir, "attachments.json");
  const temp = path.join(dataDir, `.attachments-cleanup-${crypto.randomBytes(12).toString("hex")}.tmp`);
  // Reserve exclusively, then use the project's JSON formatter and rename.
  const fd = fs.openSync(temp, "wx"); fs.closeSync(fd);
  try {
    writeJson(temp, index);
    inspect(target, false);
    fs.renameSync(temp, target);
  } finally {
    try { fs.unlinkSync(temp); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

function executeSessionContentCleanup(relay, plan) {
  const privatePlan = plans.get(plan);
  if (!privatePlan || privatePlan.relay !== relay) throw fail(400, "清理计划无效");
  const current = planSessionContentCleanup(relay, privatePlan.requested);
  if (plans.get(current).signature !== privatePlan.signature) throw fail(409, "清理范围发生变化，请重试");
  let filesDeleted = 0, bytesDeleted = 0;
  // A failed unlink leaves every metadata entry intact. Already deleted files
  // are ENOENT on retry, so callers can safely repeat with a fresh plan.
  for (const file of current.files) {
    const stat = inspect(file.path, false);
    if (!stat) continue;
    try { fs.unlinkSync(file.path); } catch (error) { if (error.code === "ENOENT") continue; throw error; }
    filesDeleted += 1; bytesDeleted += stat.size;
  }
  if (current.attachmentIds.length) {
    const index = { ...relay.files.index };
    for (const id of current.attachmentIds) delete index[id];
    saveIndexAtomically(privatePlan.roots.dataDir, index);
    relay.files.index = index;
  }
  const state = relay.store.state;
  const ids = new Set(current.sessionIds);
  for (const id of current.sessionIds) {
    delete state.sessions[id];
    if (state.ui && state.ui.seen) delete state.ui.seen[id];
  }
  state.order = (state.order || []).filter(id => !ids.has(id));
  for (const field of ["tasks", "workflows"]) for (const [id, record] of Object.entries(state[field] || {})) {
    if (record && ids.has(record.sessionId)) delete state[field][id];
  }
  for (const id of current.artifactIds) delete state.artifacts[id];
  return { removedSessionIds: current.removedSessionIds.slice(), filesDeleted, bytesDeleted, sharedFilesRetained: current.sharedFilesRetained };
}

module.exports = { planSessionContentCleanup, executeSessionContentCleanup };
