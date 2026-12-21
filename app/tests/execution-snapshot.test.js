"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createStore, compactPersistedSession, loadState, fileOf, lastGoodOf } = require("../lib/store");

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-execution-snapshot-"));
  const store = createStore(root, { incrementalDeferredSnapshot: true, ...options });
  t.after(async () => {
    await store.closeDeferred();
    store.close();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^mh-execution-snapshot-/);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const item = { id: "op", title: "read", type: "read", status: "completed", output: "sample",
    files: [{ path: "src/example.txt", kind: "update", diff: "another line" }] };
  const source = { id: "reply", taskId: "job", role: "agent", memberId: "member", status: "completed",
    execution: { items: [item], counts: { files: 1 } },
    tools: [{ id: "op", kind: "read", summary: "read", detail: "", status: "done", extension: { tag: 7 } },
      { id: "legacy", summary: "extra" }] };
  const mirror = { ...structuredClone(source), id: "mirror", laneSessionId: "child", laneMessageId: "reply" };
  const parent = { id: "parent", groupLanes: { member: "child" }, rev: 1, messages: [mirror] };
  const lane = { id: "child", rev: 1, parentSessionId: "parent", groupLane: { parentSessionId: "parent", memberId: "member" },
    messages: [source] };
  store.state.sessions = { parent, child: lane };
  const disk = (file = fileOf(root)) => JSON.parse(fs.readFileSync(file, "utf8")).sessions;
  return { store, root, source, parent, lane, mirror, item, disk };
}

test("completed display text and file diffs are bounded without truncating paths, user messages or active output", t => {
  const { source, item, lane } = fixture(t);
  const big = "Z".repeat(24000);
  item.title = item.summary = item.command = item.files[0].diff = big;
  source.tools[0].title = source.tools[0].summary = big;
  const live = { ...structuredClone(source), status: "streaming" };
  lane.messages.push(live, { role: "user", text: big });
  compactPersistedSession(lane);
  assert.ok(item.title.length <= 240 && item.summary.length <= 200 && item.command.length <= 400);
  assert.ok(item.files[0].diff.length <= 1200);
  assert.equal(item.files[0].path, "src/example.txt");
  assert.ok(source.tools[0].summary.length <= 200 && source.tools[0].title.length <= 240);
  assert.equal(live.execution.items[0].title, big);
  assert.equal(lane.messages[2].text, big);
  const once = JSON.stringify(lane);
  compactPersistedSession(lane);
  assert.equal(JSON.stringify(lane), once);
});

test("sync and worker snapshots store matching tool and mirror data once, then restore independent projections", async t => {
  const { store, root, source, mirror, disk } = fixture(t);
  for (const mode of ["save", "saveDeferred", "saveAfterDeletion"]) {
    await store[mode]();
    const raw = disk();
    assert.equal(raw.parent.messages[0].execution.items, undefined);
    assert.equal(raw.parent.messages[0].tools, undefined);
    assert.equal(raw.child.messages[0].tools, undefined);
    assert.equal(raw.child.messages[0].execution.items.length, 1);
    assert.equal(mirror.execution.items.length, 1);
    assert.deepEqual(mirror.tools, source.tools);
    const restored = loadState(root).sessions;
    const parent = restored.parent.messages[0], child = restored.child.messages[0];
    assert.deepEqual(parent.execution, mirror.execution);
    assert.deepEqual(parent.tools, mirror.tools);
    assert.deepEqual(child.tools, source.tools);
    assert.ok(!JSON.stringify(restored).includes("_laneItemsV1"));
    parent.execution.items[0].files[0].path = "changed";
    parent.tools[0].extension.tag = 8;
    assert.equal(child.execution.items[0].files[0].path, "src/example.txt");
    assert.equal(child.tools[0].extension.tag, 7);
  }
});

test("different or detached lane data stays self-contained even after warming serializer caches", async t => {
  const { store, root, source, lane, mirror, disk } = fixture(t);
  store.save();
  await store.saveDeferred();
  source.execution.items[0].output = "edited";
  source.tools[0].summary = "different";
  lane.rev++;
  await store.saveDeferred();
  assert.deepEqual(disk().parent.messages[0].execution, mirror.execution);
  assert.deepEqual(loadState(root).sessions.parent.messages[0].tools, mirror.tools);
  delete store.state.sessions.child;
  store.saveAfterDeletion();
  for (const file of [fileOf(root), lastGoodOf(root)]) {
    assert.equal(disk(file).child, undefined);
    assert.equal(disk(file).parent.messages[0]._laneItemsV1, undefined);
  }
  assert.deepEqual(loadState(root).sessions.parent.messages[0].execution, mirror.execution);
});

test("a broken reference is rejected before any incomplete history can replace last-good", t => {
  const { store, root } = fixture(t);
  store.save();
  store.save();
  const snapshot = JSON.parse(fs.readFileSync(fileOf(root)));
  delete snapshot.sessions.child;
  fs.writeFileSync(fileOf(root), JSON.stringify(snapshot));
  const health = {};
  const restored = loadState(root, {}, health);
  assert.equal(health.mainRejected, true);
  assert.equal(restored.sessions.parent.messages[0].execution.items.length, 1);
});

test("same-length edits in a busy group reach both incremental serializers", async t => {
  const { store, parent, disk } = fixture(t);
  parent.busy = true;
  const edited = { id: "u", role: "user", text: "AB" };
  parent.messages.unshift(edited);
  parent.messages.push({ id: "last", role: "agent", status: "streaming" });
  for (const text of ["AB", "CD", "EF"]) {
    edited.text = text;
    parent.rev++;
    store.save();
    assert.equal(disk().parent.messages[0].text, text);
    await store.saveDeferred();
    assert.equal(disk().parent.messages[0].text, text);
  }
});

test("a stream snapshot folds identical lane items, never a lagging parent or an active tool's full output", async t => {
  const { store, parent, lane, mirror, source, disk } = fixture(t);
  const { restoreExecutionSnapshots } = require("../lib/execution-snapshot");
  parent.busy = lane.busy = true;
  for (const message of [mirror, source]) {
    message.status = "streaming";
    message.execution.items[0].status = "running";
    message.execution.items[0].output = "X".repeat(8000);
  }
  await store.saveDeferred();
  const raw = disk();
  assert.equal(raw.parent.messages[0]._laneItemsV1, true);
  restoreExecutionSnapshots(raw);
  assert.deepEqual(raw.parent, parent);
  assert.deepEqual(raw.child, lane);
  source.execution.items[0].output = "Y".repeat(8000);
  await store.saveDeferred();
  const next = disk();
  assert.equal(next.parent.messages[0]._laneItemsV1, undefined);
  restoreExecutionSnapshots(next);
  assert.deepEqual(next.parent, parent);
  assert.deepEqual(next.child, lane);
});
