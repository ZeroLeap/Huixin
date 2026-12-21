"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { tmpDir } = require("./helpers");
const { createArtifactService, inspectProjectPath, snapshotProject } = require("../lib/artifacts");
const { attachRevert } = require("../lib/revert");
const { touchSession } = require("../lib/store");
const { sha256Buffer } = require("../../probes/lib/files");

const INITIAL_TIME = Date.parse("2026-10-13T06:30:00.000Z");

function fixture(t, options) {
  const root = tmpDir("artifact-revert");
  const project = path.join(root, "project");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(project);
  fs.mkdirSync(dataDir);
  let clock = INITIAL_TIME;
  const session = { id: "s_test", project, executionMode: "project", messages: [], rev: 7, lastActivityAt: "2026-10-12T00:00:00.000Z" };
  const state = { sessions: { [session.id]: session }, tasks: {}, artifacts: {}, settings: { executionMode: "project" } };
  const emitted = [];
  const relay = {
    store: { state, dataDir, save() {} }, jobs: new Map(), now: () => clock,
    saveNow() { this.saved = (this.saved || 0) + 1; }, saveSoon() {},
    touchSession(current, opts) { touchSession(current, opts); },
    emitSession(current) { emitted.push({ type: "session", rev: current.rev }); },
    emitSessionEvent(id, type, payload) { emitted.push({ type, id, payload }); },
    emitTask(task) { emitted.push({ type: "task", taskId: task.id }); },
  };
  const service = createArtifactService(relay, { timer: false, now: () => clock, ...options });
  attachRevert(relay, { artifacts: service });
  const fakeAgent = { async runTurn(work) { work(); return { status: "completed", text: "假智能体完成" }; } };
  async function turn(work, taskId = "t_test") {
    const task = { id: taskId, sessionId: session.id, status: "running", input: { engine: "fake", executionMode: "project" } };
    state.tasks[taskId] = task;
    const message = { id: `m_${taskId}`, role: "agent", taskId };
    const extra = { taskId, executionMode: "project" };
    const before = await service.beforeTurn(session, message, extra);
    Object.assign(message, await fakeAgent.runTurn(work));
    const after = await service.afterTurn(session, message, extra, before);
    assert.equal(after.error, null);
    task.status = "completed";
    task.artifactIds = after.artifacts.map((rec) => rec.id);
    session.messages.push(message);
    return { task, before, after, message };
  }
  function write(rel, bytes) {
    const abs = path.join(project, ...rel.split("/"));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, bytes);
  }
  t.after(async () => {
    await service.close();
    // The cleanup target is this exact randomly generated fixture directory.
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("agent-relay-app-artifact-revert-"));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, project, dataDir, state, session, relay, service, turn, write, emitted, advance(ms) { clock += ms; } };
}

function blobFiles(dataDir) {
  const root = path.join(dataDir, "artifacts", "blobs");
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).flatMap((prefix) => {
    const dir = path.join(root, prefix);
    if (!fs.lstatSync(dir).isDirectory() || fs.lstatSync(dir).isSymbolicLink()) return [];
    return fs.readdirSync(dir).filter((name) => /^[a-f0-9]{64}$/.test(name)).map((name) => path.join(dir, name));
  });
}

// Some Windows test hosts deny junction creation (EPERM). In that case expose
// the same lstat/Dirent metadata deterministically without granting privileges.
function directoryLink(t, target, link) {
  try {
    fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    return;
  } catch (err) {
    if (err.code !== "EPERM" && err.code !== "ENOSYS" && err.code !== "EACCES") throw err;
  }
  fs.mkdirSync(link);
  const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  const nativeLstat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", function (abs, ...args) {
    const stat = nativeLstat.call(this, abs, ...args);
    if (!same(abs, link)) return stat;
    const simulated = Object.create(stat);
    simulated.isSymbolicLink = () => true;
    return simulated;
  });
  const nativeReaddir = fs.promises.readdir;
  t.mock.method(fs.promises, "readdir", async function (abs, options) {
    const entries = await nativeReaddir.call(this, abs, options);
    if (!same(abs, path.dirname(link)) || !options || !options.withFileTypes) return entries;
    return entries.map((entry) => {
      if (entry.name !== path.basename(link)) return entry;
      const simulated = Object.create(entry);
      simulated.isSymbolicLink = () => true;
      simulated.isDirectory = () => false;
      return simulated;
    });
  });
}

test("revert restores added, modified binary, and deleted non-UTF8 bytes including missing parents", async (t) => {
  const f = fixture(t);
  const oldBinary = Buffer.from([0, 255, 254, 13, 10, 11, 128]);
  const oldDeleted = Buffer.alloc(300 * 1024, 0xfe);
  f.write("image.bin", oldBinary);
  f.write("nested/deeper/gone.bin", oldDeleted);
  const { after } = await f.turn(() => {
    f.write("image.bin", Buffer.from([1, 2, 0, 255]));
    fs.unlinkSync(path.join(f.project, "nested", "deeper", "gone.bin"));
    fs.rmdirSync(path.join(f.project, "nested", "deeper"));
    fs.rmdirSync(path.join(f.project, "nested"));
    f.write("new.txt", "新建文件\r\n");
  });
  assert.equal(after.artifacts.length, 3);
  assert.ok(after.artifacts.every((rec) => rec.revertable));
  const removed = after.artifacts.find((rec) => rec.action === "deleted");
  assert.equal(removed.beforeBlob, true);
  assert.equal(removed.beforeSha256, sha256Buffer(oldDeleted));
  assert.equal(removed.afterSha256, null);
  assert.equal(f.relay.previewTaskRevert("t_test").canRevert, true);
  const result = f.relay.revertTask("t_test");
  assert.equal(result.files.filter((file) => file.reverted).length, 3);
  assert.equal(result.skipped.length, 0);
  assert.deepEqual(fs.readFileSync(path.join(f.project, "image.bin")), oldBinary);
  assert.deepEqual(fs.readFileSync(path.join(f.project, "nested", "deeper", "gone.bin")), oldDeleted);
  assert.equal(fs.existsSync(path.join(f.project, "new.txt")), false);
});

test("manual modification is a preview conflict and aborts every file change", async (t) => {
  const f = fixture(t);
  f.write("a.txt", "before");
  f.write("deleted.txt", "deleted-before");
  await f.turn(() => {
    f.write("a.txt", "after");
    f.write("new.txt", "added-after");
    fs.unlinkSync(path.join(f.project, "deleted.txt"));
  });
  f.write("a.txt", "manual-edit");
  const preview = f.relay.previewTaskRevert("t_test");
  assert.equal(preview.canRevert, false);
  assert.equal(preview.files.find((file) => file.relPath === "a.txt").conflict, true);
  assert.throws(() => f.relay.revertTask("t_test"), (err) => err.statusCode === 409 && err.conflicts.includes("a.txt"));
  assert.equal(fs.readFileSync(path.join(f.project, "a.txt"), "utf8"), "manual-edit");
  assert.equal(fs.readFileSync(path.join(f.project, "new.txt"), "utf8"), "added-after");
  assert.equal(fs.existsSync(path.join(f.project, "deleted.txt")), false);
  assert.equal(f.state.tasks.t_test.revertedAt, undefined);
  assert.equal(f.session.rev, 7);
});

test("recreated deleted path conflicts before any added file can be removed", async (t) => {
  const f = fixture(t);
  f.write("gone.txt", "old");
  await f.turn(() => { fs.unlinkSync(path.join(f.project, "gone.txt")); f.write("new.txt", "new"); });
  f.write("gone.txt", "manual-recreated");
  assert.equal(f.relay.previewTaskRevert("t_test").canRevert, false);
  assert.throws(() => f.relay.revertTask("t_test"), (err) => err.statusCode === 409 && err.conflicts.includes("gone.txt"));
  assert.equal(fs.readFileSync(path.join(f.project, "gone.txt"), "utf8"), "manual-recreated");
  assert.equal(fs.existsSync(path.join(f.project, "new.txt")), true);
});

test("files above 4MB are explicitly skipped while safe files can be reverted", async (t) => {
  const f = fixture(t);
  f.write("large.bin", Buffer.alloc(4 * 1024 * 1024 + 1, 1));
  f.write("small.txt", "old");
  const { after } = await f.turn(() => {
    f.write("large.bin", Buffer.alloc(4 * 1024 * 1024 + 2, 2));
    f.write("small.txt", "new");
  });
  const big = after.artifacts.find((rec) => rec.relPath === "large.bin");
  assert.equal(big.revertable, false);
  assert.equal(big.beforeBlob, false);
  assert.match(big.revertNote, /4MB/);
  const result = f.relay.revertTask("t_test");
  assert.deepEqual(result.skipped.map((file) => file.relPath), ["large.bin"]);
  assert.match(result.skipped[0].note, /4MB/);
  assert.equal(fs.readFileSync(path.join(f.project, "large.bin"))[0], 2);
  assert.equal(fs.readFileSync(path.join(f.project, "small.txt"), "utf8"), "old");
});

test("revert writes timestamped system activity once and is idempotent", async (t) => {
  const f = fixture(t);
  await f.turn(() => f.write("new.txt", "new"));
  f.advance(10_000);
  const result = f.relay.revertTask("t_test");
  assert.equal(result.revertedAt, "2026-10-13T06:30:10.000Z");
  assert.equal(f.session.lastActivityAt, result.revertedAt);
  assert.equal(f.session.updatedAt, result.revertedAt);
  assert.equal(f.session.rev, 8);
  const messages = f.session.messages.filter((msg) => msg.kind === "revert");
  assert.equal(messages.length, 1);
  assert.equal(messages[0].role, "system");
  assert.equal(messages[0].taskId, "t_test");
  assert.equal(messages[0].createdAt, result.revertedAt);
  assert.ok(f.emitted.some((event) => event.type === "task"));
  assert.ok(f.emitted.some((event) => event.type === "revert"));
  assert.throws(() => f.relay.revertTask("t_test"), (err) => err.statusCode === 409 && err.message === "这一轮已经撤销过");
  assert.equal(f.session.rev, 8);
  assert.equal(f.session.messages.filter((msg) => msg.kind === "revert").length, 1);
  assert.equal(f.relay.previewTaskRevert("t_test").canRevert, false);
});

test("queued/running/stopping tasks and direct session jobs block revert", async (t) => {
  const f = fixture(t);
  await f.turn(() => f.write("new.txt", "new"));
  for (const status of ["queued", "running", "stopping"]) {
    f.state.tasks.other = { id: "other", sessionId: f.session.id, status };
    assert.equal(f.relay.previewTaskRevert("t_test").canRevert, false);
    assert.throws(() => f.relay.revertTask("t_test"), (err) => err.statusCode === 409 && err.message === "请先等当前任务结束");
  }
  delete f.state.tasks.other;
  f.relay.jobs.set(f.session.id, { sessionId: f.session.id });
  assert.throws(() => f.relay.revertTask("t_test"), /请先等当前任务结束/);
  f.relay.jobs.clear();
  f.session.busy = true;
  assert.throws(() => f.relay.revertTask("t_test"), /请先等当前任务结束/);
  f.session.busy = false;
  f.state.tasks.other = { id: "other", sessionId: "other-session", status: "queued" };
  assert.equal(f.relay.previewTaskRevert("t_test").canRevert, true);
});

test("same-project native writers block revert while read-only and other-project jobs permit it", async (t) => {
  const f = fixture(t);
  await f.turn(() => f.write("new.txt", "new"));
  f.state.sessions.other = { id: "other", project: path.join(f.project, "."), executionMode: "project" };
  for (const executionMode of ["project", "full"]) {
    f.relay.jobs.set("other", { sessionId: "other", project: f.state.sessions.other.project, executionMode });
    assert.equal(f.relay.previewTaskRevert("t_test").canRevert, false);
    assert.throws(() => f.relay.revertTask("t_test"), (err) => err.statusCode === 409 && err.message === "请先等当前任务结束");
  }
  f.relay.jobs.set("other", { sessionId: "other", project: f.project, executionMode: "read-only" });
  assert.equal(f.relay.previewTaskRevert("t_test").canRevert, true);
  const elsewhere = path.join(f.root, "elsewhere");
  fs.mkdirSync(elsewhere);
  f.relay.jobs.set("other", { sessionId: "other", project: elsewhere, executionMode: "project" });
  assert.equal(f.relay.previewTaskRevert("t_test").canRevert, true);
  f.relay.jobs.clear();
  f.state.tasks.writer = { id: "writer", sessionId: "other", status: "running", input: { executionMode: "project" } };
  assert.throws(() => f.relay.revertTask("t_test"), /请先等当前任务结束/);
  f.state.tasks.writer.input.executionMode = "read-only";
  assert.equal(f.relay.previewTaskRevert("t_test").canRevert, true);
  assert.equal(fs.existsSync(path.join(f.project, "new.txt")), true);
});

test("parent junction/symlink escaping the project blocks every mutation", async (t) => {
  const f = fixture(t);
  const outside = path.join(f.root, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "file.txt"), "outside-important");
  f.write("src/file.txt", "before");
  await f.turn(() => { f.write("src/file.txt", "after"); f.write("new.txt", "new"); });
  fs.unlinkSync(path.join(f.project, "src", "file.txt"));
  fs.rmdirSync(path.join(f.project, "src"));
  directoryLink(t, outside, path.join(f.project, "src"));
  const preview = f.relay.previewTaskRevert("t_test");
  const unsafe = preview.files.find((file) => file.relPath === "src/file.txt");
  assert.equal(unsafe.conflict, true);
  assert.equal(unsafe.revertable, false);
  assert.match(unsafe.note, /符号链接/);
  assert.throws(() => f.relay.revertTask("t_test"), (err) => err.statusCode === 409 && err.conflicts.includes("src/file.txt"));
  assert.equal(fs.readFileSync(path.join(outside, "file.txt"), "utf8"), "outside-important");
  assert.equal(fs.existsSync(path.join(f.project, "new.txt")), true);
});

test("links back inside the project are also refused and never scanned recursively", (t) => {
  const f = fixture(t);
  f.write("real/file.txt", "inside");
  directoryLink(t, path.join(f.project, "real"), path.join(f.project, "linked"));
  const snap = snapshotProject(f.project);
  assert.equal(snap.files.linked.skipped, "symlink");
  assert.equal(snap.files["linked/file.txt"], undefined);
  assert.equal(inspectProjectPath(f.project, "linked/file.txt").ok, false);
});

test("forged traversal/absolute paths are rejected before valid files change", async (t) => {
  const f = fixture(t);
  await f.turn(() => f.write("safe.txt", "safe"));
  const original = Object.values(f.state.artifacts)[0];
  const outside = path.join(f.root, "outside.txt");
  fs.writeFileSync(outside, "outside");
  for (const relPath of ["../outside.txt", outside, "C:\\outside.txt", "safe.txt:stream", "a/../safe.txt"]) {
    f.state.artifacts.forged = { ...original, id: "forged", relPath, path: outside };
    assert.equal(f.relay.previewTaskRevert("t_test").canRevert, false);
    assert.throws(() => f.relay.revertTask("t_test"), (err) => err.statusCode === 409 && err.conflicts.includes(relPath));
    assert.equal(fs.readFileSync(outside, "utf8"), "outside");
    assert.equal(fs.readFileSync(path.join(f.project, "safe.txt"), "utf8"), "safe");
  }
});

test("changed session project cannot restore artifacts into a different directory", async (t) => {
  const f = fixture(t);
  f.write("x.txt", "before");
  await f.turn(() => f.write("x.txt", "after"));
  const alternate = path.join(f.root, "alternate");
  fs.mkdirSync(alternate);
  fs.writeFileSync(path.join(alternate, "x.txt"), "after");
  f.session.project = alternate;
  assert.equal(f.relay.previewTaskRevert("t_test").canRevert, false);
  assert.throws(() => f.relay.revertTask("t_test"), (err) => err.statusCode === 409 && err.conflicts.includes("x.txt"));
  assert.equal(fs.readFileSync(path.join(alternate, "x.txt"), "utf8"), "after");
});

test("content-addressed baselines deduplicate across files and turns", async (t) => {
  const f = fixture(t);
  f.write("a.bin", Buffer.from([0, 255, 1]));
  f.write("b.bin", Buffer.from([0, 255, 1]));
  const first = await f.service.beforeTurn(f.session, {}, { executionMode: "project" });
  const second = await f.service.beforeTurn(f.session, {}, { executionMode: "project" });
  const files = blobFiles(f.dataDir);
  assert.equal(files.length, 1);
  assert.equal(path.basename(path.dirname(files[0])), path.basename(files[0]).slice(0, 2));
  assert.equal(first.baseline.files["a.bin"].beforeBlob, true);
  assert.equal(second.baseline.files["b.bin"].beforeBlob, true);
  assert.deepEqual(fs.readFileSync(files[0]), Buffer.from([0, 255, 1]));
  assert.equal(fs.readdirSync(path.dirname(files[0])).some((name) => name.endsWith(".tmp")), false);
});

test("64MB baseline write budget marks excess files and dedup does not consume it again", async (t) => {
  const f = fixture(t, { maxBaselineTotal: 9 });
  f.write("a.txt", "1234");
  f.write("b.txt", "1234567");
  f.write("c.txt", "1234");
  const { before, after } = await f.turn(() => {
    f.write("a.txt", "a"); f.write("b.txt", "b"); f.write("c.txt", "c");
  });
  assert.equal(before.baseline.files["a.txt"].beforeBlob, true);
  assert.equal(before.baseline.files["b.txt"].beforeBlob, false);
  assert.equal(before.baseline.files["c.txt"].beforeBlob, true);
  assert.match(after.artifacts.find((rec) => rec.relPath === "b.txt").revertNote, /64MB/);
  const result = f.relay.revertTask("t_test");
  assert.deepEqual(result.skipped.map((file) => file.relPath), ["b.txt"]);
  assert.equal(fs.readFileSync(path.join(f.project, "b.txt"), "utf8"), "b");
  assert.equal(fs.readFileSync(path.join(f.project, "a.txt"), "utf8"), "1234");
  assert.equal(fs.readFileSync(path.join(f.project, "c.txt"), "utf8"), "1234");
});

test("capture-size truncation keeps hashes but never claims safe revert", async (t) => {
  const f = fixture(t, { maxCaptureTotal: 1 });
  f.write("x.txt", "before");
  const { after } = await f.turn(() => f.write("x.txt", "after"));
  assert.equal(after.artifacts[0].revertable, false);
  assert.equal(after.artifacts[0].afterSha256, sha256Buffer(Buffer.from("after")));
  assert.match(after.artifacts[0].revertNote, /捕获上限/);
  assert.equal(f.relay.previewTaskRevert("t_test").canRevert, false);
});

test("incomplete scan never permits a guessed partial-baseline revert", async (t) => {
  const f = fixture(t, { maxFiles: 1 });
  f.write("a.txt", "a"); f.write("b.txt", "b");
  const { after } = await f.turn(() => f.write("a.txt", "after-a"));
  assert.ok(after.artifacts.length > 0);
  assert.ok(after.artifacts.every((rec) => !rec.revertable));
  assert.match(after.artifacts[0].revertNote, /扫描被截断/);
  assert.equal(f.relay.previewTaskRevert("t_test").canRevert, false);
});

test("missing/corrupt baseline blobs are skipped with a concrete reason", async (t) => {
  const f = fixture(t);
  f.write("missing.txt", "old-missing"); f.write("corrupt.txt", "old-corrupt");
  const { after } = await f.turn(() => {
    f.write("missing.txt", "new-missing"); f.write("corrupt.txt", "new-corrupt"); f.write("safe-new.txt", "safe");
  });
  fs.unlinkSync(f.service.blobPath(after.artifacts.find((rec) => rec.relPath === "missing.txt").beforeSha256));
  fs.writeFileSync(f.service.blobPath(after.artifacts.find((rec) => rec.relPath === "corrupt.txt").beforeSha256), "corruption");
  const preview = f.relay.previewTaskRevert("t_test");
  assert.equal(preview.canRevert, true);
  assert.equal(preview.files.filter((file) => !file.revertable).length, 2);
  const result = f.relay.revertTask("t_test");
  assert.equal(result.skipped.length, 2);
  assert.ok(result.skipped.every((file) => /缺失或损坏/.test(file.note)));
  assert.equal(fs.readFileSync(path.join(f.project, "missing.txt"), "utf8"), "new-missing");
  assert.equal(fs.readFileSync(path.join(f.project, "corrupt.txt"), "utf8"), "new-corrupt");
});

test("GC removes expired unreferenced blobs and retains artifact references", async (t) => {
  const f = fixture(t);
  f.write("changed.txt", "referenced"); f.write("unchanged.txt", "unreferenced");
  const { after } = await f.turn(() => f.write("changed.txt", "after"));
  const referenced = f.service.blobPath(after.artifacts[0].beforeSha256);
  const unused = f.service.blobPath(sha256Buffer(Buffer.from("unreferenced")));
  const old = new Date("2000-01-01T00:00:00Z");
  fs.utimesSync(referenced, old, old); fs.utimesSync(unused, old, old);
  const gc = await f.service.collectGarbage();
  assert.equal(gc.deleted, 1);
  assert.equal(fs.existsSync(unused), false);
  assert.equal(fs.existsSync(referenced), true);
  assert.equal(f.relay.previewTaskRevert("t_test").canRevert, true);
});

test("GC capacity pressure preserves active baselines then releases completed unreferenced blobs", async (t) => {
  const f = fixture(t, { maxBlobBytes: 0 });
  f.write("same.txt", "pinned");
  const message = { id: "pending-message" };
  const baseline = await f.service.beforeTurn(f.session, message, { executionMode: "project" });
  const blob = f.service.blobPath(baseline.baseline.files["same.txt"].sha256);
  assert.equal((await f.service.collectGarbage()).deleted, 0);
  assert.equal(fs.existsSync(blob), true);
  await f.service.afterTurn(f.session, message, { executionMode: "project" }, baseline);
  assert.equal((await f.service.collectGarbage()).deleted, 1);
  assert.equal(fs.existsSync(blob), false);
});

test("discarded pre-turn snapshots release pins without capturing files or recording activity", async (t) => {
  const f = fixture(t, { maxBlobBytes: 0 });
  f.write("x.txt", "old");
  const before = await f.service.beforeTurn(f.session, {}, { executionMode: "project" });
  const blob = f.service.blobPath(before.baseline.files["x.txt"].sha256);
  assert.equal((await f.service.collectGarbage()).deleted, 0);
  f.service.discardBeforeTurn(f.session, {}, before);
  assert.equal((await f.service.collectGarbage()).deleted, 1);
  assert.equal(fs.existsSync(blob), false);
  assert.equal(Object.keys(f.state.artifacts).length, 0);
  assert.equal(f.session.rev, 7);
  assert.equal(f.session.lastActivityAt, "2026-10-12T00:00:00.000Z");
});

test("GC rechecks live pins after asynchronous scanning before unlinking a newly used blob", async (t) => {
  const f = fixture(t, { maxBlobBytes: 0 });
  f.write("x.txt", "old");
  await f.turn(() => {});
  const blob = f.service.blobPath(sha256Buffer(Buffer.from("old")));
  const nativeLstat = fs.promises.lstat;
  let unblock;
  let announce;
  const reached = new Promise((resolve) => { announce = resolve; });
  const pending = new Promise((resolve) => { unblock = resolve; });
  t.mock.method(fs.promises, "lstat", async function (abs, options) {
    const stat = await nativeLstat.call(this, abs, options);
    if (path.resolve(abs) === path.resolve(blob)) { announce(); await pending; }
    return stat;
  });
  const collection = f.service.collectGarbage();
  await reached;
  const baseline = await f.service.beforeTurn(f.session, {}, { executionMode: "project" });
  assert.equal(baseline.baseline.files["x.txt"].beforeBlob, true);
  unblock();
  assert.equal((await collection).deleted, 0);
  assert.equal(fs.existsSync(blob), true);
});

test("an old referenced blob gets a new grace period when its final record disappears", async (t) => {
  const f = fixture(t);
  f.write("x.txt", "old");
  const { after } = await f.turn(() => f.write("x.txt", "new"));
  const blob = f.service.blobPath(after.artifacts[0].beforeSha256);
  fs.utimesSync(blob, new Date("2000-01-01T00:00:00Z"), new Date("2000-01-01T00:00:00Z"));
  await f.service.collectGarbage();
  f.state.artifacts = {};
  f.advance(24 * 60 * 60 * 1000);
  assert.equal((await f.service.collectGarbage()).deleted, 0);
  f.advance(31 * 24 * 60 * 60 * 1000);
  assert.equal((await f.service.collectGarbage()).deleted, 1);
  assert.equal(fs.existsSync(blob), false);
});

test("GC never deletes referenced blobs even when capacity exceeds its limit", async (t) => {
  const f = fixture(t, { maxBlobBytes: 0 });
  f.write("x.txt", "old");
  const { after } = await f.turn(() => f.write("x.txt", "new"));
  assert.equal((await f.service.collectGarbage()).deleted, 0);
  assert.equal(fs.existsSync(f.service.blobPath(after.artifacts[0].beforeSha256)), true);
});

test("GC skips junction/symlink prefixes rather than traversing outside storage", async (t) => {
  const f = fixture(t, { maxBlobBytes: 0 });
  const outside = path.join(f.root, "outside-blobs");
  fs.mkdirSync(outside);
  const hash = "aa" + "1".repeat(62);
  fs.writeFileSync(path.join(outside, hash), "outside");
  const blobs = path.join(f.dataDir, "artifacts", "blobs");
  fs.mkdirSync(blobs);
  directoryLink(t, outside, path.join(blobs, "aa"));
  assert.equal((await f.service.collectGarbage()).deleted, 0);
  assert.equal(fs.readFileSync(path.join(outside, hash), "utf8"), "outside");
});

test("startup/day GC uses injected nonblocking timers and clears both on close", async (t) => {
  const handles = [];
  const cleared = [];
  function timer(kind) {
    return (fn, ms) => {
      const handle = { kind, fn, ms, unref() { this.unreferenced = true; } };
      handles.push(handle);
      return handle;
    };
  }
  const f = fixture(t, {
    timer: true, setTimeout: timer("startup"), setInterval: timer("daily"),
    clearTimeout(handle) { cleared.push(handle.kind); }, clearInterval(handle) { cleared.push(handle.kind); },
    maxBlobBytes: 0,
  });
  assert.equal(handles.length, 2);
  assert.equal(handles[0].ms, 45000);
  assert.equal(handles[1].ms, 24 * 60 * 60 * 1000);
  assert.ok(handles.every((handle) => handle.unreferenced));
  await f.turn(() => f.write("new.txt", "new"));
  handles[1].fn();
  await f.service.collectGarbage();
  await f.service.close();
  assert.deepEqual(cleared.sort(), ["daily", "startup"]);
});

test("read-only tasks and legacy/no-artifact tasks report no reversible files", async (t) => {
  const f = fixture(t);
  const before = await f.service.beforeTurn(f.session, {}, { executionMode: "read-only" });
  assert.equal(before.baseline, null);
  f.state.tasks.empty = { id: "empty", sessionId: f.session.id, status: "completed" };
  assert.deepEqual(f.relay.previewTaskRevert("empty"), { taskId: "empty", files: [], canRevert: false });
  assert.throws(() => f.relay.revertTask("empty"), (err) => err.statusCode === 409);
  assert.throws(() => f.relay.previewTaskRevert("missing"), (err) => err.statusCode === 404);
});
