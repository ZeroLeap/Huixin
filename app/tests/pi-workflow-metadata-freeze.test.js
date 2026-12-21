"use strict";

// Actual manager + Relay/workflow scheduler with private synthetic data, a
// virtual metadata clock and controlled in-process adapters. No listening socket.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { Readable } = require("node:stream");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createModelSources, createMemoryVault } = require("../lib/model-sources");
const { legacyPiContext } = require("../lib/pi-context-policy");
const MODEL = "synthetic-workflow-model", ALT = "synthetic-workflow-alternate";
async function until(predicate, details) {
  // A fixed count of setImmediate ticks can be exhausted before the worker
  // has committed the workflow, particularly when multiple test files run.
  const deadline = performance.now() + 5000;
  while (!predicate() && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(predicate(), "synthetic workflow reached its controlled boundary" + (details ? ": " + JSON.stringify(details()) : ""));
}
async function call(relay, url, body) {
  const server = createAppServer({ relay, port: 0 });
  const request = Readable.from([Buffer.from(JSON.stringify(body || {}))]);
  request.method = "POST"; request.url = url; request.headers = { host: "127.0.0.1", "content-type": "application/json" };
  request.socket = { remoteAddress: "127.0.0.1", localPort: 0 };
  let status, value;
  await server.listeners("request")[0](request, { writeHead(code) { status = code; }, end(payload) { value = JSON.parse(Buffer.from(payload).toString("utf8")); } });
  return { status, body: value };
}
async function fixture(t, { missingOutput = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-workflow-metadata-freeze-"));
  const vault = createMemoryVault(), originalGet = vault.get.bind(vault);
  let now = Date.UTC(2026, 9, 31), output = 40000, queries = 0, keyGets = 0;
  vault.get = async id => { keyGets++; return originalGet(id); };
  const manager = createModelSources({ dataDir: path.join(dir, "sources"), vault, now: () => now, metadataTtlMs: 900000,
    fetchImpl: async () => { queries++; return new Response(JSON.stringify({ models: [
      { slug: MODEL, limit: { context: 131072, ...(missingOutput ? {} : { output }) } },
      { slug: ALT, limit: { context: 262144, output: 60000 } },
    ] }), { headers: { "content-type": "application/json" } }); },
  });
  const source = await manager.upsert({ name: "Synthetic workflow source", kind: "cpa", executionTopology: "unknown", baseUrl: "https://synthetic.invalid",
    api: "anthropic-messages", credential: "synthetic-only-key", models: [{ id: MODEL, reasoning: { mode: "disabled" } }, { id: ALT, reasoning: { mode: "disabled" } }] });
  const codex = [], pi = [];
  const scanner = { peek: () => [], scan: async () => [], scanHarnessesAsync: async () => [], commandFor: async () => "synthetic-no-spawn",
    subscribe: () => () => {}, status: () => ({ scanning: false }), close: async () => {} };
  const relay = createRelay({ dataDir: path.join(dir, "relay"), modelSources: manager, now: () => now, resolveEngines: () => [],
    harnessScanner: scanner, engineScanner: scanner, artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    integrationEnv: {}, skillRoots: [], mcpSources: [], libraryHome: path.join(dir, "home"),
    createGrok: () => { throw Error("NO_NATIVE_PROCESS"); },
    createCodex(options) {
      let finish;
      const adapter = { async start() {}, async initialize() {}, async threadStart() { return { thread: { id: "synthetic-codex-native" } }; },
        async runTurn(input) {
          options.onEvent({ type: "notification", method: "turn/started", params: { threadId: input.threadId, turn: { id: "synthetic-codex-turn", status: "inProgress" } } });
          return new Promise(resolve => { finish = status => resolve({ status, completed: { id: "synthetic-codex-turn", status }, turnId: "synthetic-codex-turn", executionEnded: true, text: "synthetic completed source evidence" }); });
        }, async close() { finish?.("interrupted"); }, async turnInterrupt() { finish?.("interrupted"); },
        ready() { return typeof finish === "function"; },
        complete() { assert.equal(typeof finish, "function"); finish("completed"); },
      }; codex.push(adapter); return adapter;
    },
    createPi(options) { pi.push(options); return { async start() {}, async initialize() {}, async close() {},
      async sessionNew() { return { sessionId: "synthetic-pi-native-" + pi.length }; },
      async sessionPrompt() { return { status: "completed", stopReason: "end_turn", executionEnded: true, text: "synthetic Pi result", turnId: "synthetic-pi-turn" }; } }; },
  });
  relay.patchSettings({ autoCollectArtifacts: false, maxConcurrentTasks: 3, maxConcurrentPerEngine: 3 });
  const parent = relay.createSession({ engine: "codex", project: dir });
  t.after(async () => {
    await relay.close(); await manager.close();
    assert.equal(path.dirname(dir), path.resolve(os.tmpdir())); assert.ok(path.basename(dir).startsWith("mh-workflow-metadata-freeze-"));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const piStep = (extra = {}) => ({ engine: "pi", model: MODEL, sourceConnectionId: source.id, sourceConnectionRevision: source.revision,
    executionMode: "read-only", text: "synthetic future Pi step", ...extra });
  const steps = () => [{ engine: "codex", executionMode: "read-only", text: "synthetic long first step" }, piStep()];
  return { relay, parent, manager, source, codex, pi, piStep, steps, queries: () => queries, keyGets: () => keyGets,
    advance: () => { now += 900001; }, setOutput: value => { output = value; } };
}

test("future Pi proof survives TTL refresh, settings change, pause and resume without another lookup", async t => {
  const f = await fixture(t);
  const accepted = await call(f.relay, "/api/workflows", { sessionId: f.parent.id, steps: f.steps(), autoStart: true });
  assert.equal(accepted.status, 201); assert.equal(accepted.body.piMetadataPolicyVersion, 1); assert.equal(f.queries(), 1);
  const stored = f.relay.store.state.workflows[accepted.body.id], frozen = structuredClone(stored.steps[1].piContextSnapshot);
  assert.equal(frozen.requestOutputPolicy.maxTokens, 40000); assert.equal(frozen.effective.contextWindow, 131072);
  await until(() => f.codex.length === 1 && f.codex[0].ready() && f.relay.getTask(stored.steps[0].taskId).status === "running", () => ({ creates: f.codex.length, tasks: Object.values(f.relay.store.state.tasks).map(task => ({engine: task.input.engine, status: task.status, error: task.error})) }));
  f.relay.pauseWorkflow(stored.id);
  f.advance(); f.setOutput(50000);
  await f.manager.ensureModelMetadata(f.source.id, { expectedRevision: f.source.revision });
  f.relay.patchSettings({ piContextPolicy: { contextWindow: 65536, autoCompactTokens: 40000, autoCompactEnabled: true } });
  f.codex[0].complete(); await until(() => f.relay.getTask(stored.steps[0].taskId).status === "completed");
  const canRun = f.relay.canRunTask; f.relay.canRunTask = () => false;
  const keys = f.keyGets(), queries = f.queries();
  const resumed = await call(f.relay, `/api/workflows/${stored.id}/resume`, {});
  assert.equal(resumed.status, 200); assert.equal(f.queries(), queries); assert.equal(f.keyGets(), keys);
  assert.deepEqual(stored.steps[1].piContextSnapshot, frozen);
  assert.deepEqual(f.relay.getTask(stored.steps[1].taskId).input.piContextSnapshot, frozen);
  f.relay.canRunTask = canRun; f.relay._backendServices.scheduler.kick();
  await until(() => f.pi.length === 1 && f.relay.getWorkflow(stored.id).status === "completed");
  assert.equal(f.pi[0].piContextSnapshot.requestOutputPolicy.maxTokens, 40000); assert.equal(f.queries(), 2);
});

test("new draft has no lookup until HTTP start, then freezes every future Pi step", async t => {
  const f = await fixture(t); f.relay.canRunTask = () => false;
  const draft = f.relay.createWorkflow({ sessionId: f.parent.id, steps: f.steps(), autoStart: false });
  const stored = f.relay.store.state.workflows[draft.id];
  assert.equal(f.queries(), 0); assert.equal(f.keyGets(), 0); assert.equal(stored.steps[1].piContextSnapshot, undefined);
  const started = await call(f.relay, `/api/workflows/${draft.id}/start`, {});
  assert.equal(started.status, 200); assert.equal(f.queries(), 1);
  assert.equal(stored.steps[1].piContextSnapshot.requestOutputPolicy.maxTokens, 40000);
  assert.equal(stored.steps[1].taskId, null, "the future step is frozen before its task exists");
});

test("old persisted workflow without marker uses exact legacy policy and never adopts cached metadata", async t => {
  const f = await fixture(t);
  await f.manager.ensureModelMetadata(f.source.id, { expectedRevision: f.source.revision });
  const draft = f.relay.createWorkflow({ sessionId: f.parent.id, steps: f.steps() });
  const stored = f.relay.store.state.workflows[draft.id]; delete stored.piMetadataPolicyVersion;
  const queries = f.queries();
  assert.equal((await call(f.relay, `/api/workflows/${draft.id}/start`, {})).status, 200);
  await until(() => f.codex.length === 1 && f.codex[0].ready() && f.relay.getTask(stored.steps[0].taskId).status === "running", () => ({ creates: f.codex.length, tasks: Object.values(f.relay.store.state.tasks).map(task => ({engine: task.input.engine, status: task.status, error: task.error})) }));
  f.codex[0].complete(); await until(() => f.pi.length === 1 && f.relay.getWorkflow(stored.id).status === "completed");
  const legacy = legacyPiContext(f.source.models[0], f.source.api, f.source);
  assert.equal(f.pi[0].piContextSnapshot.version, 1);
  assert.equal(f.pi[0].piContextSnapshot.effective.maxTokens, legacy.effective.maxTokens);
  assert.equal(f.queries(), queries);
});

test("old persisted Pi workflow without a historical model fails closed instead of using today's default", async t => {
  const f = await fixture(t); f.relay.canRunTask = () => false;
  const draft = f.relay.createWorkflow({ sessionId: f.parent.id, steps: [f.piStep({ model: null })] });
  delete f.relay.store.state.workflows[draft.id].piMetadataPolicyVersion;
  const result = await call(f.relay, `/api/workflows/${draft.id}/start`, {});
  assert.equal(result.status, 409); assert.equal(f.queries(), 0); assert.equal(f.pi.length, 0);
  assert.equal(Object.keys(f.relay.store.state.tasks).length, 0);
});

test("parallel implicit Pi defaults freeze one exact model and trusted proof for every task", async t => {
  const f = await fixture(t); f.relay.canRunTask = () => false;
  const defaults = { sourceConnectionId: f.source.id, sourceConnectionRevision: f.source.revision, model: MODEL, executionMode: "read-only" };
  f.relay.patchSettings({ agentDefaults: { pi: defaults } });
  const accepted = await call(f.relay, "/api/workflows", { sessionId: f.parent.id, autoStart: true, steps: [
    { engine: "pi", role: "first", group: "parallel", text: "synthetic first member" },
    { engine: "pi", role: "second", group: "parallel", text: "synthetic second member" },
  ] });
  assert.equal(accepted.status, 201); assert.equal(f.queries(), 1);
  const stored = f.relay.store.state.workflows[accepted.body.id], tasks = Object.values(f.relay.store.state.tasks);
  assert.equal(tasks.length, 2);
  assert.ok(stored.steps.every(step => step.model === MODEL && step.piContextSnapshot.requestOutputPolicy.maxTokens === 40000));
  assert.ok(tasks.every(task => task.input.model === MODEL && task.input.piContextSnapshot.requestOutputPolicy.maxTokens === 40000));
  f.relay.patchSettings({ agentDefaults: { pi: { ...defaults, model: ALT } } });
  assert.ok(tasks.every(task => task.input.model === MODEL && task.input.piContextSnapshot.binding.model === MODEL));
  assert.equal(f.queries(), 1);
});

test("client JSON cannot inject a trusted step snapshot or suppress the new-policy marker", async t => {
  const f = await fixture(t); f.relay.canRunTask = () => false;
  const result = await call(f.relay, "/api/workflows", { sessionId: f.parent.id, autoStart: true, piMetadataPolicyVersion: 0,
    steps: [f.piStep({ piContextSnapshot: { version: 3, requestOutputPolicy: { maxTokens: 999999 } } })] });
  assert.equal(result.status, 201); assert.equal(result.body.piMetadataPolicyVersion, 1);
  const stored = f.relay.store.state.workflows[result.body.id];
  assert.equal(stored.steps[0].piContextSnapshot.requestOutputPolicy.maxTokens, 40000);
  assert.equal(stored.steps[0].piContextSnapshot.binding.sourceConnectionId, f.source.id);
});

test("invalid future Anthropic capacity fails autostart atomically before workflow/task/child persistence", async t => {
  const f = await fixture(t, { missingOutput: true });
  const beforeSessions = Object.keys(f.relay.store.state.sessions).length;
  const result = await call(f.relay, "/api/workflows", { sessionId: f.parent.id, steps: f.steps(), autoStart: true });
  assert.equal(result.status, 400); assert.equal(f.queries(), 1);
  assert.equal(Object.keys(f.relay.store.state.workflows).length, 0); assert.equal(Object.keys(f.relay.store.state.tasks).length, 0);
  assert.equal(Object.keys(f.relay.store.state.sessions).length, beforeSessions);
  assert.equal(f.codex.length, 0); assert.equal(f.pi.length, 0);
});
