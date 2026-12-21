"use strict";

// Real pinned Pi SDK/function call/Relay persistence, injected provider and
// catalog responses only. All unowned network and native processes are denied.
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises"), os = require("node:os"), path = require("node:path");
const http = require("node:http"), https = require("node:https"), child = require("node:child_process");
const networkFetch = globalThis.fetch, originals = { request: http.request, secureRequest: https.request };
const ownedOrigins = new Set();
const checkLocal = value => {
  const url = value instanceof URL ? value : typeof value === "string" ? new URL(value) : new URL("http://" + (value.hostname || value.host) + ":" + value.port + (value.path || "/"));
  assert.equal(ownedOrigins.has(url.origin), true, "all real HTTP must belong to this fixture"); return url;
};
globalThis.fetch = (input, init) => { checkLocal(input); return networkFetch(input, init); };
http.request = function(input, ...args) { checkLocal(input); return originals.request.call(this, input, ...args); };
https.request = () => { throw Error("NO_REAL_HTTPS"); };
const processes = {};
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync"]) {
  processes[name] = child[name]; child[name] = () => { throw Error("NO_NATIVE_PROCESS_" + name); };
}
after(() => { globalThis.fetch = networkFetch; http.request = originals.request; https.request = originals.secureRequest; Object.assign(child, processes); });
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createModelSources, createMemoryVault } = require("../lib/model-sources");
const { PiSdkAdapter, detectPiRuntime } = require("../../probes/adapters/pi-sdk");
const runtimePath = path.resolve(__dirname, "../../runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
const MODEL = "synthetic-native-search-model", QUERY = "SYNTHETIC_CURRENT_SEARCH_QUERY";
const SOURCE_URL = "https://synthetic-cpa.invalid/v1", KEY = "SYNTHETIC_PRIVATE_NATIVE_SEARCH_KEY";
const CITATION = "https://evidence.example/article", FACT = "NATIVE_TERMINAL_FACT";
const PRIMARY_USAGE = { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 };
function stream(call, content = "MAIN_MODEL_CONSUMED_NATIVE_FACT") {
  const rows = call ? [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "fixture-search-function", type: "function",
    function: { name: "mh_web_search", arguments: JSON.stringify({ query: QUERY, requireFresh: true }) } }] }, finish_reason: null }] },
  { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: PRIMARY_USAGE }]
    : [{ choices: [{ index: 0, delta: { content }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: PRIMARY_USAGE }];
  return new Response(rows.map(row => "data: " + JSON.stringify({ id: "synthetic-primary", ...row }) + "\n\n").join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}
function nativeAnswer() {
  return new Response(JSON.stringify({ id: "synthetic-response", status: "completed", output: [
    { id: "native-search-call", type: "web_search_call", status: "completed", action: { type: "search", query: QUERY, sources: [{ url: CITATION, title: "Synthetic evidence" }] } },
    { id: "native-answer", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: FACT,
      annotations: [{ type: "url_citation", url: CITATION, title: "Synthetic evidence", start_index: 0, end_index: FACT.length }] }] },
  ], usage: { input_tokens: 31, output_tokens: 8, total_tokens: 39, input_tokens_details: { cached_tokens: 0 } } }), { headers: { "content-type": "application/json" } });
}
async function until(read, check, label, timeout = 10000) {
  const end = Date.now() + timeout;
  do { const value = await read(); if (check(value)) return value; await new Promise(resolve => setTimeout(resolve, 10)); } while (Date.now() < end);
  assert.fail("synthetic native web runtime did not reach " + label);
}
async function stopServer(server) {
  if (!server?.listening) return;
  server.closeAllConnections(); await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
async function fixture(t, mode = "search") {
  assert.equal(detectPiRuntime(runtimePath).compatible, true, "requires the installed fixed SDK, never skips to a fake adapter");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-native-web-runtime-")), project = path.join(root, "project"), dataDir = path.join(root, "data");
  await fs.mkdir(project);
  const runtimes = [], main = [], native = [], catalogs = [], releases = [], credentials = [], failures = [];
  const vault = createMemoryVault(), get = vault.get.bind(vault);
  vault.get = async (...args) => { credentials.push("synthetic-source-resolution"); return get(...args); };
  const f = { mode, root, project, dataDir, main, native, catalogs, credentials, releases, vault, failures, beforeFirstPrimaryCredentials: null };
  const checked = fn => async (...args) => { try { return await fn(...args); } catch (error) { failures.push(error.stack || String(error)); throw error; } };
  t.after(async () => {
    for (const release of releases) release();
    const failures = [];
    for (const runtime of runtimes.slice().reverse()) {
      try { await stopServer(runtime.server); } catch (error) { failures.push(error); }
      try { await runtime.relay.close(); } catch (error) { failures.push(error); }
      ownedOrigins.delete(runtime.origin);
    }
    if (failures.length) throw new AggregateError(failures, "owned native web runtime cleanup failed");
    const absolute = await fs.realpath(root), temporary = await fs.realpath(os.tmpdir());
    assert.equal(path.dirname(absolute), temporary); assert.match(path.basename(absolute), /^mh-native-web-runtime-/);
    await fs.rm(absolute, { recursive: true, force: true });
  });
  async function openRuntime() {
    const sources = createModelSources({ dataDir: path.join(dataDir, "model-sources"), vault, fetchImpl: async (input, init = {}) => {
      const url = new URL(input); assert.equal(url.origin, new URL(SOURCE_URL).origin); assert.equal(url.pathname, "/v1/models");
      assert.equal(init.method || "GET", "GET"); catalogs.push(url.href);
      return new Response(JSON.stringify({ data: [{ id: MODEL, context_window: 128000, max_output_tokens: 4096 }] }), { headers: { "content-type": "application/json" } });
    } });
    const scanner = { peek: () => [], scan: async () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), async close() {} };
    const relay = createRelay({ dataDir, modelSources: sources, modelSourceVault: vault, piRuntimePath: runtimePath,
      engineScanner: scanner, harnessScanner: scanner, resolveEngines: () => [], artifactTimer: false,
      schedules: { timer: false }, projectMenu: { timer: false }, skillRoots: [], mcpSources: [], integrationEnv: {}, libraryHome: path.join(root, "empty-home"),
      nativeHistory: { home: path.join(root, "empty-home"), roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
      git: { run: async () => ({ ok: false, stderr: "synthetic" }) },
      createCodex() { throw Error("NO_NATIVE_AGENT"); }, createGrok() { throw Error("NO_NATIVE_AGENT"); },
      webNativeTestOptions: { fetchImpl: checked(async (input, init) => {
        const url = new URL(input), payload = JSON.parse(init.body);
        assert.equal(url.href, SOURCE_URL + "/responses"); assert.equal(init.method, "POST"); assert.equal(payload.model, MODEL);
        assert.equal(new Headers(init.headers).get("authorization"), "Bearer " + KEY);
        assert.equal(init.redirect, "error");
        const serialized = JSON.stringify(payload); assert.ok(serialized.includes(QUERY));
        for (const marker of ["HISTORY_DO_NOT_EXPORT", "CURRENT_USER_MESSAGE_NOT_QUERY", KEY]) assert.equal(serialized.includes(marker), false, marker);
        assert.equal(payload.stream, false); assert.ok(payload.tools.some(row => row.type === "web_search"));
        const request = { url: url.href, payload, signal: init.signal, credentialCount: credentials.length }; native.push(request);
        if (f.mode === "hold") return new Promise(resolve => releases.push(() => resolve(nativeAnswer())));
        return nativeAnswer();
      }) },
      createPi(factory) {
        assert.equal(typeof factory.webTools?.capabilities, "function");
        return new PiSdkAdapter({ ...factory, runtimePath, recoveryTransport: { fetch: checked(async (input, init) => {
          const url = new URL(input); assert.equal(url.origin, new URL(SOURCE_URL).origin); assert.equal(url.pathname, "/v1/chat/completions");
          const payload = JSON.parse(init.body), names = (payload.tools || []).map(row => row.function?.name);
          const first = main.length === 0; main.push({ payload, sourceId: factory.modelSource.id, owner: factory.mhSessionId });
          if (first) f.beforeFirstPrimaryCredentials = credentials.length;
          if (f.mode === "off") { assert.equal(names.includes("mh_web_search"), false); return stream(false, "EXPLICITLY_OFF_NO_SEARCH"); }
          assert.ok(names.includes("mh_web_search"));
          if (first) return stream(true);
          const tools = JSON.stringify(payload.messages.filter(row => row.role === "tool"));
          if (f.mode === "search") { assert.ok(tools.includes(FACT)); assert.ok(tools.includes(CITATION)); assert.ok(tools.includes("completed")); }
          else assert.equal(tools.includes(FACT), false, "late/stale search must never reach the main model as completed evidence");
          return stream(false, f.mode === "search" ? "MAIN_MODEL_CONSUMED_NATIVE_FACT" : "STALE_NATIVE_EVIDENCE_REJECTED");
        }) } });
      } });
    const server = createAppServer({ relay, port: 0 }); await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const origin = "http://127.0.0.1:" + server.address().port; ownedOrigins.add(origin);
    const runtime = { relay, sources, server, origin, async request(route, body, method = body === undefined ? "GET" : "POST") {
      const response = await fetch(origin + route, { method, headers: { Origin: origin, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() };
    } };
    runtimes.push(runtime); return runtime;
  }
  Object.assign(f, await openRuntime(), { openRuntime });
  f.source = await f.sources.upsert({ name: "Synthetic CPA", kind: "cpa", executionTopology: "direct", baseUrl: SOURCE_URL, api: "openai-completions", credential: KEY,
    models: [{ id: MODEL, input: ["text"], reasoning: { mode: "disabled" } }] });
  const settings = await f.request("/api/settings", { maxConcurrentTasks: 1, maxConcurrentPerEngine: 1, autoCollectArtifacts: false,
    ...(mode === "off" ? { webTools: { search: { enabled: false }, fetch: { enabled: false } } } : {}) }, "PATCH");
  assert.equal(settings.status, 200);
  const created = await f.request("/api/sessions", { engine: "pi", project, model: MODEL, executionMode: "read-only", sourceConnectionId: f.source.id, sourceConnectionRevision: f.source.revision });
  assert.equal(created.status, 201); f.session = created.body;
  const stored = f.relay.store.state.sessions[f.session.id];
  stored.messages.push({ id: "synthetic-history-user", role: "user", text: "HISTORY_DO_NOT_EXPORT" },
    { id: "synthetic-history-agent", role: "agent", engine: "pi", project, text: "HISTORY_DO_NOT_EXPORT", status: "completed" });
  f.enqueue = async () => {
    const out = await f.request("/api/sessions/" + f.session.id + "/tasks", { text: "CURRENT_USER_MESSAGE_NOT_QUERY", clientRequestId: "synthetic-native-search-request" });
    assert.equal(out.status, 202, out.body.error); return out.body.task;
  };
  f.settled = id => until(async () => (await f.request("/api/tasks/" + id)).body, task => ["completed", "failed", "interrupted", "paused"].includes(task.status), "task settlement");
  f.message = async task => (await f.request("/api/sessions/" + f.session.id)).body.messages.find(row => row.id === task.responseMessageId);
  return f;
}

test("default CPA chat source automatically executes a query-only native search through the real SDK and persists terminal evidence", { timeout: 60000 }, async t => {
  const f = await fixture(t), initialCredentials = f.credentials.length;
  const capabilities = await f.request("/api/sessions/" + f.session.id + "/web-capabilities");
  assert.equal(capabilities.status, 200); assert.equal(capabilities.body.search.mode, "provider_native");
  assert.equal(f.credentials.length, initialCredentials, "capability discovery must not resolve credentials");
  const task = await f.settled((await f.enqueue()).id); assert.equal(task.status, "completed", task.error + "\n" + f.failures.join("\n"));
  assert.equal(f.native.length, 1); assert.equal(f.main.length, 2);
  assert.equal(f.native[0].credentialCount, f.beforeFirstPrimaryCredentials + 1, "native request reuses the exact source credential with one additional private resolution");
  const message = await f.message(task); assert.equal(message.finalText, "MAIN_MODEL_CONSUMED_NATIVE_FACT");
  const result = message.execution.webResults[0];
  assert.equal(result.status, "completed"); assert.equal(result.executionSource, "host");
  assert.equal(result.driverId, "provider-native"); assert.equal(result.nativeProtocol, "openai-responses");
  assert.equal(result.ownerSessionId, f.session.id); assert.equal(result.taskId, task.id); assert.equal(result.source.sourceId, f.source.id);
  assert.equal(result.ownerVerification, "verified"); assert.ok(result.citations.some(row => row.url === CITATION));
  assert.ok(result.calls.some(row => row.callId === "native-search-call" && row.status === "completed"), "actual native call identity and terminal status must reach persisted evidence");
  assert.deepEqual(result.calls[0].queries, [QUERY]); assert.equal(result.calls[0].correlation, "native");
  assert.equal(result.usage.requestCount, 1); assert.equal(result.usage.promptTokens, 31); assert.equal(result.usage.outputTokens, 8); assert.equal(result.usage.totalTokens, 39);
  assert.equal(result.usage.requests[0].api, "openai-responses"); assert.equal(result.usage.requests[0].terminal, true); assert.equal(result.usage.requests[0].reported, true);
  assert.equal(message.execution.cacheObservations.length, 2, "native short-request usage must not masquerade as a primary-model cache observation");
  const visible = JSON.stringify({ message, main: f.main, state: (await f.request("/api/state")).body });
  assert.equal(visible.includes(KEY), false); assert.ok(JSON.stringify(f.main[0].payload.messages).includes("HISTORY_DO_NOT_EXPORT"));
  const expected = JSON.parse(JSON.stringify(result)); await stopServer(f.server); await f.relay.close();
  const restored = await f.openRuntime();
  const saved = (await restored.request("/api/sessions/" + f.session.id)).body.messages.find(row => row.id === task.responseMessageId);
  assert.deepEqual(saved.execution.webResults[0], expected); assert.equal(f.native.length, 1);
  assert.deepEqual(f.failures, []);
});

test("explicit search false registers no search function and performs no native request or additional credential resolution", { timeout: 60000 }, async t => {
  const f = await fixture(t, "off"), initialCredentials = f.credentials.length;
  const capabilities = await f.request("/api/sessions/" + f.session.id + "/web-capabilities");
  assert.equal(capabilities.body.search.enabled, false); assert.equal(f.credentials.length, initialCredentials);
  const task = await f.settled((await f.enqueue()).id); assert.equal(task.status, "completed", task.error);
  assert.equal(f.native.length, 0); assert.equal(f.main.length, 1); assert.equal(f.credentials.length, f.beforeFirstPrimaryCredentials);
  assert.equal((await f.message(task)).execution.webResults?.length || 0, 0);
  assert.deepEqual(f.failures, []);
});

test("stop aborts an in-flight native search and a late terminal provider response cannot become a saved success", { timeout: 60000 }, async t => {
  const f = await fixture(t, "hold"), task = await f.enqueue();
  await until(async () => f.native.length, n => n === 1, "pending native search");
  const stopped = await f.request("/api/sessions/" + f.session.id + "/stop", {}); assert.equal(stopped.status, 200);
  const done = await f.settled(task.id); assert.notEqual(done.status, "completed"); assert.equal(f.native[0].signal.aborted, true);
  f.releases[0](); await until(async () => f.relay.jobs.size, size => size === 0, "cancelled runtime cleanup");
  const message = await f.message(done);
  assert.equal((message.execution.webResults || []).some(row => row.status === "completed" || row.text?.includes(FACT)), false);
  assert.equal(f.native.length, 1); assert.equal(f.main.length, 1);
  assert.deepEqual(f.failures, []);
});

test("source revision changing during native execution rejects late completed evidence without retrying another source", { timeout: 60000 }, async t => {
  const f = await fixture(t, "hold"), task = await f.enqueue();
  await until(async () => f.native.length, n => n === 1, "pending bound native search");
  const changed = await f.sources.upsert({ id: f.source.id, expectedRevision: f.source.revision, name: "Synthetic CPA edited", kind: "cpa", executionTopology: "direct", baseUrl: SOURCE_URL,
    api: "openai-completions", models: [{ id: MODEL, input: ["text"], reasoning: { mode: "disabled" } }] });
  assert.notEqual(changed.revision, f.source.revision); f.releases[0]();
  const done = await f.settled(task.id), message = await f.message(done);
  assert.equal((message.execution.webResults || []).some(row => row.status === "completed" || row.text?.includes(FACT)), false);
  assert.equal(f.native.length, 1); assert.equal(f.native[0].payload.model, MODEL);
  assert.deepEqual(f.failures, []);
});
