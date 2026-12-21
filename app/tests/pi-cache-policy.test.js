"use strict";
// Policy/request admission only: injected engines and source metadata, no provider calls.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const child = require("node:child_process");
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) child[name] = () => { throw Error("PI_CACHE_POLICY_NO_PROCESS"); };
globalThis.fetch = async () => { throw Error("PI_CACHE_POLICY_NO_NETWORK"); };
const { emptyState, normalizeSettings } = require("../lib/store");
const { snapshotInput, createTaskScheduler } = require("../lib/tasks");
const { attachImageInput } = require("../lib/image-input");
const api = () => require("../lib/pi-cache-policy");
const DEFAULT = { version: 1, retention: "short", toolResultProjection: "stable-v1" };
const LEGACY = { version: 1, retention: "short", toolResultProjection: "legacy-v1" };
const CHANGED = { version: 1, retention: "long", toolResultProjection: "legacy-v1" };
const source = { id: "source-fixture", revision: 1, api: "openai-completions", baseUrl: "https://fixture.invalid/v1", models: [{ id: "fixture-model", input: ["text", "image"] }] };
const sourceManager = { get: id => id === source.id ? source : null, resolve: async () => ({ ...source, apiKey: "synthetic" }),
  listMetadata: () => [source], getModels: async () => source.models, list: async () => [] };
const session = () => ({ id: "s", engine: "pi", project: "D:/synthetic-project", model: "fixture-model", sourceConnectionId: source.id,
  sourceConnectionRevision: 1, nativeIds: {}, messages: [], draftAttachments: [], busy: false, rev: 0, executionMode: "read-only" });
const flush = async () => { for (let n = 0; n < 80; n++) await Promise.resolve(); };

function memory(t, restored) {
  const state = restored || emptyState(), calls = [];
  if (!restored) { state.sessions.s = session(); state.settings.piCachePolicy = { ...DEFAULT }; }
  let allowed = false;
  const relay = { store: { state, save() {} }, modelSources: sourceManager, jobs: new Map(), getSession: id => state.sessions[id],
    canRunTask: () => allowed, getJob: () => null,
    async send(id, text, extra) {
      calls.push({ id, text, extra }); const target = state.sessions[id];
      target.messages.push({ id: "reply-" + extra.taskId, role: "agent", status: "completed", executionEnded: true, taskId: extra.taskId, text: "synthetic reply" });
      return target;
    } };
  const scheduler = createTaskScheduler(relay);
  const enqueue = body => scheduler.enqueue({ sessionId: "s", text: "synthetic", engine: "pi", model: "fixture-model", executionMode: "read-only", sourceConnectionId: source.id, sourceConnectionRevision: 1, ...body });
  t.after(async () => { await scheduler.close(); await flush(); });
  return { state, relay, calls, scheduler, enqueue, allow: () => { allowed = true; scheduler.kick(); } };
}

test("new settings normalize to stable projection and short cache retention without sharing mutable policy objects", () => {
  const a = normalizeSettings({}), b = normalizeSettings({});
  assert.deepEqual(a.piCachePolicy, DEFAULT); a.piCachePolicy.retention = "none";
  assert.deepEqual(b.piCachePolicy, DEFAULT);
});

test("snapshot input ignores client cache policy fields and preserves only a trusted Symbol pin through spreads", () => {
  const s = session(), raw = { engine: "pi", piCachePolicy: CHANGED, rawpiCachePolicy: CHANGED };
  const snap = snapshotInput(raw, s, { piCachePolicy: DEFAULT }, {});
  assert.deepEqual(snap.piCachePolicy, DEFAULT);
  const { PI_CACHE_POLICY } = api();
  assert.deepEqual(snap[PI_CACHE_POLICY], DEFAULT);
  const pinned = snapshotInput({ ...snap }, s, { piCachePolicy: CHANGED }, {});
  assert.deepEqual(pinned.piCachePolicy, DEFAULT); assert.deepEqual(pinned[PI_CACHE_POLICY], DEFAULT);
});

test("explicit invalid cache policy is rejected rather than replaced by a different policy", () => {
  for (const bad of [null, [], "short", { version: 2 }, { retention: "forever" }, { toolResultProjection: "mutable-path" }, { budget: 32768 }, { retention: null }]) {
    assert.throws(() => normalizeSettings({ piCachePolicy: bad }), error => error.statusCode === 400);
  }
  assert.deepEqual(api().normalizePiCachePolicy({ retention: "none" }), { ...DEFAULT, retention: "none" });
});

test("accepted Pi tasks retain their cache policy after a global change and send a trusted immutable value", async t => {
  const f = memory(t), before = JSON.stringify(f.state.sessions.s.messages);
  const accepted = f.enqueue({ piCachePolicy: CHANGED, rawpiCachePolicy: CHANGED });
  assert.deepEqual(accepted.input.piCachePolicy, DEFAULT); assert.equal(JSON.stringify(f.state.sessions.s.messages), before);
  f.state.settings.piCachePolicy = { ...CHANGED }; f.allow(); await flush();
  assert.equal(f.calls.length, 1); assert.deepEqual(f.calls[0].extra[api().PI_CACHE_POLICY], DEFAULT);
  assert.deepEqual(f.scheduler.getRaw(accepted.id).input.piCachePolicy, DEFAULT);
});

test("resume retains accepted cache policy while missing legacy task policy stays legacy short", async t => {
  const f = memory(t), original = f.enqueue(); await f.scheduler.cancel(original.id);
  f.state.settings.piCachePolicy = { ...CHANGED };
  const resumed = f.scheduler.resume(original.id, { piCachePolicy: CHANGED, rawpiCachePolicy: CHANGED });
  assert.deepEqual(resumed.input.piCachePolicy, DEFAULT);
  const legacy = f.enqueue({ clientRequestId: "legacy" }); delete f.scheduler.getRaw(legacy.id).input.piCachePolicy;
  await f.scheduler.cancel(legacy.id);
  const continued = f.scheduler.resume(legacy.id, {}); assert.deepEqual(continued.input.piCachePolicy, LEGACY);
});

test("serialized queue recovery uses accepted values and legacy dispatch never adopts new global projection", async t => {
  const first = memory(t), accepted = first.enqueue(), old = first.enqueue({ clientRequestId: "legacy" });
  delete first.scheduler.getRaw(old.id).input.piCachePolicy;
  const persisted = JSON.parse(JSON.stringify(first.state)); persisted.settings.piCachePolicy = { ...CHANGED };
  const second = memory(t, persisted); second.allow(); await flush();
  assert.equal(second.calls.length, 2);
  const { PI_CACHE_POLICY } = api();
  assert.deepEqual(second.calls.find(call => call.extra.taskId === accepted.id).extra[PI_CACHE_POLICY], DEFAULT);
  assert.deepEqual(second.calls.find(call => call.extra.taskId === old.id).extra[PI_CACHE_POLICY], LEGACY);
});

test("image preflight spreads keep a previously trusted cache pin instead of refreshing it from settings", async t => {
  const f = memory(t); attachImageInput(f.relay);
  f.relay.nativeExecutionBinding = () => null; f.relay._protocol = () => "pi-sdk";
  f.relay.files = { get: () => ({ id: "image", sessionId: "s", kind: "image", mime: "image/png" }),
    readImageForTransfer: () => ({ sha256: "a".repeat(64), bytes: 8, mime: "image/png" }) };
  const frozen = snapshotInput({ engine: "pi", model: "fixture-model", sourceConnectionId: source.id, sourceConnectionRevision: 1, attachments: ["image"] }, f.state.sessions.s, f.state.settings, {});
  assert.deepEqual(frozen.piCachePolicy, DEFAULT);
  f.state.settings.piCachePolicy = { ...CHANGED };
  const prepared = await f.relay.prepareImageInput("s", { ...frozen });
  assert.deepEqual(prepared[api().PI_CACHE_POLICY], DEFAULT);
  assert.deepEqual(snapshotInput(prepared, f.state.sessions.s, f.state.settings, {}).piCachePolicy, DEFAULT);
});

function realRelay(t, config = {}) {
  const { createRelay } = require("../lib/relay");
  const { createMemoryVault } = require("../lib/model-sources");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-pi-cache-policy-")), home = path.join(root, "empty-home");
  const scanner = { peek: () => [], scan: async () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), async close() {} };
  const vault = createMemoryVault(); vault.get = async () => { throw Error("PI_CACHE_POLICY_NO_AUTH"); };
  const options = { dataDir: path.join(root, "data"), modelSources: sourceManager, modelSourceVault: vault,
    engineScanner: scanner, harnessScanner: scanner, resolveEngines: () => [], libraryHome: home, skillRoots: [], mcpSources: [], integrationEnv: {},
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    schedules: { timer: false }, projectMenu: { timer: false }, artifactTimer: false,
    createPi: config.createPi || (() => { throw Error("PI_CACHE_POLICY_NO_NATIVE_START"); }) };
  let relay = createRelay(options), dispatch = false;
  relay.canRunTask = () => dispatch;
  relay.store.state.settings.autoCollectArtifacts = false;
  t.after(async () => {
    await relay.close(); assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); assert.match(path.basename(root), /^mh-pi-cache-policy-/);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const parent = relay.createSession({ project: root, engine: "pi", model: "fixture-model", sourceConnectionId: source.id, sourceConnectionRevision: 1, executionMode: "read-only" });
  const steps = () => [{ engine: "pi", model: "fixture-model", sourceConnectionId: source.id, sourceConnectionRevision: 1, executionMode: "read-only", text: "first", piCachePolicy: CHANGED },
    { engine: "pi", model: "fixture-model", sourceConnectionId: source.id, sourceConnectionRevision: 1, executionMode: "read-only", text: "second", piCachePolicy: CHANGED }];
  const result = { relay, parent, steps, allow: () => { dispatch = true; relay.wakeTaskScheduler(); },
    async reopen() {
      await relay.close(); dispatch = false; relay = createRelay(options); relay.canRunTask = () => dispatch;
      result.relay = relay; result.parent = relay.getSession(parent.id); return relay;
    } };
  return result;
}

test("settings PATCH rejects invalid explicit cache policy and keeps the previous persisted policy", async t => {
  const f = realRelay(t); assert.deepEqual(f.relay.getSettings().piCachePolicy, DEFAULT);
  for (const value of [null, { retention: "forever" }, { toolResultProjection: "stable-v2" }, { maxTokens: 1000000 }]) {
    assert.throws(() => f.relay.patchSettings({ piCachePolicy: value }), error => error.statusCode === 400);
    assert.deepEqual(f.relay.getSettings().piCachePolicy, DEFAULT);
  }
  assert.deepEqual(f.relay.patchSettings({ piCachePolicy: { retention: "none" } }).piCachePolicy, { ...DEFAULT, retention: "none" });
});

test("new workflows freeze every Pi step at acceptance and raw step policies cannot override host settings", async t => {
  const f = realRelay(t), wf = f.relay.createWorkflow({ sessionId: f.parent.id, steps: f.steps() });
  assert.equal(wf.piCachePolicyVersion, 1);
  for (const step of f.relay.store.state.workflows[wf.id].steps) assert.deepEqual(step.piCachePolicy, DEFAULT);
  f.relay.patchSettings({ piCachePolicy: CHANGED }); f.relay.startWorkflow(wf.id);
  const task = f.relay.getTask(f.relay.store.state.workflows[wf.id].steps[0].taskId);
  assert.deepEqual(task.input.piCachePolicy, DEFAULT);
});

test("legacy workflows missing their cache marker or step policy dispatch with fixed legacy short", async t => {
  const f = realRelay(t), wf = f.relay.createWorkflow({ sessionId: f.parent.id, steps: f.steps() }), saved = f.relay.store.state.workflows[wf.id];
  delete saved.piCachePolicyVersion; for (const step of saved.steps) delete step.piCachePolicy;
  f.relay.patchSettings({ piCachePolicy: CHANGED }); f.relay.startWorkflow(wf.id);
  const task = f.relay.getTask(saved.steps[0].taskId); assert.deepEqual(task.input.piCachePolicy, LEGACY);
});

test("workflow image preflight keeps the same trusted cache policy through an asynchronous settings change", async t => {
  const f = realRelay(t), image = f.relay.addAttachment(f.parent.id, { name: "pixel.png", mime: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==" });
  const pending = f.relay.prepareWorkflowImageInput({ sessionId: f.parent.id, steps: f.steps(), attachments: [image.id] });
  f.relay.patchSettings({ piCachePolicy: CHANGED });
  const prepared = await pending;
  assert.deepEqual(prepared[api().PI_CACHE_POLICY], DEFAULT);
  const wf = f.relay.createWorkflow(prepared), stored = f.relay.store.state.workflows[wf.id];
  assert.deepEqual(stored.steps[0].piCachePolicy, DEFAULT);
  f.relay.startWorkflow(wf.id);
  assert.deepEqual(f.relay.getTask(stored.steps[0].taskId).input.piCachePolicy, DEFAULT);
});

test("a workflow with the new marker but a missing step policy cannot infer the new default", async t => {
  const f = realRelay(t), wf = f.relay.createWorkflow({ sessionId: f.parent.id, steps: f.steps() }), stored = f.relay.store.state.workflows[wf.id];
  delete stored.steps[0].piCachePolicy;
  f.relay.patchSettings({ piCachePolicy: CHANGED }); f.relay.startWorkflow(wf.id);
  assert.deepEqual(f.relay.getTask(stored.steps[0].taskId).input.piCachePolicy, LEGACY);
});

function adapterFactory(calls) {
  return options => {
    const instance = { cacheRetention: options.cacheRetention, projection: options.toolResultProjection, prompts: [] }; calls.push(instance);
    let id;
    return { capabilities: { image: true }, model: { id: "fixture-model", input: ["text", "image"] },
      async start() {}, async initialize() {}, setExecutionMode() {},
      async sessionNew() { id = "synthetic-cache-native-id"; return { sessionId: id }; },
      async sessionLoad(input) { id = input.sessionId; instance.loadedId = id; return { sessionId: id }; },
      async sessionPrompt(input) { instance.prompts.push({ id, text: input.text }); return { status: "completed", text: "synthetic provider-free result", executionEnded: true }; },
      async close() { return { cleanupVerified: true }; } };
  };
}
async function settled(relay, id) {
  for (let n = 0; n < 300; n++) {
    const task = relay.getTask(id); if (!["queued", "running", "stopping"].includes(task.status)) return task;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw Error("synthetic cache-policy task did not settle");
}

test("real Relay queue honors its frozen policy and changing cache policy rebuilds only the adapter of the same native identity", async t => {
  const calls = [], f = realRelay(t, { createPi: adapterFactory(calls) });
  const accepted = f.relay.enqueueTask({ sessionId: f.parent.id, text: "accepted under default cache policy" });
  f.relay.patchSettings({ piCachePolicy: CHANGED }); f.allow();
  assert.equal((await settled(f.relay, accepted.id)).status, "completed");
  assert.equal(calls[0].cacheRetention, "short"); assert.equal(calls[0].projection, "stable-v1");
  const nativeId = f.parent.nativeIds.pi;
  await f.relay.send(f.parent.id, "direct turn uses current explicit cache policy");
  assert.equal(calls.length, 2); assert.equal(calls[1].cacheRetention, "long"); assert.equal(calls[1].projection, "legacy-v1");
  assert.equal(calls[1].loadedId, nativeId); assert.equal(f.parent.nativeIds.pi, nativeId);
});

test("real data-directory reopen and explicit resume retain the legacy cache policy despite new global settings", async t => {
  const calls = [], f = realRelay(t, { createPi: adapterFactory(calls) });
  const old = f.relay.enqueueTask({ sessionId: f.parent.id, text: "legacy accepted task" });
  delete f.relay.store.state.tasks[old.id].input.piCachePolicy;
  f.relay.patchSettings({ piCachePolicy: CHANGED }); await f.reopen();
  assert.equal(f.relay.getTask(old.id).status, "paused");
  const resumed = f.relay.resumeTask(old.id, {}); assert.deepEqual(resumed.input.piCachePolicy, LEGACY);
  f.allow(); assert.equal((await settled(f.relay, resumed.id)).status, "completed");
  assert.equal(calls.length, 1); assert.equal(calls[0].cacheRetention, "short"); assert.equal(calls[0].projection, "legacy-v1");
});
