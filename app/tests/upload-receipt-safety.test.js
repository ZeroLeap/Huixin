"use strict";
// Independent upload persistence review: only owned temp bytes and injected disk faults.
const { test } = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const vm = require("node:vm");
const { createAttachmentStore } = require("../lib/attachments");
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-upload-review-"));
  t.after(() => { t.mock.restoreAll(); assert.equal(path.dirname(root), path.resolve(os.tmpdir())); assert.match(path.basename(root), /^mh-upload-review-/); fs.rmSync(root, { recursive: true, force: true }); });
  const upload = key => ({ sessionId: "synthetic-owner", name: "synthetic.png", mime: "image/png", data: PNG, currentIds: [], clientRequestId: key });
  return { root, store: createAttachmentStore(root), upload, index: path.join(root, "attachments.json") };
}
const noSpace = () => Object.assign(new Error("SYNTHETIC_INDEX_DISK_FULL"), { code: "ENOSPC" });
function indexWrite(file, root) {
  return typeof file === "string" && path.dirname(path.resolve(file)) === root && path.basename(file).startsWith("attachments.json");
}
function trackedIndexWrites(t, root) {
  const descriptors = new Map(), open = fs.openSync.bind(fs), close = fs.closeSync.bind(fs);
  t.mock.method(fs, "openSync", (file, ...args) => { const fd = open(file, ...args); if (indexWrite(file, root)) descriptors.set(fd, file); return fd; });
  t.mock.method(fs, "closeSync", fd => { try { return close(fd); } finally { descriptors.delete(fd); } });
  return { matches: file => indexWrite(typeof file === "number" ? descriptors.get(file) : file, root), descriptors };
}
test("uncommitted uploads leave no receipt or bytes until a retry commits exactly one record", t => {
  const f = fixture(t), write = fs.writeFileSync.bind(fs), tracked = trackedIndexWrites(t, f.root); let failing = true;
  t.mock.method(fs, "writeFileSync", (file, ...args) => { if (tracked.matches(file) && failing) throw noSpace(); return write(file, ...args); });
  const upload = f.upload("synthetic-uncommitted");
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.throws(() => f.store.add(upload), { code: "ENOSPC" });
    assert.deepEqual(f.store.index, {});
    assert.equal(f.store.uploadReceipt(upload.sessionId, upload.clientRequestId), null);
    assert.deepEqual(fs.readdirSync(f.store.dir), []);
    assert.deepEqual(fs.readdirSync(f.root), ["files"]);
    assert.equal(tracked.descriptors.size, 0);
  }
  failing = false;
  const {id} = f.store.add(upload);
  assert.equal(f.store.add(upload).id, id);
  assert.deepEqual(Object.keys(f.store.index), [id]);
  assert.deepEqual(fs.readdirSync(f.store.dir), [id]);
  const restarted = createAttachmentStore(f.root);
  assert.equal(restarted.add(f.upload("synthetic-uncommitted")).id, id);
});
test("a partial index write failure cannot destroy earlier acknowledged upload receipts", t => {
  const f = fixture(t), previous = f.store.add(f.upload("synthetic-previously-accepted")), before = fs.readFileSync(f.index), write = fs.writeFileSync.bind(fs), tracked = trackedIndexWrites(t, f.root);
  let faulted = false;
  t.mock.method(fs, "writeFileSync", (file, ...args) => {
    if (tracked.matches(file) && !faulted) { faulted = true; write(file, '{"SYNTHETIC_PARTIAL_INDEX"', "utf8"); throw noSpace(); }
    return write(file, ...args);
  });
  assert.throws(() => f.store.add(f.upload("synthetic-new-upload")), { code: "ENOSPC" });
  assert.equal(faulted, true); assert.equal(tracked.descriptors.size, 0);
  assert.equal(fs.readFileSync(f.index).equals(before), true, "the committed index must survive a failed replacement byte for byte");
  assert.deepEqual(Object.keys(f.store.index), [previous.id]);
  assert.deepEqual(fs.readdirSync(f.store.dir), [previous.id]);
  assert.equal(f.store.uploadReceipt("synthetic-owner", "synthetic-new-upload"), null);
  t.mock.restoreAll();
  const restarted = createAttachmentStore(f.root);
  assert.equal(restarted.add(f.upload("synthetic-previously-accepted")).id, previous.id);
});
test("Windows attachment indexes retry the same staged replacement for short-lived locks", {skip: process.platform !== "win32"}, t => {
  const f = fixture(t), rename = fs.renameSync.bind(fs);
  const failures = ["EPERM", "EACCES", "EBUSY"];
  const staged = [];
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === f.index) {
      staged.push(from);
      if (failures.length) throw Object.assign(new Error("synthetic lock"), {code: failures.shift()});
    }
    return rename(from, to);
  });
  const first = f.store.add(f.upload("locked"));
  assert.equal(staged.length, 4);
  assert.equal(new Set(staged).size, 1);
  assert.equal(createAttachmentStore(f.root).add(f.upload("locked")).id, first.id);
  failures.push("EACCES");
  f.store.remove(first.id, "synthetic-owner");
  assert.equal(staged.length, 6);
  assert.deepEqual(createAttachmentStore(f.root).index, {});
  assert.deepEqual(fs.readdirSync(f.store.dir), []);
  assert.deepEqual(fs.readdirSync(f.root).sort(), ["attachments.json", "files"]);
});
test("a persistent index lock exhausts a bounded retry budget and leaves no pending upload", t => {
  const f = fixture(t), request = f.upload("persistent-lock"), rename = fs.renameSync.bind(fs);
  let attempts = 0;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to !== f.index) return rename(from, to);
    attempts++;
    throw Object.assign(new Error("synthetic persistent lock"), {code: "EBUSY"});
  });
  assert.throws(() => f.store.add(request), {code: "EBUSY"});
  assert.equal(attempts, process.platform === "win32" ? 7 : 1);
  assert.equal(f.store.uploadReceipt(request.sessionId, request.clientRequestId), null);
  assert.deepEqual(fs.readdirSync(f.store.dir), []);
  assert.deepEqual(fs.readdirSync(f.root), ["files"]);
  t.mock.restoreAll();
  const retry = f.store.add(request);
  assert.equal(createAttachmentStore(f.root).add(request).id, retry.id);
});
test("failed add/remove replacements preserve acknowledged bytes, receipts and project sources", t => {
  const f = fixture(t);
  const source = path.join(f.root, "original.png"), request = f.upload("original");
  const image = Buffer.from(PNG, "base64");
  fs.writeFileSync(source, image);
  const first = f.store.add(request, {sourcePath: "original.png", hash: "fixture-hash", absoluteSource: source});
  const snapshot = fs.readFileSync(f.index);
  const rename = fs.renameSync.bind(fs);
  let attempts = 0;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === f.index) { attempts++; throw noSpace(); }
    return rename(from, to);
  });
  for (const attempt of [
    () => f.store.add(f.upload("second")),
    () => f.store.add(f.upload(undefined)),
    () => f.store.remove(first.id, request.sessionId),
  ]) {
    assert.throws(attempt, {code: "ENOSPC"});
    assert.deepEqual(fs.readFileSync(f.index), snapshot);
    assert.deepEqual(fs.readdirSync(f.store.dir), [first.id]);
    assert.deepEqual(fs.readdirSync(f.root).sort(), ["attachments.json", "files", "original.png"]);
    for (const store of [f.store, createAttachmentStore(f.root)]) {
      assert.deepEqual(Object.keys(store.index), [first.id]);
      assert.equal(store.uploadReceipt(request.sessionId, "second"), null);
      assert.equal(store.add(request).id, first.id);
      assert.deepEqual(store.readBuffer(first.id), image);
    }
  }
  assert.equal(attempts, 3, "permanent errors must fail immediately");
  t.mock.restoreAll();
  assert.equal(createAttachmentStore(f.root).get(first.id).absoluteSource, source);
  const retry = f.store.add(f.upload("second"));
  f.store.remove(first.id, request.sessionId);
  for (const store of [f.store, createAttachmentStore(f.root)]) {
    assert.equal(store.uploadReceipt(request.sessionId, request.clientRequestId), null);
    assert.equal(store.add(f.upload("second")).id, retry.id);
    assert.deepEqual(Object.keys(store.index), [retry.id]);
  }
  assert.deepEqual(fs.readdirSync(f.store.dir), [retry.id]);
  assert.deepEqual(fs.readFileSync(source), image);
});
test("partial payload write and failed payload deletion cannot publish a phantom success", t => {
  const f = fixture(t), request = f.upload("keep"), first = f.store.add(request);
  const before = fs.readFileSync(f.index);
  const write = fs.writeFileSync.bind(fs);
  t.mock.method(fs, "writeFileSync", file => { write(file, "partial"); throw noSpace(); });
  assert.throws(() => f.store.add(f.upload("partial")), {code: "ENOSPC"});
  t.mock.restoreAll();
  assert.deepEqual(fs.readdirSync(f.store.dir), [first.id]);
  const unlink = fs.unlinkSync.bind(fs);
  t.mock.method(fs, "unlinkSync", file => {
    if (file === path.join(f.store.dir, first.id)) throw Object.assign(new Error("synthetic unlink failure"), {code: "EIO"});
    return unlink(file);
  });
  assert.throws(() => f.store.remove(first.id, request.sessionId), {code: "EIO"});
  assert.deepEqual(fs.readFileSync(f.index), before);
  assert.equal(f.store.add(request).id, first.id);
  assert.equal(createAttachmentStore(f.root).add(request).id, first.id);
});
test("a failed delete compensation reports both errors and keeps receipts aligned with the last committed index", t => {
  const f = fixture(t), request = f.upload("double-fault"), first = f.store.add(request);
  const rename = fs.renameSync.bind(fs), unlink = fs.unlinkSync.bind(fs);
  let denyRollback = false;
  t.mock.method(fs, "unlinkSync", file => {
    if (file !== path.join(f.store.dir, first.id)) return unlink(file);
    denyRollback = true;
    throw Object.assign(new Error("synthetic unlink failure"), {code: "EIO"});
  });
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === f.index && denyRollback) throw noSpace();
    return rename(from, to);
  });
  assert.throws(() => f.store.remove(first.id, request.sessionId), error =>
    error.code === "EIO" && error.attachmentIndexRollbackFailed === true && error.cause?.code === "ENOSPC");
  for (const store of [f.store, createAttachmentStore(f.root)]) {
    assert.deepEqual(store.index, {});
    assert.equal(store.uploadReceipt(request.sessionId, request.clientRequestId), null);
  }
  assert.deepEqual(fs.readFileSync(path.join(f.store.dir, first.id)), Buffer.from(PNG, "base64"));
});
test("retrying a consumed upload receipt cannot reinsert it into a new eight-file draft", t => {
  const f = fixture(t), session = { id: "synthetic-owner", messages: [], draftAttachments: [] };
  let saves = 0, touches = 0;
  const relay = { getSession: id => { assert.equal(id, session.id); return session; }, touchSession() { touches++; }, saveNow() { saves++; } };
  const source = fs.readFileSync(path.join(__dirname, "../lib/relay.js"), "utf8"), start = source.indexOf("  relay.addAttachment = function"), end = source.indexOf("  relay.removeAttachment =", start);
  assert.ok(start >= 0 && end > start);
  vm.runInNewContext(source.slice(start, end), { relay, files: f.store, store: { state: { tasks: {} } }, MAX_COUNT: 8, MAX_TOTAL: 12 * 1024 * 1024 });
  const previous = relay.addAttachment(session.id, f.upload("synthetic-consumed"));
  session.messages.push({ id: "synthetic-user-message", role: "user", attachments: [previous] }); session.draftAttachments = [];
  for (let i = 0; i < 8; i++) relay.addAttachment(session.id, f.upload("synthetic-new-draft-" + i));
  const draft = JSON.stringify(session.draftAttachments), index = fs.readFileSync(f.index), beforeSaves = saves, beforeTouches = touches;
  const receipt = relay.addAttachment(session.id, f.upload("synthetic-consumed"));
  assert.equal(receipt.id, previous.id); assert.equal(JSON.stringify(session.draftAttachments), draft); assert.equal(session.draftAttachments.length, 8);
  assert.equal(saves, beforeSaves); assert.equal(touches, beforeTouches); assert.equal(fs.readFileSync(f.index).equals(index), true);
  assert.equal(Object.keys(f.store.index).length, 9);
});
