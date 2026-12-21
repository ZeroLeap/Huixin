"use strict";
// Cooperative cross-process ownership, acquired before state is read. A dead
// owner's file is reclaimed only under a second exclusive claim; ambiguous or
// incomplete metadata is retained rather than guessed to be stale.
const fs = require("node:fs"), path = require("node:path"), os = require("node:os"), crypto = require("node:crypto");
const { retryTransientFsSync } = require("./store-persistence");
const LOCK_NAME = ".mh-state-owner.lock", CLAIM_NAME = ".mh-state-owner.reclaim";
const ownershipError = (code, message) => Object.assign(new Error(message), { code, statusCode: 409 });
function readRecord(file) {
  // Retry the complete read, including the file identity check on every try.
  const { stat, record } = retryTransientFsSync(() => {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size < 1 || stat.size > 4096) throw ownershipError("STORE_OWNER_UNCONFIRMED", "数据目录所有权记录不完整，请核对原实例");
    return { stat, record: JSON.parse(fs.readFileSync(file, "utf8")) };
  }, { delaysMs: [15, 30, 60, 120] });
  if (record.application !== "mh-state-owner" || record.version !== 1 || !Number.isSafeInteger(record.pid) || record.pid <= 0
    || typeof record.host !== "string" || !/^[a-f0-9]{64}$/.test(record.token || "")) throw ownershipError("STORE_OWNER_UNCONFIRMED", "数据目录所有权记录无效，请核对原实例");
  return { record, stat };
}
function sameFile(a, b) { return a.dev === b.dev && a.ino === b.ino; }
function dead(record) {
  if (record.host !== os.hostname()) return false;
  try { process.kill(record.pid, 0); return false; }
  catch (error) { return error.code === "ESRCH"; }
}
function acquireDataOwnership(dataDir) {
  fs.mkdirSync(path.resolve(dataDir), { recursive: true });
  const root = fs.realpathSync.native(path.resolve(dataDir)), lockFile = path.join(root, LOCK_NAME), claimFile = path.join(root, CLAIM_NAME);
  const token = crypto.randomBytes(32).toString("hex");
  const metadata = { application: "mh-state-owner", version: 1, pid: process.pid, host: os.hostname(), token, acquiredAt: new Date().toISOString() };
  function writeExclusive(file) {
    const fd = fs.openSync(file, "wx", 0o600), identity = fs.fstatSync(fd);
    try { fs.writeFileSync(fd, JSON.stringify(metadata) + "\n", "utf8"); fs.fsyncSync(fd); }
    catch (error) {
      fs.closeSync(fd);
      try { if (sameFile(identity, fs.statSync(file))) fs.unlinkSync(file); } catch (cleanupError) { if (cleanupError.code !== "ENOENT") error.cleanupCode = cleanupError.code; }
      throw error;
    }
    return { fd, identity };
  }
  function unlinkOwn(file, identity) {
    const current = readRecord(file);
    if (!sameFile(current.stat, identity) || current.record.token !== token || current.record.pid !== process.pid) throw ownershipError("STORE_OWNERSHIP_LOST", "数据目录所有权已变化，旧实例不能再写入");
    fs.unlinkSync(file);
  }
  function fresh(underClaim = false) {
    if (!underClaim && fs.existsSync(claimFile)) throw ownershipError("STORE_OWNER_UNCONFIRMED", "数据目录正在核对所有权，请稍后重试");
    const handle = writeExclusive(lockFile);
    if (!underClaim && fs.existsSync(claimFile)) {
      fs.closeSync(handle.fd); unlinkOwn(lockFile, handle.identity);
      throw ownershipError("STORE_OWNER_UNCONFIRMED", "数据目录正在核对所有权，请稍后重试");
    }
    return handle;
  }
  let handle;
  try { handle = fresh(); }
  catch (error) {
    if (error.code !== "EEXIST") throw error;
    let previous;
    try { previous = readRecord(lockFile); }
    catch (readError) { throw ownershipError("STORE_OWNER_UNCONFIRMED", "数据目录所有权无法确认，请核对原实例"); }
    if (!dead(previous.record)) throw ownershipError("STORE_ALREADY_OWNED", "数据目录已由另一实例持有，请使用原实例或确认其已退出");
    let claim;
    try { claim = writeExclusive(claimFile); }
    catch (claimError) { if (claimError.code === "EEXIST") throw ownershipError("STORE_OWNER_UNCONFIRMED", "数据目录所有权正在恢复或待核对"); throw claimError; }
    try {
      const latest = readRecord(lockFile);
      if (latest.record.token !== previous.record.token || !sameFile(latest.stat, previous.stat) || !dead(latest.record)) throw ownershipError("STORE_ALREADY_OWNED", "数据目录所有权已变化，请使用持有它的实例");
      fs.unlinkSync(lockFile);
      handle = fresh(true);
    } finally {
      fs.closeSync(claim.fd); unlinkOwn(claimFile, claim.identity);
    }
  }
  let closed = false;
  return {
    dataDir: root,
    tag: `${process.pid}-${token.slice(0, 16)}`,
    assertCurrent() {
      if (closed) throw ownershipError("STORE_CLOSED", "该数据写入实例已关闭");
      try {
        const current = readRecord(lockFile);
        if (current.record.pid !== process.pid || current.record.token !== token || !sameFile(current.stat, handle.identity)) throw new Error("changed");
      } catch (error) { throw ownershipError("STORE_OWNERSHIP_LOST", "数据目录所有权已失效，旧实例不能再写入"); }
    },
    release() {
      if (closed) return { released: true };
      let error;
      try { unlinkOwn(lockFile, handle.identity); } catch (failure) { error = ownershipError("STORE_OWNERSHIP_LOST", "数据目录所有权已变化，旧实例没有移除当前所有者记录"); error.cause = failure; }
      closed = true; fs.closeSync(handle.fd);
      if (error) throw error;
      return { released: true };
    },
  };
}
module.exports = { acquireDataOwnership, LOCK_NAME, CLAIM_NAME };
