"use strict";
// Exact declared source input/output + explicit local window. Isolated temp
// storage/memory vault only; catalogs and every engine are injected guards.
const { test } = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { emptyState } = require("../lib/store");
const { attachPiMetadataIntake } = require("../lib/pi-metadata-intake");
const { resolvePiContext, normalizePiContextPolicy } = require("../lib/pi-context-policy");
const { createModelSources, createMemoryVault } = require("../lib/model-sources");
const { createRelay } = require("../lib/relay");
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
function fixture(api = "openai-completions") {
  const state = emptyState(), model = { id: "synthetic-exact-model", input: ["text", "image"], reasoning: { mode: "disabled" }, outputBudget: { mode: "explicit", maxTokens: 8192 } };
  state.settings.piContextPolicy = normalizePiContextPolicy({ contextWindow: 131072 });
  const source = { id: "source", revision: 7, api, baseUrl: "https://synthetic.invalid/v1", models: [model] };
  const session = { id: "session", project: "D:/synthetic-configured-project", engine: "pi", model: model.id, sourceConnectionId: source.id,
    sourceConnectionRevision: source.revision, messages: [], draftAttachments: [] };
  state.sessions[session.id] = session; let queries = 0;
  const relay = { store: { state }, getSession: () => session, modelSources: { get: () => structuredClone(source),
    ensureModelMetadata: async () => { queries++; return { status: "ready" }; } } };
  attachPiMetadataIntake(relay);
  return { state, model, source, session, relay, queries: () => queries };
}

test("complete explicit Pi configuration does not wait for a cold source catalog", async () => {
  const f = fixture(); let release, outcome = "pending";
  const pendingCatalog = new Promise(resolve => { release = resolve; });
  f.relay.modelSources.ensureModelMetadata = () => pendingCatalog;
  const before = resolvePiContext(f.model, f.source.api, f.state.settings.piContextPolicy, f.source);
  const operation = f.relay.preparePiModelMetadata(f.session.id, { text: "synthetic" });
  operation.then(() => { outcome = "prepared"; }, () => { outcome = "rejected"; });
  try {
    await flush(); assert.equal(outcome, "prepared");
    const prepared = await operation;
    assert.equal(prepared.sourceConnectionRevision, 7); assert.equal(prepared.model, f.model.id);
    assert.deepEqual(resolvePiContext(f.model, f.source.api, f.state.settings.piContextPolicy, f.source), before);
    assert.equal(before.effective.capacitySource, "user_override"); assert.equal(before.requestOutputPolicy.basis, "source-model-explicit");
    assert.equal(Object.hasOwn(prepared, "piContextSnapshot"), false);
  } finally { release({ status: "ready" }); await operation.catch(() => {}); }
});

for (const api of ["openai-completions", "openai-responses", "anthropic-messages"]) test(`complete explicit ${api} skips discovery while preserving source CAS`, async () => {
  const f = fixture(api), before = resolvePiContext(f.model, api, f.state.settings.piContextPolicy, f.source);
  const prepared = await f.relay.preparePiModelMetadata(f.session.id, { text: "synthetic" });
  assert.equal(f.queries(), 0); f.relay.assertPiMetadataIntake(prepared);
  assert.equal(before.requestOutputPolicy.maxTokens, 8192);
  f.source.revision++; assert.throws(() => f.relay.assertPiMetadataIntake(prepared), { statusCode: 409 });
});

for (const missing of ["input", "context", "output", "auto-output"]) test(`incomplete ${missing} configuration retains active metadata discovery`, async () => {
  const f = fixture();
  if (missing === "input") delete f.model.input;
  if (missing === "context") f.state.settings.piContextPolicy.contextWindow = null;
  if (missing === "output") delete f.model.outputBudget;
  if (missing === "auto-output") f.model.outputBudget = { mode: "auto" };
  await f.relay.preparePiModelMetadata(f.session.id, { text: "synthetic" }); assert.equal(f.queries(), 1);
});

test("an invalid explicit window is still rejected before metadata or task acceptance", async () => {
  const f = fixture(); f.state.settings.piContextPolicy.contextWindow = 1;
  await assert.rejects(f.relay.preparePiModelMetadata(f.session.id, { text: "synthetic" }), { statusCode: 400 });
  assert.equal(f.queries(), 0);
});

test("Anthropic upstream without explicit required output still performs discovery", async () => {
  const f = fixture("anthropic-messages"); f.model.outputBudget = { mode: "upstream" };
  await f.relay.preparePiModelMetadata(f.session.id, { text: "synthetic" }); assert.equal(f.queries(), 1);
});

test("a changed local context policy invalidates a discovery-free prepared selection", async () => {
  const f = fixture(), prepared = await f.relay.preparePiModelMetadata(f.session.id, { text: "synthetic" });
  assert.equal(f.queries(), 0); f.state.settings.piContextPolicy.contextWindow = null;
  assert.throws(() => f.relay.assertPiMetadataIntake(prepared), { statusCode: 409 });
});

for (const api of ["openai-completions", "openai-responses"]) test(`deliberate ${api} upstream policy is complete without inventing a token cap`, async () => {
  const f = fixture(api); f.model.outputBudget = { mode: "upstream" };
  await f.relay.preparePiModelMetadata(f.session.id, { text: "synthetic" }); assert.equal(f.queries(), 0);
  const policy = resolvePiContext(f.model, api, f.state.settings.piContextPolicy, f.source).requestOutputPolicy;
  assert.equal(policy.mode, "upstream"); assert.equal(policy.maxTokens, null); assert.equal(policy.basis, "source-model-upstream");
});

test("a mixed workflow still discovers incomplete models sharing a configured model's source", async () => {
  const f = fixture(); f.source.models.push({ id: "synthetic-incomplete", input: ["text"] });
  const step = model => ({ engine: "pi", model, sourceConnectionId: f.source.id, sourceConnectionRevision: f.source.revision, text: "synthetic" });
  await f.relay.prepareWorkflowPiMetadata({ sessionId: f.session.id, autoStart: true, steps: [step(f.model.id), step(f.model.id)] });
  assert.equal(f.queries(), 0);
  await f.relay.prepareWorkflowPiMetadata({ sessionId: f.session.id, autoStart: true, steps: [step(f.model.id), step("synthetic-incomplete")] });
  assert.equal(f.queries(), 1);
});

test("actual source schema and task admission preserve the configured frozen snapshot without vault or catalog reads", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-configured-metadata-"));
  let relay, queries = 0, keyReads = 0;
  const vault = createMemoryVault(), read = vault.get.bind(vault);
  vault.get = async id => { keyReads++; return read(id); };
  const manager = createModelSources({ dataDir: path.join(root, "sources"), vault,
    fetchImpl: async () => { queries++; throw Error("NO_CATALOG_OR_MODEL_NETWORK"); } });
  t.after(async () => {
    if (relay) await relay.close(); await manager.close();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir())); assert.match(path.basename(root), /^mh-configured-metadata-/);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const saved = await manager.upsert({ name: "Synthetic source", kind: "openai-compatible", executionTopology: "unknown",
    baseUrl: "https://synthetic.invalid/v1", api: "openai-completions", credential: "synthetic-only",
    models: [{ id: "synthetic-configured", input: ["text", "image"], reasoning: { mode: "disabled" }, outputBudget: { mode: "explicit", maxTokens: 8192 } }] });
  keyReads = 0;
  const scanner = { peek: () => [], scan: async () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), close: async () => {} };
  const noEngine = () => { throw Error("NO_ENGINE_START"); };
  relay = createRelay({ dataDir: path.join(root, "relay"), modelSources: manager, resolveEngines: () => [], harnessScanner: scanner, engineScanner: scanner,
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false }, integrationEnv: {}, skillRoots: [], mcpSources: [],
    libraryHome: path.join(root, "home"), nativeHistory: { home: path.join(root, "home"), roots: {}, env: {} },
    createPi: noEngine, createCodex: noEngine, createGrok: noEngine });
  relay.canRunTask = () => false; relay.store.state.settings.autoCollectArtifacts = false;
  relay.patchSettings({ piContextPolicy: { contextWindow: 131072 } });
  const source = manager.get(saved.id), session = relay.createSession({ engine: "pi", project: root, model: source.models[0].id,
    sourceConnectionId: source.id, sourceConnectionRevision: source.revision });
  const expected = resolvePiContext(source.models[0], source.api, relay.store.state.settings.piContextPolicy, source);
  const body = { text: "synthetic configured submission", clientRequestId: "configured-once" };
  const prepared = await relay.preparePiModelMetadata(session.id, body);
  const task = relay.enqueueTask({ ...prepared, sessionId: session.id });
  assert.equal(task.status, "queued"); assert.deepEqual(task.input.piContextSnapshot, expected);
  assert.equal(task.input.piContextSnapshot.effective.capacitySource, "user_override");
  assert.equal(manager.getModelMetadata(source.id, source.models[0].id), null);
  assert.equal(queries, 0); assert.equal(keyReads, 0);
  relay.patchSettings({ piContextPolicy: { contextWindow: 262144 } });
  assert.deepEqual(relay.getTask(task.id).input.piContextSnapshot, expected);
  const duplicate = await relay.preparePiModelMetadata(session.id, body);
  assert.equal(relay.enqueueTask({ ...duplicate, sessionId: session.id }).id, task.id);
  assert.equal(queries, 0); assert.equal(keyReads, 0);
});
