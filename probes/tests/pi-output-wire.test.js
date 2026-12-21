"use strict";

// Pinned SDK 1.4.0 serializers with injected fetch, private temp auth/session paths,
// isolated resources and synthetic SSE. Never starts Relay or calls a provider.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const syncFs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PiSdkAdapter, detectPiRuntime } = require("../adapters/pi-sdk");
const { resolvePiContext, legacyPiContext } = require("../../app/lib/pi-context-policy");
const runtimePath = path.resolve(__dirname, "../../runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
assert.equal(detectPiRuntime(runtimePath).compatible, true, "wire acceptance requires the pinned installed SDK; it cannot silently skip");
const FIELDS = ["max_tokens", "max_completion_tokens", "max_output_tokens"];
const APIS = ["openai-completions", "openai-responses", "anthropic-messages"];
// Set MH_WIRE_EVIDENCE_FILE only when an explicit export of synthetic wire
// payload diagnostics is needed. Otherwise the test uses temporary directories.
const evidencePath = process.env.MH_WIRE_EVIDENCE_FILE ? path.resolve(process.env.MH_WIRE_EVIDENCE_FILE) : null;
const IMAGE = { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==" };
function evidence(label, api, payload) {
  if (!evidencePath) return;
  const record = { label, api, model: payload.model, outputFields: Object.fromEntries(FIELDS.filter(key => Object.hasOwn(payload, key)).map(key => [key, payload[key]])),
    toolCount: payload.tools?.length || 0, stream: payload.stream === true, temperature: payload.temperature ?? null,
    reasoningEffort: payload.reasoning_effort ?? payload.reasoning?.effort ?? payload.output_config?.effort ?? null };
  const all = syncFs.existsSync(evidencePath) ? JSON.parse(syncFs.readFileSync(evidencePath, "utf8")) : [];
  syncFs.mkdirSync(path.dirname(evidencePath), { recursive: true });
  syncFs.writeFileSync(evidencePath, JSON.stringify([...all.filter(row => row.label !== label), record], null, 2) + "\n");
}
function sse(api, model, text = "synthetic complete", truncated = false) {
  let rows;
  if (api === "openai-completions") rows = [
    { id: "wire", choices: [{ index: 0, delta: { content: text }, finish_reason: null }] },
    { id: "wire", choices: [{ index: 0, delta: {}, finish_reason: truncated ? "length" : "stop" }] },
  ];
  if (api === "openai-responses") {
    const item = { id: "msg_wire", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
    rows = [
      { type: "response.created", response: { id: "resp_wire", status: "in_progress" } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: item.id, delta: text },
      { type: "response.output_item.done", output_index: 0, item },
      { type: truncated ? "response.incomplete" : "response.completed", response: { id: "resp_wire", status: truncated ? "incomplete" : "completed", output: [item],
        ...(truncated ? { incomplete_details: { reason: "max_output_tokens" } } : {}), usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ];
  }
  if (api === "anthropic-messages") rows = [
    { type: "message_start", message: { id: "msg_wire", type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: truncated ? "max_tokens" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  return new Response(rows.map(row => `${api === "openai-completions" ? "" : "event: " + row.type + "\n"}data: ${JSON.stringify(row)}\n\n`).join("") + (api === "openai-completions" ? "data: [DONE]\n\n" : ""),
    { headers: { "content-type": "text/event-stream" } });
}
async function fixture(t, config = {}) {
  const api = config.api || "openai-completions";
  const model = { id: "synthetic-output-model", reasoning: { mode: "disabled" }, ...config.model };
  const source = { id: "output-fixture", revision: 1, api, baseUrl: config.baseUrl || "https://synthetic.invalid/v1", models: [model], apiKey: "synthetic-fixed-key" };
  const snapshot = config.snapshot || resolvePiContext(model, api, config.contextPolicy, source);
  if (config.frozenV2) {
    snapshot.version = 2; delete snapshot.outputContinuation;
    snapshot.requestOutputPolicy = { version: 1, api, modelId: model.id, mode: "explicit", maxTokens: model.outputBudget.maxTokens, basis: "source-model-explicit" };
  }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-output-wire-"));
  const project = path.join(root, "project"), sessions = path.join(root, "sessions");
  await fs.mkdir(project); await fs.mkdir(sessions);
  const payloads = [];
  const adapter = new PiSdkAdapter({ cwd: project, projectRoot: project, sessionRoot: sessions, runtimePath,
    modelSource: source, model: model.id, ...(config.effort ? { effort: config.effort } : {}),
    piContextSnapshot: snapshot,
    recoveryTransport: { fetch: async (input, init) => {
      const payload = JSON.parse(init.body); payloads.push(payload);
      if (config.label) evidence(config.label, api, payload);
      if (config.fetch) return config.fetch(input, init, payload);
      return sse(api, model.id, config.text, config.truncated);
    } },
  });
  const adapters = [adapter];
  t.after(async () => {
    for (const current of adapters.reverse()) await current.close();
    const absolute = await fs.realpath(root), temp = await fs.realpath(os.tmpdir());
    assert.equal(path.dirname(absolute), temp); assert.ok(path.basename(absolute).startsWith("mh-output-wire-"));
    await fs.rm(absolute, { recursive: true, force: true });
  });
  await adapter.start();
  if (config.priorHook) {
    const original = adapter.modelRuntime.streamSimple.bind(adapter.modelRuntime);
    adapter.modelRuntime.streamSimple = (m, context, options) => original(m, context, { ...options, onPayload: config.priorHook });
  }
  const { sessionId } = await adapter.sessionNew();
  return { adapter, sessionId, payloads, model, source, project, sessions, track: current => adapters.push(current) };
}
const run = (f, extra = {}) => f.adapter.sessionPrompt({ sessionId: f.sessionId, text: "synthetic wire input", ...extra });
function noOutputFields(payload) { for (const key of FIELDS) assert.equal(Object.hasOwn(payload, key), false, key + " must be absent from final serialized JSON"); }
function exactOutput(payload, api, budget) {
  const keys = FIELDS.filter(key => Object.hasOwn(payload, key)); assert.equal(keys.length, 1);
  assert.equal(payload[keys[0]], budget);
  if (api === "openai-responses") assert.equal(keys[0], "max_output_tokens");
  if (api === "anthropic-messages") assert.equal(keys[0], "max_tokens");
}

for (const api of APIS.slice(0, 2)) for (const id of ["synthetic-unknown", "proxy-gpt-6.1-sol", "gpt-6.1-sol"]) {
  test(`${api} explicit upstream final JSON omits all output limits for ${id}`, async t => {
    const f = await fixture(t, { api, model: { id, outputBudget: { mode: "upstream" } }, label: `${api}:upstream:${id}` });
    const result = await run(f);
    assert.equal(result.status, "completed"); assert.equal(result.text, "synthetic complete"); assert.equal(f.payloads.length, 1);
    noOutputFields(f.payloads[0]); assert.equal(f.payloads[0].stream, true);
  });
}

for (const api of APIS) test(`${api} explicit output reaches the final JSON exactly`, async t => {
  const f = await fixture(t, { api, model: { outputBudget: { mode: "explicit", maxTokens: 12345 } }, label: `${api}:explicit` });
  assert.equal((await run(f)).status, "completed"); assert.equal(f.payloads.length, 1);
  exactOutput(f.payloads[0], api, 12345);
});

test("Anthropic default required output uses only an exact official model configuration", async t => {
  const f = await fixture(t, { api: "anthropic-messages", model: { id: "claude-opus-5-5" }, baseUrl: "https://api.anthropic.com/v1", label: "anthropic:required-exact" });
  assert.equal((await run(f)).status, "completed"); assert.equal(f.payloads.length, 1);
  const cap = f.adapter.options.piContextSnapshot.requestOutputPolicy.maxTokens;
  assert.ok(cap > 0); exactOutput(f.payloads[0], "anthropic-messages", cap);
});

test("Anthropic unknown required output rejects before any provider request", async t => {
  let calls = 0;
  await assert.rejects(fixture(t, { api: "anthropic-messages", fetch: async () => { calls++; throw Error("must not run"); } }), error => error.code === "PI_OUTPUT_LIMIT_REQUIRED");
  assert.equal(calls, 0);
});

for (const api of APIS.slice(0, 2)) test(`${api} final hook removes SDK/prior-hook limits while preserving effort, tools, images and sampling`, async t => {
  let hookCalls = 0;
  const f = await fixture(t, { api, effort: "high", model: { input: ["text", "image"], outputBudget: { mode: "upstream" }, reasoning: { mode: "manual", api, levels: ["low", "medium", "high"], defaultEffort: "medium", protocol: api === "openai-completions" ? { thinkingFormat: "openai", supportsReasoningEffort: true } : {} } },
    priorHook(payload) { hookCalls++; return { ...payload, ...(api === "openai-completions" ? { max_tokens: 999, max_completion_tokens: 999 } : { max_output_tokens: 999 }), temperature: 0.25, top_p: 0.8 }; }, label: `${api}:final-hook` });
  assert.equal((await run(f, { images: [IMAGE] })).status, "completed"); assert.equal(hookCalls, 1);
  const payload = f.payloads[0]; noOutputFields(payload);
  assert.ok(payload.tools.length >= 2); assert.equal(payload.temperature, 0.25); assert.equal(payload.top_p, 0.8);
  assert.equal(payload.reasoning_effort || payload.reasoning?.effort, "high");
  const inputs = api === "openai-completions" ? payload.messages : payload.input;
  assert.ok(JSON.stringify(inputs).includes(IMAGE.data), "actual image content remains on the request");
  assert.equal(JSON.stringify(f.adapter.events).includes(IMAGE.data), false);
});

test("explicit final hook wins over prior-hook output fields without discarding other fields", async t => {
  const f = await fixture(t, { api: "openai-responses", model: { outputBudget: { mode: "explicit", maxTokens: 12345 } },
    priorHook: payload => ({ ...payload, max_output_tokens: 999, temperature: 0.25 }), label: "responses:explicit-final-hook" });
  assert.equal((await run(f)).status, "completed"); exactOutput(f.payloads[0], "openai-responses", 12345); assert.equal(f.payloads[0].temperature, 0.25);
});

test("final payload model substitution is rejected locally before any provider request", async t => {
  const f = await fixture(t, { priorHook: payload => ({ ...payload, model: "synthetic-unapproved-model" }) });
  const result = await run(f);
  assert.equal(result.status, "failed"); assert.equal(f.payloads.length, 0); assert.equal(result.currentModel, f.model.id);
});

for (const api of APIS.slice(0, 2)) test(`${api} foreign protocol output field injection fails before fetch`, async t => {
  const foreign = api === "openai-completions" ? "max_output_tokens" : "max_tokens";
  const f = await fixture(t, { api, priorHook: payload => ({ ...payload, [foreign]: 999 }) });
  const result = await run(f); assert.equal(result.status, "failed"); assert.equal(f.payloads.length, 0);
  assert.equal(result.errorInfo.category, "invalid_request");
});

test("Anthropic explicit output cannot silently lower manual thinking effort to fit a budget", async t => {
  const api = "anthropic-messages";
  const f = await fixture(t, { api, effort: "high", model: { outputBudget: { mode: "explicit", maxTokens: 1000 },
    reasoning: { mode: "manual", api, levels: ["low", "medium", "high"], defaultEffort: "medium", protocol: { forceAdaptiveThinking: false } } } });
  const result = await run(f);
  assert.equal(result.status, "failed"); assert.equal(f.payloads.length, 0);
  assert.equal(f.adapter.currentEffort, "high"); assert.equal(result.errorInfo.category, "invalid_request");
});

for (const api of APIS) test(`${api} frozen v2 provider truncation preserves text and remains failed`, async t => {
  const f = await fixture(t, { api, frozenV2: true, model: { outputBudget: { mode: "explicit", maxTokens: 12000 } }, truncated: true, text: "synthetic partial output", label: `${api}:truncated` });
  assert.equal(f.adapter.session.autoCompactionEnabled, true);
  const result = await run(f); assert.equal(result.status, "failed"); assert.equal(result.text, "synthetic partial output");
  assert.equal(result.executionEnded, true); assert.equal(f.payloads.length, 1); assert.equal(result.stopReason, "length");
  assert.equal(result.errorCode, "PI_OUTPUT_TRUNCATED"); assert.equal(f.adapter.session.autoCompactionEnabled, true);
});

test("legacy v1 length never starts automatic compaction or repeats the request, then restores compaction", async t => {
  const model = { id: "synthetic-output-model", reasoning: { mode: "disabled" } };
  const snapshot = legacyPiContext(model, "openai-completions", { id: "output-fixture", revision: 1 });
  const f = await fixture(t, { model, snapshot, truncated: true, text: "synthetic legacy partial", label: "completions:legacy-v1-length" });
  assert.equal(f.adapter.session.autoCompactionEnabled, true);
  const result = await run(f);
  assert.equal(result.status, "failed"); assert.equal(result.stopReason, "length"); assert.equal(result.errorCode, "PI_OUTPUT_TRUNCATED");
  assert.equal(result.text, "synthetic legacy partial"); assert.equal(f.payloads.length, 1);
  assert.equal(f.adapter.session.autoCompactionEnabled, true);
});

for (const api of APIS.slice(0, 2)) test(`${api} low-level compression request cannot reintroduce an upstream output cap`, async t => {
  const f = await fixture(t, { api, model: { outputBudget: { mode: "upstream" } }, label: `${api}:compression-path-upstream` });
  const response = await f.adapter.modelRuntime.complete(f.adapter.model, { systemPrompt: "synthetic compression instruction",
    messages: [{ role: "user", content: "synthetic compression context", timestamp: 1 }] }, { maxTokens: 512 });
  assert.equal(response.stopReason, "stop"); assert.equal(f.payloads.length, 1); noOutputFields(f.payloads[0]);
  assert.equal(f.adapter.session.autoCompactionEnabled, true);
});

test("actual SDK session compaction omits upstream output fields and preserves its own settings", async t => {
  const f = await fixture(t, { model: { outputBudget: { mode: "upstream" } }, contextPolicy: { contextWindow: 32768, autoCompactTokens: 2048, autoCompactEnabled: true }, label: "completions:actual-session-compaction" });
  const session = f.adapter.session;
  const before = { ...session.settingsManager.getCompactionSettings(f.adapter.model) };
  for (let index = 0; index < 3; index++) {
    session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "synthetic history ".repeat(1000) }], timestamp: 1 + index * 2 });
    session.sessionManager.appendMessage({ role: "assistant", api: f.source.api, provider: f.adapter.provider, model: f.model.id,
      content: [{ type: "text", text: "synthetic previous result" }], timestamp: 2 + index * 2, stopReason: "stop",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  }
  const result = await session.compact();
  assert.ok(result.summary.includes("synthetic complete")); assert.ok(f.payloads.length > 0);
  for (const payload of f.payloads) noOutputFields(payload);
  assert.deepEqual(session.settingsManager.getCompactionSettings(f.adapter.model), before);
  assert.equal(session.autoCompactionEnabled, true);
});

test("context compression/window changes do not add an upstream output limit", async t => {
  const f = await fixture(t, { model: { outputBudget: { mode: "upstream" } }, contextPolicy: { contextWindow: 2048, autoCompactEnabled: false }, label: "completions:small-window-upstream" });
  assert.equal((await run(f)).status, "completed"); noOutputFields(f.payloads[0]);
  assert.equal(f.adapter.options.piContextSnapshot.effective.contextWindow, 2048);
});

test("v1 legacy output snapshot stays frozen at its original explicit wire budget", async t => {
  const model = { id: "synthetic-output-model", reasoning: { mode: "disabled" } };
  const snapshot = legacyPiContext(model, "openai-completions", { id: "output-fixture", revision: 1 });
  const f = await fixture(t, { model, snapshot, label: "completions:legacy-v1" });
  assert.equal((await run(f)).status, "completed"); exactOutput(f.payloads[0], "openai-completions", snapshot.effective.maxTokens);
});

test("v1 legacy final hook preserves the SDK-computed payload cap instead of forcing a new limit", async t => {
  const model = { id: "synthetic-output-model", reasoning: { mode: "disabled" } };
  const snapshot = legacyPiContext(model, "openai-completions", { id: "output-fixture", revision: 1 });
  const f = await fixture(t, { model, snapshot,
    priorHook: payload => ({ ...payload, max_tokens: 1234, max_completion_tokens: undefined }), label: "completions:legacy-passthrough" });
  assert.equal((await run(f)).status, "completed");
  assert.equal(f.payloads[0].max_tokens, 1234);
});

test("concurrent adapters retain independent upstream and explicit output policies", async t => {
  const [a, b] = await Promise.all([fixture(t, { model: { outputBudget: { mode: "upstream" } }, label: "completions:concurrent-upstream" }), fixture(t, { api: "openai-responses", model: { outputBudget: { mode: "explicit", maxTokens: 23456 } }, label: "responses:concurrent-explicit" })]);
  const results = await Promise.all([run(a), run(b)]); assert.ok(results.every(result => result.status === "completed"));
  noOutputFields(a.payloads[0]); exactOutput(b.payloads[0], "openai-responses", 23456);
  assert.equal(a.payloads.length, 1); assert.equal(b.payloads.length, 1);
});

test("cancellation stops the synthetic in-flight request without retries or an output-policy change", async t => {
  let entered, ready = new Promise(resolve => { entered = resolve; });
  const f = await fixture(t, { fetch: async (_input, init) => { entered(); return new Promise((_, reject) => {
    if (init.signal.aborted) reject(Object.assign(Error("synthetic aborted"), { name: "AbortError" }));
    else init.signal.addEventListener("abort", () => reject(Object.assign(Error("synthetic aborted"), { name: "AbortError" })), { once: true });
  }); }, label: "completions:cancelled-upstream" });
  const pending = run(f); await ready; await f.adapter.sessionCancel(f.sessionId);
  assert.equal((await pending).status, "interrupted"); assert.equal(f.payloads.length, 1); noOutputFields(f.payloads[0]);
});

for (const mode of ["saved-default", "queued-attempt", "legacy-index"]) test(`exact SDK session reload preserves ${mode} output policy`, async t => {
  const f = await fixture(t, { model: { outputBudget: { mode: "explicit", maxTokens: 12000 } } });
  assert.equal((await run(f)).status, "completed");
  await f.adapter.close();
  const indexPath = path.join(f.sessions, `${f.sessionId}.index.json`);
  if (mode === "legacy-index") {
    const index = JSON.parse(await fs.readFile(indexPath, "utf8")); delete index.piContextSnapshot;
    await fs.writeFile(indexPath, JSON.stringify(index));
  }
  const source = { ...f.source, models: [{ ...f.model, outputBudget: { mode: "explicit", maxTokens: 24000 } }] };
  const snapshot = mode === "queued-attempt" ? resolvePiContext({ ...f.model, outputBudget: { mode: "explicit", maxTokens: 18000 } }, source.api, undefined, source) : undefined;
  const payloads = [];
  const adapter = new PiSdkAdapter({ cwd: f.project, projectRoot: f.project, sessionRoot: f.sessions, runtimePath,
    modelSource: source, model: f.model.id, ...(snapshot ? { piContextSnapshot: snapshot } : {}),
    recoveryTransport: { fetch: async (_input, init) => {
      const payload = JSON.parse(init.body); payloads.push(payload); evidence("completions:reload:" + mode, source.api, payload);
      return sse(source.api, f.model.id);
    } },
  });
  f.track(adapter); await adapter.start(); await adapter.sessionLoad({ sessionId: f.sessionId });
  const result = await adapter.sessionPrompt({ sessionId: f.sessionId, text: "synthetic exact session continuation" });
  assert.equal(result.status, "completed"); assert.equal(payloads.length, 1);
  const expected = mode === "legacy-index" ? legacyPiContext(f.model, source.api, source).effective.maxTokens : mode === "queued-attempt" ? 18000 : 12000;
  exactOutput(payloads[0], source.api, expected);
  const saved = JSON.parse(await fs.readFile(indexPath, "utf8"));
  if (mode === "legacy-index") assert.equal(saved.piContextSnapshot.version, 1);
  else assert.equal(saved.piContextSnapshot.requestOutputPolicy.maxTokens, 12000, "a queued attempt cannot replace the bound session default");
});
