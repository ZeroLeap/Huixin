"use strict";
// Real installed SDK estimators and isolated in-memory/session construction.
// Synthetic transcript only; no prompt, provider request or CLI is executed.
const { test } = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs/promises"), os = require("node:os"), path = require("node:path");
const { pathToFileURL } = require("node:url");
const { buildPiContextDetails, normalizePiContextDetails, loadPiContextEstimators } = require("../lib/pi-context-components");
const { contextUsageFromEvent } = require("../lib/turn-view");
const { PiSdkAdapter } = require("../../probes/adapters/pi-sdk");
const explicitRuntimePath = Object.hasOwn(process.env, "MH_PI_TEST_RUNTIME_PATH");
if (explicitRuntimePath && !path.isAbsolute(process.env.MH_PI_TEST_RUNTIME_PATH)) {
  throw new Error("MH_PI_TEST_RUNTIME_PATH must be an absolute Pi SDK entry path");
}
const runtimePath = explicitRuntimePath ? process.env.MH_PI_TEST_RUNTIME_PATH
  : path.resolve(__dirname, "../../runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
const sdkReady = Promise.all([
  import(pathToFileURL(runtimePath).href),
  import(pathToFileURL(path.join(path.dirname(runtimePath), "core/compaction/compaction.js")).href),
  import(pathToFileURL(path.resolve(path.dirname(runtimePath), "../../pi-ai/dist/utils/transcript.js")).href)
]);
async function fixture() {
  const [sdk, compaction, transcript] = await sdkReady;
  const sessionManager = sdk.SessionManager.inMemory("C:/synthetic-context-project");
  const session = { sessionManager, settingsManager: sdk.SettingsManager.inMemory({ compaction: { enabled: true, reserveTokens: 25, keepRecentTokens: 10 } }) };
  const estimators = { estimateTokens: sdk.estimateTokens, estimateProjectedContextTokens: compaction.estimateProjectedContextTokens,
    getCurrentSystemMessage: transcript.getCurrentSystemMessage };
  const details = (usedTokens, capacityTokens = 100) => buildPiContextDetails({ session, usedTokens, capacityTokens, ...estimators });
  const used = () => compaction.estimateProjectedContextTokens(sessionManager.buildSessionProjection(), sessionManager.getBranch()).tokens;
  return { sdk, sessionManager, session, details, used, estimators };
}
const sum = components => Object.values(components.categories).reduce((n, item) => n + (item.tokens ?? 0), 0);
const system = (content, extra = {}) => ({ role: "system", content, timestamp: 0, ...extra });
const user = content => ({ role: "user", content, timestamp: 1 });
const assistant = () => ({ role: "assistant", content: [{ type: "text", text: "answer" }], api: "openai-responses", provider: "synthetic", model: "fixture",
  usage: { input: 100, output: 10, cacheRead: 20, cacheWrite: 0, totalTokens: 130, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 2 });

test("usage anchor scales 6:3:1 and assigns integer remainder to messages", () => {
  for (const [used, weights, expected] of [[10000, [6, 3, 1], [6000, 3000, 1000]], [10001, [1, 1, 1], [3335, 3333, 3333]]]) {
    const [body, tools, prompt] = weights;
    const message = {role: "system", toolsAdded: [{}]};
    const options = {usedTokens: used, capacityTokens: 20000,
      session: {sessionManager: {buildSessionProjection: () => ({messages: [message, {role: "user"}]}), getBranch: () => []}},
      estimateProjectedContextTokens: () => ({tokens: used, lastUsageIndex: 1}),
      getCurrentSystemMessage: () => message,
      estimateTokens: value => value.role === "system" ? prompt + (value.toolsAdded ? tools : 0) : body};
    const {components} = buildPiContextDetails(options);
    assert.equal(components.method, "usage_anchor_scaled"); assert.equal(components.complete, false);
    assert.deepEqual(["messages", "systemTools", "systemPrompt"].map(key => components.categories[key].tokens), expected);
    assert.equal(sum(components), used);
    const invalid = buildPiContextDetails({...options, estimateTokens: () => {throw new Error("estimator failed");}});
    assert.equal(invalid.components.method, "unavailable"); assert.equal(invalid.components.categories.unclassified.tokens, used);
  }
});

test("empty actual SDK projection stays zero without injecting unsent system configuration", async () => {
  const f = await fixture(), { components, budget } = f.details(f.used());
  assert.equal(f.used(), 0); assert.equal(sum(components), 0); assert.equal(components.complete, true);
  assert.deepEqual(components.categories.skills, { tokens: null, status: "unsupported" });
  assert.deepEqual(components.categories.memoryFiles, { tokens: null, status: "not_loaded" });
  assert.equal(budget.availableReserveTokens, 25); assert.equal(budget.freeTokens, 75);
});
test("full SDK estimate merges system patches once and preserves successive ceil differences", async () => {
  const f = await fixture();
  f.sessionManager.appendMessage(system("abc", { sections: { rules: "12345" }, toolsAdded: [{ name: "read", description: "x", parameters: {} }] }));
  f.sessionManager.appendMessage(system("", { sections: { rules: "12" } }));
  f.sessionManager.appendMessage(user("hello synthetic"));
  const { components } = f.details(f.used());
  assert.equal(components.method, "full_estimate"); assert.equal(sum(components), f.used());
  assert.equal(components.categories.messages.tokens, f.sdk.estimateTokens(user("hello synthetic")));
  assert.equal(components.categories.systemPrompt.tokens, 2);
  assert.ok(components.categories.systemTools.tokens > 0); assert.equal(components.complete, true);
  assert.equal(JSON.stringify(components).includes("synthetic"), false);
});
test("provider usage anchor calibrates full projection classification", async () => {
  const f = await fixture(); f.sessionManager.appendMessage(system("old prompt")); f.sessionManager.appendMessage(user("question"));
  f.sessionManager.appendMessage(assistant()); f.sessionManager.appendMessage(user("tail"));
  f.sessionManager.appendMessage(system("new", { toolsAdded: [{ name: "list", parameters: {} }] }));
  const { components } = f.details(f.used());
  assert.equal(components.method, "usage_anchor_scaled"); assert.equal(components.complete, false);
  assert.equal(components.categories.unclassified.tokens, 0); assert.ok(components.categories.messages.tokens > 1);
  assert.ok(components.categories.systemPrompt.tokens > 0); assert.ok(components.categories.systemTools.tokens > 0);
  assert.equal(sum(components), f.used());
});
test("context edit invalidates old anchor and falls back to real merged SDK projection", async () => {
  const f = await fixture(); const id = f.sessionManager.appendMessage(user("original")); f.sessionManager.appendMessage(assistant());
  f.sessionManager.appendContextEdit(id, { role: "user", content: "edited", timestamp: 1 });
  const { components } = f.details(f.used());
  assert.equal(components.method, "full_estimate"); assert.equal(components.categories.unclassified.tokens, 0); assert.equal(sum(components), f.used());
});
test("unsupported section content is never claimed as loaded skills or memory", async () => {
  const f = await fixture(); f.sessionManager.appendMessage(system("x", { sections: { skills: "hidden-skill-body", project_context: "hidden-memory-body" } }));
  const { components } = f.details(f.used());
  assert.equal(components.categories.skills.tokens, null); assert.equal(components.categories.memoryFiles.tokens, null);
  assert.ok(components.categories.unclassified.tokens > 0); assert.equal(sum(components), f.used()); assert.equal(components.complete, false);
  assert.equal(JSON.stringify(components).includes("hidden"), false);
});
test("unknown compaction occupancy and estimator mismatch preserve truthful unclassified state", async () => {
  const f = await fixture(); f.sessionManager.appendMessage(user("hello"));
  const unknown = f.details(null), mismatch = f.details(500);
  assert.equal(unknown.components.categories.messages.tokens, null); assert.equal(unknown.components.categories.unclassified.tokens, null);
  assert.equal(unknown.budget.freeTokens, null); assert.equal(mismatch.components.method, "unavailable");
  assert.equal(mismatch.components.categories.unclassified.tokens, 500); assert.equal(mismatch.components.categories.messages.tokens, null);
  f.session.sessionManager.buildSessionProjection = () => { throw Error("private failure text"); };
  assert.equal(f.details(20).components.categories.unclassified.tokens, 20);
});
test("missing optional SDK classification modules preserve occupancy without failing engine telemetry", async () => {
  const f = await fixture();
  const missing = await loadPiContextEstimators(path.join(os.tmpdir(), "mh-no-context-module", "dist", "index.js"), f.sdk.estimateTokens);
  assert.equal(missing, null);
  const details = buildPiContextDetails({ session: f.session, usedTokens: 123, capacityTokens: 100, ...missing });
  assert.equal(details.components.method, "unavailable"); assert.equal(details.components.categories.unclassified.tokens, 123);
  assert.equal(details.budget.availableReserveTokens, 0);
});
test("capacity budgets never count configured reserve as consumed and clamp remaining safely", async () => {
  const f = await fixture();
  for (const [used, available, free] of [[0, 25, 75], [80, 20, 0], [100, 0, 0], [150, 0, 0]]) {
    const { budget } = f.details(used); assert.equal(budget.configuredReserveTokens, 25);
    assert.equal(budget.availableReserveTokens, available); assert.equal(budget.freeTokens, free); assert.equal(budget.triggerTokens, 75);
  }
  assert.equal(f.details(0, null).budget.freeTokens, null);
  f.session.settingsManager = f.sdk.SettingsManager.inMemory({ compaction: { enabled: false, reserveTokens: 25 } });
  let budget = f.details(20).budget;
  assert.equal(budget.autoCompactEnabled, false); assert.equal(budget.availableReserveTokens, 0); assert.equal(budget.freeTokens, 80); assert.equal(budget.triggerTokens, null);
  f.session.settingsManager = null; budget = f.details(20).budget;
  assert.equal(budget.autoCompactEnabled, null); assert.equal(budget.availableReserveTokens, null); assert.equal(budget.freeTokens, null);
});
test("public projection only retains bounded numeric composition for exact Pi session and turn", async () => {
  const f = await fixture(), details = f.details(0);
  const event = { type: "notification", method: "pi/event", params: { sessionId: "sid", turnId: "tid", normalized: { kind: "context_usage", usedTokens: 0,
    capacityTokens: 100, ...details, privateText: "do-not-copy" } } };
  const scope = { engine: "pi", protocol: "pi-sdk", nativeId: "sid", turnId: "tid" };
  const result = contextUsageFromEvent(event, scope); assert.equal(result.components.complete, true); assert.equal(result.budget.freeTokens, 75);
  assert.equal(JSON.stringify(result).includes("do-not-copy"), false);
  assert.equal(contextUsageFromEvent(event, { ...scope, turnId: "foreign" }), null);
  event.params.normalized.components.categories.messages.tokens = -1;
  assert.equal(contextUsageFromEvent(event, scope).components.method, "unavailable");
  assert.equal(contextUsageFromEvent({ ...event, method: "session/update", params: { sessionId: "sid", update: { sessionUpdate: "usage_update", used: 5, size: 100 }, ...details } }, { ...scope, protocol: "acp" }).components, undefined);
  for (const bad of [NaN, Infinity, -1, "1", Number.MAX_SAFE_INTEGER + 1]) {
    const altered = structuredClone(details); altered.components.categories.messages.tokens = bad;
    assert.equal(normalizePiContextDetails(altered, 0, 100).components.method, "unavailable");
  }
  for (const method of ["unavailable", "usage_anchor"]) {
    const altered = structuredClone(details); altered.components.method = method;
    assert.equal(normalizePiContextDetails(altered, 0, 100).components.method, "unavailable");
    assert.equal(normalizePiContextDetails(altered, 0, 100).components.complete, false);
  }
  const forged = structuredClone(details); forged.components.categories.messages = { tokens: 10, status: "reported" };
  assert.equal(normalizePiContextDetails(forged, 10, 100).components.method, "unavailable");
});
test("real Pi adapter samples current instantiated session and clears composition after SDK compaction", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-context-components-"));
  const project = path.join(root, "project"), sessions = path.join(root, "sessions"); await fs.mkdir(project); await fs.mkdir(sessions);
  const a = new PiSdkAdapter({ runtimePath, cwd: project, projectRoot: project, sessionRoot: sessions,
    modelSource: { id: "isolated", api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", models: [{ id: "synthetic-context-model" }], apiKey: "synthetic-not-real" } });
  t.after(async () => { await a.close(); await fs.rm(root, { recursive: true, force: true }); });
  await a.start(); await a.sessionNew(); a.turnId = "synthetic-context-turn";
  a._emitContext(); let normalized = a.events.at(-1).params.normalized;
  assert.equal(normalized.components.method, "full_estimate"); assert.equal(sum(normalized.components), normalized.usedTokens);
  const id = a.session.sessionManager.appendMessage(user("synthetic question"));
  a.session.sessionManager.appendMessage(assistant()); a._emitContext(); normalized = a.events.at(-1).params.normalized;
  assert.equal(normalized.usedTokens, 130); assert.equal(normalized.components.categories.unclassified.tokens, 0);
  assert.equal(normalized.components.method, "usage_anchor_scaled");
  a.session.sessionManager.appendCompaction("synthetic summary", id, 130);
  a._sdkEvent({ type: "compaction_end", aborted: false }); normalized = a.events.at(-1).params.normalized;
  assert.equal(normalized.usedTokens, null); assert.equal(normalized.components.categories.unclassified.tokens, null);
  assert.equal(normalized.budget.freeTokens, null);
});
test("Relay final model conflict removes prior composition and budgets from public metadata", async t => {
  const { createRelay } = require("../lib/relay");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-context-components-binding-"));
  const source = { id: "synthetic-source", revision: 1, api: "openai-completions", models: [{ id: "model-A" }], apiKey: "synthetic-only" };
  const f = await fixture(), details = f.details(0);
  const relay = createRelay({ dataDir: path.join(root, "data"), noModelCalls: false,
    modelSources: { get: () => ({ ...source, apiKey: undefined }), resolve: async () => ({ ...source }), getModels: async () => source.models, list: async () => [] },
    resolveEngines: () => [], integrationEnv: {}, skillRoots: [], mcpSources: [],
    nativeHistory: { roots: { codex: [], grok: [], claude: [], kimi: [], pi: [] }, home: path.join(root, "home") },
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false }, createPi: options => {
      const adapter = { currentModel: "model-A", client: { closed: false }, async start() {}, async initialize() {}, async sessionNew() { return { sessionId: "native-binding" }; }, async sessionPrompt() {
        options.onEvent({ type: "notification", method: "pi/event", params: { sessionId: "native-binding", turnId: "turn-binding", normalized: { kind: "turn_started" } } });
        options.onEvent({ type: "notification", method: "pi/event", params: { sessionId: "native-binding", turnId: "turn-binding", normalized: { kind: "context_usage", usedTokens: 0, capacityTokens: 100, ...details } } });
        adapter.currentModel = "model-B"; return { status: "completed", text: "synthetic metadata only", currentModel: "model-B" };
      }, async close() { adapter.client.closed = true; } }; return adapter;
    } });
  t.after(async () => { await relay.close(); await fs.rm(root, { recursive: true, force: true }); });
  const session = relay.createSession({ engine: "pi", project: root, sourceConnectionId: source.id, model: "model-A" });
  await relay.send(session.id, "synthetic metadata only"); const context = session.messages.at(-1).contextUsage;
  assert.equal(context.bindingConflict, true); assert.equal(context.usedTokens, null);
  assert.equal(Object.hasOwn(context, "components"), false); assert.equal(Object.hasOwn(context, "budget"), false);
});
