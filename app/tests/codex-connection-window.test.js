"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { tmpDir, waitUntil } = require("./helpers");
const { createRelay } = require("../lib/relay");
const { CodexAppServerAdapter } = require("../../probes/adapters/codex-app-server");
const { LIVE_LIMITS } = require("../../probes/lib/constants");

// All transport operations are local fakes. The selected gate remains pending
// even after close(), so a late result cannot mask a stuck connection.
async function fixture(t, gate, codexConnectTimeoutMs = 200, warm = false, delays = {}) {
  const dataDir = tmpDir("codex-connect");
  let release, notify;
  const hold = new Promise(resolve => { release = resolve; });
  const calls = [], interrupts = [], timeouts = {};
  async function step(name) {
    calls.push(name);
    if (delays[name]) await delay(delays[name]);
    if (gate === name) await hold;
  }
  const adapter = {
    async start() { await step("start"); },
    async initialize(ms) { timeouts.initialize = ms; await step("initialize"); },
    async threadStart(_, ms) { timeouts.start = ms; await step("threadStart"); return { thread: { id: "thr_test" } }; },
    async threadResume({ threadId }, ms) { timeouts.resume = ms; await step("threadResume"); return { thread: { id: threadId } }; },
    async runTurn() {
      await step("runTurn");
      const status = interrupts.length ? "interrupted" : "completed";
      return { status, completed: { id: "turn_test", status }, turnId: "turn_test", text: "ok" };
    },
    async turnInterrupt(params) { interrupts.push(params); },
    async close() { calls.push("close"); },
  };
  if (delays.threadRead) adapter.threadRead = async (_, ms) => {
    timeouts.read = ms;
    await step("threadRead");
    throw Object.assign(new Error("unsupported"), { code: -32601 });
  };
  const relay = createRelay({
    dataDir, codexConnectTimeoutMs, resolveEngines: () => [],
    ...(gate === "proxy" ? { resolveProxyFingerprint: () => step("proxy") } : {}),
    schedules: { timer: false }, artifactTimer: false, projectMenu: { timer: false },
    async createCodex(options) {
      notify = options.onEvent;
      await step("factory");
      return adapter;
    },
  });
  relay.store.state.settings.autoCollectArtifacts = false;
  if (gate === "webBridge") {
    const host = relay.webToolsMcpHost;
    relay.webToolsMcpHost = { ...host, forRuntime: () => ({
      async integration() { await step("webBridge"); return { codex: {} }; },
      async close() { calls.push("bridgeClose"); },
    }) };
  }
  const s = relay.createSession({
    engine: "codex", project: path.join(dataDir, "project"),
    ...(gate === "threadResume" && !warm ? { nativeId: "thr_saved" } : {}),
  });
  let sending;
  t.after(async () => {
    release();
    try { await sending; } finally { await relay.close(); }
  });
  if (warm) {
    await relay.send(s.id, "seed warm runtime");
    assert.equal(s.messages.at(-1).status, "completed");
    assert.equal(relay.runtimes.get(s.id)?.adapter, adapter);
    s.unverifiedRestartRecovery = { engine: "codex", nativeId: s.nativeId, turnId: "turn_prior", reason: "service_restarted" };
    calls.length = 0;
  }
  sending = relay.send(s.id, "synthetic request");
  await waitUntil(() => calls.includes(gate), 3000);
  const started = (threadId = "thr_test", turnId = "turn_test", extra = {}) =>
    notify({ type: "notification", method: "turn/started", params: { threadId, turn: { id: turnId }, ...extra } });
  async function settled() {
    await waitUntil(() => !relay.getJob(s.id) && !relay.isSessionPreparing(s.id), 2000);
    await sending;
    assert.equal(s.busy, false);
    assert.notEqual(s.stopState, "unconfirmed");
    return s.messages.at(-1);
  }
  return { relay, s, calls, interrupts, timeouts, release, started, settled };
}

test("Codex thread/resume forwards its default and explicitly bounded RPC timeout", async () => {
  const adapter = new CodexAppServerAdapter({ env: {} });
  const calls = [];
  adapter.client = { request: async (method, params, ms) => {
    calls.push([method, ms]);
    return { thread: { id: params.threadId } };
  } };
  await adapter.threadResume({ threadId: "thr_synthetic" });
  await adapter.threadResume({ threadId: "thr_synthetic" }, 4321);
  assert.deepEqual(calls, [["thread/resume", 180_000], ["thread/resume", 4321]]);
});

for (const warm of [false, true]) {
  test(`Codex ${warm ? "warm fallback" : "cold resume"} uses a separate 180s window after the 90s connection`, async t => {
    const at = performance.now();
    const f = await fixture(t, "threadResume", null, warm, warm ? { threadRead: 25 } : {});
    const elapsed = Math.ceil(performance.now() - at);
    const { initialize, start, read, resume } = f.timeouts;
    assert.ok(initialize >= 90_000 - elapsed && initialize <= 90_000);
    assert.ok(resume >= LIVE_LIMITS.resumeTimeoutMs - elapsed && resume <= LIVE_LIMITS.resumeTimeoutMs);
    if (warm) {
      assert.ok(start >= 90_000 - elapsed && start <= 90_000);
      assert.ok(read <= LIVE_LIMITS.resumeTimeoutMs && read > resume, "the read and fallback share a deadline");
    }
    f.release();
    const msg = await f.settled();
    assert.equal(msg.status, "completed", msg.error);
    assert.equal(f.calls.filter(name => name === "runTurn").length, 1);
  });
}

test("Codex factory timeout frees the session and closes a late adapter without dispatch", async t => {
  const f = await fixture(t, "factory");
  const msg = await f.settled();
  assert.equal(msg.status, "failed");
  assert.match(msg.error, /超时|timed? ?out|timeout/i);
  f.release();
  await waitUntil(() => f.calls.includes("close"));
  assert.deepEqual(f.calls, ["factory", "close"]);
  assert.equal(f.relay.runtimes.has(f.s.id), false);
});

test("stopping during connection settings lookup cannot trigger a late Codex launch", async t => {
  const f = await fixture(t, "proxy", 30000);
  await f.relay.stop(f.s.id);
  assert.equal((await f.settled()).status, "interrupted");
  f.release();
  await delay(10);
  assert.deepEqual(f.calls, ["proxy"]);
});

test("stopping a hung Codex initialize releases the job before the handshake deadline", async t => {
  const f = await fixture(t, "initialize", 30000);
  await waitUntil(() => f.s.messages.at(-1).preparationPhase === "连接 Codex", 2000);
  await f.relay.stop(f.s.id);
  assert.equal((await f.settled()).status, "interrupted");
  assert.equal(f.s.messages.at(-1).preparationPhase, undefined);
  f.release();
  await delay(10);
  assert.deepEqual(f.calls, ["factory", "start", "initialize", "close"]);
  assert.deepEqual(f.interrupts, []);
});

for (const method of ["threadStart", "threadResume"]) {
  test(`slow Codex initialize still leaves a full window for ${method} and one dispatch`, async t => {
    const f = await fixture(t, method, 500, false, { initialize: 310, [method]: 310 });
    f.release();
    const msg = await f.settled();
    assert.equal(msg.status, "completed", msg.error);
    assert.deepEqual(f.calls, ["factory", "start", "initialize", method, "runTurn"]);
  });
}

test("a stalled web bridge cannot roll over into the Codex thread window", async t => {
  const f = await fixture(t, "webBridge");
  await delay(275);
  f.release();
  const msg = await f.settled();
  assert.equal(msg.status, "failed");
  assert.equal(msg.deliveryState, "not_delivered");
  assert.match(msg.error, /联网工具超时/);
  assert.equal(f.calls.filter(call => call === "bridgeClose").length, 1);
  assert.ok(!f.calls.includes("threadStart"));
});

test("a late Codex thread/start cannot bind a thread or dispatch after timeout", async t => {
  const f = await fixture(t, "threadStart");
  const msg = await f.settled();
  assert.equal(msg.status, "failed");
  assert.equal(msg.deliveryState, "not_delivered");
  assert.match(msg.error, /创建 Codex 会话超时/);
  f.release();
  await delay(10);
  assert.ok(!f.s.nativeId);
  assert.deepEqual(f.calls, ["factory", "start", "initialize", "threadStart", "close"]);
});

test("Codex resume timeout preserves the original thread and cannot start a replacement", async t => {
  const f = await fixture(t, "threadResume");
  assert.ok(f.timeouts.resume > 0 && f.timeouts.resume <= 200);
  const msg = await f.settled();
  assert.equal(msg.status, "failed");
  assert.match(msg.error, /超时|timed? ?out|timeout/i);
  f.release();
  await delay(10);
  assert.equal(f.s.nativeId, "thr_saved");
  assert.deepEqual(f.calls, ["factory", "start", "initialize", "threadResume", "close"]);
});

for (const stop of [false, true]) {
  test(`warm Codex recovery interrupted by ${stop ? "stop" : "timeout"} never interrupts the prior native turn`, async t => {
    const f = await fixture(t, "threadResume", stop ? 30000 : 200, true);
    if (stop) await f.relay.stop(f.s.id);
    const msg = await f.settled();
    assert.equal(msg.status, stop ? "interrupted" : "failed");
    f.release();
    await delay(10);
    assert.deepEqual(f.interrupts, []);
    assert.deepEqual(f.calls, ["threadResume", "close"]);
    assert.equal(f.s.unverifiedRestartRecovery?.turnId, "turn_prior");
    assert.equal(f.relay.runtimes.has(f.s.id), false);
  });
}

test("stop before Codex turn acknowledgement interrupts the matching turn exactly once", async t => {
  const f = await fixture(t, "runTurn");
  await f.relay.stop(f.s.id);
  assert.deepEqual(f.interrupts, []);
  f.started("other", "other_turn");
  f.started(null, "missing_thread");
  f.started("thr_test", "old", { attemptId: "other_attempt" });
  f.started("thr_test", "unconfirmed", { nativeStartUnconfirmed: true });
  assert.deepEqual(f.interrupts, []);
  f.started();
  f.started();
  await waitUntil(() => f.interrupts.length);
  f.release();
  assert.equal((await f.settled()).status, "interrupted");
  assert.deepEqual(f.interrupts, [{ threadId: "thr_test", turnId: "turn_test" }]);
});

test("completion without turn/started drains a pending stop and late events cannot revive it", async t => {
  const f = await fixture(t, "runTurn");
  const job = f.relay.getJob(f.s.id);
  await f.relay.stop(f.s.id);
  f.release();
  await f.settled();
  f.started();
  await waitUntil(() => !job.stopPromise);
  assert.deepEqual(f.interrupts, []);
});

test("the connection deadline does not cap a submitted Codex turn", async t => {
  const f = await fixture(t, "runTurn");
  f.started();
  await delay(275);
  assert.equal(f.s.busy, true);
  assert.deepEqual(f.interrupts, []);
  assert.ok(!f.calls.includes("close"));
  f.release();
  assert.equal((await f.settled()).status, "completed");
});
