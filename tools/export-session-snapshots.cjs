"use strict";

// Offline rollback only. Never run store initialization or restart recovery on
// the copy: both snapshots must retain their own tasks, revisions and status.
const fs = require("node:fs");
const path = require("node:path");
const { LOCK_NAME, CLAIM_NAME } = require("../app/lib/store-ownership");
const { retryTransientFsSync, atomicJson, unlinkWithRetry } = require("../app/lib/store-persistence");
const { restoreColdSessions } = require("../app/lib/cold-sessions");
const { restoreExecutionSnapshots } = require("../app/lib/execution-snapshot");

const MAIN = "state.json";
const FILES = [MAIN, MAIN + ".last-good"];
const stat = file => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
function reject(code) { throw Object.assign(new Error(code), { code }); }

function inspect(root) {
  if ([LOCK_NAME, CLAIM_NAME].some(name => stat(path.join(root, name)))) reject("SOURCE_LOCKED");
  return FILES.map(name => {
    const file = stat(path.join(root, name));
    if (!file && name !== MAIN) return null;
    if (!file?.isFile() || file.nlink !== 1n) reject("INVALID_SNAPSHOT_FILE");
    return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join("/");
  });
}

function expand(root, name) {
  const raw = retryTransientFsSync(() => fs.readFileSync(path.join(root, name), "utf8"));
  const state = JSON.parse(raw);
  const sessions = state?.sessions;
  if (!sessions || typeof sessions !== "object" || Array.isArray(sessions)) reject("INVALID_SNAPSHOT");
  restoreColdSessions(sessions, root);
  restoreExecutionSnapshots(sessions);
  for (const [id, session] of Object.entries(sessions)) {
    if (session?.id !== id || !Array.isArray(session.messages) || Object.hasOwn(session, "_bodyV1")) {
      reject("INVALID_SESSION");
    }
  }
  return state;
}

function exportSessionSnapshots(source, output) {
  const root = fs.realpathSync.native(path.resolve(source));
  const parent = fs.realpathSync.native(path.dirname(path.resolve(output)));
  const target = path.join(parent, path.basename(path.resolve(output)));
  const relative = path.relative(root, target);
  if (!path.isAbsolute(relative) && !relative.startsWith(".." + path.sep)) reject("OUTPUT_INSIDE_SOURCE");
  if (stat(target)) reject("OUTPUT_EXISTS");
  const before = inspect(root);
  const names = FILES.filter((_, i) => before[i]);
  const stage = fs.mkdtempSync(path.join(parent, ".mh-export-"));
  try {
    for (const name of names) atomicJson(path.join(stage, name), expand(root, name));
    if (inspect(root).some((v, i) => v !== before[i])) reject("SOURCE_CHANGED");
    retryTransientFsSync(() => {
      if (stat(target)) reject("OUTPUT_EXISTS");
      fs.renameSync(stage, target);
    });
    return names;
  } catch (error) {
    // Only unlink files created in this private staging directory.
    try {
      for (const name of names) unlinkWithRetry(path.join(stage, name));
      retryTransientFsSync(() => fs.rmdirSync(stage));
    } catch (cleanup) { error.cleanupCode = cleanup.code; }
    throw error;
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length !== 2 || !args.every(arg => arg.trim())) {
    console.error("用法  node tools/export-session-snapshots.cjs <停写副本目录> <副本外的新目录>");
    process.exitCode = 2;
  } else {
    try {
      const files = exportSessionSnapshots(...args);
      console.log("已导出独立快照 " + files.join("、"));
    } catch (error) {
      // JSON parse errors may include private fragments of the input.
      console.error("未发布回滚快照 " + (error.code || "INVALID_SNAPSHOT"));
      if (error.cleanupCode) console.error("临时目录未清理完成 " + error.cleanupCode);
      process.exitCode = 1;
    }
  }
}

module.exports = { exportSessionSnapshots };
