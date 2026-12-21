"use strict";
// Isolated server/cache metadata only. No native process or credential values.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createMemoryVault } = require("../lib/model-sources");
test("state boot hydrates exact public model catalogs and sources without probing, creating engines or reading a credential", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-catalog-bootstrap-"));
  const project = path.join(dir, "synthetic-project"), other = path.join(dir, "other-project");
  const rows = [{ id: "grok", protocol: "acp", found: true, command: "synthetic-command", versionText: "synthetic-version" }];
  const scanner = { peek: () => rows, status: () => ({ scanning: false }), subscribe: () => () => {},
    close: async () => {}, scan: async () => rows, scanHarnessesAsync: async () => [], isFile: async () => true,
    resolveEngine: async () => { throw Error("NO_ENGINE_RESOLUTION"); }, commandFor: async () => { throw Error("NO_ENGINE_RESOLUTION"); } };
  let factories = 0, credentialReads = 0, readers = 0;
  const vault = createMemoryVault(), get = vault.get.bind(vault); vault.get = async id => { credentialReads++; return get(id); };
  const relay = createRelay({ dataDir: dir, noModelCalls: true, modelSourceVault: vault, engineScanner: scanner, harnessScanner: scanner,
    skillRoots: [], mcpSources: [], artifactTimer: false, schedules: { timer: false },
    createGrok: () => { factories++; throw Error("NO_ENGINE_FACTORY"); } });
  const server = createAppServer({ relay, publicDir: dir, port: 0 });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await relay.close();
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir())); assert.match(path.basename(dir), /^mh-catalog-bootstrap-/);
    fs.rmSync(dir, { recursive: true }); });
  relay.patchSettings({ defaultProject: project });
  relay.registry.models = async () => { readers++; throw Error("NO_CATALOG_READ_DURING_BOOT"); };
  await relay.modelSources.upsert({ name: "Synthetic source", kind: "openai-compatible", api: "openai-completions",
    baseUrl: "https://example.invalid/v1", executionTopology: "unknown", models: [{ id: "saved-api-model" }], credential: "synthetic-private-value" });
  const publish = (target, model, effort) => relay.modelsCache.observeNative("grok", {
    currentModel: model, currentEffort: effort, models: [{ id: model, name: model, efforts: [effort], supportedEfforts: [{ id: effort, name: effort }] }]
  }, { project: target, bindingVersion: relay._modelMetadataBinding("grok"), nativeId: "synthetic-native-" + model, source: "session/new", agentVersion: "synthetic-version" });
  await publish(project, "model-a", "high"); await publish(other, "model-b", "low");
  const sync = relay.snapshot(); assert.ok(!sync.then); assert.equal(sync.modelCatalogs, undefined);
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/state`);
  assert.equal(response.status, 200); const text = await response.text(); assert.ok(!text.includes("synthetic-private-value"));
  const state = JSON.parse(text); assert.equal(state.modelCatalogDefaultProject, project);
  assert.equal(state.modelSources[0].models[0].id, "saved-api-model"); assert.equal(state.modelSources[0].hasCredential, true);
  const a = state.modelCatalogs.find(row => row.project === project), b = state.modelCatalogs.find(row => row.project === other);
  assert.deepEqual(a.models[0].efforts, ["high"]); assert.deepEqual(b.models[0].efforts, ["low"]);
  assert.equal(a.authValidated, false); assert.equal(factories, 0); assert.equal(readers, 0); assert.equal(credentialReads, 0);
  assert.equal(relay.jobs.size, 0); assert.equal(relay.runtimes.size, 0);
  relay.modelsCache.publicSnapshot = async () => { throw Error("synthetic-private-diagnostic"); };
  relay.modelSources.list = async () => { throw Error("synthetic-private-diagnostic"); };
  const degraded = await fetch(`http://127.0.0.1:${server.address().port}/api/state`);
  assert.equal(degraded.status, 200); const degradedText = await degraded.text();
  assert.ok(!degradedText.includes("synthetic-private-diagnostic"));
  const degradedState = JSON.parse(degradedText);
  assert.equal(degradedState.settings.defaultProject, project);
  assert.equal(degradedState.modelCatalogBootstrapError.code, "MODEL_CATALOG_BOOTSTRAP_FAILED");
  assert.equal(degradedState.modelSourceBootstrapError.code, "MODEL_SOURCE_BOOTSTRAP_FAILED");
  assert.equal(degradedState.modelSources, undefined); assert.equal(degradedState.modelCatalogs, undefined);
});

test("resolution knowledge differentiates a cold scanner from a confirmed missing CLI without probing", () => {
  const { createEngineRegistry } = require("../lib/engines");
  let rows = [];
  const registry = createEngineRegistry({ getConnections: () => ({ grok: { enabled: true, command: "synthetic-command" } }),
    engineScanner: { peek: () => rows, status: () => ({ scanning: false }), close: async () => {} } });
  assert.equal(registry.modelResolutionKnown("grok"), false);
  rows = [{ id: "grok", found: false, command: "synthetic-command" }];
  assert.equal(registry.modelResolutionKnown("grok"), true);
});
