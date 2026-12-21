"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createTaskScheduler, queueReason } = require("../lib/tasks");

// Exercise one real scheduler pass per kick, with no filesystem, network or engines.
function fixture(t) {
  let scans = 0;
  const calls = [];
  const sessions = new Proxy({}, {
    ownKeys(target) { scans++; return Reflect.ownKeys(target); },
  });
  const settings = { maxConcurrentTasks: 1, maxConcurrentPerEngine: 1 };
  const tasks = {};
  const jobs = new Map();
  const relay = {
    store: { state: { sessions, settings, tasks }, save() {} },
    jobs,
    canRunTask(input, id) { calls.push(id); return false; },
  };
  const scheduler = createTaskScheduler(relay);
  t.after(() => scheduler.close());
  function add(id, sessionId, fields = {}) {
    sessions[sessionId] ||= { id: sessionId, messages: [] };
    return tasks[id] = {
      id, sessionId, status: "queued", createdAt: "2026-12-13T00:00:00Z",
      input: { engine: "codex" }, ...fields,
    };
  }
  async function select() {
    scans = 0;
    calls.length = 0;
    scheduler.kick();
    await new Promise(resolve => setImmediate(resolve));
    return scans;
  }
  return { add, select, sessions, jobs, calls, settings };
}

test("one selection reads recovery reservations once, then recomputes them on the next kick", async t => {
  const { add, select, sessions, jobs, calls } = fixture(t);
  const candidates = Array.from({ length: 80 }, (_, i) => add("q" + i, "s" + (i % 20)));
  sessions.unconfirmed = { id: "unconfirmed", stopState: "unconfirmed", messages: [] };
  assert.equal(await select(), 1);
  for (const task of candidates) assert.deepEqual(task.queueReason,
    { code: "global-limit", limit: 1, unconfirmedSessionId: "unconfirmed" });
  assert.deepEqual(calls, []);
  sessions.unconfirmed.stopState = null;
  jobs.set("s0", { sessionId: "s0", engine: "codex" });
  assert.equal(await select(), 1);
  assert.deepEqual(candidates[1].queueReason, { code: "global-limit", limit: 1 });
  assert.deepEqual(candidates[20].queueReason, { code: "session-busy" });
  jobs.clear();
  assert.equal(await select(), 1);
  assert.deepEqual(calls, candidates.slice(0, 20).map(task => task.sessionId));
  for (const task of candidates) assert.equal(task.queueReason, null);
});

test("workflow restart evidence only reserves its own session and never blocks a peer", async t => {
  const { add, select, sessions, settings, calls } = fixture(t);
  const blocked = add("q1", "a");
  const peer = add("q2", "b");
  Object.assign(sessions.a, { stopState: "unconfirmed", unverifiedRestartRecovery: { workflowTaskId: "wf" } });
  await select();
  assert.deepEqual(calls, ["b"]);
  assert.deepEqual(blocked.queueReason, { code: "session-busy", unconfirmedSessionId: "a" });
  assert.equal(peer.queueReason, null);
  assert.deepEqual(queueReason(blocked.input, "a", settings, [], sessions), blocked.queueReason);
  assert.equal(queueReason(peer.input, "b", settings, [], sessions), null);
});

test("all held tasks use the first steering receipt in queue order without rescanning each session tail", async t => {
  const { add, select, calls } = fixture(t);
  let reads = 0;
  const items = Array.from({ length: 100 }, (_, i) => {
    const task = add("q" + i, "a");
    Object.defineProperty(task, "steerDelivery", { get() { reads++; return null; } });
    return task;
  });
  add("later", "a", { queueOrder: "z", steerDelivery: { state: "unknown", requestId: "second" } });
  add("earlier", "a", { queueOrder: "y", steerDelivery: { state: "submitting", requestId: "first" } });
  await select();
  assert.deepEqual(calls, []);
  for (const task of items) assert.deepEqual(task.queueReason, { code: "steer-unconfirmed", requestId: "first" });
  assert.ok(reads <= 2 * items.length, "steering checks should scale linearly");
});

test("a high priority tail cannot bypass its head, equal timestamps retain insertion order", async t => {
  const { add, select, calls } = fixture(t);
  add("z", "session-z");
  add("a", "session-z", { priority: 100 });
  add("second", "session-a");
  add("high", "session-b", { priority: 2 });
  add("first", "session-c", { priority: 3 });
  await select();
  assert.deepEqual(calls, ["session-c", "session-b", "session-z", "session-a"]);
});
