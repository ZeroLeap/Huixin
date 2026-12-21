"use strict";
// In-memory scheduler and injected adapters only: no CLI, credentials, files or network.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { emptyState } = require("../lib/store");
const { createTaskScheduler } = require("../lib/tasks");
const { NATIVE_EXECUTION_BINDING, MODEL_TOOL_CONFIGURATION_BINDING } = require("../lib/connection-binding");
const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };

function fixture(t) {
  const state = emptyState(), calls = [], events = [];
  state.sessions.s = { id: "s", engine: "codex", project: "D:/synthetic-project", messages: [], busy: false,
    draft: "KEEP_DRAFT", draftAttachments: [], rev: 7, updatedAt: "2026-11-15T00:00:00.000Z" };
  let health = "healthy", failSave = false, dispatch = false, binding = "a".repeat(64), guardError = null, notify = 0, stops = 0;
  const relay = {
    store: { state, save() { relay.saveNow(); } }, jobs: new Map(),
    persistenceHealth: () => ({ status: health, writable: health === "healthy", retryable: health === "failed" }),
    assertPersistenceWritable() { if (health !== "healthy") throw Object.assign(Error("persistence unavailable"), { code: "STORE_DURABILITY_FAILED", statusCode: 503 }); },
    emitPersistenceHealth() { events.push("health"); },
    saveNow() { if (failSave || health !== "healthy") { health = "failed"; throw Object.assign(Error("synthetic disk full"), { code: "STORE_DURABILITY_FAILED", statusCode: 503 }); } },
    getSession(id) { assert.ok(state.sessions[id]); return state.sessions[id]; },
    getJob(id) { return this.jobs.get(id) || null; },
    canRunTask() { return dispatch; },
    nativeExecutionBinding(engine) { return engine === "pi" ? null : binding; },
    assertNativeExecutionBinding(engine, expected) { if (expected !== binding) throw Object.assign(Error("binding changed"), { code: "NATIVE_BINDING_CHANGED", statusCode: 409 }); },
    assertRevertProjectAvailable() { if (guardError) throw guardError; },
    notifyPiNewInput() { notify++; },
    emitSession() { events.push("session"); },
    async send(id, text, extra) {
      calls.push({ id, text, extra });
      const session = state.sessions[id];
      session.messages.push({ id: "reply-" + extra.taskId, role: "agent", taskId: extra.taskId, status: "completed", executionEnded: true, text: "SYNTHETIC_REPLY" });
      return session;
    },
    async stop() { stops++; return { requested: true, confirmed: false }; },
  };
  const scheduler = createTaskScheduler(relay, { onEmit: () => events.push("task") });
  const enqueue = extra => scheduler.enqueue({ sessionId: "s", text: "synthetic", engine: "codex", executionMode: "read-only", ...extra });
  t.after(async () => { failSave = false; health = "healthy"; await scheduler.close(); await flush(); });
  return { state, relay, scheduler, enqueue, calls, events,
    setHealth: value => { health = value; }, failSave: value => { failSave = value; },
    allowDispatch: value => { dispatch = value; }, setBinding: value => { binding = value; },
    setGuard: value => { guardError = value; }, notify: () => notify, stops: () => stops };
}

test("enqueue save failure restores the rejected intent and cannot dispatch it after explicit storage recovery", async t => {
  const f = fixture(t), before = structuredClone(f.state.sessions.s);
  f.failSave(true);
  assert.throws(() => f.enqueue({ clearDraft: true, clientRequestId: "rejected-intent" }), error => error.code === "STORE_DURABILITY_FAILED");
  assert.deepEqual(f.state.sessions.s, before);
  assert.deepEqual(Object.keys(f.state.tasks), []); assert.equal(f.notify(), 0); assert.deepEqual(f.events.filter(x => x !== "health"), []);
  f.failSave(false); f.setHealth("healthy"); f.allowDispatch(true); f.scheduler.kick(); await flush();
  assert.equal(f.calls.length, 0);
  f.enqueue({ clientRequestId: "rejected-intent" }); await flush(); assert.equal(f.calls.length, 1);
});

test("storage initialization and failure block new admission and pumping until explicitly healthy", async t => {
  const f = fixture(t), accepted = f.enqueue({ clientRequestId: "accepted" });
  for (const status of ["initializing", "failed", "discarded"]) {
    f.setHealth(status); f.allowDispatch(true);
    assert.throws(() => f.enqueue({ clientRequestId: "new-" + status }), /persistence unavailable/);
    f.scheduler.kick(); await flush(); assert.equal(f.calls.length, 0);
  }
  f.setHealth("healthy"); f.scheduler.kick(); await flush();
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].extra.taskId, accepted.id);
});

test("accepted native binding is trusted, retained by client id retries and checked before dispatch", async t => {
  const f = fixture(t), accepted = f.enqueue({ clientRequestId: "stable", nativeBindingHash: "forged" });
  assert.equal(accepted.input.nativeBindingHash, "a".repeat(64));
  f.setBinding("b".repeat(64));
  const retry = f.enqueue({ clientRequestId: "stable" }); assert.equal(retry.id, accepted.id); assert.equal(retry.input.nativeBindingHash, accepted.input.nativeBindingHash);
  f.allowDispatch(true); f.scheduler.kick(); await flush();
  assert.equal(f.calls.length, 0); assert.equal(f.state.tasks[accepted.id].status, "paused");
  assert.equal(f.state.tasks[accepted.id].pausedReason, "native-binding-changed");
  const fresh = f.enqueue({ clientRequestId: "fresh" }); await flush();
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].extra[NATIVE_EXECUTION_BINDING], "b".repeat(64));
  assert.equal(f.calls[0].extra.taskId, fresh.id);
});

test("legacy queued native tasks with no accepted binding are paused instead of guessing current settings", async t => {
  const f = fixture(t), task = f.enqueue(); delete f.state.tasks[task.id].input.nativeBindingHash;
  f.allowDispatch(true); f.scheduler.kick(); await flush();
  assert.equal(f.calls.length, 0); assert.equal(f.state.tasks[task.id].pausedReason, "native-binding-unverified");
});

test("failed running-state persistence returns a durable queued task to its prior state without starting native work", async t => {
  const f = fixture(t), task = f.enqueue();
  f.failSave(true); f.allowDispatch(true); f.scheduler.kick(); await flush();
  assert.equal(f.calls.length, 0); assert.equal(f.state.tasks[task.id].status, "queued");
  assert.equal(f.state.tasks[task.id].startedAt, null); assert.ok(f.events.includes("health"));
  f.failSave(false); f.setHealth("healthy"); f.scheduler.kick(); await flush(); assert.equal(f.calls.length, 1);
});

test("running cancellation still reaches native stop when persistence is failed and reports its unconfirmed durability", async t => {
  const f = fixture(t), task = f.enqueue();
  Object.assign(f.state.tasks[task.id], { status: "running", startedAt: "2026-11-15T00:01:00.000Z" });
  f.failSave(true); f.setHealth("failed");
  const result = await f.scheduler.cancel(task.id);
  assert.equal(f.stops(), 1); assert.equal(result.status, "stopping");
  assert.deepEqual(result.durability, { persisted: false, code: "STORE_DURABILITY_FAILED" });
});

test("observing a running session does not throw away native events when its new identity cannot be persisted", async t => {
  const f = fixture(t), accepted = f.enqueue();
  Object.assign(f.state.tasks[accepted.id], { status: "running" });
  const session = f.state.sessions.s;
  session.busy = true;
  session.messages.push({ id: "observed-reply", role: "agent", taskId: accepted.id, nativeId: "synthetic-native", status: "streaming" });
  f.failSave(true); f.setHealth("failed");
  assert.doesNotThrow(() => f.scheduler.mirrorSession(session));
  const result = f.scheduler.list({ sessionId: "s" })[0];
  assert.equal(result.nativeId, "synthetic-native"); assert.equal(result.status, "running");
  assert.deepEqual(result.durability, { persisted: false, code: "STORE_DURABILITY_FAILED" });
});

test("pending revert recovery blocks both fresh submission and already queued project dispatch", async t => {
  const f = fixture(t), task = f.enqueue();
  f.setGuard(Object.assign(Error("project recovery required"), { code: "REVERT_RECOVERY_REQUIRED", statusCode: 409 }));
  assert.throws(() => f.enqueue({ clientRequestId: "blocked" }), /project recovery required/);
  f.allowDispatch(true); f.scheduler.kick(); await flush();
  assert.equal(f.calls.length, 0); assert.equal(f.state.tasks[task.id].status, "paused");
  assert.equal(f.state.tasks[task.id].pausedReason, "project-recovery-required");
});

function unavailableJournal(f) {
  let reads = 0;
  f.relay.assertRevertProjectAvailable = project => {
    if (project !== f.state.sessions.s.project) return;
    reads++;
    throw Object.assign(Error("synthetic journal temporarily unavailable"), { code: "REVERT_JOURNAL_UNAVAILABLE", statusCode: 503 });
  };
  return () => reads;
}

test("an unreadable journal backs off without holding the only slot, and wakes the FIFO without another event", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const f = fixture(t);
  f.state.settings.maxConcurrentTasks = 1;
  f.state.sessions.other = { ...f.state.sessions.s, id: "other", project: "D:/other-synthetic", messages: [] };
  const head = f.enqueue({ text: "head", priority: 1, queueTimeoutMs: 0 });
  f.enqueue({ text: "tail", queueTimeoutMs: 0 });
  f.enqueue({ sessionId: "other", text: "independent", queueTimeoutMs: 0 });
  const reads = unavailableJournal(f);
  f.allowDispatch(true); await flush();
  assert.equal(f.state.tasks[head.id].status, "queued");
  assert.deepEqual(f.calls.map(call => call.text), ["independent"]);
  for (let i = 0; i < 10; i++) { f.scheduler.kick(); await flush(); }
  assert.equal(reads(), 1);
  for (const delay of [1000, 2000, 4000, 8000, 16000, 30000]) {
    const before = reads();
    t.mock.timers.tick(delay - 1); await flush();
    assert.equal(reads(), before);
    t.mock.timers.tick(1); await flush();
    assert.equal(reads(), before + 1);
  }
  f.relay.assertRevertProjectAvailable = () => {};
  t.mock.timers.tick(30000); await flush();
  assert.deepEqual(f.calls.map(call => call.text), ["independent", "head", "tail"]);
  t.mock.timers.tick(60000); await flush();
  assert.equal(f.calls.length, 3);
});

test("a journal retry rechecks the recovery guard and does not retry a confirmed pending recovery", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const f = fixture(t), task = f.enqueue({ queueTimeoutMs: 0 });
  const guard = f.relay.assertRevertProjectAvailable;
  unavailableJournal(f); f.allowDispatch(true); await flush();
  f.relay.assertRevertProjectAvailable = guard;
  f.setGuard(Object.assign(Error("project recovery required"), { code: "REVERT_RECOVERY_REQUIRED", statusCode: 409 }));
  t.mock.timers.tick(1000); await flush();
  assert.equal(f.state.tasks[task.id].pausedReason, "project-recovery-required");
  f.setGuard(null); t.mock.timers.tick(60000); await flush();
  assert.equal(f.calls.length, 0);
});

for (const outcome of ["cancel", "timeout", "close"]) {
  test("a pending journal retry timer is cleared on " + outcome, async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const f = fixture(t), task = f.enqueue({ queueTimeoutMs: outcome === "timeout" ? 250 : 0 });
    const reads = unavailableJournal(f);
    const clear = t.mock.method(globalThis, "clearTimeout");
    f.allowDispatch(true); await flush();
    assert.equal(reads(), 1);
    const before = clear.mock.callCount();
    if (outcome === "close") await f.scheduler.close();
    if (outcome === "cancel") await f.scheduler.cancel(task.id);
    if (outcome === "timeout") t.mock.timers.tick(250);
    await flush();
    assert.ok(clear.mock.callCount() > before);
    t.mock.timers.tick(60000); await flush();
    assert.equal(reads(), 1);
    assert.equal(f.calls.length, 0);
    assert.equal(f.state.tasks[task.id].status, { cancel: "cancelled", timeout: "failed", close: "paused" }[outcome]);
  });
}

function webConfiguration(f) {
  let enabled = false;
  f.relay.modelToolConfigurationBinding = () => (enabled ? "d" : "c").repeat(64);
  f.relay.modelToolConfigurationDefaultOff = () => !enabled;
  return value => { enabled = value; };
}

test("model tool configuration is frozen by trusted enqueue and sent through a non-JSON binding", async t => {
  const f = fixture(t); webConfiguration(f);
  const task = f.enqueue({ modelToolConfigurationHash: "forged", modelToolConfigurationAcceptance: "forged" });
  assert.equal(task.input.modelToolConfigurationHash, "c".repeat(64));
  assert.equal(task.input.modelToolConfigurationAcceptance, undefined);
  f.allowDispatch(true); f.scheduler.kick(); await flush();
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].extra[MODEL_TOOL_CONFIGURATION_BINDING], "c".repeat(64));
});

test("enabling web tools cannot silently grant an already accepted network-off task new tools", async t => {
  const f = fixture(t), setWeb = webConfiguration(f);
  const task = f.enqueue({ clientRequestId: "web-frozen" }); setWeb(true);
  const retry = f.enqueue({ clientRequestId: "web-frozen" });
  assert.equal(retry.id, task.id); assert.equal(retry.input.modelToolConfigurationHash, "c".repeat(64));
  f.allowDispatch(true); f.scheduler.kick(); await flush();
  assert.equal(f.calls.length, 0); assert.equal(f.state.tasks[task.id].status, "paused");
  assert.equal(f.state.tasks[task.id].pausedReason, "model-tool-binding-changed");
});

test("legacy model-tool binding may be adopted only while trusted configuration explicitly has networking off", async t => {
  const f = fixture(t), setWeb = webConfiguration(f);
  const off = f.enqueue(); delete f.state.tasks[off.id].input.modelToolConfigurationHash;
  f.allowDispatch(true); f.scheduler.kick(); await flush();
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].extra[MODEL_TOOL_CONFIGURATION_BINDING], "c".repeat(64));
  assert.equal(f.state.tasks[off.id].input.modelToolConfigurationAcceptance, "network-default-off");
  f.allowDispatch(false); const on = f.enqueue(); delete f.state.tasks[on.id].input.modelToolConfigurationHash; setWeb(true);
  f.allowDispatch(true); f.scheduler.kick(); await flush();
  assert.equal(f.calls.length, 1); assert.equal(f.state.tasks[on.id].pausedReason, "model-tool-binding-unverified");
});
