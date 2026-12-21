"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setImmediate: nextTick } = require("node:timers/promises");
const { createArtifactService, unifiedDiff } = require("../lib/artifacts");
const { sha256Buffer } = require("../../probes/lib/files");

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-artifact-gc-"));
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  const session = { id: "test", project, executionMode: "project" };
  const state = { artifacts: {} };
  const store = { dataDir: path.join(root, "data"), state, save() {} };
  const service = createArtifactService({ store }, { timer: false, ...options });
  t.after(async () => {
    await service.close();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("mh-artifact-gc-"));
    fs.rmSync(root, { recursive: true, force: true });
  });
  function seed(count, old = false) {
    for (let i = 0; i < count; i++) {
      const hash = i.toString(16).padStart(64, "0");
      const abs = service.blobPath(hash);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, "synthetic");
      if (old) fs.utimesSync(abs, 946684800, 946684800);
      state.artifacts[i] = { beforeBlob: true, beforeSha256: hash };
    }
  }
  return { service, store, session, state, seed };
}

test("the startup collection does not compete with initial requests", t => {
  const timers = [];
  const timer = (fn, ms) => {
    const handle = { ms, unref() { this.unrefed = true; } };
    timers.push(handle);
    return handle;
  };
  fixture(t, { timer: true, setTimeout: timer, setInterval: timer, clearTimeout() {}, clearInterval() {} });
  assert.deepEqual(timers.map(h => h.ms), [45000, 86400000]);
  assert.ok(timers.every(h => h.unrefed));
});

test("references are indexed once per pass and recently observed blobs are not touched again", async t => {
  const { service, state, seed } = fixture(t);
  seed(120);
  let reads = 0;
  const hash = state.artifacts[0].beforeSha256;
  state.artifacts.extra = { get diffBlob() { reads++; return true; }, diffSha256: hash };
  const times = t.mock.method(fs, "futimesSync");
  assert.equal((await service.collectGarbage()).referenced, 120);
  assert.equal(reads, 1);
  assert.equal(times.mock.callCount(), 0);
  fs.utimesSync(service.blobPath(hash), 946684800, 946684800);
  await service.collectGarbage();
  await service.collectGarbage();
  assert.equal(times.mock.callCount(), 1);
  assert.equal(reads, 3);
});

test("the sweep yields before finishing a large bucket and honors new pins and replaced files", async t => {
  const { service, seed, session } = fixture(t, { maxBlobBytes: 0 });
  seed(110, true);
  const content = Buffer.from("newly pinned");
  fs.writeFileSync(path.join(session.project, "one.txt"), content);
  const pinned = service.blobPath(sha256Buffer(content));
  const replaced = service.blobPath(sha256Buffer(Buffer.from("replacement")));
  for (const abs of [pinned, replaced]) {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  let pending, calls = 0, whenYielded = 0;
  const touch = fs.futimesSync;
  t.mock.method(fs, "futimesSync", function (...args) {
    if (++calls === 1) setImmediate(() => {
      whenYielded = calls;
      pending = service.beforeTurn(session, {});
      fs.writeFileSync(replaced, "replacement");
    });
    return touch.apply(this, args);
  });
  const result = await service.collectGarbage();
  await nextTick();
  const before = await pending;
  assert.ok(whenYielded > 0 && whenYielded <= 50);
  assert.equal(result.deleted, 0);
  assert.equal(before.baseline.files["one.txt"].beforeBlob, true);
  assert.deepEqual(fs.readFileSync(pinned), content);
  assert.equal(fs.readFileSync(replaced, "utf8"), "replacement");
});

test("the next sweep slice cannot mutate blobs after writer ownership changes", async t => {
  const { service, store, seed } = fixture(t);
  seed(110, true);
  let lost = false, calls = 0;
  store.assertWritable = () => {
    if (lost) throw Object.assign(new Error("lost writer"), { code: "STORE_OWNERSHIP_LOST" });
  };
  const touch = fs.futimesSync;
  t.mock.method(fs, "futimesSync", function (...args) {
    if (++calls === 1) setImmediate(() => { lost = true; });
    return touch.apply(this, args);
  });
  await assert.rejects(service.collectGarbage(), { code: "STORE_OWNERSHIP_LOST" });
  assert.ok(calls <= 50);
});

test("a diff published between sweep slices protects an existing unreferenced blob", async t => {
  const { service, seed, session, state } = fixture(t, { maxBlobBytes: 0 });
  seed(120, true);
  const msg = { id: "message", taskId: "task" };
  const baseline = await service.beforeTurn(session, msg);
  const text = "actual change ".repeat(256);
  fs.writeFileSync(path.join(session.project, "new.txt"), text);
  const diff = Buffer.from(unifiedDiff("new.txt", "", text, 4000));
  const file = service.blobPath(sha256Buffer(diff));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, diff);
  let capture;
  const touch = fs.futimesSync;
  t.mock.method(fs, "futimesSync", function (...args) {
    capture ||= nextTick().then(() => service.afterTurn(session, msg, {}, baseline));
    return touch.apply(this, args);
  });
  const result = await service.collectGarbage();
  const { artifacts } = await capture;
  assert.equal(state.artifacts[artifacts[0].id].diffBlob, true);
  assert.equal(result.deleted, 0);
  assert.deepEqual(fs.readFileSync(file), diff);
});

test("close during enumeration prevents deletion under capacity pressure", async t => {
  const { service, seed, state } = fixture(t, { maxBlobBytes: 0 });
  seed(1);
  const file = service.blobPath(state.artifacts[0].beforeSha256);
  delete state.artifacts[0];
  let closing;
  const lstat = fs.promises.lstat;
  t.mock.method(fs.promises, "lstat", async function (abs, ...args) {
    const stat = await lstat.call(this, abs, ...args);
    if (abs === file) closing = service.close();
    return stat;
  });
  assert.equal((await service.collectGarbage()).deleted, 0);
  assert.ok(closing);
  await closing;
  assert.ok(fs.existsSync(file));
});

test("duplicate content checks one pinned blob per slice and rechecks after yielding", async t => {
  const { service, session } = fixture(t);
  for (let i = 0; i < 65; i++) fs.writeFileSync(path.join(session.project, i + ".txt"), "shared");
  const initial = await service.beforeTurn(session, {});
  service.discardBeforeTurn(session, {}, initial);
  const file = service.blobPath(sha256Buffer(Buffer.from("shared")));
  const now = Date.now() + 5000, stat = fs.lstatSync;
  t.mock.method(Date, "now", () => now);
  // Isolate the deterministic 64-entry yield from the wall-clock deadline.
  t.mock.method(performance, "now", () => 0);
  let checks = 0;
  t.mock.method(fs, "lstatSync", (name, ...rest) => {
    if (name === file) checks++;
    return stat(name, ...rest);
  });
  const next = await service.beforeTurn(session, {});
  assert.equal(Object.values(next.baseline.files).filter(rec => rec.beforeBlob).length, 65);
  assert.equal(checks, 2);
  service.discardBeforeTurn(session, {}, next);
});

test("a stat-cache hit rechecks the actual blob after a previous collection", async t => {
  const { service, session } = fixture(t, { maxBlobBytes: 0 });
  fs.writeFileSync(path.join(session.project, "cached.txt"), "cached");
  const initial = await service.beforeTurn(session, {});
  const hash = initial.baseline.files["cached.txt"].sha256;
  service.discardBeforeTurn(session, {}, initial);
  assert.equal((await service.collectGarbage()).deleted, 1);
  const now = Date.now() + 5000;
  t.mock.method(Date, "now", () => now);
  const next = await service.beforeTurn(session, {});
  assert.equal(next.baseline.files["cached.txt"].beforeBlob, true);
  assert.equal(service.readBlob(hash).toString(), "cached");
});
