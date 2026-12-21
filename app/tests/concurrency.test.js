"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { emptyState, touchSession } = require("../lib/store");
const { createTaskScheduler, canRunWithJobs, normalizeProjectPath, publicTask } = require("../lib/tasks");

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function flush() {
  // 调度器只有 Promise 微任务；假 Agent 的结束由测试显式控制，无真实计时等待。
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

test("task events serialize once for matching subscribers and always notify the scheduler", () => {
  const state = emptyState();
  const task = { id: "t", sessionId: "s", status: "running", input: {} };
  let projections = 0;
  const message = { role: "agent", taskId: task.id, get text() { projections++; return "reply"; } };
  state.sessions.s = { messages: [message] };
  const notifications = [];
  const scheduler = createTaskScheduler({ store: { state } }, { onEmit: task => notifications.push(task.id) });
  const frames = [];
  const sink = { write: frame => frames.push(frame) };
  scheduler.emitTask(task);
  scheduler.subscribe("other", sink);
  scheduler.emitTask(task);
  assert.equal(projections, 0);
  assert.deepEqual(frames, []);
  const unsubscribe = scheduler.subscribe(task.id, sink);
  const unsubscribeAll = scheduler.subscribe(null, sink);
  scheduler.emitTask(task);
  assert.equal(projections, 1);
  assert.equal(frames.length, 2);
  assert.equal(frames[0], frames[1]);
  assert.equal(JSON.parse(frames[0].split("\ndata: ")[1]).message.text, "reply");
  unsubscribe();
  unsubscribeAll();
  scheduler.emitTask(task);
  assert.equal(projections, 1);
  assert.deepEqual(notifications, ["t", "t", "t", "t"]);
});

function setup(settings, options) {
  const opts = options || {};
  const state = emptyState();
  Object.assign(state.settings, settings);
  const calls = [];
  const pending = new Map();
  const stopped = [];
  let time = Date.parse("2026-10-13T01:00:00.000Z");
  let saved = 0;
  const relay = {
    store: { state, save() { saved += 1; } },
    jobs: new Map(),
    getJob(id) { return this.jobs.get(id) || null; },
    getSession(id) {
      if (!state.sessions[id]) throw Object.assign(new Error("会话不存在"), { statusCode: 404 });
      return state.sessions[id];
    },
    canRunTask(input, id) { return canRunWithJobs(input, id, state.settings, this.jobs, state.sessions); },
    async send(id, text, extra) {
      const gate = deferred();
      const rec = { sessionId: id, text, extra, gate, message: null };
      calls.push(rec);
      pending.set(extra.taskId, rec);
      if (opts.registration) await opts.registration.promise;
      const session = this.getSession(id);
      session.busy = true;
      const message = {
        id: `m-${extra.taskId}`, role: "agent", status: "streaming", text: "", taskId: extra.taskId,
        engine: extra.engine, nativeId: `native-${id}`, createdAt: new Date(time).toISOString(),
        startedAt: extra.startedAt,
      };
      rec.message = message;
      session.messages.push(message);
      this.jobs.set(id, {
        sessionId: id, taskId: extra.taskId, agentMsgId: message.id, engine: extra.engine,
        executionMode: extra.executionMode, project: session.project, nativeId: message.nativeId,
      });
      scheduler.mirrorSession(session);
      await gate.promise;
      return session;
    },
    async stop(id) {
      stopped.push(id);
      const job = this.getJob(id);
      finish(job.taskId, "interrupted");
      return { requested: true, confirmed: true };
    },
  };
  const scheduler = createTaskScheduler(relay, { now: () => time });
  function session(id, engine, project) {
    state.sessions[id] = {
      id, engine: engine || "codex", project: project || `C:/projects/${id}`, messages: [],
      busy: false, draftAttachments: [], rev: 0, lastActivityAt: null,
    };
    return state.sessions[id];
  }
  function enqueue(id, engine, executionMode, extra) {
    return scheduler.enqueue({ sessionId: id, text: id, engine, executionMode: executionMode || "read-only", ...extra });
  }
  function finish(taskId, status) {
    const rec = pending.get(taskId);
    assert.ok(rec && rec.message, "假 Agent 应已创建回复");
    pending.delete(taskId);
    const live = relay.getSession(rec.sessionId);
    rec.message.status = status || "completed";
    rec.message.text = `done-${rec.sessionId}`;
    rec.message.finishedAt = new Date(time).toISOString();
    live.busy = false;
    touchSession(live, { now: time, activity: true });
    relay.jobs.delete(rec.sessionId);
    scheduler.mirrorSession(live);
    rec.gate.resolve();
  }
  return { relay, scheduler, state, calls, session, enqueue, finish, stopped, advance(ms) { time += ms; }, saved: () => saved };
}

test("default concurrency 1 keeps the global queue serial", async () => {
  const h = setup({ maxConcurrentTasks: 1 });
  h.session("a"); h.session("b", "grok");
  const a = h.enqueue("a", "codex");
  const b = h.enqueue("b", "grok");
  await flush();
  assert.deepEqual(h.calls.map((c) => c.sessionId), ["a"]);
  assert.equal(h.scheduler.get(b.id).status, "queued");
  h.finish(a.id); await flush();
  assert.deepEqual(h.calls.map((c) => c.sessionId), ["a", "b"]);
  h.finish(b.id); await flush();
  assert.equal(h.scheduler.get(b.id).status, "completed");
});

test("two sessions in different projects run concurrently when limit is 2", async () => {
  const h = setup({ maxConcurrentTasks: 2 });
  h.session("a"); h.session("b", "grok");
  const a = h.enqueue("a", "codex", "project");
  const b = h.enqueue("b", "grok", "full");
  await flush();
  assert.equal(h.relay.jobs.size, 2);
  assert.equal(h.scheduler.get(a.id).status, "running");
  assert.equal(h.scheduler.get(b.id).status, "running");
  h.finish(a.id); h.finish(b.id); await flush();
});

test("per-engine limit defaults to 1 and allows another engine to bypass", async () => {
  const h = setup({ maxConcurrentTasks: 3, maxConcurrentPerEngine: 1 });
  h.session("a"); h.session("b"); h.session("c", "grok");
  const a = h.enqueue("a", "codex");
  const b = h.enqueue("b", "codex");
  const c = h.enqueue("c", "grok");
  await flush();
  assert.deepEqual(h.calls.map((call) => call.sessionId), ["a", "c"]);
  assert.equal(h.scheduler.get(b.id).status, "queued");
  h.finish(a.id); await flush();
  assert.equal(h.scheduler.get(b.id).status, "running");
  h.finish(b.id); h.finish(c.id); await flush();
});

test("per-engine limit 2 allows two instances across different projects", async () => {
  const h = setup({ maxConcurrentTasks: 2, maxConcurrentPerEngine: 2 });
  h.session("a"); h.session("b");
  const a = h.enqueue("a", "codex"); const b = h.enqueue("b", "codex");
  await flush();
  assert.equal(h.relay.jobs.size, 2);
  h.finish(a.id); h.finish(b.id); await flush();
});

test("multiple writable conversations in the same project run concurrently within limits", async () => {
  const h = setup({ maxConcurrentTasks: 3, maxConcurrentPerEngine: 3 });
  h.session("a", "codex", "C:\\Workspace\\Repo\\");
  h.session("b", "grok", "c:/workspace/repo/child/../");
  h.session("c", "claude", "C:/WORKSPACE/REPO");
  const a = h.enqueue("a", "codex", "project");
  const b = h.enqueue("b", "grok", "full");
  const c = h.enqueue("c", "claude", "read-only");
  await flush();
  assert.deepEqual(h.calls.map((call) => call.sessionId), ["a", "b", "c"]);
  assert.equal(h.scheduler.get(a.id).status, "running");
  assert.equal(h.scheduler.get(b.id).status, "running");
  assert.equal(h.scheduler.get(c.id).status, "running");
  h.finish(a.id); h.finish(b.id); h.finish(c.id); await flush();
  assert.equal(normalizeProjectPath("C:\\Workspace\\Repo\\"), normalizeProjectPath("c:/workspace/repo/"));
});

test("one reader and one writer in the same project run together", async () => {
  const h = setup({ maxConcurrentTasks: 2 });
  h.session("a", "codex", "C:/same"); h.session("b", "grok", "c:/same/");
  const a = h.enqueue("a", "codex"); const b = h.enqueue("b", "grok", "project");
  await flush();
  assert.equal(h.relay.jobs.size, 2);
  h.finish(a.id); h.finish(b.id); await flush();
});

test("tasks within one session remain sequential even with different engines", async () => {
  const h = setup({ maxConcurrentTasks: 2, maxConcurrentPerEngine: 2 });
  h.session("a");
  const a = h.enqueue("a", "codex"); const b = h.enqueue("a", "grok");
  await flush();
  assert.equal(h.calls.length, 1);
  h.finish(a.id); await flush();
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].extra.engine, "grok");
  h.finish(b.id); await flush();
});

test("a blocked queue head becomes first choice as soon as capacity is freed", async () => {
  const h = setup({ maxConcurrentTasks: 2, maxConcurrentPerEngine: 1 });
  for (const id of ["blocker", "head", "bypass", "later"]) h.session(id);
  const blocker = h.enqueue("blocker", "codex"); await flush();
  h.advance(1); const head = h.enqueue("head", "codex");
  h.advance(1); const bypass = h.enqueue("bypass", "grok");
  h.advance(1); const later = h.enqueue("later", "claude"); await flush();
  assert.deepEqual(h.calls.map((call) => call.sessionId), ["blocker", "bypass"]);
  h.finish(blocker.id); await flush();
  assert.deepEqual(h.calls.map((call) => call.sessionId), ["blocker", "bypass", "head"]);
  assert.equal(h.scheduler.get(later.id).status, "queued");
  h.finish(head.id); h.finish(bypass.id); await flush();
  h.finish(later.id); await flush();
});

test("a later task cannot bypass an earlier blocked task in the same session", async () => {
  const h = setup({ maxConcurrentTasks: 2, maxConcurrentPerEngine: 1 });
  h.session("blocker"); h.session("a");
  const blocker = h.enqueue("blocker", "codex"); await flush();
  const head = h.enqueue("a", "codex"); const later = h.enqueue("a", "grok"); await flush();
  assert.equal(h.calls.length, 1);
  assert.equal(h.scheduler.get(later.id).status, "queued");
  h.finish(blocker.id); await flush();
  assert.equal(h.calls[1].extra.taskId, head.id);
  h.finish(head.id); await flush();
  assert.equal(h.calls[2].extra.taskId, later.id);
  h.finish(later.id); await flush();
});

test("launch reservations enforce capacity and engine limits before jobs are registered", async () => {
  const registration = deferred();
  const h = setup({ maxConcurrentTasks: 2, maxConcurrentPerEngine: 1 }, { registration });
  h.session("a"); h.session("b"); h.session("c");
  const a = h.enqueue("a", "codex"); const b = h.enqueue("b", "codex"); const c = h.enqueue("c", "grok");
  await flush();
  assert.equal(h.relay.jobs.size, 0);
  assert.deepEqual(h.calls.map((call) => call.sessionId), ["a", "c"]);
  registration.resolve(); await flush();
  assert.equal(h.relay.jobs.size, 2);
  h.finish(a.id); await flush();
  h.finish(b.id); h.finish(c.id); await flush();
});

test("increasing limits and kicking the scheduler fills the new slot", async () => {
  const h = setup({ maxConcurrentTasks: 1 }); h.session("a"); h.session("b");
  const a = h.enqueue("a", "codex"); const b = h.enqueue("b", "codex"); await flush();
  h.state.settings.maxConcurrentTasks = 2;
  h.state.settings.maxConcurrentPerEngine = 2;
  h.scheduler.kick(); await flush();
  assert.equal(h.relay.jobs.size, 2);
  h.finish(a.id); h.finish(b.id); await flush();
});

test("direct relay jobs count toward limits and their completion wakes queued tasks", async () => {
  const h = setup({ maxConcurrentTasks: 2, maxConcurrentPerEngine: 1 });
  const direct = h.session("direct"); h.session("a"); h.session("b");
  direct.busy = true;
  h.relay.jobs.set(direct.id, { sessionId: direct.id, engine: "codex", executionMode: "read-only", project: direct.project });
  const a = h.enqueue("a", "codex"); const b = h.enqueue("b", "grok"); await flush();
  assert.deepEqual(h.calls.map((call) => call.sessionId), ["b"]);
  direct.busy = false; h.relay.jobs.delete(direct.id); h.scheduler.mirrorSession(direct); await flush();
  assert.equal(h.scheduler.get(a.id).status, "running");
  h.finish(a.id); h.finish(b.id); await flush();
});

test("handoff metadata is snapshotted and delivered without automatic context transfer", async () => {
  const h = setup(); h.session("a");
  const handoff = { sourceMessageId: "source", fromEngine: "codex", toEngine: "grok", handoffMessageId: "handoff" };
  const task = h.enqueue("a", "grok", "read-only", { handoff });
  handoff.toEngine = "changed-after-enqueue";
  task.handoff.fromEngine = "changed-after-return";
  await flush();
  assert.deepEqual(h.calls[0].extra.handoff, { sourceMessageId: "source", fromEngine: "codex", toEngine: "grok", handoffMessageId: "handoff" });
  assert.equal(h.calls[0].extra.skipContextTransfer, true);
  assert.equal(h.calls[0].extra.startedAt, "2026-10-13T01:00:00.000Z");
  h.advance(1000); h.finish(task.id); await flush();
  assert.equal(h.scheduler.get(task.id).finishedAt, "2026-10-13T01:00:01.000Z");
  h.scheduler.get(task.id).revertedAt = "2026-10-13T02:00:00.000Z";
  assert.equal(publicTask(h.scheduler.get(task.id)).revertedAt, "2026-10-13T02:00:00.000Z");
});

test("cancelling one concurrent task stops only its session and keeps the other running", async () => {
  const h = setup({ maxConcurrentTasks: 2 }); h.session("a"); h.session("b");
  const a = h.enqueue("a", "codex"); const b = h.enqueue("b", "grok"); await flush();
  const cancelled = await h.scheduler.cancel(b.id); await flush();
  assert.deepEqual(h.stopped, ["b"]);
  assert.equal(cancelled.status, "interrupted");
  assert.equal(h.scheduler.get(a.id).status, "running");
  assert.equal(h.relay.getJob("a").taskId, a.id);
  h.finish(a.id); await flush();
});

test("session mirroring reads that session's job rather than the compatibility first job", async () => {
  const h = setup({ maxConcurrentTasks: 2 }); h.session("a"); h.session("b");
  const a = h.enqueue("a", "codex"); const b = h.enqueue("b", "grok"); await flush();
  h.relay.getJob("b").turnId = "turn-b";
  h.relay.getSession("b").messages[0].turnId = "turn-b";
  h.scheduler.mirrorSession(h.relay.getSession("b"));
  assert.equal(h.scheduler.get(b.id).turnId, "turn-b");
  assert.equal(h.scheduler.get(a.id).turnId, null);
  assert.equal(h.scheduler.get(b.id).nativeId, "native-b");
  h.finish(a.id); h.finish(b.id); await flush();
});

test("a dispatch failure preserves its cause and releases capacity for the next task", async () => {
  const h = setup(); h.session("a"); h.session("b");
  const send = h.relay.send;
  h.relay.send = function guardedSend(id, text, extra) {
    if (id === "a") return Promise.reject(Object.assign(new Error("这个智能体没有启用"), { statusCode: 400 }));
    return send.call(this, id, text, extra);
  };
  const a = h.enqueue("a", "codex"); const b = h.enqueue("b", "grok"); await flush();
  assert.equal(h.scheduler.get(a.id).status, "failed");
  assert.equal(h.scheduler.get(a.id).error, "这个智能体没有启用");
  assert.equal(h.state.sessions.a.lastActivityAt, "2026-10-13T01:00:00.000Z");
  assert.equal(h.scheduler.get(b.id).status, "running");
  h.finish(b.id); await flush();
});

test("cancelling an unstarted queued task records activity without creating a reply", async () => {
  const h = setup(); h.session("a");
  const task = h.enqueue("a", "codex");
  const cancelled = await h.scheduler.cancel(task.id); await flush();
  assert.equal(cancelled.status, "cancelled");
  assert.equal(h.calls.length, 0);
  assert.equal(h.state.sessions.a.messages.length, 0);
  assert.equal(h.state.sessions.a.lastActivityAt, "2026-10-13T01:00:00.000Z");
  assert.equal(h.state.sessions.a.rev, 1);
});
