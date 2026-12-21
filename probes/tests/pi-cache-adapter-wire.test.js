"use strict";
// Actual pinned SDK/adapter and isolated session files, with every provider
// request handled in memory. No real configuration or credential layer.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises"), path = require("node:path"), os = require("node:os");
const { PiSdkAdapter, detectPiRuntime } = require("../adapters/pi-sdk");
const { resolvePiContext } = require("../../app/lib/pi-context-policy");
const { createPiCacheObservation } = require("../lib/pi-cache-observation");
const runtimePath = path.resolve(__dirname, "../../runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
const MODEL = "synthetic-cache-adapter", KEY = "SYNTHETIC_CACHE_ADAPTER_AUTH", PROMPT = "SYNTHETIC_CACHE_ADAPTER_PROMPT";
function sse(api, read = 40) {
  let rows;
  if (api === "openai-completions") rows = [{ id: "synthetic_chat", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] },
    { id: "synthetic_chat", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { ...(read === null ? {} : { cached_tokens: read }), cache_write_tokens: 5 } } }];
  if (api === "openai-responses") {
    const item = { id: "synthetic_msg", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] };
    rows = [{ type: "response.created", response: { id: "synthetic_r", status: "in_progress" } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: item.id, delta: "ok" },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "synthetic_r", status: "completed", output: [item], usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110, input_tokens_details: { ...(read === null ? {} : { cached_tokens: read }), cache_write_tokens: 5 } } } }];
  }
  if (api === "anthropic-messages") rows = [{ type: "message_start", message: { id: "synthetic_m", type: "message", role: "assistant", model: MODEL,
    content: [], stop_reason: null, usage: { input_tokens: 95 - (read || 0), output_tokens: 0, ...(read === null ? {} : { cache_read_input_tokens: read }), cache_creation_input_tokens: 5 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }, { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 10 } }, { type: "message_stop" }];
  return new Response(rows.map(row => `${api === "openai-completions" ? "" : `event: ${row.type}\n`}data: ${JSON.stringify(row)}\n\n`).join("")
    + (api === "openai-completions" ? "data: [DONE]\n\n" : ""), { headers: { "content-type": "text/event-stream" } });
}

test("turn cache accounting treats bounded observer loss and failed attempts as unknown without confusing global sequence", async () => {
  const adapter = new PiSdkAdapter({}); adapter.turnId = "turn-first"; adapter._usageIncomplete = false;
  adapter.requestObservation = createPiCacheObservation({ identity: { sourceId: "synthetic-source", api: "openai-completions", model: MODEL, ownerSessionId: "synthetic-owner" },
    getContext: () => ({ nativeSessionId: "synthetic-native", turnId: adapter.turnId }), maxRecords: 1 });
  adapter._cacheObservationTurnId = adapter.turnId; adapter._cacheObservationStartSequence = 0;
  const fetch = adapter.requestObservation.wrapFetch(async () => sse("openai-completions"));
  const send = async () => { const result = await fetch("synthetic", { body: JSON.stringify({ model: MODEL, messages: [] }) }); await result.text(); };
  await send(); await send();
  const overflow = adapter._cacheAccounting(true); assert.equal(overflow.requestCount, 2); assert.equal(overflow.coverageComplete, false);
  assert.equal(overflow.complete, false); assert.equal(overflow.cachedInputTokens, null);
  adapter.turnId = "turn-second"; adapter._cacheObservationTurnId = adapter.turnId; adapter._cacheObservationStartSequence = 2;
  await send();
  assert.equal(adapter._cacheAccounting(false).complete, false); const next = adapter._cacheAccounting(true);
  assert.equal(next.requestCount, 1); assert.equal(next.complete, true, "global sequence=3 is one actual request in the second turn");
  const failed = await adapter.requestObservation.wrapFetch(async () => new Response("synthetic-auth-error", { status: 401 }))
    ("synthetic", { body: JSON.stringify({ model: MODEL, messages: [] }) }); await failed.body.cancel();
  assert.equal(adapter._cacheAccounting(true).requestCount, 2); assert.equal(adapter._cacheAccounting(true).complete, false);
  adapter.requestObservation.close();
});

for (const api of ["openai-completions", "openai-responses", "anthropic-messages"]) test(`adapter actual fetch observation survives two ${api} turns`, async t => {
  assert.equal(detectPiRuntime(runtimePath).compatible, true);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-cache-adapter-test-")), project = path.join(root, "project"), sessions = path.join(root, "sessions");
  await fs.mkdir(project); await fs.mkdir(sessions);
  const originalFetch = globalThis.fetch; let externalAttempts = 0, requests = 0, readMode = 40, toolRound = false, toolCalls = 0, omitUsage = false; const events = [], usages = [];
  globalThis.fetch = async () => { externalAttempts++; throw new Error("TEST_NETWORK_FORBIDDEN"); };
  let adapter;
  t.after(async () => {
    try { await adapter?.close(); } finally {
      globalThis.fetch = originalFetch;
      const resolved = path.resolve(root); assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
      assert.match(path.basename(resolved), /^mh-cache-adapter-test-/); await fs.rm(resolved, { recursive: true, force: true });
    }
    assert.equal(externalAttempts, 0);
  });
  const source = { id: "source-cache-owner", revision: 7, api, baseUrl: "https://synthetic.invalid/v1", models: [{ id: MODEL, input: ["text"], reasoning: { mode: "disabled" }, outputBudget: { mode: "explicit", maxTokens: 1024 } }], apiKey: KEY };
  adapter = new PiSdkAdapter({ cwd: project, projectRoot: project, sessionRoot: sessions, runtimePath, model: MODEL, mhSessionId: "mh-cache-owner", sourceConnectionId: "source-cache-owner",
    modelSource: source, piContextSnapshot: resolvePiContext(source.models[0], api, { autoCompactEnabled: false, contextWindow: 32768, keepRecentTokens: 1024 }, source),
    getRequestContextCoverage: () => ({ state: "partial", source: "host_projection", includedMessages: 1, omittedMessages: 1, includedToolResults: 0, omittedToolResults: 1, reasons: ["old_tool_result_compacted"] }),
    onEvent: event => { const value = event.params?.normalized; if (value?.kind === "request_observation") events.push(value.observation); if (value?.kind === "usage") usages.push(value.usage); },
    recoveryTransport: { fetch: async (_url, init) => {
      requests++; assert.equal(JSON.parse(init.body).model, MODEL);
      if (omitUsage) return new Response('data: {"id":"synthetic_no_usage","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}\n\ndata: {"id":"synthetic_no_usage","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } });
      if (toolRound && toolCalls++ === 0) return new Response([
        { id: "synthetic_tool", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "synthetic_list", type: "function", function: { name: "mh_list_directory", arguments: JSON.stringify({ path: "." }) } }] }, finish_reason: null }] },
        { id: "synthetic_tool", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cache_write_tokens: 5 } } },
      ].map(row => `data: ${JSON.stringify(row)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
      return sse(api, readMode);
    } } });
  await adapter.start(); const { sessionId } = await adapter.sessionNew();
  const first = await adapter.sessionPrompt({ sessionId, text: PROMPT });
  const second = await adapter.sessionPrompt({ sessionId, text: PROMPT + " next" });
  assert.equal(first.status, "completed"); assert.equal(second.status, "completed"); assert.equal(requests, 2);
  assert.equal(first.usage.cacheAccounting.complete, true); assert.equal(second.usage.cacheAccounting.requestCount, 1);
  assert.equal(second.usage.cacheAccounting.cachedInputTokens, 40);
  assert.equal(usages[0].cacheAccounting.complete, false, "intermediate cumulative SDK usage is not a completed whole turn");
  const latest = new Map(events.map(row => [row.requestId, row])); assert.equal(latest.size, 2);
  const [a, b] = [...latest.values()];
  for (const row of [a, b]) {
    assert.equal(row.identity.ownerSessionId, "mh-cache-owner"); assert.equal(row.identity.sourceId, "source-cache-owner");
    assert.equal(row.identity.revision, 7); assert.equal(row.identity.api, api); assert.equal(row.attempt, 1);
    assert.equal(row.usage.complete, true); assert.equal(row.usage.cacheHitRatio, 0.4); assert.equal(row.policy.cacheWarming, "off");
    assert.equal(row.latency.purpose, "model_turn"); assert.equal(row.latency.basis, "actual_fetch");
    assert.ok(Number.isFinite(row.latency.firstOutputTextMs) && row.latency.firstOutputTextMs >= 0); assert.equal(row.usage.ttft.clientFirstTextMs, row.latency.firstOutputTextMs);
    assert.equal(row.contextCoverage.state, "partial"); assert.equal(row.contextCoverage.omittedToolResults, 1);
  }
  assert.equal(a.identity.nativeSessionIdHash, b.identity.nativeSessionIdHash); assert.notEqual(a.identity.turnId, b.identity.turnId);
  assert.equal(a.prefix.change, "baseline_unavailable");
  // Anthropic moves cache_control from the old last user message to the new
  // last user message. Hash actual wire content rather than hiding that rewrite.
  assert.equal(b.prefix.change, api === "anthropic-messages" ? "history_rewritten" : "history_appended");
  assert.equal(b.prefix.commonPrefixMessages, api === "anthropic-messages" ? 0 : 1);
  readMode = null;
  const missing = await adapter.sessionPrompt({ sessionId, text: PROMPT + " missing raw cache field" });
  assert.equal(missing.usage.cacheRead, 0); assert.equal(missing.usage.cacheAccounting.readKnown, false);
  assert.equal(missing.usage.cacheAccounting.complete, false); assert.equal(missing.usage.cacheAccounting.promptKnown, api !== "anthropic-messages");
  assert.ok(missing.usage.input > 0); assert.ok(missing.usage.output > 0);
  readMode = 0;
  const zero = await adapter.sessionPrompt({ sessionId, text: PROMPT + " explicit raw zero" });
  assert.equal(zero.usage.cacheAccounting.readKnown, true); assert.equal(zero.usage.cacheAccounting.cachedInputTokens, 0); assert.equal(zero.usage.cacheAccounting.complete, true);
  readMode = 40;
  if (api === "openai-completions") {
    toolRound = true;
    const mixed = await adapter.sessionPrompt({ sessionId, text: PROMPT + " mixed two provider requests" });
    assert.equal(mixed.status, "completed"); assert.equal(mixed.usage.cacheAccounting.requestCount, 2);
    assert.equal(mixed.usage.cacheAccounting.coverageComplete, true); assert.equal(mixed.usage.cacheAccounting.promptInputTokens, 200);
    assert.equal(mixed.usage.cacheAccounting.readKnown, false); assert.equal(mixed.usage.cacheAccounting.complete, false,
      "a known final request cannot erase an earlier missing raw counter in this turn");
    assert.equal(mixed.usage.cacheRead, 40); toolRound = false;
    omitUsage = true;
    const partial = await adapter.sessionPrompt({ sessionId, text: PROMPT + " SDK partial before compact" });
    assert.equal(partial.usageComplete, false); assert.equal(adapter._responseUsageIncomplete, true); omitUsage = false;
    const before = { ...adapter.session.settingsManager.getCompactionSettings(adapter.model) };
    for (let index = 0; index < 3; index++) {
      adapter.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "synthetic private history ".repeat(1000) }], timestamp: index * 2 + 10 });
      adapter.session.sessionManager.appendMessage({ role: "assistant", api, provider: adapter.provider, model: MODEL, content: [{ type: "text", text: "ok" }], timestamp: index * 2 + 11,
        stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
    }
    const callsBefore = requests;
    const compact = await adapter.executeCommand({ name: "compact", nativeId: sessionId, timeoutMs: 30000 });
    assert.equal(compact.status, "completed"); assert.ok(requests > callsBefore, "manual compact went through injected fetch");
    const compactRows = [...new Map(events.filter(row => row.identity.turnId === adapter.turnId).map(row => [row.requestId, row])).values()];
    assert.equal(compactRows.length, requests - callsBefore); assert.ok(compactRows.every(row => row.usage.complete));
    assert.ok(compactRows.every(row => row.latency.purpose === "compaction" && row.latency.firstOutputTextMs !== null), "summary output is observed request text, not a public-first-text claim");
    assert.ok(compactRows.every(row => row.contextCoverage.state === "unknown" && row.contextCoverage.omittedToolResults === null), "manual compact cannot reuse the previous prompt/job coverage");
    assert.equal(adapter._usage.cacheAccounting.requestCount, requests - callsBefore); assert.equal(adapter._usage.cacheAccounting.complete, true);
    assert.equal(adapter.requestRecovery, null, "manual compaction did not add recovery/replay policy");
    assert.deepEqual(adapter.session.settingsManager.getCompactionSettings(adapter.model), before);
  }
  assert.doesNotMatch(JSON.stringify(events), new RegExp(`${KEY}|${PROMPT}|${sessionId}|synthetic\\.invalid`));
});
