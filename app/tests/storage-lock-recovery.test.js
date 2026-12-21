"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createStore, fileOf, lastGoodOf, loadState } = require("../lib/store");
const { LOCK_NAME } = require("../lib/store-ownership");

const lockError = code => Object.assign(new Error("synthetic storage failure"), { code });
const windows = { skip: process.platform !== "win32" };

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "mh-storage-recovery-")));
  const main = fileOf(root), backup = lastGoodOf(root);
  const stores = [];
  function open() {
    const store = createStore(root, { incrementalDeferredSnapshot: true });
    stores.push(store);
    return store;
  }
  t.after(async () => {
    for (const store of stores.reverse()) {
      await store.closeDeferred();
      store.close();
    }
    assert.equal(path.dirname(fs.realpathSync.native(root)), fs.realpathSync.native(os.tmpdir()));
    assert.match(path.basename(root), /^mh-storage-recovery-/);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const first = open();
  first.state.settings.theme = "dark";
  first.save();
  first.state.settings.theme = "light";
  first.save();
  first.close();
  return { root, main, backup, open };
}

test("a transient Windows read lock on startup never promotes an older backup", windows, t => {
  const { main, backup, open } = fixture(t);
  const read = fs.readFileSync;
  let attempts = 0;
  t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (file === main && ++attempts === 1) throw lockError("EPERM");
    return read(file, ...args);
  });
  const store = open();
  assert.ok(attempts >= 2);
  assert.equal(store.state.settings.theme, "light");
  store.save();
  assert.equal(JSON.parse(read(main)).settings.theme, "light");
  assert.equal(JSON.parse(read(backup)).settings.theme, "light");
});

for (const code of ["EIO", "EACCES"]) test(`primary ${code} fails startup without authorizing stale writes or leaking ownership`, t => {
  const { main, backup, open } = fixture(t);
  const read = fs.readFileSync;
  const previous = [read(main), read(backup)];
  let blocked = true;
  t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (blocked && file === main) throw lockError(code);
    return read(file, ...args);
  });
  assert.throws(open, { code });
  assert.deepEqual([read(main), read(backup)], previous);
  blocked = false;
  assert.equal(open().state.settings.theme, "light");
});

test("transient Windows ownership metadata locks do not revoke the active writer", windows, t => {
  const { root, open, main } = fixture(t);
  const store = open(), lock = path.join(root, LOCK_NAME);
  const failures = new Map([["statSync", "EACCES"], ["readFileSync", "EPERM"]]);
  for (const [name, code] of failures) {
    const original = fs[name];
    t.mock.method(fs, name, (file, ...args) => {
      if (file === lock && failures.delete(name)) throw lockError(code);
      return original(file, ...args);
    });
  }
  store.state.settings.theme = "dark";
  store.save();
  assert.equal(failures.size, 0);
  assert.equal(store.persistenceHealth().writable, true);
  assert.equal(JSON.parse(fs.readFileSync(main)).settings.theme, "dark");
});

test("malformed or missing primary still recovers the intact last-good generation", t => {
  const { root, main, backup, open } = fixture(t);
  const baseline = fs.readFileSync(backup);
  fs.writeFileSync(main, "{broken");
  const store = open();
  assert.equal(store.state.settings.theme, "dark");
  store.save();
  store.close();
  assert.deepEqual(fs.readFileSync(backup), baseline);
  fs.unlinkSync(main);
  assert.equal(loadState(root).settings.theme, "dark");
});

test("real worker publication survives transient Windows locks on stat and both rename steps", windows, async t => {
  const { root, main, backup, open } = fixture(t);
  const store = open();
  const stat = fs.statSync, rename = fs.renameSync;
  const failures = new Map([[backup, "EACCES"], [main, "EBUSY"]]);
  let checks = 0;
  t.mock.method(fs, "statSync", (file, ...args) => {
    if (file === main && ++checks === 1) throw lockError("EPERM");
    return stat(file, ...args);
  });
  t.mock.method(fs, "renameSync", (from, to) => {
    const code = failures.get(to);
    if (failures.delete(to)) throw lockError(code);
    return rename(from, to);
  });
  store.state.settings.theme = "dark";
  assert.equal((await store.saveDeferred()).persisted, true);
  assert.ok(checks >= 2);
  assert.equal(failures.size, 0);
  assert.equal(store.persistenceHealth().writable, true);
  assert.equal(JSON.parse(fs.readFileSync(main)).settings.theme, "dark");
  assert.equal(JSON.parse(fs.readFileSync(backup)).settings.theme, "light");
  assert.deepEqual(fs.readdirSync(root).filter(name => name.includes(".tmp-")), []);
});

test("worker commit failure and failed synchronous retry preserve the latest durable generation until explicit recovery", async t => {
  const { root, main, backup, open } = fixture(t);
  const store = open();
  const rename = fs.renameSync, read = fs.readFileSync;
  const previous = read(main);
  let locked = true;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (locked && to === backup) throw lockError("EPERM");
    return rename(from, to);
  });
  store.state.settings.theme = "dark";
  const failure = { code: "STORE_DURABILITY_FAILED" };
  await assert.rejects(store.saveDeferred(), failure);
  assert.equal(store.persistenceHealth().lastError.operation, "stream-save");
  assert.equal(store.persistenceHealth().lastError.code, "EPERM");
  assert.equal(store.persistenceHealth().writable, false);
  assert.throws(() => store.save(), failure);
  locked = false;
  let unreadable = true;
  t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (unreadable && file === main) throw lockError("EIO");
    return read(file, ...args);
  });
  assert.throws(() => store.retrySave(), failure);
  assert.equal(store.persistenceHealth().lastError.code, "EIO");
  assert.equal(store.persistenceHealth().writable, false);
  assert.deepEqual(read(main), previous);
  assert.deepEqual(fs.readdirSync(root).filter(name => name.includes(".tmp-")), []);
  unreadable = false;
  assert.equal(store.retrySave().persisted, true);
  assert.equal(store.persistenceHealth().writable, true);
  assert.deepEqual(read(backup), previous);
  assert.equal(JSON.parse(read(main)).settings.theme, "dark");
  store.state.settings.theme = "light";
  await store.saveDeferred();
  assert.equal(JSON.parse(read(main)).settings.theme, "light");
  assert.equal(JSON.parse(read(backup)).settings.theme, "dark");
});
