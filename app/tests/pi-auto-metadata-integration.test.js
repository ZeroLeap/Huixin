"use strict";

// Isolated metadata/intake acceptance. All catalogs, credentials, sessions and
// adapters are synthetic; no app/server.js, listening socket, CLI or auth scan.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { Readable } = require("node:stream");
const { createModelSources, createMemoryVault } = require("../lib/model-sources");
const { resolvePiContext } = require("../lib/pi-context-policy");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const MODEL = "synthetic-metadata-model";
const catalog = (context = 131072, output = 40000) => ({ models: [{ slug: MODEL, name: "Synthetic model", limit: { context, output } }] });
const response = value => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
async function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-auto-metadata-test-"));
  const cleanups = [], requests = [];
  const vault = createMemoryVault(), get = vault.get.bind(vault);
  let keyGets = 0, now = Date.UTC(2026, 9, 31);
  vault.get = async id => { keyGets++; return get(id); };
  const manager = createModelSources({ dataDir: path.join(dir, "sources"), vault,
    now: () => now, metadataTtlMs: 1000, metadataErrorTtlMs: 1000, metadataTimeoutMs: options.timeoutMs || 25,
    fetchImpl: async (url, init) => { requests.push({ url: String(url), method: init.method }); return options.fetch ? options.fetch(url, init) : response(catalog()); },
  });
  t.after(async () => {
    for (const close of cleanups.reverse()) await close();
    await manager.close();
    assert.equal(path.dirname(dir), path.resolve(os.tmpdir())); assert.ok(path.basename(dir).startsWith("mh-auto-metadata-test-"));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const body = { name: "Synthetic source", kind: "cpa", executionTopology: "unknown", baseUrl: "https://synthetic.invalid",
    api: options.api || "openai-completions", models: [{ id: MODEL, reasoning: { mode: "disabled" }, ...(options.outputBudget ? { outputBudget: options.outputBudget } : {}) }], credential: "synthetic-key-only" };
  const source = await manager.upsert(body); keyGets = 0;
  return { manager, source, body, dir, requests, keyGets: () => keyGets, track: fn => cleanups.push(fn), setNow: value => { now = value; } };
}

test("passive metadata/list/model reads never fetch a catalog or resolve a key", async t => {
  const f = await fixture(t);
  assert.equal(f.manager.getModelMetadata(f.source.id, MODEL), null);
  f.manager.get(f.source.id); f.manager.listMetadata(); await f.manager.list(); await f.manager.getModels(f.source.id);
  assert.equal(f.requests.length, 0); assert.equal(f.keyGets(), 0);
});

test("concurrent active metadata intake coalesces once and binds sanitized limits to exact source revision", async t => {
  const f = await fixture(t);
  const input = { expectedRevision: f.source.revision };
  const [a, b] = await Promise.all([f.manager.ensureModelMetadata(f.source.id, input), f.manager.ensureModelMetadata(f.source.id, input)]);
  assert.equal(a.status, "ready"); assert.equal(b.status, "ready"); assert.equal(f.requests.length, 1); assert.equal(f.keyGets(), 1);
  assert.match(f.requests[0].url, /\/v1\/models\?client_version=pi$/);
  const proof = f.manager.getModelMetadata(f.source.id, MODEL);
  assert.equal(proof.contextWindow, 131072); assert.equal(proof.maxOutputTokens, 40000);
  assert.deepEqual(proof.binding, { sourceConnectionId: f.source.id, sourceConnectionRevision: f.source.revision,
    api: f.source.api, baseUrl: f.source.baseUrl, modelId: MODEL });
  assert.equal(proof.catalogOnly, true); assert.equal(proof.providerValidated, false);
  assert.equal(JSON.stringify(proof).includes("synthetic-key-only"), false);
  proof.contextWindow = 1; assert.equal(f.manager.getModelMetadata(f.source.id, MODEL).contextWindow, 131072);
  await f.manager.ensureModelMetadata(f.source.id, input); assert.equal(f.requests.length, 1);
});

test("expired cache refreshes only on active intake and never rewrites accepted proof", async t => {
  let context = 131072;
  const f = await fixture(t, { fetch: async () => response(catalog(context)) });
  await f.manager.ensureModelMetadata(f.source.id, { expectedRevision: f.source.revision });
  const oldProof = f.manager.getModelMetadata(f.source.id, MODEL);
  const oldModel = { id: MODEL, reasoning: { mode: "disabled" }, providerMetadata: oldProof };
  const frozen = resolvePiContext(oldModel, f.source.api, undefined, f.source);
  f.setNow(Date.parse(oldProof.expiresAt) + 1); context = 262144;
  assert.equal(f.manager.getModelMetadata(f.source.id, MODEL), null); assert.equal(f.requests.length, 1);
  await f.manager.ensureModelMetadata(f.source.id, { expectedRevision: f.source.revision });
  assert.equal(f.manager.getModelMetadata(f.source.id, MODEL).contextWindow, 262144); assert.equal(f.requests.length, 2);
  assert.equal(frozen.effective.contextWindow, 131072); assert.equal(oldProof.contextWindow, 131072);
});

test("late old-revision catalog cannot bind to a changed source", async t => {
  let release;
  const f = await fixture(t, { fetch: async (_url, init) => new Promise((resolve, reject) => {
    release = () => resolve(response(catalog()));
    init.signal.addEventListener("abort", () => reject(Object.assign(Error("synthetic cancel"), { name: "AbortError" })), { once: true });
  }) });
  const pending = f.manager.ensureModelMetadata(f.source.id, { expectedRevision: f.source.revision });
  const outcome = pending.then(value => value, error => error);
  await flush(); assert.equal(typeof release, "function");
  const changed = await f.manager.upsert({ ...f.body, id: f.source.id, expectedRevision: f.source.revision, name: "Changed synthetic source" });
  release(); const result = await outcome;
  assert.ok(result instanceof Error || result.status === "error");
  assert.equal(f.manager.get(f.source.id).revision, changed.revision);
  assert.equal(f.manager.getModelMetadata(f.source.id, MODEL), null);
});

test("source/model isolation and forged config metadata cannot lend another model's capacity", async t => {
  const f = await fixture(t);
  const other = await f.manager.upsert({ ...f.body, name: "Other synthetic source", credential: "other-synthetic-key" });
  await f.manager.ensureModelMetadata(f.source.id, { expectedRevision: f.source.revision });
  assert.equal(f.manager.getModelMetadata(other.id, MODEL), null);
  assert.equal(f.manager.getModelMetadata(f.source.id, "unrelated-model"), null);
  const proof = f.manager.getModelMetadata(f.source.id, MODEL);
  await assert.rejects(f.manager.upsert({ ...f.body, id: f.source.id, expectedRevision: f.source.revision,
    models: [{ id: MODEL, providerMetadata: proof }] }), /invalid_model_source_fields/);
  assert.throws(() => resolvePiContext({ id: MODEL, providerMetadata: proof }, f.source.api, undefined, other), /PI_MODEL_METADATA_INVALID/);
});

test("bounded catalog timeout caches failure and OpenAI retains explicit upstream fallback", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t, { fetch: async (_url, init) => new Promise((_, reject) => {
    init.signal.addEventListener("abort", () => reject(Object.assign(Error("synthetic timeout"), { name: "AbortError" })), { once: true });
  }) });
  const pending = f.manager.ensureModelMetadata(f.source.id, { expectedRevision: f.source.revision });
  await flush(); t.mock.timers.tick(100000); const result = await pending;
  assert.equal(result.status, "error"); assert.equal(f.requests.length, 1);
  const again = await f.manager.ensureModelMetadata(f.source.id, { expectedRevision: f.source.revision });
  assert.equal(again.status, "error"); assert.equal(f.requests.length, 1); assert.equal(f.manager.getModelMetadata(f.source.id, MODEL), null);
  const fallback = resolvePiContext({ id: MODEL, outputBudget: { mode: "upstream" } }, f.source.api, undefined, f.source);
  assert.equal(fallback.effective.contextWindow, 32768); assert.equal(fallback.requestOutputPolicy.mode, "upstream");
});

test("cancelled active metadata request produces no cached proof and cannot trigger a retry", async t => {
  const controller = new AbortController();
  const f = await fixture(t, { fetch: async (_url, init) => new Promise((_, reject) => {
    init.signal.addEventListener("abort", () => reject(Object.assign(Error("synthetic cancel"), { name: "AbortError" })), { once: true });
  }) });
  const pending = f.manager.ensureModelMetadata(f.source.id, { expectedRevision: f.source.revision, signal: controller.signal });
  const rejected = assert.rejects(pending); await flush(); controller.abort(); await rejected;
  assert.equal(f.requests.length, 1); assert.equal(f.manager.getModelMetadata(f.source.id, MODEL), null);
});

async function httpCall(relay, route, body, method = "POST") {
  const server = createAppServer({ relay, port: 0 });
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  req.method = method; req.url = route; req.headers = { host: "127.0.0.1", "content-type": "application/json" }; req.socket = { remoteAddress: "127.0.0.1", localPort: 0 };
  let status, payload;
  await server.listeners("request")[0](req, { writeHead(code) { status = code; }, end(value) { payload = Buffer.from(value).toString("utf8"); } });
  return { status, body: JSON.parse(payload) };
}

function relayFixture(f) {
  const received = [];
  const scanner = { peek: () => [], scan: async () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), close: async () => {} };
  const relay = createRelay({ dataDir: path.join(f.dir, "relay"), modelSources: f.manager, resolveEngines: () => [], harnessScanner: scanner, engineScanner: scanner,
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false }, integrationEnv: {}, skillRoots: [], mcpSources: [], libraryHome: path.join(f.dir, "home"),
    createCodex: () => { throw Error("NO_NATIVE_ENGINE"); }, createGrok: () => { throw Error("NO_NATIVE_ENGINE"); },
    createPi: options => { received.push(options); return { async start() {}, async initialize() {}, async close() {},
      async sessionNew() { return { sessionId: "synthetic-metadata-native-" + received.length }; },
      async sessionPrompt() { return { status: "completed", executionEnded: true, text: "synthetic success" }; } }; },
  });
  relay.store.state.settings.autoCollectArtifacts = false;
  f.track(() => relay.close());
  const session = relay.createSession({ engine: "pi", project: f.dir, model: MODEL, sourceConnectionId: f.source.id, sourceConnectionRevision: f.source.revision });
  return { relay, session, received };
}

test("passive REST source lists, context metadata and history do not start catalog or key resolution", async t => {
  const f = await fixture(t), h = relayFixture(f);
  h.session.messages.push({ id: "synthetic-old-message", role: "agent", engine: "pi", status: "completed", text: "synthetic historical result" });
  for (const route of ["/api/model-sources", "/api/pi/context-policy", "/api/sessions", "/api/workflows", `/api/sessions/${h.session.id}`]) {
    const result = await httpCall(h.relay, route, undefined, "GET"); assert.equal(result.status, 200, route);
  }
  assert.equal(f.requests.length, 0); assert.equal(f.keyGets(), 0); assert.equal(h.received.length, 0);
});

test("normal REST task intake preflights metadata once before freezing provider capacity", async t => {
  const f = await fixture(t, { outputBudget: { mode: "upstream" } }), h = relayFixture(f);
  const body = { text: "synthetic active intake", clientRequestId: "synthetic-rest-once" };
  const [result, simultaneous] = await Promise.all([httpCall(h.relay, `/api/sessions/${h.session.id}/tasks`, body), httpCall(h.relay, `/api/sessions/${h.session.id}/tasks`, body)]);
  assert.equal(result.status, 202); assert.equal(f.requests.length, 1);
  assert.equal(simultaneous.status, 202); assert.equal(simultaneous.body.task.id, result.body.task.id);
  const frozen = h.relay.getTask(result.body.task.id).input.piContextSnapshot;
  assert.equal(frozen.effective.contextWindow, 131072); assert.equal(frozen.requestOutputPolicy.mode, "upstream");
  const duplicate = await httpCall(h.relay, `/api/sessions/${h.session.id}/tasks`, { text: "synthetic active intake", clientRequestId: "synthetic-rest-once" });
  assert.equal(duplicate.body.task.id, result.body.task.id); assert.equal(f.requests.length, 1);
});

test("REST intake rejects a stale source revision before catalog or credential access", async t => {
  const f = await fixture(t), h = relayFixture(f); h.relay.canRunTask = () => false;
  const result = await httpCall(h.relay, `/api/sessions/${h.session.id}/tasks`, { text: "synthetic stale intake", engine: "pi", model: MODEL,
    sourceConnectionId: f.source.id, sourceConnectionRevision: f.source.revision + 1 });
  assert.equal(result.status, 409); assert.equal(f.requests.length, 0); assert.equal(f.keyGets(), 0);
  assert.equal(Object.keys(h.relay.store.state.tasks).length, 0); assert.equal(h.received.length, 0);
});

test("fresh Anthropic REST intake automatically freezes exact catalog output without manual configuration", async t => {
  const f = await fixture(t, { api: "anthropic-messages" }), h = relayFixture(f); h.relay.canRunTask = () => false;
  const result = await httpCall(h.relay, `/api/sessions/${h.session.id}/tasks`, { text: "synthetic automatic Anthropic intake" });
  assert.equal(result.status, 202); assert.equal(f.requests.length, 1);
  const snapshot = result.body.task.input.piContextSnapshot;
  assert.equal(snapshot.effective.contextWindow, 131072); assert.equal(snapshot.requestOutputPolicy.maxTokens, 40000);
  assert.equal(snapshot.requestOutputPolicy.basis, "source-catalog");
  assert.equal(snapshot.requestOutputPolicy.capacityMetadata.binding.sourceConnectionId, f.source.id);
  assert.equal(snapshot.requestOutputPolicy.capacityMetadata.binding.sourceConnectionRevision, f.source.revision);
  assert.equal(h.received.length, 0);
});

test("no-model-calls rejects execution intake without catalog or credential resolution", async t => {
  const f = await fixture(t), h = relayFixture(f); h.relay.noModelCalls = true;
  await h.relay.preparePiModelMetadata(h.session.id, { text: "synthetic disabled intake" });
  const result = await httpCall(h.relay, `/api/sessions/${h.session.id}/tasks`, { text: "synthetic disabled intake" });
  assert.equal(result.status, 403); assert.equal(f.requests.length, 0); assert.equal(f.keyGets(), 0);
  assert.equal(h.received.length, 0); assert.equal(Object.keys(h.relay.store.state.tasks).length, 0);
});

test("sync direct enqueue is cache-only and keeps a frozen fallback through later active metadata", async t => {
  const f = await fixture(t), h = relayFixture(f);
  h.session.busy = true;
  const first = h.relay.enqueueTask({ sessionId: h.session.id, text: "synthetic passive enqueue" });
  assert.equal(f.requests.length, 0); assert.equal(f.keyGets(), 0);
  const before = h.relay.getTask(first.id).input.piContextSnapshot;
  assert.equal(before.effective.contextWindow, 32768);
  await f.manager.ensureModelMetadata(f.source.id, { expectedRevision: f.source.revision });
  const next = h.relay.enqueueTask({ sessionId: h.session.id, text: "synthetic frozen follow-up" });
  assert.deepEqual(next.input.piContextSnapshot, before); assert.equal(f.requests.length, 1);
});

test("sync direct enqueue can use an exact existing cache without launching another query", async t => {
  const f = await fixture(t);
  await f.manager.ensureModelMetadata(f.source.id, { expectedRevision: f.source.revision });
  const queries = f.requests.length, keys = f.keyGets(), h = relayFixture(f); h.session.busy = true;
  const task = h.relay.enqueueTask({ sessionId: h.session.id, text: "synthetic cached intake" });
  assert.equal(task.input.piContextSnapshot.effective.contextWindow, 131072);
  assert.equal(f.requests.length, queries); assert.equal(f.keyGets(), keys);
});

test("failed active catalog lookup still accepts OpenAI fallback without retrying metadata or a task", async t => {
  const f = await fixture(t, { outputBudget: { mode: "upstream" }, fetch: async () => new Response("", { status: 503 }) }), h = relayFixture(f);
  h.session.busy = true;
  const result = await httpCall(h.relay, `/api/sessions/${h.session.id}/tasks`, { text: "synthetic fallback request", clientRequestId: "synthetic-fallback-once" });
  assert.equal(result.status, 202); assert.equal(f.requests.length, 1);
  assert.equal(result.body.task.input.piContextSnapshot.effective.contextWindow, 32768);
  assert.equal(result.body.task.input.piContextSnapshot.requestOutputPolicy.mode, "upstream");
  assert.equal(Object.keys(h.relay.store.state.tasks).length, 1); assert.equal(h.received.length, 0);
});

test("queued attempt and its exact continuation keep accepted proof after the cache refreshes", async t => {
  let context = 131072;
  const f = await fixture(t, { fetch: async () => response(catalog(context)) });
  await f.manager.ensureModelMetadata(f.source.id, { expectedRevision: f.source.revision });
  const oldProof = f.manager.getModelMetadata(f.source.id, MODEL), h = relayFixture(f); h.relay.canRunTask = () => false;
  const first = h.relay.enqueueTask({ sessionId: h.session.id, text: "synthetic frozen metadata attempt" });
  const frozen = first.input.piContextSnapshot;
  assert.equal(frozen.effective.contextWindow, 131072);
  f.setNow(Date.parse(oldProof.expiresAt) + 1); context = 262144;
  await f.manager.ensureModelMetadata(f.source.id, { expectedRevision: f.source.revision });
  assert.equal(f.manager.getModelMetadata(f.source.id, MODEL).contextWindow, 262144);
  const stored = h.relay.store.state.tasks[first.id];
  Object.assign(stored, { status: "interrupted", executionEnded: true, nativeId: "synthetic-resume-native", startedAt: "2026-10-31T00:00:00Z" });
  h.session.nativeIds = { pi: stored.nativeId }; h.session.busy = false;
  const resumed = h.relay.resumeTask(first.id, { clientRequestId: "synthetic-metadata-resume" });
  assert.deepEqual(resumed.input.piContextSnapshot, frozen);
  assert.equal(h.relay.getTask(first.id).input.piContextSnapshot.effective.contextWindow, 131072);
  assert.equal(f.requests.length, 2); assert.equal(h.received.length, 0);
});

test("REST autostart workflow preflights Pi members before accepting their frozen tasks", async t => {
  const f = await fixture(t), h = relayFixture(f); h.relay.canRunTask = () => false;
  const result = await httpCall(h.relay, "/api/workflows", { sessionId: h.session.id, goal: "synthetic workflow", autoStart: true,
    steps: [{ engine: "pi", model: MODEL, sourceConnectionId: f.source.id, sourceConnectionRevision: f.source.revision, executionMode: "read-only", text: "synthetic member task" }] });
  assert.equal(result.status, 201); assert.equal(f.requests.length, 1);
  const tasks = Object.values(h.relay.store.state.tasks).filter(task => task.workflowId === result.body.id);
  assert.equal(tasks.length, 1); assert.equal(tasks[0].input.piContextSnapshot.effective.contextWindow, 131072);
  assert.equal(h.received.length, 0);
});

test("REST workflow rejects a changed Pi member source revision before metadata lookup", async t => {
  const f = await fixture(t), h = relayFixture(f); h.relay.canRunTask = () => false;
  const result = await httpCall(h.relay, "/api/workflows", { sessionId: h.session.id, goal: "synthetic invalid workflow", autoStart: true,
    steps: [{ engine: "pi", model: MODEL, sourceConnectionId: f.source.id, sourceConnectionRevision: f.source.revision + 1, executionMode: "read-only", text: "synthetic member task" }] });
  assert.equal(result.status, 409); assert.equal(f.requests.length, 0); assert.equal(f.keyGets(), 0);
  assert.equal(Object.keys(h.relay.store.state.tasks).length, 0); assert.equal(h.received.length, 0);
});

test("REST handoff to Pi preflights the exact target source without executing the source engine", async t => {
  const f = await fixture(t), h = relayFixture(f); h.relay.canRunTask = () => false;
  const parent = h.relay.createSession({ engine: "codex", project: f.dir });
  parent.messages.push({ id: "synthetic-source-answer", role: "agent", engine: "codex", status: "completed", text: "synthetic source result", executionEnded: true });
  const result = await httpCall(h.relay, `/api/sessions/${parent.id}/handoff`, { sourceMessageId: "synthetic-source-answer", toEngine: "pi",
    sourceConnectionId: f.source.id, sourceConnectionRevision: f.source.revision, model: MODEL, executionMode: "read-only", text: "synthetic handoff instruction", clientRequestId: "synthetic-handoff-once" });
  assert.equal(result.status, 202); assert.equal(f.requests.length, 1);
  assert.equal(result.body.task.input.piContextSnapshot.effective.contextWindow, 131072);
  assert.equal(h.received.length, 0); assert.equal(parent.messages.filter(message => message.role === "handoff").length, 1);
});

for (const bad of ["missing", "conflicting"]) test(`Anthropic ${bad} catalog output stays unsupported instead of guessing`, async t => {
  const value = bad === "missing" ? { models: [{ slug: MODEL, limit: { context: 131072 } }] }
    : { models: [{ slug: MODEL, max_output_tokens: 40000, limit: { context: 131072, output: 50000 } }] };
  const f = await fixture(t, { api: "anthropic-messages", fetch: async () => response(value) });
  await f.manager.ensureModelMetadata(f.source.id, { expectedRevision: f.source.revision });
  const proof = f.manager.getModelMetadata(f.source.id, MODEL);
  assert.equal(proof.maxOutputTokens, null);
  assert.throws(() => resolvePiContext({ id: MODEL, providerMetadata: proof }, f.source.api, undefined, f.source), error => error.code === "PI_OUTPUT_LIMIT_REQUIRED");
});
