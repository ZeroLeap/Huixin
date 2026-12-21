"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { setImmediate: nextTurn } = require("node:timers/promises");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRelay } = require("../lib/relay");
const { emptyState } = require("../lib/store");
const { createTaskScheduler } = require("../lib/tasks");

const decode = frame => JSON.parse(frame.split("\ndata: ")[1]);

function sink(slow = true) {
  const res = new EventEmitter();
  const frames = [];
  // false accepts this frame and blocks further writes until drain, even
  // when a transport has no writableLength estimate.
  res.write = raw => { frames.push(raw); return !slow || frames.length > 1; };
  res.destroy = () => { res.destroyed = true; res.emit("close"); };
  return { res, frames, last: () => decode(frames.at(-1)) };
}

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mh-delivery-"));
  let relay;
  t.after(async () => {
    try { await relay?.close({ discardWrites: true }); }
    finally {
      const dir = fs.realpathSync(home);
      assert.equal(path.dirname(dir), fs.realpathSync(os.tmpdir()));
      assert.match(path.basename(dir), /^mh-delivery-/);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  relay = createRelay({
    dataDir: path.join(home, "data"), noModelCalls: true, libraryHome: home,
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    skillRoots: [], mcpSources: [], integrationEnv: {}, resolveEngines: () => [],
    harnessScanner: { peek: () => [], status: () => ({}), subscribe: () => () => {}, async close() {} },
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    git: { run: async () => ({ ok: false }) },
  });
  function session(id, parent) {
    const message = { id: "reply-" + id, role: "agent", status: "streaming", text: "a" };
    const record = {
      id, rev: 1, engine: "codex", project: home, messages: [message],
      ...(parent ? { parentSessionId: parent.id } : {}),
    };
    relay.store.state.sessions[id] = record;
    return record;
  }
  function watch(target, slow = true) {
    const reader = sink(slow);
    reader.off = relay.subscribe(target.id, reader.res, { patch: true, delta: true, childPatch: true });
    t.after(reader.off);
    return reader;
  }
  function append(target, text, immediate = false) {
    const msg = target.messages[0];
    msg.text += text;
    relay.touchSession(target);
    if (immediate) relay.emitSession(target, { changedMessageIds: [msg.id] });
    else relay.emitSessionSoon(target, msg.id, { now: true });
  }
  return { relay, session, watch, append };
}

for (const child of [false, true]) {
  test((child ? "child" : "direct") + " delivery pauses after false and drain alone restores the latest complete session", async t => {
    const { relay, session, watch, append } = fixture(t);
    const parent = session("parent");
    const source = child ? session("child", parent) : parent;
    const slow = watch(parent), fast = watch(parent, false);
    relay.emitSession(source);
    append(source, "b");
    append(source, "c", true);
    assert.equal(fast.frames.length, 3);
    assert.equal(slow.frames.length, 1, "an unready reader must not buffer another frame");
    slow.res.emit("drain");
    await nextTurn();
    assert.equal(slow.frames.length, 2);
    assert.equal(slow.last().type, child ? "child-session" : "session");
    assert.deepEqual(slow.last().session, source);
    append(source, "d");
    assert.equal(slow.last().type, child ? "child-session-patch" : "session-patch");
    assert.equal(slow.last().baseRev, source.rev - 1);
    assert.equal(slow.last().deltas[0].textAppend, "d");
  });
}

test("unsubscribing a blocked response releases its drain handler and queued sessions", async t => {
  const { relay, session, watch, append } = fixture(t);
  const parent = session("parent"), child = session("child", parent);
  const slow = watch(parent);
  relay.emitSession(parent);
  append(parent, "late");
  append(child, "late");
  slow.off();
  assert.equal(slow.res.listenerCount("drain"), 0);
  slow.res.emit("drain");
  await nextTurn();
  assert.equal(slow.frames.length, 1);
});

test("global events stay in order while a blocked stream coalesces each session independently", async t => {
  const { relay, session, watch, append } = fixture(t);
  const parent = session("parent"), child = session("child", parent);
  const slow = watch(parent);
  relay.emitGlobal("models", { sequence: 1 });
  append(parent, "first");
  relay.emitGlobal("models", { sequence: 2 });
  append(child, "child");
  relay.emitGlobal("models", { sequence: 3 });
  append(parent, "last", true);
  assert.equal(slow.frames.length, 1);
  slow.res.emit("drain");
  await nextTurn();
  const received = slow.frames.map(decode);
  assert.deepEqual(received.filter(x => x.type === "models").map(x => x.sequence), [1, 2, 3]);
  assert.deepEqual(received.filter(x => x.type === "session").map(x => x.session), [parent]);
  assert.deepEqual(received.filter(x => x.type === "child-session").map(x => x.session), [child]);
  assert.equal(received.length, 5);
  // There is no fast listener here to maintain the delta baselines on our behalf.
  for (const source of [parent, child]) {
    append(source, "next");
    assert.equal(slow.last().baseRev, source.rev - 1);
    assert.equal(slow.last().deltas[0].textAppend, "next");
  }
});

test("task backpressure retains the latest state per task without delaying scheduler notifications", async t => {
  const state = emptyState();
  const notices = [];
  const scheduler = createTaskScheduler({ store: { state, save() {} } }, { onEmit: task => notices.push(task.id) });
  const slow = sink(), fast = sink(false);
  const off = scheduler.subscribe(null, slow.res), offFast = scheduler.subscribe("one", fast.res);
  t.after(async () => { off(); offFast(); await scheduler.close(); });
  const emit = (id, status) => {
    state.tasks[id] = { id, status, sessionId: "s", input: {} };
    scheduler.emitTask(state.tasks[id]);
  };
  emit("one", "queued");
  emit("one", "running");
  emit("two", "running");
  emit("one", "completed");
  assert.deepEqual(notices, ["one", "one", "two", "one"]);
  assert.deepEqual(fast.frames.map(frame => decode(frame).task.status), ["queued", "running", "completed"]);
  assert.equal(slow.frames.length, 1);
  slow.res.emit("drain");
  await nextTurn();
  const updates = slow.frames.slice(1).map(frame => decode(frame).task);
  assert.equal(updates.length, 2);
  assert.deepEqual(Object.fromEntries(updates.map(task => [task.id, task.status])), { one: "completed", two: "running" });
});

test("a failed write retires the broken subscriber without interrupting other readers", t => {
  const { relay, session, watch, append } = fixture(t);
  const source = session("s");
  const broken = watch(source), healthy = watch(source, false);
  let calls = 0;
  broken.res.write = () => { calls++; throw new Error("synthetic write failure"); };
  relay.emitSession(source);
  append(source, "b");
  relay.emitGlobal("models", { sequence: 1 });
  assert.equal(healthy.frames.length, 3);
  assert.equal(calls, 1);
  assert.equal(broken.res.listenerCount("drain"), 0);
});

test("an absent workflow owner cannot broaden a scoped event into a global notification", t => {
  const { relay, session, watch } = fixture(t);
  const a = watch(session("a"), false), b = watch(session("b"), false);
  const all = sink(false);
  t.after(relay.subscribe(null, all.res));
  for (const owner of [null, undefined, "", "a"]) {
    relay.emitSessionEvent(owner, "workflow", { type: "workflow", owner });
  }
  assert.deepEqual(a.frames.map(decode), [{ type: "workflow", owner: "a" }]);
  assert.equal(b.frames.length, 0);
  assert.equal(all.frames.length, 4);
  relay.emitGlobal("models", { sequence: 1 });
  assert.equal(a.last().sequence, 1);
  assert.equal(b.last().sequence, 1);
});

test("control overflow retires only the blocked reader and releases the backlog", t => {
  const { relay, session, watch } = fixture(t);
  const target = session("s"), healthy = watch(target, false);
  for (const bound of ["count", "bytes"]) {
    const slow = watch(target);
    relay.emitSession(target);
    const payload = bound === "bytes" ? "字".repeat(180000) : "notice";
    const limit = bound === "bytes" ? 1 : 128;
    for (let i = 0; i < limit; i++) relay.emitGlobal("models", { payload, i });
    assert.ok(!slow.res.destroyed);
    relay.emitGlobal("models", { payload, i: limit });
    assert.equal(slow.res.destroyed, true);
    assert.equal(slow.res.listenerCount("drain"), 0);
    assert.equal(slow.frames.length, 1);
    assert.equal(healthy.last().i, limit);
    slow.off();
  }
});

test("a high buffer estimate without needDrain cannot strand a final event", t => {
  const { relay, session, watch, append } = fixture(t);
  const source = session("s"), reader = watch(source, false);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  reader.res.writableLength = 300000;
  append(source, "final", true);
  assert.equal(reader.frames.length, 0);
  reader.res.writableLength = 0;
  t.mock.timers.tick(100);
  assert.deepEqual(reader.last().session, source);
});

test("drain rechecks deleted children, changed parents and revoked group membership", async t => {
  const { relay, session, watch, append } = fixture(t);
  const parent = session("parent"), lane = session("lane", parent);
  lane.groupLane = { parentSessionId: parent.id, memberId: "member" };
  parent.groupLanes = { member: lane.id };
  const removed = session("deleted", parent), moved = session("moved", parent);
  const descendant = session("descendant", lane), kept = session("kept", parent);
  const slow = watch(parent);
  relay.emitSession(parent);
  for (const source of [removed, moved, descendant, kept]) append(source, "changed");
  delete relay.store.state.sessions[removed.id];
  moved.parentSessionId = "another";
  delete parent.groupLanes.member;
  slow.res.emit("drain");
  await nextTurn();
  assert.equal(slow.frames.length, 2);
  assert.deepEqual(slow.last().session, kept);
});

test("empty immediate metadata cannot discard a pending group lane reply", t => {
  const { relay, session } = fixture(t);
  t.mock.method(performance, "now", () => 100);
  const parent = session("parent"), lane = session("lane", parent);
  parent.groupLanes = { member: lane.id };
  lane.groupLane = { parentSessionId: parent.id, memberId: "member" };
  relay.emitSession(lane);
  const mirrored = parent.messages.at(-1);
  assert.equal(mirrored.laneMessageId, lane.messages[0].id);
  lane.messages[0].text = "pending";
  relay.touchSession(lane);
  relay.emitSessionSoon(lane, lane.messages[0].id, { textOnly: true });
  assert.equal(mirrored.text, "a");
  relay.touchSession(lane);
  relay.emitSession(lane, { changedMessageIds: [] });
  assert.equal(mirrored.text, "pending");
});

test("streaming patches detect in-place edits to tools and execution items", t => {
  const { relay, session, watch } = fixture(t);
  const source = session("direct"), msg = source.messages[0];
  msg.tools = [{ id: "read", status: "running" }];
  msg.execution = { items: [{ id: "read", output: "old" }] };
  const reader = watch(source, false);
  msg.tools[0].status = "completed";
  msg.execution.items[0].output = "new";
  relay.touchSession(source);
  relay.emitSessionSoon(source, msg.id, { now: true });
  const patch = reader.last();
  assert.equal(patch.type, "session-patch");
  const delta = patch.deltas[0];
  assert.deepEqual(delta.toolsPatch?.set[0], msg.tools[0]);
  assert.deepEqual(delta.executionPatch?.itemsPatch?.set[0], msg.execution.items[0]);
});

test("child eviction releases the last baseline but keeps it for a direct reader", t => {
  const { relay, session, append } = fixture(t);
  const parent = session("parent"), first = session("first", parent), second = session("second", parent);
  const writes = { first: 0, second: 0 };
  for (const s of [first, second]) {
    s.messages[0].tools = [{ toJSON() { writes[s.id]++; return {}; } }];
  }
  const subscribe = s => relay.subscribe(s.id, sink(false).res, {
    patch: true, delta: true, childPatch: true, indexed: true,
  });
  const offParent = subscribe(parent);
  const offDirect = subscribe(second);
  for (const child of [first, second]) append(child, "b");
  for (let i = 0; i < 128; i++) append(session("later-" + i, parent), "b");
  offParent();
  writes.first = writes.second = 0;
  // A new reader needs to snapshot only the child whose last reader left.
  const offFirst = subscribe(first), offSecond = subscribe(second);
  assert.deepEqual(writes, { first: 1, second: 0 });
  offFirst(); offSecond(); offDirect();
});

test("internal task notifications do not read or serialize the response", async t => {
  const state = emptyState();
  state.sessions.s = { id: "s", get messages() { assert.fail("unexpected message projection"); } };
  const scheduler = createTaskScheduler({ store: { state, save() {} } });
  t.after(() => scheduler.close());
  let count = 0;
  const off = scheduler.subscribe("watched", () => count++);
  for (const id of ["other", "watched"]) scheduler.emitTask({ id, sessionId: "s" });
  off();
  scheduler.emitTask({ id: "watched", sessionId: "s" });
  assert.equal(count, 1);
});
