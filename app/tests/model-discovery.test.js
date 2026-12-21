"use strict";
// Independent synthetic metadata contracts only; guard forbids real child launch,
// remote traffic and CLI-auth reads. Not native CLI/model acceptance.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const { createModelsCache } = require("../lib/models-cache");
const { createEngineRegistry } = require("../lib/engines");
const data = id => ({ engineId: id, protocol: "codex", models: [{ id: "opaque-synthetic", efforts: [] }], error: null });
async function temp(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-model-discovery-")), resources = [];
  t.after(async () => { for (const item of resources) await item.close(); assert.equal(path.dirname(dir), path.resolve(os.tmpdir()));
    assert.match(path.basename(dir), /^mh-model-discovery-/); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, project: path.join(dir, "project"), resources }; }
const pause = () => new Promise(resolve => setTimeout(resolve, 5));
async function until(check) { for (let i = 0; i < 200; i++) { if (check()) return; await pause(); } throw new Error("SYNTHETIC_DISCOVERY_TIMEOUT"); }

test("passive GET never performs live discovery; one metadata discovery is shared, cached and restored", async t => {
  const f = await temp(t); let live = 0, passive = 0;
  const options = { dataDir: f.dir, getBindingVersion: () => "synthetic-binding", readModels: async (id, opts) => {
    if (opts.nativeCacheOnly) { passive++; return { ...data(id), models: [] }; }
    live++; assert.equal(opts.metadataDiscovery, true); return data(id);
  } };
  const cache = createModelsCache(options); f.resources.push(cache);
  assert.equal((await cache.get("codex", { project: f.project })).discovery.status, "not_started"); assert.equal(live, 0);
  const [a, b] = await Promise.all([cache.discover("codex", { project: f.project }), cache.discover("codex", { project: f.project })]);
  assert.equal(a.discovery.status, "ready"); assert.equal(b.discovery.status, "ready"); assert.equal(live, 1);
  assert.deepEqual(a.models, data("codex").models); assert.equal((await cache.get("codex", { project: f.project })).discovery.status, "ready");
  await cache.close(); const restored = createModelsCache(options); f.resources.push(restored);
  assert.equal((await restored.discover("codex", { project: f.project })).discovery.status, "ready"); assert.equal(live, 1); assert.equal(passive, 1);
});

test("empty, unsupported, auth and failure attempts persist negative results without automatic retries or private errors", async t => {
  for (const [label, raw, expected] of [["empty", { models: [], error: null }, "empty"],
    ["unsupported", { models: [], error: { code: "MODEL_LIST_UNSUPPORTED", message: "synthetic_private_payload" } }, "unsupported"],
    ["auth", { models: [], error: { code: "AUTH_REQUIRED", message: "synthetic_private_payload" } }, "auth_required"],
    ["failure", { models: [], error: { code: "UNKNOWN_NATIVE_CODE", message: "synthetic_private_payload" } }, "failed"]]) {
    const f = await temp(t); let live = 0; const options = { dataDir: f.dir, getBindingVersion: () => "binding", readModels: async () => { live++; return raw; } };
    const cache = createModelsCache(options); f.resources.push(cache);
    const first = await cache.discover(label, { project: f.project }); assert.equal(first.discovery.status, expected); assert.notEqual(first.discovery.status, "ready");
    assert.equal(JSON.stringify(first).includes("synthetic_private_payload"), false);
    await cache.get(label, { project: f.project }); await cache.discover(label, { project: f.project }); assert.equal(live, 1);
    await cache.close(); const restored = createModelsCache(options); f.resources.push(restored);
    assert.equal((await restored.discover(label, { project: f.project })).discovery.status, expected); assert.equal(live, 1);
    assert.equal(fs.readFileSync(path.join(f.dir, "cache/models.json"), "utf8").includes("synthetic_private_payload"), false);
    await restored.refresh(label, { project: f.project }); assert.equal(live, 2);
  }
});

test("metadata discovery serializes different projects and rechecks a queued connection before opening an engine", async t => {
  const f = await temp(t), binding = { first: "one", second: "one" }; let release, active = 0, maximum = 0; const live = [];
  const cache = createModelsCache({ dataDir: f.dir, getBindingVersion: id => binding[id], readModels: async (id, opts) => {
    assert.equal(opts.metadataDiscovery, true); active++; maximum = Math.max(maximum, active); live.push(id);
    if (id === "first") await new Promise(resolve => { release = resolve; }); active--; return data(id);
  } }); f.resources.push(cache);
  const first = cache.discover("first", { project: f.project }); await until(() => release);
  const second = cache.discover("second", { project: path.join(f.dir, "other") }); const rejected = assert.rejects(second, { code: "MODELS_CONNECTION_CHANGED" });
  await until(() => active === 1); binding.second = "two"; release(); await first; await rejected;
  assert.deepEqual(live, ["first"]); assert.equal(maximum, 1);
  await cache.discover("second", { project: path.join(f.dir, "other") }); assert.deepEqual(live, ["first", "second"]);
});

test("explicit refresh waits for overlapping automatic discovery and then reads once with force", async t => {
  const f = await temp(t), reads = [];
  let release;
  const cache = createModelsCache({ dataDir: f.dir, getBindingVersion: () => "binding", readModels: async (id, opts) => {
    reads.push(!!opts.force);
    if (!opts.force) await new Promise(resolve => { release = resolve; });
    return { ...data(id), models: [{ id: opts.force ? "fresh" : "previous" }] };
  } });
  f.resources.push(cache);
  const automatic = cache.discover("codex", { project: f.project });
  await until(() => release);
  const a = cache.refresh("codex", { project: f.project }), b = cache.refresh("codex", { project: f.project });
  release();
  const results = await Promise.all([automatic, a, b]);
  assert.deepEqual(results.map(r => r.models[0].id), ["previous", "fresh", "fresh"]);
  assert.deepEqual(reads, [false, true]);
});

test("refresh cannot report a cached success when the engine cannot be read", async t => {
  const f = await temp(t);
  let resolved = "binding", canDiscover = true, reads = 0;
  const cache = createModelsCache({ dataDir: f.dir, getBindingVersion: () => resolved,
    getBindingIdentity: () => ({ configuredBindingVersion: "same", resolvedBindingVersion: resolved }),
    getDiscoveryState: () => ({ canDiscover, status: canDiscover ? "not_started" : "unavailable" }),
    readModels: async id => { reads++; return data(id); } });
  f.resources.push(cache);
  const options = { project: f.project };
  await cache.refresh("codex", options);
  resolved = null;
  const pending = await cache.refresh("codex", options);
  assert.equal(pending.error.code, "MODELS_IDENTITY_PENDING");
  assert.equal(pending.models.length, 1);
  resolved = "binding"; canDiscover = false;
  const unavailable = await cache.refresh("codex", options);
  assert.equal(unavailable.error.code, "ENGINE_UNAVAILABLE");
  assert.equal(unavailable.models.length, 1);
  assert.equal(reads, 1);
});

function registry(t, overrides = {}) {
  const calls = { starts: 0, lists: 0, sessions: 0, prompts: 0, threads: 0, auth: 0, closes: 0, options: [] };
  const factory = opts => { calls.options.push(opts); return {
    initializeResult: { protocolVersion: 1, authMethods: [{ id: "token" }] }, async start() { calls.starts++; }, async initialize() {}, pickAuthMethod: () => "token",
    async authenticate() { calls.auth++; throw new Error("DISCOVERY_MUST_NOT_AUTHENTICATE"); },
    async listModels() { calls.lists++; return { data: [{ id: "opaque-synthetic" }], complete: true }; },
    async threadStart() { calls.threads++; throw new Error("DISCOVERY_MUST_NOT_START_THREAD"); },
    async sessionNew(params) { calls.sessions++; assert.equal(params.yoloMode, false); assert.deepEqual(params.mcpServers, []);
      return { sessionId: "synthetic-catalog-session", models: { currentModelId: "opaque-synthetic", availableModels: [{ modelId: "opaque-synthetic" }] } }; },
    async runTurn() { calls.prompts++; throw new Error("PROMPT_FORBIDDEN"); }, async sessionPrompt() { calls.prompts++; throw new Error("PROMPT_FORBIDDEN"); },
    async close() { calls.closes++; return { closeRequested: true, exited: true, processExitConfirmed: true }; },
  }; };
  const connections = { codex: { enabled: true, protocol: "codex" }, grok: { enabled: true, protocol: "acp" },
    antigravity: { enabled: true, protocol: "acp", command: "synthetic-not-launched" } };
  const value = createEngineRegistry({ getConnections: () => connections, resolveEngines: () => [], createCodex: factory, createGrok: factory, ...overrides });
  t.after(async () => { await value.closeTemporaryAdapters(); await value.closeEngineDiscovery(); });
  return { value, calls, connections, factory };
}

test("Codex metadata discovery uses initialize plus model/list without thread, prompt or authentication", async t => {
  const f = registry(t); const result = await f.value.models("codex", { project: os.tmpdir(), metadataDiscovery: true });
  assert.equal(result.models[0].id, "opaque-synthetic"); assert.equal(f.calls.lists, 1); assert.equal(f.calls.threads, 0); assert.equal(f.calls.prompts, 0); assert.equal(f.calls.auth, 0);
  assert.equal(f.calls.closes, 1); assert.equal(f.calls.options[0].metadataOnly, true);
});

test("ACP and Antigravity discovery use the injected safe metadata path, readonly/noMCP/deny without authentication", async t => {
  const f = registry(t);
  for (const id of ["grok", "antigravity"]) {
    const result = await f.value.models(id, { project: os.tmpdir(), metadataDiscovery: true }); assert.equal(result.models[0].id, "opaque-synthetic");
  }
  assert.equal(f.calls.sessions, 2); assert.equal(f.calls.auth, 0); assert.equal(f.calls.prompts, 0); assert.equal(f.calls.threads, 0);
  assert.equal(f.calls.closes, 2); for (const opts of f.calls.options) { assert.equal(opts.metadataOnly, true); assert.equal(opts.executionMode, "read-only");
    assert.equal(await opts.onApproval({}), "decline"); assert.deepEqual(await opts.onPermission({}), { outcome: { outcome: "cancelled" } }); }
});

test("disabled and unknown native engines report unavailable/unsupported without creating an adapter", async t => {
  const f = registry(t); f.connections.grok.enabled = false;
  assert.equal((await f.value.models("grok", { metadataDiscovery: true })).discovery.status, "unavailable");
  assert.equal((await f.value.models("unknown", { metadataDiscovery: true })).discovery.status, "unsupported"); assert.equal(f.calls.starts, 0);
});

test("failed temporary close retains its handle, refuses successful discovery and permits shared shutdown retry", async t => {
  let closes = 0; const f = registry(t, { createCodex: () => ({ async start() {}, async initialize() {}, async listModels() { return { data: [{ id: "opaque" }] }; },
    async close() { closes++; return { closeRequested: true, exited: closes >= 3, processExitConfirmed: closes >= 3 }; } }) });
  const result = await f.value.models("codex", { metadataDiscovery: true }); assert.equal(result.discovery.status, "failed"); assert.equal(result.error.code, "MODEL_DISCOVERY_CLEANUP_FAILED");
  assert.equal(f.value.temporaryAdapterStatus().remaining, 1);
  const a = f.value.closeTemporaryAdapters(), b = f.value.closeTemporaryAdapters(); assert.strictEqual(a, b); await assert.rejects(a, { code: "MODEL_DISCOVERY_CLEANUP_FAILED" });
  assert.equal(f.value.temporaryAdapterStatus().remaining, 1); assert.equal(closes, 2);
  await f.value.closeTemporaryAdapters(); assert.equal(f.value.temporaryAdapterStatus().remaining, 0); assert.equal(closes, 3);
});

test("failed refresh keeps exact old catalog values but exposes and persists only safe discovery diagnostics", async t => {
  const f = await temp(t); let fail = false; const events = [];
  const cache = createModelsCache({ dataDir: f.dir, getBindingVersion: () => "binding", onUpdated: event => events.push(event), readModels: async id =>
    fail ? { models: [], error: { code: "PRIVATE_SYNTHETIC_CODE", message: "synthetic_private_payload" } } : data(id) }); f.resources.push(cache);
  const original = await cache.get("codex", { project: f.project }); fail = true;
  const refreshed = await cache.refresh("codex", { project: f.project }); assert.deepEqual(refreshed.models, original.models); assert.equal(refreshed.discovery.status, "failed");
  const history = await cache.get("codex", { project: f.project }); assert.equal(history.discovery.status, "failed");
  for (const value of [refreshed, history, events]) assert.equal(JSON.stringify(value).includes("synthetic_private_payload"), false);
  const disk = fs.readFileSync(path.join(f.dir, "cache/models.json"), "utf8"); assert.equal(disk.includes("synthetic_private_payload"), false); assert.equal(disk.includes("PRIVATE_SYNTHETIC_CODE"), false);
});

test("failed cleanup is negative-cached; manual refresh retries the old handle before opening a new helper", async t => {
  const f = await temp(t); let created = 0, closed = 0; const order = [];
  const r = registry(t, { createCodex: () => { created++; order.push("create"); return { async start() {}, async initialize() {},
    async listModels() { return { data: [{ id: "opaque" }] }; }, async close() { closed++; order.push("close"); return { closeRequested: true, exited: closed > 1, processExitConfirmed: closed > 1 }; } }; } });
  const cache = createModelsCache({ dataDir: f.dir, getBindingVersion: () => "binding", getDiscoveryState: id => r.value.modelDiscoveryState(id), readModels: (id, opts) => r.value.models(id, opts) }); f.resources.push(cache);
  const failed = await cache.discover("codex", { project: f.project }); assert.equal(failed.discovery.status, "failed"); assert.equal(r.value.temporaryAdapterStatus().remaining, 1);
  await cache.get("codex", { project: f.project }); await cache.discover("codex", { project: f.project }); assert.equal(created, 1);
  assert.equal((await cache.refresh("codex", { project: f.project })).discovery.status, "ready");
  assert.deepEqual(order, ["create", "close", "close", "create", "close"]); assert.equal(r.value.temporaryAdapterStatus().remaining, 0);
});

test("RPC method-not-found shape is unsupported and never triggers automatic authentication or a prompt", async t => {
  const f = registry(t, { createGrok: opts => ({ async start() {}, async initialize() {}, pickAuthMethod: () => "token",
    async authenticate() { throw new Error("AUTH_FORBIDDEN"); }, async sessionNew() { throw { rpcError: { code: -32601, message: "synthetic_private_payload" } }; },
    async close() { return { exited: true, processExitConfirmed: true }; } }) });
  const result = await f.value.models("grok", { metadataDiscovery: true }); assert.equal(result.discovery.status, "unsupported"); assert.equal(result.error.code, "MODEL_LIST_UNSUPPORTED");
  assert.equal(JSON.stringify(result).includes("synthetic_private_payload"), false);
});

test("RPC authentication-required shape is safely classified without automatic login", async t => {
  let authenticated = 0; const f = registry(t, { createGrok: () => ({ async start() {}, async initialize() {}, pickAuthMethod: () => "token",
    async authenticate() { authenticated++; }, async sessionNew() { throw { rpcError: { code: -32001, message: "AUTHENTICATION_REQUIRED synthetic_private_payload" } }; },
    async close() { return { exited: true, processExitConfirmed: true }; } }) });
  const result = await f.value.models("grok", { metadataDiscovery: true }); assert.equal(result.discovery.status, "auth_required"); assert.equal(result.error.code, "AUTH_REQUIRED");
  assert.equal(authenticated, 0); assert.equal(JSON.stringify(result).includes("synthetic_private_payload"), false);
});

test("temporary terminal cleanup failure and lastClose fallback retain a retryable handle", async t => {
  let adapter, closed = 0; const f = registry(t, { createCodex: () => (adapter = { async start() {}, async initialize() {},
    async listModels() { return { data: [{ id: "opaque" }] }; }, async close() { closed++;
      adapter.lastClose = { exited: true, processExitConfirmed: true, terminalCleanup: { processExitConfirmed: closed > 1, observedTargetsReleased: closed > 1, remaining: closed > 1 ? [] : ["synthetic-terminal"] } };
    } }) });
  const failed = await f.value.models("codex", { metadataDiscovery: true }); assert.equal(failed.discovery.status, "failed"); assert.equal(f.value.temporaryAdapterStatus().remaining, 1);
  await f.value.retryTemporaryAdapterCleanup(); assert.equal(f.value.temporaryAdapterStatus().remaining, 0); assert.equal(closed, 2);
});

test("Codex discovery prefers an explicitly isolated safe local model catalog without opening an adapter", async t => {
  const f = await temp(t), home = path.join(f.dir, "isolated-codex-home"); fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, "models_cache.json"), JSON.stringify({ fetched_at: new Date().toISOString(), client_version: "synthetic-version",
    models: [{ slug: "safe-local-exact-id", visibility: "list", supported_reasoning_levels: [{ effort: "high" }] }] }));
  let created = 0; const r = registry(t, { nativeModelCatalogOptions: { codexHome: home }, createCodex: () => { created++; throw new Error("LIVE_FORBIDDEN"); } });
  const result = await r.value.models("codex", { metadataDiscovery: true }); assert.equal(result.models[0].id, "safe-local-exact-id"); assert.equal(result.discovery.status, "ready"); assert.equal(created, 0);
});

test("manual Codex refresh bypasses the local catalog even when native model/list advertises the same model", async t => {
  const f = await temp(t);
  const file = path.join(f.dir, "models_cache.json");
  fs.writeFileSync(file, JSON.stringify({ fetched_at: new Date().toISOString(),
    models: [{ slug: "opaque-synthetic", visibility: "list" }, { slug: "local-only", visibility: "list" }] }));
  const r = registry(t, { nativeModelCatalogOptions: { codexHome: f.dir } });
  const cache = createModelsCache({ dataDir: f.dir, getBindingVersion: () => "fixture-binding",
    readModels: (engine, options) => r.value.models(engine, options) });
  f.resources.push(cache);
  const opened = t.mock.method(fs.promises, "open");
  const localReads = () => opened.mock.calls.filter(call => call.arguments[0] === file).length;
  const first = await cache.get("codex", { project: f.project });
  assert.equal(first.catalogSource, "codex-local-cache");
  assert.deepEqual(first.models.map(row => row.id), ["opaque-synthetic", "local-only"]);
  assert.equal(localReads(), 1);
  for (let n = 1; n <= 2; n++) {
    const fresh = await cache.refresh("codex", { project: f.project });
    assert.equal(fresh.catalogSource, "codex-model-list-rpc", JSON.stringify(fresh));
    assert.deepEqual(fresh.models.map(row => row.id), ["opaque-synthetic"]);
    assert.equal(fresh.authValidated, false);
    assert.equal(localReads(), 1);
    assert.equal(r.calls.lists, n);
    assert.equal(r.calls.prompts, 0);
  }
});

test("a persisted interrupted discovery does not reopen an engine after restart", async t => {
  const f = await temp(t); fs.mkdirSync(path.join(f.dir, "cache"));
  fs.writeFileSync(path.join(f.dir, "cache/models.json"), JSON.stringify({ version: 1, entries: [], discoveries: [{ engineId: "codex", project: f.project,
    bindingVersion: "binding", status: "running", attemptedAt: new Date().toISOString() }] }));
  let starts = 0; const cache = createModelsCache({ dataDir: f.dir, getBindingVersion: () => "binding", readModels: async () => { starts++; throw new Error("LIVE_FORBIDDEN"); } }); f.resources.push(cache);
  const result = await cache.discover("codex", { project: f.project }); assert.equal(result.discovery.status, "failed"); assert.equal(result.discovery.error.code, "MODEL_DISCOVERY_INTERRUPTED"); assert.equal(starts, 0);
});

test("native Codex discovery catalogs also bind to the connection while public engine-wide catalogs remain exempt", async t => {
  const f = await temp(t); let binding = "one", live = 0;
  const cache = createModelsCache({ dataDir: f.dir, getBindingVersion: () => binding, readModels: async (id, opts) => {
    if (opts.nativeCacheOnly) return { ...data(id), models: [] };
    live++; return { ...data(id), catalogScope: "project", catalogSource: "codex-model-list-rpc" };
  } }); f.resources.push(cache);
  assert.equal((await cache.discover("codex", { project: f.project })).models.length, 1);
  binding = "two"; const before = await cache.get("codex", { project: f.project }); assert.deepEqual(before.models, []); assert.equal(before.discovery.status, "not_started"); assert.equal(live, 1);
  await cache.discover("codex", { project: f.project }); assert.equal(live, 2);
});

for (const [name, receipt] of [
  ["explicit false exit without closeRequested", { processExitConfirmed: false, rootProcessExitConfirmed: false }],
  ["unknown-tree flag with actual observed remaining targets", { exited: true, processExitConfirmed: false, rootProcessExitConfirmed: true,
    processTree: { supported: true, observedReleased: false, terminalUnobservedExit: true, coverageIncomplete: true, remaining: [{ pid: 123456789, creationMs: 1 }] } }],
]) test(`temporary cleanup retains ${name}`, async t => {
  let closes = 0; const f = registry(t, { createCodex: () => ({ async start() {}, async initialize() {}, async listModels() { return { data: [{ id: "opaque" }] }; },
    async close() { return ++closes === 1 ? receipt : { exited: true, processExitConfirmed: true }; } }) });
  const result = await f.value.models("codex", { metadataDiscovery: true }); assert.equal(result.discovery.status, "failed");
  assert.equal(result.error.code, "MODEL_DISCOVERY_CLEANUP_FAILED"); assert.equal(f.value.temporaryAdapterStatus().remaining, 1);
  await f.value.retryTemporaryAdapterCleanup(); assert.equal(f.value.temporaryAdapterStatus().remaining, 0); assert.equal(closes, 2);
});

test("confirmed dead root with no observed targets releases only its handle and reports unknown coverage", async t => {
  const f = registry(t, { createCodex: () => ({ async start() {}, async initialize() {}, async listModels() { return { data: [{ id: "opaque" }] }; },
    async close() { return { exited: true, processExitConfirmed: false, rootProcessExitConfirmed: true,
      processTree: { supported: true, observedReleased: false, terminalUnobservedExit: true, coverageIncomplete: true, remaining: [], error: null } }; } }) });
  assert.equal((await f.value.models("codex", { metadataDiscovery: true })).discovery.status, "ready");
  const status = f.value.temporaryAdapterStatus(); assert.equal(status.remaining, 0);
  assert.deepEqual(status.warnings, [{ engineId: "codex", code: "PROCESS_TREE_UNOBSERVED", cleanupVerified: false }]);
});

test("imageCapabilities accepts Windows fast-exit terminalUnobservedExit and ESRCH/ENOENT without wedging temporaryAdapters", async t => {
  const fastExitReceipt = {
    closeRequested: true,
    exited: true,
    rootProcessExitConfirmed: true,
    processExitConfirmed: false,
    cleanupVerified: false,
    processTree: { supported: true, observedReleased: false, terminalUnobservedExit: true, coverageIncomplete: true, remaining: [], error: null },
    terminalCleanup: { rootProcessExitConfirmed: true, observedTargetsReleased: true, processExitConfirmed: true, cleanupVerified: true, coverageIncomplete: false, remaining: [], terminals: [] },
  };
  let closeMode = "fast-exit";
  const f = registry(t, {
    createGrok: () => ({
      initializeResult: { agentCapabilities: { promptCapabilities: { image: true } } },
      agentCapabilities() { return this.initializeResult.agentCapabilities; },
      async start() {},
      async initialize() {},
      async close() {
        if (closeMode === "fast-exit") return fastExitReceipt;
        if (closeMode === "esrch") { const err = new Error("kill ESRCH"); err.code = "ESRCH"; throw err; }
        if (closeMode === "enoent") { const err = new Error("spawn ENOENT"); err.code = "ENOENT"; throw err; }
        return { exited: true, processExitConfirmed: true, cleanupVerified: true };
      },
    }),
  });
  const first = await f.value.imageCapabilities("antigravity", { project: os.tmpdir() });
  assert.equal(first.image, true);
  assert.equal(f.value.temporaryAdapterStatus().remaining, 0);
  assert.equal(f.value.temporaryAdapterStatus().warnings.at(-1).code, "PROCESS_TREE_UNOBSERVED");

  closeMode = "esrch";
  const second = await f.value.imageCapabilities("antigravity", { project: os.tmpdir() });
  assert.equal(second.image, true);
  assert.equal(f.value.temporaryAdapterStatus().remaining, 0);
  assert.equal(f.value.temporaryAdapterStatus().warnings.at(-1).code, "CLOSE_PROCESS_ALREADY_GONE");

  closeMode = "enoent";
  const third = await f.value.imageCapabilities("antigravity", { project: os.tmpdir() });
  assert.equal(third.image, true);
  assert.equal(f.value.temporaryAdapterStatus().remaining, 0);
});

test("temporary adapter failures are engine-scoped, auto-retry before failing, and expose 409 definite-rejection metadata", async t => {
  let codexCanClose = false, grokCanClose = false, grokCloses = 0;
  const f = registry(t, {
    createCodex: () => ({
      async start() {},
      async initialize() {},
      async listModels() { return { data: [{ id: "opaque-codex" }] }; },
      async close() { return { exited: codexCanClose, processExitConfirmed: codexCanClose, cleanupVerified: codexCanClose }; },
    }),
    createGrok: () => ({
      initializeResult: { agentCapabilities: { promptCapabilities: { image: true } } },
      agentCapabilities() { return this.initializeResult.agentCapabilities; },
      async start() {},
      async initialize() {},
      async close() {
        grokCloses++;
        return { exited: grokCanClose, processExitConfirmed: grokCanClose, cleanupVerified: grokCanClose };
      },
    }),
  });

  // Stuck codex handle must NOT wedge grok or antigravity.
  const stuckCodex = await f.value.models("codex", { metadataDiscovery: true });
  assert.equal(stuckCodex.error.code, "MODEL_DISCOVERY_CLEANUP_FAILED");
  assert.equal(f.value.temporaryAdapterStatus().remaining, 1);

  // Grok first imageCapabilities fails cleanup and carries 409 definite-rejection fields.
  await assert.rejects(f.value.imageCapabilities("grok", { project: os.tmpdir() }), err => {
    assert.equal(err.code, "MODEL_DISCOVERY_CLEANUP_FAILED");
    assert.equal(err.statusCode, 409);
    assert.equal(err.status, 409);
    assert.equal(err.accepted, false);
    assert.equal(err.taskCreated, false);
    assert.equal(err.receiptUnknown, false);
    assert.equal(err.engineId, "grok");
    assert.equal(err.cleanupEndpoint, "/api/runtimes/cleanup-temporary");
    return true;
  });

  // Second grok call auto-retries stale handle; while still stuck it throws 409 MODEL_DISCOVERY_CLEANUP_REQUIRED.
  await assert.rejects(f.value.imageCapabilities("grok", { project: os.tmpdir() }), err => {
    assert.equal(err.code, "MODEL_DISCOVERY_CLEANUP_REQUIRED");
    assert.equal(err.statusCode, 409);
    assert.equal(err.accepted, false);
    assert.equal(err.taskCreated, false);
    assert.equal(err.receiptUnknown, false);
    assert.equal(err.engineId, "grok");
    assert.equal(err.cleanupEndpoint, "/api/runtimes/cleanup-temporary");
    return true;
  });
  assert.equal(grokCloses, 2);

  // Scoped cleanup fails for stuck grok with 409 metadata, while antigravity remains unblocked.
  await assert.rejects(f.value.retryTemporaryAdapterCleanup("grok"), err => {
    assert.equal(err.code, "MODEL_DISCOVERY_CLEANUP_FAILED");
    assert.equal(err.statusCode, 409);
    assert.equal(err.engineId, "grok");
    return true;
  });

  // Once grok's stale handle can close, next imageCapabilities self-heals automatically even while codex is still stuck!
  grokCanClose = true;
  const recovered = await f.value.imageCapabilities("grok", { project: os.tmpdir() });
  assert.equal(recovered.image, true);
  assert.deepEqual(f.value.temporaryAdapterStatus().handles.map(h => h.engineId), ["codex"]);

  // Allow t.after closeTemporaryAdapters() to release codex cleanly.
  codexCanClose = true;
  await f.value.retryTemporaryAdapterCleanup("codex");
  assert.equal(f.value.temporaryAdapterStatus().remaining, 0);
});
