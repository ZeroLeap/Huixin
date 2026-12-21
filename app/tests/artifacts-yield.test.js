"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setImmediate: nextTurn } = require("node:timers/promises");
const { createArtifactService, snapshotProject } = require("../lib/artifacts");

const count = 192;
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-scan-yield-"));
  const project = path.join(root, "project"), folder = path.join(project, "files");
  fs.mkdirSync(folder, { recursive: true });
  for (let i = 0; i < count; i++) fs.writeFileSync(path.join(folder, i + ".txt"), "before");
  const session = { id: "s", project, executionMode: "project" };
  const state = { artifacts: {}, settings: {} };
  const jobs = new Map();
  const service = createArtifactService({ getJob: id => jobs.get(id),
    store: { dataDir: path.join(root, "data"), state, save() {} } },
    { timer: false, maxBlobBytes: 0, maxWalkMs: 10000 });
  t.after(async () => {
    await service.close();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("mh-scan-yield-"));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const visited = new Set();
  const lstat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", function (file, ...args) {
    if (typeof file === "string" && path.dirname(file) === folder) visited.add(file);
    return lstat.call(this, file, ...args);
  });
  // Observe actual work between event-loop ticks, independent of disk speed.
  async function midScan() {
    for (let n = 0; n < 10; n++) {
      await nextTurn();
      if (visited.size) break;
    }
    assert.ok(visited.size, "the scan did not start");
    assert.ok(visited.size < count, "the scan blocked the event loop through its last file");
  }
  return { folder, state, session, jobs, service, midScan, reset: () => visited.clear() };
}

test("turn scans yield on large directories, pin before-images across GC and record the actual diff", async t => {
  const { service, session, folder, midScan, reset } = fixture(t);
  const msg = { id: "a", taskId: "one" };
  const pending = service.beforeTurn(session, msg);
  await midScan();
  const gc = service.collectGarbage();
  const before = await pending;
  assert.equal((await gc).deleted, 0);
  assert.equal(before.baseline.truncated, false);
  assert.equal(Object.keys(before.baseline.files).length, count);
  assert.ok(Object.values(before.baseline.files).every(file => file.beforeBlob));
  fs.writeFileSync(path.join(folder, "0.txt"), "after");
  reset();
  const capture = service.afterTurn(session, msg, {}, before);
  await midScan();
  const result = await capture;
  assert.equal(result.error, null);
  assert.equal(result.artifacts.length, 1);
  assert.equal(result.artifacts[0].relPath, "files/0.txt");
  assert.equal((await service.collectGarbage()).deleted, 0);
  assert.equal(service.readBlob(result.artifacts[0].beforeSha256).toString(), "before");
  assert.equal(snapshotProject(session.project).truncated, false);
});

test("changing a directory between slices invalidates the walk before following any replacement path", async t => {
  const { service, session, folder, midScan } = fixture(t);
  const pending = service.beforeTurn(session, {});
  await midScan();
  const saved = path.join(session.project, "saved");
  assert.equal(path.dirname(folder), session.project);
  fs.renameSync(folder, saved);
  fs.mkdirSync(folder);
  for (let i = 0; i < count; i++) fs.writeFileSync(path.join(folder, i + ".txt"), "replacement");
  const before = await pending;
  assert.equal(before.baseline.truncated, true);
  assert.equal(before.baseline.truncationReason, "directory-changed");
  assert.ok(Object.values(before.baseline.files).every(file => file.content === "before"));
});

test("stopping a baseline releases its pins and lets the next session scan the same project", async t => {
  const { service, session, jobs, midScan } = fixture(t);
  const job = { stopRequested: false };
  jobs.set(session.id, job);
  const one = service.beforeTurn(session, {});
  await midScan();
  const other = { ...session, id: "other" };
  const two = service.beforeTurn(other, {});
  job.stopRequested = true;
  const [cancelled, before] = await Promise.all([one, two]);
  assert.equal(cancelled.baseline, null);
  assert.match(cancelled.error, /已取消/);
  assert.equal(Object.keys(before.baseline.files).length, count);
  assert.equal((await service.collectGarbage()).deleted, 0);
  service.discardBeforeTurn(other, {}, before);
  assert.equal((await service.collectGarbage()).deleted, 1);
});

test("the walk budget still includes time spent yielding to other work", async t => {
  const { service, session, midScan } = fixture(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const pending = service.beforeTurn(session, {});
  await midScan();
  now += 10001;
  const { baseline } = await pending;
  assert.equal(baseline.truncated, true);
  assert.equal(baseline.truncationReason, "time");
  assert.ok(Object.keys(baseline.files).length < count);
});

test("a fully cached baseline also yields and re-pins each existing blob", async t => {
  const { service, session, folder, midScan, reset } = fixture(t);
  const initial = await service.beforeTurn(session, {});
  service.discardBeforeTurn(session, {}, initial);
  const now = Date.now() + 5000;
  t.mock.method(Date, "now", () => now);
  const open = fs.openSync;
  let reads = 0;
  t.mock.method(fs, "openSync", function (file, ...args) {
    if (typeof file === "string" && path.dirname(file) === folder) reads++;
    return open.call(this, file, ...args);
  });
  reset();
  const pending = service.beforeTurn(session, {});
  await midScan();
  const before = await pending;
  assert.equal(reads, 0);
  assert.equal(Object.keys(before.baseline.files).length, count);
  assert.ok(Object.values(before.baseline.files).every(file => file.beforeBlob));
  assert.equal((await service.collectGarbage()).deleted, 0);
});

test("close drains an accepted capture and does not run a queued baseline after shutdown", async t => {
  const { service, state, session, folder, midScan, reset } = fixture(t);
  const before = await service.beforeTurn(session, {});
  fs.writeFileSync(path.join(folder, "0.txt"), "after");
  reset();
  const capture = service.afterTurn(session, { id: "one" }, {}, before);
  await midScan();
  const queued = service.beforeTurn(session, { id: "two" });
  await service.close();
  assert.equal(Object.keys(state.artifacts).length, 1);
  assert.equal((await capture).artifacts.length, 1);
  assert.equal((await queued).baseline, null);
});
