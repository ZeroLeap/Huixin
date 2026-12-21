"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createManagedAgents } = require("../lib/managed-agents");

function harness() {
  const ctx = { nativeSessionId: "native", turnId: "turn", toolCallId: "wait" };
  const job = { sessionId: "p", taskId: "parent", adapter: {}, protocol: "pi-sdk", consumeEvents: true,
    ranTurn: true, nativeId: ctx.nativeSessionId, turnId: ctx.turnId, sourceConnectionId: "source" };
  const parent = { id: "p", managedInvocations: {} };
  const sessions = { p: parent }, tasks = { parent: { id: "parent", sessionId: "p", status: "running", executionPhase: "running" } };
  const state = { sessions, tasks, settings: {} };
  const cancelled = [], subscriptions = new Map(), resumed = [];
  const relay = {
    store: { state }, now: Date.now, getSession: id => sessions[id], getJob: id => id === "p" ? job : null,
    touchSession() {}, emitSession() {}, saveNow() {}, managedSubagentResumeDelayMs: 10000,
    _backendServices: { scheduler: { kick() {} } },
    subscribeTask(id, listener) {
      const set = subscriptions.get(id) || new Set();
      subscriptions.set(id, set.add(listener));
      return () => set.delete(listener);
    },
    async cancelTask(id) { cancelled.push(id); tasks[id].status = "cancelled"; },
    enqueueTask(input) {
      resumed.push(input);
      return tasks.next = { id: "next", sessionId: input.sessionId, status: "completed", executionEnded: true };
    },
  };
  const manager = createManagedAgents(relay);
  const host = manager.forSession("p", () => job.adapter);
  const record = parent.managedInvocations.batch = { id: "batch", state: "running", parentTurnId: ctx.turnId, parentPermissionRevision: 0, children: [] };
  function add(id, status, extra = {}) {
    const binding = { sourceConnectionId: "source" };
    const index = record.children.length;
    sessions[id] = { id, parentSessionId: "p", managedOrigin: { parentSessionId: "p", parentTurnId: ctx.turnId, invocationId: record.id, index, binding } };
    tasks[id] = { id, sessionId: id, status, input: binding, executionEnded: ["failed", "completed"].includes(status), ...extra };
    const ref = { sessionId: id, taskId: id, index, binding, clientRequestId: "request-" + id };
    record.children.push(ref);
    return ref;
  }
  const wait = (sessionIds, signal) => host.waitAgents(ctx, { sessionIds }, signal);
  return { relay, state, parent, tasks, job, cancelled, resumed, subscriptions, add, wait, manager };
}
const transient = { errorInfo: { category: "transient", executionEnded: true } };

test("legacy retry flags are cleared on recovery without dispatching work", () => {
  const h = harness();
  const ref = h.add("a", "failed", transient);
  ref.autoResuming = true;
  ref.autoResumeCount = 1;
  let saves = 0;
  h.relay.saveNow = () => { saves++; };
  h.manager.recover();
  assert.equal(saves, 1);
  assert.equal(ref.autoResuming, undefined);
  assert.equal(ref.autoResumeCount, 1);
  assert.equal(h.resumed.length, 0);
});

test("recovery links the exact persisted retry even if the previous failed task still exists", () => {
  const h = harness();
  const ref = h.add("a", "failed", transient);
  ref.autoResumeCount = 2;
  h.parent.managedInvocations.batch.state = "waiting";
  const input = { clientRequestId: "request-a:resume:2" };
  h.tasks.other = { id: "other", sessionId: "b", input };
  h.tasks.first = { id: "first", sessionId: "a", input: { clientRequestId: "request-a:resume:1" } };
  h.tasks.next = { id: "next", sessionId: "a", status: "queued", input };
  const saved = [];
  h.relay.saveNow = () => saved.push(ref.taskId);
  createManagedAgents(h.relay);
  assert.equal(ref.taskId, "next");
  assert.deepEqual(saved, ["next"]);
  assert.equal(h.tasks.next.status, "queued");
  assert.deepEqual(h.resumed, []);
});

test("recovery keeps the old task on missing retry, foreign session, turn or invocation", () => {
  for (const mismatch of ["request", "session", "turn", "invocation", "index", "parent", "duplicate"]) {
    const h = harness();
    const ref = h.add("a", "failed", transient);
    ref.autoResumeCount = 1;
    const origin = h.state.sessions.a.managedOrigin;
    if (mismatch === "turn") origin.parentTurnId = "foreign";
    if (mismatch === "invocation") origin.invocationId = "foreign";
    if (mismatch === "index") origin.index = 7;
    if (mismatch === "parent") origin.parentSessionId = "foreign";
    h.tasks.next = { id: "next", sessionId: mismatch === "session" ? "b" : "a",
      input: { clientRequestId: mismatch === "request" ? "request-a:resume:2" : "request-a:resume:1" } };
    if (mismatch === "duplicate") h.tasks.copy = { ...h.tasks.next, id: "copy" };
    createManagedAgents(h.relay);
    assert.equal(ref.taskId, "a", mismatch);
    assert.deepEqual(h.resumed, []);
  }
});

test("a tool abort preserves a running child shared with another wait", async () => {
  const h = harness(), controller = new AbortController();
  h.add("a", "running");
  h.add("b", "running");
  h.add("c", "running");
  const first = h.wait(["a", "b"], controller.signal);
  const second = h.wait(["a"], AbortSignal.timeout(2000));
  controller.abort();
  await assert.rejects(first, { code: "MANAGED_CANCELLED" });
  assert.deepEqual(h.cancelled, ["b"]);
  assert.equal(h.tasks.parent.executionPhase, "waiting-for-children");
  Object.assign(h.tasks.a, { status: "completed", executionEnded: true });
  for (const listener of h.subscriptions.get("a")) listener();
  assert.equal((await second).state, "completed");
  assert.equal(h.tasks.parent.executionPhase, "running");
});

test("managed wait unwinds parent state when the entry save fails", async () => {
  const h = harness();
  h.add("a", "completed");
  h.relay.saveNow = () => { throw Error("synthetic disk failure"); };
  await assert.rejects(h.wait(["a"]), /synthetic disk failure/);
  h.relay.saveNow = () => {};
  assert.equal((await h.wait(["a"])).complete, true);
  assert.equal(h.job.waitingForChildren.size, 0);
  assert.equal(h.job.managedWaitCounts.size, 0);
  assert.equal(h.job.waitingEnteredSeq, undefined);
  assert.equal(h.parent.executionState, undefined);
  assert.equal(h.tasks.parent.executionPhase, "running");
  assert.equal(h.tasks.parent.waitingState, undefined);
});

test("a cancelled wait releases its retry timer and another waiter can resume exactly once", async () => {
  const h = harness(), controller = new AbortController();
  const ref = h.add("a", "failed", transient);
  const first = h.wait(["a"], controller.signal);
  h.relay.managedSubagentResumeDelayMs = 0;
  const second = h.wait(["a"], AbortSignal.timeout(2000));
  controller.abort();
  await assert.rejects(first, { code: "MANAGED_CANCELLED" });
  assert.equal(h.job.managedWaitCounts.get("a"), 1);
  assert.equal((await second).state, "completed");
  assert.equal(h.resumed.length, 1);
  assert.equal(ref.autoResumeCount, 1);
  assert.ok(!ref.autoResuming);
  assert.equal(h.subscriptions.get("a").size, 0);
  assert.equal(h.subscriptions.get("next").size, 0);
  assert.equal(h.job.waitingForChildren.size, 0);
});

test("a wait ignores unrelated blocked siblings and targets only blocked work on failure", async () => {
  const h = harness();
  h.add("a", "completed");
  h.add("b", "queued", { queueReason: { unconfirmedSessionId: "other" } });
  h.add("c", "running");
  assert.deepEqual((await h.wait(["a"])).children.map(c => c.sessionId), ["a"]);
  assert.deepEqual([...h.subscriptions.keys()], ["a"]);
  assert.deepEqual(h.cancelled, []);
  await assert.rejects(h.wait(["b", "c"]), { code: "MANAGED_RESOURCE_UNCONFIRMED" });
  assert.deepEqual(h.cancelled, ["b"]);
  assert.equal(h.tasks.c.status, "running");
});

test("hard parent quota cancels only deadlocked children, parent stop still cascades", async () => {
  const h = harness();
  h.state.settings.sourceConcurrencyLimits = { source: 1 };
  h.add("a", "queued");
  h.add("b", "queued");
  h.add("c", "running");
  await assert.rejects(h.wait(["a", "b"]), { code: "MANAGED_RESOURCE_DEADLOCK" });
  assert.deepEqual(h.cancelled, ["a", "b"]);
  h.add("d", "running");
  const waiting = h.wait(["c"]);
  h.job.stopRequested = true;
  for (const listener of h.subscriptions.get("c")) listener();
  await assert.rejects(waiting, { code: "MANAGED_CANCELLED" });
  assert.deepEqual(h.cancelled, ["a", "b", "c", "d"]);
});
