"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { emptyState } = require("../lib/store");
const { createTaskScheduler } = require("../lib/tasks");
const { AUTO_RESUME } = require("../lib/task-restart");

const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(t, direct = false) {
  const state = emptyState();
  const engine = "antigravity";
  const session = state.sessions.s = {
    id: "s", engine, busy: true, project: "D:/synthetic", messages: [{ role: "user", text: "original" }],
  };
  const active = {
    id: "active", sessionId: "s", engine, status: "running", input: { engine, text: "original" },
  };
  if (!direct) state.tasks.active = active;
  const job = { sessionId: "s", engine, turnId: "turn1", taskId: direct ? null : active.id };
  const sent = [], stopped = [], snapshots = [], settled = [];
  const relay = {
    store: { state, save() { snapshots.push(JSON.stringify(state)); } },
    getSession: id => state.sessions[id],
    jobs: new Map([["s", job]]),
    files: { get: id => ({ id, sessionId: "s", name: "img.png", kind: "image", mime: "image/png", bytes: 64 }) },
    async stop(id, scope) {
      stopped.push({ id, scope });
      job.stopRequested = true;
      session.stopState = "stopping";
      return { requested: true, confirmed: false };
    },
    async send(id, text, extra) {
      sent.push({ id, text, extra });
      const live = state.sessions[id];
      live.messages.push({ id: "reply", role: "agent", status: "completed", taskId: extra.taskId, executionEnded: true });
      return live;
    },
  };
  const scheduler = createTaskScheduler(relay, {
    now: () => Date.parse("2026-12-17T00:00:00Z"), onSettled: task => settled.push(task.id),
  });
  const add = (text, options = {}) => scheduler.enqueue({ sessionId: "s", engine, executionMode: "full", text, ...options });
  function finish() {
    relay.jobs.clear();
    session.busy = false;
    session.stopState = null;
    active.status = "interrupted";
    scheduler.kick();
  }
  t.after(() => scheduler.close());
  return { state, scheduler, relay, add, finish, sent, stopped, snapshots, settled, session, job };
}

test("checkpoint guide merges the contiguous block in queue order before promotion and persists one owner", async t => {
  const h = fixture(t);
  const a = h.add("a", { clientRequestId: "a" }), b = h.add("b"), c = h.add("c");
  h.scheduler.reorderQueue("s", { order: [c.id, b.id, a.id] });
  const result = await h.scheduler.guideQueued(b.id);
  assert.equal(result.task.id, b.id);
  assert.deepEqual(result.tasks.map(item => item.id), [b.id]);
  assert.deepEqual(result.task.guideContinuation.mergedTaskIds, [c.id, b.id, a.id]);
  assert.equal(result.task.input.text, "c\n\nb\n\na");
  assert.equal(h.stopped[0].scope.expectedTaskId, "active");
  assert.equal(h.sent.length, 0);
  const saved = h.snapshots.map(JSON.parse).find(s => s.tasks[b.id]?.guideContinuation);
  assert.equal(saved.tasks[b.id].input.text, "c\n\nb\n\na");
  for (const item of [a, c]) {
    assert.equal(saved.tasks[item.id].status, "cancelled");
    assert.equal(saved.tasks[item.id].mergedIntoTaskId, b.id);
    assert.ok(h.settled.includes(item.id));
    assert.throws(() => h.scheduler.resume(item.id), /已合并/);
    assert.throws(() => h.scheduler.editQueued(item.id, { text: "changed" }), /已经开始/);
  }
  assert.equal(h.add("a", { clientRequestId: "a" }).mergedIntoTaskId, b.id);
  h.finish();
  await flush();
  assert.deepEqual(h.sent.map(x => x.text), ["c\n\nb\n\na"]);
  assert.equal(h.sent[0].extra.guideContinuation.originalTaskText, "original");
});

for (const direct of [false, true]) {
  test(`additional guides during the same pending ${direct ? "direct" : "scheduled"} stop append exactly once`, async t => {
    const h = fixture(t, direct);
    const a = h.add("a"), b = h.add("b");
    await h.scheduler.guideQueued(a.id);
    const c = h.add("c");
    const result = await h.scheduler.guideQueued(c.id);
    assert.equal(result.task.id, c.id);
    assert.equal(result.task.mergedIntoTaskId, a.id);
    assert.deepEqual(result.tasks[0].guideContinuation.mergedTaskIds, [a.id, b.id, c.id]);
    await h.scheduler.guideQueued(a.id);
    assert.equal(h.stopped.length, 1);
    if (direct) assert.equal(h.stopped[0].scope.expectedJob, h.job);
    h.session.stopState = "unconfirmed";
    const d = h.add("d");
    await assert.rejects(h.scheduler.guideQueued(d.id), /尚未确认|待核对/);
    assert.equal(h.sent.length, 0);
    h.finish();
    await flush();
    assert.deepEqual(h.sent.map(x => x.text), ["a\n\nb\n\nc", "d"]);
  });
}

test("commands, files, special jobs and distinct execution settings each end a checkpoint batch", async t => {
  for (const [text, extra] of [
    ["m", { model: "different" }], ["e", { effort: "high" }], ["p", { executionMode: "project" }],
    ["skill", { skillNames: ["x"] }], ["mcp", { mcpServerNames: ["x"] }], ["attachment", { attachments: ["a"] }],
    ["ref", { references: ["r"] }], ["workflow", { workflowId: "wf" }], ["round", { groupTurn: { kind: "broadcast" } }],
    ["plan", { collaborationMode: "plan" }], ["timeout", { queueTimeoutMs: 1000 }], ["priority", { priority: 1 }],
    ["task\n／swarm\nmore", {}], ["/compact", {}], ["x".repeat(200000), {}],
  ]) {
    const h = fixture(t);
    const a = h.add("a"), b = h.add(text, extra), c = h.add("c");
    await h.scheduler.guideQueued(a.id);
    assert.equal(h.scheduler.get(a.id).input.text, "a", text);
    assert.equal(h.scheduler.get(b.id).status, "queued", text);
    assert.equal(h.scheduler.get(c.id).status, "queued", text);
    if (text.includes("swarm")) await assert.rejects(h.scheduler.guideQueued(b.id), /命令/);
    if (text === "round") assert.throws(() => h.scheduler.editQueued(b.id, { text: "title\n/swarm\nmore" }), /单独选择/);
    await h.scheduler.close();
  }
});

test("same skills and MCP survive a second concurrent guide without a direct turn id", async t => {
  const h = fixture(t, true);
  delete h.job.turnId;
  const selection = { skillNames: ["alpha"], mcpServerNames: ["beta"] };
  const first = h.add("a", selection);
  const pending = h.scheduler.guideQueued(first.id);
  const second = h.add("b", selection);
  await Promise.all([pending, h.scheduler.guideQueued(second.id)]);
  assert.equal(h.stopped.length, 1);
  assert.equal(h.scheduler.get(first.id).priority, 100);
  h.finish();
  await flush();
  assert.deepEqual(h.sent.map(x => x.text), ["a\n\nb"]);
  assert.deepEqual(h.sent[0].extra.skillNames, ["alpha"]);
  assert.deepEqual(h.sent[0].extra.mcpServerNames, ["beta"]);
});

test("direct checkpoint uses the initial turn even after a steer or an image-only prompt", async t => {
  for (const text of ["goal", ""]) {
    const h = fixture(t, true);
    h.job.userMessageId = "initiating";
    h.session.messages.push({ id: "initiating", role: "user", text, attachments: ["image"] },
      { id: "update", role: "user", text: "earlier steer", steer: true });
    const result = await h.scheduler.guideQueued(h.add("next").id);
    assert.equal(result.task.guideContinuation.originalTaskText, text);
  }
});

test("member and active native command mismatches cannot trigger a stop, resume and member changes keep separate tasks", async t => {
  const h = fixture(t);
  const a = h.add("a"), b = h.add("b"), c = h.add("c");
  h.job.memberId = "other";
  await assert.rejects(h.scheduler.guideQueued(a.id), /不同成员/);
  delete h.job.memberId;
  h.job.nativeCommand = { name: "native" };
  await assert.rejects(h.scheduler.guideQueued(a.id), /原生命令/);
  delete h.job.nativeCommand;
  assert.equal(h.stopped.length, 0);
  h.scheduler.get(b.id).resumedFrom = "earlier";
  h.scheduler.get(c.id).memberId = "other";
  await h.scheduler.guideQueued(a.id);
  assert.equal(h.scheduler.get(a.id).input.text, "a");
  assert.equal(h.scheduler.get(b.id).status, "queued");
  assert.equal(h.scheduler.get(c.id).status, "queued");
});

test("an uncaught stop error or negative receipt never reports a successful interruption", async t => {
  for (const direct of [false, true]) {
    for (const [stop, problem] of [
      [async () => { throw new Error("stop transport closed"); }, /stop transport closed/],
      [async () => ({ requested: false, confirmed: true, alreadyEnded: true }), null],
      [async () => ({ confirmed: false, error: "stop rejected" }), /stop rejected/],
    ]) {
      const h = fixture(t, direct);
      const a = h.add("a");
      h.relay.stop = stop;
      if (problem) await assert.rejects(h.scheduler.guideQueued(a.id), problem);
      else {
        const result = await h.scheduler.guideQueued(a.id);
        assert.equal(result.stopped, false);
        assert.equal(result.interruptedTaskId, null);
      }
      assert.equal(h.scheduler.get(a.id).status, "queued");
      assert.equal(h.sent.length, 0);
    }
  }
});

test("an unknown direct steer blocks any checkpoint mutation or stop, and another session stays independent", async t => {
  const h = fixture(t);
  h.state.sessions.other = { id: "other", busy: true, engine: "antigravity", messages: [] };
  const a = h.add("a"), other = h.add("other", { sessionId: "other" }), b = h.add("b");
  h.session.steerDelivery = { requestId: "awaiting", state: "unknown" };
  await assert.rejects(h.scheduler.guideQueued(b.id), /待核对/);
  assert.equal(h.stopped.length, 0);
  assert.equal(h.scheduler.get(a.id).status, "queued");
  delete h.session.steerDelivery;
  await h.scheduler.guideQueued(b.id);
  assert.equal(h.scheduler.get(b.id).input.text, "a\n\nb");
  assert.equal(h.scheduler.get(other.id).status, "queued");
  assert.equal(h.scheduler.get(other.id).input.text, "other");
});

test("joining two code blocks cannot turn a quoted swarm marker into a live command", async t => {
  const h = fixture(t);
  const a = h.add("example\n~~~"), b = h.add("~~~\n/swarm\n~~~");
  await h.scheduler.guideQueued(a.id);
  assert.equal(h.scheduler.get(a.id).input.text, "example\n~~~");
  assert.equal(h.scheduler.get(b.id).status, "queued");
});

test("failed checkpoint save restores all text, ranks and terminal flags before a stop can escape", async t => {
  const h = fixture(t);
  const a = h.add("different", { model: "other" }), b = h.add("b"), c = h.add("c");
  await flush();
  const save = h.relay.store.save;
  h.relay.store.save = () => { throw new Error("store unavailable"); };
  await assert.rejects(h.scheduler.guideQueued(c.id), /store unavailable/);
  h.relay.store.save = save;
  assert.equal(h.stopped.length, 0);
  assert.deepEqual(h.settled, []);
  for (const item of [a, b, c]) {
    const live = h.scheduler.get(item.id);
    assert.equal(live.status, "queued");
    assert.equal(live.input.text, item.input.text);
    assert.equal(live.queueOrder, undefined);
    assert.equal(live.mergedIntoTaskId, undefined);
    assert.equal(live.guideContinuation, undefined);
  }
  const retry = await h.scheduler.guideQueued(c.id);
  assert.equal(retry.task.durability, undefined);
  assert.equal(retry.task.input.text, "b\n\nc");
});

test("restart recovery of an unsent guide preserves its combined input without replaying folded tasks", async t => {
  const h = fixture(t);
  const a = h.add("a"), b = h.add("b");
  await h.scheduler.guideQueued(a.id);
  await h.scheduler.close();
  h.finish();
  const recovered = createTaskScheduler(h.relay);
  t.after(() => recovered.close());
  assert.throws(() => recovered.resume(b.id, { [AUTO_RESUME]: true }), /已合并/);
  const next = recovered.resume(a.id, { [AUTO_RESUME]: true });
  assert.deepEqual(next.guideContinuation.mergedTaskIds, [a.id, b.id]);
  await flush();
  assert.deepEqual(h.sent.map(x => x.text), ["a\n\nb"]);
  assert.equal(h.sent[0].extra.guideContinuation.originalTaskText, "original");
});
