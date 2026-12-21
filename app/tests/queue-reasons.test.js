"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { emptyState } = require("../lib/store");
const { queueReason, canRunWithJobs, createTaskScheduler, publicTask, TASK_STATUSES } = require("../lib/tasks");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { tmpDir } = require("./helpers");

const LIMITS = { maxConcurrentTasks: 4, maxConcurrentPerEngine: 4, defaultEngine: "codex" };
const INPUT = { engine: "codex", executionMode: "read-only" };
const SESSIONS = {
  candidate: { id: "candidate", engine: "codex", project: "D:\\Workspace\\Repo\\" },
  other: { id: "other", engine: "codex", project: "d:/workspace/repo/child/../" },
};

function reason(input = INPUT, settings = LIMITS, jobs = [], sessions = SESSIONS) {
  return queueReason(input, "candidate", settings, jobs, sessions);
}

test("queueReason reports the occupied session before every other constraint", () => {
  const jobs = [{ sessionId: "candidate", engine: "codex", executionMode: "project", project: SESSIONS.candidate.project }];
  const settings = { maxConcurrentTasks: 1, maxConcurrentPerEngine: 1 };
  assert.deepEqual(reason({ engine: "codex", executionMode: "full" }, settings, jobs), { code: "session-busy" });
  assert.equal(canRunWithJobs(INPUT, "candidate", settings, jobs, SESSIONS), false);
});

test("queueReason reports the global limit and its effective value", () => {
  const jobs = ["a", "b"].map((sessionId) => ({ sessionId, engine: "grok", executionMode: "read-only" }));
  assert.deepEqual(reason(INPUT, { ...LIMITS, maxConcurrentTasks: 2 }, jobs), { code: "global-limit", limit: 2 });
});

test("queueReason reports the engine limit and the selected engine", () => {
  const jobs = [{ sessionId: "other", engine: "codex", executionMode: "read-only" }];
  assert.deepEqual(reason(INPUT, { ...LIMITS, maxConcurrentPerEngine: 1 }, jobs), {
    code: "engine-limit", engine: "codex", limit: 1,
  });
});

test("queueReason allows concurrent writable tasks on the same normalized project", () => {
  const input = { engine: "grok", executionMode: "full", project: "D:\\Workspace\\Repo\\" };
  const jobs = [{ sessionId: "other", taskId: "t_writer", engine: "codex", executionMode: "project", project: "d:/workspace/repo/child/../" }];
  assert.equal(reason(input, LIMITS, jobs), null);
});

test("queueReason retains global-before-engine precedence and does not block same-project writers", () => {
  const input = { engine: "codex", executionMode: "project" };
  const jobs = [{ sessionId: "other", taskId: "t_writer", engine: "codex", executionMode: "full" }];
  assert.deepEqual(reason(input, { maxConcurrentTasks: 1, maxConcurrentPerEngine: 1 }, jobs), {
    code: "global-limit", limit: 1,
  });
  assert.deepEqual(reason(input, { maxConcurrentTasks: 2, maxConcurrentPerEngine: 1 }, jobs), {
    code: "engine-limit", engine: "codex", limit: 1,
  });
  assert.equal(reason(input, { maxConcurrentTasks: 2, maxConcurrentPerEngine: 2 }, jobs), null);
});

test("queueReason is null and canRunWithJobs is true when all constraints allow a task", () => {
  const jobs = [{ sessionId: "other", engine: "grok", executionMode: "read-only" }];
  assert.equal(reason(INPUT, LIMITS, jobs), null);
  assert.equal(canRunWithJobs(INPUT, "candidate", LIMITS, jobs, SESSIONS), true);
  assert.equal(reason({ engine: "codex", executionMode: "project", project: "D:/different" }, LIMITS, jobs), null);
});

test("queueReason accepts Map and array job collections without mutating them", () => {
  const jobs = [{ sessionId: "other", taskId: "t_writer", engine: "codex", executionMode: "full" }];
  const map = new Map([["other", jobs[0]]]);
  const original = structuredClone({ jobs, sessions: SESSIONS, input: INPUT, settings: LIMITS });
  const input = { engine: "grok", executionMode: "project" };
  assert.deepEqual(reason(input, LIMITS, map), reason(input, LIMITS, jobs));
  assert.deepEqual({ jobs, sessions: SESSIONS, input: INPUT, settings: LIMITS }, original);
  assert.equal(map.get("other"), jobs[0]);
});

test("queueReason allows same-project sessions across write and read modes when limits permit", () => {
  const writer = { sessionId: "other", engine: "grok", executionMode: "full" };
  assert.equal(reason({ engine: "grok", executionMode: "full" }, LIMITS, [{ sessionId: "other", engine: "codex", executionMode: "project" }]), null);
  assert.equal(reason(INPUT, LIMITS, [writer]), null);
  assert.equal(reason({ engine: "codex", executionMode: "project" }, LIMITS, [{ ...writer, executionMode: "read-only" }]), null);
  assert.equal(reason({ engine: "codex", executionMode: "project" }, LIMITS, [writer], {
    candidate: { engine: "codex" }, other: SESSIONS.other,
  }), null);
});

test("queueReason resolves engine defaults and retains existing effective limit rules", () => {
  const jobs = [{ sessionId: "other", engine: "grok", executionMode: "read-only" }];
  assert.deepEqual(reason({}, { ...LIMITS, maxConcurrentPerEngine: "1" }, jobs, { candidate: { engine: "grok" } }), {
    code: "engine-limit", engine: "grok", limit: 1,
  });
  assert.deepEqual(reason({}, { ...LIMITS, defaultEngine: "grok", maxConcurrentPerEngine: 1 }, jobs, {}), {
    code: "engine-limit", engine: "grok", limit: 1,
  });
  assert.deepEqual(reason(INPUT, { maxConcurrentTasks: 0 }, jobs), { code: "global-limit", limit: 1 });
  assert.equal(queueReason(null, "new", undefined, [], {}), null);
});

test("publicTask publishes a cloned reason for queued tasks and null for historical queues", () => {
  const task = { id: "t_queue", status: "queued", queueReason: { code: "global-limit", limit: 2 } };
  const pub = publicTask(task);
  assert.deepEqual(pub.queueReason, task.queueReason);
  pub.queueReason.limit = 4;
  assert.equal(task.queueReason.limit, 2);
  assert.equal(publicTask({ ...task, queueReason: undefined }).queueReason, null);
});

test("publicTask hides stale queue reasons in every non-queued status", () => {
  for (const status of [...TASK_STATUSES, "starting"].filter((s) => s !== "queued")) {
    assert.equal(publicTask({ id: "t_old", status, queueReason: { code: "session-busy" } }).queueReason, null, status);
  }
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function flush() {
  for (let i = 0; i < 50; i += 1) await Promise.resolve();
}

function setupScheduler(t, settings, options = {}) {
  const state = emptyState();
  Object.assign(state.settings, settings);
  const calls = [];
  const pending = new Map();
  const events = [];
  let time = Date.parse("2026-10-14T04:00:00.000Z");
  let saves = 0;
  const relay = {
    store: { state, save() { saves += 1; } },
    jobs: new Map(),
    getJob(id) { return this.jobs.get(id) || null; },
    getSession(id) { assert.ok(state.sessions[id], `fake session ${id} exists`); return state.sessions[id]; },
    canRunTask(input, id) { return canRunWithJobs(input, id, state.settings, this.jobs, state.sessions); },
    async send(id, text, extra) {
      const gate = deferred();
      const rec = { sessionId: id, text, extra, gate, message: null };
      calls.push(rec);
      pending.set(extra.taskId, rec);
      if (options.registration) await options.registration.promise;
      const session = this.getSession(id);
      session.busy = true;
      rec.message = { id: `m_${extra.taskId}`, role: "agent", taskId: extra.taskId, status: "streaming", engine: extra.engine };
      session.messages.push(rec.message);
      this.jobs.set(id, { sessionId: id, taskId: extra.taskId, engine: extra.engine, executionMode: extra.executionMode, project: session.project });
      await gate.promise;
      return session;
    },
  };
  const scheduler = createTaskScheduler(relay, { now: () => time });
  scheduler.subscribe(null, { write(text) { events.push(JSON.parse(text.split("data: ")[1].trim()).task); } });
  function session(id, project = `D:/projects/${id}`) {
    return state.sessions[id] = { id, engine: "codex", project, messages: [], busy: false, draftAttachments: [], rev: 0 };
  }
  function enqueue(id, engine = "codex", mode = "read-only") {
    time += 1;
    return scheduler.enqueue({ sessionId: id, engine, text: `task ${id}`, executionMode: mode });
  }
  function finish(taskId, status = "completed") {
    const rec = pending.get(taskId);
    assert.ok(rec && rec.message, "fake send has registered its message");
    const live = relay.getSession(rec.sessionId);
    rec.message.status = status;
    rec.message.text = `finished ${taskId}`;
    live.busy = false;
    relay.jobs.delete(live.id);
    pending.delete(taskId);
    scheduler.mirrorSession(live);
    rec.gate.resolve();
  }
  t.after(async () => {
    await scheduler.close();
    if (options.registration) options.registration.resolve();
    await flush();
    for (const taskId of [...pending.keys()]) finish(taskId, "interrupted");
    await flush();
  });
  return { state, relay, scheduler, events, calls, pending, session, enqueue, finish, saves: () => saves };
}

test("scheduler publishes each changed reason once and clears it when dispatch starts", async (t) => {
  const h = setupScheduler(t, { maxConcurrentTasks: 2, maxConcurrentPerEngine: 1 });
  h.session("writer", "D:\\Workspace\\Repo\\");
  h.session("reader");
  h.session("waiting", "d:/workspace/repo/");
  const writer = h.enqueue("writer", "codex", "project");
  const reader = h.enqueue("reader", "grok");
  const waiting = h.enqueue("waiting", "codex", "full");
  await flush();
  assert.deepEqual(h.scheduler.list().find((task) => task.id === waiting.id).queueReason, { code: "global-limit", limit: 2 });
  const countBefore = h.events.filter((event) => event.id === waiting.id).length;
  const savesBefore = h.saves();
  for (let i = 0; i < 3; i += 1) { h.scheduler.kick(); await flush(); }
  assert.equal(h.events.filter((event) => event.id === waiting.id).length, countBefore);
  assert.equal(h.saves(), savesBefore);
  h.finish(reader.id); await flush();
  const engineReason = { code: "engine-limit", engine: "codex", limit: 1 };
  assert.deepEqual(h.scheduler.list().find((task) => task.id === waiting.id).queueReason, engineReason);
  assert.equal(h.events.filter((event) => event.id === waiting.id && event.queueReason?.code === "engine-limit").length, 1);
  h.scheduler.kick(); await flush();
  assert.equal(h.events.filter((event) => event.id === waiting.id).length, countBefore + 1);
  h.finish(writer.id); await flush();
  assert.equal(h.scheduler.get(waiting.id).status, "running");
  assert.equal(publicTask(h.scheduler.get(waiting.id)).queueReason, null);
  h.finish(waiting.id); await flush();
  assert.equal(publicTask(h.scheduler.get(waiting.id)).queueReason, null);
});

test("scheduler explains an occupied session even before a Relay job exists", async (t) => {
  const h = setupScheduler(t, { maxConcurrentTasks: 2, maxConcurrentPerEngine: 2 });
  const session = h.session("occupied");
  session.busy = true;
  const task = h.enqueue(session.id);
  await flush();
  assert.equal(h.calls.length, 0);
  assert.deepEqual(publicTask(h.scheduler.get(task.id)).queueReason, { code: "session-busy" });
  session.busy = false;
  h.scheduler.mirrorSession(session); await flush();
  assert.equal(h.scheduler.get(task.id).status, "running");
  assert.equal(publicTask(h.scheduler.get(task.id)).queueReason, null);
  h.finish(task.id); await flush();
});

test("scheduler counts launch reservations toward global capacity before job registration", async (t) => {
  const registration = deferred();
  const h = setupScheduler(t, { maxConcurrentTasks: 1, maxConcurrentPerEngine: 2 }, { registration });
  h.session("first"); h.session("second");
  const first = h.enqueue("first");
  const second = h.enqueue("second", "grok");
  await flush();
  assert.equal(h.relay.jobs.size, 0);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(publicTask(h.scheduler.get(second.id)).queueReason, { code: "global-limit", limit: 1 });
  registration.resolve(); await flush();
  h.finish(first.id); await flush();
  assert.equal(h.scheduler.get(second.id).status, "running");
  h.finish(second.id); await flush();
});

test("scheduler launch reservations explain engine limits and same-session exclusion", async (t) => {
  const registration = deferred();
  const h = setupScheduler(t, { maxConcurrentTasks: 3, maxConcurrentPerEngine: 1 }, { registration });
  h.session("first"); h.session("second");
  const first = h.enqueue("first");
  const second = h.enqueue("second");
  const sameSession = h.enqueue("first", "grok");
  await flush();
  assert.equal(h.relay.jobs.size, 0);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(publicTask(h.scheduler.get(second.id)).queueReason, { code: "engine-limit", engine: "codex", limit: 1 });
  assert.deepEqual(publicTask(h.scheduler.get(sameSession.id)).queueReason, { code: "session-busy" });
  registration.resolve(); await flush();
  h.finish(first.id); await flush();
  h.finish(second.id); h.finish(sameSession.id); await flush();
});

test("scheduler launch reservations allow concurrent same-project writers", async (t) => {
  const registration = deferred();
  const h = setupScheduler(t, { maxConcurrentTasks: 3, maxConcurrentPerEngine: 3 }, { registration });
  h.session("first", "D:/same"); h.session("second", "d:\\same\\");
  const first = h.enqueue("first", "codex", "project");
  const second = h.enqueue("second", "grok", "full");
  await flush();
  assert.equal(h.relay.jobs.size, 0);
  assert.equal(h.calls.length, 2);
  assert.equal(publicTask(h.scheduler.get(second.id)).queueReason, null);
  registration.resolve(); await flush();
  assert.equal(h.relay.jobs.size, 2);
  h.finish(first.id); h.finish(second.id); await flush();
});

test("queue diagnostics retain FIFO when a later same-session engine could otherwise run", async (t) => {
  const h = setupScheduler(t, { maxConcurrentTasks: 3, maxConcurrentPerEngine: 1 });
  h.session("blocker"); h.session("target");
  const blocker = h.enqueue("blocker"); await flush();
  const head = h.enqueue("target", "codex");
  const tail = h.enqueue("target", "grok");
  await flush();
  assert.deepEqual(publicTask(h.scheduler.get(head.id)).queueReason, { code: "engine-limit", engine: "codex", limit: 1 });
  assert.equal(publicTask(h.scheduler.get(tail.id)).queueReason, null);
  assert.equal(h.calls.length, 1);
  h.finish(blocker.id); await flush();
  assert.equal(h.calls[1].extra.taskId, head.id);
  assert.equal(h.scheduler.get(tail.id).status, "queued");
  assert.deepEqual(publicTask(h.scheduler.get(tail.id)).queueReason, { code: "session-busy" });
  h.finish(head.id); await flush();
  assert.equal(h.calls[2].extra.taskId, tail.id);
  h.finish(tail.id); await flush();
});

test("cancellation and shutdown expose null instead of a stale queued reason", async (t) => {
  const h = setupScheduler(t, { maxConcurrentTasks: 2, maxConcurrentPerEngine: 2 });
  h.session("cancelled").busy = true;
  h.session("paused").busy = true;
  const cancelled = h.enqueue("cancelled");
  const paused = h.enqueue("paused");
  await flush();
  assert.deepEqual(publicTask(h.scheduler.get(cancelled.id)).queueReason, { code: "session-busy" });
  assert.equal((await h.scheduler.cancel(cancelled.id)).queueReason, null);
  await h.scheduler.close();
  assert.equal(h.scheduler.get(paused.id).status, "paused");
  assert.equal(publicTask(h.scheduler.get(paused.id)).queueReason, null);
});

for (const race of [
  { code: "global-limit", settings: { maxConcurrentTasks: 1, maxConcurrentPerEngine: 3 }, mode: "read-only",
    job: { sessionId: "external", engine: "grok", executionMode: "read-only" }, expected: { code: "global-limit", limit: 1 } },
  { code: "engine-limit", settings: { maxConcurrentTasks: 3, maxConcurrentPerEngine: 1 }, mode: "read-only",
    job: { sessionId: "external", engine: "codex", executionMode: "read-only" }, expected: { code: "engine-limit", engine: "codex", limit: 1 } },
  { code: "session-busy", settings: { maxConcurrentTasks: 3, maxConcurrentPerEngine: 3 }, mode: "read-only",
    job: { sessionId: "candidate", engine: "codex", executionMode: "read-only" }, expected: { code: "session-busy" } },
]) {
  test(`409 dispatch competition recomputes ${race.code} without counting its own reservation`, async (t) => {
    const h = setupScheduler(t, race.settings);
    h.session("candidate", "D:\\Race\\Repo\\"); h.session("external");
    let sends = 0;
    h.relay.send = async function racingSend() {
      sends += 1;
      await Promise.resolve();
      this.jobs.set(race.job.sessionId, { ...race.job });
      h.state.sessions[race.job.sessionId].busy = true;
      throw Object.assign(new Error("另一个任务进行中"), { statusCode: 409 });
    };
    const task = h.enqueue("candidate", "codex", race.mode);
    await flush();
    const pub = publicTask(h.scheduler.get(task.id));
    assert.equal(pub.status, "queued");
    assert.equal(pub.startedAt, null);
    assert.deepEqual(pub.queueReason, race.expected);
    assert.equal(sends, 1, "409 waits for a future event rather than repeatedly dispatching");
    const pushed = h.events.filter((event) => event.id === task.id && event.status === "queued").at(-1);
    assert.deepEqual(pushed.queueReason, race.expected);
  });
}

function getJson(port, route) {
  return new Promise((resolve, reject) => {
    const req = http.get({ hostname: "127.0.0.1", port, path: route, headers: { Host: `127.0.0.1:${port}` } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); }
        catch (err) { reject(err); }
      });
    });
    req.on("error", reject);
    req.setTimeout(3000, () => req.destroy(new Error("isolated task HTTP request timed out")));
  });
}

test("GET /api/tasks reports global-limit 2 behind two fake read-only running tasks", async (t) => {
  const dataDir = tmpDir("queue-reasons-http");
  const relay = createRelay({
    dataDir, noModelCalls: true, resolveEngines: () => [], artifactTimer: false, schedules: { timer: false },
    createCodex() { throw new Error("queue HTTP fixture must never construct a CLI adapter"); },
    createGrok() { throw new Error("queue HTTP fixture must never construct a CLI adapter"); },
    harnessScanner: {
      peek: () => [], status: () => ({ scanning: false, scannedAt: null }),
      scanHarnessesAsync: async () => [], subscribe: () => () => {}, async close() {},
    },
  });
  const server = createAppServer({ relay, port: 0, noModelCalls: true, publicDir: path.join(__dirname, "..", "public") });
  t.after(async () => {
    await relay._backendServices.scheduler.close();
    relay.jobs.clear();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await relay.close();
    const absolute = path.resolve(dataDir);
    const relative = path.relative(path.resolve(os.tmpdir()), absolute);
    assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
    assert.match(path.basename(absolute), /^agent-relay-app-queue-reasons-http-/);
    fs.rmSync(absolute, { recursive: true, force: true });
  });
  relay.patchSettings({ maxConcurrentTasks: 2, maxConcurrentPerEngine: 2, autoCollectArtifacts: false });
  for (const [i, id] of ["a", "b", "c"].entries()) {
    const session = relay.createSession({ engine: "codex", project: dataDir });
    const task = {
      id: `t_${id}`, sessionId: session.id, input: { text: id, engine: "codex", executionMode: "read-only", attachments: [] },
      status: i < 2 ? "running" : "queued", createdAt: `2026-10-14T04:00:00.00${i}Z`,
      ...(i < 2 ? { queueReason: { code: "session-busy" } } : {}),
    };
    relay.store.state.tasks[task.id] = task;
    if (i < 2) {
      session.busy = true;
      relay.jobs.set(session.id, { sessionId: session.id, taskId: task.id, engine: "codex", executionMode: "read-only", project: dataDir });
    }
  }
  relay._backendServices.scheduler.kick(); await flush();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  assert.notEqual(port, 8787); assert.notEqual(port, 8797);
  const response = await getJson(port, "/api/tasks");
  assert.equal(response.status, 200);
  assert.equal(response.json.tasks.length, 3);
  for (const task of response.json.tasks.filter((item) => item.status === "running")) assert.equal(task.queueReason, null);
  assert.deepEqual(response.json.tasks.find((task) => task.id === "t_c").queueReason, { code: "global-limit", limit: 2 });
  const state = await getJson(port, "/api/state");
  assert.equal(state.status, 200);
  assert.equal(Array.isArray(state.json.tasks), false, "public state retains its task map shape");
  assert.equal(state.json.tasks.t_a.queueReason, null);
  assert.equal(state.json.tasks.t_b.queueReason, null);
  assert.deepEqual(state.json.tasks.t_c.queueReason, { code: "global-limit", limit: 2 });
  assert.deepEqual(relay.store.state.tasks.t_a.queueReason, { code: "session-busy" }, "state serialization does not rewrite stored tasks");
  const before = relay.store.state.tasks.t_c.queueReason;
  relay.store.state.settings.maxConcurrentTasks = 4;
  const cached = await getJson(port, "/api/tasks");
  assert.deepEqual(cached.json.tasks.find((task) => task.id === "t_c").queueReason, before, "GET returns the last scheduler calculation");
});
