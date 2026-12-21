"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { createArtifactService } = require("../lib/artifacts");
const { touchSession } = require("../lib/store");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-revert-review-test-"));
  const project = path.join(root, "project");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(project);
  fs.mkdirSync(dataDir);
  const stamp = "2026-10-13T06:30:00.000Z";
  const session = { id: "review-session", project, executionMode: "project", messages: [], rev: 10, lastActivityAt: "2026-10-01T00:00:00.000Z" };
  const task = { id: "review-task", sessionId: session.id, status: "running" };
  const state = { sessions: { [session.id]: session }, tasks: { [task.id]: task }, artifacts: {}, settings: {} };
  const emitted = [];
  const relay = {
    store: { state, dataDir, save() {} }, jobs: new Map(), now: () => Date.parse(stamp),
    saveSoon() {}, saveNow() {},
    touchSession(s, options) { touchSession(s, options); },
    emitSession() { emitted.push("session"); },
    emitTask() { emitted.push("task"); },
    emitSessionEvent() { emitted.push("event"); },
  };
  const service = createArtifactService(relay, { timer: false, now: relay.now });
  const extra = { executionMode: "project", taskId: task.id };
  function write(rel, text) {
    const abs = path.join(project, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
    return abs;
  }
  async function finish(before) {
    const captured = await service.afterTurn(session, {}, extra, before);
    task.status = "completed";
    return captured;
  }
  t.after(async () => {
    await service.close();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("relay-revert-review-test-"));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, project, session, task, service, extra, write, finish, emitted };
}

test("review: unreadable baseline directory cannot turn existing files into reversible additions", async (t) => {
  const f = fixture(t);
  const kept = f.write("blocked/keep.txt", "existing important file");
  const blocked = path.dirname(kept);
  const original = fs.readdirSync;
  let scanningBaseline = true;
  t.mock.method(fs, "readdirSync", function (dir, ...args) {
    if (scanningBaseline && path.resolve(dir) === blocked) {
      const err = new Error("injected transient directory read failure");
      err.code = "EACCES";
      throw err;
    }
    return original.call(this, dir, ...args);
  });
  const before = await f.service.beforeTurn(f.session, {}, f.extra);
  scanningBaseline = false;
  const after = await f.finish(before);
  assert.equal(before.baseline.truncated, true, "unknown directory contents must make the before scan incomplete");
  assert.ok(after.artifacts.every((record) => !record.revertable));
  assert.equal(f.service.previewRevert(f.task.id).canRevert, false);
  assert.throws(() => f.service.revert(f.task.id), (err) => err.statusCode === 409);
  assert.equal(fs.readFileSync(kept, "utf8"), "existing important file");
  assert.equal(f.session.rev, 10);
});

test("review: transient baseline lstat failure cannot authorize deletion of an existing file", async (t) => {
  const f = fixture(t);
  const kept = f.write("keep.txt", "existing important file");
  const original = fs.lstatSync;
  let scanningBaseline = true;
  t.mock.method(fs, "lstatSync", function (abs, ...args) {
    if (scanningBaseline && path.resolve(abs) === kept) {
      const err = new Error("injected transient stat failure");
      err.code = "EIO";
      throw err;
    }
    return original.call(this, abs, ...args);
  });
  const before = await f.service.beforeTurn(f.session, {}, f.extra);
  scanningBaseline = false;
  const after = await f.finish(before);
  assert.equal(before.baseline.truncated, true, "an unknown baseline entry cannot be treated as absent");
  assert.ok(after.artifacts.every((record) => !record.revertable));
  assert.equal(f.service.previewRevert(f.task.id).canRevert, false);
  assert.throws(() => f.service.revert(f.task.id), (err) => err.statusCode === 409);
  assert.equal(fs.readFileSync(kept, "utf8"), "existing important file");
});

test("review: commit error restores prior file bytes without emitting successful activity", async (t) => {
  const f = fixture(t);
  const modified = f.write("b.txt", "before-b");
  const before = await f.service.beforeTurn(f.session, {}, f.extra);
  const added = f.write("a.txt", "added-a");
  f.write("b.txt", "after-b");
  await f.finish(before);
  const original = fs.renameSync;
  t.mock.method(fs, "renameSync", function (from, to) {
    if (path.resolve(to) === modified && path.basename(from).startsWith(".relay-revert-")) {
      const err = new Error("injected locked target");
      err.code = "EACCES";
      throw err;
    }
    return original.call(this, from, to);
  });
  let failure;
  try { f.service.revert(f.task.id); } catch (err) { failure = err; }
  assert.ok(failure, "the injected commit error must be reported");
  assert.equal(fs.existsSync(added), true, "an earlier added-file removal must be rolled back");
  assert.equal(fs.readFileSync(added, "utf8"), "added-a", "an earlier added-file removal must be rolled back");
  assert.equal(fs.readFileSync(modified, "utf8"), "after-b");
  assert.equal(f.task.revertedAt, undefined);
  assert.equal(f.session.rev, 10);
  assert.equal(f.session.lastActivityAt, "2026-10-01T00:00:00.000Z");
  assert.equal(f.session.messages.length, 0);
  assert.deepEqual(f.emitted, []);
  assert.equal(f.service.previewRevert(f.task.id).canRevert, true, "a failed commit should remain safely retryable");
  assert.match(failure.message, /撤销|恢复|失败|文件/);
});

test("review: staged restoration byte tampering aborts and restores all earlier changes", async (t) => {
  const f = fixture(t);
  const modified = f.write("b.txt", "before-b");
  const before = await f.service.beforeTurn(f.session, {}, f.extra);
  const added = f.write("a.txt", "added-a");
  f.write("b.txt", "after-b");
  await f.finish(before);
  const original = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", function (abs, bytes, options) {
    const result = original.call(this, abs, bytes, options);
    if (typeof abs === "string" && path.basename(abs).startsWith(".relay-revert-restore-")) {
      original.call(this, abs, "tampered restoration bytes");
    }
    return result;
  });
  assert.throws(() => f.service.revert(f.task.id), (err) => err.statusCode === 409 && /临时文件发生变化/.test(err.message));
  assert.equal(fs.readFileSync(added, "utf8"), "added-a");
  assert.equal(fs.readFileSync(modified, "utf8"), "after-b");
  assert.equal(f.task.revertedAt, undefined);
  assert.equal(f.session.rev, 10);
  assert.deepEqual(f.emitted, []);
});

test("review: manual write between commit steps is preserved and earlier changes roll back", async (t) => {
  const f = fixture(t);
  const modified = f.write("b.txt", "before-b");
  const before = await f.service.beforeTurn(f.session, {}, f.extra);
  const added = f.write("a.txt", "added-a");
  f.write("b.txt", "after-b");
  await f.finish(before);
  const original = fs.unlinkSync;
  let injected = false;
  t.mock.method(fs, "unlinkSync", function (abs) {
    const result = original.call(this, abs);
    if (!injected && path.resolve(abs) === added) {
      injected = true;
      fs.writeFileSync(modified, "manual write during revert");
    }
    return result;
  });
  assert.throws(() => f.service.revert(f.task.id), (err) => err.statusCode === 409 && err.conflicts.includes("b.txt"));
  assert.equal(injected, true);
  assert.equal(fs.readFileSync(added, "utf8"), "added-a");
  assert.equal(fs.readFileSync(modified, "utf8"), "manual write during revert");
  assert.equal(f.task.revertedAt, undefined);
  assert.equal(f.session.rev, 10);
  assert.equal(f.session.lastActivityAt, "2026-10-01T00:00:00.000Z");
  assert.deepEqual(f.emitted, []);
});
