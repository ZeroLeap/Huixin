"use strict";

// Real loopback requests and writer handoff. The native adapter and launcher
// stay in process, with no browser, credential lookup or external model call.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const { setImmediate: nextTurn } = require("node:timers/promises");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createAppUpdateTracker } = require("../lib/app-updater");
const { createMemoryVault } = require("../lib/model-sources");
const { fileOf, lastGoodOf, migrateState } = require("../lib/store");
const { tmpDir, waitUntil } = require("./helpers");

const THREAD = "native-running-thread";
const ORIGINAL = "WRITE_ONCE_BEFORE_RESTART";
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";

async function activate(relay) {
  relay.activatePersistence();
  await relay.restartRecoveryReady;
}

function fixture(t) {
  const dataDir = tmpDir("auto-restart");
  const home = path.join(dataDir, "empty-home");
  let current;
  t.after(async () => {
    await current?.close();
    assert.equal(path.dirname(dataDir), path.resolve(os.tmpdir()));
    assert.match(path.basename(dataDir), /^agent-relay-app-auto-restart-/);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  function boot({ hold = false, onClose, onInitialize, onTurn, noModelCalls = false, persistenceFs } = {}) {
    const prompts = [], resumed = [], started = [], images = [];
    const relay = createRelay({
      dataDir, noModelCalls, persistenceFs, deferPersistenceUntilReady: true,
      artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
      modelSourceVault: createMemoryVault(), libraryHome: home, skillRoots: [], mcpSources: [],
      integrationEnv: {}, resolveEngines: () => [], nativeHistory: { home, roots: { codex: [] } },
      harnessScanner: { peek: () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {},
        status: () => ({ scanning: false }), async close() {} },
      createGrok() { throw Error("unexpected native engine"); },
      createCodex({ onEvent }) {
        return {
          async start() {}, async initialize() { return onInitialize?.(); },
          async threadStart() {
            started.push(THREAD);
            return { thread: { id: THREAD } };
          },
          async threadResume({ threadId }) {
            resumed.push(threadId);
            return { thread: { id: threadId } };
          },
          async runTurn({ threadId, text, input }) {
            const id = hold ? "old-turn" : "new-turn-" + prompts.length;
            prompts.push(text);
            images.push(input.filter(part => part.type === "localImage").map(part => part.path));
            onEvent({ type: "notification", method: "turn/started", params: { threadId, turn: { id, status: "inProgress" } } });
            // The old process dies mid-turn, without a turn/completed event.
            if (onTurn) return onTurn();
            if (hold) return new Promise(() => {});
            return { status: "completed", text: "synthetic reply", turnId: id,
              completed: { id, status: "completed" }, executionEnded: true };
          },
          async close() {
            if (onClose) return onClose();
            return { cleanupVerified: true, processExitConfirmed: true, exited: true };
          },
        };
      },
    });
    current = relay;
    return { relay, prompts, resumed, started, images };
  }

  async function active(options = {}) {
    const { relay, prompts } = boot({ hold: true, ...options });
    await activate(relay);
    relay.patchSettings({ autoCollectArtifacts: false });
    const session = relay.createSession({ engine: "codex", project: dataDir, executionMode: "project" });
    const enqueue = text => relay.enqueueTask({ sessionId: session.id, text }).id;
    const running = enqueue(ORIGINAL);
    await waitUntil(() => session.messages.at(-1)?.turnId === "old-turn", 5000);
    assert.equal(prompts.length, 1);
    assert.equal(relay.getTask(running).status, "running");
    return { relay, running, enqueue, session };
  }
  return { boot, active, dataDir };
}

async function restart(relay, body, expectedStatus = 202, onRestart, path = "/api/app/restart") {
  const calls = [];
  const appUpdater = createAppUpdateTracker({
    workspaceRoot: relay.store.dataDir, watch: false, bootId: "old-boot",
    onRestart(opts) { calls.push(opts); return onRestart?.(); },
    onShutdown(opts) { calls.push(opts); return onRestart?.(); },
  });
  const server = createAppServer({ relay, appUpdater, port: 0 });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const port = server.address().port;
    const req = http.request({ hostname: "127.0.0.1", port, path, method: "POST",
      headers: { Origin: "http://127.0.0.1:" + port, "Content-Type": "application/json" } });
    req.end(JSON.stringify(body));
    const [res] = await once(req, "response");
    let raw = "";
    res.setEncoding("utf8");
    for await (const chunk of res) raw += chunk;
    assert.equal(res.statusCode, expectedStatus, raw);
    await nextTurn();
    assert.equal(calls.length, expectedStatus === 202 ? 1 : 0);
    return JSON.parse(raw);
  } finally {
    appUpdater.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

test("checked restart continues the exact native conversation once before its pending queue, without a browser", async t => {
  const f = fixture(t);
  const { relay, running, enqueue } = await f.active();
  const a = enqueue("FIRST_QUEUED"), b = enqueue("SECOND_QUEUED");
  const response = await restart(relay, { force: true, resumeAfterRestart: true });
  assert.equal(response.recoveryManaged, true);
  assert.deepEqual(response.resumableTaskIds, [running, a, b]);
  await relay.close();

  const next = f.boot();
  await nextTurn();
  assert.deepEqual(next.prompts, [], "no dispatch until the replacement writer takes ownership");
  await activate(next.relay);
  await waitUntil(() => next.prompts.length === 3 && next.relay.jobs.size === 0, 5000);
  assert.deepEqual(next.started, []);
  assert.deepEqual(next.resumed, [THREAD]);
  assert.match(next.prompts[0], /从中断处继续/);
  assert.ok(!next.prompts[0].includes(ORIGINAL));
  assert.match(next.prompts[1], /FIRST_QUEUED/);
  assert.match(next.prompts[2], /SECOND_QUEUED/);
  const child = next.relay.getTask(running).resumedBy;
  assert.ok(child);
  assert.equal(next.relay.resumeTask(running, { clientRequestId: "mh-resume:" + running }).id, child);
  assert.equal(next.relay.getTask(child).status, "completed");
  await next.relay.close();

  const again = f.boot();
  await activate(again.relay);
  assert.equal(again.relay.getTask(running).resumedBy, child);
  assert.deepEqual(again.prompts, []);
  assert.equal(again.relay.jobs.size, 0);
});

test("window quit if-idle keeps a queue and a preparing task alive without staging another owner", async t => {
  const f = fixture(t);
  const { relay } = f.boot();
  await activate(relay);
  relay.canRunTask = () => false;
  const session = relay.createSession({ engine: "codex", project: f.dataDir });
  const task = relay.enqueueTask({ sessionId: session.id, text: "STILL_WAITING" });
  for (const status of ["queued", "starting"]) {
    relay.store.state.tasks[task.id].status = status;
    const blocked = await restart(relay, { force: false }, 409, null, "/api/app/shutdown");
    assert.equal(blocked.busyCount, 1);
    assert.equal(blocked.error, "tasks_running");
    assert.ok(!relay.appExitScheduled);
  }
  relay.store.state.tasks[task.id].status = "queued";
  await restart(relay, { force: true }, 202, async () => { throw Error("shutdown refused"); }, "/api/app/shutdown");
  await waitUntil(() => !relay.appExitScheduled, 1000);
  assert.equal(relay.getTask(task.id).status, "queued");
  assert.ok(!relay.store.state.restartRecovery);
});

test("a controlled host close recovers without a browser, including an engine that settles during close", async t => {
  const f = fixture(t);
  let finish;
  const { relay, running, enqueue } = await f.active({
    onTurn: () => new Promise(resolve => { finish = resolve; }),
    async onClose() {
      finish({ status: "cancelled", turnId: "old-turn", executionEnded: true });
      await nextTurn();
      return { processExitConfirmed: true, exited: true, processTree: { supported: false, observedReleased: false } };
    },
  });
  const queued = enqueue("NEXT_AFTER_QUIT");
  await relay.close({ resumeAfterRestart: true });
  const next = f.boot();
  const session = next.relay.getSession(next.relay.getTask(running).sessionId);
  assert.equal(session.messages.at(-1).executionEndConfirmation?.by, "runtime_closed");
  await activate(next.relay);
  assert.ok(next.relay.getTask(running).resumedBy, next.relay.getTask(running).restartBlockedReason);
  assert.ok(next.relay.getTask(queued).resumedBy);
  await waitUntil(() => next.prompts.length === 2 && !next.relay.jobs.size, 5000);
  assert.deepEqual(next.resumed, [THREAD]);
  assert.doesNotMatch(next.prompts[0], /WRITE_ONCE_BEFORE_RESTART/);
  assert.match(next.prompts[1], /NEXT_AFTER_QUIT/);
});

test("an unverified head that settles during shutdown cannot be overtaken by its queued successor", async t => {
  const f = fixture(t);
  let finish;
  const { relay, running, enqueue } = await f.active({ onTurn: () => new Promise(resolve => { finish = resolve; }) });
  const queued = enqueue("NO_OVERTAKING");
  const close = relay.managedBrowser.close.bind(relay.managedBrowser);
  relay.managedBrowser.close = async () => {
    finish({ status: "failed", turnId: "old-turn", executionEnded: true, error: "service unavailable" });
    await waitUntil(() => relay.getTask(running).status === "failed", 5000);
    return close();
  };
  await relay.close({ resumeAfterRestart: true });
  const next = f.boot();
  await activate(next.relay);
  assert.deepEqual(next.prompts, []);
  assert.equal(next.relay.getTask(queued).restartBlockedReason, "EARLIER_TASK_BLOCKED");
});

test("restart migration takes execution evidence from the exact reply and never treats group mirrors as parent jobs", () => {
  const marker = { id: "copy", role: "agent", laneSessionId: "lane", memberId: "m", taskId: "t", status: "streaming" };
  const recovered = migrateState({
    sessions: {
      parent: { id: "parent", groupLanes: { m: "lane" }, busy: true, messages: [marker],
        unverifiedRestartRecovery: { messageId: marker.id } },
      lane: { id: "lane", parentSessionId: "parent", busy: true, engine: "codex", messages: [
        { role: "user", id: "user", taskId: "t" },
        { role: "agent", id: "real", taskId: "t", status: "streaming", turnId: "owned",
          nativeRun: { nativeId: THREAD, engine: "codex" } },
      ] },
    },
    tasks: {
      t: { id: "t", sessionId: "lane", status: "running", startedAt: "2026-12-17T00:00:00Z" },
      old: { id: "old", sessionId: "parent", status: "interrupted", executionEnded: true },
      wait: { id: "wait", sessionId: "lane", status: "queued" },
    },
    restartRecovery: { version: 1, entries: [{ id: "wait" }] },
  });
  assert.equal(recovered.sessions.parent.unverifiedRestartRecovery, undefined);
  assert.equal(recovered.sessions.lane.unverifiedRestartRecovery.messageId, "real");
  assert.equal(recovered.tasks.t.nativeExecutionEvidence.turnId, "owned");
  assert.equal(recovered.tasks.t.restartBlockedReason, "PROCESS_EXIT_UNVERIFIED");
  assert.equal(recovered.tasks.old.restartBlockedReason, "RESTART_INTENT_MISSING");
  assert.equal(recovered.tasks.wait.restartBlockedReason, "RESTART_NOT_COMMITTED");
  assert.equal(recovered.restartRecovery, undefined);
});

for (const verified of [true, false]) {
  test("prior active-turn verification is scoped to the exact native attempt, matching evidence=" + verified, async t => {
    const f = fixture(t);
    const { relay, running, session } = await f.active();
    const evidence = {
      messageId: "prior", turnId: "prior-turn", nativeId: THREAD, engine: "codex", at: relay.now(),
      nativeStatus: { threadHasActiveTurn: true },
    };
    session.unverifiedRestartRecovery = evidence;
    session.messages.at(-1).restartContinuityReconciled = {
      priorEvidence: { ...evidence, turnId: verified ? evidence.turnId : "other-turn" },
      nativeTurnVerified: true, sameNativeSession: true, baselineAvailable: false,
    };
    relay.getJob(session.id).nativeResumeTurnInspection = { priorTurnTerminal: true, threadHasActiveTurn: false };
    await relay.close({ resumeAfterRestart: true });
    const next = f.boot();
    await activate(next.relay);
    assert.equal(Boolean(next.relay.getTask(running).resumedBy), verified);
    if (!verified) assert.equal(next.relay.getTask(running).restartBlockedReason, "PROCESS_EXIT_UNVERIFIED");
  });
}

for (const rechecked of [true, false]) {
  test("an older active-turn observation requires newer native evidence, rechecked=" + rechecked, async t => {
    const f = fixture(t);
    const { relay, running, session } = await f.active();
    const prior = { messageId: "earlier", turnId: "earlier-turn", nativeId: THREAD, engine: "codex",
      at: relay.now(), nativeStatus: { threadHasActiveTurn: true } };
    session.unverifiedRestartRecovery = prior;
    session.messages.at(-1).restartContinuityReconciled = {
      priorEvidence: { ...prior }, sameNativeSession: true, nativeTurnVerified: rechecked,
      baselineAvailable: true, workspaceChecked: true,
    };
    relay.getJob(session.id).nativeResumeTurnInspection = { priorTurnTerminal: rechecked, threadHasActiveTurn: false };
    await relay.close({ resumeAfterRestart: true });
    const next = f.boot();
    await activate(next.relay);
    assert.equal(Boolean(next.relay.getTask(running).resumedBy), rechecked);
    if (!rechecked) assert.equal(next.relay.getTask(running).restartBlockedReason, "PROCESS_EXIT_UNVERIFIED");
  });
}

test("a transport error during verified close is reconciled before automatic continuation", async t => {
  const f = fixture(t);
  let disconnect;
  const { relay, running } = await f.active({
    onTurn: () => new Promise((_, reject) => { disconnect = reject; }),
    async onClose() {
      disconnect(new Error("synthetic transport closed"));
      await nextTurn();
      return { processExitConfirmed: true, exited: true };
    },
  });
  await restart(relay, { force: true, resumeAfterRestart: true });
  await relay.close();
  const next = f.boot();
  await activate(next.relay);
  assert.ok(next.relay.getTask(running).resumedBy);
  await waitUntil(() => next.prompts.length === 1 && !next.relay.jobs.size, 5000);
  assert.doesNotMatch(next.prompts[0], /WRITE_ONCE_BEFORE_RESTART/);
});

test("a restart cannot renew an expired queue deadline or let a following task overtake it", async t => {
  const f = fixture(t);
  const { relay } = f.boot();
  await activate(relay);
  relay.canRunTask = () => false;
  const { id: sessionId } = relay.createSession({ engine: "codex", project: f.dataDir });
  const head = relay.enqueueTask({ sessionId, text: "EXPIRED" });
  const tail = relay.enqueueTask({ sessionId, text: "WAITING" });
  await restart(relay, { resumeAfterRestart: true });
  await relay.close();
  const next = f.boot();
  next.relay.store.state.tasks[head.id].queueDeadlineAt = "2001-01-01T00:00:00.000Z";
  await activate(next.relay);
  assert.equal(next.relay.getTask(head.id).restartBlockedReason, "TASK_QUEUE_TIMEOUT");
  assert.equal(next.relay.getTask(tail.id).restartBlockedReason, "EARLIER_TASK_BLOCKED");
  assert.equal(Object.keys(next.relay.store.state.tasks).length, 2);
  assert.deepEqual(next.prompts, []);
});

test("queue-only restart keeps unsent text and skips a cancellation between acknowledgement and shutdown", async t => {
  const f = fixture(t);
  const { relay } = f.boot();
  await activate(relay);
  relay.patchSettings({ autoCollectArtifacts: false });
  relay.canRunTask = () => false;
  const session = relay.createSession({ engine: "codex", project: f.dataDir });
  const { id: first } = relay.enqueueTask({ sessionId: session.id, text: "UNSENT_IN_QUEUE" });
  const { id: second } = relay.enqueueTask({ sessionId: session.id, text: "CANCEL_BEFORE_SHUTDOWN" });
  const response = await restart(relay, { force: false, resumeAfterRestart: true });
  assert.deepEqual(response.resumableTaskIds, [first, second]);
  assert.throws(() => relay.enqueueTask({ sessionId: session.id, text: "TOO_LATE" }), { code: "APP_EXIT_PENDING" });
  await relay.cancelTask(second);
  await relay.close();

  const next = f.boot();
  await activate(next.relay);
  await waitUntil(() => next.prompts.length === 1 && next.relay.jobs.size === 0, 5000);
  assert.match(next.prompts[0], /UNSENT_IN_QUEUE/);
  assert.doesNotMatch(next.prompts[0], /从中断处继续|CANCEL_BEFORE_SHUTDOWN/);
  assert.equal(next.relay.getTask(second).status, "cancelled");
  assert.ok(!next.relay.getTask(second).resumedBy);
});

test("slow image recovery does not hold a different conversation's accepted queue", async t => {
  const f = fixture(t);
  const { relay } = f.boot();
  await activate(relay);
  relay.patchSettings({ autoCollectArtifacts: false });
  relay.canRunTask = () => false;
  const a = relay.createSession({ project: f.dataDir, engine: "codex" });
  const b = relay.createSession({ project: f.dataDir, engine: "codex" });
  const file = relay.addAttachment(a.id, { name: "pixel.png", mime: "image/png", data: PNG });
  const prepared = await relay.prepareImageInput(a.id, {
    sessionId: a.id, text: "CHECK_IMAGE", attachments: [file.id],
  });
  relay.enqueueTask({ ...prepared, clearDraft: true });
  relay.enqueueTask({ sessionId: b.id, text: "OTHER_SESSION" });
  await restart(relay, { resumeAfterRestart: true });
  await relay.close();
  const next = f.boot();
  const prepare = next.relay.prepareResumeImageInput;
  let release;
  const stalled = new Promise(resolve => { release = resolve; });
  next.relay.prepareResumeImageInput = async (...args) => { await stalled; return prepare(...args); };
  next.relay.activatePersistence();
  try {
    await waitUntil(() => next.prompts.length === 1, 2500);
    assert.match(next.prompts[0], /OTHER_SESSION/);
  } finally {
    release();
    await next.relay.restartRecoveryReady;
  }
  await waitUntil(() => next.prompts.length === 2 && !next.relay.jobs.size, 5000);
  assert.match(next.prompts[1], /CHECK_IMAGE/);
});

test("an asynchronous image check holds dispatch until the complete conversation queue is restored", async t => {
  const f = fixture(t);
  const { relay, running, enqueue, session } = await f.active();
  const first = enqueue("QUEUED_BEFORE_IMAGE");
  const file = relay.addAttachment(session.id, { name: "pixel.png", mime: "image/png", data: PNG });
  const prepared = await relay.prepareImageInput(session.id, {
    sessionId: session.id, text: "QUEUED_WITH_IMAGE", attachments: [file.id],
  });
  const { id: second } = relay.enqueueTask({ ...prepared, clearDraft: true });
  const response = await restart(relay, { force: true, resumeAfterRestart: true });
  assert.deepEqual(response.resumableTaskIds, [running, first, second]);
  await relay.close();

  const next = f.boot();
  const prepare = next.relay.prepareResumeImageInput;
  const checks = [];
  next.relay.prepareResumeImageInput = async (id, ...rest) => {
    await nextTurn();
    assert.throws(() => next.relay.resumeTask(id, { clientRequestId: "manual-before-restore" }),
      { code: "RESTART_PENDING" });
    checks.push({ id, jobs: next.relay.jobs.size, turns: next.prompts.length,
      firstStatus: next.relay.getTask(next.relay.getTask(running).resumedBy).status });
    return prepare(id, ...rest);
  };
  await activate(next.relay);
  assert.deepEqual(checks, [{ id: second, jobs: 0, turns: 0, firstStatus: "queued" }]);
  const tail = next.relay.getTask(second).resumedBy;
  assert.ok(tail, "the pending image was not restored");
  await waitUntil(() => next.relay.getTask(tail).status === "completed", 5000);
  assert.equal(next.prompts.length, 3);
  assert.match(next.prompts[0], /从中断处继续/);
  assert.match(next.prompts[1], /QUEUED_BEFORE_IMAGE/);
  assert.match(next.prompts[2], /QUEUED_WITH_IMAGE/);
  assert.deepEqual(next.images, [[], [], [next.relay.files.absPath(file.id)]]);
});

test("a second controlled exit during image recovery retains the active child and unconsumed queue exactly once", async t => {
  const f = fixture(t);
  const { relay, running, session, enqueue } = await f.active();
  const queued = enqueue("ACCEPTED_QUEUE");
  const file = relay.addAttachment(session.id, { name: "pixel.png", mime: "image/png", data: PNG });
  const prepared = await relay.prepareImageInput(session.id,
    { sessionId: session.id, text: "IMAGE_AFTER_SECOND_EXIT", attachments: [file.id] });
  const image = relay.enqueueTask({ ...prepared, clearDraft: true });
  const otherDir = path.join(f.dataDir, "independent");
  fs.mkdirSync(otherDir);
  const other = relay.createSession({ engine: "codex", project: otherDir });
  const independent = relay.enqueueTask({ sessionId: other.id, text: "OUTSIDE_THE_HELD_QUEUE" });
  await waitUntil(() => other.messages.at(-1)?.turnId === "old-turn", 5000);
  await relay.close({ resumeAfterRestart: true });
  const second = f.boot({ hold: true });
  let release, entered;
  const hold = new Promise(resolve => { release = resolve; });
  second.relay.prepareResumeImageInput = async () => { entered = true; await hold; };
  second.relay.activatePersistence();
  try {
    await waitUntil(() => entered && second.prompts.length === 1 &&
      second.relay.getSession(other.id).messages.at(-1)?.turnId === "old-turn", 5000);
    assert.ok(second.relay.getTask(running).resumedBy);
    assert.ok(second.relay.getTask(queued).resumedBy);
    assert.ok(!second.relay.getTask(image.id).resumedBy);
    await second.relay.close({ resumeAfterRestart: true });
  } finally {
    release();
    await second.relay.restartRecoveryReady;
  }
  const third = f.boot();
  await activate(third.relay);
  const task = id => third.relay.getTask(id);
  const last = task(image.id).resumedBy;
  assert.ok(last);
  assert.ok(task(task(independent.id).resumedBy).resumedBy);
  assert.ok(task(task(running).resumedBy).resumedBy);
  await waitUntil(() => task(last).status === "completed" && !third.relay.jobs.size, 8000);
  assert.equal(third.prompts.length, 4);
  const content = third.prompts.join("\n");
  assert.doesNotMatch(content, /WRITE_ONCE_BEFORE_RESTART|OUTSIDE_THE_HELD_QUEUE/);
  assert.equal(content.split("IMAGE_AFTER_SECOND_EXIT").length, 2);
  assert.equal(content.split("ACCEPTED_QUEUE").length, 2);
  assert.equal(third.images.flat().length, 1);
});

test("a frozen unstarted proposal restores its command once, without replaying an already started proposal", async t => {
  const f = fixture(t);
  const { relay } = f.boot();
  await activate(relay);
  relay.patchSettings({ autoCollectArtifacts: false });
  relay.canRunTask = () => false;
  const session = relay.createSession({ engine: "codex", project: f.dataDir });
  const command = { type: "team-proposal", goal: "review frozen goal" };
  const queued = relay.enqueueTask({ sessionId: session.id, text: "/team-new " + command.goal, command });
  const frozen = relay.store.state.tasks[queued.id].commandPlan;
  assert.ok(frozen);
  await relay.close({ resumeAfterRestart: true });
  const next = f.boot({ hold: true });
  await activate(next.relay);
  const child = next.relay.getTask(queued.id).resumedBy;
  assert.ok(child);
  assert.deepEqual(next.relay.store.state.tasks[child].input.command, command);
  assert.deepEqual(next.relay.store.state.tasks[child].commandPlan, frozen);
  await waitUntil(() => next.prompts.length === 1, 5000);
  await next.relay.close({ resumeAfterRestart: true });
  const final = f.boot();
  await activate(final.relay);
  assert.equal(final.relay.getTask(child).restartBlockedReason, "RESTART_SPECIAL_TASK");
  assert.deepEqual(final.prompts, []);
});

test("an automatic restart never upgrades an accepted legacy read-only queue item to project", async t => {
  const f = fixture(t);
  const { relay } = f.boot();
  await activate(relay);
  relay.canRunTask = () => false;
  const session = relay.createSession({ engine: "codex", project: f.dataDir });
  const queued = relay.enqueueTask({ sessionId: session.id, text: "MUST_REMAIN_READ_ONLY" });
  relay.store.state.tasks[queued.id].input.executionMode = "read-only";
  await relay.close({ resumeAfterRestart: true });
  const next = f.boot();
  await activate(next.relay);
  assert.deepEqual(next.prompts, []);
  assert.equal(next.relay.getTask(queued.id).input.executionMode, "read-only");
  assert.equal(next.relay.getTask(queued.id).restartBlockedReason, "RESTART_PERMISSION_CHANGED");
});

test("pending approval blocks the current task and its queue, even across a verified engine exit", async t => {
  const f = fixture(t);
  const { relay, session, running, enqueue } = await f.active();
  const queued = enqueue("WAIT_FOR_APPROVAL");
  const job = relay.getJob(session.id);
  const decision = relay._waitApproval(session.id, "codex", {
    id: "approval", method: "item/commandExecution/requestApproval",
    params: { threadId: THREAD, turnId: "old-turn", itemId: "item", command: "synthetic" },
  }, job.adapter);
  assert.equal(job.pendingApprovals.size, 1);
  const response = await restart(relay, { force: true, resumeAfterRestart: true });
  assert.deepEqual(response.resumableTaskIds, []);
  await relay.close();
  assert.equal(await decision, "decline");
  const next = f.boot();
  await activate(next.relay);
  assert.deepEqual(next.prompts, []);
  assert.ok(!next.relay.getTask(running).resumedBy);
  assert.equal(next.relay.getTask(running).restartBlockedReason, "RESTART_APPROVAL_REQUIRED");
  assert.equal(next.relay.getTask(queued).restartBlockedReason, "EARLIER_TASK_BLOCKED");
  assert.equal(next.relay.getTask(queued).status, "paused");
  assert.equal(Object.keys(next.relay.store.state.tasks).length, 2);
});

test("a cancelled item stays excluded while its live predecessor resumes", async t => {
  const f = fixture(t);
  const { relay, running, enqueue } = await f.active();
  const cancelled = enqueue("CANCELLED_BEFORE_RESTART");
  await relay.cancelTask(cancelled);
  assert.equal(relay.getTask(cancelled).status, "cancelled");
  const response = await restart(relay, { force: true, resumeAfterRestart: true });
  assert.deepEqual(response.resumableTaskIds, [running]);
  await relay.close();
  const next = f.boot();
  await activate(next.relay);
  const child = next.relay.getTask(running).resumedBy;
  await waitUntil(() => next.relay.getTask(child).status === "completed", 5000);
  assert.equal(next.prompts.length, 1);
  assert.doesNotMatch(next.prompts[0], /CANCELLED_BEFORE_RESTART/);
  assert.equal(next.relay.getTask(cancelled).status, "cancelled");
  assert.ok(!next.relay.getTask(cancelled).resumedBy);
});

test("workflow steps remain under workflow control on restart", async t => {
  const f = fixture(t);
  const { relay, prompts } = f.boot({ hold: true });
  await activate(relay);
  relay.patchSettings({ autoCollectArtifacts: false });
  const session = relay.createSession({ engine: "codex", project: f.dataDir });
  const workflow = relay.createWorkflow({ sessionId: session.id, autoStart: true,
    steps: [{ engine: "codex", text: "FIRST_STEP" }, { engine: "codex", text: "LATER_STEP" }] });
  await waitUntil(() => prompts.length === 1, 5000);
  const [task] = Object.values(relay.store.state.tasks);
  assert.equal(task.workflowId, workflow.id);
  const response = await restart(relay, { force: true, resumeAfterRestart: true });
  assert.deepEqual(response.resumableTaskIds, []);
  await relay.close();
  const next = f.boot();
  await activate(next.relay);
  assert.equal(next.relay.store.state.workflows[workflow.id].status, "paused");
  assert.ok(!next.relay.getTask(task.id).resumedBy);
  assert.equal(Object.keys(next.relay.store.state.tasks).length, 1);
  assert.deepEqual(next.prompts, []);
});

for (const [name, body] of [
  ["explicit opt-out", { force: true, resumeAfterRestart: false }],
  ["legacy client without a recovery preference", { force: true }],
]) {
  test(name + " leaves running and queued tasks for manual recovery", async t => {
    const f = fixture(t);
    const { relay, running, enqueue } = await f.active();
    const queued = enqueue("STAY_PAUSED");
    await restart(relay, body);
    await relay.close({ resumeAfterRestart: true });
    const next = f.boot();
    await activate(next.relay);
    assert.equal(next.relay.getTask(running).restartBlockedReason, body.resumeAfterRestart === false
      ? "RESTART_DISABLED" : "RESTART_LEGACY_CLIENT");
    assert.deepEqual(next.prompts, []);
    assert.equal(next.relay.getTask(running).status, "interrupted");
    assert.equal(next.relay.getTask(queued).status, "paused");
    assert.equal(Object.keys(next.relay.store.state.tasks).length, 2);
  });
}

for (const [reason, receipt] of [
  ["missing status", undefined],
  ["empty receipt", {}],
  ["negative cleanup result", { cleanupVerified: false, processExitConfirmed: true, exited: true }],
  ["conflicting parent receipt", { processExitConfirmed: true, exited: true, rootProcessExitConfirmed: false }],
  ["conflicting terminal receipt", { processExitConfirmed: true, exited: true, terminalCleanup: {
    rootProcessExitConfirmed: false, processExitConfirmed: true, observedTargetsReleased: true, remaining: [],
  } }],
  ["missing tree receipt", { processExitConfirmed: true, exited: true, processTree: { supported: true } }],
  ["unobserved root", { processExitConfirmed: true, exited: true, processTree: {
    supported: true, observedReleased: true, rootObserved: false,
  } }],
  ["live remaining descendants", { processExitConfirmed: true, exited: true, processTree: {
    supported: true, coverageIncomplete: true, observedReleased: true, remaining: [{ pid: 99999 }],
  } }],
]) {
  test("unverified process cleanup blocks automatic continuation and its queue: " + reason, async t => {
    const f = fixture(t);
    const { relay, running, enqueue } = await f.active({ onClose: () => receipt });
    const queued = enqueue("DO_NOT_OVERTAKE");
    await restart(relay, { force: true, resumeAfterRestart: true });
    await relay.close();
    const next = f.boot();
    await activate(next.relay);
    assert.deepEqual(next.resumed, []);
    assert.deepEqual(next.prompts, []);
    assert.equal(next.relay.getTask(running).restartBlockedReason,
      receipt?.processTree ? "PROCESS_TREE_UNOBSERVED" : receipt?.terminalCleanup
        ? "TERMINAL_PROCESS_TREE_UNOBSERVED" : "PROCESS_EXIT_UNVERIFIED");
    assert.equal(next.relay.getTask(queued).restartBlockedReason, "EARLIER_TASK_BLOCKED");
    assert.equal(next.relay.getTask(running).status, "interrupted");
    assert.equal(next.relay.getTask(queued).status, "paused");
    assert.equal(Object.keys(next.relay.store.state.tasks).length, 2);
  });
}

test("a CLI update blocks even a forced restart before the recovery plan is persisted", async t => {
  const f = fixture(t);
  const { relay } = await f.active();
  relay.cliUpdateSummary = () => ({ runningCount: 1 });
  const response = await restart(relay, { force: true, resumeAfterRestart: true }, 409);
  assert.equal(response.code, "CLI_UPDATE_BUSY");
  assert.equal(relay.store.state.restartRecovery, undefined);
});

for (const phase of ["browser preparation", "Codex initialization"]) {
  test("host restart before dispatch during " + phase + " delivers the original text once", async t => {
    const f = fixture(t);
    let entered = false, release;
    const paused = new Promise(resolve => { release = resolve; });
    const stall = () => { entered = true; return paused; };
    const preparing = phase === "browser preparation";
    const { relay, prompts } = f.boot({
      onInitialize: preparing ? undefined : stall,
      onClose() { release(); return { cleanupVerified: true, processExitConfirmed: true, exited: true }; },
    });
    if (preparing) {
      const close = relay.managedBrowser.close.bind(relay.managedBrowser);
      relay.managedBrowser.prepare = stall;
      relay.managedBrowser.close = () => { release(); return close(); };
    }
    await activate(relay);
    relay.patchSettings({ autoCollectArtifacts: false });
    const session = relay.createSession({ engine: "codex", project: f.dataDir, executionMode: "project" });
    const { id } = relay.enqueueTask({ sessionId: session.id, text: ORIGINAL });
    await waitUntil(() => entered, 5000);
    const response = await restart(relay, { force: true, resumeAfterRestart: true });
    assert.deepEqual(response.resumableTaskIds, [id]);
    await relay.close();
    assert.deepEqual(prompts, []);

    const next = f.boot();
    await activate(next.relay);
    const child = next.relay.getTask(id).resumedBy;
    assert.ok(child, "missing continuation after confirmed pre-dispatch shutdown");
    await waitUntil(() => next.relay.getTask(child).status === "completed", 5000);
    assert.equal(next.prompts.length, 1);
    assert.equal(next.prompts[0].split(ORIGINAL).length - 1, 1);
    assert.doesNotMatch(next.prompts[0], /从中断处继续/);
  });
}

test("rejected restart requests never grant permission to resume on later launches", async t => {
  const f = fixture(t);
  const { relay } = await f.active();
  await restart(relay, { force: true, resumeAfterRestart: "true" }, 400);
  await restart(relay, { force: false, resumeAfterRestart: true }, 409);
  await relay.close();
  const next = f.boot();
  await activate(next.relay);
  assert.equal(Object.keys(next.relay.store.state.tasks).length, 1);
  assert.deepEqual(next.prompts, []);
});

test("a failed instance publication cannot dispatch or consume the original restart intent", async t => {
  const f = fixture(t);
  const { relay } = await f.active();
  await restart(relay, { force: true, resumeAfterRestart: true });
  await relay.close();
  const unbound = f.boot();
  await unbound.relay.close({ discardWrites: true });
  assert.deepEqual(unbound.prompts, []);

  const failed = f.boot();
  failed.relay.activatePersistence();
  await failed.relay.close({ discardWrites: true });
  await failed.relay.restartRecoveryReady;
  assert.deepEqual(failed.prompts, []);

  const next = f.boot();
  await activate(next.relay);
  await waitUntil(() => next.prompts.length === 1 && next.relay.jobs.size === 0, 5000);
  assert.deepEqual(next.resumed, [THREAD]);
  assert.match(next.prompts[0], /从中断处继续/);
});

test("model-disabled boot never dispatches or schedules previously approved attempts", async t => {
  const f = fixture(t);
  const { relay, running } = await f.active();
  await restart(relay, { force: true, resumeAfterRestart: true });
  await relay.close();
  const next = f.boot({ noModelCalls: true });
  await activate(next.relay);
  assert.deepEqual(next.prompts, []);
  assert.equal(next.relay.getTask(running).status, "interrupted");
  assert.equal(Object.keys(next.relay.store.state.tasks).length, 1);
});

for (const [name, change] of [
  ["native connection", relay => { relay.nativeExecutionBinding = () => "a".repeat(64); }],
  ["model tool policy", relay => { relay.modelToolConfigurationBinding = () => "b".repeat(64); }],
  ["execution mode", (relay, task) => { task.input.executionMode = "full"; }],
  ["exact thread", (relay, task) => { relay.getSession(task.sessionId).nativeIds.codex = "other-thread"; }],
  ["native receipt", (relay, task) => {
    relay.getSession(task.sessionId).messages.find(m => m.id === task.responseMessageId).nativeRun.nativeId = "other-thread";
  }],
  ["missing attempt", (relay, task) => {
    const reply = relay.getSession(task.sessionId).messages.find(m => m.id === task.responseMessageId);
    delete reply.nativeRun;
    delete reply.turnId;
    delete task.turnId;
  }],
  ["contradictory dispatch refusal", (relay, task) => { task.dispatchRefused = true; }],
]) {
  test("a changed " + name + " blocks the continuation and its waiting queue", async t => {
    const f = fixture(t);
    const { relay, running, enqueue } = await f.active();
    const queued = enqueue("WAIT_FOR_REVIEW");
    await restart(relay, { force: true, resumeAfterRestart: true });
    await relay.close();
    const next = f.boot();
    change(next.relay, next.relay.store.state.tasks[running]);
    await activate(next.relay);
    assert.equal(next.relay.getTask(running).status, "interrupted");
    assert.equal(next.relay.getTask(queued).status, "paused");
    assert.ok(next.relay.getTask(running).restartBlockedReason);
    if (name === "exact thread") assert.equal(next.relay.getTask(running).restartBlockedReason, "NATIVE_BINDING_CHANGED");
    assert.equal(next.relay.getTask(queued).restartBlockedReason, "EARLIER_TASK_BLOCKED");
    assert.deepEqual(next.prompts, []);
    assert.equal(Object.keys(next.relay.store.state.tasks).length, 2);
  });
}

test("a failed intent write rejects the request before launching and storage retry cannot resurrect it", async t => {
  const f = fixture(t);
  let rejected = 0;
  const persistenceFs = { ...fs, writeFileSync(fd, data, ...rest) {
    if (typeof data === "string" && data.includes('"restartRecovery":') && rejected === 0) {
      rejected++;
      throw Object.assign(Error("synthetic disk full"), { code: "ENOSPC" });
    }
    return fs.writeFileSync(fd, data, ...rest);
  } };
  const { relay } = await f.active({ persistenceFs });
  const response = await restart(relay, { force: true, resumeAfterRestart: true }, 503);
  assert.equal(rejected, 1);
  assert.equal(response.code, "STORE_DURABILITY_FAILED");
  relay.retryPersistence();
  assert.equal(relay.persistenceHealth().writable, true);
  await relay.close();
  const next = f.boot();
  await activate(next.relay);
  assert.deepEqual(next.prompts, []);
  assert.equal(Object.keys(next.relay.store.state.tasks).length, 1);
});

for (const [reason, launch] of [
  ["synchronous throw", () => { throw Error("synthetic launcher failure"); }],
  ["rejected promise", async () => { await nextTurn(); throw Error("synthetic asynchronous launcher failure"); }],
]) {
  test("a failed restart launcher clears the intent before any later shutdown: " + reason, async t => {
    const f = fixture(t);
    const { relay } = await f.active();
    await restart(relay, { force: true, resumeAfterRestart: true }, 202, launch);
    await nextTurn();
    const snapshot = JSON.parse(fs.readFileSync(fileOf(f.dataDir), "utf8"));
    assert.equal(snapshot.restartRecovery, undefined);
    await relay.close();
    const next = f.boot();
    await activate(next.relay);
    assert.deepEqual(next.prompts, []);
    assert.equal(Object.keys(next.relay.store.state.tasks).length, 1);
  });
}

test("a stale last-good snapshot may recover history but never replays an already consumed restart", async t => {
  const f = fixture(t);
  const { relay, running } = await f.active();
  await restart(relay, { force: true, resumeAfterRestart: true });
  await relay.close();
  const snapshot = fs.readFileSync(fileOf(f.dataDir));
  assert.ok(JSON.parse(snapshot).restartRecovery.entries.some(entry => entry.id === running));
  const next = f.boot();
  await activate(next.relay);
  await waitUntil(() => next.prompts.length === 1 && next.relay.jobs.size === 0, 5000);
  await next.relay.close();

  fs.writeFileSync(lastGoodOf(f.dataDir), snapshot);
  fs.writeFileSync(fileOf(f.dataDir), "{");
  const fallback = f.boot();
  await activate(fallback.relay);
  assert.equal(fallback.relay.getTask(running).status, "interrupted");
  assert.deepEqual(fallback.prompts, []);
  assert.equal(Object.keys(fallback.relay.store.state.tasks).length, 1);
});

test("relay.close() race: an adapter that settles as failed/deleted during _closeRuntime still cleanly recovers and auto-resumes with its queue", async t => {
  const f = fixture(t);
  let finish;
  const { relay, running, enqueue, session } = await f.active({
    onTurn: () => new Promise(resolve => { finish = resolve; }),
    async onClose() {
      // Simulate ACP/runtime shutdown abort settling runTurn as failed with
      // executionEnded:true so send()'s finally deletes relay.jobs before
      // relay.close()'s closingJobs loop runs.
      finish({ status: "failed", turnId: "old-turn", executionEnded: true, error: "transport aborted during close" });
      await waitUntil(() => !relay.getJob(session.id), 2000);
      return { cleanupVerified: true, processExitConfirmed: true, exited: true };
    },
  });
  const queued = enqueue("QUEUED_BEHIND_CLOSE_RACE");
  await relay.close({ resumeAfterRestart: true });

  const next = f.boot();
  const restoredSession = next.relay.getSession(session.id);
  assert.equal(restoredSession.unverifiedRestartRecovery, undefined);
  const headMsg = restoredSession.messages.find(m => m.role === "agent" && m.taskId === running);
  assert.equal(headMsg.status, "interrupted");
  assert.equal(headMsg.executionEnded, true);
  assert.equal(headMsg.executionEndConfirmation?.by, "runtime_closed");
  assert.equal(next.relay.getTask(running).status, "interrupted");
  assert.equal(next.relay.getTask(running).executionEnded, true);

  await activate(next.relay);
  assert.ok(next.relay.getTask(running).resumedBy, next.relay.getTask(running).restartBlockedReason);
  assert.ok(next.relay.getTask(queued).resumedBy, next.relay.getTask(queued).restartBlockedReason);
  await waitUntil(() => next.prompts.length === 2 && !next.relay.jobs.size, 5000);
  assert.deepEqual(next.resumed, [THREAD]);
  assert.match(next.prompts[0], /从中断处继续/);
  assert.match(next.prompts[1], /QUEUED_BEHIND_CLOSE_RACE/);
});

test("unstarted queued group-chat placeholders never get unverified_after_restart, self-heal on load, reset stale groupChat.status, and are replaced on resume", async t => {
  const f = fixture(t);
  const { relay } = f.boot();
  await activate(relay);
  relay.patchSettings({ autoCollectArtifacts: false });
  const space = relay.createSpace({
    name: "排队占位符群",
    folders: [f.dataDir],
    mode: "free",
    members: [
      { name: "Codex", engine: "codex", executionMode: "project" },
    ],
  }).space;
  const memberId = space.members[0].id;
  const parent = relay.createSession({ project: f.dataDir, spaceId: space.id, engine: "codex", executionMode: "project" });
  const lane = relay.createSession({ project: f.dataDir, spaceId: space.id, memberId, engine: "codex", executionMode: "project", parentSessionId: parent.id });
  parent.groupLanes = { [memberId]: lane.id };
  lane.groupLane = { parentSessionId: parent.id, memberId };

  // Build persisted state with: (1) a live streaming queued placeholder,
  // (2) an already-corrupted persisted unstarted placeholder, and (3) active groupChat.
  const user1 = { id: "m_u1", role: "user", text: "第一条排队消息", status: "completed", createdAt: "2026-12-17T00:00:00.000Z" };
  const user2 = { id: "m_u2", role: "user", text: "第二条历史损坏占位符", status: "completed", createdAt: "2026-12-17T00:01:00.000Z" };
  const queuedPlaceholder = {
    id: "m_q1", role: "agent", laneSessionId: lane.id, laneMessageId: null, taskId: "t_q1",
    memberId, engine: "codex", status: "streaming", deliveryState: "queued",
    startedAt: null, turnId: null, text: "", createdAt: "2026-12-17T00:00:01.000Z",
  };
  const corruptedPlaceholder = {
    id: "m_q2", role: "agent", laneSessionId: lane.id, laneMessageId: null, taskId: "t_q2",
    memberId, engine: "codex", status: "interrupted", deliveryState: "unknown",
    startedAt: null, turnId: null, text: "", executionEnded: null,
    nativeExecutionEvidence: { state: "unverified_after_restart", verified: false },
    executionEndConfirmation: { by: "restart", verified: false, note: "旧原生进程退出未经进程树核实" },
    createdAt: "2026-12-17T00:01:01.000Z",
  };
  const recovered = migrateState({
    spaces: relay.store.state.spaces,
    sessions: {
      [parent.id]: {
        ...parent,
        busy: true,
        groupChat: { roundId: "gr_stale", mode: "parallel", status: "active", activeTaskIds: ["t_q1"], pending: [memberId] },
        unverifiedRestartRecovery: { state: "unverified_after_restart", messageId: "m_q2" },
        messages: [user1, queuedPlaceholder, user2, corruptedPlaceholder],
      },
      [lane.id]: { ...lane, busy: false, messages: [] },
    },
    tasks: {
      t_q1: {
        id: "t_q1", sessionId: lane.id, status: "queued", startedAt: null, engine: "codex", memberId,
        groupTurn: { roundId: "gr_stale", kind: "initial", seq: 1, triggerUserMessageId: "m_u1" },
        input: {
          sessionId: lane.id, spaceId: space.id, memberId, engine: "codex", executionMode: "project",
          text: "第一条排队消息", memberSnapshot: { memberId, name: "Codex", engine: "codex" },
          groupTurn: { roundId: "gr_stale", kind: "initial", seq: 1, triggerUserMessageId: "m_u1" },
        },
        createdAt: "2026-12-17T00:00:01.000Z",
      },
      t_q2: {
        id: "t_q2", sessionId: lane.id, status: "paused", pausedReason: "restart", startedAt: null, engine: "codex", memberId,
        input: { sessionId: lane.id, spaceId: space.id, memberId, engine: "codex", executionMode: "project", text: "第二条" },
        createdAt: "2026-12-17T00:01:01.000Z",
      },
    },
  });

  const recParent = recovered.sessions[parent.id];
  assert.equal(recParent.unverifiedRestartRecovery, undefined);
  assert.equal(recParent.groupChat.status, "interrupted");
  assert.deepEqual(recParent.groupChat.activeTaskIds, []);
  assert.deepEqual(recParent.groupChat.pending, []);

  for (const id of ["m_q1", "m_q2"]) {
    const m = recParent.messages.find(msg => msg.id === id);
    assert.equal(m.status, "interrupted");
    assert.equal(m.deliveryState, "not_delivered");
    assert.equal(m.executionEnded, true);
    assert.equal(m.nativeExecutionEvidence, undefined);
    assert.equal(m.executionEndConfirmation?.verified, true);
    assert.equal(m.executionEndConfirmation?.processTreeChecked, true);
  }

  // Persist that state and boot a live relay to verify updateUnlinkedReply + manual resume cleanup
  Object.assign(relay.store.state.sessions[parent.id], recParent);
  Object.assign(relay.store.state.tasks, recovered.tasks);
  relay.saveNow();
  await relay.close();

  const next = f.boot();
  await activate(next.relay);
  const liveParent = next.relay.getSession(parent.id);
  const q1Before = liveParent.messages.find(m => m.id === "m_q1");
  assert.equal(q1Before.executionEnded, true);
  assert.equal(q1Before.nativeExecutionEvidence, undefined);

  const resumed = next.relay.resumeTask("t_q1", {});
  await waitUntil(() => next.relay.getTask(resumed.id).status === "completed", 5000);
  // Empty unstarted placeholder m_q1 must be removed rather than left as a dead orphan card!
  assert.equal(liveParent.messages.some(m => m.id === "m_q1"), false);
  const resumedReply = liveParent.messages.find(m => m.role === "agent" && m.taskId === resumed.id);
  assert.ok(resumedReply);
  assert.equal(resumedReply.status, "completed");
});

test("controlled restart of an Antigravity native-acp group lane with active turn + queued follow-up auto-resumes both cleanly", async t => {
  const dataDir = tmpDir("auto-restart-agy-group");
  const home = path.join(dataDir, "empty-home");
  let current;
  t.after(async () => {
    await current?.close();
    assert.equal(path.dirname(dataDir), path.resolve(os.tmpdir()));
    assert.match(path.basename(dataDir), /^agent-relay-app-auto-restart-agy-group-/);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const AGY_NATIVE_ID = "agy-group-native-1";
  function bootAgy({ hold = false } = {}) {
    const prompts = [], loaded = [];
    let rejectActivePrompt = null;
    const relay = createRelay({
      dataDir,
      deferPersistenceUntilReady: true,
      artifactTimer: false,
      schedules: { timer: false },
      projectMenu: { timer: false },
      modelSourceVault: createMemoryVault(),
      antigravityAccountVault: createMemoryVault(),
      libraryHome: home,
      skillRoots: [],
      mcpSources: [],
      integrationEnv: {},
      resolveEngines: () => [],
      nativeHistory: { home, roots: { codex: [] } },
      harnessScanner: {
        peek: () => [],
        scanHarnessesAsync: async () => [],
        subscribe: () => () => {},
        status: () => ({ scanning: false }),
        async close() {},
      },
      createCodex() { throw Error("unexpected codex"); },
      createGrok() {
        let sessionId = null;
        let turnSeq = 0;
        return {
          antigravityTransport: "native-acp",
          canSteer: true,
          async start() {},
          async initialize() { return { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } }; },
          async sessionNew() {
            sessionId = AGY_NATIVE_ID;
            return { sessionId };
          },
          async sessionLoad({ sessionId: id }) {
            sessionId = id;
            loaded.push(id);
            return { sessionId };
          },
          async sessionPrompt({ sessionId: id, text, onTurn }) {
            const turnId = `acp_turn_${++turnSeq}`;
            prompts.push({ sessionId: id, text });
            onTurn?.({ nativeId: id, turnId });
            if (hold) {
              return new Promise((_, reject) => { rejectActivePrompt = reject; });
            }
            return { status: "completed", stopReason: "end_turn", text: `agy-reply-${prompts.length}`, executionEnded: true };
          },
          async close() {
            if (rejectActivePrompt) {
              const fn = rejectActivePrompt;
              rejectActivePrompt = null;
              fn(new Error("antigravity transport closed by client"));
              await nextTurn();
            }
            return { cleanupVerified: true, processExitConfirmed: true, rootProcessExitConfirmed: true, exited: true };
          },
        };
      },
    });
    relay.store.state.connections.antigravity = {
      id: "antigravity",
      name: "Antigravity",
      protocol: "acp",
      command: path.resolve("synthetic/agy.exe"),
      args: [],
      enabled: true,
    };
    current = relay;
    return { relay, prompts, loaded };
  }

  const first = bootAgy({ hold: true });
  await activate(first.relay);
  first.relay.patchSettings({ autoCollectArtifacts: false });
  const space = first.relay.createSpace({
    name: "AGy群重启测试",
    folders: [dataDir],
    mode: "free",
    members: [
      { name: "Antigravity", engine: "antigravity", executionMode: "full" },
    ],
  }).space;
  const agyMemberId = space.members[0].id;
  const parent = first.relay.createSession({ project: dataDir, spaceId: space.id, engine: "antigravity", executionMode: "full" });
  const r1 = first.relay.enqueueTask({ sessionId: parent.id, memberId: agyMemberId, text: "AGY_FIRST_ACTIVE" });
  const laneId = r1.laneSessionId;
  await waitUntil(() => first.prompts.length === 1 && first.relay.getSession(laneId).messages.at(-1)?.turnId === "acp_turn_1", 5000);
  const r2 = first.relay.enqueueTask({ sessionId: parent.id, memberId: agyMemberId, text: "AGY_SECOND_QUEUED" });
  assert.equal(first.relay.getTask(r1.id).status, "running");
  assert.equal(first.relay.getTask(r2.id).status, "queued");

  await first.relay.close({ resumeAfterRestart: true });

  const next = bootAgy({ hold: false });
  const restoredParent = next.relay.getSession(parent.id);
  const restoredLane = next.relay.getSession(laneId);
  assert.equal(restoredParent.unverifiedRestartRecovery, undefined);
  assert.equal(restoredLane.unverifiedRestartRecovery, undefined);
  assert.equal(restoredParent.groupChat?.status, "interrupted");

  await activate(next.relay);
  const child1 = next.relay.getTask(r1.id).resumedBy;
  const child2 = next.relay.getTask(r2.id).resumedBy;
  assert.ok(child1, next.relay.getTask(r1.id).restartBlockedReason);
  assert.ok(child2, next.relay.getTask(r2.id).restartBlockedReason);
  await waitUntil(() => next.relay.getTask(child2).status === "completed" && !next.relay.jobs.size, 5000);

  assert.deepEqual(next.loaded, [AGY_NATIVE_ID]);
  assert.equal(next.prompts.length, 2);
  assert.match(next.prompts[0].text, /从中断处继续/);
  assert.doesNotMatch(next.prompts[0].text, /AGY_FIRST_ACTIVE/);
  assert.match(next.prompts[1].text, /AGY_SECOND_QUEUED/);
  // Unstarted placeholder for r2 must have been replaced cleanly (no orphan empty interrupted card)
  assert.equal(
    restoredParent.messages.some(m => m.role === "agent" && m.taskId === r2.id && !m.laneMessageId && !m.startedAt && !m.text),
    false
  );
});

test("Wave 19 #1: >2MB binary file in workspace + prior unverifiedRestartRecovery clears after 1 completed turn and never blocks next restart", async t => {
  const f = fixture(t);
  let holdTurn = false;
  const { relay } = f.boot({
    onTurn() {
      if (holdTurn) return new Promise(() => {});
      return { status: "completed", text: "ok", turnId: "done-turn", completed: { id: "done-turn", status: "completed" }, executionEnded: true };
    },
  });
  await activate(relay);
  relay.patchSettings({ autoCollectArtifacts: false });
  const project = path.join(f.dataDir, "big-media-proj");
  fs.mkdirSync(project, { recursive: true });
  const BIG = 2 * 1024 * 1024 + 64;
  fs.writeFileSync(path.join(project, "video.mp4"), Buffer.alloc(BIG, 0x55));

  const session = relay.createSession({ engine: "codex", project, executionMode: "project" });
  relay.store.state.artifacts["art_video"] = { id: "art_video", sessionId: session.id, relPath: "video.mp4" };

  // Turn 1 seeds workspaceBasis with video.mp4 (bytes > 2MB, sha256: null, mtimeMs recorded).
  await relay.send(session.id, "SEED_MEDIA_BASIS");
  const basis = session.messages.at(-1).workspaceBasis?.files?.["video.mp4"];
  assert.equal(basis?.bytes, BIG);
  assert.equal(basis?.sha256, null);
  assert.ok(Number.isFinite(basis?.mtimeMs));

  // Inject prior unverifiedRestartRecovery; Turn 2 completes cleanly with unchanged video.mp4 -> marker MUST clear!
  session.unverifiedRestartRecovery = { engine: "codex", nativeId: THREAD, turnId: "ancient_turn", messageId: "m_ancient", at: relay.now() };
  await relay.send(session.id, "TURN_AFTER_CRASH");
  const rec = session.messages.at(-1).restartContinuityReconciled;
  assert.equal(rec.workspaceChecked, true);
  assert.equal(rec.unverifiedPaths, undefined);
  assert.equal(rec.changedPaths, undefined);
  assert.equal(relay.getSession(session.id).unverifiedRestartRecovery, undefined);

  // Turn 3 is active during controlled restart -> MUST auto-resume cleanly!
  holdTurn = true;
  const running = relay.enqueueTask({ sessionId: session.id, text: "ACTIVE_TURN_3" }).id;
  await waitUntil(() => relay.getTask(running).status === "running" && session.messages.at(-1)?.turnId, 5000);
  await relay.close({ resumeAfterRestart: true });

  const next = f.boot();
  await activate(next.relay);
  const child = next.relay.getTask(running).resumedBy;
  assert.ok(child, next.relay.getTask(running).restartBlockedReason);
  await waitUntil(() => next.relay.getTask(child).status === "completed" && !next.relay.jobs.size, 5000);
  assert.deepEqual(next.resumed, [THREAD]);
});

test("Wave 19 #2: Windows coverageIncomplete & terminalUnobservedExit with dead root + empty remaining auto-resumes cleanly (Codex & Antigravity ACP)", async t => {
  // (a) Codex with Windows processTree coverageIncomplete + terminalUnobservedExit + terminalCleanup coverageIncomplete
  for (const receipt of [
    {
      exited: true, rootProcessExitConfirmed: true, processExitConfirmed: false,
      processTree: { supported: true, terminalUnobservedExit: true, coverageIncomplete: true, observedReleased: false, remaining: [] },
    },
    {
      exited: true, rootProcessExitConfirmed: true, processExitConfirmed: true,
      processTree: { supported: true, coverageIncomplete: true, observedReleased: true, remaining: [] },
      terminalCleanup: {
        rootProcessExitConfirmed: true, observedTargetsReleased: true, processExitConfirmed: false,
        cleanupVerified: false, coverageIncomplete: true, descendants: "unknown", remaining: [],
      },
    },
  ]) {
    const f = fixture(t);
    const { relay, running, enqueue } = await f.active({ onClose: () => receipt });
    const queued = enqueue("WIN_CODEX_FOLLOWUP");
    await restart(relay, { force: true, resumeAfterRestart: true });
    await relay.close();
    const next = f.boot();
    await activate(next.relay);
    const child1 = next.relay.getTask(running).resumedBy;
    const child2 = next.relay.getTask(queued).resumedBy;
    assert.ok(child1, next.relay.getTask(running).restartBlockedReason);
    assert.ok(child2, next.relay.getTask(queued).restartBlockedReason);
    await waitUntil(() => next.relay.getTask(child2).status === "completed" && !next.relay.jobs.size, 5000);
    assert.deepEqual(next.resumed, [THREAD]);
    assert.equal(next.prompts.length, 2);
    assert.match(next.prompts[1], /WIN_CODEX_FOLLOWUP/);
  }

  // (b) Antigravity ACP with Windows coverageIncomplete + terminalUnobservedExit
  const dataDir = tmpDir("auto-restart-win-agy");
  const home = path.join(dataDir, "empty-home");
  let current;
  t.after(async () => {
    await current?.close();
    assert.equal(path.dirname(dataDir), path.resolve(os.tmpdir()));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const AGY_ID = "agy-win-native-1";
  function bootAgy({ hold = false } = {}) {
    const prompts = [], loaded = [];
    let rejectActive = null;
    const relay = createRelay({
      dataDir, deferPersistenceUntilReady: true, artifactTimer: false,
      schedules: { timer: false }, projectMenu: { timer: false },
      modelSourceVault: createMemoryVault(), antigravityAccountVault: createMemoryVault(),
      libraryHome: home, skillRoots: [], mcpSources: [], integrationEnv: {},
      resolveEngines: () => [], nativeHistory: { home, roots: { codex: [] } },
      harnessScanner: { peek: () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), async close() {} },
      createCodex() { throw Error("unexpected codex"); },
      createGrok() {
        let turnSeq = 0;
        return {
          antigravityTransport: "native-acp", canSteer: true,
          async start() {},
          async initialize() { return { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } }; },
          async sessionNew() { return { sessionId: AGY_ID }; },
          async sessionLoad({ sessionId }) { loaded.push(sessionId); return { sessionId }; },
          async sessionPrompt({ sessionId, text, onTurn }) {
            prompts.push({ sessionId, text });
            onTurn?.({ nativeId: sessionId, turnId: `agy_t_${++turnSeq}` });
            if (hold) return new Promise((_, reject) => { rejectActive = reject; });
            return { status: "completed", stopReason: "end_turn", text: "agy-ok", executionEnded: true };
          },
          async close() {
            if (rejectActive) {
              const fn = rejectActive;
              rejectActive = null;
              fn(new Error("transport closed"));
              await nextTurn();
            }
            return {
              exited: true, rootProcessExitConfirmed: true, processExitConfirmed: false,
              processTree: { supported: true, terminalUnobservedExit: true, coverageIncomplete: true, observedReleased: false, remaining: [] },
            };
          },
        };
      },
    });
    relay.store.state.connections.antigravity = {
      id: "antigravity", name: "Antigravity", protocol: "acp",
      command: path.resolve("synthetic/agy.exe"), args: [], enabled: true,
    };
    current = relay;
    return { relay, prompts, loaded };
  }
  const agy1 = bootAgy({ hold: true });
  await activate(agy1.relay);
  agy1.relay.patchSettings({ autoCollectArtifacts: false });
  const sAgy = agy1.relay.createSession({ engine: "antigravity", project: dataDir, executionMode: "full" });
  const t1 = agy1.relay.enqueueTask({ sessionId: sAgy.id, text: "WIN_AGY_RUNNING" });
  await waitUntil(() => agy1.prompts.length === 1 && sAgy.messages.at(-1)?.turnId === "agy_t_1", 5000);
  const t2 = agy1.relay.enqueueTask({ sessionId: sAgy.id, text: "WIN_AGY_QUEUED" });
  await agy1.relay.close({ resumeAfterRestart: true });

  const agy2 = bootAgy({ hold: false });
  await activate(agy2.relay);
  const c1 = agy2.relay.getTask(t1.id).resumedBy;
  const c2 = agy2.relay.getTask(t2.id).resumedBy;
  assert.ok(c1, agy2.relay.getTask(t1.id).restartBlockedReason);
  assert.ok(c2, agy2.relay.getTask(t2.id).restartBlockedReason);
  await waitUntil(() => agy2.relay.getTask(c2).status === "completed" && !agy2.relay.jobs.size, 5000);
  assert.deepEqual(agy2.loaded, [AGY_ID]);
  assert.equal(agy2.prompts.length, 2);
  assert.match(agy2.prompts[0].text, /从中断处继续/);
  assert.match(agy2.prompts[1].text, /WIN_AGY_QUEUED/);
});

test("Wave 19 #3: abrupt crash (no relay.close, no committed restartRecovery) auto-resumes running + queued in FIFO order without touching older interrupted or RESTART_DISABLED tasks", async t => {
  const f = fixture(t);
  const { relay, running, enqueue, session } = await f.active();
  const queued = enqueue("CRASH_QUEUED_SECOND");

  // Create an older already-interrupted task in another session (must NOT be touched).
  const oldSession = relay.createSession({ engine: "codex", project: f.dataDir, executionMode: "project" });
  oldSession.nativeId = "old-native-thread";
  oldSession.nativeIds = { codex: "old-native-thread" };
  const oldTaskId = "t_old_interrupted";
  relay.store.state.tasks[oldTaskId] = {
    id: oldTaskId, sessionId: oldSession.id, status: "interrupted", executionEnded: true,
    startedAt: "2026-12-01T00:00:00.000Z", finishedAt: "2026-12-01T00:01:00.000Z",
    nativeId: "old-native-thread", turnId: "old-hist-turn", responseMessageId: "m_old_hist",
    input: { sessionId: oldSession.id, engine: "codex", executionMode: "project", text: "OLD_HISTORY" },
    createdAt: "2026-12-01T00:00:00.000Z",
  };
  oldSession.messages.push({
    id: "m_old_hist", role: "agent", taskId: oldTaskId, engine: "codex", status: "interrupted",
    executionEnded: true, nativeId: "old-native-thread", turnId: "old-hist-turn",
    nativeRun: { nativeId: "old-native-thread", engine: "codex", attemptId: "m_old_hist" },
  });

  // Create a session whose queued task was explicitly opted out (RESTART_DISABLED).
  const optOutSession = relay.createSession({ engine: "codex", project: f.dataDir, executionMode: "project" });
  const optOutTaskId = "t_opted_out";
  relay.store.state.tasks[optOutTaskId] = {
    id: optOutTaskId, sessionId: optOutSession.id, status: "queued",
    restartBlockedReason: "RESTART_DISABLED",
    input: { sessionId: optOutSession.id, engine: "codex", executionMode: "project", text: "OPT_OUT_TEXT" },
    createdAt: "2026-12-17T00:00:00.000Z",
  };

  // Capture raw mid-crash snapshot (NO relay.close(), NO restartRecovery).
  const crashedSnapshot = JSON.stringify(relay.store.state);
  const parsedCrash = JSON.parse(crashedSnapshot);
  assert.equal(parsedCrash.restartRecovery, undefined);
  assert.equal(parsedCrash.tasks[running].status, "running");
  assert.equal(parsedCrash.tasks[queued].status, "queued");

  // Release the old owner lock cleanly without overwriting state.json, then write the raw crash snapshot.
  relay.store.discardPendingWrites();
  await relay.close({ discardWrites: true });
  fs.writeFileSync(fileOf(f.dataDir), crashedSnapshot, "utf8");

  // Boot next process & activate -> running + queued MUST auto-resume in FIFO order!
  const next = f.boot();
  await activate(next.relay);
  const child1 = next.relay.getTask(running).resumedBy;
  const child2 = next.relay.getTask(queued).resumedBy;
  assert.ok(child1, next.relay.getTask(running).restartBlockedReason);
  assert.ok(child2, next.relay.getTask(queued).restartBlockedReason);
  await waitUntil(() => next.prompts.length === 2 && !next.relay.jobs.size, 5000);

  assert.deepEqual(next.resumed, [THREAD]);
  assert.match(next.prompts[0], /从中断处继续/);
  assert.doesNotMatch(next.prompts[0], /WRITE_ONCE_BEFORE_RESTART/);
  assert.match(next.prompts[1], /CRASH_QUEUED_SECOND/);
  assert.equal(next.relay.getTask(child1).status, "completed");
  assert.equal(next.relay.getTask(child2).status, "completed");
  assert.equal(next.relay.getSession(session.id).unverifiedRestartRecovery, undefined);

  // Older interrupted task & RESTART_DISABLED opt-out task MUST remain untouched!
  assert.equal(next.relay.getTask(oldTaskId).resumedBy, null);
  assert.equal(next.relay.getTask(optOutTaskId).resumedBy, null);
  assert.equal(next.relay.getTask(optOutTaskId).restartBlockedReason, "RESTART_DISABLED");
});

test("Wave 19 #4: stale unverifiedRestartRecovery from an older message does not block controlled restart auto-resume of a new active turn", async t => {
  const f = fixture(t);
  const { relay, running, enqueue, session } = await f.active();
  const queued = enqueue("FOLLOW_AFTER_STALE_MARKER");

  // Stamp a stale unverifiedRestartRecovery from an older message (no workflowTaskId, no threadHasActiveTurn).
  session.unverifiedRestartRecovery = {
    messageId: "m_ancient_crash",
    turnId: "t_ancient_crash",
    nativeId: THREAD,
    engine: "codex",
    at: "2026-12-01T00:00:00.000Z",
  };

  const response = await restart(relay, { force: true, resumeAfterRestart: true });
  assert.deepEqual(response.resumableTaskIds, [running, queued]);
  await relay.close();
  assert.equal(session.unverifiedRestartRecovery, undefined);

  const next = f.boot();
  await activate(next.relay);
  const c1 = next.relay.getTask(running).resumedBy;
  const c2 = next.relay.getTask(queued).resumedBy;
  assert.ok(c1, next.relay.getTask(running).restartBlockedReason);
  assert.ok(c2, next.relay.getTask(queued).restartBlockedReason);
  await waitUntil(() => next.prompts.length === 2 && !next.relay.jobs.size, 5000);
  assert.deepEqual(next.resumed, [THREAD]);
  assert.match(next.prompts[0], /从中断处继续/);
  assert.match(next.prompts[1], /FOLLOW_AFTER_STALE_MARKER/);
});
