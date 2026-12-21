"use strict";
// Offline policy and real isolated HTTP metadata. No engine/model requests.
const {test} = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const {normalizePiContextPolicy, contextRecommendation, resolvePiContext, legacyPiContext, validatePiContextSnapshot, PI_CONTEXT_SNAPSHOT, DEFAULT_PI_CONTEXT_POLICY, PI_CONTEXT_LIMITS} = require("../lib/pi-context-policy");
const {resolveSessionPiContext} = require("../lib/pi-session-policy");
const {applyPiOutputPolicy} = require("../lib/pi-output-policy");
const {freezeReasoning, resolveReasoning} = require("../lib/pi-model-reasoning");
const {emptyState, normalizeSettings} = require("../lib/store");
const {createTaskScheduler} = require("../lib/tasks");
const {createRelay} = require("../lib/relay");
const {createMemoryVault} = require("../lib/model-sources");
const {createAppServer} = require("../lib/http");

test("current official capacity overlay and bounded aliases do not rewrite old reasoning", () => {
  const model = {id: "gpt-6.1-sol", reasoning: {mode: "auto", profileId: "openai:openai-responses:gpt-6.1-sol"}};
  model.reasoningSnapshot = freezeReasoning(model, "openai-responses", "https://api.openai.com");
  const previous = JSON.stringify(model.reasoningSnapshot), old = resolveReasoning(model, "openai-responses");
  const current = resolvePiContext(model, "openai-responses");
  assert.equal(current.effective.contextWindow, 1050000); assert.equal(current.recommendation.providerValidated, false);
  assert.equal(current.effective.maxTokens, old.maxTokens); assert.equal(JSON.stringify(model.reasoningSnapshot), previous);
  assert.equal(legacyPiContext(model, "openai-responses").effective.contextWindow, old.contextWindow);
  assert.equal(contextRecommendation({id: "grok-4.7-build-fast"}).contextWindow, 500000);
  assert.equal(contextRecommendation({id: "grok-4.70"}).match, "unknown");
  assert.equal(contextRecommendation({id: "claude-opus-5-50"}).match, "unknown");
});

test("unknown capacity stays a labelled compatibility configuration and auto does not raise output", () => {
  const unknown = resolvePiContext({id: "synthetic-unknown"}, "openai-completions");
  assert.equal(unknown.effective.contextWindow, 32768); assert.equal(unknown.effective.capacitySource, "mh_fallback");
  assert.equal(unknown.recommendation.contextWindow, null); assert.equal(unknown.effective.providerValidated, false);
  const grok = {id: "grok-4.7", reasoning: {mode: "auto"}}, before = resolveReasoning(grok, "openai-completions", {live: true});
  const next = resolvePiContext(grok, "openai-completions");
  assert.equal(before.maxTokens, 32768); assert.equal(next.effective.maxTokens, 32768); assert.equal(next.effective.catalogMaxTokens, 500000);
  assert.equal(next.effective.compaction.keepRecentTokens, 20000);
  assert.equal(unknown.effective.compaction.keepRecentTokens, 8192);
});

test("manual compaction controls remain separate from unknown and exact automatic output policies", () => {
  const p = resolvePiContext({id: "grok-4.7", reasoning: {mode: "auto"}}, "openai-completions", {contextWindow: 32768, autoCompactTokens: 10000, autoCompactEnabled: true});
  assert.equal(p.policy.autoCompactTokens, 10000); assert.equal(p.effective.compaction.triggerTokens, 10000);
  assert.equal(p.effective.compaction.reserveTokens, 22768); assert.equal(p.effective.compaction.keepRecentTokens, 5000);
  assert.equal(p.effective.compaction.retentionBudgetBasis, "trigger-half-safety-budget");
  assert.equal(p.effective.maxTokens, 32768); assert.equal(p.effective.outputLimitAdjusted, false);
  assert.equal(p.effective.outputLimitBasis, "sdk-reference-only");
  assert.equal(p.requestOutputPolicy.mode, "auto"); assert.equal(p.requestOutputPolicy.maxTokens, null);
  assert.equal(p.requestOutputPolicy.basis, "auto-upstream-fallback");
  assert.deepEqual(applyPiOutputPolicy({max_tokens: 4096}, p.requestOutputPolicy), {});
  assert.deepEqual(validatePiContextSnapshot(p), p);
  const source = {id: "source_exact_output", revision: 2, api: "openai-completions", baseUrl: "https://synthetic.invalid/v1"};
  const model = {id: "synthetic-exact", providerMetadata: {binding: {sourceConnectionId: source.id, sourceConnectionRevision: source.revision, api: source.api, baseUrl: source.baseUrl, modelId: "synthetic-exact"}, contextWindow: 1000000, maxOutputTokens: 128000,
    provenance: "configured-source-catalog", catalogOnly: true, providerValidated: false, fetchedAt: "2026-10-31T00:00:00.000Z", expiresAt: "2026-10-31T00:15:00.000Z"}};
  const exact = resolvePiContext(model, source.api, {contextWindow: 32768, autoCompactTokens: 10000}, source);
  assert.equal(exact.effective.compaction.reserveTokens, 22768);
  assert.equal(exact.requestOutputPolicy.maxTokens, 128000);
  assert.deepEqual(applyPiOutputPolicy({max_tokens: 4096}, exact.requestOutputPolicy), {max_tokens: 128000});
  assert.deepEqual(exact.requestOutputPolicy, resolvePiContext(model, source.api, undefined, source).requestOutputPolicy);
});

test("strict ranges, malformed fields and impossible active compaction reject instead of silent clamp", () => {
  for (const p of [{contextWindow: 1024}, {contextWindow: 16777217}, {contextWindow: "32000"}, {autoCompactTokens: 1}, {autoCompactEnabled: 0}, {provider: "guessed"}, {contextWindow: 32768, autoCompactTokens: 32768}]) assert.throws(() => normalizePiContextPolicy(p), error => error.statusCode === 400);
  const smallAutomatic = resolvePiContext({id: "synthetic"}, "openai-completions", {contextWindow: 16000});
  assert.equal(smallAutomatic.effective.compaction.triggerTokens, 8000);
  assert.equal(smallAutomatic.effective.compaction.reserveTokens, 8000);
  assert.throws(() => resolvePiContext({id: "synthetic"}, "openai-completions", {contextWindow: 32768, autoCompactTokens: 32700}), /1024/);
  assert.deepEqual(normalizePiContextPolicy(null), {...DEFAULT_PI_CONTEXT_POLICY});
  assert.deepEqual(normalizeSettings({piContextPolicy: {contextWindow: 65536}}).piContextPolicy, {...DEFAULT_PI_CONTEXT_POLICY, contextWindow: 65536});
  const twoMi = resolvePiContext({id: "synthetic-large-window"}, "openai-completions", {contextWindow: 2097152});
  assert.equal(validatePiContextSnapshot(twoMi).effective.contextWindow, 2097152);
});

test("disabled compaction accepts a small window and does not enforce an inactive threshold", () => {
  const snapshot = resolvePiContext({id: "synthetic"}, "openai-completions", {contextWindow: 2048, autoCompactTokens: null, autoCompactEnabled: false});
  assert.equal(snapshot.effective.contextWindow, 2048); assert.equal(snapshot.effective.compaction.enabled, false); assert.equal(snapshot.effective.compaction.triggerTokens, null);
  assert.equal(snapshot.effective.maxTokens, 4096); assert.deepEqual(validatePiContextSnapshot(snapshot), snapshot);
  const inactive = resolvePiContext({id: "synthetic"}, "openai-completions", {contextWindow: 16000, autoCompactTokens: 20000, autoCompactEnabled: false});
  assert.equal(inactive.policy.autoCompactTokens, 20000); assert.equal(inactive.effective.compaction.triggerTokens, null);
  const disabledLarge = resolvePiContext({id: "synthetic"}, "openai-completions", {contextWindow: 16000, autoCompactTokens: 100000, autoCompactEnabled: false});
  assert.equal(disabledLarge.policy.autoCompactTokens, 100000); assert.equal(disabledLarge.effective.compaction.triggerTokens, null);
  assert.throws(() => resolvePiContext({id: "synthetic"}, "openai-completions", {contextWindow: 16000, autoCompactTokens: 100000, autoCompactEnabled: true}), /阈值/);
});

test("ratio thresholds and explicit retention produce coherent SDK budgets", () => {
  const snapshot = resolvePiContext({id: "synthetic"}, "openai-completions", {contextWindow: 200000, autoCompactRatio: 0.8, keepRecentTokens: 30000});
  const c = snapshot.effective.compaction;
  assert.equal(c.triggerTokens, 160000); assert.equal(c.reserveTokens, 40000);
  assert.equal(c.keepRecentTokens, 30000); assert.equal(c.retentionBudgetBasis, "user-configured");
  assert.equal(c.retentionLimitAdjusted, false); assert.equal(c.triggerBasis, "ratio"); assert.equal(c.triggerRatio, 0.8);
  assert.deepEqual(validatePiContextSnapshot(snapshot), snapshot);
  const fractional = resolvePiContext({id: "synthetic"}, "openai-completions", {contextWindow: 200003, autoCompactRatio: 0.333});
  assert.equal(fractional.effective.compaction.triggerTokens, 66600);
  assert.equal(fractional.effective.compaction.reserveTokens, 133403);
  assert.equal(fractional.effective.compaction.triggerRatio, 66600 / 200003);
  const automatic = resolvePiContext({id: "synthetic"}, "openai-completions", {contextWindow: 1048576});
  assert.equal(automatic.effective.compaction.triggerTokens, 1032192, "the default threshold remains unchanged");
  assert.equal(automatic.effective.compaction.triggerBasis, "default");
});

test("ratio and retention reject malformed, conflicting and unsafe active budgets", () => {
  for (const value of [0.05, 0.96, "0.8", NaN, Infinity, 0.8001, 0.7999999999999999, false, {}]) {
    assert.throws(() => normalizePiContextPolicy({autoCompactRatio: value}), error => error.statusCode === 400);
  }
  for (const value of [0.1, 0.95, 0.563, 0.801]) assert.equal(normalizePiContextPolicy({autoCompactRatio: value}).autoCompactRatio, value);
  assert.throws(() => normalizePiContextPolicy({autoCompactTokens: 150000, autoCompactRatio: 0.8}), /只能设置一个/);
  for (const value of [0, 1023, 1024.5, "30000", Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => normalizePiContextPolicy({keepRecentTokens: value}), error => error.statusCode === 400);
  }
  const resolve = policy => resolvePiContext({id: "synthetic"}, "openai-completions", policy);
  for (const keepRecentTokens of [160000, 200000]) assert.throws(() => resolve({contextWindow: 200000, autoCompactRatio: 0.8, keepRecentTokens}), /小于压缩触发点/);
  assert.throws(() => resolve({contextWindow: 2048, autoCompactRatio: 0.1}), /1024/);
  assert.throws(() => resolve({contextWindow: 2048, autoCompactRatio: 0.95}), /1024/);
  const smallest = resolve({contextWindow: 2048, autoCompactRatio: 0.5});
  assert.equal(smallest.effective.compaction.keepRecentTokens, 512, "automatic retention may be below the manual minimum");
  assert.deepEqual(validatePiContextSnapshot(smallest), smallest);
  const inactive = resolve({contextWindow: 2048, autoCompactRatio: 0.95, keepRecentTokens: 30000, autoCompactEnabled: false});
  assert.equal(inactive.effective.compaction.triggerTokens, null); assert.equal(inactive.effective.compaction.triggerRatio, null);
  assert.equal(inactive.effective.compaction.keepRecentTokens, 30000);
  assert.deepEqual(validatePiContextSnapshot(inactive), inactive);
});

test("new policy fields validate frozen snapshots while old three-key snapshots remain byte-stable", () => {
  const snapshot = resolvePiContext({id: "synthetic"}, "openai-completions", {contextWindow: 200000, autoCompactRatio: 0.8, keepRecentTokens: 30000});
  const changed = change => { const out = structuredClone(snapshot); change(out); return out; };
  assert.throws(() => validatePiContextSnapshot(changed(s => {s.policy.autoCompactRatio = 0.75;})), /快照无效/);
  assert.throws(() => validatePiContextSnapshot(changed(s => {s.effective.compaction.keepRecentTokens = 20000;})), /快照无效/);
  assert.throws(() => validatePiContextSnapshot(changed(s => {s.effective.compaction.triggerTokens++; s.effective.compaction.reserveTokens--;})), /快照无效/);
  const legacy = resolvePiContext({id: "synthetic"}, "openai-completions", {contextWindow: 65536, autoCompactTokens: 40000});
  delete legacy.policy.autoCompactRatio; delete legacy.policy.keepRecentTokens;
  delete legacy.effective.compaction.triggerRatio; delete legacy.effective.compaction.triggerBasis;
  const before = JSON.stringify(legacy);
  assert.deepEqual(validatePiContextSnapshot(legacy), legacy); assert.equal(JSON.stringify(legacy), before);
  const old = legacyPiContext({id: "synthetic"}, "openai-completions");
  delete old.policy.autoCompactRatio; delete old.policy.keepRecentTokens;
  assert.deepEqual(validatePiContextSnapshot(old), old);
});

test("new sessions adopt ratio and retention while an accepted session keeps its original policy", () => {
  const source = {id: "source_synthetic", revision: 1}, model = {id: "synthetic"}, api = "openai-completions";
  const first = resolveSessionPiContext({id: "synthetic_first"}, model, api, {contextWindow: 200000, autoCompactRatio: 0.8, keepRecentTokens: 30000}, source);
  const next = resolveSessionPiContext({id: "synthetic_next"}, model, api, {contextWindow: 200000, autoCompactRatio: 0.75, keepRecentTokens: 25000}, source);
  assert.equal(first.effective.compaction.triggerTokens, 160000); assert.equal(first.effective.compaction.keepRecentTokens, 30000);
  assert.equal(next.effective.compaction.triggerTokens, 150000); assert.equal(next.effective.compaction.keepRecentTokens, 25000);
  assert.notDeepEqual(first, next);
  const accepted = resolveSessionPiContext({id: "synthetic_first", engine: "pi", nativeIds: {pi: "synthetic-native"}, piContextSnapshot: first}, model, api,
    {contextWindow: 200000, autoCompactRatio: 0.75, keepRecentTokens: 25000}, source);
  assert.deepEqual(accepted, first);
});

test("queue snapshots stay frozen through global settings changes and cancelled-task resume", async t => {
  const state = emptyState(), source = {id: "source_test", revision: 3, api: "openai-completions", models: [{id: "grok-4.7", reasoning: {mode: "auto"}}]};
  state.sessions.s = {id: "s", engine: "pi", project: path.resolve(os.tmpdir(), "synthetic-pi-context-project"), sourceConnectionId: source.id, sourceConnectionRevision: 3, model: "grok-4.7", messages: [], draftAttachments: []};
  state.settings.piContextPolicy = {contextWindow: 65536, autoCompactTokens: 40000, autoCompactEnabled: true};
  const relay = {store: {state, save() {}}, jobs: new Map(), getSession: id => state.sessions[id], modelSources: {get: id => id === source.id ? source : null}, canRunTask: () => false, send: () => {throw Error("NO_ENGINE");}};
  const scheduler = createTaskScheduler(relay); t.after(() => scheduler.close());
  const first = scheduler.enqueue({sessionId: "s", text: "synthetic queue only"});
  const frozen = first.input.piContextSnapshot; assert.equal(frozen.binding.sourceConnectionRevision, 3); assert.equal(frozen.effective.contextWindow, 65536);
  state.settings.piContextPolicy = {contextWindow: 131072, autoCompactTokens: 90000, autoCompactEnabled: true};
  assert.equal(scheduler.get(first.id).input.piContextSnapshot.effective.contextWindow, 65536);
  state.tasks[first.id].status = "cancelled"; state.tasks[first.id].startedAt = "2026-10-31T00:00:00.000Z";
  state.tasks[first.id].nativeId = "synthetic-exact-pi-session";
  state.tasks[first.id].executionEnded = true;
  state.sessions.s.nativeIds = {pi: "synthetic-exact-pi-session"};
  const resumed = scheduler.resume(first.id, {text: "synthetic continuation"});
  assert.deepEqual(resumed.input.piContextSnapshot, frozen); assert.equal(resumed.input.piContextPolicy.contextWindow, 65536);
  const fresh = scheduler.enqueue({sessionId: "s", text: "new policy", piContextSnapshot: frozen});
  assert.equal(fresh.input.piContextSnapshot.effective.contextWindow, 65536, "existing session retains its accepted configuration rather than adopting new global settings");
  state.sessions.new_session = {...state.sessions.s, id: "new_session", messages: [], nativeIds: {}};
  delete state.sessions.new_session.piContextSnapshot;
  const nextSession = scheduler.enqueue({sessionId: "new_session", text: "new policy in new session", piContextSnapshot: frozen});
  assert.equal(nextSession.input.piContextSnapshot.effective.contextWindow, 131072, "untrusted JSON cannot submit an old snapshot for a new session");
});

test("scheduler sends trusted frozen policy and materializes legacy tasks without the new global setting", async t => {
  const state = emptyState(), source = {id: "source_test", revision: 1, api: "openai-completions", models: [{id: "grok-4.7", reasoning: {mode: "auto"}}]};
  state.sessions.s = {id: "s", engine: "pi", project: path.resolve(os.tmpdir(), "synthetic-pi-policy"), sourceConnectionId: source.id, sourceConnectionRevision: 1, model: "grok-4.7", messages: [], draftAttachments: []};
  state.settings.piContextPolicy = {contextWindow: 65536, autoCompactTokens: 40000, autoCompactEnabled: true};
  let blocked = true; const sent = [];
  const relay = {store: {state, save() {}}, jobs: new Map(), getSession: id => state.sessions[id], modelSources: {get: () => source}, canRunTask: () => !blocked,
    async send(id, text, extra) {sent.push(extra); const s = state.sessions[id]; s.messages.push({id: "m_" + extra.taskId, role: "agent", status: "completed", taskId: extra.taskId, engine: "pi", text: "synthetic scheduler result"}); return s;}};
  const scheduler = createTaskScheduler(relay); t.after(() => scheduler.close());
  const task = scheduler.enqueue({sessionId: "s", text: "new queued configuration"});
  state.settings.piContextPolicy = {contextWindow: 1000000, autoCompactTokens: 900000, autoCompactEnabled: true};
  blocked = false; scheduler.kick();
  for (let i = 0; i < 100 && !sent.length; i++) await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal(sent.length, 1); assert.equal(sent[0][PI_CONTEXT_SNAPSHOT].effective.contextWindow, 65536);
  const old = state.tasks[task.id]; const legacy = {...old, id: "legacy_pi_task", input: {...old.input}, status: "queued", responseMessageId: null, startedAt: null, finishedAt: null};
  delete legacy.input.piContextSnapshot; delete legacy.input.piContextPolicy; state.tasks[legacy.id] = legacy; scheduler.kick();
  for (let i = 0; i < 100 && sent.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal(sent.length, 2); assert.equal(sent[1][PI_CONTEXT_SNAPSHOT].legacy, true);
  assert.equal(sent[1][PI_CONTEXT_SNAPSHOT].effective.contextWindow, 32768); assert.equal(sent[1][PI_CONTEXT_SNAPSHOT].effective.compaction.keepRecentTokens, 20000);
});

async function service(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-pi-policy-")), vault = createMemoryVault(); let gets = 0, sets = 0;
  vault.get = async () => {gets++; throw Error("NO_KEY_GET");}; vault.set = async () => {sets++; throw Error("NO_KEY_SET");};
  const scanner = {peek: () => [], scan: async () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {}, status: () => ({}), close: async () => {}};
  const relay = createRelay({dataDir, noModelCalls: true, modelSourceVault: vault, harnessScanner: scanner, engineScanner: scanner, resolveEngines: () => [], artifactTimer: false, schedules: {timer: false}, projectMenu: {timer: false}, integrationEnv: {}, libraryHome: path.join(dataDir, "home"), skillRoots: [], mcpSources: []});
  await relay.modelSources.upsert({name: "Synthetic context policy source", kind: "cpa", executionTopology: "unknown", baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", models: [{id: "gpt-6.1-sol"}, {id: "synthetic-unknown"}]});
  const server = createAppServer({relay, port: 0, noModelCalls: true}); await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  t.after(async () => {server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await relay.close(); assert.equal(gets, 0); assert.equal(sets, 0); const root = fs.realpathSync(dataDir), temporary = fs.realpathSync(os.tmpdir()); assert.ok(path.relative(temporary, root).startsWith("mh-pi-policy-")); fs.rmSync(root, {recursive: true});});
  const call = async (url, method = "GET", body, requestOrigin = origin) => {const response = await fetch(origin + url, {method, headers: {origin: requestOrigin, "content-type": "application/json"}, body: body === undefined ? undefined : JSON.stringify(body)}); const text = await response.text(); let json; try {json = JSON.parse(text);} catch {json = {error: text};} return {status: response.status, json};};
  return {relay, call, origin};
}

test("real policy HTTP is metadata-only, validates before write and restores automatic defaults", async t => {
  const s = await service(t), before = s.relay.getSettings();
  const get = await s.call("/api/pi/context-policy"); assert.equal(get.status, 200); assert.equal(get.json.models.length, 2); assert.equal(get.json.models[0].effective.contextWindow, 1050000);
  assert.equal((await s.call("/api/pi/context-policy?force=1")).status, 400);
  assert.equal((await s.call("/api/pi/context-policy", "GET", undefined, "https://foreign.invalid")).status, 403);
  assert.equal((await s.call("/api/settings", "PATCH", {piContextPolicy: {contextWindow: 16000, autoCompactTokens: 15999}}, s.origin)).status, 400);
  assert.deepEqual(s.relay.getSettings(), before);
  assert.equal((await s.call("/api/settings", "PATCH", {piContextPolicy: {contextWindow: 65536, autoCompactTokens: 40000, autoCompactEnabled: true}}, "http://127.0.0.1:1")).status, 403);
  const saved = await s.call("/api/settings", "PATCH", {piContextPolicy: {contextWindow: 65536, autoCompactTokens: 40000, autoCompactEnabled: true}});
  assert.equal(saved.status, 200); assert.equal(saved.json.piContextPolicy.contextWindow, 65536);
  const read = await s.call("/api/pi/context-policy"); assert.ok(read.json.models.every(row => row.effective.contextWindow === 65536));
  const reset = await s.call("/api/settings", "PATCH", {piContextPolicy: null}); assert.equal(reset.status, 200); assert.equal(reset.json.piContextPolicy.contextWindow, null);
});

test("HTTP exposes ratio and retention support and persists the ratio without conversion", async t => {
  const s = await service(t), before = s.relay.getSettings();
  const get = await s.call("/api/pi/context-policy");
  assert.equal(get.status, 200);
  assert.equal(Object.hasOwn(get.json.policy, "autoCompactRatio"), true);
  assert.equal(Object.hasOwn(get.json.policy, "keepRecentTokens"), true);
  assert.equal(get.json.limits.minKeepRecentTokens, PI_CONTEXT_LIMITS.minKeepRecentTokens);
  for (const piContextPolicy of [{autoCompactRatio: 0.05}, {autoCompactRatio: 0.96}, {autoCompactRatio: "0.8"}, {autoCompactRatio: 0.8001}, {autoCompactTokens: 150000, autoCompactRatio: 0.8}]) {
    assert.equal((await s.call("/api/settings", "PATCH", {piContextPolicy})).status, 400);
    assert.deepEqual(s.relay.getSettings(), before);
  }
  const saved = await s.call("/api/settings", "PATCH", {piContextPolicy: {autoCompactRatio: 0.75, keepRecentTokens: 12000}});
  assert.equal(saved.status, 200); assert.equal(saved.json.piContextPolicy.autoCompactRatio, 0.75);
  assert.equal(saved.json.piContextPolicy.autoCompactTokens, null); assert.equal(saved.json.piContextPolicy.keepRecentTokens, 12000);
  const read = await s.call("/api/pi/context-policy");
  assert.equal(read.json.policy.autoCompactRatio, 0.75); assert.equal(read.json.policy.keepRecentTokens, 12000);
  const known = read.json.models.find(row => row.effective?.contextWindow === 1050000);
  assert.equal(known.effective.compaction.triggerTokens, 787500); assert.equal(known.effective.compaction.keepRecentTokens, 12000);
});
