"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createRelay } = require("../lib/relay");
const { normalizeSettings, normalizeProjectDefaults, migrateSession, loadState } = require("../lib/store");
const { snapshotInput, queueReason } = require("../lib/tasks");
const { engineCapabilities } = require("../lib/engine-capabilities");

function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-dsh-mode-"));
  const calls = [];
  const relay = createRelay({ dataDir: dir, artifactTimer: false, skillRoots: [], mcpSources: [],
    schedules: { timer: false }, resolveEngines: () => [],
    harnessScanner: { peek: () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {},
      status: () => ({ scanning: false }), async close() {} },
    createGrok(opts) {
      calls.push(["adapter", opts]);
      return { async start() {}, async initialize() {},
        agentCapabilities: () => ({ loadSession: true, sessionCapabilities: { resume: options.resume !== false } }),
        async sessionNew(params) { calls.push(["new", params]); return { sessionId: "dsh-new" }; },
        async sessionLoad(params) { calls.push(["resume", params]); return { sessionId: options.mismatch ? "wrong-id" : params.sessionId }; },
        // 合成回合必须带明确终态。缺失终态会判为“待核对”（stopState=unconfirmed）并阻止后续发送。
        async sessionPrompt(params) { calls.push(["prompt", params]); return { stopReason: "end_turn", text: "synthetic result" }; },
        async close() {},
      };
    },
  });
  relay.store.state.connections.dsh = { id: "dsh", name: "DSH", protocol: "acp", enabled: true };
  relay.patchSettings({ autoCollectArtifacts: false });
  t.after(async () => {
    await relay.close();
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(dir).startsWith("mh-dsh-mode-"));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { relay, dir, calls };
}

const badRequest = error => error.statusCode === 400;

test("DSH native persists in defaults, teams, projects and sessions; legacy modes stay unchanged", () => {
  const settings = normalizeSettings({ defaultEngine: "dsh", agentDefaults: { dsh: {}, codex: { executionMode: "project" } },
    teams: [{ id: "mix", steps: [{ engine: "dsh" }, { engine: "grok", executionMode: "full" }] }] });
  assert.equal(settings.executionMode, "native");
  assert.equal(settings.agentDefaults.dsh.executionMode, "native");
  assert.equal(settings.agentDefaults.codex.executionMode, "project");
  assert.deepEqual(settings.teams[0].steps.map(step => step.executionMode), ["native", "full"]);
  assert.equal(normalizeProjectDefaults({ engine: "dsh" }).executionMode, "native");
  assert.equal(migrateSession({ engine: "dsh", executionMode: "read-only" }).executionMode, "native");
  for (const mode of ["read-only", "project", "full"]) assert.equal(migrateSession({ engine: "codex", executionMode: mode }).executionMode, mode);
});

test("DSH capabilities distinguish advertised resume from load and never promise sandbox or subagents", () => {
  const adapter = caps => ({ agentCapabilities: () => caps });
  assert.equal(engineCapabilities("acp", adapter({ loadSession: true }), "dsh").resume, false);
  const caps = engineCapabilities("acp", adapter({ sessionCapabilities: { resume: true } }), "dsh");
  assert.equal(caps.resume, true); assert.equal(caps.restrictionGuarantee, "none");
  assert.equal(caps.nativeSubAgents, false); assert.deepEqual(caps.executionModes, ["native"]);
  assert.deepEqual(engineCapabilities("codex").executionModes, ["read-only", "project", "full"]);
});

test("real Relay create, patch and disk roundtrip enforce DSH-only native", t => {
  const { relay, dir } = fixture(t);
  const session = relay.createSession({ project: dir, engine: "dsh" });
  assert.equal(session.executionMode, "native");
  assert.equal(relay.patchSession(session.id, { executionMode: "native" }).executionMode, "native");
  for (const mode of ["read-only", "project", "full"]) {
    assert.throws(() => relay.createSession({ project: dir, engine: "dsh", executionMode: mode }), badRequest);
    assert.throws(() => relay.patchSession(session.id, { executionMode: mode }), badRequest);
  }
  assert.throws(() => relay.createSession({ project: dir, engine: "codex", executionMode: "native" }), badRequest);
  assert.equal(relay.resetSession(session.id).executionMode, "native");
  relay.saveNow();
  assert.equal(loadState(dir).sessions[session.id].executionMode, "native");
});

test("configuration rejects mismatched modes atomically, with DSH defaults and team native roundtrip", t => {
  const { relay } = fixture(t);
  const before = relay.getSettings();
  for (const patch of [{ agentDefaults: { dsh: { executionMode: "read-only" } } },
    { agentDefaults: { codex: { executionMode: "native" } } }, { executionMode: "native" },
    { defaultEngine: "dsh", executionMode: "full" },
    { teams: [{ id: "bad", steps: [{ engine: "dsh", executionMode: "project" }] }] }]) {
    assert.throws(() => relay.patchSettings(patch), badRequest);
    assert.deepEqual(relay.getSettings(), before);
  }
  const settings = relay.patchSettings({ agentDefaults: { dsh: {} }, teams: [{ id: "native", steps: [{ engine: "dsh" }] }] });
  assert.equal(settings.agentDefaults.dsh.executionMode, "native");
  assert.equal(settings.teams[0].steps[0].executionMode, "native");
});

test("actual queued snapshots enforce native without inheriting another engine mode", t => {
  const { relay, dir } = fixture(t);
  const session = relay.createSession({ project: dir, engine: "dsh" });
  session.busy = true;
  const queued = relay.enqueueTask({ sessionId: session.id, text: "synthetic task" });
  assert.equal(queued.input.executionMode, "native");
  assert.equal(snapshotInput({ engine: "codex" }, session, relay.getSettings(), {}).executionMode, "project");
  assert.throws(() => relay.enqueueTask({ sessionId: session.id, text: "bad", executionMode: "read-only" }), badRequest);
  assert.throws(() => relay.enqueueTask({ sessionId: session.id, text: "bad", engine: "grok", executionMode: "native" }), badRequest);
});

test("workflow DSH defaults native and cannot claim to be a read-only reviewer", t => {
  const { relay, dir } = fixture(t);
  const parent = relay.createSession({ project: dir, engine: "codex" });
  const wf = relay.createWorkflow({ sessionId: parent.id, steps: [{ engine: "dsh", text: "synthetic" }] });
  assert.equal(wf.steps[0].executionMode, "native");
  assert.equal(relay.patchWorkflowStep(wf.id, 0, { executionMode: null }).steps[0].executionMode, "native");
  assert.throws(() => relay.createWorkflow({ sessionId: parent.id, steps: [{ engine: "codex", text: "bad", executionMode: "native" }] }), badRequest);
  assert.throws(() => relay.createWorkflow({ sessionId: parent.id, reviewLoop: {}, steps: [{ engine: "codex", text: "build" }, { engine: "dsh", text: "review" }] }), badRequest);
});

test("native scheduling can run concurrently with other sessions on the same project within limits", () => {
  const settings = { maxConcurrentTasks: 4, maxConcurrentPerEngine: 4 };
  for (const mode of ["native", "project", "full"]) assert.equal(queueReason({ engine: "dsh", project: "/synthetic", executionMode: "native" }, "b", settings,
    [{ engine: "other", sessionId: "a", project: "/synthetic", executionMode: mode }], {}), null);
});

test("synthetic DSH send defaults native and sends no yolo mode", async t => {
  const { relay, dir, calls } = fixture(t);
  const session = relay.createSession({ project: dir, engine: "dsh" });
  await assert.rejects(relay.send(session.id, "bad", { executionMode: "project" }), badRequest);
  assert.equal(calls.length, 0);
  await relay.send(session.id, "synthetic prompt");
  assert.equal(calls.find(call => call[0] === "adapter")[1].executionMode, "native");
  assert.equal(Object.hasOwn(calls.find(call => call[0] === "new")[1], "yoloMode"), false);
  assert.equal(session.messages.find(message => message.role === "agent").executionMode, "native");
  assert.equal(calls.find(call => call[0] === "prompt")[1].sessionId, "dsh-new");
  await assert.rejects(relay.send(session.id, "bad", { engine: "grok", executionMode: "native" }), badRequest);
});

test("DSH resumes its exact id; capability or id mismatch never creates a replacement", async t => {
  for (const options of [{}, { resume: false }, { mismatch: true }]) {
    const { relay, dir, calls } = fixture(t, options);
    const session = relay.createSession({ project: dir, engine: "dsh", nativeId: "dsh-exact" });
    await relay.send(session.id, "synthetic resume");
    assert.equal(calls.some(call => call[0] === "new"), false);
    const message = session.messages.find(message => message.role === "agent");
    if (options.resume === false || options.mismatch) assert.equal(message.status, "failed");
    else assert.equal(calls.find(call => call[0] === "resume")[1].sessionId, "dsh-exact");
    assert.equal(session.nativeIds.dsh, "dsh-exact");
  }
});

test("handoff rejects mismatched execution modes before appending a message", async t => {
  const { relay, dir } = fixture(t);
  const session = relay.createSession({ project: dir, engine: "codex" });
  session.messages.push({ id: "synthetic-completed", role: "agent", engine: "codex", status: "completed", text: "synthetic result" });
  const before = session.messages.length;
  await assert.rejects(relay.handoff(session.id, { sourceMessageId: "synthetic-completed", toEngine: "dsh", executionMode: "read-only" }), error => badRequest(error) && error.message.includes("DSH"));
  await assert.rejects(relay.handoff(session.id, { sourceMessageId: "synthetic-completed", toEngine: "grok", executionMode: "native" }), error => badRequest(error) && error.message.includes("native"));
  assert.equal(session.messages.length, before);
});

test("no-model guard refuses native dispatch and handoff without starting an adapter", async t => {
  const { relay, dir, calls } = fixture(t);
  const session = relay.createSession({ project: dir, engine: "dsh" });
  session.messages.push({ id: "synthetic-completed", role: "agent", engine: "codex", status: "completed", text: "synthetic result" });
  relay.noModelCalls = true;
  await assert.rejects(relay.send(session.id, "blocked"), error => error.statusCode === 403);
  assert.throws(() => relay.enqueueTask({ sessionId: session.id, text: "blocked" }), error => error.statusCode === 403);
  await assert.rejects(relay.handoff(session.id, { sourceMessageId: "synthetic-completed", toEngine: "dsh" }), error => error.statusCode === 403);
  assert.equal(calls.length, 0);
});

test("handoff queues DSH native while preserving existing engine native identity", async t => {
  const { relay, dir, calls } = fixture(t);
  const session = relay.createSession({ project: dir, engine: "codex", nativeId: "codex-original" });
  session.messages.push({ id: "synthetic-completed", role: "agent", engine: "codex", status: "completed", text: "synthetic result" });
  session.busy = true;
  const result = await relay.handoff(session.id, { sourceMessageId: "synthetic-completed", toEngine: "dsh" });
  assert.equal(result.task.input.executionMode, "native");
  assert.equal(result.task.input.engine, "dsh");
  assert.equal(session.nativeIds.codex, "codex-original");
  assert.equal(calls.length, 0);
});

test("switching from another engine starts a distinct DSH session and preserves the original identity", async t => {
  const { relay, dir, calls } = fixture(t);
  const session = relay.createSession({ project: dir, engine: "codex", nativeId: "codex-original", executionMode: "project" });
  await relay.send(session.id, "synthetic handoff", { engine: "dsh" });
  assert.equal(calls.some(call => call[0] === "resume"), false);
  assert.equal(calls.find(call => call[0] === "prompt")[1].sessionId, "dsh-new");
  assert.equal(session.nativeIds.codex, "codex-original");
  assert.equal(session.nativeIds.dsh, "dsh-new");
  assert.equal(session.executionMode, "native");
});

test("DSH native close failure retains its exact runtime for a real retry instead of overwriting verification", async t => {
  const { relay, dir } = fixture(t), session = relay.createSession({ project: dir, engine: "dsh" });
  let attempts = 0;
  const adapter = { close: async () => ++attempts === 1
    ? { nativeSessionsClosed: false, cleanupVerified: false }
    : { nativeSessionsClosed: true, rootProcessExitConfirmed: true, processExitConfirmed: true } };
  const runtime = { adapter, engine: "dsh", nativeId: "exact-native" };
  relay.runtimes.set(session.id, runtime);
  await assert.rejects(relay._closeRuntime(session.id), { code: "RUNTIME_SESSION_CLOSE_UNCONFIRMED" });
  assert.equal(relay.runtimes.get(session.id), runtime);
  assert.equal(attempts, 1);
  assert.equal((await relay._closeRuntime(session.id)).cleanupVerified, true);
  assert.equal(attempts, 2);
  assert.equal(relay.runtimes.has(session.id), false);
});
