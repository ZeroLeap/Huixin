"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { createWebToolsHost } = require("../lib/web-tools-host");
const { normalizeConfiguration, resolveCapability, bindingKey } = require("../lib/web-capabilities");
const binding = () => ({ sourceId: "synthetic-native", revision: 3, endpoint: "https://synthetic.invalid/v1", api: "openai-responses",
  provider: "synthetic", model: "synthetic-model", adapterVersion: "host-native-test-v1" });
const context = id => ({ sessionId: "owner", nativeSessionId: "native", taskId: "task", turnId: "turn", toolCallId: id });
const capability = () => ({ status: "supported", protocol: "openai-responses", authType: "bearer", toolType: "web_search", reference: "synthetic exact source descriptor" });
const success = () => ({ status: "completed", text: "Real synthetic native answer", results: [{ url: "https://example.com/source", title: "Source", snippet: "Actual fact" }],
  citations: [{ url: "https://example.com/source", title: "Source" }], calls: [{ callId: "native-call", correlation: "native", name: "web_search", queries: ["actual provider query"], status: "completed" }],
  usage: { version: 1, requestCount: 1, complete: true, promptTokens: 12, outputTokens: 3, cacheReadTokens: null, cacheWriteTokens: null,
    requests: [{ attempt: 1, api: "openai-responses", terminal: true, reported: true, basis: "provider_raw", promptTokens: 12, outputTokens: 3, cacheReadTokens: null, cacheWriteTokens: null }] }, attempts: 1 });
function host(t, patch = {}) { const h = createWebToolsHost({ resolveBinding: binding, resolveNativeCapability: capability,
  nativeSearchExecutor: { execute: async () => success() }, ...patch }); t.after(() => h.close()); return h; }

test("unconfigured search uses the exact current-source native executor while fetch stays off", async t => {
  const config = normalizeConfiguration(); assert.equal(config.search.enabled, true); assert.equal(config.search.driver, "native_auto"); assert.equal(config.fetch.enabled, false);
  const seen = [], h = host(t, { nativeSearchExecutor: { execute: async (bound, args) => { seen.push({ bound, args }); return success(); } } });
  const cap = h.capabilities("owner"); assert.equal(cap.native.status, "supported"); assert.equal(cap.native.providerStatus, "unknown"); assert.equal(cap.search.providerVerified, false); assert.equal(cap.search.mode, "provider_native");
  const result = await h.forSession("owner").search(context("call"), { query: "synthetic current question", limit: 2 });
  assert.equal(seen.length, 1); assert.equal(seen[0].bound.sourceId, "synthetic-native"); assert.equal(seen[0].bound.revision, 3);
  assert.equal(seen[0].args.query, "synthetic current question"); assert.equal(result.status, "completed"); assert.equal(result.executionSource, "host");
  assert.equal(result.driverId, "provider-native"); assert.equal(result.nativeProtocol, "openai-responses"); assert.equal(result.text, "Real synthetic native answer"); assert.equal(result.usage.promptTokens, 12);
  assert.equal(result.usage.complete, true); assert.equal(result.usage.requests[0].reported, true); assert.equal(result.usage.requests[0].cacheWriteTokens, null);
  assert.equal(result.calls[0].callId, "native-call"); assert.deepEqual(result.calls[0].queries, ["actual provider query"]);
  assert.equal(result.citations[0].url, "https://example.com/source"); assert.equal(result.ownerSessionId, "owner"); assert.equal(result.source.model, binding().model);
  const denied = await h.forSession("owner").fetch(context("fetch"), { url: "https://example.com" }); assert.equal(denied.error.code, "WEB_FETCH_NOT_ENABLED"); assert.equal(seen.length, 1);
});

test("explicit disabled search never invokes native execution or credential work", async t => {
  let calls = 0; const h = host(t, { configuration: { search: { enabled: false } }, nativeSearchExecutor: { execute: async () => { calls++; throw Error("must not execute"); } } });
  const result = await h.forSession("owner").search(context("off"), { query: "off" });
  assert.equal(result.status, "failed"); assert.equal(calls, 0); assert.equal(h.capabilities("owner").search.status, "unsupported");
});

test("native ledger sends duplicate calls once and cache retains real retrieval provenance", async t => {
  let calls = 0, release, now = 1000000;
  const h = host(t, { clock: () => now, nativeSearchExecutor: { execute: async () => { calls++; await new Promise(resolve => { release = resolve; }); return success(); } } }), a = h.forSession("owner");
  const one = a.search(context("same"), { query: "fact" }), two = a.search(context("same"), { query: "fact" });
  for (let i = 0; !release && i < 30; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1); release(); const first = await one; assert.deepEqual(await two, first);
  now += 1000; const cached = await a.search(context("next"), { query: "fact" });
  assert.equal(calls, 1); assert.equal(cached.cache.hit, true); assert.equal(cached.retrievedAt, first.retrievedAt); assert.equal(cached.source.sourceId, binding().sourceId);
  await assert.rejects(a.search(context("same"), { query: "changed" }), e => e.code === "WEB_CALL_ID_CONFLICT");
});

test("native source or capability changes reject the frozen operation and never switch source", async t => {
  let revision = 3, release, calls = 0;
  const h = host(t, { resolveBinding: () => ({ ...binding(), revision }), nativeSearchExecutor: { execute: async () => { calls++; await new Promise(resolve => { release = resolve; }); return success(); } } });
  const a = h.forSession("owner"), pending = a.search(context("changed"), { query: "fact" });
  for (let i = 0; !release && i < 30; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1); revision++; release(); const result = await pending;
  assert.equal(result.status, "failed"); assert.equal(result.error.code, "WEB_BINDING_CHANGED"); assert.deepEqual(result.results, []);
  let supported = true; const caps = host(t, { resolveNativeCapability: () => ({ ...capability(), status: supported ? "supported" : "unsupported" }) }).forSession("owner");
  supported = false; assert.throws(() => caps.capabilities(), e => e.code === "WEB_BINDING_CHANGED");
});

test("unknown provider support stays unavailable and a bare provider claim cannot enable an absent adapter", async t => {
  let calls = 0; const h = host(t, { resolveNativeCapability: () => ({ status: "unknown", reference: "no exact protocol" }),
    nativeSearchExecutor: { execute: async () => { calls++; return success(); } } });
  const result = await h.forSession("owner").search(context("unknown"), { query: "fact" }); assert.equal(result.status, "failed"); assert.equal(calls, 0);
  const evidence = { kind: "provider_native_search", bindingKey: bindingKey(binding()), status: "supported", reference: "provider only" };
  assert.notEqual(resolveCapability(binding(), undefined, evidence).native.status, "supported");
});

test("cancelled native invocation is owned, terminal, and not replayed by duplicate callbacks", async t => {
  let calls = 0, started = false; const controller = new AbortController();
  const h = host(t, { nativeSearchExecutor: { execute: async (_binding, _args, signal) => { calls++; started = true; await new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(Object.assign(Error("cancel"), { code: "ABORT_ERR" })), { once: true })); } } });
  const a = h.forSession("owner"), pending = a.search(context("cancel"), { query: "fact" }, controller.signal);
  for (let i = 0; !started && i < 30; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(started, true); controller.abort(); const result = await pending;
  assert.equal(result.status, "cancelled"); assert.equal(calls, 1); assert.deepEqual(await a.search(context("cancel"), { query: "fact" }), result);
});

test("actual native executor flows through host and stored web fact projection with exact usage provenance", async t => {
  const { createWebNativeExecutor } = require("../lib/web-native-executor"), { executionFromEvents } = require("../lib/turn-view");
  const requests = [], cap = capability();
  const executor = createWebNativeExecutor({ resolveConnection: async () => ({ id: binding().sourceId, revision: 3, api: binding().api,
    baseUrl: binding().endpoint, models: [{ id: binding().model }], apiKey: "SYNTHETIC_NATIVE_ONLY", searchCapability: cap }),
    fetchImpl: async (url, init) => {
      requests.push({ url, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ status: "completed", output: [
        { id: "actual-call", type: "web_search_call", status: "completed", action: { query: "exact query", sources: [{ url: "https://example.com/source", title: "actual source" }] } },
        { type: "message", content: [{ type: "output_text", text: "Actual executor answer", annotations: [{ type: "url_citation", url: "https://example.com/source", title: "actual source", start_index: 0, end_index: 6 }] }] },
      ], usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15 } }), { headers: { "content-type": "application/json" } });
    } });
  t.after(() => executor.close());
  const h = host(t, { nativeSearchExecutor: executor }), result = await h.forSession("owner").search(context("wire"), { query: "exact query" });
  assert.equal(result.status, "completed"); assert.equal(requests.length, 1); assert.equal(requests[0].url, "https://synthetic.invalid/v1/responses");
  assert.equal(requests[0].body.model, binding().model); assert.equal(requests[0].body.input, "exact query");
  assert.equal(result.calls[0].callId, "actual-call"); assert.deepEqual(result.calls[0].queries, ["exact query"]);
  const normalized = { kind: "tool_result", toolCallId: "wire", name: "mh_web_search", result: { details: { web: result }, content: [{ type: "text", text: result.text }] } };
  const execution = executionFromEvents("pi", [{ type: "notification", method: "pi/event", params: { sessionId: "native", turnId: "turn", normalized } }],
    { sessionId: "native", turnId: "turn", ownerSessionId: "owner", taskId: "task" }, "pi-sdk");
  const fact = execution.webResults[0]; assert.equal(fact.text, "Actual executor answer"); assert.equal(fact.calls[0].callId, "actual-call");
  assert.equal(fact.usage.complete, true); assert.equal(fact.usage.requests[0].reported, true); assert.equal(fact.usage.requests[0].cacheReadTokens, null);
  assert.equal(fact.usage.requests[0].api, "openai-responses"); assert.equal(fact.usage.requests[0].basis, "provider_raw");
  assert.equal(execution.cacheObservations.length, 0); assert.doesNotMatch(JSON.stringify(fact), /SYNTHETIC_NATIVE_ONLY/);
});

test("partial native evidence is visible and never cached as a complete fresh search", async t => {
  let count = 0; const h = host(t, { nativeSearchExecutor: { execute: async () => { count++; return { ...success(), coverage: { partial: true } }; } } }), a = h.forSession("owner");
  const first = await a.search(context("partial-1"), { query: "same" }), second = await a.search(context("partial-2"), { query: "same" });
  assert.equal(count, 2); assert.equal(first.coverage.partial, true); assert.equal(second.cache.hit, false);
});

test("only precise sent native unsupported is remembered briefly for the exact binding without invalidating its ledger", async t => {
  let calls = 0, now = 1000000, revision = 3;
  const h = host(t, { clock: () => now, resolveBinding: () => ({ ...binding(), revision }), nativeSearchExecutor: { execute: async () => {
    calls++; return { status: "failed", attempts: 1, error: { code: "WEB_NATIVE_UNSUPPORTED", remoteExecution: "unknown" } };
  } } }), a = h.forSession("owner");
  const first = await a.search(context("unsupported-1"), { query: "fact" }); assert.equal(first.error.code, "WEB_NATIVE_UNSUPPORTED");
  assert.equal(a.capabilities().native.providerStatus, "unsupported"); assert.equal(a.capabilities().native.providerVerified, true);
  assert.deepEqual(await a.search(context("unsupported-1"), { query: "fact" }), first);
  await a.search(context("unsupported-2"), { query: "different fact" }); assert.equal(calls, 1);
  revision++; await h.forSession("owner").search(context("new-revision"), { query: "fact" }); assert.equal(calls, 2);
  revision--; now += 300001; await h.forSession("owner").search(context("expired"), { query: "fact" }); assert.equal(calls, 3);
});

test("ordinary errors and unsent unsupported never become a learned provider capability", async t => {
  for (const [code, attempts] of [["WEB_NATIVE_AUTH_FAILED", 1], ["WEB_NATIVE_RATE_LIMITED", 1], ["WEB_NATIVE_TIMEOUT", 1], ["WEB_NATIVE_UPSTREAM_FAILED", 1], ["WEB_NATIVE_UNSUPPORTED", 0]]) {
    let calls = 0; const h = host(t, { nativeSearchExecutor: { execute: async () => { calls++; return { status: "failed", attempts,
      error: { code, remoteExecution: attempts ? "unknown" : "not_started" } }; } } }), a = h.forSession("owner");
    await a.search(context(code + "1"), { query: "fact" }); await a.search(context(code + "2"), { query: "fact" });
    assert.equal(calls, 2, code); assert.equal(a.capabilities().native.providerStatus, "unknown", code);
  }
});
