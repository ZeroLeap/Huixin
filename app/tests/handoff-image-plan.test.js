"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { planHandoffImages } = require("../lib/handoff");
const { MAX_IMAGE_FILE: MAX_FILE, MAX_IMAGE_TOTAL: MAX_TOTAL, MAX_IMAGE_COUNT: MAX_COUNT } = require("../lib/attachments");
const hash = buffer => crypto.createHash("sha256").update(buffer).digest("hex");

function fixture() {
  const records = new Map(), reads = [];
  const add = (id, bytes, patch = {}) => {
    records.set(id, { id, sessionId: "session-a", name: id + ".png", mime: "image/png", kind: "image", bytes: bytes.length,
      buffer: bytes, ...patch }); return id;
  };
  add("old-image", Buffer.from("old synthetic image")); add("source-image", Buffer.from("current synthetic image"));
  add("draft-image", Buffer.from("draft synthetic image")); add("source-text", Buffer.from("text"), { kind: "text", mime: "text/plain" });
  const session = { id: "session-a", messages: [
    { id: "old-request", role: "user", text: "OLD", attachments: [{ id: "old-image" }] },
    { id: "old-reply", role: "agent", status: "completed", engine: "codex", text: "OLD_REPLY" },
    { id: "request-a", role: "user", text: "CURRENT", attachments: [{ id: "source-image" }, { id: "source-text" }] },
    { id: "reply-a", role: "agent", status: "completed", engine: "codex", text: "CURRENT_REPLY", attachments: [] },
  ], draft: "UNSENT", draftAttachments: [{ id: "draft-image" }] };
  const files = { get: id => records.get(id), readImageForTransfer(id, owner) {
    const record = records.get(id); assert.equal(record.sessionId, owner); reads.push(id);
    return { id, name: record.name, kind: record.kind, mime: record.mime, bytes: record.bytes, buffer: record.buffer, sha256: hash(record.buffer) };
  } };
  return { records, reads, session, files, add, options: { session, files, sourceMessageId: "reply-a" } };
}

test("a non-vision source file is never implicitly planned as a native image, even after cleanup", () => {
  const f = fixture();
  const file = f.add("doc", Buffer.from("PDF"), { kind: "file", mime: "application/pdf" });
  f.session.messages[2].attachments = [{ id: file, kind: "file" }];
  assert.deepEqual(planHandoffImages(f.options).images, []);
  assert.throws(() => planHandoffImages({ ...f.options, imageAttachmentIds: [file] }), { statusCode: 400 });
  f.records.delete(file);
  assert.deepEqual(planHandoffImages(f.options).images, []);
  assert.deepEqual(f.reads, []);
});

test("image handoff defaults to only the selected reply request and preserves source state", () => {
  const f = fixture(), before = JSON.stringify(f.session), plan = planHandoffImages(f.options);
  assert.deepEqual(plan.attachmentIds, ["source-image"]); assert.deepEqual(f.reads, ["source-image"]);
  assert.equal(plan.images[0].sha256, hash(f.records.get("source-image").buffer));
  assert.deepEqual(plan.images[0].origin, { sessionId: f.session.id, messageId: "request-a", taskId: null, kind: "source-request" });
  assert.equal(plan.sourceMessageId, "reply-a"); assert.equal(plan.requestMessageId, "request-a");
  assert.equal(Object.hasOwn(plan.images[0], "buffer"), false);
  assert.equal(JSON.stringify(f.session), before); assert.equal(Object.isFrozen(plan.attachmentIds), true);
});

test("explicit image selection can opt out or choose the current draft but never unrelated history or foreign owners", () => {
  const f = fixture();
  assert.deepEqual(planHandoffImages({ ...f.options, imageAttachmentIds: [] }).attachmentIds, []);
  assert.deepEqual(f.reads, []);
  const selected = planHandoffImages({ ...f.options, imageAttachmentIds: ["draft-image"] });
  assert.deepEqual(selected.attachmentIds, ["draft-image"]);
  assert.deepEqual(selected.images[0].origin, { sessionId: f.session.id, messageId: null, taskId: null, kind: "explicit-draft-selection" });
  for (const imageAttachmentIds of [["old-image"], ["missing-image"], ["__proto__"], ["source-text"], "source-image", null]) {
    assert.throws(() => planHandoffImages({ ...f.options, imageAttachmentIds }), error => [400, 403].includes(error.statusCode));
  }
  f.records.get("source-image").sessionId = "foreign-session";
  assert.throws(() => planHandoffImages(f.options), error => error.statusCode === 403);
});

test("source task image selection binds the exact accepted task, owner and response", () => {
  const f = fixture(), source = f.session.messages.at(-1); source.taskId = "source-task";
  const sourceTask = { id: source.taskId, sessionId: f.session.id, responseMessageId: source.id, status: "completed",
    input: { sessionId: f.session.id, engine: "codex", attachments: ["source-image"] } };
  const plan = planHandoffImages({ ...f.options, sourceTask });
  assert.equal(plan.sourceTaskId, sourceTask.id); assert.equal(plan.images[0].origin.taskId, sourceTask.id);
  assert.equal(plan.images[0].origin.kind, "source-task");
  for (const patch of [{ id: "other-task" }, { sessionId: "foreign-session" }, { responseMessageId: "old-reply" }, { status: "failed" },
    { input: { engine: "other", attachments: ["source-image"] } }]) {
    assert.throws(() => planHandoffImages({ ...f.options, sourceTask: { ...sourceTask, ...patch } }), error => error.statusCode === 409);
  }
  assert.throws(() => planHandoffImages(f.options), error => error.statusCode === 409);
  assert.deepEqual(planHandoffImages({ ...f.options, imageAttachmentIds: [] }).attachmentIds, []);
});

test("an accepted source image reference is preserved with the same string and object identity contract as send", () => {
  for (const references of [["source-image"], [{ id: "source-image" }], [null, "", { path: "ignored-reference" }, "source-image", { id: "source-image" }]]) {
    const f = fixture(), source = f.session.messages.at(-1); source.taskId = "source-task";
    const sourceTask = { id: source.taskId, sessionId: f.session.id, responseMessageId: source.id, status: "completed",
      input: { engine: "codex", attachments: [], references } };
    const plan = planHandoffImages({ ...f.options, sourceTask });
    assert.deepEqual(plan.attachmentIds, ["source-image"]); assert.deepEqual(f.reads, ["source-image"]);
    assert.equal(plan.images[0].origin.kind, "source-task"); assert.equal(plan.sourceTaskId, sourceTask.id);
  }
});

test("image selection de-duplicates IDs and content and keeps a content-version digest", () => {
  const f = fixture(); f.add("same-content", f.records.get("source-image").buffer);
  f.session.messages[2].attachments.push({ id: "same-content" });
  const plan = planHandoffImages({ ...f.options, imageAttachmentIds: ["source-image", "source-image", "same-content"] });
  assert.deepEqual(plan.attachmentIds, ["source-image"]); assert.equal(plan.deduplicatedCount, 1);
  assert.equal(plan.totalBytes, f.records.get("source-image").bytes);
  assert.equal(planHandoffImages({ ...f.options, imageAttachmentIds: ["source-image", "same-content"], imageSelectionDigest: plan.selectionDigest }).selectionDigest, plan.selectionDigest);
  f.records.get("source-image").buffer = Buffer.from("changed synthetic image");
  f.records.get("source-image").bytes = f.records.get("source-image").buffer.length;
  assert.throws(() => planHandoffImages({ ...f.options, imageAttachmentIds: ["source-image", "same-content"], imageSelectionDigest: plan.selectionDigest }), error => error.statusCode === 409);
  assert.throws(() => planHandoffImages({ ...f.options, imageSelectionDigest: "not-a-digest" }), error => error.statusCode === 400);
});

test("no-image plans require no reader but selected images fail closed without a secure reader", () => {
  const f = fixture(); delete f.files.readImageForTransfer;
  assert.deepEqual(planHandoffImages({ ...f.options, imageAttachmentIds: [] }).attachmentIds, []);
  assert.throws(() => planHandoffImages(f.options), error => error.statusCode === 501);
  f.session.messages[2].attachments = [{ id: "source-text" }];
  assert.deepEqual(planHandoffImages(f.options).attachmentIds, []);
});

test("legacy text-only handoff does not require a missing task while source-image uncertainty stays blocked", () => {
  const f = fixture(); f.session.messages.at(-1).taskId = "removed-task";
  f.session.messages[2].attachments = [{ id: "source-text" }]; delete f.files.readImageForTransfer;
  assert.deepEqual(planHandoffImages(f.options).attachmentIds, []);
  assert.deepEqual(planHandoffImages({ ...f.options, sourceTask: { id: "other-task", status: "failed" } }).attachmentIds, []);
  f.session.messages[2].attachments = [{ id: "source-text", kind: "text" }]; f.records.delete("source-text");
  assert.deepEqual(planHandoffImages(f.options).attachmentIds, [], "a known old text attachment is outside this image selection, even after removal");
  f.session.messages[2].attachments = [{ id: "source-image" }];
  assert.throws(() => planHandoffImages(f.options), error => error.statusCode === 409);
  const explicitDraft = fixture(); explicitDraft.session.messages.at(-1).taskId = "removed-task";
  assert.deepEqual(planHandoffImages({ ...explicitDraft.options, imageAttachmentIds: ["draft-image"] }).attachmentIds, ["draft-image"]);
});

test("source metadata or byte changes during a secure read reject the selection", () => {
  for (const mutation of [record => { record.name = "changed.png"; }, record => { record.sessionId = "foreign-session"; },
    record => { record.bytes++; }]) {
    const f = fixture(), read = f.files.readImageForTransfer;
    f.files.readImageForTransfer = (id, owner) => { const value = read(id, owner); mutation(f.records.get(id)); return value; };
    assert.throws(() => planHandoffImages(f.options), error => error.statusCode === 409);
  }
  const f = fixture(), read = f.files.readImageForTransfer;
  f.files.readImageForTransfer = (id, owner) => ({ ...read(id, owner), sha256: "0".repeat(64) });
  assert.throws(() => planHandoffImages(f.options), error => error.statusCode === 409);
});

test("image selection enforces per-file, aggregate and count limits after de-duplication", () => {
  const one = fixture(); one.records.get("source-image").bytes = MAX_FILE + 1;
  assert.throws(() => planHandoffImages(one.options), error => error.statusCode === 400);
  const many = fixture(); many.session.messages[2].attachments = [];
  for (let index = 0; index <= MAX_COUNT; index++) {
    const id = many.add("image-" + index, Buffer.from("unique-" + index)); many.session.messages[2].attachments.push({ id });
  }
  assert.throws(() => planHandoffImages(many.options), error => error.statusCode === 400);
  const total = fixture(); total.session.messages[2].attachments = [];
  for (let index = 0; index <= Math.floor(MAX_TOTAL / MAX_FILE); index++) {
    const id = total.add("large-" + index, Buffer.alloc(MAX_FILE, index)); total.session.messages[2].attachments.push({ id });
  }
  assert.throws(() => planHandoffImages(total.options), error => error.statusCode === 400);
});

test("legacy reply selection never scans across another agent or accepts an uncompleted or ambiguous reply", () => {
  const f = fixture(); f.session.messages.splice(2, 1);
  assert.deepEqual(planHandoffImages(f.options).attachmentIds, []);
  const incomplete = fixture(); incomplete.session.messages.at(-1).status = "running";
  assert.throws(() => planHandoffImages(incomplete.options), error => error.statusCode === 400);
  const duplicate = fixture(); duplicate.session.messages.push({ ...duplicate.session.messages.at(-1) });
  assert.throws(() => planHandoffImages(duplicate.options), error => error.statusCode === 400);
});
