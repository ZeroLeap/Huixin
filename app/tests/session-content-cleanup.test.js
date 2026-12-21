"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { createAttachmentStore, classify } = require("../lib/attachments");
const { planSessionContentCleanup: plan, executeSessionContentCleanup: execute } = require("../lib/session-content-cleanup");

// Run destructive cleanup only against synthetic data in a unique temp root.
const evidence = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "mh-session-cleanup-"));

function fixture() {
  const root = fs.mkdtempSync(path.join(evidence, "case-"));
  assert.equal(path.dirname(root), evidence);
  const dataDir = path.join(root, "store");
  const source = path.join(root, "SOURCE");
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, "sentinel.txt"), "PROJECT SOURCE MUST SURVIVE");
  const files = createAttachmentStore(dataDir);
  fs.mkdirSync(path.join(dataDir, "artifacts"));
  const state = {
    sessions: {
      s_root: { id: "s_root", project: source, messages: [], draft: "secret draft", draftAttachments: [] },
      s_child: { id: "s_child", project: source, parentSessionId: "s_root", messages: [], draftAttachments: [] },
      s_keep: { id: "s_keep", project: source, messages: [], draftAttachments: [] },
    },
    order: ["s_root", "s_child", "s_keep"], tasks: {}, workflows: {}, artifacts: {},
    ui: { seen: { s_root: "now", s_child: "now", s_keep: "now" } },
  };
  const relay = { store: { dataDir, state }, files, jobs: new Map(), runtimes: new Map() };
  const upload = (owner = "s_root", bytes = "IMAGE", name = "picture.png", mime = "image/png") => files.add({ sessionId: owner, name, mime, data: Buffer.from(bytes), currentIds: [] });
  const artifact = (id = "art_owned", owner = "s_root", bytes = "CAPTURE", hash = null) => {
    const record = { id, sessionId: owner, path: path.join(source, "sentinel.txt"), hasContent: true, bytes: Buffer.byteLength(bytes) };
    if (hash) { record.beforeBlob = true; record.beforeSha256 = hash; }
    state.artifacts[id] = record;
    fs.writeFileSync(path.join(dataDir, "artifacts", id), bytes);
    return record;
  };
  const blob = (hash, bytes) => {
    const abs = path.join(dataDir, "artifacts", "blobs", hash.slice(0, 2), hash);
    fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, bytes); return abs;
  };
  const sentinel = () => assert.equal(fs.readFileSync(path.join(source, "sentinel.txt"), "utf8"), "PROJECT SOURCE MUST SURVIVE");
  return { root, relay, state, files, source, upload, artifact, blob, sentinel };
}

test("deletes descendants, exact stored bytes/index/state and baseline blobs, preserving project sources", () => {
  const f = fixture();
  const a = f.upload(), b = f.upload("s_child", "TEXT", "note.txt", "text/plain");
  f.state.sessions.s_root.messages.push({ text: "private", attachments: [a] });
  f.state.sessions.s_child.draftAttachments = [b];
  f.state.tasks.t_owned = { sessionId: "s_child", status: "completed", input: { attachments: [b.id] } };
  f.state.workflows.w_owned = { sessionId: "s_root", status: "completed", steps: [{ sessionId: "s_child", status: "completed" }] };
  const hash = "a".repeat(64);
  f.artifact("art_owned", "s_child", "CAPTURE", hash);
  const before = f.blob(hash, "BASELINE");
  const result = execute(f.relay, plan(f.relay, ["s_root"]));
  assert.deepEqual(result, { removedSessionIds: ["s_root", "s_child"], filesDeleted: 4, bytesDeleted: 24, sharedFilesRetained: 0 });
  assert.deepEqual(Object.keys(f.state.sessions), ["s_keep"]);
  assert.deepEqual(f.state.order, ["s_keep"]);
  assert.deepEqual(f.state.ui.seen, { s_keep: "now" });
  assert.deepEqual(f.state.tasks, {}); assert.deepEqual(f.state.workflows, {}); assert.deepEqual(f.state.artifacts, {});
  assert.deepEqual(f.files.index, {});
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.relay.store.dataDir, "attachments.json"))), {});
  for (const abs of [path.join(f.files.dir, a.id), path.join(f.files.dir, b.id), before, path.join(f.relay.store.dataDir, "artifacts", "art_owned")]) assert.equal(fs.existsSync(abs), false);
  f.sentinel();
  assert.deepEqual(execute(f.relay, plan(f.relay, ["s_root"])), { removedSessionIds: [], filesDeleted: 0, bytesDeleted: 0, sharedFilesRetained: 0 });
});

test("retains attachment references in surviving messages/drafts/tasks/workflows and cached workflow runs", () => {
  const f = fixture();
  const items = Array.from({ length: 7 }, () => f.upload());
  f.state.sessions.s_keep.messages.push({ attachments: [items[0]] });
  f.state.sessions.s_keep.draftAttachments = [items[1]];
  f.state.tasks.t_keep = { sessionId: "s_keep", status: "completed", input: { attachments: [items[2].id], references: [items[3].id] } };
  f.state.workflows.w_keep = { sessionId: "s_keep", attachments: [items[4].id], references: [], parallelRuns: [{ fileIds: [items[5].id] }], reviewLoop: { attachmentRun: { attachmentsByStep: { step: { ids: [items[6].id] } } } } };
  const result = execute(f.relay, plan(f.relay, ["s_root"]));
  assert.equal(result.filesDeleted, 0); assert.equal(result.sharedFilesRetained, 7);
  for (const a of items) { assert.ok(f.files.index[a.id]); assert.equal(fs.readFileSync(path.join(f.files.dir, a.id), "utf8"), "IMAGE"); }
  const lastReference = execute(f.relay, plan(f.relay, ["s_keep"]));
  assert.equal(lastReference.filesDeleted, 7); assert.equal(lastReference.bytesDeleted, 35);
  assert.deepEqual(f.files.index, {});
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.relay.store.dataDir, "attachments.json"))), {});
  for (const a of items) assert.equal(fs.existsSync(path.join(f.files.dir, a.id)), false);
  f.sentinel();
});

test("retains shared baseline blob and surviving artifact references", () => {
  const f = fixture(), hash = "b".repeat(64);
  f.artifact("art_owned", "s_root", "DELETE", hash);
  f.artifact("art_keep", "s_keep", "KEEP", hash);
  const baseline = f.blob(hash, "SHARED");
  f.artifact("art_reference", "s_child", "REFERENCE");
  f.state.tasks.t_keep = { sessionId: "s_keep", artifactIds: ["art_reference"] };
  const result = execute(f.relay, plan(f.relay, ["s_root"]));
  assert.equal(result.filesDeleted, 1); assert.equal(result.bytesDeleted, 6); assert.equal(result.sharedFilesRetained, 2);
  assert.equal(fs.readFileSync(baseline, "utf8"), "SHARED");
  assert.ok(f.state.artifacts.art_keep); assert.ok(f.state.artifacts.art_reference); assert.equal(f.state.artifacts.art_owned, undefined);
  const lastReference = execute(f.relay, plan(f.relay, ["s_keep"]));
  assert.equal(lastReference.filesDeleted, 3); assert.equal(lastReference.bytesDeleted, 19);
  assert.equal(fs.existsSync(baseline), false);
  assert.equal(fs.existsSync(path.join(f.relay.store.dataDir, "artifacts", "art_reference")), false);
  assert.equal(fs.existsSync(path.join(f.relay.store.dataDir, "artifacts", "art_keep")), false);
  assert.deepEqual(f.state.artifacts, {});
  f.sentinel();
});

test("orphaned shared attachments and artifacts survive intermediate references then delete at the last reference", () => {
  const f = fixture(), a = f.upload(), hash = "d".repeat(64);
  f.artifact("art_shared", "s_root", "CAPTURE", hash);
  const baseline = f.blob(hash, "BASELINE");
  f.state.sessions.s_last = { id: "s_last", project: f.source, messages: [{ attachments: [a], artifacts: ["art_shared"] }] };
  f.state.sessions.s_keep.messages.push({ attachments: [a], artifacts: ["art_shared"] });
  assert.equal(execute(f.relay, plan(f.relay, ["s_root"])).filesDeleted, 0);
  const middle = execute(f.relay, plan(f.relay, ["s_keep"]));
  assert.equal(middle.filesDeleted, 0); assert.equal(middle.sharedFilesRetained, 2);
  assert.equal(fs.readFileSync(path.join(f.files.dir, a.id), "utf8"), "IMAGE");
  assert.equal(fs.readFileSync(baseline, "utf8"), "BASELINE");
  assert.ok(f.state.artifacts.art_shared); assert.ok(f.files.index[a.id]);
  assert.deepEqual(execute(f.relay, plan(f.relay, ["s_last"])), { removedSessionIds: ["s_last"], filesDeleted: 3, bytesDeleted: 20, sharedFilesRetained: 0 });
  assert.equal(fs.existsSync(path.join(f.files.dir, a.id)), false);
  assert.equal(fs.existsSync(path.join(f.relay.store.dataDir, "artifacts", "art_shared")), false);
  assert.equal(fs.existsSync(baseline), false); assert.deepEqual(f.files.index, {}); assert.deepEqual(f.state.artifacts, {});
  f.sentinel();
});

test("deleting a referencing session preserves data owned by a surviving session and unrelated orphan records", () => {
  const f = fixture(), a = f.upload();
  f.artifact("art_live", "s_root", "CAPTURE");
  const orphan = f.upload("s_missing", "ORPHAN");
  f.artifact("art_orphan", "s_missing", "ORPHAN ART");
  f.state.sessions.s_keep.messages.push({ attachments: [a], artifacts: ["art_live"] });
  const result = execute(f.relay, plan(f.relay, ["s_keep"]));
  assert.equal(result.filesDeleted, 0);
  assert.equal(fs.readFileSync(path.join(f.files.dir, a.id), "utf8"), "IMAGE");
  assert.equal(fs.readFileSync(path.join(f.files.dir, orphan.id), "utf8"), "ORPHAN");
  assert.ok(f.state.artifacts.art_live); assert.ok(f.state.artifacts.art_orphan);
  f.sentinel();
});

test("ENOENT content is idempotent; permission/unlink failures preserve all metadata for retry", () => {
  const f = fixture(), a = f.upload(), b = f.upload("s_child", "CHILD");
  const before = JSON.stringify(f.state), index = JSON.stringify(f.files.index);
  const original = fs.unlinkSync;
  try {
    fs.unlinkSync = abs => { if (abs === path.join(f.files.dir, b.id)) { const error = new Error("synthetic permission denial"); error.code = "EPERM"; throw error; } return original(abs); };
    assert.throws(() => execute(f.relay, plan(f.relay, ["s_root"])), { code: "EPERM" });
  } finally { fs.unlinkSync = original; }
  assert.equal(JSON.stringify(f.state), before); assert.equal(JSON.stringify(f.files.index), index);
  assert.equal(fs.existsSync(path.join(f.files.dir, a.id)), false);
  assert.ok(JSON.parse(fs.readFileSync(path.join(f.relay.store.dataDir, "attachments.json")))[a.id]);
  assert.deepEqual(execute(f.relay, plan(f.relay, ["s_root"])), { removedSessionIds: ["s_root", "s_child"], filesDeleted: 1, bytesDeleted: 5, sharedFilesRetained: 0 });
  f.sentinel();
});

test("atomic index rename failure retains session/index metadata and retry succeeds", () => {
  const f = fixture(), a = f.upload();
  const before = JSON.stringify(f.state), original = fs.renameSync;
  try {
    fs.renameSync = () => { const error = new Error("synthetic rename denial"); error.code = "EACCES"; throw error; };
    assert.throws(() => execute(f.relay, plan(f.relay, ["s_root"])), { code: "EACCES" });
  } finally { fs.renameSync = original; }
  assert.equal(JSON.stringify(f.state), before); assert.ok(f.files.index[a.id]);
  assert.ok(JSON.parse(fs.readFileSync(path.join(f.relay.store.dataDir, "attachments.json")))[a.id]);
  assert.equal(fs.readdirSync(f.relay.store.dataDir).some(name => name.endsWith(".tmp")), false);
  assert.equal(execute(f.relay, plan(f.relay, ["s_root"])).filesDeleted, 0);
  f.sentinel();
});

test("all selected paths are inspected before deleting any file", () => {
  const f = fixture(), a = f.upload();
  f.state.artifacts["../SOURCE/sentinel.txt"] = { id: "../SOURCE/sentinel.txt", sessionId: "s_child" };
  assert.throws(() => plan(f.relay, ["s_root"]), /ID 无效/);
  assert.equal(fs.existsSync(path.join(f.files.dir, a.id)), true); f.sentinel();
});

test("rejects traversal, mismatched IDs, unsafe storage roots and forged or stale plans", () => {
  for (const mutate of [
    f => { f.files.index["a_../escape"] = { id: "a_../escape", sessionId: "s_root" }; },
    f => { f.files.index.a_ = { id: "a_", sessionId: "s_root" }; },
    f => { f.files.index.a_wrong = { id: "a_other", sessionId: "s_root" }; },
    f => { f.state.sessions.s_child.id = "s_mismatch"; },
    f => { f.relay.store.dataDir = path.parse(f.root).root; },
    f => { f.relay.store.dataDir = "\\\\invalid-cleanup-test-host\\share\\store"; },
    f => { f.relay.files.dir = f.source; },
    f => { f.state.sessions.s_keep.project = f.relay.files.dir; },
  ]) {
    const f = fixture(), a = f.upload(); mutate(f);
    assert.throws(() => plan(f.relay, ["s_root"]));
    assert.equal(fs.existsSync(path.join(f.root, "store", "files", a.id)), true); f.sentinel();
  }
  const f = fixture();
  assert.throws(() => plan(f.relay, ["../bad"]));
  assert.throws(() => execute(f.relay, { sessionIds: ["s_root"] }), /计划无效/);
  const stale = plan(f.relay, ["s_root"]); f.upload();
  assert.throws(() => execute(f.relay, stale), /范围发生变化/);
});

test("rejects parent-child cycles, including selected ancestry cycles, before mutation", () => {
  for (const mutate of [
    f => { f.state.sessions.s_root.parentSessionId = "s_child"; },
    f => { f.state.sessions.s_root.parentSessionId = "s_root"; },
    f => { f.state.sessions.s_root.parentSessionId = "s_keep"; f.state.sessions.s_keep.parentSessionId = "s_keep"; },
  ]) {
    const f = fixture(), a = f.upload(); mutate(f);
    const before = JSON.stringify(f.state);
    assert.throws(() => plan(f.relay, ["s_root"]), /循环/);
    assert.equal(JSON.stringify(f.state), before); assert.ok(fs.existsSync(path.join(f.files.dir, a.id))); f.sentinel();
  }
});

test("blocks jobs, initializing runtime, queued/running tasks, pending approvals/inputs/interactions and active workflows", () => {
  const mutations = [
    f => { f.state.sessions.s_child.busy = true; },
    f => { f.relay.jobs.set("s_child", { sessionId: "s_child" }); },
    f => { f.relay.runtimes.set("s_child", { initializing: true }); },
    ...["queued", "running", "starting", "stopping"].map(status => f => { f.state.tasks.t = { sessionId: "s_child", status }; }),
    ...["approvals", "userInputs", "interactionRequests"].map(field => f => { f.state.sessions.s_child.messages.push({ [field]: [{ status: "pending" }] }); }),
    f => { f.state.sessions.s_child.messages.push({ status: "streaming" }); },
    f => { f.state.workflows.w = { sessionId: "s_root", status: "running" }; },
    f => { f.state.workflows.w = { sessionId: "s_root", status: "paused", steps: [{ status: "queued" }] }; },
  ];
  for (const mutate of mutations) {
    const f = fixture(), a = f.upload(); mutate(f);
    const before = JSON.stringify(f.state);
    assert.throws(() => plan(f.relay, ["s_root"]), { statusCode: 409 });
    assert.equal(JSON.stringify(f.state), before); assert.ok(fs.existsSync(path.join(f.files.dir, a.id))); f.sentinel();
  }
  const f = fixture(), a = f.upload(), prepared = plan(f.relay, ["s_root"]);
  f.relay.runtimes.set("s_child", { initializing: true });
  assert.throws(() => execute(f.relay, prepared), { statusCode: 409 }); assert.ok(fs.existsSync(path.join(f.files.dir, a.id)));
});

test("blocks descendants owned or referenced by an outside workflow", () => {
  for (const mutate of [
    f => { f.state.sessions.s_child.workflowId = "w_keep"; },
    f => { f.state.tasks.t = { sessionId: "s_child", workflowId: "w_keep", status: "completed" }; },
    f => { f.state.workflows.w_keep.steps = [{ sessionId: "s_child" }]; },
  ]) {
    const f = fixture(), a = f.upload(); f.state.workflows.w_keep = { sessionId: "s_keep", status: "completed" }; mutate(f);
    assert.throws(() => plan(f.relay, ["s_root"]), { statusCode: 409 }); assert.ok(fs.existsSync(path.join(f.files.dir, a.id))); f.sentinel();
  }
});

test("rejects symlink/junction roots and content symlinks without touching their targets", () => {
  const rootFixture = fixture();
  const target = path.join(rootFixture.root, "junction-target"); fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, "sentinel"), "keep");
  fs.rmdirSync(rootFixture.files.dir); // Newly created, verified empty fixture directory.
  fs.symlinkSync(target, rootFixture.files.dir, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => plan(rootFixture.relay, ["s_root"]), /链接|重解析/);
  assert.equal(fs.readFileSync(path.join(target, "sentinel"), "utf8"), "keep"); rootFixture.sentinel();
  const f = fixture(), a = f.upload();
  const abs = path.join(f.files.dir, a.id); fs.unlinkSync(abs);
  fs.symlinkSync(path.join(f.source, "sentinel.txt"), abs, "file");
  assert.throws(() => plan(f.relay, ["s_root"]), /链接|重解析/); f.sentinel();
});

test("cleanup removes a suffixed video only after the final shared reference and leaves unrelated files alone", () => {
  const f = fixture();
  assert.deepEqual(classify("movie.mp4", ""), { kind: "file", mime: "video/mp4" });
  const item = f.upload("s_root", "VIDEO", "movie.mp4", "video/mp4");
  const abs = f.files.absPath(item.id), other = path.join(f.files.dir, item.id);
  assert.equal(abs, other + ".mp4");
  fs.writeFileSync(other, "unrelated");
  f.state.sessions.s_keep.messages.push({ attachments: [item] });
  execute(f.relay, plan(f.relay, ["s_root"]));
  assert.equal(fs.readFileSync(abs, "utf8"), "VIDEO");
  execute(f.relay, plan(f.relay, ["s_keep"]));
  assert.equal(fs.existsSync(abs), false);
  assert.equal(fs.readFileSync(other, "utf8"), "unrelated");
  f.sentinel();
});

test("outside active turns block deletion of possibly pending shared baseline blobs", () => {
  const f = fixture(), a = f.upload(), hash = "c".repeat(64);
  f.artifact("art_owned", "s_root", "DELETE", hash);
  const baseline = f.blob(hash, "PENDING BASELINE");
  f.relay.jobs.set("s_keep", { sessionId: "s_keep" });
  assert.throws(() => plan(f.relay, ["s_root"]), /其他会话/);
  assert.ok(fs.existsSync(baseline)); assert.ok(fs.existsSync(path.join(f.files.dir, a.id)));
  f.relay.jobs.clear();
  assert.equal(execute(f.relay, plan(f.relay, ["s_root"])).filesDeleted, 3);
  f.sentinel();
});

test("shared retention count includes only files which exist", () => {
  const f = fixture(), a = f.upload();
  f.state.sessions.s_keep.messages.push({ attachments: [a] });
  fs.unlinkSync(path.join(f.files.dir, a.id));
  const result = execute(f.relay, plan(f.relay, ["s_root"]));
  assert.equal(result.sharedFilesRetained, 0); assert.ok(f.files.index[a.id]);
});
