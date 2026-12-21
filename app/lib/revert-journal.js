"use strict";

// Metadata only. File bytes remain in guarded project-local recovery backups.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const MAX_BYTES = 4 * 1024 * 1024, MAX_RECORDS = 32, MAX_FILES = 2000;
const ID = /^rv_[a-f0-9]{32}$/, HASH = /^[a-f0-9]{64}$/;
const error = () => Object.assign(new Error("撤销恢复记录不可用，请先核对本机存储状态"), { statusCode: 503, code: "REVERT_JOURNAL_UNAVAILABLE" });
const identity = stat => [String(stat.dev), String(stat.ino), stat.size, stat.mtimeMs, stat.ctimeMs, stat.nlink];
const same = (left, right) => JSON.stringify(identity(left)) === JSON.stringify(identity(right));
const normalized = value => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
const hash = value => crypto.createHash("sha256").update(value).digest("hex");
const projectTag = project => (typeof project === "string" && path.isAbsolute(project)
  ? hash("mh-revert-project-v1:" + normalized(project)).slice(0, 10)
  : null);
const idCheck = (tag, rand) => hash("mh-revert-id-v1:" + tag + ":" + rand).slice(0, 8);
function parseProjectTag(id) {
  if (!ID.test(id || "")) return null;
  const tag = id.slice(3, 13), check = id.slice(13, 21), rand = id.slice(21, 35);
  return idCheck(tag, rand) === check ? tag : null;
}
function makeRecoveryId(project) {
  const tag = projectTag(project);
  if (tag) {
    const rand = crypto.randomBytes(7).toString("hex");
    return "rv_" + tag + idCheck(tag, rand) + rand;
  }
  return "rv_" + crypto.randomBytes(16).toString("hex");
}
function rel(value) {
  if (typeof value !== "string" || value.length > 4096 || /[\\:\x00-\x1f]/.test(value) || path.isAbsolute(value)
      || value.split("/").some(part => !part || part === "." || part === "..")) throw error();
  return value;
}
function valid(record) {
  const keysAllowed = (value, keys) => value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key));
  if (!record || record.version !== 1 || !ID.test(record.recoveryId || "") || !["prepared", "recovery-required", "committed"].includes(record.phase)
      || !keysAllowed(record, ["version", "recoveryId", "phase", "taskId", "sessionId", "project", "createdAt", "oldMeta", "message", "entries", "resolvedAction"])
      || typeof record.project !== "string" || !path.isAbsolute(record.project) || !/^[a-zA-Z0-9_-]{1,160}$/.test(record.sessionId || "")
      || !/^[a-zA-Z0-9_-]{1,160}$/.test(record.taskId || "") || !keysAllowed(record.oldMeta, ["task", "session"]) || !record.message || record.message.kind !== "revert" || record.message.role !== "system"
      || !keysAllowed(record.message, ["id", "role", "kind", "taskId", "files", "createdAt", "text"]) || record.message.createdAt !== record.createdAt
      || typeof record.message.text !== "string" || record.message.text.length > 4096
      || record.message.taskId !== record.taskId || !/^[a-zA-Z0-9_-]{1,160}$/.test(record.message.id || "")
      || !Number.isFinite(Date.parse(record.createdAt)) || !Array.isArray(record.entries) || !record.entries.length || record.entries.length > MAX_FILES
      || !Array.isArray(record.message.files) || record.message.files.length > MAX_FILES
      || record.resolvedAction != null && !["rollback", "commit"].includes(record.resolvedAction)) throw error();
  for (const [group, keys] of [["task", ["revertedAt"]], ["session", ["rev", "updatedAt", "lastActivityAt"]]]) {
    const fields = record.oldMeta[group];
    if (!fields || Object.keys(fields).some(key => !keys.includes(key)) || keys.some(key => !fields[key] || typeof fields[key].exists !== "boolean")) throw error();
    for (const key of keys) {
      const field = fields[key]; if (!keysAllowed(field, ["exists", "value"])) throw error(); if (!field.exists) continue;
      if (key === "rev" ? !Number.isSafeInteger(field.value) || field.value < 0 : field.value !== null && (typeof field.value !== "string" || !Number.isFinite(Date.parse(field.value)))) throw error();
    }
  }
  const seen = new Set();
  for (const item of record.entries) {
    if (!keysAllowed(item, ["relPath", "action", "beforeSha256", "afterSha256", "mode", "stage", "backup"])) throw error();
    const name = rel(item.relPath);
    if (seen.has(name) || !["added", "modified", "deleted"].includes(item.action)) throw error(); seen.add(name);
    if (item.mode != null && (!Number.isInteger(item.mode) || item.mode < 0 || item.mode > 0o777)) throw error();
    if (item.action !== "added" && !HASH.test(item.beforeSha256 || "") || item.action !== "deleted" && !HASH.test(item.afterSha256 || "")) throw error();
    for (const [key, purpose] of [["stage", "restore"], ["backup", "backup"]]) {
      if (!item[key]) continue;
      const temporary = item[key]; rel(temporary.rel);
      if (!keysAllowed(temporary, ["rel", "hash"])) throw error();
      if (path.posix.dirname(temporary.rel) !== path.posix.dirname(name) || !new RegExp(`^\\.relay-revert-${purpose}-[a-f0-9]{24}\\.tmp$`).test(path.posix.basename(temporary.rel)) || !HASH.test(temporary.hash || "")) throw error();
    }
  }
  for (const file of record.message.files) {
    if (!keysAllowed(file, ["relPath", "action", "revertable", "conflict", "note", "reverted"]) || typeof file.reverted !== "boolean"
        || file.note != null && (typeof file.note !== "string" || file.note.length > 4096)
        || file.action != null && (typeof file.action !== "string" || file.action.length > 64)
        || file.revertable != null && typeof file.revertable !== "boolean" || file.conflict != null && typeof file.conflict !== "boolean") throw error();
    rel(file.relPath);
  }
  const count = record.message.files.filter(file => file.reverted).length, skipped = record.message.files.length - count;
  if (record.message.text !== `已撤销这一轮的 ${count} 个文件改动${skipped ? `；${skipped} 个文件未撤销，详见文件列表` : ""}。`) throw error();
  return record;
}

function createRevertJournal(dataDir) {
  if (typeof dataDir !== "string" || !path.isAbsolute(dataDir)) throw error();
  const root = path.resolve(dataDir), directory = path.join(root, "revert-journal");
  function checkedDirectory(create = false) {
    try {
    let base;
    try { base = fs.lstatSync(root); } catch (_) { throw error(); }
    if (!base.isDirectory() || base.isSymbolicLink() || normalized(fs.realpathSync(root)) !== normalized(root)) throw error();
    let stat;
    try { stat = fs.lstatSync(directory); }
    catch (cause) {
      if (cause.code !== "ENOENT") throw error();
      if (!create) return null;
      fs.mkdirSync(directory, { mode: 0o700 }); stat = fs.lstatSync(directory);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink() || normalized(fs.realpathSync(directory)) !== normalized(directory)) throw error();
    return stat;
    } catch (_) { throw error(); }
  }
  function fileOf(id) { if (!ID.test(id || "")) throw error(); return path.join(directory, id + ".json"); }
  function read(id) {
    checkedDirectory();
    let fd;
    try {
      const file = fileOf(id), before = fs.lstatSync(file);
      if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > MAX_BYTES) throw error();
      fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const opened = fs.fstatSync(fd); if (!same(before, opened)) throw error();
      const bytes = fs.readFileSync(fd); if (bytes.length > MAX_BYTES || !same(opened, fs.fstatSync(fd)) || !same(before, fs.lstatSync(file))) throw error();
      const record = valid(JSON.parse(bytes.toString("utf8"))); if (record.recoveryId !== id) throw error();
      const expectedTag = parseProjectTag(id);
      if (expectedTag && projectTag(record.project) !== expectedTag) throw error();
      return { record, revision: hash(bytes) };
    } catch (_) { throw error(); }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  function directorySync() {
    if (process.platform === "win32") return; // Native Windows directory handles do not support this API.
    const fd = fs.openSync(directory, fs.constants.O_RDONLY);
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
  function write(record, previousRevision) {
    valid(record);
    const bytes = Buffer.from(JSON.stringify(record)); if (bytes.length > MAX_BYTES) throw error();
    const beforeDir = checkedDirectory(true), file = fileOf(record.recoveryId);
    const targetTag = projectTag(record.project);
    const allNames = fs.readdirSync(directory).filter(name => ID.test(name.slice(0, -5)) && name.endsWith(".json"));
    // Scope per-project record count and 16 MiB byte budget to manifests belonging to
    // this project plus untagged legacy manifests, so an oversized/overflowed manifest
    // explicitly tagged for Project A cannot block Project B from writing its own journal.
    const relevantNames = targetTag
      ? allNames.filter(name => {
          const tag = parseProjectTag(name.slice(0, -5));
          return !tag || tag === targetTag;
        })
      : allNames;
    const totalBytes = relevantNames.reduce((total, name) => total + fs.lstatSync(path.join(directory, name)).size, 0);
    const previousBytes = previousRevision ? fs.lstatSync(file).size : 0;
    if ((!previousRevision && relevantNames.length >= MAX_RECORDS) || totalBytes - previousBytes + bytes.length > 16 * 1024 * 1024) throw error();
    if (previousRevision) { if (read(record.recoveryId).revision !== previousRevision) throw error(); }
    else if (fs.existsSync(file)) throw error();
    const staging = path.join(directory, ".rv-stage-" + crypto.randomBytes(16).toString("hex") + ".tmp"); let fd;
    try {
      fd = fs.openSync(staging, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
      fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
      const currentDir = checkedDirectory();
      if (String(beforeDir.dev) !== String(currentDir.dev) || String(beforeDir.ino) !== String(currentDir.ino)) throw error();
      fs.renameSync(staging, file); directorySync();
      return { record, revision: hash(bytes) };
    } catch (_) { throw error(); }
    finally {
      if (fd !== undefined) fs.closeSync(fd);
      // Only this exact random staging file is eligible; never enumerate/delete backups.
      try { const stat = fs.lstatSync(staging); if (stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1) fs.unlinkSync(staging); } catch (_) {}
    }
  }
  function inspect(options) {
    const filterTag = options && typeof options.projectTag === "string" && options.projectTag ? options.projectTag : null;
    try {
      if (!checkedDirectory()) return { valid: [], corrupt: [] };
      const allNames = fs.readdirSync(directory).filter(name => ID.test(name.slice(0, -5)) && name.endsWith(".json"));
      const names = filterTag
        ? allNames.filter(name => {
            const tag = parseProjectTag(name.slice(0, -5));
            return !tag || tag === filterTag;
          })
        : allNames;
      if (filterTag) {
        if (names.length > MAX_RECORDS) throw error();
      } else {
        if (names.length > MAX_RECORDS * 16) throw error();
      }
      const bytesByScope = new Map();
      const countByScope = new Map();
      const validEntries = [];
      const corruptEntries = [];
      for (const name of names) {
        const id = name.slice(0, -5);
        const tag = parseProjectTag(id);
        const scopeKey = filterTag ? "__filtered__" : (tag || "__legacy__");
        const scopeCount = (countByScope.get(scopeKey) || 0) + 1;
        countByScope.set(scopeKey, scopeCount);
        if (scopeCount > MAX_RECORDS) {
          if (!tag) throw error();
          corruptEntries.push({ id, projectTag: tag, reason: "record_limit_exceeded" });
          continue;
        }
        const filePath = path.join(directory, name);
        let stat;
        try { stat = fs.lstatSync(filePath); } catch (_) {
          corruptEntries.push({ id, projectTag: tag, reason: "unreadable" });
          continue;
        }
        if (stat.size > MAX_BYTES) {
          corruptEntries.push({ id, projectTag: tag, reason: "oversized" });
          continue;
        }
        const nextBytes = (bytesByScope.get(scopeKey) || 0) + stat.size;
        bytesByScope.set(scopeKey, nextBytes);
        if (nextBytes > 16 * 1024 * 1024) {
          if (filterTag || !tag) throw error();
          corruptEntries.push({ id, projectTag: tag, reason: "size_limit_exceeded" });
          continue;
        }
        try {
          validEntries.push(read(id));
        } catch (_) {
          corruptEntries.push({ id, projectTag: tag, reason: "corrupt_or_invalid" });
        }
      }
      return { valid: validEntries, corrupt: corruptEntries };
    } catch (_) { throw error(); }
  }
  function list() {
    const result = inspect();
    if (result.corrupt.length > 0) throw error();
    return result.valid;
  }
  function listForProject(project) {
    const targetNorm = normalized(project);
    const targetTag = projectTag(project);
    const result = inspect({ projectTag: targetTag });
    for (const bad of result.corrupt) {
      // Fail closed for this project's own corrupt manifest AND for legacy
      // untagged manifests whose project ownership cannot be proven unrelated.
      if (!bad.projectTag || bad.projectTag === targetTag) throw error();
    }
    return result.valid.filter(item => normalized(item.record.project) === targetNorm);
  }
  function remove(id, revision) {
    try {
    if (read(id).revision !== revision) throw error();
    fs.unlinkSync(fileOf(id)); directorySync();
    } catch (_) { throw error(); }
  }
  const guardedWrite = (...args) => { try { return write(...args); } catch (_) { throw error(); } };
  return { read, list, inspect, listForProject, write: guardedWrite, remove, newId: makeRecoveryId, projectTag, parseProjectTag };
}
module.exports = { createRevertJournal, projectTag, parseProjectTag };
