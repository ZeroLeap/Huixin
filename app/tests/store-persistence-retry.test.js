"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createStore, fileOf, lastGoodOf } = require("../lib/store");
const { retryTransientFsSync, unlinkWithRetry } = require("../lib/store-persistence");

function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-store-retry-"));
  const cleanups = [];
  t.after(async () => {
    for (const fn of cleanups.reverse()) await fn();
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^mh-store-retry-/);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, track(store) { cleanups.push(async () => { await store.closeDeferred(); store.close(); }); return store; } };
}

test("retryTransientFsSync retries transient Windows lock errors and fails immediately on non-transient or POSIX errors", () => {
  for (const code of ["EPERM", "EBUSY", "EACCES"]) {
    let attempts = 0;
    const result = retryTransientFsSync(() => {
      attempts++;
      if (attempts < 3) throw Object.assign(new Error(`transient ${code}`), { code });
      return `ok-${code}`;
    }, { platform: "win32", delaysMs: [1, 1, 1] });
    assert.equal(result, `ok-${code}`);
    assert.equal(attempts, 3);
  }

  let enospcAttempts = 0;
  assert.throws(() => retryTransientFsSync(() => {
    enospcAttempts++;
    throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
  }, { platform: "win32", delaysMs: [1, 1, 1] }), { code: "ENOSPC" });
  assert.equal(enospcAttempts, 1);

  let linuxAttempts = 0;
  assert.throws(() => retryTransientFsSync(() => {
    linuxAttempts++;
    throw Object.assign(new Error("permission denied"), { code: "EPERM" });
  }, { platform: "linux", delaysMs: [1, 1, 1] }), { code: "EPERM" });
  assert.equal(linuxAttempts, 1);

  let exhaustedAttempts = 0;
  assert.throws(() => retryTransientFsSync(() => {
    exhaustedAttempts++;
    throw Object.assign(new Error("still locked"), { code: "EPERM" });
  }, { platform: "win32", delaysMs: [1, 1] }), { code: "EPERM" });
  assert.equal(exhaustedAttempts, 3);
});

test("unlinkWithRetry ignores ENOENT and retries transient Windows EPERM", () => {
  let attempts = 0;
  const mockIo = {
    unlinkSync() {
      attempts++;
      if (attempts === 1) throw Object.assign(new Error("locked"), { code: "EPERM" });
      if (attempts === 2) throw Object.assign(new Error("already gone"), { code: "ENOENT" });
    },
  };
  unlinkWithRetry("synthetic.tmp", mockIo, { platform: "win32", delaysMs: [1, 1] });
  assert.equal(attempts, 2);
});

test("consecutive sync and deferred saves use unique temporary filenames", async (t) => {
  const { root, track } = makeFixture(t);
  const openedTemps = [];
  const io = {
    ...fs,
    openSync(file, ...rest) {
      if (typeof file === "string" && file.includes(".tmp-")) openedTemps.push(path.basename(file));
      return fs.openSync(file, ...rest);
    },
  };
  const store = track(createStore(root, { persistenceFs: io }));

  store.state.settings.theme = "dark";
  store.save();
  store.state.settings.theme = "light";
  store.save();
  store.state.settings.theme = "system";
  await store.saveDeferred();
  store.state.settings.theme = "dark";
  await store.saveDeferred();

  assert.equal(openedTemps.length, 4);
  assert.equal(new Set(openedTemps).size, 4, `expected unique temp names, got ${JSON.stringify(openedTemps)}`);
  assert.deepEqual(fs.readdirSync(root).filter((n) => n.includes(".tmp-")), []);
});

test("transient Windows EPERM on renameSync and openSync recovers transparently during save and deletion", (t) => {
  if (process.platform !== "win32") {
    t.skip("End-to-end store retry uses process.platform === win32");
    return;
  }
  const { root, track } = makeFixture(t);
  let backupRenameFails = 0;
  let mainRenameFails = 0;
  let openFails = 0;
  const io = {
    ...fs,
    openSync(file, ...rest) {
      if (typeof file === "string" && file.includes(".tmp-") && openFails > 0) {
        openFails--;
        throw Object.assign(new Error("transient delete-pending open"), { code: "EPERM" });
      }
      return fs.openSync(file, ...rest);
    },
    renameSync(from, to) {
      if (to === lastGoodOf(root) && backupRenameFails > 0) {
        backupRenameFails--;
        throw Object.assign(new Error("transient AV scan on backup"), { code: "EPERM" });
      }
      if (to === fileOf(root) && mainRenameFails > 0) {
        mainRenameFails--;
        throw Object.assign(new Error("transient AV scan on main"), { code: "EBUSY" });
      }
      return fs.renameSync(from, to);
    },
  };
  const store = track(createStore(root, { persistenceFs: io }));

  store.state.settings.theme = "dark";
  store.save();

  openFails = 2;
  backupRenameFails = 2;
  mainRenameFails = 2;
  store.state.settings.theme = "light";
  store.save();

  assert.equal(store.persistenceHealth().status, "healthy");
  assert.equal(store.persistenceHealth().writable, true);
  assert.equal(JSON.parse(fs.readFileSync(fileOf(root), "utf8")).settings.theme, "light");
  assert.equal(JSON.parse(fs.readFileSync(lastGoodOf(root), "utf8")).settings.theme, "dark");

  mainRenameFails = 2;
  store.state.settings.theme = "system";
  store.saveAfterDeletion();
  assert.equal(store.persistenceHealth().status, "healthy");
  assert.equal(JSON.parse(fs.readFileSync(fileOf(root), "utf8")).settings.theme, "system");
  assert.equal(JSON.parse(fs.readFileSync(lastGoodOf(root), "utf8")).settings.theme, "system");
  assert.deepEqual(fs.readdirSync(root).filter((n) => n.includes(".tmp-")), []);
});
