"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { readLocalNativeCatalog } = require("../lib/native-models");
const { createModelsCache, MODELS_TTL_MS } = require("../lib/models-cache");
const { createEngineRegistry } = require("../lib/engines");

async function directory(t) {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mh-native-catalog-"));
  t.after(async () => {
    assert.ok(path.resolve(root).startsWith(path.join(os.tmpdir(), "mh-native-catalog-")));
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  return root;
}
async function savedCodex(t, extra = {}) {
  const root = await directory(t);
  const raw = { fetched_at: "2026-10-25T00:00:00.000Z", client_version: "0.synthetic", identity: { account: "PRIVATE_ACCOUNT_MARKER" },
    models: [{ slug: "exact-native-model", display_name: "Native choice", default_reasoning_level: "high",
      supported_reasoning_levels: [{ effort: "low", description: "Lower" }, { effort: "high", description: "Higher" }],
      visibility: "list", supported_in_api: false, input_modalities: ["text", "image"], context_window: 200000,
      supports_reasoning_effort_updates: true, model_messages: { base_instructions: "PRIVATE_INSTRUCTIONS_MARKER" }, credential: "PRIVATE_CREDENTIAL_MARKER" },
    { slug: "hidden-choice", visibility: "hide", supported_reasoning_levels: [{ effort: "unknown-effort" }] }], ...extra };
  await fs.promises.writeFile(path.join(root, "models_cache.json"), JSON.stringify(raw));
  return root;
}

test("native-only GET catalog misses do not create a native adapter or CLI", async t => {
  let adapters = 0;
  const registry = createEngineRegistry({ resolveEngines: () => [], getConnections: () => ({ claude: { protocol: "acp", command: "must-not-execute" } }),
    createCodex() { adapters++; throw new Error("must not start native catalog"); } });
  const dir = await directory(t);
  const cache = createModelsCache({ dataDir: dir, readModels: (id, opts) => registry.models(id, opts) });
  t.after(() => cache.close());
  const result = await cache.get("claude", { project: dir });
  assert.equal(adapters, 0);
  assert.deepEqual(result.models, []);
  assert.equal(result.error.code, "MODEL_CATALOG_NOT_LOADED");
  assert.equal(result.authValidated, false);
});

test("Codex local catalog copies exact model efforts and capabilities, never account or instructions", async t => {
  const codexHome = await savedCodex(t);
  const catalog = await readLocalNativeCatalog("codex", { codexHome, now: () => Date.parse("2026-10-25T00:01:00Z") });
  assert.equal(catalog.catalogSource, "codex-local-cache");
  assert.equal(catalog.catalogScope, "engine");
  assert.equal(catalog.models.length, 1);
  const model = catalog.models[0];
  assert.equal(model.id, "exact-native-model");
  assert.deepEqual(model.efforts, ["low", "high"]);
  assert.equal(model.defaultEffort, "high");
  assert.deepEqual(model.inputModalities, ["text", "image"]);
  assert.equal(model.supportsReasoningEffortUpdates, true);
  assert.equal(model.isDefault, false, "priority/model name do not prove selected default");
  assert.equal(catalog.currentModel, null);
  assert.equal(catalog.currentEffort, null);
  assert.equal(catalog.authValidated, false);
  assert.equal(catalog.stale, false);
  assert.equal(JSON.stringify(catalog).includes("PRIVATE_"), false);
  const stale = await readLocalNativeCatalog("codex", { codexHome, now: () => Date.parse("2026-10-26T00:00:00Z") });
  assert.equal(stale.stale, true);
  assert.deepEqual(stale.models, catalog.models);
});

test("local catalog ignores invalid metadata and never invents model efforts", async t => {
  const codexHome = await savedCodex(t, { fetched_at: "invalid", models: [{ slug: "test-name-high", display_name: "Test", default_reasoning_level: "high" }] });
  const catalog = await readLocalNativeCatalog("codex", { codexHome });
  assert.deepEqual(catalog.models[0].efforts, []);
  assert.equal(catalog.models[0].defaultEffort, null);
  assert.equal(catalog.stale, true);
  assert.equal(catalog.catalogFetchedAt, null);
  assert.equal(await readLocalNativeCatalog("grok", { codexHome }), null);
});

test("malformed, absent and symlink local cache does not inspect other files", async t => {
  const codexHome = await directory(t);
  await fs.promises.writeFile(path.join(codexHome, "auth.json"), "PRIVATE_AUTH_DO_NOT_READ");
  assert.equal(await readLocalNativeCatalog("codex", { codexHome }), null);
  await fs.promises.writeFile(path.join(codexHome, "models_cache.json"), "not json");
  assert.equal(await readLocalNativeCatalog("codex", { codexHome }), null);
  await fs.promises.unlink(path.join(codexHome, "models_cache.json"));
  await fs.promises.symlink(path.join(codexHome, "auth.json"), path.join(codexHome, "models_cache.json"));
  assert.equal(await readLocalNativeCatalog("codex", { codexHome }), null);
});

test("models cache shares only explicit engine-scoped native catalogs across projects and restart", async t => {
  const dataDir = await directory(t);
  let calls = 0;
  const readModels = async () => { calls++; return { engineId: "codex", protocol: "codex", catalogSource: "codex-local-cache", catalogScope: "engine",
    authValidated: false, models: [{ id: "synthetic", efforts: ["low", "high"] }], error: null }; };
  const cache = createModelsCache({ dataDir, readModels });
  t.after(() => cache.close());
  await cache.get("codex", { project: path.join(dataDir, "one") });
  const second = await cache.get("codex", { project: path.join(dataDir, "two") });
  assert.equal(calls, 1);
  assert.equal(second.cached, true);
  await cache.close();
  const reloaded = createModelsCache({ dataDir, readModels: async () => { throw new Error("persisted engine scope should avoid reads"); } });
  t.after(() => reloaded.close());
  assert.equal((await reloaded.get("codex", { project: path.join(dataDir, "three") })).models[0].id, "synthetic");
});

test("project ACP catalogs remain isolated and automatic stale reads are cache-only", async t => {
  const dataDir = await directory(t);
  let now = 0;
  const calls = [];
  const cache = createModelsCache({ dataDir, now: () => now, readModels: async (id, opts) => {
    calls.push(opts); return { engineId: id, models: [{ id: path.basename(opts.project) }], catalogScope: "project", error: null };
  } });
  t.after(() => cache.close());
  const one = path.join(dataDir, "one"), two = path.join(dataDir, "two");
  await cache.get("claude", { project: one });
  assert.equal((await cache.get("claude", { project: two })).models[0].id, "two");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].nativeCacheOnly, true);
  now = MODELS_TTL_MS + 1;
  const stale = await cache.get("claude", { project: one });
  assert.equal(stale.stale, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls[2].nativeCacheOnly, true);
  await cache.refresh("claude", { project: one });
  assert.equal(calls.at(-1).nativeCacheOnly, false);
  assert.equal(calls.at(-1).force, true);
});

test("normal GET uses local Codex catalog and never starts catalog adapter", async t => {
  const codexHome = await savedCodex(t);
  let adapters = 0;
  const registry = createEngineRegistry({ resolveEngines: () => [], nativeModelCatalogOptions: { codexHome },
    createCodex() { adapters++; throw new Error("must not start native catalog"); } });
  const cache = createModelsCache({ dataDir: await directory(t), readModels: (id, opts) => registry.models(id, opts) });
  t.after(() => cache.close());
  const result = await cache.get("codex", { project: codexHome });
  assert.equal(adapters, 0);
  assert.equal(result.models[0].id, "exact-native-model");
  assert.deepEqual(result.models[0].efforts, ["low", "high"]);
});

test("Pi model directory is metadata-only and never creates or imports an SDK adapter", async () => {
  let metadataReads = 0, adapterCreates = 0;
  const modulePath = require.resolve("../../probes/adapters/pi-sdk");
  const loadedBefore = require.cache[modulePath];
  const registry = createEngineRegistry({ resolveEngines: () => [], createPi() { adapterCreates++; throw new Error("no Pi session may start"); },
    getModelSources: () => ({ async getModels(id) { assert.equal(id, "synthetic-source"); metadataReads++; return [{ id: "selected-model" }]; },
      resolve() { throw new Error("must not decrypt API Key"); }, list() { throw new Error("model metadata does not need vault status"); } }) });
  const result = await registry.models("pi", { sourceConnectionId: "synthetic-source" });
  assert.equal(result.models[0].id, "selected-model");
  assert.equal(result.catalogOnly, true);
  assert.equal(result.authValidated, false);
  assert.equal(metadataReads, 1);
  assert.equal(adapterCreates, 0);
  assert.equal(require.cache[modulePath], loadedBefore);
});

test("automatic misses for every native protocol never create an adapter", async t => {
  const missingHome = await directory(t);
  let adapters = 0;
  const failCreate = () => { adapters++; throw new Error("must not spawn engine"); };
  const registry = createEngineRegistry({ resolveEngines: () => [], nativeModelCatalogOptions: { codexHome: missingHome },
    createCodex: failCreate, createGrok: failCreate });
  t.after(() => registry.closeEngineDiscovery());
  for (const id of ["codex", "grok", "antigravity", "claude", "kimi", "gemini"]) {
    const result = await registry.models(id, { nativeCacheOnly: true });
    assert.equal(result.error.code, "MODEL_CATALOG_NOT_LOADED", id);
    assert.deepEqual(result.models, [], id);
  }
  assert.equal(adapters, 0);
});

test("explicit refresh following an in-flight cache-only miss still performs its own live read", async t => {
  const dataDir = await directory(t);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const calls = [];
  const cache = createModelsCache({ dataDir, readModels: async (id, opts) => {
    calls.push(opts.nativeCacheOnly);
    if (opts.nativeCacheOnly) { await gate; return { engineId: id, models: [], error: { code: "MODEL_CATALOG_NOT_LOADED" } }; }
    return { engineId: id, models: [{ id: "manually-refreshed" }], error: null };
  } });
  t.after(() => cache.close());
  const request = { project: dataDir };
  const automatic = cache.get("codex", request);
  const manual = cache.refresh("codex", request);
  release();
  assert.equal((await automatic).error.code, "MODEL_CATALOG_NOT_LOADED");
  assert.equal((await manual).models[0].id, "manually-refreshed");
  assert.deepEqual(calls, [true, false]);
});

test("closing while an explicit refresh waits behind a cache read never starts a late live reader", async t => {
  const dataDir = await directory(t);
  const calls = [];
  let started;
  const start = new Promise(resolve => { started = resolve; });
  const cache = createModelsCache({ dataDir, readModels: async (id, opts) => {
    calls.push(opts.nativeCacheOnly); started(); await new Promise(() => {});
  } });
  const automatic = cache.get("codex", { project: dataDir });
  await start;
  const manual = cache.refresh("codex", { project: dataDir });
  const settled = Promise.allSettled([automatic, manual]);
  await cache.close();
  assert.ok((await settled).every(result => result.status === "rejected"));
  assert.deepEqual(calls, [true]);
});

test("unrecognized engine scope sources cannot leak an ACP project catalog into another project", async t => {
  const dataDir = await directory(t);
  let calls = 0;
  const cache = createModelsCache({ dataDir, readModels: async id => ({ engineId: id,
    catalogScope: "engine", catalogSource: "acp-session-model-state", models: [{ id: `project-${++calls}` }] }) });
  t.after(() => cache.close());
  await cache.get("claude", { project: path.join(dataDir, "one") });
  const second = await cache.get("claude", { project: path.join(dataDir, "two") });
  assert.equal(second.models[0].id, "project-2");
  assert.equal(calls, 2);
});

test("manual engine-scoped refresh in another project replaces earlier shared catalog choices", async t => {
  const dataDir = await directory(t);
  let calls = 0;
  let now = 0;
  const cache = createModelsCache({ dataDir, now: () => now, readModels: async id => ({ engineId: id,
    catalogScope: "engine", catalogSource: "codex-local-cache", models: [{ id: `model-${++calls}` }] }) });
  t.after(() => cache.close());
  const first = { project: path.join(dataDir, "one") }, second = { project: path.join(dataDir, "two") };
  await cache.get("codex", first);
  now = 0; // Both reads can legitimately complete within the same timestamp.
  await cache.refresh("codex", second);
  assert.equal((await cache.get("codex", first)).models[0].id, "model-2");
  assert.equal(calls, 2);
});
