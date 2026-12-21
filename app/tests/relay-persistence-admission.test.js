"use strict";

// Real store/relay, injected ENOSPC and synthetic adapters only. Every writable
// path belongs to this test's random temp directory; discovery/auth are disabled.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRelay } = require("../lib/relay");

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function waitUntil(predicate) {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error("synthetic persistence fixture timeout");
}

async function flush() {
  for (let turn = 0; turn < 3; turn++) await new Promise(resolve => setImmediate(resolve));
}

function fixture(t, { holdTurns = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-relay-admission-"));
  const instances = [], adapters = [], sends = [], gates = [], unhandled = [];
  let writes = 0, failAt = 0, nativeTurns = 0;
  const observeUnhandled = error => unhandled.push(error?.code || String(error));
  process.on("unhandledRejection", observeUnhandled);
  const io = {
    ...fs,
    writeFileSync(...args) {
      writes++;
      if (failAt && writes >= failAt) throw Object.assign(new Error("synthetic full disk"), { code: "ENOSPC" });
      return fs.writeFileSync(...args);
    },
  };
  function open() {
    const relay = createRelay({
      dataDir: root, persistenceFs: io, resolveEngines: () => [],
      artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
      skillRoots: [], mcpSources: [], integrationEnv: {},
      nativeHistory: { home: path.join(root, "empty-home"), env: {}, roots: {} },
      harnessScanner: { subscribe: () => () => {}, peek: () => [], status: () => ({}), async close() {} },
      createCodex({ onEvent }) {
        const turn = deferred();
        const adapter = {
          started: false, interrupts: 0,
          async start() {}, async initialize() {},
          async threadStart() { return { thread: { id: "synthetic-native" } }; },
          async runTurn() {
            nativeTurns++; adapter.started = true;
            if (holdTurns) onEvent({ type: "notification", method: "turn/started",
              params: { threadId: "synthetic-native", turn: { id: "synthetic-turn" } } });
            return holdTurns ? turn.promise : { status: "completed", text: "synthetic result", completed: { status: "completed" } };
          },
          async turnInterrupt(target) { adapter.interrupts++; adapter.interruptedTarget = target; },
          finish() { turn.resolve({ status: "interrupted", text: "", completed: { status: "interrupted" } }); },
          async close() { adapter.finish(); },
        };
        adapters.push(adapter);
        return adapter;
      },
    });
    instances.push(relay);
    return relay;
  }
  t.after(async () => {
    failAt = 0;
    for (const gate of gates) gate.resolve();
    for (const adapter of adapters) adapter.finish();
    await Promise.all(sends);
    try {
      for (const relay of instances.reverse()) await relay.close({ discardWrites: true });
      await flush();
      assert.deepEqual(unhandled, [], "all send rejections must be observed");
    } finally {
      process.off("unhandledRejection", observeUnhandled);
      assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
      assert.match(path.basename(root), /^mh-relay-admission-/);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  const relay = open();
  relay.patchSettings({ autoCollectArtifacts: false });
  const session = relay.createSession({ engine: "codex", project: path.join(root, "project") });
  return {
    relay, session, adapters, gates, open,
    turns: () => nativeTurns,
    arm(at = 1) { writes = 0; failAt = at; },
    repairIo() { failAt = 0; },
    failStorage() {
      writes = 0; failAt = 1;
      assert.throws(() => relay.saveNow(), error => error.code === "STORE_DURABILITY_FAILED");
      failAt = 0;
      assert.equal(relay.persistenceHealth().status, "failed");
    },
    observeSend(promise) {
      const observed = promise.then(value => ({ value }), error => ({ error }));
      sends.push(observed);
      return observed;
    },
  };
}

function seedHistory(f) {
  f.session.draft = "SYNTHETIC_KEEP_DRAFT";
  f.session.originalTask = "prior synthetic user";
  f.session.messages.push(
    { id: "old-user", role: "user", text: f.session.originalTask, status: "completed" },
    { id: "old-agent", role: "agent", engine: "codex", text: "prior synthetic response", status: "completed", executionEnded: true },
  );
  f.relay.saveNow();
}

function intent(session) {
  const snapshot = structuredClone(session);
  // A durably accepted task's later failure legitimately updates activity.
  for (const key of ["rev", "updatedAt", "lastActivityAt"]) delete snapshot[key];
  return snapshot;
}

function assertNoNativeAttempt(f) {
  assert.equal(f.adapters.length, 0);
  assert.equal(f.turns(), 0);
  assert.equal(f.relay.jobs.size, 0);
  assert.equal(f.session.busy, false);
  assert.equal(f.session.messages.some(message => message.status === "streaming"), false);
}

test("direct send initial save failure restores the intent before native startup and stays usable after recovery/reopen", async t => {
  const f = fixture(t); seedHistory(f);
  const before = structuredClone(f.session);
  f.arm();
  await assert.rejects(f.relay.send(f.session.id, "rejected direct intent", { model: "synthetic-new-selection" }), error => error.code === "STORE_DURABILITY_FAILED");
  assert.deepEqual(f.session, before);
  assertNoNativeAttempt(f);
  f.repairIo(); f.relay.retryPersistence(); await flush();
  assertNoNativeAttempt(f);
  await f.relay.send(f.session.id, "fresh after explicit storage recovery");
  assert.equal(f.turns(), 1); assert.equal(f.session.busy, false); assert.equal(f.relay.jobs.size, 0);
  assert.equal(f.session.messages.some(message => message.text === "rejected direct intent"), false);
  await f.relay.close();
  const reopened = f.open(), session = reopened.getSession(f.session.id);
  assert.equal(session.busy, false); assert.equal(reopened.jobs.size, 0);
  assert.equal(session.messages.some(message => message.status === "streaming"), false);
});

test("the first durable reply and native binding snapshots already include the running task pointers", async t => {
  const f = fixture(t);
  const snapshots = [];
  const save = f.relay.saveNow;
  f.relay.saveNow = () => {
    const job = f.relay.getJob(f.session.id);
    const task = f.relay.store.state.tasks[job?.taskId];
    if (task?.status === "running" && !f.turns()) {
      snapshots.push({ message: job.agentMsgId, response: task.responseMessageId,
        native: f.session.nativeId || null, taskNative: task.nativeId || null });
    }
    return save();
  };
  const queued = f.relay.enqueueTask({ sessionId: f.session.id, engine: "codex", text: "bound once", clientRequestId: "bound-once" });
  await waitUntil(() => f.relay.getTask(queued.id)?.status === "completed");
  const reply = f.session.messages.find(m => m.role === "agent" && m.taskId === queued.id);
  assert.ok(reply);
  assert.deepEqual(snapshots, [null, "synthetic-native"].map(native => ({
    message: reply.id, response: reply.id, native, taskNative: native,
  })));
});

test("accepted queue task whose send snapshot save fails becomes a known never-started failure without a phantom job", async t => {
  const f = fixture(t); seedHistory(f);
  const before = intent(f.session), canRun = f.relay.canRunTask;
  f.relay.canRunTask = () => false;
  const task = f.relay.enqueueTask({ sessionId: f.session.id, engine: "codex", text: "accepted queued intent", clientRequestId: "synthetic-accepted" });
  // The task's running transition succeeds; relay.send's initial snapshot fails.
  f.arm(2); f.relay.canRunTask = canRun;
  await waitUntil(() => f.relay.persistenceHealth().status === "failed"); await flush();
  const failed = f.relay.getTask(task.id);
  assert.equal(failed.status, "failed"); assert.equal(failed.executionEnded, true);
  assert.equal(failed.responseMessageId ?? null, null);
  assert.equal(failed.nativeId ?? null, null);
  assert.equal(f.relay.store.state.tasks[task.id].dispatchRefused, true);
  assert.deepEqual(intent(f.session), before); assertNoNativeAttempt(f);
  f.repairIo(); f.relay.retryPersistence(); await flush(); assertNoNativeAttempt(f);
  await f.relay.send(f.session.id, "fresh after explicit storage recovery");
  assert.equal(f.turns(), 1); assert.equal(f.session.busy, false); assert.equal(f.relay.jobs.size, 0);
  await f.relay.close();
  const reopened = f.open();
  assert.equal(reopened.getSession(f.session.id).busy, false); assert.equal(reopened.jobs.size, 0);
  assert.equal(reopened.getSession(f.session.id).messages.some(message => message.status === "streaming"), false);
  assert.equal(reopened.getTask(task.id).status, "failed"); assert.equal(reopened.getTask(task.id).executionEnded, true);
  assert.equal(reopened.store.state.tasks[task.id].dispatchRefused, true);
});

for (const kind of ["approval", "userInput", "interaction"]) {
  test(`failed storage still delivers native stop with a pending synthetic ${kind} and reports non-durable control`, async t => {
    const f = fixture(t, { holdTurns: true });
    const send = f.observeSend(f.relay.send(f.session.id, `synthetic ${kind}`));
    await waitUntil(() => f.adapters[0]?.started);
    const adapter = f.adapters[0], job = f.relay.getJob(f.session.id);
    const message = f.session.messages.find(item => item.id === job.agentMsgId);
    let resolved = 0, card;
    if (kind === "approval") {
      card = { id: "synthetic-approval", status: "pending" }; message.approvals = [card];
      job.pendingApprovals.set(card.id, { sessionId: f.session.id, messageId: message.id, approvalId: card.id, protocol: "codex",
        resolve() { resolved++; job.pendingApprovals.delete(card.id); } });
    } else if (kind === "userInput") {
      card = { id: "synthetic-input", status: "pending" }; message.userInputs = [card];
      job.pendingUserInputs.set(card.id, { card, resolve() { resolved++; job.pendingUserInputs.delete(card.id); } });
    } else {
      card = { id: "synthetic-interaction", kind: "permissions", status: "pending" }; message.interactionRequests = [card];
      job.pendingInteractionRequests.set(card.id, { card, origin: "codex", resolve() { resolved++; } });
    }
    f.failStorage();
    const receipt = await f.relay.stop(f.session.id);
    assert.equal(adapter.interrupts, 1); assert.equal(resolved, 1);
    assert.deepEqual(adapter.interruptedTarget, { threadId: "synthetic-native", turnId: "synthetic-turn" });
    assert.equal(receipt.requested, true); assert.equal(receipt.persisted, false);
    assert.equal(receipt.persistence.status, "failed"); assert.ok(["declined", "expired"].includes(card.status));
    adapter.finish(); await send;
  });
}

test("preparation stop under failed storage preserves observed cancellation and never constructs an adapter", async t => {
  const f = fixture(t), gate = deferred(); f.gates.push(gate);
  let preparing = false;
  f.relay.preparePiModelMetadata = async (_sessionId, input) => { preparing = true; await gate.promise; return input; };
  const send = f.observeSend(f.relay.send(f.session.id, "synthetic preparing intent"));
  await waitUntil(() => preparing); f.failStorage();
  const receipt = await f.relay.stop(f.session.id);
  assert.equal(receipt.phase, "preparing"); assert.equal(receipt.persisted, false); assert.equal(receipt.persistence.status, "failed");
  gate.resolve(); const result = await send;
  assert.equal(result.error?.code, "PREPARATION_CANCELLED");
  assertNoNativeAttempt(f); assert.equal(f.session.stopState, null);
});
