"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { endpointHash } = require("../lib/web-capabilities");
const { createWebNativeExecutor, resolveNativeSearchCapability } = require("../lib/web-native-executor");
const SECRET = "synthetic-private-key-12345";
const url = "https://provider.example/v1";
const binding = (api = "openai-responses") => ({ sourceId: "source-a", revision: 4, api, model: "synthetic-model",
  provider: "mh-source-source-a", adapterVersion: "native-sidecar-1", endpointHash: endpointHash(url) });
const capability = (protocol = "openai-responses", authType = "bearer") => ({ status: "supported", protocol, authType, reference: "synthetic-declaration" });
const source = (api = "openai-responses", patch = {}) => ({ id: "source-a", revision: 4, api, baseUrl: url,
  models: [{ id: "synthetic-model" }], apiKey: SECRET, nativeSearch: capability(api, api === "anthropic-messages" ? "anthropic-api-key" : "bearer"), ...patch });
const usage = { input_tokens: 100, output_tokens: 7, total_tokens: 107, input_tokens_details: { cached_tokens: 0 } };
const response = (patch = {}) => ({ status: "completed", model: "synthetic-model", usage, output: [
  { type: "web_search_call", id: "search-a", status: "completed", action: { query: "synthetic query", sources: [{ url: "https://example.com/source", title: "Source" }] } },
  { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Sourced answer", annotations: [
    { type: "url_citation", url: "https://example.com/source", title: "Source", start_index: 0, end_index: 7 }] }] }
], ...patch });
const json = (payload, status = 200) => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
function fixture(t, options = {}) {
  const calls = [], original = globalThis.fetch;
  globalThis.fetch = async () => { throw Error("FORBIDDEN_EXTERNAL_NETWORK"); };
  t.after(() => { globalThis.fetch = original; });
  const executor = createWebNativeExecutor({ resolveConnection: async () => source(), fetchImpl: async (input, init) => {
    calls.push({ input: String(input), body: JSON.parse(init.body), init }); return json(response());
  }, ...options });
  return { calls, executor };
}
test("exact capability declaration selects a protocol; aliases and mismatched auth do not", () => {
  assert.equal(resolveNativeSearchCapability(binding(), capability()).status, "supported");
  assert.notEqual(resolveNativeSearchCapability(binding("openai-completions"), undefined).status, "supported");
  assert.notEqual(resolveNativeSearchCapability(binding(), capability("google-generative-ai", "bearer")).status, "supported");
});
test("Responses uses only query, same source authentication, real search proof and safe raw usage", async t => {
  let resolved;
  const f = fixture(t, { resolveConnection: async value => { resolved = value; return source(); } });
  const result = await f.executor.execute(binding(), { query: "synthetic query", limit: 2 });
  assert.equal(result.status, "completed"); assert.equal(result.text, "Sourced answer");
  assert.equal(resolved.sourceId, "source-a"); assert.equal(f.calls.length, 1);
  const req = f.calls[0]; assert.equal(req.input, url + "/responses"); assert.equal(req.init.redirect, "error");
  assert.equal(new Headers(req.init.headers).get("authorization"), "Bearer " + SECRET);
  assert.equal(JSON.stringify(req.body).includes("history"), false); assert.equal(req.body.model, binding().model);
  assert.deepEqual(req.body.tools, [{ type: "web_search" }]); assert.equal(req.body.stream, false);
  assert.equal(req.body.tool_choice, "required");
  assert.equal(result.results.length, 1); assert.equal(result.citations.length, 1);
  assert.equal(result.attempts, 1); assert.equal(result.usage.requestCount, 1);
  assert.equal(result.usage.requests[0].promptTokens, 100); assert.equal(result.usage.requests[0].cacheReadTokens, 0);
  assert.equal(JSON.stringify(result).includes(SECRET), false);
});
test("unknown filters, hidden history and changed source binding reject before inference", async t => {
  for (const args of [{ query: "x", history: ["PRIVATE"] }, { query: "x", timeRange: "day" }, { query: "x", language: "zh" }]) {
    const f = fixture(t); const result = await f.executor.execute(binding(), args); assert.equal(result.status, "failed"); assert.equal(f.calls.length, 0);
  }
  const f = fixture(t, { resolveConnection: async () => source("openai-responses", { revision: 5 }) });
  const result = await f.executor.execute(binding(), { query: "x" }); assert.equal(result.error.code, "WEB_NATIVE_BINDING_CHANGED"); assert.equal(f.calls.length, 0);
});
for (const status of [400, 401, 403, 429, 500]) test(`HTTP ${status} does not retry, switch endpoint or reflect credential-bearing body`, async t => {
  let calls = 0; const f = fixture(t, { fetchImpl: async () => { calls++; return json({ error: { code: "invalid_request_error", message: SECRET } }, status); } });
  const result = await f.executor.execute(binding(), { query: "x" }); assert.equal(result.status, "failed");
  assert.equal(calls, 1); assert.notEqual(result.error.code, "WEB_NATIVE_UNSUPPORTED"); assert.equal(JSON.stringify(result).includes(SECRET), false);
});
test("only exact unsupported tool codes become unsupported evidence", async t => {
  const f = fixture(t, { fetchImpl: async () => json({ error: { code: "unsupported_tool", param: "tools", message: SECRET } }, 400) });
  const result = await f.executor.execute(binding(), { query: "x" }); assert.equal(result.error.code, "WEB_NATIVE_UNSUPPORTED");
  assert.equal(result.unsupported, true); assert.equal(JSON.stringify(result).includes(SECRET), false);
});
test("HTTP200 without protocol terminal or actual search is never a successful search", async t => {
  for (const payload of [response({ status: "incomplete" }), response({ output: [{ type: "message", content: [{ type: "output_text", text: "Unsearched answer" }] }] })]) {
    const f = fixture(t, { fetchImpl: async () => json(payload) });
    const result = await f.executor.execute(binding(), { query: "x" }); assert.notEqual(result.status, "completed");
  }
});
test("usage absent stays unknown; bounded sanitization never exposes key echo or unsafe URL", async t => {
  const payload = response({ usage: undefined }); payload.output[1].content[0].text = SECRET + "A".repeat(20000);
  payload.output[0].action.sources.push({ url: "http://127.0.0.1/private", title: "private" });
  const f = fixture(t, { maxTextChars: 256, fetchImpl: async () => json(payload) }); const result = await f.executor.execute(binding(), { query: "x" });
  assert.equal(result.status, "completed"); assert.equal(result.usage.complete, false); assert.equal(result.usage.requests[0].promptTokens, null);
  assert.ok(result.text.length <= 256); assert.equal(JSON.stringify(result).includes(SECRET), false);
  assert.equal(result.results.some(row => row.url.includes("127.0.0.1")), false); assert.equal(result.coverage.partial, true);
});
test("request budget callback runs before every actual fetch and binding is rechecked after resolve", async t => {
  let calls = 0, checks = 0; const f = fixture(t, { assertBinding: async () => { checks++; throw Error("SOURCE_CHANGED " + SECRET); },
    fetchImpl: async () => { calls++; return json(response()); } });
  const result = await f.executor.execute(binding(), { query: "x" }); assert.equal(calls, 0); assert.ok(checks > 0); assert.equal(result.status, "failed");
  const f2 = fixture(t, { beforeRequest: async () => { throw Error("NO_BUDGET"); }, fetchImpl: async () => { calls++; return json(response()); } });
  assert.equal((await f2.executor.execute(binding(), { query: "x" })).error.code, "WEB_NATIVE_BUDGET_REJECTED"); assert.equal(calls, 0);
});
test("cancelled late source resolution and ignored-signal fetch cannot start further requests", async t => {
  let release, calls = 0; const controller = new AbortController();
  const f = fixture(t, { resolveConnection: async () => new Promise(resolve => { release = resolve; }), fetchImpl: async () => { calls++; return json(response()); } });
  const pending = f.executor.execute(binding(), { query: "x" }, controller.signal);
  await Promise.resolve(); controller.abort(); const cancelled = await pending; assert.equal(cancelled.status, "cancelled");
  release(source()); await Promise.resolve(); assert.equal(calls, 0);
  const f2 = fixture(t, { timeoutMs: 20, fetchImpl: async () => new Promise(() => {}) });
  const timeout = await f2.executor.execute(binding(), { query: "x" }); assert.equal(timeout.status, "unconfirmed"); assert.equal(timeout.error.code, "WEB_NATIVE_TIMEOUT");
});
test("oversized and interrupted response bodies are bounded and cancelled", async t => {
  let cancelled = false; const f = fixture(t, { maxResponseBytes: 1024, fetchImpl: async () => new Response(new ReadableStream({
    start(c) { c.enqueue(new Uint8Array(2048)); }, cancel() { cancelled = true; }
  }), { headers: { "content-type": "application/json" } }) });
  const result = await f.executor.execute(binding(), { query: "x" }); assert.equal(result.error.code, "WEB_NATIVE_RESPONSE_TOO_LARGE"); assert.equal(cancelled, true);
  const f2 = fixture(t, { fetchImpl: async () => new Response('{"status":"completed"', { headers: { "content-type": "application/json" } }) });
  assert.notEqual((await f2.executor.execute(binding(), { query: "x" })).status, "completed");
});
const anthropic = (reason = "end_turn", text = "Sourced") => ({ type: "message", role: "assistant", model: "synthetic-model", stop_reason: reason,
  usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: 1 } },
  content: [{ type: "server_tool_use", id: "search-a", name: "web_search", input: { query: "x" } },
    { type: "web_search_tool_result", tool_use_id: "search-a", content: [{ type: "web_search_result", title: "Source", url: "https://example.com/", encrypted_content: "OPAQUE_SYNTHETIC" }] },
    { type: "text", text }] });
test("Anthropic pause replays only opaque sidecar state, counts each actual request and strips opaque output", async t => {
  const calls = [], gates = []; const first = anthropic("pause_turn");
  const f = fixture(t, { resolveConnection: async () => source("anthropic-messages"), beforeRequest: async info => { gates.push(info.attempt); },
    fetchImpl: async (_input, init) => { calls.push(JSON.parse(init.body)); return json(calls.length === 1 ? first : anthropic()); } });
  const result = await f.executor.execute(binding("anthropic-messages"), { query: "x", allowedDomains: ["example.com"] });
  assert.equal(result.status, "completed"); assert.equal(calls.length, 2); assert.deepEqual(gates, [1, 2]);
  assert.deepEqual(calls[1].messages[1], { role: "assistant", content: first.content });
  assert.equal(calls[0].tools[0].type, "web_search_20250305"); assert.deepEqual(calls[0].tools[0].allowed_domains, ["example.com"]);
  assert.equal(result.usage.requestCount, 2); assert.equal(JSON.stringify(result).includes("OPAQUE_SYNTHETIC"), false);
});
test("Anthropic repeated pauses stop at fixed request boundary", async t => {
  let calls = 0; const f = fixture(t, { resolveConnection: async () => source("anthropic-messages"), fetchImpl: async () => { calls++; return json(anthropic("pause_turn")); } });
  const result = await f.executor.execute(binding("anthropic-messages"), { query: "x" }); assert.equal(result.status, "unconfirmed");
  assert.equal(result.error.code, "WEB_NATIVE_CONTINUATION_LIMIT"); assert.equal(calls, 2);
});
test("Google requires explicit protocol/API-key auth and actual grounding queries, not an alias", async t => {
  let calls = 0;
  const googleBase = "https://generativelanguage.googleapis.com/v1beta";
  const googleBinding = { ...binding("google-generative-ai"), endpointHash: endpointHash(googleBase) };
  const model = source("google-generative-ai", { baseUrl: googleBase, nativeSearch: capability("google-generative-ai", "google-api-key") });
  const payload = { candidates: [{ finishReason: "STOP", content: { parts: [{ text: "Grounded" }] }, groundingMetadata: {
    webSearchQueries: ["x"], groundingChunks: [{ web: { uri: "https://example.com/", title: "Source" } }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, totalTokenCount: 13 } };
  const f = fixture(t, { resolveConnection: async () => model, fetchImpl: async (input, init) => { calls++; assert.equal(new Headers(init.headers).get("x-goog-api-key"), SECRET);
    assert.equal(String(input).includes(SECRET), false); assert.deepEqual(JSON.parse(init.body).tools, [{ googleSearch: {} }]); return json(payload); } });
  assert.equal((await f.executor.execute(googleBinding, { query: "x" })).status, "completed"); assert.equal(calls, 1);
  model.nativeSearch.authType = "bearer";
  assert.equal((await f.executor.execute(googleBinding, { query: "x" })).status, "failed"); assert.equal(calls, 1);
});
test("official Google OpenAI-compatible entry maps only its declared known path and same Google key", async t => {
  const baseUrl = "https://generativelanguage.googleapis.com/v1beta/openai/";
  const b = { ...binding("openai-completions"), endpointHash: endpointHash(baseUrl) };
  let calls = 0;
  const f = fixture(t, { resolveConnection: async () => source("openai-completions", { baseUrl, kind: "official",
    nativeSearch: capability("google-generative-ai", "google-api-key") }), fetchImpl: async (input, init) => {
    calls++; assert.equal(String(input), "https://generativelanguage.googleapis.com/v1beta/models/synthetic-model:generateContent");
    assert.equal(new Headers(init.headers).get("x-goog-api-key"), SECRET);
    return json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "Grounded" }] }, groundingMetadata: { webSearchQueries: ["x"] } }] });
  } });
  assert.equal((await f.executor.execute(b, { query: "x" })).status, "completed"); assert.equal(calls, 1);
});
test("Google declared protocol rejects CPA, foreign host and unknown path before auth can be sent", async t => {
  for (const [baseUrl, kind] of [["https://provider.example/v1beta/openai", "official"],
    ["https://generativelanguage.googleapis.com/unknown", "official"], ["https://generativelanguage.googleapis.com/v1beta/openai", "cpa"]]) {
    let calls = 0;
    const f = fixture(t, { resolveConnection: async () => source("openai-completions", { baseUrl, kind,
      nativeSearch: capability("google-generative-ai", "google-api-key") }), fetchImpl: async () => { calls++; return json(response()); } });
    const result = await f.executor.execute({ ...binding("openai-completions"), endpointHash: endpointHash(baseUrl) }, { query: "x" });
    assert.equal(result.status, "failed"); assert.equal(calls, 0);
  }
});
test("budget hook source edit and asynchronous final assertions fail closed before physical fetch", async t => {
  let revision = 4, calls = 0;
  const f = fixture(t, { assertBinding: () => { if (revision !== 4) throw Error("changed"); }, beforeRequest: async () => { revision = 5; },
    fetchImpl: async () => { calls++; return json(response()); } });
  const result = await f.executor.execute(binding(), { query: "x" });
  assert.equal(result.error.code, "WEB_NATIVE_BINDING_CHANGED"); assert.equal(calls, 0); assert.equal(result.attempts, 0);
  const f2 = fixture(t, { assertBinding: async () => true, fetchImpl: async () => { calls++; return json(response()); } });
  assert.equal((await f2.executor.execute(binding(), { query: "x" })).status, "failed"); assert.equal(calls, 0);
});
test("CPA translated Responses results expose actual sources and native result errors stay failures", async t => {
  const payload = response(); delete payload.output[0].action.sources; payload.output[1].content[0].annotations = [];
  payload.output[0].results = [{ type: "web_search_result", url: "https://example.com/source", title: "CPA source" }];
  const f = fixture(t, { fetchImpl: async () => json(payload) });
  const result = await f.executor.execute(binding(), { query: "x" }); assert.equal(result.status, "completed"); assert.equal(result.results.length, 1);
  payload.output[0].results = [{ type: "web_search_tool_result_error", error_code: "too_many_requests" }];
  const failed = await f.executor.execute(binding(), { query: "x" }); assert.equal(failed.status, "failed"); assert.equal(failed.error.code, "WEB_NATIVE_SEARCH_FAILED");
});
