"use strict";

// Offline configuration/scheduler fixtures: no services, model requests or auth reads.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { normalizeOutputBudget, resolvePiOutputPolicy, validatePiOutputPolicy, applyPiOutputPolicy } = require("../lib/pi-output-policy");
const { resolvePiContext, legacyPiContext, validatePiContextSnapshot, PI_CONTEXT_SNAPSHOT } = require("../lib/pi-context-policy");
const { emptyState } = require("../lib/store");
const { createTaskScheduler } = require("../lib/tasks");
const { resolveSessionPiContext, rememberSessionPiContext } = require("../lib/pi-session-policy");
const { createModelSources, createMemoryVault } = require("../lib/model-sources");
const { createRelay } = require("../lib/relay");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const APIS = ["openai-completions", "openai-responses", "anthropic-messages"];
const source = { id: "output-fixture", revision: 7, baseUrl: "https://synthetic.invalid/v1" };
const unknown = { id: "synthetic-unknown", reasoning: { mode: "disabled" } };
const fields = ["max_tokens", "max_completion_tokens", "max_output_tokens"];

test("output budget defaults to auto and accepts explicit upstream or a positive integer without coercion", () => {
  assert.deepEqual(normalizeOutputBudget(undefined), {mode: "auto"});
  assert.deepEqual(normalizeOutputBudget({mode: "auto"}), {mode: "auto"});
  assert.deepEqual(normalizeOutputBudget({ mode: "upstream" }), { mode: "upstream" });
  assert.deepEqual(normalizeOutputBudget({ mode: "explicit", maxTokens: 12345 }), { mode: "explicit", maxTokens: 12345 });
  for (const value of [{ mode: "explicit", maxTokens: 0 }, { mode: "explicit", maxTokens: -1 },
    { mode: "explicit", maxTokens: "4096" }, { mode: "explicit", maxTokens: 1.5 },
    { mode: "explicit", maxTokens: 16777217 }, { mode: "unknown" },
    { mode: "upstream", maxTokens: 4096 }, { mode: "explicit", maxTokens: 4096, bypass: true }]) {
    assert.throws(() => normalizeOutputBudget(value), undefined, JSON.stringify(value));
  }
});

for (const api of APIS.slice(0, 2)) test(`${api} upstream is independent of unknown, approximate or known model capacity`, () => {
  for (const model of [unknown, { id: "alias-gpt-6.1-sol", reasoning: { mode: "auto" } }, { id: "gpt-6.1-sol", reasoning: { mode: "auto" } }]) {
    const policy = resolvePiOutputPolicy({...model, outputBudget: {mode: "upstream"}}, api, source);
    assert.equal(policy.mode, "upstream"); assert.equal(policy.maxTokens, null); assert.equal(policy.basis, "source-model-upstream");
    const payload = { model: model.id, ...(api === "openai-completions" ? { max_tokens: 4096, max_completion_tokens: 8192 } : { max_output_tokens: 32768 }), temperature: 0.25,
      reasoning: { effort: "high" }, messages: [{ role: "user", content: "synthetic" }], tools: [{ name: "synthetic-read" }] };
    const out = applyPiOutputPolicy(payload, policy);
    for (const field of fields) assert.equal(Object.hasOwn(out, field), false);
    assert.deepEqual(out.reasoning, payload.reasoning); assert.equal(out.temperature, 0.25);
    assert.deepEqual(out.tools, payload.tools); assert.deepEqual(out.messages, payload.messages);
  }
});

for (const api of APIS) test(`${api} explicitly requested output is exact and not silently clamped`, () => {
  const policy = resolvePiOutputPolicy({ ...unknown, outputBudget: { mode: "explicit", maxTokens: 12345 } }, api, source);
  assert.equal(policy.mode, "explicit"); assert.equal(policy.maxTokens, 12345); assert.equal(policy.basis, "source-model-explicit");
  const out = applyPiOutputPolicy({ ...(api === "openai-completions" ? { max_tokens: 1, max_completion_tokens: 2 } : api === "openai-responses" ? { max_output_tokens: 3 } : { max_tokens: 1 }), stream: true }, policy);
  const limits = fields.filter(field => Object.hasOwn(out, field));
  assert.equal(limits.length, 1); assert.equal(out[limits[0]], 12345); assert.equal(out.stream, true);
  if (api === "openai-responses") assert.equal(limits[0], "max_output_tokens");
  if (api === "anthropic-messages") assert.equal(limits[0], "max_tokens");
});

test("Anthropic required output never borrows fallback, display name or approximate model evidence", () => {
  const official = { ...source, baseUrl: "https://api.anthropic.com/v1" };
  for (const [model, provider] of [[unknown, source], [unknown, official],
    [{ id: "proxy-claude-opus-5-5", name: "claude-opus-5-5" }, official],
    [{ id: "claude-opus-5-5" }, source]]) {
    assert.throws(() => resolvePiOutputPolicy(model, "anthropic-messages", provider), err => err.code === "PI_OUTPUT_LIMIT_REQUIRED");
  }
  const exact = resolvePiOutputPolicy({ id: "claude-opus-5-5" }, "anthropic-messages", official);
  assert.equal(exact.mode, "auto"); assert.equal(exact.basis, "official-exact-model");
  assert.ok(Number.isSafeInteger(exact.maxTokens) && exact.maxTokens > 0);
  assert.deepEqual(validatePiOutputPolicy(exact, "anthropic-messages", "claude-opus-5-5"), exact);
});

test("output policy snapshots reject changed API/model binding and forged upstream Anthropic mode", () => {
  const original = resolvePiOutputPolicy(unknown, "openai-completions", source);
  assert.throws(() => validatePiOutputPolicy(original, "openai-responses", unknown.id));
  assert.throws(() => validatePiOutputPolicy(original, "openai-completions", "other-model"));
  assert.throws(() => validatePiOutputPolicy({ ...original, api: "anthropic-messages" }));
  assert.throws(() => validatePiOutputPolicy({ ...original, mode: "explicit", basis: "source-model-explicit", maxTokens: "4096" }));
});

test("foreign-protocol output keys reject instead of being silently removed", () => {
  const completions = resolvePiOutputPolicy(unknown, "openai-completions", source);
  const responses = resolvePiOutputPolicy(unknown, "openai-responses", source);
  assert.throws(() => applyPiOutputPolicy({ max_output_tokens: 1000 }, completions), error => error.code === "PI_OUTPUT_PAYLOAD_INVALID");
  assert.throws(() => applyPiOutputPolicy({ max_tokens: 1000 }, responses), error => error.code === "PI_OUTPUT_PAYLOAD_INVALID");
});

test("source metadata preserves explicit output policy through old editors and versions explicit reset", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-output-source-"));
  const manager = createModelSources({ dataDir: dir, vault: createMemoryVault() });
  t.after(async () => { await manager.close(); assert.equal(path.dirname(dir), path.resolve(os.tmpdir())); assert.ok(path.basename(dir).startsWith("mh-output-source-")); fs.rmSync(dir, { recursive: true, force: true }); });
  const body = { name: "Synthetic output source", kind: "openai-compatible", executionTopology: "unknown", api: "openai-completions", baseUrl: "https://synthetic.invalid/v1",
    models: [{ id: unknown.id, outputBudget: { mode: "explicit", maxTokens: 12000 } }] };
  const first = await manager.upsert(body);
  assert.deepEqual((await manager.getModels(first.id))[0].outputBudget, { mode: "explicit", maxTokens: 12000 });
  const roundTrip = await manager.upsert({ ...body, id: first.id, expectedRevision: first.revision, models: [{ id: unknown.id }] });
  assert.equal(roundTrip.revision, first.revision); assert.equal(roundTrip.models[0].outputBudget.maxTokens, 12000);
  const reset = await manager.upsert({ ...body, id: first.id, expectedRevision: first.revision, models: [{ id: unknown.id, outputBudget: { mode: "upstream" } }] });
  assert.equal(reset.revision, first.revision + 1); assert.deepEqual(reset.models[0].outputBudget, { mode: "upstream" });
  await assert.rejects(manager.upsert({ ...body, id: first.id, expectedRevision: first.revision }), error => error.statusCode === 409);
});

test("context window and compression policy cannot create or reduce an output override", () => {
  const baseline = resolvePiContext(unknown, "openai-completions", undefined, source);
  const small = resolvePiContext(unknown, "openai-completions", { contextWindow: 2048, autoCompactEnabled: false }, source);
  assert.equal(baseline.version, 3); assert.equal(small.version, 3);
  assert.deepEqual(baseline.outputContinuation, {version: 1, maxAttempts: 3});
  assert.deepEqual(small.requestOutputPolicy, baseline.requestOutputPolicy);
  assert.equal(small.requestOutputPolicy.mode, "auto"); assert.equal(small.requestOutputPolicy.basis, "auto-upstream-fallback");
  const explicitModel = { ...unknown, outputBudget: { mode: "explicit", maxTokens: 12000 } };
  const explicit = resolvePiContext(explicitModel, "openai-completions", { contextWindow: 65536, autoCompactTokens: 40000, autoCompactEnabled: true }, source);
  assert.equal(explicit.requestOutputPolicy.maxTokens, 12000);
  assert.equal(explicit.effective.compaction.triggerTokens, 40000);
  assert.deepEqual(validatePiContextSnapshot(explicit), explicit);
});

test("legacy v1 snapshots retain their frozen output budget instead of adopting new defaults", () => {
  const legacy = legacyPiContext(unknown, "openai-completions", source);
  assert.equal(legacy.version, 1); assert.ok(legacy.effective.maxTokens > 0);
  const before = JSON.stringify(legacy);
  assert.deepEqual(validatePiContextSnapshot(legacy), legacy);
  assert.equal(JSON.stringify(legacy), before);
});

test("queued and resumed attempts retain the accepted output policy across newer source configuration", async t => {
  const state = emptyState();
  const configured = { ...source, api: "openai-completions", models: [{ ...unknown, outputBudget: { mode: "explicit", maxTokens: 12000 } }] };
  state.sessions.s = { id: "s", engine: "pi", project: "D:/synthetic-output", sourceConnectionId: source.id,
    sourceConnectionRevision: source.revision, model: unknown.id, messages: [], draftAttachments: [] };
  const relay = { store: { state, save() {} }, jobs: new Map(), getSession: id => state.sessions[id],
    modelSources: { get: () => configured }, canRunTask: () => false, send() { throw Error("NO_MODEL_CALL"); } };
  const scheduler = createTaskScheduler(relay); t.after(() => scheduler.close());
  const accepted = scheduler.enqueue({ sessionId: "s", text: "synthetic queued request" });
  const frozen = accepted.input.piContextSnapshot;
  assert.equal(frozen.requestOutputPolicy.maxTokens, 12000);
  configured.models[0].outputBudget.maxTokens = 24000;
  assert.equal(scheduler.get(accepted.id).input.piContextSnapshot.requestOutputPolicy.maxTokens, 12000);
  const stored = state.tasks[accepted.id]; stored.status = "cancelled"; stored.startedAt = "2026-10-31T00:00:00Z";
  stored.executionEnded = true; stored.nativeId = "synthetic-native-exact";
  state.sessions.s.nativeIds = { pi: stored.nativeId };
  const resumed = scheduler.resume(stored.id, {});
  assert.deepEqual(resumed.input.piContextSnapshot, frozen);
  assert.notEqual(resumed.id, stored.id);
});

test("exact bound session output snapshot survives settings changes and is remembered once", () => {
  const model = { ...unknown, outputBudget: { mode: "explicit", maxTokens: 12000 } };
  const session = { id: "s", engine: "pi", model: model.id, sourceConnectionId: source.id, sourceConnectionRevision: source.revision, messages: [] };
  const first = resolveSessionPiContext(session, model, "openai-completions", undefined, source);
  rememberSessionPiContext(session, first);
  const changed = { ...model, outputBudget: { mode: "explicit", maxTokens: 24000 } };
  const next = resolveSessionPiContext(session, changed, "openai-completions", { contextWindow: 65536, autoCompactTokens: 40000, autoCompactEnabled: true }, source);
  assert.deepEqual(next, first); assert.equal(next.requestOutputPolicy.maxTokens, 12000);
  rememberSessionPiContext(session, resolvePiContext(changed, "openai-completions", undefined, source));
  assert.deepEqual(session.piContextSnapshot, first);
});

test("existing exact Pi native session without a saved policy stays on frozen legacy behavior", () => {
  const session = { engine: "pi", model: unknown.id, sourceConnectionId: source.id, sourceConnectionRevision: source.revision,
    nativeIds: { pi: "synthetic-existing-pi-native" }, messages: [] };
  const snapshot = resolveSessionPiContext(session, unknown, "openai-completions", { contextWindow: 65536, autoCompactTokens: 40000, autoCompactEnabled: true }, source);
  assert.equal(snapshot.version, 1); assert.equal(snapshot.legacy, true);
  assert.equal(snapshot.effective.contextWindow, legacyPiContext(unknown, "openai-completions", source).effective.contextWindow);
});

test("old queued attempt without a policy freezes legacy before later enqueue, dispatch and follow-up", async t => {
  const state = emptyState(), sent = [];
  const configured = { ...source, api: "openai-completions", models: [{ ...unknown, outputBudget: { mode: "explicit", maxTokens: 24000 } }] };
  state.settings.piContextPolicy = { contextWindow: 65536, autoCompactTokens: 40000, autoCompactEnabled: true };
  const session = state.sessions.s = { id: "s", engine: "pi", project: "D:/synthetic-legacy-output", model: unknown.id,
    sourceConnectionId: source.id, sourceConnectionRevision: source.revision, messages: [], draftAttachments: [] };
  state.tasks.old = { id: "old", sessionId: "s", engine: "pi", status: "queued", createdAt: "2026-10-30T00:00:00Z", startedAt: null,
    input: { engine: "pi", text: "synthetic old queued", model: unknown.id, sourceConnectionId: source.id, sourceConnectionRevision: source.revision,
      executionMode: "read-only", attachments: [], references: [] } };
  let blocked = true;
  const relay = { store: { state, save() {} }, jobs: new Map(), getSession: id => state.sessions[id], modelSources: { get: () => configured },
    canRunTask: () => !blocked, async send(id, text, extra) {
      sent.push(extra[PI_CONTEXT_SNAPSHOT]); session.nativeIds = { pi: "synthetic-exact-existing" };
      session.messages.push({ id: "m_" + extra.taskId, taskId: extra.taskId, engine: "pi", role: "agent", status: "completed", executionEnded: true, piContextSnapshot: extra[PI_CONTEXT_SNAPSHOT] });
      return session;
    } };
  const scheduler = createTaskScheduler(relay); t.after(() => scheduler.close());
  const later = scheduler.enqueue({ sessionId: session.id, text: "synthetic later accepted" });
  assert.equal(later.input.piContextSnapshot.version, 1);
  const frozen = legacyPiContext(unknown, configured.api, configured);
  assert.deepEqual(session.piContextSnapshot, frozen);
  blocked = false; scheduler.kick();
  for (let i = 0; i < 100 && sent.length < 2; i++) await Promise.resolve();
  assert.equal(sent.length, 2); assert.ok(sent.every(snapshot => snapshot.version === 1 && snapshot.effective.maxTokens === frozen.effective.maxTokens));
  const followup = scheduler.enqueue({ sessionId: session.id, text: "synthetic later follow-up" });
  assert.deepEqual(followup.input.piContextSnapshot, frozen);
});

test("unproven historical source revisions cannot borrow today's output policy", () => {
  const native = { id: "s", engine: "pi", model: unknown.id, sourceConnectionId: source.id,
    nativeIds: { pi: "synthetic-native-exact" }, messages: [] };
  assert.throws(() => resolveSessionPiContext(native, unknown, "openai-completions", undefined, source), error => error.statusCode === 409);
  const session = { id: "s", engine: "pi", model: unknown.id, sourceConnectionId: source.id, messages: [] };
  const tasks = { old: { id: "old", sessionId: "s", status: "queued", input: { engine: "pi", model: unknown.id,
    sourceConnectionId: source.id, sourceConnectionRevision: null } } };
  assert.throws(() => resolveSessionPiContext(session, unknown, "openai-completions", undefined, source, tasks), error => error.statusCode === 409);
});

function metadataRelay(t, sources) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-output-metadata-"));
  let creates = 0, resolves = 0;
  const scanner = { peek: () => [], scan: async () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), close: async () => {} };
  const rejectEngine = () => { creates++; throw Error("NO_ENGINE_ALLOWED"); };
  const relay = createRelay({ dataDir: dir, resolveEngines: () => [], harnessScanner: scanner, engineScanner: scanner,
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false }, integrationEnv: {},
    libraryHome: path.join(dir, "synthetic-home"), skillRoots: [], mcpSources: [],
    createCodex: rejectEngine, createGrok: rejectEngine, createPi: rejectEngine,
    modelSources: { listMetadata: () => sources, get: id => sources.find(row => row.id === id),
      resolve: async () => { resolves++; throw Error("NO_CREDENTIAL_RESOLUTION_ALLOWED"); }, close: async () => {} },
  });
  t.after(async () => {
    await relay.close(); assert.equal(creates, 0); assert.equal(resolves, 0);
    assert.equal(path.dirname(dir), path.resolve(os.tmpdir())); assert.ok(path.basename(dir).startsWith("mh-output-metadata-"));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return relay;
}

test("valid context and compaction settings save with no configured model sources", t => {
  const relay = metadataRelay(t, []);
  const policy = { contextWindow: 65536, autoCompactTokens: 40000, autoCompactRatio: null, keepRecentTokens: null, autoCompactEnabled: true };
  assert.deepEqual(relay.patchSettings({ piContextPolicy: policy }).piContextPolicy, policy);
  const metadata = relay.getPiContextPolicy();
  assert.deepEqual(metadata.policy, policy); assert.deepEqual(metadata.models, []);
});

test("unknown Anthropic output does not hide capacity metadata or block unrelated compression settings", t => {
  const configured = { ...source, api: "anthropic-messages", models: [unknown] };
  const relay = metadataRelay(t, [configured]);
  const policy = { contextWindow: 65536, autoCompactTokens: 40000, autoCompactRatio: null, keepRecentTokens: null, autoCompactEnabled: true };
  assert.deepEqual(relay.patchSettings({ piContextPolicy: policy }).piContextPolicy, policy);
  const row = relay.getPiContextPolicy().models[0];
  assert.equal(row.error, null); assert.equal(row.effective.contextWindow, 65536);
  assert.equal(row.effective.compaction.triggerTokens, 40000); assert.ok(row.recommendation);
  assert.equal(row.requestOutputPolicy, null); assert.equal(row.outputPolicyError.code, "PI_OUTPUT_LIMIT_REQUIRED");
  const session = relay.createSession({ engine: "pi", project: relay.store.dataDir, model: unknown.id,
    sourceConnectionId: source.id, sourceConnectionRevision: source.revision });
  assert.throws(() => relay.enqueueTask({ sessionId: session.id, text: "synthetic blocked dispatch" }), error => error.code === "PI_OUTPUT_LIMIT_REQUIRED");
  assert.equal(Object.keys(relay.store.state.tasks).length, 0);
});

test("synthetic Relay truncation preserves partial text and settles its task as failed without replay", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-output-relay-length-"));
  const configured = { ...source, api: "openai-completions", models: [unknown] };
  let calls = 0;
  const scanner = { peek: () => [], scan: async () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), close: async () => {} };
  const relay = createRelay({ dataDir: dir, resolveEngines: () => [], harnessScanner: scanner, engineScanner: scanner,
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false }, integrationEnv: {},
    libraryHome: path.join(dir, "synthetic-home"), skillRoots: [], mcpSources: [], now: () => new Date("2026-10-31T00:00:00Z"),
    modelSources: { listMetadata: () => [configured], get: () => configured, resolve: async () => ({ ...configured, apiKey: "synthetic-only" }), close: async () => {} },
    createCodex: () => { throw Error("NO_NATIVE_ENGINE"); }, createGrok: () => { throw Error("NO_NATIVE_ENGINE"); },
    createPi: () => ({ capabilities: {}, async start() {}, async initialize() {}, async close() {},
      async sessionNew() { return { sessionId: "synthetic-native-output" }; },
      async sessionPrompt() { calls++; return { status: "completed", stopReason: "length", text: "synthetic partial output", executionEnded: true, turnId: "synthetic-turn" }; },
    }),
  });
  relay.store.state.settings.autoCollectArtifacts = false;
  t.after(async () => { await relay.close(); assert.equal(path.dirname(dir), path.resolve(os.tmpdir())); assert.ok(path.basename(dir).startsWith("mh-output-relay-length-")); fs.rmSync(dir, { recursive: true, force: true }); });
  const session = relay.createSession({ engine: "pi", project: dir, model: unknown.id,
    sourceConnectionId: source.id, sourceConnectionRevision: source.revision });
  const task = relay.enqueueTask({ sessionId: session.id, text: "synthetic truncation request" });
  for (let i = 0; i < 100 && !["failed", "completed"].includes(relay.getTask(task.id).status); i++) await new Promise(resolve => setImmediate(resolve));
  const result = relay.getTask(task.id), message = session.messages.find(row => row.taskId === task.id && row.role === "agent");
  assert.equal(result.status, "failed"); assert.equal(result.stopReason, "length"); assert.equal(result.errorCode, "PI_OUTPUT_TRUNCATED");
  assert.equal(result.executionEnded, true); assert.equal(message.text, "synthetic partial output"); assert.equal(message.status, "failed");
  assert.equal(calls, 1); assert.equal(Object.keys(relay.store.state.tasks).length, 1); assert.equal(session.busy, false);
});
