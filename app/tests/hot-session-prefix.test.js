"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createStore, fileOf, lastGoodOf, loadState, migrateSession } = require("../lib/store");
const { exportSessionSnapshots } = require("../../tools/export-session-snapshots.cjs");

function tempStore(t) {
  const tmp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmp, "mh-hot-prefix-"));
  const dir = path.join(root, "data");
  let store;
  async function close() {
    await store?.closeDeferred();
    store?.close();
    store = null;
  }
  t.after(async () => {
    await close();
    const checked = fs.realpathSync(root);
    assert.equal(path.dirname(checked), tmp);
    assert.match(path.basename(checked), /^mh-hot-prefix-/);
    fs.rmSync(checked, { force: true, recursive: true });
  });
  return {
    dir, root, close,
    open(opts = {}) {
      assert.ok(!store);
      return store = createStore(dir, { incrementalDeferredSnapshot: true, ...opts });
    },
    disk: (file = fileOf(dir)) => JSON.parse(fs.readFileSync(file, "utf8")),
    shard: (id, ref) => path.join(dir, "sessions", id + "." + ref.sha256 + ".json"),
  };
}

function hotSession(id, blocks = 1) {
  const now = new Date().toISOString();
  const messages = Array.from({ length: blocks * 16 }, (_, i) => ({
    id: id + i, role: "agent", status: "completed", text: "X".repeat(65536),
    execution: { items: [{ id: "tool", type: "command", status: "completed", output: "A" }] },
  }));
  messages.push({ role: "user", id: "ask", text: "next" },
    { role: "agent", id: "answer", status: "streaming", taskId: "task", text: "partial" });
  return migrateSession({ id, engine: "codex", title: id, busy: true, rev: 1,
    createdAt: now, lastActivityAt: now, updatedAt: now, originalTask: "keep", messages });
}

test("a large active group reuses verified history on streaming and control saves, with restart work inline", async t => {
  const f = tempStore(t), store = f.open();
  const parent = store.state.sessions.parent = hotSession("parent", 24);
  const lane = store.state.sessions.lane = hotSession("lane", 24);
  parent.groupLanes = { member: "lane" };
  lane.parentSessionId = parent.id;
  lane.groupLane = { parentSessionId: parent.id, memberId: "member" };
  Object.assign(parent.messages.at(-1), { laneSessionId: lane.id, laneMessageId: "answer" });
  store.state.tasks.task = { id: "task", status: "running", sessionId: "lane", responseMessageId: "answer" };
  store.state.tasks.next = { id: "next", status: "queued", sessionId: "lane", input: { text: "queued" } };
  const baseline = Buffer.byteLength(JSON.stringify(store.state));
  const t0 = performance.now();
  store.save();
  const firstMs = performance.now() - t0;
  const bytes = fs.statSync(fileOf(f.dir)).size;
  assert.ok(bytes < 65536);
  const initial = f.disk();
  assert.equal(initial.sessions.parent._bodyV1.prefix, true);
  assert.equal(initial.sessions.lane.messages.at(-1).taskId, "task");
  assert.equal(initial.tasks.next.input.text, "queued");
  assert.equal(initial.sessions.parent.originalTask, "keep");
  const ref = initial.sessions.lane._bodyV1;
  const file = f.shard("lane", ref);
  const mtime = () => fs.statSync(file, { bigint: true }).mtimeNs;
  const before = mtime();
  const durations = [];
  for (let i = 0; i < 4; i++) {
    lane.messages.at(-1).text = "new text " + i;
    lane.rev++;
    const start = performance.now();
    store.save();
    durations.push(Math.round(performance.now() - start));
  }
  t.diagnostic(JSON.stringify({ baseline, bytes, firstMs: Math.round(firstMs), nextSavesMs: durations }));
  lane.messages.at(-1).text = "final checkpoint";
  await store.saveDeferred();
  assert.equal(mtime(), before);
  assert.equal(f.disk().sessions.lane._bodyV1.sha256, ref.sha256);
  assert.equal(f.disk().sessions.lane.messages.at(-1).text, "final checkpoint");
  assert.equal(parent.messages.length, 386);
  assert.ok(!Object.hasOwn(parent, "_bodyV1"));
  await f.close();
  const { state } = f.open({ deferWrites: true });
  assert.equal(state.sessions.lane.messages.length, 386);
  assert.equal(state.sessions.lane.messages[0].text, "X".repeat(65536));
  assert.equal(state.sessions.lane.messages.at(-1).status, "interrupted");
  assert.equal(state.tasks.task.status, "interrupted");
  assert.equal(state.tasks.next.status, "paused");
  assert.equal(state.tasks.next.input.text, "queued");
});

test("an equal-length nested edit makes an independent immutable generation and exports both", async t => {
  const f = tempStore(t), store = f.open();
  const session = store.state.sessions.s = hotSession("s");
  store.save();
  const first = f.disk().sessions.s._bodyV1;
  session.messages[0].execution.items[0].output = "B";
  await store.saveDeferred();
  const next = f.disk().sessions.s._bodyV1;
  assert.notEqual(next.sha256, first.sha256);
  assert.equal(f.disk(lastGoodOf(f.dir)).sessions.s._bodyV1.sha256, first.sha256);
  assert.ok(fs.existsSync(f.shard("s", first)));
  await f.close();
  const out = path.join(f.root, "expanded");
  exportSessionSnapshots(f.dir, out);
  const main = f.disk(fileOf(out)).sessions.s;
  const backup = f.disk(lastGoodOf(out)).sessions.s;
  assert.equal(main.messages[0].execution.items[0].output, "B");
  assert.equal(backup.messages[0].execution.items[0].output, "A");
  assert.equal(main.messages.length, 18);
  assert.ok(!Object.hasOwn(main, "_bodyV1"));
  const nextStore = f.open();
  delete nextStore.state.sessions.s;
  nextStore.saveAfterDeletion(["s"]);
  assert.ok(!fs.existsSync(f.shard("s", first)) && !fs.existsSync(f.shard("s", next)));
});

test("a 4.75 MiB hot group reopens intact and appends across rounds without a prefix rewrite", async t => {
  const f = tempStore(t), store = f.open();
  const s = store.state.sessions.s = hotSession("s", 5);
  s.messages.splice(0, 4);
  // Mix distinct command log lines instead of benchmarking a single repeated byte.
  for (const [i, row] of s.messages.slice(0, -2).entries()) {
    row.text = Array.from({ length: 1100 }, (_, n) =>
      "workspace " + i + " tool " + n + " read project/example-" + (i * 1100 + n) + ".txt bytes=" + (n * 73) + " result=success"
    ).join("\n").slice(0, 65536);
  }
  s.groupLanes = { a: "lane" };
  s.busy = false;
  s.messages.at(-1).status = "completed";
  const rawBytes = Buffer.byteLength(JSON.stringify(s));
  const start = performance.now();
  store.save();
  const firstMs = performance.now() - start;
  const saved = f.disk().sessions.s;
  // The previous reader refuses a cold descriptor with inline messages.
  assert.ok(Object.hasOwn(saved, "_bodyV1") && Array.isArray(saved.messages));
  assert.ok(saved._bodyV1.bytes < rawBytes / 2);
  await f.close();
  const t0 = performance.now();
  const next = f.open({ deferWrites: true });
  const reopenMs = performance.now() - t0;
  const t1 = performance.now();
  next.activate();
  const activateMs = performance.now() - t1;
  const live = next.state.sessions.s;
  const readAt = performance.now();
  const all = JSON.stringify(live);
  const readMs = performance.now() - readAt;
  assert.equal(live.messages.length, 78);
  assert.ok(all.length > 4.74 * 1024 * 1024);
  live.messages.push({ role: "user", id: "again", text: "next" },
    { role: "agent", id: "again2", status: "streaming", text: "pending" });
  live.busy = true;
  live.rev++;
  const t2 = performance.now();
  next.save();
  const saveMs = performance.now() - t2;
  const disk = f.disk().sessions.s;
  assert.equal(disk._bodyV1.sha256, saved._bodyV1.sha256);
  assert.equal(disk.messages.length, 4);
  t.diagnostic(JSON.stringify({ rawBytes, prefixBytes: saved._bodyV1.bytes,
    firstMs, reopenMs, activateMs, readMs, saveMs }));
});

test("pending cards and queued work remain in the tail, corrupt history never loads as a truncated session", async t => {
  const f = tempStore(t), store = f.open();
  const s = store.state.sessions.s = hotSession("s");
  s.messages.splice(-2, 0, { id: "wait", role: "agent", approvals: [{ status: "pending" }] });
  store.save();
  const saved = f.disk().sessions.s;
  assert.equal(saved.messages[0].id, "wait");
  await f.close();
  const file = f.shard("s", saved._bodyV1);
  const before = fs.readFileSync(fileOf(f.dir));
  const bytes = fs.readFileSync(file);
  bytes[bytes.length - 8] ^= 1;
  fs.writeFileSync(file, bytes);
  assert.throws(() => loadState(f.dir), { code: "SESSION_BODY_UNAVAILABLE" });
  assert.deepEqual(fs.readFileSync(fileOf(f.dir)), before);
});

test("a recalled unlinked first slot does not pin 5 MiB of settled group history", async t => {
  const f = tempStore(t), store = f.open();
  const s = store.state.sessions.s = hotSession("s", 5);
  s.groupLanes = { member: "lane" };
  s.messages.unshift({ id: "recalled", role: "agent", taskId: "old", laneSessionId: "lane",
    laneMessageId: null, deliveryState: "not_delivered", status: "interrupted", executionEnded: null });
  s.messages.splice(6, 0, { id: "pending", role: "agent", approvals: [{ status: "pending" }] },
    { id: "uncertain", role: "agent", status: "interrupted", executionEnded: null },
    { id: "paused", role: "agent", status: "interrupted", taskId: "hold" });
  store.state.tasks.old = { id: "old", sessionId: "lane", status: "cancelled", executionEnded: null };
  store.state.tasks.hold = { id: "hold", sessionId: "lane", status: "paused" };
  const ids = s.messages.map(m => m.id);
  store.save();
  const initial = f.disk().sessions.s;
  assert.ok(fs.statSync(fileOf(f.dir)).size < 65536);
  assert.equal(initial._bodyV1.count, 80);
  assert.deepEqual(initial.messages.map(m => m.id), ["recalled", "pending", "uncertain", "paused", "ask", "answer"]);
  assert.equal(initial.messages[1].approvals[0].status, "pending");
  s.messages.at(-1).text = "more";
  await store.saveDeferred();
  assert.equal(f.disk().sessions.s._bodyV1.sha256, initial._bodyV1.sha256);
  await f.close();
  const exported = path.join(f.root, "full");
  exportSessionSnapshots(f.dir, exported);
  assert.deepEqual(f.disk(fileOf(exported)).sessions.s.messages.map(m => m.id), ids);
  assert.deepEqual(f.disk(lastGoodOf(exported)).sessions.s.messages.map(m => m.id), ids);
  assert.deepEqual(loadState(f.dir).sessions.s.messages.map(m => m.id), ids);
  const file = f.shard("s", initial._bodyV1);
  const original = fs.readFileSync(file);
  const body = JSON.parse(original);
  assert.deepEqual(body.inlineSlots, [[0, "recalled"], [6, "pending"], [7, "uncertain"], [8, "paused"]]);
  body.inlineSlots[0][0] = 1;
  fs.writeFileSync(file, JSON.stringify(body));
  assert.throws(() => loadState(f.dir), { code: "SESSION_BODY_UNAVAILABLE" });
  fs.writeFileSync(file, original);
  // A different tail with the same length must not be silently interleaved.
  const wrong = f.disk();
  wrong.sessions.s.messages.reverse();
  fs.writeFileSync(fileOf(f.dir), JSON.stringify(wrong));
  assert.throws(() => loadState(f.dir), { code: "SESSION_BODY_UNAVAILABLE" });
});

test("hot and cold generations remain independently readable until both heads advance", async t => {
  const f = tempStore(t), store = f.open();
  const s = store.state.sessions.s = hotSession("s");
  store.save();
  const initial = f.disk().sessions.s;
  const shard = f.shard("s", initial._bodyV1);
  s.busy = false;
  s.archived = true;
  s.rev++;
  s.messages.at(-1).status = "completed";
  store.save();
  assert.ok(!Object.hasOwn(f.disk().sessions.s, "messages"));
  assert.ok(fs.existsSync(shard));
  const canonical = path.join(f.dir, "sessions", "s.json");
  assert.ok(fs.existsSync(canonical));
  store.save();
  assert.ok(!fs.existsSync(shard));
  await f.close();
  const next = f.open();
  assert.ok(next.sessionBodySize(next.state.sessions.s) > 0);
  next.state.sessions.s.archived = false;
  next.save();
  assert.ok(fs.existsSync(canonical));
  assert.equal(f.disk().sessions.s._bodyV1.prefix, true);
  await next.saveDeferred();
  assert.ok(!fs.existsSync(canonical));
  assert.equal(loadState(f.dir).sessions.s.messages.length, 18);
});

test("failed hot shard promotion leaves the previous head usable through retry", t => {
  const f = tempStore(t);
  let fail = false;
  const store = f.open({ persistenceFs: { ...fs, renameSync(from, to) {
    if (fail && path.dirname(to) === path.join(f.dir, "sessions")) {
      throw Object.assign(new Error("simulated no space"), { code: "ENOSPC" });
    }
    fs.renameSync(from, to);
  } } });
  const s = store.state.sessions.s = hotSession("s");
  store.save();
  s.messages[0].text = "Y".repeat(65536);
  fail = true;
  assert.throws(() => store.save(), { code: "STORE_DURABILITY_FAILED" });
  assert.equal(loadState(f.dir).sessions.s.messages[0].text[0], "X");
  fail = false;
  store.retrySave();
  assert.equal(loadState(f.dir).sessions.s.messages[0].text[0], "Y");
});

test("tool-heavy sessions dominated by item diffs, texts and thoughts trigger hot prefix sharding", async t => {
  const f = tempStore(t), store = f.open();
  const now = new Date().toISOString();
  const messages = Array.from({ length: 96 }, (_, i) => ({
    id: "tool_" + i, role: "agent", status: "completed", text: "ok",
    execution: {
      thoughts: [{ id: "th", text: "T".repeat(4000) }],
      items: [{
        id: "ed", type: "fileChange", status: "completed",
        texts: ["L".repeat(4000)],
        diffs: [{ path: "a.js", oldText: "O".repeat(2000), newText: "N".repeat(2000) }],
      }],
    },
  }));
  messages.push({ id: "u", role: "user", text: "next" }, { id: "a", role: "agent", status: "streaming", text: "..." });
  store.state.sessions.s = migrateSession({
    id: "s", engine: "antigravity", title: "tool-heavy", busy: true, rev: 1,
    createdAt: now, lastActivityAt: now, updatedAt: now, messages,
  });
  store.save();
  const disk = f.disk().sessions.s;
  assert.equal(disk._bodyV1?.prefix, true);
  assert.equal(disk._bodyV1?.count, 96);
  assert.equal(loadState(f.dir).sessions.s.messages[0].execution.items[0].diffs[0].newText.length, 2000);
});
