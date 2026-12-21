"use strict";

const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { tmpDir, waitUntil } = require("./helpers");
const { createRelay: rawCreateRelay, isForbiddenNativeId } = require("../lib/relay");
const { applyAdapterEvent, textFromEvents } = require("../lib/turn-view");

const createdRelays = [];
function createRelay(opts) {
  const relay = rawCreateRelay({ artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false }, ...opts });
  createdRelays.push(relay);
  return relay;
}
after(async () => {
  while (createdRelays.length) {
    const r = createdRelays.pop();
    try { await r.close(); } catch (_) {}
  }
});

function mockCodex() {
  return {
    threadStarts: 0,
    resumes: [],
    turns: [],
    interrupted: 0,
    closed: false,
    onEvent: null,
    onApproval: null,
    async start() {},
    async initialize() {},
    async close() { this.closed = true; },
    async threadStart() {
      this.threadStarts += 1;
      return { thread: { id: "thr_real" } };
    },
    async threadResume(p) {
      this.resumes.push(p);
    },
    async runTurn(p) {
      this.turns.push(p);
      if (this.play) await this.play(this);
      return {
        status: "completed",
        text: this.turnText || "ok",
        completed: { status: "completed" },
        turnId: "u1",
      };
    },
    async turnInterrupt() {
      this.interrupted += 1;
    },
  };
}

test("native id is reused and resume never creates a new thread", async () => {
  const dataDir = tmpDir("id");
  const first = mockCodex();
  const relay = createRelay({
    dataDir,
    resolveEngines: () => [],
    createCodex: (opts) => {
      first.onEvent = opts.onEvent;
      first.onApproval = opts.onApproval;
      return first;
    },
  });
  const session = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex" });
  await relay.send(session.id, "hello");
  assert.equal(first.threadStarts, 1);
  assert.equal(relay.getSession(session.id).nativeId, "thr_real");
  assert.equal(first.resumes.length, 0);
  await relay.send(session.id, "again");
  assert.equal(first.threadStarts, 1);
  assert.equal(first.turns.length, 2);
  assert.equal(first.turns[1].threadId, "thr_real");
  await relay.close();

  const second = mockCodex();
  second.threadStart = async () => {
    second.threadStarts += 1;
    throw new Error("should not start a new native session");
  };
  const relay2 = createRelay({
    dataDir,
    resolveEngines: () => [],
    createCodex: (opts) => {
      second.onEvent = opts.onEvent;
      second.onApproval = opts.onApproval;
      return second;
    },
  });
  const loaded = relay2.getSession(session.id);
  assert.equal(loaded.nativeId, "thr_real");
  await relay2.send(session.id, "after-refresh");
  assert.equal(second.threadStarts, 0);
  assert.equal(second.resumes.length, 1);
  assert.equal(second.resumes[0].threadId, "thr_real");
  assert.equal(second.turns[0].threadId, "thr_real");
});

test("failed first turn still keeps native id and does not start another", async () => {
  const dataDir = tmpDir("fail-id");
  const adapter = mockCodex();
  adapter.runTurn = async () => {
    adapter.turns.push("fail");
    return { status: "failed", failed: true, completed: { status: "failed", error: { message: "model needs newer CLI" } }, text: "", turnId: "u1" };
  };
  const relay = createRelay({
    dataDir,
    createCodex: (opts) => {
      adapter.onEvent = opts.onEvent;
      adapter.onApproval = opts.onApproval;
      return adapter;
    },
  });
  const session = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex" });
  await relay.send(session.id, "hi");
  const after = relay.getSession(session.id);
  assert.equal(after.nativeId, "thr_real");
  assert.equal(after.messages[1].status, "failed");
  assert.match(after.messages[1].error, /newer CLI/);
  adapter.runTurn = async (p) => {
    adapter.turns.push(p);
    return { status: "completed", completed: { status: "completed" }, text: "ok", turnId: "u2" };
  };
  await relay.send(session.id, "again");
  assert.equal(adapter.threadStarts, 1);
});

test("resume failure does not create a new native session", async () => {
  const dataDir = tmpDir("resume-fail");
  const adapter = mockCodex();
  const relay = createRelay({
    dataDir,
    createCodex: (opts) => {
      adapter.onEvent = opts.onEvent;
      adapter.onApproval = opts.onApproval;
      return adapter;
    },
  });
  const session = relay.createSession({
    project: path.join(dataDir, "proj"),
    engine: "codex",
    nativeId: "thr_existing",
  });
  adapter.threadResume = async () => {
    throw new Error("thread not found");
  };
  adapter.threadStart = async () => {
    adapter.threadStarts += 1;
    return { thread: { id: "thr_secret" } };
  };
  await relay.send(session.id, "hello");
  const after = relay.getSession(session.id);
  assert.equal(after.nativeId, "thr_existing");
  assert.equal(adapter.threadStarts, 0);
  assert.equal(after.messages[1].status, "failed");
  assert.match(after.messages[1].error, /thr_existing/);
});

test("streaming uses notifications only and final text does not stack deltas", () => {
  const events = [];
  applyAdapterEvent(events, { type: "rpc_in", message: { method: "item/agentMessage/delta", params: { itemId: "i", delta: "X", threadId: "t", turnId: "u" } } });
  applyAdapterEvent(events, { type: "notification", method: "item/agentMessage/delta", params: { itemId: "i", delta: "A", threadId: "t", turnId: "u" } });
  applyAdapterEvent(events, { type: "notification", method: "item/agentMessage/delta", params: { itemId: "i", delta: "B", threadId: "t", turnId: "u" } });
  applyAdapterEvent(events, { type: "notification", method: "item/completed", params: { item: { id: "i", type: "agentMessage", text: "AB" }, threadId: "t", turnId: "u" } });
  const text = textFromEvents("codex", events, { threadId: "t", turnId: "u" });
  assert.equal(text, "AB");
});

test("relay send assembles AB not XAB or ABAB", async () => {
  const dataDir = tmpDir("stream");
  const adapter = mockCodex();
  adapter.play = async (self) => {
    self.onEvent({ type: "rpc_in", message: { method: "item/agentMessage/delta", params: { itemId: "i", delta: "X", threadId: "thr_real", turnId: "u1" } } });
    self.onEvent({ type: "notification", method: "item/agentMessage/delta", params: { itemId: "i", delta: "A", threadId: "thr_real", turnId: "u1" } });
    self.onEvent({ type: "notification", method: "item/agentMessage/delta", params: { itemId: "i", delta: "B", threadId: "thr_real", turnId: "u1" } });
    self.onEvent({ type: "notification", method: "item/completed", params: { item: { id: "i", type: "agentMessage", text: "AB" }, threadId: "thr_real", turnId: "u1" } });
  };
  const relay = createRelay({
    dataDir,
    createCodex: (opts) => {
      adapter.onEvent = opts.onEvent;
      adapter.onApproval = opts.onApproval;
      return adapter;
    },
  });
  const session = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex" });
  await relay.send(session.id, "hi");
  assert.equal(relay.getSession(session.id).messages[1].text, "AB");
});

test("no-model-calls blocks send and latest is rejected", async () => {
  const relay = createRelay({ dataDir: tmpDir("nomodel"), noModelCalls: true, createCodex: () => mockCodex() });
  const session = relay.createSession({ project: path.join(relay.store.dataDir, "p"), engine: "codex" });
  await assert.rejects(() => relay.send(session.id, "hi"), /no-model-calls/);
  assert.equal(isForbiddenNativeId("latest"), true);
  assert.throws(() => relay.createSession({ project: path.join(relay.store.dataDir, "p"), engine: "codex", nativeId: "latest" }), /latest/);
});

test("second send while busy is rejected", async () => {
  const dataDir = tmpDir("busy");
  const adapter = mockCodex();
  let release;
  adapter.play = () => new Promise((r) => { release = r; });
  const relay = createRelay({
    dataDir,
    createCodex: (opts) => {
      adapter.onEvent = opts.onEvent;
      adapter.onApproval = opts.onApproval;
      return adapter;
    },
  });
  const session = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex" });
  const first = relay.send(session.id, "one");
  await waitUntil(() => typeof release === "function");
  await assert.rejects(() => relay.send(session.id, "two"), /进行中/);
  release();
  await first;
});

test("job is occupied before initialize so a second send cannot start another native task", async () => {
  const dataDir = tmpDir("init-job");
  let created = 0;
  let releaseInit;
  const adapter = mockCodex();
  adapter.initialize = () => new Promise((r) => { releaseInit = r; });
  const relay = createRelay({
    dataDir,
    createCodex: (opts) => {
      created += 1;
      adapter.onEvent = opts.onEvent;
      adapter.onApproval = opts.onApproval;
      return adapter;
    },
  });
  relay.patchSettings({ maxConcurrentTasks: 1, maxConcurrentPerEngine: 1 });
  const a = relay.createSession({ project: path.join(dataDir, "a"), engine: "codex" });
  const b = relay.createSession({ project: path.join(dataDir, "b"), engine: "codex" });
  const first = relay.send(a.id, "one");
  await waitUntil(() => Boolean(relay.job) && created === 1);
  const jobA = relay.job;
  await assert.rejects(() => relay.send(b.id, "two"), /进行中/);
  assert.equal(created, 1);
  assert.equal(relay.job, jobA);
  releaseInit();
  await first;
  assert.equal(relay.job, null);
  assert.equal(adapter.threadStarts, 1);
});

test("stop during initialize is accepted and does not start a native turn", async () => {
  const dataDir = tmpDir("stop-init");
  let releaseInit;
  const adapter = mockCodex();
  adapter.initialize = () => new Promise((r) => { releaseInit = r; });
  adapter.runTurn = async () => {
    throw new Error("should not run turn after stop");
  };
  const relay = createRelay({
    dataDir,
    createCodex: (opts) => {
      adapter.onEvent = opts.onEvent;
      adapter.onApproval = opts.onApproval;
      return adapter;
    },
  });
  const session = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex" });
  const sendP = relay.send(session.id, "hi");
  await waitUntil(() => typeof releaseInit === "function");
  await relay.stop(session.id);
  releaseInit();
  await sendP;
  assert.equal(adapter.threadStarts, 0);
  assert.equal(adapter.turns.length, 0);
  assert.equal(relay.getSession(session.id).messages[1].status, "interrupted");
  assert.equal(relay.getSession(session.id).busy, false);
});

test("turn without explicit success status is failed", async () => {
  const dataDir = tmpDir("no-term");
  const adapter = mockCodex();
  adapter.runTurn = async () => ({ completed: { id: "x" }, failed: false, text: "hi", turnId: "u1" });
  const relay = createRelay({
    dataDir,
    createCodex: (opts) => {
      adapter.onEvent = opts.onEvent;
      adapter.onApproval = opts.onApproval;
      return adapter;
    },
  });
  const session = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex" });
  await relay.send(session.id, "hi");
  const msg = relay.getSession(session.id).messages[1];
  assert.equal(msg.status, "failed");
  assert.match(msg.error, /明确终态/);
});

test("approval from another native thread is declined without becoming pending", async () => {
  const dataDir = tmpDir("mismatch");
  const adapter = mockCodex();
  let decision = null;
  adapter.play = async (self) => {
    decision = await self.onApproval({
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thr_other", turnId: "u1", itemId: "c1", command: "ls" },
      id: 9,
    });
  };
  const relay = createRelay({
    dataDir,
    createCodex: (opts) => {
      adapter.onEvent = opts.onEvent;
      adapter.onApproval = opts.onApproval;
      return adapter;
    },
  });
  const session = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex" });
  await relay.send(session.id, "hi");
  assert.equal(decision, "decline");
  const approvals = relay.getSession(session.id).messages[1].approvals || [];
  assert.equal(approvals.filter((a) => a.status === "pending").length, 0);
});
