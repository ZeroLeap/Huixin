"use strict";
// 发送队列（输入框上方）：调整顺序、修改排队消息、把排队消息「引导」进当前这一轮。
// 假 relay、无模型调用、无网络。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { emptyState } = require("../lib/store");
const { createTaskScheduler, canRunWithJobs } = require("../lib/tasks");

function deferred() { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; }
async function flush() { for (let i = 0; i < 50; i += 1) await Promise.resolve(); }

function setup(t, opts = {}) {
  const state = emptyState();
  Object.assign(state.settings, { maxConcurrentTasks: 4, maxConcurrentPerEngine: 4 });
  const pending = new Map(), calls = [], steers = [], stops = [];
  let time = Date.parse("2026-11-08T04:00:00.000Z");
  const relay = {
    store: { state, save() {} },
    files: { get(id) { return (opts.files && opts.files[id]) || null; } },
    jobs: new Map(),
    getJob(id) { return this.jobs.get(id) || null; },
    getSession(id) { assert.ok(state.sessions[id]); return state.sessions[id]; },
    canRunTask(input, id) { return canRunWithJobs(input, id, state.settings, this.jobs, state.sessions); },
    async send(id, text, extra) {
      const gate = deferred();
      const rec = { sessionId: id, text, extra, gate };
      calls.push(rec); pending.set(extra.taskId, rec);
      const s = this.getSession(id); s.busy = true;
      rec.message = { id: "m_" + extra.taskId, role: "agent", taskId: extra.taskId, status: "streaming", engine: extra.engine };
      s.messages.push(rec.message);
      this.jobs.set(id, { sessionId: id, taskId: extra.taskId, turnId: "synthetic-turn-1", engine: extra.engine, executionMode: extra.executionMode, project: s.project });
      await gate.promise;
      return s;
    },
    async stop(id, stopOpts) {
      stops.push(stopOpts ? { id, ...stopOpts } : id);
      if (opts.autoStopFinish) {
        const job = this.jobs.get(id);
        if (job && (!stopOpts?.expectedTaskId || job.taskId === stopOpts.expectedTaskId)) {
          finish(job.taskId, "interrupted");
          return { requested: true, confirmed: true };
        }
        if (stopOpts?.expectedTaskId) return { requested: false, confirmed: true, alreadyEnded: true };
        return { requested: true, confirmed: true };
      }
      return { requested: true, confirmed: false };
    },
    async steer(id, body) {
      steers.push({ id, body });
      if (opts.steerGate) await opts.steerGate.promise;
      if (opts.steerError) throw opts.steerError;
      return { message: { id: "m_steer", role: "user", text: body.text, steer: true } };
    },
  };
  const scheduler = createTaskScheduler(relay, { now: () => time, stopReceiptTimeoutMs: 5 });
  const session = (id, extra = {}) => (state.sessions[id] = { id, engine: "codex", project: "D:/p/" + id, messages: [], busy: false, draftAttachments: [], rev: 0, ...extra });
  const enqueue = (id, text, extra = {}) => { time += 1000; return scheduler.enqueue({ sessionId: id, engine: "codex", text, executionMode: "read-only", ...extra }); };
  const finish = (taskId, status = "completed") => {
    const rec = pending.get(taskId); if (!rec) return;
    const s = relay.getSession(rec.sessionId);
    rec.message.status = status; rec.message.text = status === "interrupted" ? "stopped" : "done"; s.busy = false; relay.jobs.delete(s.id); pending.delete(taskId);
    scheduler.mirrorSession(s); rec.gate.resolve();
  };
  t.after(async () => { await scheduler.close(); await flush(); for (const id of [...pending.keys()]) finish(id); await flush(); });
  return { state, relay, scheduler, session, enqueue, finish, calls, steers, stops };
}

test("reorder only permutes this session's queued messages and the scheduler follows the new order", async (t) => {
  const h = setup(t);
  h.session("a"); h.session("b");
  const running = h.enqueue("a", "first");
  await flush();
  assert.equal(h.calls.length, 1);
  const q1 = h.enqueue("a", "q1"), q2 = h.enqueue("a", "q2"), q3 = h.enqueue("a", "q3");
  const other = h.enqueue("b", "other");
  await flush();
  // 其他会话照常执行，不受影响
  assert.ok(h.calls.some((c) => c.sessionId === "b"));
  for (const bad of [null, [], { order: [q1.id] }, { order: [q1.id, q2.id, q3.id, other.id] }, { order: [q1.id, q1.id, q2.id] }, { order: [q3.id, q2.id, q1.id], x: 1 }]) {
    assert.throws(() => h.scheduler.reorderQueue("a", bad), (e) => e.statusCode === 400 || e.statusCode === 409);
  }
  const r = h.scheduler.reorderQueue("a", { order: [q3.id, q1.id, q2.id] });
  assert.deepEqual(r.tasks.map((x) => x.id), [q3.id, q1.id, q2.id]);
  assert.deepEqual(h.scheduler.list({ sessionId: "a", status: "queued" }).sort((x, y) => x.queueRank.localeCompare(y.queueRank)).map((x) => x.id), [q3.id, q1.id, q2.id]);
  h.finish(running.id);
  await flush();
  assert.equal(h.calls.filter((c) => c.sessionId === "a").length, 2);
  assert.equal(h.calls.filter((c) => c.sessionId === "a")[1].extra.taskId, q3.id);
});

test("edit changes only the text of a still-queued message", async (t) => {
  const h = setup(t);
  h.session("a");
  const running = h.enqueue("a", "first");
  await flush();
  const q = h.enqueue("a", "old text");
  assert.throws(() => h.scheduler.editQueued(q.id, { text: "x", engine: "grok" }), (e) => e.statusCode === 400);
  assert.throws(() => h.scheduler.editQueued(q.id, { text: "   " }), (e) => e.statusCode === 400);
  const edited = h.scheduler.editQueued(q.id, { text: "  new text  " });
  assert.equal(edited.input.text, "new text");
  assert.equal(edited.engine, "codex");
  assert.throws(() => h.scheduler.editQueued(running.id, { text: "nope" }), (e) => e.statusCode === 409);
});

test("guide steers a queued text into the live turn and removes it from the queue", async (t) => {
  const h = setup(t);
  h.session("a");
  h.enqueue("a", "first");
  await flush();
  const q = h.enqueue("a", "please also check tests");
  const r = await h.scheduler.steerQueued(q.id, { expectedTurnId: "synthetic-turn-1", clientRequestId: "steer:" + q.id });
  assert.equal(h.steers.length, 1);
  assert.equal(h.steers[0].body.text, "please also check tests");
  assert.equal(r.task.status, "cancelled");
  assert.equal(h.scheduler.list({ sessionId: "a", status: "queued" }).length, 0);
});

test("guide failure keeps the message queued; while steering it is not dispatched or editable", async (t) => {
  const gate = deferred();
  const err = Object.assign(new Error("turn ended"), { statusCode: 409, fallback: "queue" });
  const h = setup(t, { steerGate: gate, steerError: err });
  h.session("a");
  const running = h.enqueue("a", "first");
  await flush();
  const q = h.enqueue("a", "add this");
  const p = h.scheduler.steerQueued(q.id, { expectedTurnId: "synthetic-turn-1", clientRequestId: "steer:" + q.id });
  await flush();
  assert.equal(h.scheduler.list({ sessionId: "a", status: "queued" })[0].steering, true);
  assert.throws(() => h.scheduler.editQueued(q.id, { text: "x" }), (e) => e.statusCode === 409);
  await assert.rejects(h.scheduler.cancel(q.id), (e) => e.statusCode === 409);
  // 这一轮结束了：插话中的消息不能被同时派发
  h.finish(running.id);
  await flush();
  assert.equal(h.calls.length, 1);
  gate.resolve();
  await assert.rejects(p, (e) => e === err);
  await flush();
  // 失败后恢复成普通排队，并按顺序派发
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].extra.taskId, q.id);
});

test("guide refuses attachments, commands and a different engine without calling steer", async (t) => {
  const h = setup(t);
  h.session("a");
  h.enqueue("a", "first");
  await flush();
  const other = h.enqueue("a", "for grok", { engine: "grok" });
  await assert.rejects(h.scheduler.steerQueued(other.id, { expectedTurnId: "synthetic-turn-1", clientRequestId: "steer:" + other.id }), (e) => e.statusCode === 409);
  assert.equal(h.steers.length, 0);
});

test("messages queued in the same millisecond run in the order they were sent", async (t) => {
  const h = setup(t);
  h.session("a");
  const running = h.enqueue("a", "first");
  await flush();
  // Same clock reading for all of them: only insertion order can tell them apart.
  // Task ids end in a random suffix, so an id tie-break would shuffle 12 of them.
  const sent = [];
  for (let i = 0; i < 12; i += 1) sent.push(h.scheduler.enqueue({ sessionId: "a", engine: "codex", text: "q" + i, executionMode: "read-only" }));
  assert.equal(new Set(sent.map((task) => task.createdAt)).size, 1);
  let current = running.id;
  for (const next of sent) {
    h.finish(current); await flush();
    assert.equal(h.calls.at(-1).extra.taskId, next.id);
    current = next.id;
  }
  assert.deepEqual(h.calls.map((call) => call.text), ["first", ...sent.map((_, i) => "q" + i)]);
});

test("preempt moves the chosen queued message to head, stops the running turn, and dispatches it immediately once stopped", async (t) => {
  const h = setup(t, { autoStopFinish: true });
  h.session("a"); h.session("b");
  const running = h.enqueue("a", "long running");
  const other = h.enqueue("b", "other conversation");
  await flush();
  const q1 = h.enqueue("a", "later 1");
  const q2 = h.enqueue("a", "urgent jump");
  await flush();
  const res = await h.scheduler.preemptQueued(q2.id);
  await flush();
  assert.equal(res.stopped, true);
  assert.equal(res.interruptedTaskId, running.id);
  assert.deepEqual(h.stops.map((x) => (typeof x === "string" ? x : x.id)), ["a"]);
  assert.equal(h.stops[0].expectedTaskId, running.id);
  assert.equal(h.scheduler.get(running.id).status, "interrupted");
  assert.equal(h.scheduler.get(other.id).status, "running", "preempt never stops another conversation");
  assert.equal(h.scheduler.get(q2.id).status, "running");
  assert.equal(h.scheduler.get(q1.id).status, "queued");
  assert.equal(h.calls.filter((c) => c.sessionId === "a").at(-1).extra.taskId, q2.id);
  h.finish(q2.id); await flush();
  assert.equal(h.scheduler.get(q1.id).status, "running");
});

test("preempt refuses unconfirmed session or pending steer without stopping or reordering", async (t) => {
  const h = setup(t);
  h.session("a");
  const running = h.enqueue("a", "first");
  await flush();
  const q1 = h.enqueue("a", "q1");
  const q2 = h.enqueue("a", "q2");
  h.state.sessions.a.stopState = "unconfirmed";
  await assert.rejects(h.scheduler.preemptQueued(q2.id), (e) => e.statusCode === 409);
  assert.equal(h.stops.length, 0);
  h.state.sessions.a.stopState = null;
  h.state.tasks[q1.id].steerDelivery = { state: "unknown", requestId: "req_1" };
  await assert.rejects(h.scheduler.preemptQueued(q2.id), (e) => e.statusCode === 409);
  assert.equal(h.stops.length, 0);
  h.finish(running.id);
});

test("universal checkpoint guide pauses the running ACP turn and dispatches the guided item with original task context without mutating user text", async (t) => {
  const h = setup(t, { autoStopFinish: true, files: { a_shot: { id: "a_shot", sessionId: "a", name: "shot.png", kind: "image", mime: "image/png", bytes: 68 } } });
  h.session("a", { engine: "antigravity" });
  const running = h.enqueue("a", "fix modal layout", { engine: "antigravity" });
  await flush();
  const q1 = h.enqueue("a", "later task", { engine: "antigravity" });
  const q2 = h.enqueue("a", "look at this screenshot too", { engine: "antigravity", attachments: ["a_shot"] });
  const cross = h.enqueue("a", "switch to codex", { engine: "codex" });
  await flush();

  // Different engine cannot use checkpoint guide
  await assert.rejects(h.scheduler.guideQueued(cross.id), (e) => e.statusCode === 409 && /不同智能体/.test(e.message));
  assert.equal(h.stops.length, 0);

  // Same engine checkpoint guide pauses running turn and dispatches q2 immediately with guideContinuation
  const res = await h.scheduler.guideQueued(q2.id);
  await flush();
  assert.equal(res.mode, "checkpoint");
  assert.equal(res.stopped, true);
  assert.equal(res.interruptedTaskId, running.id);
  assert.deepEqual(h.stops.map((x) => (typeof x === "string" ? x : x.id)), ["a"]);
  assert.equal(h.stops[0].expectedTaskId, running.id);
  assert.equal(h.scheduler.get(running.id).status, "interrupted");
  assert.equal(h.scheduler.get(q2.id).status, "running");
  assert.equal(h.scheduler.get(q2.id).input.text, "look at this screenshot too", "original user text stays untouched");
  const dispatched = h.calls.filter((c) => c.sessionId === "a").at(-1);
  assert.equal(dispatched.extra.taskId, q2.id);
  assert.equal(dispatched.extra.guideContinuation?.mode, "checkpoint");
  assert.equal(dispatched.extra.guideContinuation?.pausedTaskId, running.id);
  assert.equal(dispatched.extra.guideContinuation?.originalTaskText, "fix modal layout");
  assert.deepEqual(dispatched.extra.attachments, ["a_shot"]);
  h.finish(q2.id); await flush();
  assert.equal(h.scheduler.get(q1.id).status, "running");
});

test("preempt and cancel scope stop strictly to the old active task and never stop a newly started preempted message", async (t) => {
  const h = setup(t, { autoStopFinish: true });
  h.session("a");
  const running = h.enqueue("a", "old turn");
  await flush();
  const q1 = h.enqueue("a", "follow-up preempt");
  await flush();

  // Simulate race: old turn ends right as cancel/stop reaches relay, so q1 starts first.
  const origStop = h.relay.stop.bind(h.relay);
  h.relay.stop = async (id, stopOpts) => {
    h.finish(running.id, "completed");
    await flush();
    return origStop(id, stopOpts);
  };

  const res = await h.scheduler.preemptQueued(q1.id);
  await flush();
  assert.equal(res.interruptedTaskId, running.id);
  assert.equal(h.stops[0].expectedTaskId, running.id, "stop must carry expectedTaskId of the old turn");
  assert.equal(h.scheduler.get(q1.id).status, "running", "newly started preempted message must NEVER be stopped");
  h.finish(q1.id, "completed");
  await flush();
  assert.equal(h.scheduler.get(q1.id).status, "completed");
});
