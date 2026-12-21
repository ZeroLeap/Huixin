"use strict";

// Real pinned serializers, synthetic catalog+SSE fetch only. Temporary explicit
// auth/session paths and disabled resource loading prevent ambient user access.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises"), os = require("node:os"), path = require("node:path");
const { PiSdkAdapter, detectPiRuntime } = require("../adapters/pi-sdk");
const { createModelSources, createMemoryVault } = require("../../app/lib/model-sources");
const { resolvePiContext } = require("../../app/lib/pi-context-policy");
const runtimePath = path.resolve(__dirname, "../../runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
assert.equal(detectPiRuntime(runtimePath).compatible, true, "requires fixed Pi SDK 1.4.0; cannot silently skip");
const MODEL = "synthetic-metadata-model";
const FIELDS = ["max_tokens", "max_completion_tokens", "max_output_tokens"];
function sse(api) {
  let rows;
  if (api === "openai-completions") rows = [
    { id: "synthetic", choices: [{ index: 0, delta: { content: "synthetic complete" }, finish_reason: null }] },
    { id: "synthetic", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
  ];
  if (api === "openai-responses") {
    const item = { id: "msg_synthetic", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "synthetic complete", annotations: [] }] };
    rows = [{ type: "response.created", response: { id: "resp_synthetic", status: "in_progress" } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: item.id, delta: "synthetic complete" },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "resp_synthetic", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }];
  }
  if (api === "anthropic-messages") rows = [
    { type: "message_start", message: { id: "msg_synthetic", type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "synthetic complete" } },
    { type: "content_block_stop", index: 0 }, { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }, { type: "message_stop" }];
  return new Response(rows.map(row => `${api === "openai-completions" ? "" : "event: " + row.type + "\n"}data: ${JSON.stringify(row)}\n\n`).join("") + (api === "openai-completions" ? "data: [DONE]\n\n" : ""), { headers: { "content-type": "text/event-stream" } });
}
async function fixture(t, { api = "openai-completions", explicit, upstream = false, context = 131072, output = 40000, contextPolicy } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-auto-metadata-wire-")), project = path.join(root, "project"), sessions = path.join(root, "sessions");
  await fs.mkdir(project); await fs.mkdir(sessions);
  let now = Date.UTC(2026, 9, 31), catalogCalls = 0, catalogContext = context, catalogOutput = output, adapter;
  const payloads = [];
  const manager = createModelSources({ dataDir: path.join(root, "sources"), vault: createMemoryVault(), now: () => now,
    fetchImpl: async () => { catalogCalls++; return new Response(JSON.stringify({ models: [{ slug: MODEL, limit: { context: catalogContext, output: catalogOutput } }] }), { headers: { "content-type": "application/json" } }); } });
  t.after(async () => {
    await adapter?.close(); await manager.close();
    const temp = await fs.realpath(os.tmpdir()), absolute = await fs.realpath(root);
    assert.equal(path.dirname(absolute), temp); assert.ok(path.basename(absolute).startsWith("mh-auto-metadata-wire-"));
    await fs.rm(absolute, { recursive: true, force: true });
  });
  const saved = await manager.upsert({ name: "Synthetic source", kind: "cpa", executionTopology: "unknown", baseUrl: "https://synthetic.invalid", api,
    models: [{ id: MODEL, reasoning: { mode: "disabled" }, ...(explicit ? { outputBudget: { mode: "explicit", maxTokens: explicit } } : upstream ? { outputBudget: { mode: "upstream" } } : {}) }], credential: "synthetic-only-key" });
  const lookup = await manager.ensureModelMetadata(saved.id, { expectedRevision: saved.revision }); assert.equal(lookup.status, "ready");
  const metadata = manager.getModelMetadata(saved.id, MODEL), raw = manager.get(saved.id);
  const model = { ...raw.models[0], providerMetadata: metadata }, source = { ...raw, apiKey: "synthetic-only-key", models: [model] };
  const snapshot = resolvePiContext(model, api, contextPolicy, source);
  adapter = new PiSdkAdapter({ cwd: project, projectRoot: project, sessionRoot: sessions, runtimePath, model: MODEL, modelSource: source, piContextSnapshot: snapshot,
    recoveryTransport: { fetch: async (_input, init) => { payloads.push(JSON.parse(init.body)); return sse(api); } } });
  await adapter.start(); const { sessionId } = await adapter.sessionNew();
  return { adapter, sessionId, manager, source, model, snapshot, payloads, metadata, catalogCalls: () => catalogCalls,
    async refresh(nextContext, nextOutput) { catalogContext = nextContext; catalogOutput = nextOutput; now = Date.parse(metadata.expiresAt) + 1; return manager.ensureModelMetadata(saved.id, { expectedRevision: saved.revision }); } };
}
const run = f => f.adapter.sessionPrompt({ sessionId: f.sessionId, text: "synthetic request" });

for (const api of ["openai-completions", "openai-responses"]) test(`${api} explicit upstream mode keeps automatic capacity without an optional output cap`, async t => {
  const f = await fixture(t, { api, upstream: true });
  assert.equal(f.snapshot.effective.contextWindow, 131072); assert.equal(f.snapshot.effective.capacitySource, "provider_catalog");
  assert.equal(f.snapshot.effective.maxTokens, 40000); assert.equal(f.snapshot.requestOutputPolicy.mode, "upstream");
  const result = await run(f); assert.equal(result.status, "completed"); assert.equal(result.text, "synthetic complete");
  assert.equal(f.catalogCalls(), 1); assert.equal(f.payloads.length, 1);
  for (const field of FIELDS) assert.equal(Object.hasOwn(f.payloads[0], field), false);
});

test("Anthropic automatic exact source-catalog output reaches final max_tokens without manual setup", async t => {
  const f = await fixture(t, { api: "anthropic-messages" });
  assert.equal(f.snapshot.requestOutputPolicy.basis, "source-catalog"); assert.equal(f.snapshot.requestOutputPolicy.maxTokens, 40000);
  assert.equal((await run(f)).status, "completed"); assert.equal(f.payloads[0].max_tokens, 40000);
  assert.equal(Object.hasOwn(f.payloads[0], "max_output_tokens"), false); assert.equal(f.payloads.length, 1);
});

for (const api of ["openai-completions", "openai-responses", "anthropic-messages"]) test(`${api} explicit user output override wins over automatic catalog output`, async t => {
  const f = await fixture(t, { api, explicit: 12000 });
  assert.equal(f.snapshot.effective.contextWindow, 131072); assert.equal(f.snapshot.requestOutputPolicy.mode, "explicit");
  assert.equal((await run(f)).status, "completed");
  const fields = FIELDS.filter(field => Object.hasOwn(f.payloads[0], field)); assert.equal(fields.length, 1); assert.equal(f.payloads[0][fields[0]], 12000);
});

test("manual context/compression override cannot silently reduce automatic Anthropic output requirement", async t => {
  const f = await fixture(t, { api: "anthropic-messages", contextPolicy: { contextWindow: 65536, autoCompactTokens: 40000, autoCompactEnabled: true } });
  assert.equal(f.snapshot.effective.contextWindow, 65536); assert.equal(f.snapshot.effective.compaction.reserveTokens, 25536);
  assert.equal((await run(f)).status, "completed"); assert.equal(f.payloads[0].max_tokens, 40000);
});

test("refreshing catalog metadata cannot rewrite the exact active session's frozen request policy", async t => {
  const f = await fixture(t, { api: "anthropic-messages" });
  assert.equal((await run(f)).status, "completed"); await f.refresh(262144, 50000);
  assert.equal(f.manager.getModelMetadata(f.source.id, MODEL).maxOutputTokens, 50000);
  assert.equal((await run(f)).status, "completed"); assert.equal(f.payloads.length, 2);
  assert.ok(f.payloads.every(payload => payload.max_tokens === 40000)); assert.equal(f.snapshot.effective.contextWindow, 131072);
});

test("concurrent source metadata stays isolated in each fixed-SDK request", async t => {
  const [a, b] = await Promise.all([fixture(t, { api: "anthropic-messages", context: 131072, output: 40000 }), fixture(t, { api: "anthropic-messages", context: 262144, output: 60000 })]);
  const results = await Promise.all([run(a), run(b)]); assert.ok(results.every(result => result.status === "completed"));
  assert.notEqual(a.source.id, b.source.id); assert.equal(a.payloads[0].max_tokens, 40000); assert.equal(b.payloads[0].max_tokens, 60000);
  assert.equal(a.snapshot.effective.contextWindow, 131072); assert.equal(b.snapshot.effective.contextWindow, 262144);
});
