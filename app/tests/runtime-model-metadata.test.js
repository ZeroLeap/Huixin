"use strict";
// Synthetic metadata only. No CLI, authentication files, or model calls.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createModelsCache } = require("../lib/models-cache");
const { createRelay } = require("../lib/relay");
const { createMemoryVault } = require("../lib/model-sources");
const pause = () => new Promise(resolve => setTimeout(resolve, 5));
async function until(check) { for (let i = 0; i < 200; i++) { const value = await check(); if (value) return value; await pause(); } throw new Error("METADATA_WAIT_TIMEOUT"); }
const state = (efforts = ["low", "high"], model = "opaque-model-a") => ({ currentModel: model, currentEffort: efforts.at(-1) || null,
  models: [{ id: model, model, name: "Synthetic model", supportedEfforts: efforts.map(id => ({ id, name: id })), efforts, defaultEffort: null }] });
const context = project => ({ project, bindingVersion: "connection-v1", nativeId: "synthetic-native-a", source: "session/new", agentVersion: "synthetic-1.0" });
async function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-runtime-metadata-"));
  const close = []; t.after(async () => { for (const item of close) await item.close();
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir())); assert.match(path.basename(dir), /^mh-runtime-metadata-/);
    fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, close, project: path.join(dir, "project") };
}

test("observed native metadata is white-listed, exact, project/binding scoped and persistent without calling the reader", async t => {
  const f = await temp(t); let reads = 0, bindingVersion = "connection-v1"; const events = [];
  const options = { dataDir: f.dir, readModels: async () => { reads++; return { models: [], error: null }; }, getBindingVersion: () => bindingVersion, onUpdated: event => events.push(event) };
  const cache = createModelsCache(options); f.close.push(cache);
  const raw = state(); raw.apiKey = "synthetic-no-leak"; raw.models[0].credential = "synthetic-no-leak";
  await cache.observeNative("grok", raw, { ...context(f.project), stderr: "synthetic-no-leak" });
  const response = await cache.get("grok", { project: f.project });
  assert.deepEqual(response.models[0].efforts, ["low", "high"]); assert.equal(response.models[0].defaultEffort, null);
  assert.equal(response.currentEffort, "high"); assert.equal(response.catalogScope, "project");
  assert.deepEqual(response.nativeMetadata, { source: "session/new", nativeId: "synthetic-native-a", bindingVersion: "connection-v1", agentVersion: "synthetic-1.0", scope: "project" });
  assert.equal(reads, 0); assert.equal(events.length, 1); assert.equal(events[0].project, f.project);
  assert.equal(JSON.stringify(response).includes("synthetic-no-leak"), false);
  await cache.close(); const reload = createModelsCache(options); f.close.push(reload);
  assert.deepEqual((await reload.get("grok", { project: f.project })).models[0].efforts, ["low", "high"]); assert.equal(reads, 0);
  assert.equal(fs.readFileSync(path.join(f.dir, "cache/models.json"), "utf8").includes("synthetic-no-leak"), false);
  bindingVersion = "connection-v2"; const changed = await reload.get("grok", { project: f.project });
  assert.equal(changed.nativeMetadata, undefined); assert.equal(changed.models.length, 0); assert.equal(reads, 1);
});

test("session efforts merge by exact model ID without widening other model or project capabilities", async t => {
  const f = await temp(t); let reads = 0;
  const cache = createModelsCache({ dataDir: f.dir, getBindingVersion: () => "connection-v1", readModels: async id => { reads++; return { engineId: id,
    models: [{ id: "opaque-model-a", efforts: [] }, { id: "opaque-model-b", efforts: [] }], catalogSource: "grok-cli-model-list", catalogScope: "engine", error: null }; } }); f.close.push(cache);
  await cache.get("grok", { project: f.project });
  await cache.observeNative("grok", state(), context(f.project));
  const result = await cache.get("grok", { project: f.project });
  assert.deepEqual(result.models.find(model => model.id === "opaque-model-a").efforts, ["low", "high"]);
  assert.deepEqual(result.models.find(model => model.id === "opaque-model-b").efforts, []);
  const other = await cache.get("grok", { project: path.join(f.dir, "another-project") });
  assert.equal(other.nativeMetadata, undefined); assert.deepEqual(other.models.find(model => model.id === "opaque-model-a").efforts, []);
  await cache.observeNative("grok", state(["high"]), { ...context(f.project), source: "config_option_update" });
  assert.deepEqual((await cache.get("grok", { project: f.project })).models[0].efforts, ["high"]);
  await cache.observeNative("grok", state(["medium"], "opaque-model-b"), { ...context(f.project), agentVersion: "synthetic-2.0" });
  const newVersion = await cache.get("grok", { project: f.project });
  assert.deepEqual(newVersion.models.find(model => model.id === "opaque-model-a").efforts, []);
  assert.deepEqual(newVersion.models.find(model => model.id === "opaque-model-b").efforts, ["medium"]); assert.equal(reads, 1);
});

test("a pending cache-only catalog read or explicit refresh cannot erase later actual session effort metadata", async t => {
  const f = await temp(t); let release, started; const began = new Promise(resolve => { started = resolve; });
  const cache = createModelsCache({ dataDir: f.dir, getBindingVersion: () => "connection-v1", readModels: async () => {
    started(); await new Promise(resolve => { release = resolve; }); return { models: [{ id: "opaque-model-a", efforts: [] }], error: null }; } }); f.close.push(cache);
  const request = cache.get("grok", { project: f.project }); await began;
  let result;
  try { await cache.observeNative("grok", state(), context(f.project)); }
  finally { release(); result = await request; }
  assert.deepEqual(result.models[0].efforts, ["low", "high"]);
});

test("unsupported provenance or changed connection never overwrites an observed effort catalog", async t => {
  const f = await temp(t);
  const cache = createModelsCache({ dataDir: f.dir, readModels: async () => { throw new Error("UNEXPECTED_READER"); }, getBindingVersion: () => "connection-v1" }); f.close.push(cache);
  await cache.observeNative("grok", state(), context(f.project));
  const before = fs.readFileSync(path.join(f.dir, "cache/models.json"), "utf8");
  for (const [override, statusCode] of [[{ source: "guessed-from-model-name" }, 400], [{ bindingVersion: "different-connection" }, 409], [{ nativeId: "" }, 400]]) {
    await assert.rejects(cache.observeNative("grok", state(["max"]), { ...context(f.project), ...override }), { statusCode });
  }
  assert.equal(fs.readFileSync(path.join(f.dir, "cache/models.json"), "utf8"), before);
  assert.deepEqual((await cache.get("grok", { project: f.project })).models[0].efforts, ["low", "high"]);
});

const scanner = () => ({ peek: () => [], scan: async () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), async close() {} });
async function relayFixture(t) {
  const f = await temp(t), callbacks = [], calls = [], events = [];
  const relay = createRelay({ dataDir: f.dir, modelSourceVault: createMemoryVault(), resolveEngines: () => [],
    harnessScanner: scanner(), skillRoots: [], mcpSources: [], schedules: { timer: false }, artifactTimer: false,
    createGrok(opts) {
      const serial = callbacks.length + 1, nativeId = `synthetic-grok-${serial}`;
      callbacks.push(opts.onModelMetadata);
      const metadata = { models: { currentModelId: "opaque-model-a", availableModels: [{ modelId: "opaque-model-a" }, { modelId: "opaque-model-b" }] },
        configOptions: [{ id: "model", category: "model", type: "select", currentValue: "opaque-model-a", options: [{ value: "opaque-model-a", name: "A" }, { value: "opaque-model-b", name: "B" }] },
          { id: "reasoning_effort", category: "thought_level", type: "select", currentValue: "high", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] }] };
      return { currentModel: "opaque-model-a", currentEffort: "high", initializeResult: { agentInfo: { name: "Synthetic ACP", version: "synthetic-1.0" } },
        async start() {}, async initialize() {}, async sessionNew() { calls.push("session/new"); opts.onModelMetadata?.(metadata,
          { source: "session/new", nativeId, agentInfo: { version: "synthetic-1.0" } }); return { ...metadata, sessionId: nativeId }; },
        async sessionLoad(params) { calls.push("session/load"); opts.onModelMetadata?.(metadata,
          { source: "session/load", nativeId: params.sessionId, agentInfo: { version: "synthetic-1.0" } }); return { ...metadata, sessionId: params.sessionId }; },
        async sessionPrompt() { calls.push("prompt"); return { status: "completed", text: "synthetic reply" }; }, async close() {},
      };
    }, createCodex() { throw new Error("UNEXPECTED_CODEX"); } });
  f.close.push(relay); relay.patchSettings({ autoCollectArtifacts: false });
  relay.emitGlobal = (kind, payload) => { if (kind === "models") events.push(payload); };
  return { ...f, relay, callbacks, calls, events, create: () => relay.createSession({ project: f.project, engine: "grok" }) };
}

test("actual user session new/load and exact-adapter updates publish known choices without extra native sessions", async t => {
  const f = await relayFixture(t), session = f.create();
  await f.relay.send(session.id, "synthetic task");
  const initial = await until(async () => { const result = await f.relay.modelsCache.get("grok", { project: f.project }); return result.models.some(model => model.efforts?.length) && result; });
  assert.deepEqual(initial.models.find(model => model.id === "opaque-model-a").efforts, ["low", "high"]);
  assert.deepEqual(initial.models.find(model => model.id === "opaque-model-b").efforts, []);
  assert.equal(initial.nativeMetadata.nativeId, session.nativeId); assert.equal(initial.nativeMetadata.agentVersion, "synthetic-1.0");
  assert.deepEqual(f.calls, ["session/new", "prompt"]); await until(() => f.events.some(event => event.project === f.project));
  const callback = f.callbacks[0];
  callback({ models: { currentModelId: "opaque-model-a", availableModels: [{ modelId: "opaque-model-a", _meta: { reasoningEfforts: ["medium"] } }] } },
    { source: "config_option_update", nativeId: "wrong-native-id", agentInfo: { version: "synthetic-1.0" } });
  assert.deepEqual((await f.relay.modelsCache.get("grok", { project: f.project })).models[0].efforts, ["low", "high"]);
  callback({ models: { currentModelId: "opaque-model-b", availableModels: [{ modelId: "opaque-model-a" }, { modelId: "opaque-model-b" }] },
    configOptions: [{ id: "model", category: "model", type: "select", currentValue: "opaque-model-b", options: [{ value: "opaque-model-a" }, { value: "opaque-model-b" }] },
      { id: "effort", category: "thought_level", type: "select", currentValue: "medium", options: [{ value: "medium", name: "Medium" }] }] },
    { source: "config_option_update", nativeId: session.nativeId, agentInfo: { version: "synthetic-1.0" } });
  const updated = await until(async () => { const result = await f.relay.modelsCache.get("grok", { project: f.project }); return result.currentModel === "opaque-model-b" && result; });
  assert.deepEqual(updated.models.find(model => model.id === "opaque-model-b").efforts, ["medium"]);
  assert.equal(updated.currentEffort, "medium"); assert.equal(f.calls.length, 2);
  await f.relay.releaseIdleRuntime(session.id); await f.relay.send(session.id, "synthetic resume");
  assert.deepEqual(f.calls, ["session/new", "prompt", "session/load", "prompt"]); assert.equal(f.callbacks.length, 2);
  callback(state(["max"]), { source: "config_option_update", nativeId: session.nativeId, agentInfo: { version: "synthetic-1.0" } });
  const resumed = await f.relay.modelsCache.get("grok", { project: f.project }); assert.deepEqual(resumed.models[0].efforts, ["low", "high"]);
  const creations = f.callbacks.length;
  f.relay.store.state.connections.grok.command = "synthetic-changed-connection";
  const changed = await f.relay.getModels("grok", { project: f.project });
  assert.equal(changed.nativeMetadata, undefined); assert.equal(changed.models.some(model => model.efforts?.length), false);
  assert.equal(f.callbacks.length, creations);
});

test("legitimate exact-session model_update callback updates the model catalog", async t => {
  const f = await relayFixture(t), session = f.create(); await f.relay.send(session.id, "synthetic initial task");
  await until(() => f.events.some(event => event.nativeMetadata?.source === "session/new"));
  f.callbacks[0]({ models: { currentModelId: "opaque-model-b", availableModels: [{ modelId: "opaque-model-b", _meta: { reasoningEfforts: ["wire-max"] } }] } },
    { source: "model_update", nativeId: session.nativeId, agentInfo: { version: "synthetic-1.0" } });
  const event = await until(() => f.events.find(item => item.nativeMetadata?.source === "model_update"));
  assert.equal(event.currentModel, "opaque-model-b"); assert.deepEqual(event.models.find(model => model.id === "opaque-model-b").efforts, ["wire-max"]);
  assert.deepEqual(f.calls, ["session/new", "prompt"]);
});

test("explicit ACP refresh entries bind to the exact connection and ordinary GET after a change is cache-only", async t => {
  const f = await temp(t); let bindingVersion = "connection-v1", explicitStarts = 0, implicitStarts = 0; const reads = [];
  const options = { dataDir: f.dir, getBindingVersion: () => bindingVersion, readModels: async (id, opts) => {
    reads.push(opts.nativeCacheOnly);
    if (opts.nativeCacheOnly) return { engineId: id, protocol: "acp", models: [], catalogScope: "project", catalogSource: "native-cache-unavailable", error: null };
    explicitStarts++; if (!opts.force) implicitStarts++;
    return { engineId: id, protocol: "acp", ...state(), catalogScope: "project", catalogSource: "acp-session-model-state", error: null };
  } }; let cache = createModelsCache(options); f.close.push(cache);
  const first = await cache.refresh("grok", { project: f.project }); assert.deepEqual(first.models[0].efforts, ["low", "high"]);
  assert.equal((await cache.get("grok", { project: f.project })).models[0].efforts.length, 2);
  await cache.close(); cache = createModelsCache(options); f.close.push(cache);
  assert.deepEqual((await cache.get("grok", { project: f.project })).models[0].efforts, ["low", "high"]);
  bindingVersion = "connection-v2";
  const changed = await cache.get("grok", { project: f.project }); assert.deepEqual(changed.models, []);
  assert.deepEqual(reads, [false, true]); assert.equal(explicitStarts, 1); assert.equal(implicitStarts, 0);
  const saved = JSON.parse(fs.readFileSync(path.join(f.dir, "cache/models.json"), "utf8"));
  assert.equal(saved.entries[0].bindingVersion, "connection-v2");
});

test("an ACP refresh completing after a connection change cannot publish or cache the old choices", async t => {
  const f = await temp(t); let bindingVersion = "connection-v1", release, started;
  const began = new Promise(resolve => { started = resolve; }); let explicitStarts = 0;
  const cache = createModelsCache({ dataDir: f.dir, getBindingVersion: () => bindingVersion, readModels: async (id, opts) => {
    if (opts.nativeCacheOnly) return { engineId: id, protocol: "acp", models: [], error: null };
    explicitStarts++; started(); await new Promise(resolve => { release = resolve; });
    return { engineId: id, protocol: "acp", ...state(), catalogSource: "acp-session-model-state", catalogScope: "project", error: null };
  } }); f.close.push(cache);
  const pending = cache.refresh("grok", { project: f.project }); const rejected = assert.rejects(pending, { statusCode: 409 });
  await began; bindingVersion = "connection-v2"; release(); await rejected;
  assert.deepEqual((await cache.get("grok", { project: f.project })).models, []); assert.equal(explicitStarts, 1);
  const disk = fs.readFileSync(path.join(f.dir, "cache/models.json"), "utf8"); assert.equal(disk.includes("opaque-model-a"), false);
});

test("connection changes while ACP catalog persistence is suspended reject without publishing or falling back to an engine-wide entry", async t => {
  const f = await temp(t), events = []; let bindingVersion = "connection-v1", starts = 0;
  const cache = createModelsCache({ dataDir: f.dir, getBindingVersion: () => bindingVersion, onUpdated: event => events.push(event),
    readModels: async (id, opts) => {
      if (opts.nativeCacheOnly) return { engineId: id, protocol: "acp", models: [{ id: "public-directory-model", efforts: [] }],
        catalogSource: "grok-cli-model-list", catalogScope: "engine", error: null };
      starts++; return { engineId: id, protocol: "acp", ...state(), catalogSource: "acp-session-model-state", catalogScope: "project", error: null };
    } }); f.close.push(cache);
  await cache.get("grok", { project: path.join(f.dir, "public-catalog-project") });
  const eventCount = events.length, rename = fs.promises.rename; let release, started, gated = false;
  const began = new Promise(resolve => { started = resolve; });
  fs.promises.rename = async function (from, to) {
    if (!gated && starts > 0 && path.resolve(to) === path.join(f.dir, "cache/models.json")) { gated = true; started(); await new Promise(resolve => { release = resolve; }); }
    return rename.call(this, from, to);
  };
  t.after(() => { fs.promises.rename = rename; });
  const pending = cache.refresh("grok", { project: f.project });
  const rejected = assert.rejects(pending, { statusCode: 409, code: "MODELS_CONNECTION_CHANGED" });
  await began; const eventCountBeforeChange = events.length; bindingVersion = "connection-v2"; release();
  try { await rejected; } finally { fs.promises.rename = rename; }
  assert.equal(events.length, eventCountBeforeChange); assert.equal(starts, 1);
  assert.equal(eventCountBeforeChange, eventCount + 1);
  assert.equal(events.at(-1).discovery.status, "running");
  const current = await cache.get("grok", { project: f.project });
  assert.equal(current.models.some(model => model.id === "opaque-model-a"), false);
  assert.deepEqual(current.models[0].efforts, []); assert.equal(starts, 1);
});

test("legacy unbound ACP project choices are not reused while engine-wide local catalogs remain compatible", async t => {
  const f = await temp(t), file = path.join(f.dir, "cache/models.json"); fs.mkdirSync(path.dirname(file), { recursive: true });
  const fetchedAt = new Date().toISOString();
  fs.writeFileSync(file, JSON.stringify({ version: 1, entries: [
    { engineId: "grok", project: f.project, fetchedAt, data: { protocol: "acp", ...state(), catalogSource: "acp-session-model-state", catalogScope: "project" } },
    { engineId: "codex", project: f.project, fetchedAt, data: { protocol: "codex", models: [{ id: "local-exact", efforts: ["high"] }], catalogSource: "codex-local-cache", catalogScope: "engine" } },
  ] }));
  let reads = 0; const cache = createModelsCache({ dataDir: f.dir, getBindingVersion: () => "connection-v2", readModels: async (id, opts) => {
    reads++; assert.equal(opts.nativeCacheOnly, true); return { engineId: id, protocol: "acp", models: [], error: null };
  } }); f.close.push(cache);
  assert.deepEqual((await cache.get("grok", { project: f.project })).models, []);
  const local = await cache.get("codex", { project: path.join(f.dir, "different-project") }); assert.deepEqual(local.models[0].efforts, ["high"]); assert.equal(reads, 1);
});
