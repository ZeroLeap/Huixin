"use strict";
// All requests terminate in injected in-memory fetch functions. No real source,
// credential store, session history, catalog, model or search service is used.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { createPiCacheObservation } = require("../lib/pi-cache-observation");

const MODEL = "synthetic-cache-model", USER = "SYNTHETIC_USER_BODY_DO_NOT_LOG", KEY = "SYNTHETIC_AUTH_DO_NOT_LOG";
let realFetch, externalAttempts = 0;
before(() => { realFetch = globalThis.fetch; globalThis.fetch = async () => { externalAttempts++; throw new Error("TEST_NETWORK_FORBIDDEN"); }; });
after(() => { globalThis.fetch = realFetch; assert.equal(externalAttempts, 0); });
const identity = api => ({ sourceId: "source-synthetic", revision: 4, api, provider: "synthetic-provider", model: MODEL, ownerSessionId: "mh-owned" });
const frame = event => `data: ${JSON.stringify(event)}\n\n`;
const payload = (messages = [{ role: "user", content: USER }]) => ({ model: MODEL, messages: [{ role: "system", content: "Synthetic instructions" }, ...messages],
  tools: [{ type: "function", function: { name: "synthetic", parameters: { type: "object", properties: { cache_control: { type: "string" } } } } }] });
const chatRows = (usage = { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 5 } }) =>
  frame({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] })
  + frame({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], ...(usage ? { usage } : {}) }) + "data: [DONE]\n\n";
const response = text => new Response(text, { headers: { "content-type": "text/event-stream", "x-synthetic-secret": KEY } });
function observer(api = "openai-completions", extra = {}) {
  return createPiCacheObservation({ identity: identity(api), getContext: () => ({ nativeSessionId: "native-owned", cacheNamespace: "SYNTHETIC_CACHE_NAMESPACE_DO_NOT_LOG", turnId: "turn-owned" }), ...extra });
}
const send = async (o, body, text = chatRows()) => {
  const out = await o.wrapFetch(async () => response(text))("https://synthetic.invalid/v1/chat/completions", { method: "POST", body: JSON.stringify(body) });
  await out.text(); return o.snapshot().at(-1);
};

test("actual wire policy, private hashes and inclusive denominator stay separate from real cache/billing claims", async () => {
  let time = 100;
  const seen = [], o = observer("openai-completions", { now: () => time += 5, onObservation: row => seen.push(row) });
  const row = await send(o, { ...payload(), prompt_cache_key: "SYNTHETIC_CACHE_KEY_DO_NOT_LOG", prompt_cache_retention: "24h" });
  assert.equal(row.policy.promptCacheKey.state, "sent"); assert.match(row.policy.promptCacheKey.hash, /^[a-f0-9]{64}$/);
  assert.equal(row.policy.promptCacheRetention.value, "24h");
  assert.equal(row.policy.cacheControl.state, "omitted", "a schema property named cache_control is not an actual cache-control field");
  assert.equal(row.policy.cacheWarming, "off"); assert.equal(row.policy.providerCaching, "unknown");
  assert.equal(row.policy.cacheWarmingScope, "extra_keepalive_only");
  assert.equal(row.usage.complete, true); assert.equal(row.usage.cacheHitRatio, 0.4);
  assert.deepEqual(row.usage.counts, { prompt: 100, fresh: 55, read: 40, write: 5, output: 10 });
  assert.equal(row.usage.cacheHitEvidence, "provider_reported_hit"); assert.equal(row.usage.billing.state, "unknown");
  assert.ok(row.usage.rawFieldPresence.includes("prompt_tokens_details.cached_tokens"));
  assert.equal(row.usage.ttft.cacheEffect, "unknown"); assert.ok(row.usage.ttft.clientFirstTextMs >= 0);
  assert.equal(row.identity.ownerSessionId, "mh-owned"); assert.equal(row.identity.nativeSessionId, undefined);
  assert.match(row.identity.nativeSessionIdHash, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify([row, seen]), /SYNTHETIC_USER_BODY|SYNTHETIC_CACHE_KEY|SYNTHETIC_AUTH|native-owned|synthetic\.invalid|x-synthetic-secret|Synthetic instructions/);
  o.close();
});

test("wire prefix comparison records visible changes but never invents their cause or context coverage", async () => {
  const o = observer();
  const a = await send(o, payload());
  const b = await send(o, payload([{ role: "user", content: USER }, { role: "assistant", content: "synthetic old result" }]));
  assert.equal(a.prefix.change, "baseline_unavailable"); assert.equal(b.prefix.change, "history_appended");
  assert.equal(b.prefix.commonPrefixMessages, 1); assert.equal(a.prefix.systemHash, b.prefix.systemHash);
  assert.equal(a.prefix.toolsHash, b.prefix.toolsHash); assert.equal(b.contextCoverage.state, "unknown");
  const c = await send(o, payload([{ role: "user", content: USER }, { role: "assistant", content: "synthetic placeholder" }]));
  assert.equal(c.prefix.change, "history_rewritten"); assert.equal(c.prefix.commonPrefixMessages, 1); assert.equal(c.prefix.rootCause, "unknown");
  const changed = payload([{ role: "user", content: USER }]); changed.tools = [];
  const d = await send(o, changed); assert.ok(d.prefix.observedChanges.includes("tools_changed")); assert.equal(d.prefix.change, "history_shortened");
  assert.equal(d.attempt, 4); assert.equal(d.identity.turnId, "turn-owned");
  o.close();
});

test("adjacent request drift uses canonical UTF8 lengths and whole-message HMAC segments, never cached tokens", async () => {
  const o = observer(), unicode = "合成🔒";
  const a = await send(o, payload([{ role: "user", content: unicode }]));
  const b = await send(o, payload([{ role: "user", content: unicode }]));
  assert.equal(a.prefix.drift.comparable, false); assert.equal(a.prefix.drift.firstChangedRegion, "unknown");
  assert.equal(b.prefix.drift.comparable, true); assert.equal(b.prefix.drift.firstChangedRegion, "none");
  const bytes = Buffer.byteLength(JSON.stringify({ content: unicode, role: "user" }));
  assert.equal(b.prefix.segmentLengths.messageUtf8Bytes[0], bytes); assert.equal(b.prefix.segmentLengths.historyUtf8Bytes, bytes);
  assert.equal(b.prefix.drift.stableHistoryUtf8Bytes, bytes); assert.equal(b.prefix.drift.currentTailUtf8Bytes, 0);
  const c = await send(o, payload([{ role: "user", content: unicode }, { role: "user", content: "new synthetic user input" }]));
  assert.equal(c.prefix.drift.firstChangedRegion, "history"); assert.equal(c.prefix.drift.firstChangedMessageIndex, 1);
  assert.equal(c.prefix.drift.stableHistoryUtf8Bytes, bytes); assert.equal(c.prefix.drift.previousTailUtf8Bytes, 0);
  assert.ok(c.prefix.drift.currentTailUtf8Bytes > 0); assert.equal(c.usage.counts.read, 40, "wire byte lengths do not manufacture provider cache-read counts");
  assert.doesNotMatch(JSON.stringify(o.snapshot()), /合成|new synthetic user input|SYNTHETIC_CACHE_NAMESPACE/); o.close();
});

test("drift identifies system, tools and rewritten history in logical comparison order", async () => {
  const o = observer(); await send(o, payload());
  const system = payload(); system.messages[0].content = "new synthetic instructions";
  const a = await send(o, system); assert.equal(a.prefix.drift.firstChangedRegion, "system");
  const tools = JSON.parse(JSON.stringify(system)); tools.tools = [];
  const b = await send(o, tools); assert.equal(b.prefix.drift.firstChangedRegion, "tools");
  const history = JSON.parse(JSON.stringify(tools)); history.messages[1].content = "rewritten synthetic message";
  const c = await send(o, history); assert.equal(c.prefix.drift.firstChangedRegion, "history");
  assert.equal(c.prefix.drift.firstChangedMessageIndex, 0); assert.equal(c.prefix.drift.stableHistoryUtf8Bytes, 0);
  assert.equal(c.prefix.drift.cacheControlOnly, false); assert.equal(c.prefix.rootCause, "unknown"); o.close();
});

test("cache-control-only movement is reported without hiding wire rewrites or stripping business schema properties", async () => {
  const o = observer("anthropic-messages");
  const body = { model: MODEL, system: [{ type: "text", text: "synthetic system" }], tools: [], messages: [
    { role: "user", content: [{ type: "text", text: "synthetic A", cache_control: { type: "ephemeral" } }] },
    { role: "user", content: [{ type: "text", text: "synthetic B" }] },
  ] };
  await send(o, body, ""); const moved = JSON.parse(JSON.stringify(body));
  delete moved.messages[0].content[0].cache_control; moved.messages[1].content[0].cache_control = { type: "ephemeral" };
  const result = await send(o, moved, ""); assert.equal(result.prefix.change, "history_rewritten");
  assert.equal(result.prefix.drift.firstChangedRegion, "history"); assert.equal(result.prefix.drift.cacheControlOnly, true);
  assert.equal(result.usage.cacheHitEvidence, "unknown");
  const appended = JSON.parse(JSON.stringify(moved)); delete appended.messages[1].content[0].cache_control;
  appended.messages.push({ role: "user", content: [{ type: "text", text: "new synthetic input", cache_control: { type: "ephemeral" } }] });
  const next = await send(o, appended, ""); assert.equal(next.prefix.change, "history_rewritten");
  assert.equal(next.prefix.drift.cacheControlOnly, false, "new semantic input remains visible");
  assert.equal(next.prefix.drift.cacheCheckpointsChanged, true); assert.equal(next.prefix.drift.semanticCommonPrefixMessages, 2);
  assert.ok(next.prefix.drift.stableSemanticHistoryUtf8Bytes > next.prefix.drift.stableHistoryUtf8Bytes);
  o.close();
  const chat = observer(); const schema = payload(); await send(chat, schema);
  schema.tools[0].function.parameters.properties.cache_control.type = "number";
  const changed = await send(chat, schema); assert.equal(changed.prefix.drift.firstChangedRegion, "tools");
  assert.equal(changed.prefix.drift.cacheControlOnly, false); chat.close();
  const text = observer(); await send(text, payload([{ role: "user", content: '{"cache_control":"business-one"}' }]));
  const business = await send(text, payload([{ role: "user", content: '{"cache_control":"business-two"}' }]));
  assert.equal(business.prefix.drift.semanticCommonPrefixMessages, 0); assert.equal(business.prefix.drift.cacheControlOnly, false); text.close();
});

test("projection and compaction declarations are finite host evidence rather than cache-hit or success claims", async () => {
  const o = observer("openai-completions", { getContext: () => ({ nativeSessionId: "native-owned", cacheNamespace: "namespace", turnId: "turn-owned",
    changeReasons: ["compaction_request", "context_compacted", "tool_result_stable_projection", USER] }) });
  const row = await send(o, payload()); assert.deepEqual(row.declaredChangeReasons, ["compaction_request", "context_compacted", "tool_result_stable_projection"]);
  assert.equal(row.prefix.rootCause, "unknown"); assert.equal(row.policy.providerCaching, "unknown"); o.close();
});

test("new namespace/session, missing provenance, changed wire key/model and bounded fingerprints keep drift unknown", async () => {
  for (const missing of ["provider", "revision", "sourceId", "ownerSessionId", "api", "model"]) {
    const o = observer("openai-completions", { identity: { ...identity("openai-completions"), [missing]: undefined } });
    await send(o, payload()); const row = await send(o, payload()); assert.equal(row.prefix.drift.comparable, false); assert.equal(row.prefix.drift.firstChangedRegion, "unknown"); o.close();
  }
  const context = { nativeSessionId: "native-owned", cacheNamespace: "namespace-one", turnId: "turn-owned" };
  const o = observer("openai-completions", { getContext: () => context }); await send(o, payload());
  context.cacheNamespace = "namespace-two";
  assert.equal((await send(o, payload())).prefix.drift.comparable, false);
  context.nativeSessionId = "native-two";
  assert.equal((await send(o, payload())).prefix.drift.comparable, false);
  await send(o, { ...payload(), prompt_cache_key: "PRIVATE_CACHE_KEY_ONE" });
  const key = await send(o, { ...payload(), prompt_cache_key: "PRIVATE_CACHE_KEY_TWO" });
  assert.equal(key.prefix.drift.comparable, false); assert.equal(key.prefix.drift.cacheKeyChanged, true);
  const wrongModel = await send(o, { ...payload(), model: "unexpected-wire-model" }); assert.equal(wrongModel.prefix.drift.comparable, false);
  assert.doesNotMatch(JSON.stringify(o.snapshot()), /namespace-one|namespace-two|PRIVATE_CACHE_KEY/); o.close();
  const bounded = observer("openai-completions", { maxMessageHashes: 1 }); const long = payload([{ role: "user", content: "a" }, { role: "assistant", content: "b" }]);
  await send(bounded, long); const overflow = await send(bounded, long); assert.equal(overflow.prefix.segmentLengths.complete, false);
  assert.equal(overflow.prefix.drift.comparable, false); assert.equal(overflow.prefix.drift.currentTailUtf8Bytes, null); bounded.close();
});

test("unobserved request bodies break adjacency rather than comparing across an unseen attempt", async () => {
  const o = observer(); await send(o, payload());
  const unseen = await o.wrapFetch(async () => response(chatRows()))("synthetic", { method: "POST" }); await unseen.text();
  const gap = o.snapshot().at(-1); assert.equal(gap.payloadObserved, false); assert.equal(gap.prefix.drift.comparable, false);
  const next = await send(o, payload()); assert.equal(next.sequence, 3); assert.equal(next.prefix.drift.comparable, false);
  assert.equal(next.prefix.drift.firstChangedRegion, "unknown"); assert.equal(next.prefix.previousRequestId, null); o.close();
});

test("permission/schema changes are reported, never reverted to preserve a cache prefix", async () => {
  const context = { nativeSessionId: "native-one", turnId: "turn-one" };
  const o = observer("openai-completions", { getContext: () => context });
  const a = await send(o, payload());
  context.turnId = "turn-two"; context.changeReasons = ["permission_changed", USER];
  context.coverage = { state: "partial", source: "host_projection", includedMessages: 1, omittedMessages: 2, reasons: ["old_tool_result_compacted", USER], raw: USER };
  const b = await send(o, { ...payload(), tools: [] });
  assert.equal(b.attempt, 1); assert.equal(b.prefix.toolsHash === a.prefix.toolsHash, false);
  assert.deepEqual(b.declaredChangeReasons, ["permission_changed"]); assert.deepEqual(b.contextCoverage.reasons, ["old_tool_result_compacted"]);
  context.nativeSessionId = "native-two";
  const c = await send(o, payload()); assert.equal(c.prefix.change, "binding_changed"); assert.equal(c.prefix.commonPrefixMessages, null);
  assert.doesNotMatch(JSON.stringify(b), /SYNTHETIC_USER_BODY/); o.close();
});

test("missing cached usage, missing output, conflicts, EOF200 and truncated terminal retain unknown rates", async () => {
  for (const [usage, text] of [
    [{ prompt_tokens: 100, completion_tokens: 10 }, undefined],
    [{ prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 99 } }, undefined],
    [{ prompt_tokens: 10, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 20 } }, undefined],
    [{ prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 40 }, cached_tokens: 90 }, undefined],
    [null, ""],
    [null, frame({ choices: [], usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 90 } } })
      + frame({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { completion_tokens: 10 } }) + "data: [DONE]\n\n"],
    [null, frame({ choices: [{ delta: {}, finish_reason: null }], usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 90 } } })
      + frame({ choices: [{ delta: {}, finish_reason: "stop" }] }) + "data: [DONE]\n\n"],
    [null, frame({ choices: [{ delta: {}, finish_reason: "length" }], usage: { prompt_tokens: 10, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 9 } } }) + "data: [DONE]\n\n"],
  ]) {
    const o = observer(); const result = await send(o, payload(), text === undefined ? chatRows(usage) : text);
    assert.equal(result.httpStatus, 200); assert.equal(result.usage.complete, false); assert.equal(result.usage.cacheHitRatio, null);
    assert.equal(result.usage.cacheHitEvidence, "unknown"); o.close();
  }
});

test("partial Anthropic usage does not turn absent write/read fields into zeros", async () => {
  const o = observer("anthropic-messages");
  const rows = frame({ type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 0 } } })
    + frame({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }) + frame({ type: "message_stop" });
  const row = await send(o, { model: MODEL, system: [], messages: [{ role: "user", content: USER }] }, rows);
  assert.equal(row.usage.counts.fresh, 10); assert.equal(row.usage.counts.read, null); assert.equal(row.usage.counts.write, null);
  assert.equal(row.usage.counts.prompt, null); assert.equal(row.usage.cacheHitRatio, null); assert.equal(row.usage.complete, false); o.close();
});

test("transport exceptions and error bodies are untouched even if the diagnostic sink throws", async () => {
  const o = observer("openai-completions", { onObservation() { throw new Error(KEY); } });
  const error = new Error(KEY), wrapped = o.wrapFetch(async () => { throw error; });
  await assert.rejects(wrapped("https://synthetic.invalid", { body: JSON.stringify(payload()) }), caught => caught === error);
  let pulls = 0;
  const denied = await o.wrapFetch(async () => new Response(new ReadableStream({ pull(controller) { pulls++; controller.enqueue(new TextEncoder().encode(KEY)); } }, { highWaterMark: 0 }), { status: 401 }))
    ("https://synthetic.invalid", { body: JSON.stringify(payload()) });
  assert.equal(pulls, 0); assert.equal(denied.status, 401); await denied.body.cancel();
  assert.doesNotMatch(JSON.stringify(o.snapshot()), /SYNTHETIC_AUTH/); o.close();
});

test("body wrapper neither pre-reads nor tees; cancellation identity propagates once", async () => {
  const o = observer(); let reads = 0, cancels = 0, cancelReason;
  const reason = { synthetic: "cancel" };
  const result = await o.wrapFetch(async () => new Response(new ReadableStream({
    pull(controller) { reads++; controller.enqueue(new TextEncoder().encode(chatRows())); },
    cancel(value) { cancels++; cancelReason = value; },
  }, { highWaterMark: 0 }), { headers: { "x-private": KEY } }))("https://synthetic.invalid", { body: JSON.stringify(payload()) });
  assert.equal(reads, 0); assert.equal(result.headers.get("x-private"), KEY);
  const reader = result.body.getReader(); await reader.read(); await reader.cancel(reason);
  assert.equal(reads, 1); assert.equal(cancels, 1); assert.equal(cancelReason, reason);
  const row = o.snapshot().at(-1); assert.equal(row.bodyState, "sdk_closed_after_terminal"); assert.equal(row.usage.complete, true); o.close();
});

test("interrupted stream keeps partial observations unknown and forwards the same stream failure", async () => {
  const o = observer(), failure = new Error(KEY); let reads = 0;
  const result = await o.wrapFetch(async () => new Response(new ReadableStream({ pull(controller) {
    if (reads++) controller.error(failure); else controller.enqueue(new TextEncoder().encode(frame({ usage: { prompt_tokens: 10, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 9 } } })));
  } }, { highWaterMark: 0 })))("https://synthetic.invalid", { body: JSON.stringify(payload()) });
  await assert.rejects(result.text(), error => error === failure);
  assert.equal(o.snapshot()[0].bodyState, "interrupted"); assert.equal(o.snapshot()[0].usage.cacheHitRatio, null); o.close();
});

test("each real fetch attempt is counted once and late cancellation cannot overwrite a newer request", async () => {
  const o = observer(); let calls = 0, firstController;
  const fetchImpl = async () => {
    calls++;
    return calls === 1 ? new Response(new ReadableStream({ start(controller) { firstController = controller; } }, { highWaterMark: 0 })) : response(chatRows());
  };
  const fetch = o.wrapFetch(fetchImpl);
  assert.equal(o.wrapFetch(fetchImpl), fetch); assert.equal(o.wrapFetch(fetch), fetch, "same observer is never double wrapped");
  const first = await fetch("synthetic", { body: JSON.stringify(payload()) });
  const second = await fetch("synthetic", { body: JSON.stringify(payload()) }); await second.text();
  const before = o.snapshot(); assert.equal(before.length, 2); assert.equal(before[1].attempt, 2);
  assert.equal(before[1].usage.complete, true); await first.body.cancel("synthetic-stop");
  const after = o.snapshot(); assert.equal(after[0].bodyState, "cancelled"); assert.deepEqual(after[1], before[1]);
  assert.equal(calls, 2); assert.ok(firstController); o.close();
});

test("bounded hashes, missing identities, unsupported API fields and observer close are explicit", async () => {
  const o = createPiCacheObservation({ identity: { ...identity("anthropic-messages"), ownerSessionId: null }, maxRecords: 1, maxMessageHashes: 1 });
  await send(o, { model: MODEL, messages: [{ role: "user", content: "a" }, { role: "user", content: "b" }] }, "");
  const b = await send(o, { model: MODEL, messages: [] }, "");
  assert.equal(o.snapshot().length, 1); assert.equal(b.identity.nativeSessionIdHash, null);
  assert.equal(b.prefix.change, "unknown"); assert.equal(b.policy.promptCacheKey.state, "unsupported");
  assert.equal(b.contextCoverage.state, "unknown"); const size = o.snapshot().length;
  o.close(); let called = false; await o.wrapFetch(async () => { called = true; return new Response(""); })("synthetic");
  assert.equal(called, true); assert.equal(o.snapshot().length, size);
});

function actualSse(api) {
  if (api === "openai-completions") return response(chatRows());
  const providerFrame = event => `event: ${event.type}\n${frame(event)}`;
  const item = { id: "synthetic_msg", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] };
  if (api === "openai-responses") return response([
    { type: "response.created", response: { id: "synthetic_r", status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
    { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: item.id, delta: "ok" },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "synthetic_r", status: "completed", output: [item], usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110, input_tokens_details: { cached_tokens: 40, cache_write_tokens: 5 } } } },
  ].map(providerFrame).join(""));
  return response([
    { type: "message_start", message: { id: "synthetic_m", type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null,
      usage: { input_tokens: 55, output_tokens: 0, cache_read_input_tokens: 40, cache_creation_input_tokens: 5 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 10 } },
    { type: "message_stop" },
  ].map(providerFrame).join(""));
}

for (const api of ["openai-completions", "openai-responses", "anthropic-messages"]) test(`installed SDK1.4 ${api}: final wire fields and raw usage versus normalized buckets`, async () => {
  const sdkFile = path.resolve(__dirname, `../../runtime/pi/node_modules/@earendil-works/pi-ai/dist/api/${api}.js`);
  const { stream } = await import(pathToFileURL(sdkFile).href);
  const o = observer(api); const requests = [];
  const model = { api, id: MODEL, name: MODEL, provider: "synthetic", baseUrl: "https://synthetic.invalid/v1", reasoning: false, input: ["text"],
    contextWindow: 128000, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const context = { systemPrompt: "Synthetic instructions", messages: [{ role: "user", content: USER, timestamp: 1 }],
    tools: [{ name: "synthetic", description: "Synthetic only", parameters: { type: "object", properties: {} } }] };
  const run = (overrides = {}, missingRead = false) => stream({ ...model, ...overrides }, context, { apiKey: KEY, env: {}, sessionId: "SYNTHETIC_NATIVE_CACHE_KEY", cacheRetention: "short", maxRetries: 0,
    fetch: o.wrapFetch(async (_url, init) => {
      requests.push(JSON.parse(init.body)); const fixture = actualSse(api);
      return missingRead ? response((await fixture.text()).replace(/"cached_tokens":40,/g, "").replace(/"cache_read_input_tokens":40,/g, "")) : fixture;
    }) }).result();
  const result = await run(); assert.equal(result.stopReason, "stop");
  const row = o.snapshot().at(-1); assert.equal(row.usage.complete, true); assert.equal(row.usage.cacheHitRatio, 0.4);
  assert.deepEqual(row.usage.counts, { prompt: 100, fresh: 55, read: 40, write: 5, output: 10 });
  assert.equal(result.usage.input, 55); assert.equal(result.usage.cacheRead, 40); assert.equal(result.usage.cacheWrite, 5);
  if (api === "openai-completions") {
    assert.equal(requests[0].prompt_cache_key, undefined); assert.equal(row.policy.promptCacheKey.state, "omitted");
    await run({ baseUrl: "https://api.openai.com/v1" });
    assert.equal(requests[1].prompt_cache_key, "SYNTHETIC_NATIVE_CACHE_KEY"); assert.equal(o.snapshot().at(-1).policy.promptCacheKey.state, "sent");
  } else if (api === "openai-responses") {
    assert.equal(requests[0].prompt_cache_key, "SYNTHETIC_NATIVE_CACHE_KEY"); assert.equal(row.policy.promptCacheKey.state, "sent");
  } else {
    assert.equal(row.policy.cacheControl.state, "sent"); assert.ok(row.policy.cacheControl.count > 0);
    assert.equal(row.policy.promptCacheKey.state, "unsupported");
  }
  const partial = await run({}, true); assert.equal(partial.stopReason, "stop"); assert.equal(partial.usage.cacheRead, 0,
    "The SDK fills an absent raw read counter with zero");
  const unknown = o.snapshot().at(-1); assert.equal(unknown.usage.counts.read, null); assert.equal(unknown.usage.complete, false);
  assert.equal(unknown.usage.cacheHitRatio, null, "The observer does not mistake SDK defaults for reported cache misses");
  assert.doesNotMatch(JSON.stringify(o.snapshot()), /SYNTHETIC_USER_BODY|SYNTHETIC_NATIVE_CACHE_KEY|SYNTHETIC_AUTH|synthetic\.invalid|api\.openai\.com/);
  o.close();
});
