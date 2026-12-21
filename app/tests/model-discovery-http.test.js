"use strict";
// Real isolated HTTP and production Relay/cache; catalog reader is synthetic.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createMemoryVault } = require("../lib/model-sources");

async function fixture(t, relayOptions = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-discovery-http-"));
  const scanner = { peek: () => [], scan: async () => [], scanHarnessesAsync: async () => [],
    status: () => ({ scanning: false }), subscribe: () => () => {}, isFile: async () => false,
    commandFor: async () => null, resolveEngine: async () => null, close: async () => {} };
  const relay = createRelay({ dataDir: dir, noModelCalls: true, modelSourceVault: createMemoryVault(),
    skillRoots: [], mcpSources: [], artifactTimer: false, schedules: { timer: false },
    engineScanner: scanner, harnessScanner: scanner, resolveEngines: () => [], ...relayOptions });
  const server = createAppServer({ relay, publicDir: dir, port: 0 });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await relay.close();
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    assert.match(path.basename(dir), /^mh-discovery-http-/); fs.rmSync(dir, { recursive: true }); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const call = (route, method = "GET", body, requestOrigin = origin) => fetch(origin + route, {
    method, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(requestOrigin ? { origin: requestOrigin } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { relay, call, project: path.join(dir, "synthetic-project") };
}

test("automatic model discovery is same-origin, once per binding, cache-only on GET and accepts no task/credential parameters", async t => {
  const f = await fixture(t); let live = 0, passive = 0;
  f.relay.registry.modelDiscoveryState = () => ({ status: "not_started", canDiscover: true });
  f.relay.registry.modelResolutionKnown = () => true;
  f.relay.registry.models = async (id, options) => {
    assert.equal(id, "grok"); assert.equal(options.project, f.project);
    if (options.nativeCacheOnly) { passive++; return { engineId: id, protocol: "acp", models: [], catalogScope: "project",
      catalogSource: "not-loaded", error: { code: "MODEL_CATALOG_NOT_LOADED", message: "Synthetic cold cache" } }; }
    live++; assert.equal(options.metadataDiscovery, true);
    return { engineId: id, protocol: "acp", models: [{ id: "synthetic-exact-id", supportedEfforts: [] }],
      currentModel: null, currentEffort: null, complete: true, advertised: true,
      catalogOnly: true, authValidated: false, catalogScope: "project", catalogSource: "acp-session-model-state", error: null };
  };
  const route = "/api/engines/grok/models/discover", body = { project: f.project };
  assert.equal((await f.call(route, "POST", body, null)).status, 403);
  assert.equal((await f.call(route, "POST", body, "https://foreign.invalid")).status, 403);
  for (const invalid of [[], { ...body, force: true }, { ...body, prompt: "not allowed" }, { ...body, credential: "synthetic-never-read" }]) {
    assert.equal((await f.call(route, "POST", invalid)).status, 400);
  }
  assert.equal(live, 0);
  const cached = await f.call("/api/engines/grok/models?project=" + encodeURIComponent(f.project));
  assert.equal(cached.status, 200); assert.equal(live, 0); assert.equal(passive, 1);
  const responses = await Promise.all([f.call(route, "POST", body), f.call(route, "POST", body)]);
  for (const response of responses) { assert.equal(response.status, 200); const data = await response.json();
    assert.equal(data.discovery.status, "ready"); assert.equal(data.authValidated, false);
    assert.equal(data.models[0].id, "synthetic-exact-id"); }
  assert.equal(live, 1);
  assert.equal((await f.call(route, "POST", body)).status, 200);
  const after = await (await f.call("/api/engines/grok/models?project=" + encodeURIComponent(f.project))).json();
  assert.equal(after.models[0].id, "synthetic-exact-id"); assert.equal(after.discovery.status, "ready"); assert.equal(live, 1);
  assert.equal(f.relay.jobs.size, 0); assert.equal(f.relay.runtimes.size, 0);
  const cleanupState = { remaining: 1, handles: [{ engineId: "grok", state: "close_failed" }],
    warnings: [{ engineId: "grok", code: "MODEL_DISCOVERY_CLEANUP_FAILED", cleanupVerified: false }] };
  f.relay.registry.temporaryAdapterStatus = () => cleanupState;
  const resources = await (await f.call("/api/runtimes")).json();
  assert.deepEqual(resources.metadataDiscovery, cleanupState);
  assert.equal(resources.runtimes.length, 0);
});

test("Pi discovery reads saved enabled models without provider catalog or inference requests", async t => {
  const f = await fixture(t); let providerRequests = 0;
  f.relay.modelSources.discover = async () => { providerRequests++; throw Error("PROVIDER_REQUEST_FORBIDDEN"); };
  const saved = await f.call("/api/model-sources", "POST", { name: "Synthetic saved source", kind: "openai-compatible", api: "openai-completions",
    baseUrl: "https://example.invalid/v1", executionTopology: "unknown", models: [{ id: "saved-opaque-id", name: "Saved model" }], credential: "synthetic-only-key" });
  assert.equal(saved.status, 200);
  const response = await f.call("/api/engines/pi/models/discover", "POST", { project: f.project });
  assert.equal(response.status, 200); const text = await response.text(); assert.ok(!text.includes("synthetic-only-key"));
  const data = JSON.parse(text); assert.equal(data.discovery.status, "ready");
  assert.ok(data.models.some(model => model.id === "saved-opaque-id"));
  assert.equal(providerRequests, 0); assert.equal(f.relay.jobs.size, 0); assert.equal(f.relay.runtimes.size, 0);
});

test("resolved installation identity invalidates negative catalog scope without losing metadata learned during adapter creation", async t => {
  const f = await fixture(t); let row = { id: "grok", found: false, command: null, versionText: "" };
  f.relay.registry.list = () => [row];
  const missing = f.relay._modelMetadataBinding("grok");
  row = { ...row, found: true, command: "synthetic-installed-command" };
  assert.notEqual(f.relay._modelMetadataBinding("grok"), missing);
  row = { ...row, found: false, command: null };
  const metadata = { models: { currentModelId: "synthetic-runtime-model", availableModels: [{ modelId: "synthetic-runtime-model", _meta: { reasoningEfforts: ["opaque-high"] } }] } };
  f.relay._createAdapter = async (engine, options) => {
    assert.equal(engine, "grok"); row = { ...row, found: true, command: "synthetic-installed-command" };
    return { currentModel: "synthetic-runtime-model", async start() {}, async initialize() {},
      async sessionNew() { options.onModelMetadata(metadata, { nativeId: "synthetic-native-created", source: "session/new" });
        return { ...metadata, sessionId: "synthetic-native-created" }; },
      async sessionPrompt() { return { status: "completed", text: "synthetic-only" }; }, async close() {} };
  };
  f.relay.patchSettings({ autoCollectArtifacts: false });
  const session = f.relay.createSession({ engine: "grok", project: f.project });
  await f.relay._ensureAdapter(session, { engine: "grok", executionMode: "read-only" });
  let result;
  for (let i = 0; i < 100; i++) { result = await f.relay.getModels("grok", { project: f.project });
    if (result.nativeMetadata) break; await new Promise(resolve => setTimeout(resolve, 5)); }
  assert.equal(result.nativeMetadata?.nativeId, "synthetic-native-created");
  assert.deepEqual(result.models.find(model => model.id === "synthetic-runtime-model").efforts, ["opaque-high"]);
});

test("POST /api/runtimes/cleanup-temporary enforces same-origin, clears stuck temporary handles, and task submission returns 409 definite rejection", async t => {
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
  let allowClose = false;
  const f = await fixture(t, {
    noModelCalls: false,
    createGrok: () => ({
      initializeResult: { agentCapabilities: { promptCapabilities: { image: true } } },
      agentCapabilities() { return this.initializeResult.agentCapabilities; },
      async start() {},
      async initialize() {},
      async sessionNew() { return { sessionId: "synthetic-acp-cleanup-session" }; },
      async sessionPrompt() { return { stopReason: "end_turn", text: "synthetic-ok" }; },
      async close() {
        return { exited: allowClose, processExitConfirmed: allowClose, cleanupVerified: allowClose };
      },
    }),
  });
  fs.mkdirSync(f.project, { recursive: true });
  f.relay.patchSettings({ autoCollectArtifacts: false });
  const session = f.relay.createSession({ engine: "grok", project: f.project, executionMode: "read-only" });
  const uploaded = f.relay.addAttachment(session.id, { name: "image.png", mime: "image/png", data: PNG });

  // Same-origin and body validation on POST /api/runtimes/cleanup-temporary.
  assert.equal((await f.call("/api/runtimes/cleanup-temporary", "POST", {}, null)).status, 403);
  assert.equal((await f.call("/api/runtimes/cleanup-temporary", "POST", {}, "https://foreign.invalid")).status, 403);
  for (const invalid of [[], { engine: 123 }, { unexpected: true }]) {
    assert.equal((await f.call("/api/runtimes/cleanup-temporary", "POST", invalid)).status, 400);
  }

  // First ACP image task submission fails temporary cleanup -> 409 definite pre-accept rejection, 0 tasks created.
  const firstRes = await f.call(`/api/sessions/${encodeURIComponent(session.id)}/tasks`, "POST", {
    text: "修复",
    attachments: [uploaded.id],
  });
  assert.equal(firstRes.status, 409);
  const firstBody = await firstRes.json();
  assert.equal(firstBody.code, "MODEL_DISCOVERY_CLEANUP_FAILED");
  assert.equal(firstBody.accepted, false);
  assert.equal(firstBody.taskCreated, false);
  assert.equal(firstBody.receiptUnknown, false);
  assert.equal(firstBody.engineId, "grok");
  assert.equal(firstBody.cleanupEndpoint, "/api/runtimes/cleanup-temporary");
  assert.equal(Object.keys(f.relay.store.state.tasks).length, 0);

  // Second submission hits persistent stuck handle -> 409 MODEL_DISCOVERY_CLEANUP_REQUIRED, still 0 tasks created.
  const secondRes = await f.call(`/api/sessions/${encodeURIComponent(session.id)}/tasks`, "POST", {
    text: "修复",
    attachments: [uploaded.id],
  });
  assert.equal(secondRes.status, 409);
  const secondBody = await secondRes.json();
  assert.equal(secondBody.code, "MODEL_DISCOVERY_CLEANUP_REQUIRED");
  assert.equal(secondBody.accepted, false);
  assert.equal(secondBody.taskCreated, false);
  assert.equal(secondBody.receiptUnknown, false);
  assert.equal(secondBody.engineId, "grok");
  assert.equal(secondBody.cleanupEndpoint, "/api/runtimes/cleanup-temporary");
  assert.equal(Object.keys(f.relay.store.state.tasks).length, 0);

  // Explicit cleanup retry while still stuck returns 409 with cleaned: false and current metadataDiscovery.
  const failedCleanupRes = await f.call("/api/runtimes/cleanup-temporary", "POST", { engine: "grok" });
  assert.equal(failedCleanupRes.status, 409);
  const failedCleanup = await failedCleanupRes.json();
  assert.equal(failedCleanup.cleaned, false);
  assert.equal(failedCleanup.code, "MODEL_DISCOVERY_CLEANUP_FAILED");
  assert.equal(failedCleanup.accepted, false);
  assert.equal(failedCleanup.taskCreated, false);
  assert.equal(failedCleanup.receiptUnknown, false);
  assert.equal(failedCleanup.metadataDiscovery.remaining, 1);

  // Once the handle can exit cleanly, POST /api/runtimes/cleanup-temporary clears it -> 200 { cleaned: true }.
  allowClose = true;
  const okCleanupRes = await f.call("/api/runtimes/cleanup-temporary", "POST", { engine: "grok" });
  assert.equal(okCleanupRes.status, 200);
  const okCleanup = await okCleanupRes.json();
  assert.equal(okCleanup.cleaned, true);
  assert.equal(okCleanup.engineId, "grok");
  assert.equal(okCleanup.metadataDiscovery.remaining, 0);

  // Subsequent image submission now succeeds cleanly (202 Accepted) and creates the task.
  const acceptedRes = await f.call(`/api/sessions/${encodeURIComponent(session.id)}/tasks`, "POST", {
    text: "修复",
    attachments: [uploaded.id],
  });
  assert.equal(acceptedRes.status, 202);
  const accepted = await acceptedRes.json();
  assert.ok(accepted.task && accepted.task.id);
  for (let i = 0; i < 100; i++) {
    const task = f.relay.store.state.tasks[accepted.task.id];
    if (task && ["completed", "failed", "cancelled"].includes(task.status)) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
});
