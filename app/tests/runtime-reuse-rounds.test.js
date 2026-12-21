"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRelay } = require("../lib/relay");
const { createMemoryVault } = require("../lib/model-sources");
const { waitUntil } = require("./helpers");

// The fake transports deliberately distinguish native defaults from a user
// override. A second turn must still carry explicit choices over the wire.
const defaults = { model: "fixture-model", effort: "high" };
function fixture(t, engine) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-warm-rounds-"));
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  const calls = { starts: 0, closes: 0, resumes: [], turns: [] };
  function create() {
    return {
      client: { closed: false }, antigravityTransport: "native-acp",
      async start() { calls.starts++; },
      async initialize() { return {}; },
      async close() { calls.closes++; this.client.closed = true; return { exited: true, cleanupVerified: true }; },
      async threadStart() {
        this.currentThreadId = this._threadModelId = "native-" + calls.starts;
        this.currentModel = defaults.model;
        this.currentEffort = defaults.effort;
        return { thread: { id: this.currentThreadId } };
      },
      async threadResume({ threadId }) {
        calls.resumes.push(threadId);
        this.currentThreadId = this._threadModelId = threadId;
        return { thread: { id: threadId } };
      },
      async runTurn({ threadId, model, effort }) {
        calls.turns.push({ threadId, model, effort });
        return { status: "completed", completed: { status: "completed" }, text: "ok", turnId: "t-" + calls.turns.length };
      },
      async sessionNew() { this.sessionId = "native-" + calls.starts; return { sessionId: this.sessionId }; },
      async sessionLoad({ sessionId }) { calls.resumes.push(sessionId); this.sessionId = sessionId; return { sessionId }; },
      async sessionPrompt() { calls.turns.push(this.sessionId); return { stopReason: "end_turn", executionEnded: true, text: "ok" }; },
    };
  }
  const relay = createRelay({
    dataDir: path.join(root, "data"), libraryHome: root, integrationEnv: {}, skillRoots: [], mcpSources: [],
    nativeHistory: { home: root, roots: { codex: [], antigravity: [] } }, modelSourceVault: createMemoryVault(),
    resolveEngines: () => [], resolveProxyFingerprint: () => "fixture-proxy",
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    createCodex: create, createGrok: create,
  });
  t.after(async () => {
    await relay.close();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  relay.store.state.settings.autoCollectArtifacts = false;
  relay.store.state.connections.antigravity = {
    id: "antigravity", protocol: "acp", command: path.join(root, "agy.exe"), args: ["acp"], enabled: true,
  };
  const session = relay.createSession({ project, engine, executionMode: "full" });
  return { relay, session, calls };
}

test("Codex explicitly selecting the current thread's confirmed defaults preserves its warm process", async t => {
  const { relay, session, calls } = fixture(t, "codex");
  await relay.send(session.id, "initial", { model: null, effort: null });
  const threadId = session.nativeId;
  await relay.send(session.id, "pin defaults", defaults);
  await relay.send(session.id, "follow up", defaults);
  assert.equal(calls.starts, 1);
  assert.equal(calls.closes, 0);
  assert.deepEqual(calls.resumes, []);
  assert.deepEqual(calls.turns.slice(1), [{ threadId, ...defaults }, { threadId, ...defaults }]);
});

test("Codex ignores model evidence from a different thread and rechecks mode changes", async t => {
  const { relay, session, calls } = fixture(t, "codex");
  await relay.send(session.id, "initial", { model: null, effort: null });
  const threadId = session.nativeId;
  relay.runtimes.get(session.id).adapter._threadModelId = "other-thread";
  await relay.send(session.id, "pin defaults", defaults);
  await relay.send(session.id, "change mode", { ...defaults, executionMode: "project" });
  assert.equal(calls.starts, 3);
  assert.deepEqual(calls.resumes, [threadId, threadId]);
});

test("a different Codex model and a changed proxy still replace the transport", async t => {
  const { relay, session, calls } = fixture(t, "codex");
  await relay.send(session.id, "initial", { model: null, effort: null });
  const threadId = session.nativeId;
  await relay.send(session.id, "pin different model", { model: "different-model", effort: defaults.effort });
  relay._resolveProxyFingerprint = () => "new-proxy";
  await relay.send(session.id, "same selection, new proxy");
  assert.equal(calls.starts, 3);
  assert.deepEqual(calls.resumes, [threadId, threadId]);
});

test("slow warm Antigravity validation does not advertise a new connection", async t => {
  const { relay, session, calls } = fixture(t, "antigravity");
  await relay.send(session.id, "initial");
  let release;
  relay._resolveProxyFingerprint = () => new Promise(resolve => { release = resolve; });
  const sent = relay.send(session.id, "follow up");
  try {
    await waitUntil(() => release && session.messages.at(-1)?.preparationPhase, 2500);
    assert.equal(session.messages.at(-1).preparationPhase, "检查连接设置");
  } finally {
    release?.("fixture-proxy");
    await sent;
  }
  assert.equal(calls.starts, 1);
  assert.deepEqual(calls.resumes, []);
  assert.deepEqual(calls.turns, [session.nativeId, session.nativeId]);
});

test("a foreground Antigravity turn overtaking an async prewarm check cannot leave a duplicate process", async t => {
  const { relay, session, calls } = fixture(t, "antigravity");
  let release, first = true;
  relay._resolveProxyFingerprint = () => {
    if (!first) return "fixture-proxy";
    first = false;
    return new Promise(resolve => { release = resolve; });
  };
  const warming = relay.prewarmRuntime({ sessionId: session.id, executionMode: "full" });
  await waitUntil(() => release);
  await relay.send(session.id, "first");
  release("fixture-proxy");
  assert.equal((await warming).status, "already_warm");
  await relay.send(session.id, "second");
  assert.equal(calls.starts, 1);
  assert.equal(calls.turns.length, 2);
});

for (const engine of ["codex", "antigravity"]) {
  test(engine + " overlaps a warm connection check with exactly one baseline, waiting for both", async t => {
    const { relay, session, calls } = fixture(t, engine);
    await relay.send(session.id, "initial");
    relay.store.state.settings.autoCollectArtifacts = true;
    let releaseProxy, releaseBaseline, scans = 0, used;
    const baseline = { baselineToken: "warm" };
    const pending = new Promise(resolve => { releaseBaseline = resolve; });
    relay._resolveProxyFingerprint = () => new Promise(resolve => { releaseProxy = resolve; });
    relay.beforeTurn = () => { scans++; return pending; };
    relay.afterTurn = async (_session, _agent, _extra, result) => { used = result; };
    const sent = relay.send(session.id, "warm");
    try {
      await waitUntil(() => releaseProxy && scans, 2000);
      releaseProxy("fixture-proxy");
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(calls.turns.length, 1);
    } finally {
      releaseProxy?.("fixture-proxy");
      releaseBaseline?.(baseline);
      await sent;
    }
    assert.equal(used, baseline);
    assert.equal(scans, 1);
    assert.equal(calls.starts, 1);
    assert.equal(calls.turns.length, 2);
  });
}

test("stopping a warm check discards its pending baseline and never dispatches that turn", async t => {
  const { relay, session, calls } = fixture(t, "codex");
  await relay.send(session.id, "initial");
  relay.store.state.settings.autoCollectArtifacts = true;
  let releaseProxy, releaseBaseline, scanning;
  const discarded = [];
  const baseline = { baselineToken: "cancelled" };
  const pending = new Promise(resolve => { releaseBaseline = resolve; });
  relay._resolveProxyFingerprint = () => new Promise(resolve => { releaseProxy = resolve; });
  relay.beforeTurn = () => { scanning = true; return pending; };
  relay.discardBeforeTurn = (_session, _agent, result) => { discarded.push(result); };
  const sent = relay.send(session.id, "cancel");
  try {
    await waitUntil(() => releaseProxy && scanning, 2000);
    await relay.stop(session.id);
  } finally {
    releaseProxy?.("fixture-proxy");
    releaseBaseline?.(baseline);
    await sent;
  }
  assert.deepEqual(discarded, [baseline]);
  assert.equal(calls.turns.length, 1);
  assert.equal(session.messages.at(-1).status, "interrupted");
});

test("a failed early scan is reported without scanning twice or losing the reply", async t => {
  const { relay, session, calls } = fixture(t, "codex");
  await relay.send(session.id, "initial");
  relay.store.state.settings.autoCollectArtifacts = true;
  let release, scans = 0, used;
  relay._resolveProxyFingerprint = () => new Promise(resolve => { release = resolve; });
  relay.beforeTurn = async () => { scans++; throw new Error("fixture scan failed"); };
  relay.afterTurn = async (_session, _agent, _extra, result) => { used = result; };
  const sent = relay.send(session.id, "once");
  try {
    await waitUntil(() => release && scans, 2000);
  } finally {
    release?.("fixture-proxy");
    await sent;
  }
  assert.equal(scans, 1);
  assert.match(used.error, /fixture scan failed/);
  assert.equal(calls.turns.length, 2);
  assert.equal(session.messages.at(-1).status, "completed");
});
