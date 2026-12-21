"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { sha256Buffer } = require("../../probes/lib/files");
const { newId, touchSession } = require("./store");
const { normalizeProjectPath } = require("./tasks");
const { createRevertJournal } = require("./revert-journal");

const ACTIVE = new Set(["queued", "running", "stopping"]);
const HASH_RE = /^[a-f0-9]{64}$/;

function fail(status, message, conflicts) {
  const err = new Error(message);
  err.statusCode = status;
  if (conflicts) err.conflicts = conflicts;
  return err;
}

function samePath(left, right) {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function createRevertService(relay, artifacts, options) {
  const opts = options || {};
  const store = relay.store;
  const now = typeof opts.now === "function" ? opts.now : (typeof relay.now === "function" ? () => relay.now() : Date.now);
  const journal = createRevertJournal(store.dataDir);

  function recoveryForProject(project) {
    const target = normalizeProjectPath(project);
    const items = typeof journal.listForProject === "function" ? journal.listForProject(project) : journal.list();
    const found = items.find(item => item.record.phase !== "committed" && normalizeProjectPath(item.record.project) === target);
    return found ? { code: "REVERT_RECOVERY_REQUIRED", recoveryId: found.record.recoveryId, revision: found.revision,
      taskId: found.record.taskId, sessionId: found.record.sessionId, project: found.record.project, phase: found.record.phase } : null;
  }
  function assertProjectAvailable(project) {
    const pending = recoveryForProject(project);
    if (!pending) return;
    throw Object.assign(fail(409, "这个项目有未核对的撤销恢复记录，请先核对后再修改文件"), pending);
  }
  relay.revertRecoveryForProject = recoveryForProject;
  relay.assertRevertProjectAvailable = assertProjectAvailable;

  function getTask(id) {
    const task = (store.state.tasks || {})[id];
    if (!task) throw fail(404, "任务不存在");
    const session = (store.state.sessions || {})[task.sessionId];
    if (!session) throw fail(404, "任务所属会话不存在");
    return { task, session };
  }

  function sessionBusy(session) {
    if (session.busy || ["unconfirmed", "stopping"].includes(session.stopState)) return true;
    if (typeof relay.getJob === "function" && relay.getJob(session.id)) return true;
    if (relay.jobs instanceof Map && relay.jobs.has(session.id)) return true;
    if (relay.job && (relay.job.sessionId === session.id || (relay.job.session && relay.job.session.id === session.id))) return true;
    const project = normalizeProjectPath(session.project);
    for (const other of Object.values(store.state.sessions || {})) {
      if (!other || other.id === session.id || !["unconfirmed", "stopping"].includes(other.stopState)) continue;
      const last = [...(other.messages || [])].reverse().find(message => message?.role === "agent" && message.executionEnded !== true && message.nativeRun);
      const frozen = last?.nativeRun || [...Object.values(store.state.tasks || {})].reverse().find(task => task?.sessionId === other.id && task.executionEnded !== true && task.nativeId)?.input || {};
      const mode = frozen.executionMode || other.executionMode || "native";
      if (mode !== "read-only" && project && normalizeProjectPath(frozen.project || other.project) === project) return true;
    }
    const jobs = relay.jobs instanceof Map ? [...relay.jobs.values()] : (relay.job ? [relay.job] : []);
    for (const job of jobs) {
      if (!job) continue;
      const other = (store.state.sessions || {})[job.sessionId];
      const mode = job.executionMode || (other && other.executionMode);
      if (mode !== "read-only" && project && normalizeProjectPath(job.project || (other && other.project)) === project) return true;
    }
    for (const task of Object.values(store.state.tasks || {})) {
      if (!task || !["running", "stopping"].includes(task.status) || task.sessionId === session.id) continue;
      const other = (store.state.sessions || {})[task.sessionId];
      const mode = task.input && task.input.executionMode || (other && other.executionMode);
      if (other && mode !== "read-only" && project && normalizeProjectPath(other.project) === project) return true;
    }
    return Object.values(store.state.tasks || {}).some((task) => task && task.sessionId === session.id && ACTIVE.has(task.status));
  }

  function recordsFor(task) {
    return Object.values(store.state.artifacts || {}).filter((rec) => rec && rec.taskId === task.id && rec.sessionId === task.sessionId);
  }

  function checkCurrent(session, rec) {
    const checked = artifacts.inspectProjectPath(session.project, rec.relPath);
    if (!checked.ok) return { conflict: true, unsafe: true, note: checked.note };
    if (rec.path && (!path.isAbsolute(rec.path) || !samePath(rec.path, checked.abs))) {
      return { conflict: true, unsafe: true, note: "产物路径与当前项目不一致" };
    }
    if (rec.action === "deleted") {
      return checked.exists
        ? { conflict: true, note: "这一轮删除的路径后来又被创建，请先处理该文件" }
        : { conflict: false, checked };
    }
    if (rec.action !== "added" && rec.action !== "modified") return { conflict: true, note: "不支持这种文件变更" };
    if (!HASH_RE.test(String(rec.afterSha256 || ""))) return { conflict: true, note: "没有改动后哈希，无法检查冲突" };
    if (!checked.exists || !checked.stat.isFile()) return { conflict: true, note: "文件后来被删除或替换，请先处理该路径" };
    try {
      const current = artifacts.readProjectBytes(session.project, rec.relPath, artifacts.maxHashBytes);
      if (sha256Buffer(current) !== rec.afterSha256) return { conflict: true, note: "文件在这一轮之后又被修改，请先处理该文件" };
      return { conflict: false, checked };
    } catch (err) {
      return { conflict: true, note: err.message || "无法检查当前文件" };
    }
  }

  function inspect(task, session) {
    relay.assertSessionProjectReady?.(session);
    const records = recordsFor(task);
    const files = [];
    const candidates = [];
    const checkedBlobs = new Set();
    const seenPaths = new Map();
    for (const rec of records) {
      const file = { relPath: rec.relPath, action: rec.action, revertable: rec.revertable === true, conflict: false, note: rec.revertNote || "" };
      files.push(file);
      if (!file.revertable) {
        file.note = file.note || "旧产物没有保存撤销基线";
        continue;
      }
      const current = session.projectRelocationSeq && (task.bindingSwitchSeq || 0) < session.projectRelocationSeq
        ? { conflict: true, unsafe: true, note: "此改动属于重新关联前的工作目录" }
        : checkCurrent(session, rec);
      if (current.conflict) {
        file.conflict = true;
        file.note = current.note;
        if (current.unsafe) file.revertable = false;
        continue;
      }
      const normalized = process.platform === "win32" ? current.checked.abs.toLowerCase() : current.checked.abs;
      const duplicate = seenPaths.get(normalized);
      if (duplicate) {
        duplicate.conflict = true;
        duplicate.note = "同一轮有重复的文件路径，无法安全撤销";
        file.conflict = true;
        file.note = duplicate.note;
        continue;
      }
      seenPaths.set(normalized, file);
      if (rec.action !== "added") {
        if (!rec.beforeBlob || !HASH_RE.test(String(rec.beforeSha256 || ""))) {
          file.revertable = false;
          file.note = "没有保存改动前内容";
          continue;
        }
        try {
          if (!checkedBlobs.has(rec.beforeSha256)) artifacts.readBlob(rec.beforeSha256);
          checkedBlobs.add(rec.beforeSha256);
        } catch (err) {
          file.revertable = false;
          file.note = `改动前内容缺失或损坏：${err.code || err.message || "err"}`;
          continue;
        }
      }
      candidates.push({ rec, file, checked: current.checked });
    }
    const busy = sessionBusy(session) || Boolean(recoveryForProject(session.project));
    return {
      taskId: task.id,
      files,
      canRevert: !task.revertedAt && !busy && candidates.length > 0 && !files.some((file) => file.conflict),
      busy,
      candidates,
    };
  }

  function previewRevert(taskId) {
    const { task, session } = getTask(taskId);
    const preview = inspect(task, session);
    return { taskId: preview.taskId, files: preview.files, canRevert: preview.canRevert };
  }

  function createParents(project, relPath, createdDirs) {
    const parts = relPath.replace(/\\/g, "/").split("/");
    for (let i = 1; i < parts.length; i += 1) {
      const checked = artifacts.inspectProjectPath(project, parts.slice(0, i).join("/"));
      if (!checked.ok) throw fail(409, checked.note, [relPath]);
      if (checked.exists) {
        if (!checked.stat.isDirectory()) throw fail(409, "父路径不是目录", [relPath]);
      } else {
        fs.mkdirSync(checked.abs);
        createdDirs.push(checked.abs);
      }
    }
  }

  const snapshotFields = (object, keys) => Object.fromEntries(keys.map(key => [key, { exists: Object.prototype.hasOwnProperty.call(object, key) && object[key] !== undefined, ...(Object.prototype.hasOwnProperty.call(object, key) && object[key] !== undefined ? { value: object[key] } : {}) }]));
  const restoreFields = (object, fields) => { for (const [key, field] of Object.entries(fields)) { if (field.exists) object[key] = field.value; else delete object[key]; } };
  function snapshotMetadata(task, session) { return { task: snapshotFields(task, ["revertedAt"]), session: snapshotFields(session, ["rev", "updatedAt", "lastActivityAt"]) }; }
  function persist() { if (typeof relay.saveNow === "function") relay.saveNow(); else store.save(); }
  function mark(record, revision, phase) {
    try { return journal.write({ ...record, phase }, revision); }
    catch (_) { return { ...journal.read(record.recoveryId), warning: "恢复记录阶段未能更新，原始恢复依据仍保留" }; }
  }
  function recoveryFailure(record, revision, message, files) {
    return Object.assign(fail(500, message), { code: "REVERT_PERSISTENCE_UNCONFIRMED", recoveryId: record.recoveryId,
      revision, taskId: record.taskId, sessionId: record.sessionId, project: record.project, recoveryFiles: files });
  }

  function revert(taskId) {
    const { task, session } = getTask(taskId);
    if (task.revertedAt) throw fail(409, "这一轮已经撤销过");
    assertProjectAvailable(session.project);
    store.assertWritable?.();
    if (sessionBusy(session)) throw fail(409, "请先等当前任务结束");
    const checked = inspect(task, session);
    const conflicts = checked.files.filter((file) => file.conflict).map((file) => file.relPath);
    if (conflicts.length) throw fail(409, "文件在这一轮之后发生变化，请先处理冲突", [...new Set(conflicts)]);
    if (!checked.canRevert) throw fail(409, "这一轮没有可以安全撤销的文件");

    // All paths, current hashes, and before-content hashes are checked before
    // creating parents or staging any bytes. No model/CLI call is involved.
    const temporaryFiles = [];
    const plans = checked.candidates.map((item) => ({ ...item, stage: null, backup: null, applied: false }));
    const createdDirs = [];
    const retainedBackups = new Set();
    const retainJournalFiles = () => { for (const item of plans) for (const temporary of [item.stage, item.backup].filter(Boolean)) retainedBackups.add(temporary.abs); };
    let committed = false;
    let journalEntry = null, persistenceAttempted = false, cleanupWarning = null;
    const oldMeta = snapshotMetadata(task, session), oldMessages = session.messages;
    const createdAt = new Date(now()).toISOString();
    let systemMessage, resultFiles, skipped;
    function writeTemporary(item, purpose, buf) {
      const target = artifacts.inspectProjectPath(session.project, item.rec.relPath);
      if (!target.ok) throw fail(409, target.note, [item.rec.relPath]);
      const temp = path.join(path.dirname(target.abs), `.relay-revert-${purpose}-${crypto.randomBytes(12).toString("hex")}.tmp`);
      const rel = path.relative(session.project, temp).split(path.sep).join("/");
      const safeTemp = artifacts.inspectProjectPath(session.project, rel);
      if (!safeTemp.ok || safeTemp.exists) throw fail(409, "撤销临时路径无法验证", [item.rec.relPath]);
      fs.writeFileSync(temp, buf, { flag: "wx" });
      const temporary = { abs: temp, rel, hash: sha256Buffer(buf) };
      temporaryFiles.push(temporary);
      const descriptor = fs.openSync(temp, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0));
      try {
        const stat = fs.fstatSync(descriptor), current = fs.lstatSync(temp);
        if (!stat.isFile() || stat.nlink !== 1 || current.isSymbolicLink() || current.ino !== stat.ino || current.dev !== stat.dev) throw fail(409, "撤销临时文件身份发生变化");
        if (item.checked.exists && item.checked.stat) fs.fchmodSync(descriptor, item.checked.stat.mode & 0o777);
        fs.fsyncSync(descriptor);
      } finally { fs.closeSync(descriptor); }
      return temporary;
    }
    function checkedTemporary(temporary, relPath) {
      const entry = artifacts.inspectProjectPath(session.project, temporary.rel);
      if (!entry.ok || !entry.exists || !entry.stat.isFile()
        || sha256Buffer(artifacts.readProjectBytes(session.project, temporary.rel, artifacts.maxHashBytes)) !== temporary.hash) {
        throw fail(409, "撤销临时文件发生变化", [relPath]);
      }
      return entry;
    }
    try {
      for (const item of plans) {
        if (item.rec.action !== "added") {
          createParents(session.project, item.rec.relPath, createdDirs);
          item.stage = writeTemporary(item, "restore", artifacts.readBlob(item.rec.beforeSha256));
        }
        if (item.rec.action !== "deleted") {
          const current = artifacts.readProjectBytes(session.project, item.rec.relPath, artifacts.maxHashBytes);
          if (sha256Buffer(current) !== item.rec.afterSha256) throw fail(409, "文件在撤销前发生变化，请重新预览", [item.rec.relPath]);
          item.backup = writeTemporary(item, "backup", current);
        }
      }
      const lateConflicts = plans.filter((item) => checkCurrent(session, item.rec).conflict).map((item) => item.rec.relPath);
      if (lateConflicts.length) throw fail(409, "文件在撤销前发生变化，请重新预览", lateConflicts);
      resultFiles = checked.files.map(file => ({ ...file, reverted: plans.some(item => item.file === file) }));
      skipped = resultFiles.filter(file => !file.reverted).map(file => ({ relPath: file.relPath, note: file.note || "不能安全撤销" }));
      systemMessage = { id: newId("m"), role: "system", kind: "revert", taskId: task.id, files: resultFiles, createdAt,
        text: `已撤销这一轮的 ${plans.length} 个文件改动${skipped.length ? `；${skipped.length} 个文件未撤销，详见文件列表` : ""}。` };
      journalEntry = journal.write({ version: 1, recoveryId: journal.newId(session.project), phase: "prepared", taskId: task.id, sessionId: session.id,
        project: session.project, createdAt, oldMeta, message: systemMessage,
        entries: plans.map(item => ({ relPath: item.rec.relPath, action: item.rec.action, beforeSha256: item.rec.beforeSha256,
          afterSha256: item.rec.afterSha256, mode: item.checked.stat ? item.checked.stat.mode & 0o777 : null,
          stage: item.stage && { rel: item.stage.rel, hash: item.stage.hash }, backup: item.backup && { rel: item.backup.rel, hash: item.backup.hash } })) });
      for (const item of plans) {
        const current = checkCurrent(session, item.rec);
        if (current.conflict) throw fail(409, current.note, [item.rec.relPath]);
        const target = artifacts.inspectProjectPath(session.project, item.rec.relPath);
        if (!target.ok) throw fail(409, target.note, [item.rec.relPath]);
        if (item.rec.action === "added") {
          checkedTemporary(item.backup, item.rec.relPath);
          fs.unlinkSync(target.abs);
        } else {
          const temp = checkedTemporary(item.stage, item.rec.relPath);
          fs.renameSync(temp.abs, target.abs);
        }
        item.applied = true;
        item.file.reverted = true;
        item.file.note = "";
      }
      if (!Array.isArray(session.messages)) session.messages = [];
      session.messages.push(systemMessage);
      task.revertedAt = createdAt;
      if (typeof relay.touchSession === "function") relay.touchSession(session, { now: createdAt, activity: true });
      else touchSession(session, { now: createdAt, activity: true });
      persistenceAttempted = true;
      persist();
      committed = true;
      try {
        const recorded = mark({ ...journalEntry.record, resolvedAction: "commit" }, journalEntry.revision, "committed");
        journalEntry = recorded;
        if (recorded.warning) cleanupWarning = recorded.warning;
      } catch (_) { cleanupWarning = "撤销与状态已保存，但恢复记录无法核对；备份已保留"; }
      if (cleanupWarning) retainJournalFiles();
    } catch (err) {
      if (systemMessage && Array.isArray(session.messages)) session.messages = session.messages.filter(message => message.id !== systemMessage.id);
      if (!Array.isArray(oldMessages)) session.messages = oldMessages;
      restoreFields(task, oldMeta.task); restoreFields(session, oldMeta.session);
      const recoveryFiles = [];
      const restoreBackup = (item, target) => {
        const backup = checkedTemporary(item.backup, item.rec.relPath);
        if (!journalEntry) { fs.renameSync(backup.abs, target.abs); return; }
        // A persistence failure must not consume the only pre-revert backup.
        const copy = writeTemporary(item, "compensate", artifacts.readProjectBytes(session.project, item.backup.rel, artifacts.maxHashBytes));
        checkedTemporary(copy, item.rec.relPath);
        fs.renameSync(copy.abs, target.abs);
      };
      for (const item of [...plans].reverse()) {
        if (!item.applied) continue;
        try {
          const target = artifacts.inspectProjectPath(session.project, item.rec.relPath);
          if (!target.ok) throw fail(409, target.note);
          if (item.rec.action === "added") {
            if (target.exists) throw fail(409, "回滚路径后来又被创建，保留恢复备份");
            restoreBackup(item, target);
          } else {
            if (!target.exists || !target.stat.isFile()
              || sha256Buffer(artifacts.readProjectBytes(session.project, item.rec.relPath, artifacts.maxHashBytes)) !== item.rec.beforeSha256) {
              throw fail(409, "回滚文件后来又被修改，保留恢复备份");
            }
            if (item.rec.action === "deleted") fs.unlinkSync(target.abs);
            else {
              restoreBackup(item, target);
            }
          }
          item.applied = false;
        } catch (rollbackError) {
          if (item.backup) retainedBackups.add(item.backup.abs);
          recoveryFiles.push({ relPath: item.rec.relPath, backup: item.backup && item.backup.rel || null, note: rollbackError.message || "恢复失败" });
        }
      }
      if (journalEntry && (persistenceAttempted || recoveryFiles.length)) {
        retainJournalFiles();
        const recorded = mark(journalEntry.record, journalEntry.revision, "recovery-required");
        throw recoveryFailure(recorded.record, recorded.revision,
          recoveryFiles.length ? "撤销未完成，部分文件无法自动恢复；已保留恢复记录与备份，请先核对"
            : "撤销记录保存失败，文件和内存已恢复撤销前状态；持久化结果待核对，恢复备份已保留，不会自动重试",
          recoveryFiles.length ? recoveryFiles : plans.map(item => ({ relPath: item.rec.relPath, backup: item.backup?.rel || null, note: "文件已补偿，持久化记录需显式核对" })));
      }
      if (journalEntry) {
        try { journal.remove(journalEntry.record.recoveryId, journalEntry.revision); }
        catch (_) { retainJournalFiles();
          throw recoveryFailure(journalEntry.record, journalEntry.revision, "文件已恢复，但撤销恢复记录未能清理，请先核对后再修改项目", []); }
      }
      if (recoveryFiles.length) {
        const failure = fail(500, "撤销未完成，部分文件无法自动恢复；已保留恢复备份，请先处理文件占用或写入权限");
        failure.recoveryFiles = recoveryFiles;
        throw failure;
      }
      if (err.statusCode === 409) throw err;
      throw fail(500, `撤销失败，已恢复撤销前状态：${err.code || "文件操作失败"}。请检查文件占用和写入权限后重试`);
    } finally {
      for (const temporary of temporaryFiles) {
        if (retainedBackups.has(temporary.abs)) continue;
        const checkedTemp = artifacts.inspectProjectPath(session.project, temporary.rel);
        if (!checkedTemp.ok || checkedTemp.exists && !checkedTemp.stat.isFile()) {
          if (committed) cleanupWarning = cleanupWarning || "撤销已保存，部分恢复备份的清理状态未确认";
          continue;
        }
        if (!checkedTemp.exists) continue;
        try { fs.unlinkSync(checkedTemp.abs); } catch (_) { if (committed) cleanupWarning = cleanupWarning || "撤销已保存，部分恢复备份尚未能清理"; }
      }
      if (!committed && !plans.some((item) => item.applied)) {
        for (const dir of createdDirs.reverse()) {
          const rel = path.relative(session.project, dir).split(path.sep).join("/");
          const checkedDir = artifacts.inspectProjectPath(session.project, rel);
          if (!checkedDir.ok || !checkedDir.exists || !checkedDir.stat.isDirectory()) continue;
          try { fs.rmdirSync(dir); } catch (_) {}
        }
      }
    }

    if (journalEntry && !cleanupWarning) {
      try { journal.remove(journalEntry.record.recoveryId, journalEntry.revision); }
      catch (_) { cleanupWarning = "撤销已持久化；恢复记录清理未完成"; }
    }
    const files = resultFiles;
    if (typeof relay.emitSession === "function") relay.emitSession(session);
    if (typeof relay.emitSessionEvent === "function") relay.emitSessionEvent(session.id, "revert", { taskId: task.id, revertedAt: createdAt, files });
    if (typeof relay.emitTask === "function") relay.emitTask(task);
    return { taskId: task.id, revertedAt: createdAt, files, skipped, systemMessage, ...(cleanupWarning ? { warning: cleanupWarning } : {}) };
  }

  function currentRecoveryState(record, entry, budget) {
    try {
    const checked = artifacts.inspectProjectPath(record.project, entry.relPath);
    if (!checked.ok || checked.exists && !checked.stat.isFile()) return "conflict";
    if (budget && checked.exists) {
      if (++budget.files > budget.maxFiles || budget.bytes + checked.stat.size > budget.maxBytes) { budget.truncated = true; return "unavailable"; }
      budget.bytes += checked.stat.size;
    }
    const current = checked.exists ? sha256Buffer(artifacts.readProjectBytes(record.project, entry.relPath, artifacts.maxHashBytes)) : null;
    const original = entry.action === "deleted" ? null : entry.afterSha256;
    const reverted = entry.action === "added" ? null : entry.beforeSha256;
    return current === original ? "original" : current === reverted ? "reverted" : "conflict";
    } catch (_) { return "unavailable"; }
  }
  function getRecoveries(options) {
    const budget = { files: 0, bytes: 0, maxFiles: 64, maxBytes: 16 * 1024 * 1024, truncated: false };
    const inspected = typeof journal.inspect === "function" ? journal.inspect() : { valid: journal.list(), corrupt: [] };
    const recoveries = inspected.valid.map(({ record, revision }) => {
      let files;
      try { files = record.entries.map(entry => ({ relPath: entry.relPath, action: entry.action, state: currentRecoveryState(record, entry, budget) })); }
      catch (_) { files = record.entries.map(entry => ({ relPath: entry.relPath, action: entry.action, state: "unavailable" })); }
      return { recoveryId: record.recoveryId, revision, taskId: record.taskId, sessionId: record.sessionId, project: record.project,
        phase: record.phase, createdAt: record.createdAt, files, requiresConfirmation: true, resolvedAction: record.resolvedAction || null,
        availableActions: record.phase === "committed" ? [record.resolvedAction || "commit"] : files.every(file => file.state === "reverted") ? ["rollback", "commit"] : ["rollback"] };
    });
    const corrupt = inspected.corrupt.map(item => ({
      recoveryId: item.id,
      projectTag: item.projectTag || null,
      ownerScope: item.projectTag ? "project_tagged" : "unknown_legacy",
      status: "corrupt",
      code: "REVERT_JOURNAL_UNAVAILABLE",
      message: "撤销恢复清单已损坏或不可核对，受影响项目已保持写保护",
    }));
    if (corrupt.length > 0 && options?.includeCorrupt !== true) {
      throw Object.assign(new Error("撤销恢复记录不可用，请先核对本机存储状态"), {
        statusCode: 503,
        code: "REVERT_JOURNAL_UNAVAILABLE",
        recoveries,
        corrupt,
        inspectionTruncated: budget.truncated,
      });
    }
    return { recoveries, ...(corrupt.length ? { corrupt } : {}), inspectionTruncated: budget.truncated };
  }
  function checkedRecoveryBackup(record, entry) {
    if (!entry.backup) throw fail(409, "恢复备份不可用，请保留现场人工核对");
    const checked = artifacts.inspectProjectPath(record.project, entry.backup.rel);
    if (!checked.ok || !checked.exists || !checked.stat.isFile()) throw fail(409, "恢复备份不可用，请保留现场人工核对");
    const bytes = artifacts.readProjectBytes(record.project, entry.backup.rel, artifacts.maxHashBytes);
    if (sha256Buffer(bytes) !== entry.backup.hash || entry.backup.hash !== entry.afterSha256) throw fail(409, "恢复备份已变化，请保留现场人工核对");
    return bytes;
  }
  function cleanupRecovery(handle) {
    const { record } = handle; let complete = true;
    for (const entry of record.entries) for (const temporary of [entry.backup, entry.stage].filter(Boolean)) {
      const checked = artifacts.inspectProjectPath(record.project, temporary.rel);
      if (!checked.ok) { complete = false; continue; }
      if (!checked.exists) continue;
      try {
        if (!checked.stat.isFile() || sha256Buffer(artifacts.readProjectBytes(record.project, temporary.rel, artifacts.maxHashBytes)) !== temporary.hash) { complete = false; continue; }
        fs.unlinkSync(checked.abs);
      } catch (_) { complete = false; }
    }
    if (complete) journal.remove(record.recoveryId, handle.revision);
    return complete;
  }
  function restoreRecoveredMetadata(task, session, record) {
    if (task.revertedAt && task.revertedAt !== record.createdAt) throw fail(409, "任务已有另一份撤销记录，不能覆盖");
    if (Array.isArray(session.messages)) session.messages = session.messages.filter(message => message.id !== record.message.id);
    restoreFields(task, record.oldMeta.task);
    // Keep unrelated metadata revisions monotonic if the user edited the session
    // after the interruption. Only the transaction's exact activity stamp resets.
    for (const key of ["updatedAt", "lastActivityAt"]) if (session[key] === record.createdAt) restoreFields(session, { [key]: record.oldMeta.session[key] });
    const prior = record.oldMeta.session.rev;
    if (session.rev === (prior.exists ? prior.value : 0) + 1 || session.rev === prior.value) restoreFields(session, { rev: prior });
  }
  function persistResolved() {
    const health = store.persistenceHealth?.();
    if (health && health.status === "failed") {
      if (typeof store.retrySave !== "function") throw fail(503, "存储尚未恢复，请先修复持久化问题");
      store.retrySave(); // Only after explicit user-confirmed recovery, never in catch.
    } else { store.assertWritable?.(); persist(); }
  }
  function resolveRecovery(taskId, body) {
    if (!body || Object.keys(body).some(key => !["recoveryId", "revision", "action", "confirmedByUser"].includes(key)) || body.confirmedByUser !== true
        || !["rollback", "commit"].includes(body.action) || typeof body.recoveryId !== "string" || typeof body.revision !== "string") throw fail(400, "恢复需要明确核对动作、恢复编号与版本，以及用户确认");
    const handle = journal.read(body.recoveryId), record = handle.record;
    if (handle.revision !== body.revision) throw fail(409, "恢复记录已变化，请重新核对");
    const task = store.state.tasks?.[taskId], session = store.state.sessions?.[record.sessionId];
    if (record.taskId !== taskId || task && (task.id !== taskId || task.sessionId !== record.sessionId)
      || session && (session.id !== record.sessionId || normalizeProjectPath(record.project) !== normalizeProjectPath(session.project))) {
      throw fail(409, "恢复记录与任务或项目归属不一致");
    }
    if (!task || !session) {
      // Deleted owners cannot authorize file restoration or metadata changes. Only a
      // committed, project-tagged journal may finish its own pending cleanup.
      if (record.phase !== "committed") throw fail(404, "恢复记录原任务或会话不存在");
      if (journal.parseProjectTag(record.recoveryId) !== journal.projectTag(record.project)
        || record.entries.some(entry => entry.backup && entry.backup.hash !== entry.afterSha256
          || entry.stage && entry.stage.hash !== entry.beforeSha256)) {
        throw fail(409, "无法核对已完成记录的项目或备份归属，请保留现场");
      }
    }
    if (sessionBusy(session || { id: record.sessionId, project: record.project })) throw fail(409, "请先确认当前项目执行已结束，再恢复撤销记录");
    const budget = { files: 0, bytes: 0, maxFiles: 2000, maxBytes: 128 * 1024 * 1024, truncated: false };
    const states = record.entries.map(entry => currentRecoveryState(record, entry, budget));
    if (record.phase === "committed") {
      const action = record.resolvedAction || "commit";
      if (body.action !== action) throw fail(409, "这次恢复已经持久化，只能按原核对动作完成备份清理");
      const expected = action === "rollback" ? "original" : "reverted";
      const cleaned = cleanupRecovery(handle);
      return { resolved: true, action, taskId, recoveryId: record.recoveryId, cleanupOnly: true,
        ...(states.some(state => state !== expected) ? { filesChangedSinceResolution: true } : {}),
        ...(cleaned ? {} : { warning: "状态已经持久化，部分恢复备份仍未能清理" }) };
    }
    if (states.some(state => state === "conflict" || state === "unavailable")) throw fail(409, "部分文件已被另外修改或无法核对，不能覆盖，请保留恢复备份人工核对");
    if (body.action === "commit" && states.some(state => state !== "reverted")) throw fail(409, "文件尚未全部处于撤销后状态；请完成回滚核对后重新撤销，不会自动重复文件操作");
    const metadataBefore = snapshotMetadata(task, session), messagesBefore = Array.isArray(session.messages) ? session.messages.slice() : session.messages;
    try {
      if (body.action === "rollback") {
        // Validate every required backup before the first file mutation.
        const bytes = record.entries.map((entry, index) => states[index] === "reverted" && entry.action !== "deleted" ? checkedRecoveryBackup(record, entry) : null);
        for (let index = 0; index < record.entries.length; index++) {
          const entry = record.entries[index]; if (states[index] === "original") continue;
          if (currentRecoveryState(record, entry) !== "reverted") throw fail(409, "文件在恢复前发生变化，请重新核对");
          const target = artifacts.inspectProjectPath(record.project, entry.relPath);
          if (!target.ok) throw fail(409, "恢复目标不再安全，请保留现场");
          if (entry.action === "deleted") { fs.unlinkSync(target.abs); continue; }
          const staged = path.join(path.dirname(target.abs), ".relay-revert-recovery-" + crypto.randomBytes(12).toString("hex") + ".tmp");
          const rel = path.relative(record.project, staged).split(path.sep).join("/");
          const check = artifacts.inspectProjectPath(record.project, rel); if (!check.ok || check.exists) throw fail(409, "恢复临时路径无法验证");
          fs.writeFileSync(staged, bytes[index], { flag: "wx", mode: 0o600 });
          try {
            const descriptor = fs.openSync(staged, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0));
            try {
              const stat = fs.fstatSync(descriptor);
              if (!stat.isFile() || stat.nlink !== 1) throw fail(409, "恢复临时文件身份发生变化");
              if (Number.isInteger(entry.mode)) fs.fchmodSync(descriptor, entry.mode);
              fs.fsyncSync(descriptor);
            } finally { fs.closeSync(descriptor); }
            if (sha256Buffer(artifacts.readProjectBytes(record.project, rel, artifacts.maxHashBytes)) !== entry.afterSha256 || currentRecoveryState(record, entry) !== "reverted") throw fail(409, "恢复期间文件发生变化，请重新核对");
            fs.renameSync(staged, target.abs);
          } finally { const remaining = artifacts.inspectProjectPath(record.project, rel); if (remaining.ok && remaining.exists && remaining.stat.isFile()) fs.unlinkSync(remaining.abs); }
        }
        restoreRecoveredMetadata(task, session, record);
      } else {
        if (task.revertedAt && task.revertedAt !== record.createdAt) throw fail(409, "任务已有另一份撤销记录，不能覆盖");
        if (!Array.isArray(session.messages)) session.messages = [];
        const existing = session.messages.find(message => message.id === record.message.id);
        if (existing && (existing.kind !== "revert" || existing.taskId !== task.id || existing.role !== "system")) throw fail(409, "恢复消息身份已冲突，不能覆盖");
        const alreadyRecorded = task.revertedAt === record.createdAt && existing;
        if (!existing) session.messages.push(record.message);
        task.revertedAt = record.createdAt;
        if (!alreadyRecorded) {
          if (typeof relay.touchSession === "function") relay.touchSession(session, { now: new Date(now()).toISOString(), activity: true });
          else touchSession(session, { now: new Date(now()).toISOString(), activity: true });
        }
      }
      persistResolved();
    } catch (cause) {
      session.messages = messagesBefore; restoreFields(task, metadataBefore.task); restoreFields(session, metadataBefore.session);
      if (cause.statusCode === 409) throw cause;
      throw recoveryFailure(record, handle.revision, "恢复尚未完成；文件状态与恢复备份已保留，请重新核对存储与文件状态", record.entries.map(entry => ({ relPath: entry.relPath, backup: entry.backup?.rel || null, note: "尚待显式核对" })));
    }
    const finished = mark({ ...record, resolvedAction: body.action }, handle.revision, "committed");
    const cleaned = !finished.warning && cleanupRecovery(finished);
    if (typeof relay.emitSession === "function") relay.emitSession(session);
    if (typeof relay.emitTask === "function") relay.emitTask(task);
    return { resolved: true, action: body.action, taskId, recoveryId: record.recoveryId, ...(cleaned ? {} : { warning: "状态已保存，部分恢复备份清理未完成" }) };
  }
  relay.getRevertRecoveries = getRecoveries;
  relay.resolveTaskRevertRecovery = resolveRecovery;
  return { previewRevert, revert, getRevertRecoveries: getRecoveries, resolveTaskRevertRecovery: resolveRecovery };
}

function attachRevert(relay, options) {
  const opts = options || {};
  const override = opts.artifacts && typeof opts.artifacts.readBlob === "function" ? opts.artifacts : null;
  const artifacts = override || (relay._backendServices && relay._backendServices.artifacts);
  if (!artifacts) throw new Error("撤销服务需要先创建产物服务");
  const service = artifacts.previewRevert && artifacts.revert ? artifacts : createRevertService(relay, artifacts, opts);
  relay.previewTaskRevert = (taskId) => service.previewRevert(taskId);
  relay.revertTask = (taskId) => service.revert(taskId);
  return relay;
}

module.exports = { createRevertService, attachRevert };
