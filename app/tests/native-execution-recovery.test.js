"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createRelay } = require("../lib/relay");
const { migrateState } = require("../lib/store");
const { tmpDir } = require("./helpers");

// All engines are synthetic. No server, native child, auth or model is opened.
function fixture(t, runTurn) {
  let emit, calls = 0, closes = 0;
  const relay = createRelay({ dataDir: tmpDir("native-unconfirmed"), schedules: { timer: false },
    now: () => new Date("2026-10-31T00:00:00.000Z"), createCodex(opts) {
      emit = opts.onEvent;
      return { async start() {}, async initialize() {}, async threadStart() { return { thread: { id: "native-exact" } }; },
        async threadResume(p) { return { thread: { id: p.threadId } }; }, async close() { closes++; },
        async turnInterrupt() {}, async runTurn(p) { calls++; return runTurn(p, emit, calls); } };
    } });
  relay.store.state.settings.autoCollectArtifacts = false;
  const session = relay.createSession({ engine: "codex", project: path.join(relay.store.dataDir, "fixture-project") });
  t.after(() => relay.close());
  return { relay, session, emit: e => emit(e), calls: () => calls, closes: () => closes };
}
const started = (id, attemptId) => ({ type: "notification", method: "turn/started", params: { threadId: "native-exact", turn: { id }, ...(attemptId ? { attemptId } : {}) } });
const ended = (id, status = "interrupted") => ({ type: "notification", method: "turn/completed", params: { threadId: "native-exact", turn: { id, status } } });
const timeout = () => ({ failed: true, waitError: "synthetic deadline", executionEnded: null,
  errorInfo: { category: "timeout", httpStatus: null, retryable: null, retryAt: null, attempts: null, executionEnded: null } });

test("native timeout quarantines the original runtime, blocks replay, and releases only exact terminal", async t => {
  let writes = 0;
  const f = fixture(t, (_p, emit) => { writes++; emit(started("turn-1")); return timeout(); });
  await f.relay.send(f.session.id, "synthetic write once");
  const msg = f.session.messages.at(-1);
  assert.equal(f.session.busy, true);
  assert.equal(f.session.stopState, "unconfirmed");
  assert.equal(msg.executionEnded, null);
  assert.equal(msg.errorInfo.category, "timeout");
  assert.equal(msg.nativeRun.attemptId, msg.id);
  assert.equal(msg.nativeRun.turnId, "turn-1");
  await assert.rejects(f.relay.send(f.session.id, "repeat"), /待核对/);
  await f.relay.reapIdleRuntimes();
  assert.equal(f.closes(), 0);
  assert.equal(writes, 1);
  f.emit(ended("wrong-turn"));
  assert.equal(f.session.busy, true);
  f.emit(ended("turn-1"));
  assert.equal(f.session.busy, false);
  assert.equal(f.session.stopState, null);
  assert.equal(msg.status, "interrupted");
  assert.equal(msg.executionEnded, true);
  assert.equal(f.relay.getJob(f.session.id), null);
});

test("terminal observed before timeout result is reconciled by exact original IDs", async t => {
  const f = fixture(t, (_p, emit) => { emit(started("race-turn")); emit(ended("race-turn")); return timeout(); });
  await f.relay.send(f.session.id, "fixture");
  assert.equal(f.session.busy, false);
  assert.equal(f.session.messages.at(-1).status, "interrupted");
  assert.equal(f.session.messages.at(-1).executionEnded, true);
});

test("start deadline can reconcile terminal arriving before its delayed exact turn binding", async t => {
  const f = fixture(t, () => timeout());
  await f.relay.send(f.session.id, "fixture");
  const msg = f.session.messages.at(-1);
  f.emit(ended("late-bound"));
  assert.equal(f.session.busy, true);
  f.emit(started("late-bound", "wrong-attempt"));
  assert.equal(f.session.busy, true);
  f.emit(started("late-bound", msg.id));
  assert.equal(f.session.busy, false);
  assert.equal(msg.executionEnded, true);
});

test("late old terminal cannot end or mutate a newer attempt", async t => {
  let resolveNext;
  const f = fixture(t, (_p, emit, calls) => {
    emit(started(`turn-${calls}`));
    if (calls === 1) return timeout();
    return new Promise(resolve => { resolveNext = resolve; });
  });
  await f.relay.send(f.session.id, "first");
  f.emit(ended("turn-1"));
  const next = f.relay.send(f.session.id, "second");
  // Flush only the isolated async setup; no wall-clock waits.
  for (let i = 0; i < 30 && !resolveNext; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof resolveNext, "function");
  const newMsg = f.session.messages.at(-1);
  f.emit(ended("turn-1", "completed"));
  assert.equal(f.session.busy, true);
  assert.equal(newMsg.status, "streaming");
  assert.equal(newMsg.turnId, "turn-2");
  resolveNext({ completed: { status: "completed" }, status: "completed", text: "fresh", executionEnded: true });
  await next;
  assert.equal(newMsg.status, "completed");
  assert.equal(f.calls(), 2);
});

test("late terminal during artifact cleanup retains reservation until original finally finishes", async t => {
  let releaseCleanup, enteredCleanup;
  const entered = new Promise(resolve => { enteredCleanup = resolve; });
  const f = fixture(t, (_p, emit) => { emit(started("artifact-race")); return timeout(); });
  f.relay.store.state.settings.autoCollectArtifacts = true;
  f.relay.beforeTurn = async () => ({});
  f.relay.afterTurn = async () => { enteredCleanup(); await new Promise(resolve => { releaseCleanup = resolve; }); };
  const original = f.relay.send(f.session.id, "fixture");
  await entered;
  f.emit(ended("artifact-race"));
  assert.equal(f.session.busy, true);
  assert.ok(f.relay.getJob(f.session.id));
  await assert.rejects(f.relay.send(f.session.id, "overlap"), /已有任务|待核对/);
  releaseCleanup(); await original;
  assert.equal(f.session.busy, false);
  assert.equal(f.session.stopState, null);
  assert.equal(f.calls(), 1);
});

test("abrupt restart settles mid-turn session as cleanly interrupted without sticking in unconfirmed lock", () => {
  const state = migrateState({ sessions: { s: { id: "s", busy: true, engine: "codex", nativeId: "exact-native",
    nativeIds: { codex: "exact-native" }, updatedAt: "2026-11-22T15:28:00.000Z",
    messages: [{ id: "a", role: "agent", status: "streaming", turnId: "exact-turn", startedAt: "2026-11-22T15:27:00.000Z" }] } } },
    { now: () => "2026-11-23T00:36:00.000Z" });
  const session = state.sessions.s;
  assert.equal(session.busy, false);
  assert.equal(session.stopState, null);
  assert.equal(session.stopError, null);
  assert.equal(session.messages[0].status, "interrupted");
  assert.equal(session.messages[0].executionEnded, true);
  assert.equal(session.messages[0].turnId, "exact-turn");
  assert.equal(session.messages[0].finishedAt, "2026-11-22T15:28:00.000Z", "restart uses pre-crash timestamp instead of overnight wall clock");
  assert.equal(migrateState(state, { now: () => "2026-11-23T00:36:00.000Z" }).sessions.s.stopState, null);
});

test("restart also clears any legacy persisted stopping/unconfirmed lock so conversation can resume", () => {
  const state = migrateState({ sessions: { s: { id: "s", busy: false, stopState: "stopping", engine: "codex",
    nativeId: "exact-native", messages: [{ id: "a", role: "agent", status: "failed", executionEnded: null }] } } });
  assert.equal(state.sessions.s.stopState, null);
  assert.equal(state.sessions.s.stopError, null);
  assert.equal(state.sessions.s.messages[0].executionEnded, true);
});

for (const engine of ["codex", "grok"]) test(`${engine} mismatched native restore ID fails before any prompt or latest fallback`, async t => {
  let turns = 0;
  const adapter = { async start() {}, async initialize() {}, async close() {},
    async threadResume() { return { thread: { id: "foreign-native" } }; },
    async sessionLoad() { return { sessionId: "foreign-native" }; },
    async runTurn() { turns++; }, async sessionPrompt() { turns++; } };
  const relay = createRelay({ dataDir: tmpDir("native-resume-id-mismatch"), schedules: { timer: false },
    createCodex: () => adapter, createGrok: () => adapter });
  t.after(() => relay.close());
  relay.store.state.settings.autoCollectArtifacts = false;
  const session = relay.createSession({ engine, project: path.join(relay.store.dataDir, "project") });
  session.nativeId = "requested-native";
  session.nativeIds = { [engine]: "requested-native" };
  await relay.send(session.id, "fixture");
  assert.equal(turns, 0);
  assert.equal(session.nativeIds[engine], "requested-native");
  assert.equal(session.messages.at(-1).status, "failed");
  assert.match(session.messages.at(-1).error, /ID.*不一致/);
  assert.equal(session.messages.at(-1).executionEnded, true);
});
