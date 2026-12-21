"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { createWebToolsHost, isPublicAddress } = require("../lib/web-tools-host");
const { normalizeConfiguration, resolveCapability, bindingKey } = require("../lib/web-capabilities");
const binding = () => ({ sourceId: "synthetic-source", revision: 4, endpoint: "https://model.example/v1", api: "openai-completions",
  provider: "unknown", model: "synthetic-model", adapterVersion: "pi-sdk-1.4.0" });
const context = (id, patch = {}) => ({ sessionId: "session-a", nativeSessionId: "native-a", taskId: "task-a", turnId: "turn-a", toolCallId: id, ...patch });
async function until(check) {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(check(), "owned localhost fixture did not reach its expected stage");
}
async function site(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return { server, origin: "http://127.0.0.1:" + server.address().port };
}
function host(t, configuration, patch = {}) {
  const value = createWebToolsHost({ resolveBinding: binding, configuration, allowLoopbackTest: true, ...patch });
  t.after(() => value.close()); return value;
}

test("unconfigured service is honest and capability evidence is exact-binding", async t => {
  const h = host(t, {}), cap = h.capabilities("session-a");
  assert.equal(cap.search.configured, false); assert.equal(cap.search.status, "unsupported");
  assert.equal(cap.native.status, "unsupported"); assert.equal(cap.native.providerStatus, "unknown");
  const badEvidence = resolveCapability(binding(), {}, { bindingKey: "wrong", kind: "provider_native_search", status: "supported", reference: "fixture" });
  assert.equal(badEvidence.native.providerStatus, "unknown");
  const validEvidence = resolveCapability(binding(), {}, { bindingKey: bindingKey(binding()), kind: "provider_native_search", status: "supported", reference: "fixture" });
  assert.equal(validEvidence.native.providerStatus, "unknown"); assert.equal(validEvidence.native.status, "unsupported");
  const result = await h.forSession("session-a").search(context("call-1"), { query: "synthetic" });
  assert.equal(result.status, "failed"); assert.equal(result.error.code, "WEB_NATIVE_SEARCH_UNSUPPORTED");
});

test("configuration rejects implicit providers, URL credentials, unknown options and unbounded cache age", () => {
  for (const input of [{ search: { enabled: true, driver: "searxng" } }, { search: { driver: "public-auto" } },
    { search: { endpoint: "https://user:password@example.com/search" } }, { fetch: { headers: { Cookie: "private" } } },
    { fetch: { maxAgeSeconds: 3601 } }, { fetch: { allowedDomains: ["example.com/path"] } }]) {
    assert.throws(() => normalizeConfiguration(input));
  }
});

test("SearXNG real local HTTP driver passes exact configured filters and returns sources to its owner", async t => {
  const requests = [];
  const s = await site(t, (req, res) => {
    requests.push(new URL(req.url, "http://local.test")); res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ results: [{ url: "https://example.com/article", title: "Actual source", content: "<b>Actual snippet</b>" },
      { url: "javascript:alert(1)", title: "unsafe" }, { url: "https://foreign.example/article", title: "filtered" }] }));
  });
  const h = host(t, { search: { enabled: true, driver: "searxng", endpoint: s.origin + "/search", language: "zh-CN", safeSearch: 2,
    engines: ["configured-engine"], allowedDomains: ["example.com"] } });
  const result = await h.forSession("session-a").search(context("call-1"), { query: "actual synthetic query", timeRange: "day", limit: 2 });
  assert.equal(result.status, "completed"); assert.equal(requests.length, 1);
  assert.equal(requests[0].pathname, "/search"); assert.equal(requests[0].searchParams.get("q"), "actual synthetic query");
  assert.equal(requests[0].searchParams.get("format"), "json"); assert.equal(requests[0].searchParams.get("language"), "zh-CN");
  assert.equal(requests[0].searchParams.get("engines"), "configured-engine"); assert.equal(requests[0].searchParams.get("safesearch"), "2");
  assert.equal(requests[0].searchParams.get("time_range"), "day");
  assert.equal(result.ownerSessionId, "session-a"); assert.equal(result.callId, "call-1"); assert.equal(result.taskId, "task-a");
  assert.equal(result.results.length, 1); assert.equal(result.results[0].snippet, "Actual snippet");
  assert.deepEqual(result.coverage, { returned: 1, notReturned: 2, providerReportedTotal: null, partial: true });
  assert.equal(result.citations[0].url, "https://example.com/article"); assert.equal(result.retrievedAt, result.results[0].retrievedAt);
  assert.equal(JSON.stringify(result).includes(s.origin), false);
});

test("direct HTTP fetch and redirect use real bounded content with visible retrieval/version/truncation", async t => {
  const agents = [];
  const s = await site(t, (req, res) => {
    agents.push(req.headers["user-agent"]);
    if (req.url === "/redirect") { res.writeHead(302, { Location: "/page" }); return res.end(); }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<title>Actual title</title><script>PRIVATE_SCRIPT</script><p>Actual body " + "x".repeat(25000) + "</p>");
  });
  const h = host(t, { fetch: { enabled: true } });
  const result = await h.forSession("session-a").fetch(context("call-1"), { url: s.origin + "/redirect" });
  assert.deepEqual(agents, ["Huixin-WebTools/1", "Huixin-WebTools/1"]);
  assert.equal(result.status, "completed"); assert.equal(result.results[0].url, s.origin + "/page");
  assert.equal(result.results[0].title, "Actual title"); assert.equal(result.results[0].truncated, true);
  assert.equal(result.results[0].content.length, 24000); assert.doesNotMatch(result.results[0].content, /PRIVATE_SCRIPT/);
  assert.equal(result.coverage.partial, true);
  assert.match(result.cache.revision, /^[a-f0-9]{64}$/); assert.equal(result.cache.hit, false);
});

test("freshness and owner/binding partitions never relabel cached evidence as new retrieval", async t => {
  let count = 0, now = Date.parse("2026-11-15T00:00:00Z");
  const s = await site(t, (_req, res) => { count++; res.writeHead(200, { "content-type": "text/plain" }); res.end("version=" + count); });
  const h = host(t, { fetch: { enabled: true, maxAgeSeconds: 60 } }, { clock: () => now }), a = h.forSession("session-a");
  const first = await a.fetch(context("1"), { url: s.origin }); now += 1000;
  const cached = await a.fetch(context("2"), { url: s.origin });
  assert.equal(count, 1); assert.equal(cached.cache.hit, true); assert.equal(cached.retrievedAt, first.retrievedAt);
  const fresh = await a.fetch(context("3"), { url: s.origin, requireFresh: true });
  assert.equal(count, 2); assert.equal(fresh.cache.hit, false); assert.notEqual(fresh.retrievedAt, first.retrievedAt);
  const policyFresh = await a.fetch(context("3-policy", { requireFresh: true }), { url: s.origin, requireFresh: false });
  assert.equal(count, 3); assert.equal(policyFresh.cache.hit, false);
  const b = h.forSession("session-b"); await b.fetch(context("4", { sessionId: "session-b", nativeSessionId: "native-b" }), { url: s.origin });
  assert.equal(count, 4);
  now += 61000; const expired = await a.fetch(context("5"), { url: s.origin }); assert.equal(count, 5); assert.equal(expired.cache.hit, false);
});

test("concurrent duplicate tool callbacks send once and conflicting arguments never reuse an identity", async t => {
  let count = 0, finish;
  const s = await site(t, (_req, res) => { count++; finish = () => { res.writeHead(200, { "content-type": "text/plain" }); res.end("complete"); }; });
  const a = host(t, { fetch: { enabled: true } }).forSession("session-a");
  const one = a.fetch(context("same-id"), { url: s.origin, requireFresh: false }), two = a.fetch(context("same-id"), { requireFresh: false, url: s.origin });
  await until(() => finish); finish();
  assert.deepEqual(await one, await two); assert.equal(count, 1);
  await assert.rejects(a.fetch(context("same-id"), { url: s.origin + "/different" }), error => error.code === "WEB_CALL_ID_CONFLICT");
  await assert.rejects(a.fetch(context("foreign", { sessionId: "session-b" }), { url: s.origin }), error => error.code === "WEB_OWNER_INVALID");
});

test("DNS validation pins the exact checked address and denies mixed/private DNS or redirected targets", async t => {
  let requests = 0, lookups = 0;
  const s = await site(t, (req, res) => { requests++; res.writeHead(req.url === "/redirect" ? 302 : 200,
    req.url === "/redirect" ? { Location: "http://192.168.1.2/private" } : { "content-type": "text/plain" }); res.end("public fixture"); });
  const endpoint = "http://public.example:" + s.server.address().port;
  const h = host(t, { fetch: { enabled: true } }, { lookup: async () => { lookups++; return [{ address: "127.0.0.1", family: 4 }]; } });
  assert.equal((await h.forSession("session-a").fetch(context("1"), { url: endpoint })).status, "completed");
  assert.equal(lookups, 1); assert.equal(requests, 1);
  const redirect = await h.forSession("session-a").fetch(context("2"), { url: endpoint + "/redirect" });
  assert.equal(redirect.error.code, "WEB_PRIVATE_ADDRESS_FORBIDDEN"); assert.equal(requests, 2);
  const strict = host(t, { fetch: { enabled: true } }, { allowLoopbackTest: false,
    lookup: async () => [{ address: "8.8.8.8", family: 4 }, { address: "127.0.0.1", family: 4 }] });
  const denied = await strict.forSession("session-a").fetch(context("3"), { url: endpoint });
  assert.equal(denied.error.code, "WEB_PRIVATE_ADDRESS_FORBIDDEN"); assert.equal(requests, 2);
  for (const address of ["127.0.0.1", "10.1.2.3", "192.168.2.2", "169.254.169.254", "100.64.0.1", "198.18.0.1", "::1", "::ffff:127.0.0.1", "fc00::1", "fe80::1", "2001:db8::1"]) assert.equal(isPublicAddress(address), false, address);
  assert.equal(isPublicAddress("8.8.8.8"), true); assert.equal(isPublicAddress("2606:4700:4700::1111"), true);
});

test("authentication, rate limits, MIME, oversize and timeout errors never switch or retry services", async t => {
  const seen = [];
  const s = await site(t, (req, res) => {
    seen.push(req.url);
    const query = new URL(req.url, "http://local.test").searchParams.get("q");
    if (query === "hang") return;
    if (query === "big") { res.writeHead(200, { "content-type": "application/json", "content-length": 2 * 1024 * 1024 }); return res.end(); }
    const status = query === "auth" ? 401 : query === "rate" ? 429 : 200;
    res.writeHead(status, { "content-type": query === "mime" ? "image/png" : "application/json" }); res.end("{}");
  });
  const a = host(t, { search: { enabled: true, endpoint: s.origin + "/search" } }, { timeoutMs: 100 }).forSession("session-a");
  for (const [query, code] of [["auth", "WEB_AUTHENTICATION_FAILED"], ["rate", "WEB_RATE_LIMITED"], ["mime", "WEB_CONTENT_TYPE_UNSUPPORTED"], ["big", "WEB_RESPONSE_TOO_LARGE"], ["hang", "WEB_TIMEOUT"]]) {
    const result = await a.search(context(query), { query }); assert.equal(result.error.code, code);
  }
  assert.equal(seen.length, 5);
});

test("cancelled owned request is not repeated by duplicate callbacks and emits no successful evidence", async t => {
  let count = 0, started;
  const waiting = new Promise(resolve => { started = resolve; });
  const s = await site(t, () => { count++; started(); });
  const a = host(t, { fetch: { enabled: true } }).forSession("session-a"), controller = new AbortController();
  const pending = a.fetch(context("cancelled"), { url: s.origin }, controller.signal);
  await waiting; controller.abort();
  const result = await pending; assert.equal(result.status, "cancelled"); assert.equal(result.results.length, 0);
  assert.deepEqual(await a.fetch(context("cancelled"), { url: s.origin }), result); assert.equal(count, 1);
});

test("binding changes during credential resolution prevent the actual authenticated request", async t => {
  let revision = 4, resolveCredential, reads = 0, requests = 0;
  const s = await site(t, (_req, res) => { requests++; res.end(); });
  const h = host(t, { search: { enabled: true, endpoint: s.origin + "/search", credentialRef: "private-reference" } },
    { resolveBinding: () => ({ ...binding(), revision }), resolveCredential: () => { reads++; return new Promise(resolve => { resolveCredential = resolve; }); } });
  const pending = h.forSession("session-a").search(context("1"), { query: "test" });
  await until(() => reads);
  revision++; resolveCredential({ type: "bearer", value: "SYNTHETIC_PRIVATE_BEARER" });
  const result = await pending; assert.equal(result.error.code, "WEB_BINDING_CHANGED"); assert.equal(requests, 0);
});

test("bearer credentials stay internal even when a service echoes them in result fields", async t => {
  const secret = "SYNTHETIC_PRIVATE_BEARER", observed = [];
  const s = await site(t, (req, res) => {
    observed.push(req.headers.authorization === "Bearer " + secret); res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ results: [{ url: "https://example.com/article", title: secret, content: "echo " + secret }] }));
  });
  const h = host(t, { search: { enabled: true, endpoint: s.origin + "/search", credentialRef: "private-reference" } },
    { resolveCredential: async () => ({ type: "bearer", value: secret }) });
  const result = await h.forSession("session-a").search(context("1"), { query: "test" });
  assert.equal(result.status, "completed"); assert.deepEqual(observed, [true]);
  assert.equal(JSON.stringify(result).includes(secret), false);
});

test("model query routing modifiers cannot override configured SearXNG engines or jump to another service", async t => {
  let requests = 0;
  const s = await site(t, (_req, res) => { requests++; res.writeHead(200, { "content-type": "application/json" }); res.end('{"results":[]}'); });
  const a = host(t, { search: { enabled: true, endpoint: s.origin + "/search", engines: ["configured-engine"], language: "en" } }).forSession("session-a");
  for (const query of ["!wp synthetic", "synthetic !!ddg", ":fr synthetic", "!! synthetic"]) {
    await assert.rejects(a.search(context(query), { query }), error => error.code === "WEB_QUERY_ROUTING_FORBIDDEN");
  }
  assert.equal(requests, 0);
});
