"use strict";

// Full application HTTP/settings/scheduler -> real pinned Pi SDK -> real
// configured web host -> owned localhost HTTP. All model/catalog responses
// are injected synthetic data; no external service, CLI or real auth is used.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createModelSources, createMemoryVault } = require("../lib/model-sources");
const { PiSdkAdapter, detectPiRuntime } = require("../../probes/adapters/pi-sdk");
const runtimePath = path.resolve(__dirname, "../../runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
const MODEL = "synthetic-runtime-web-model";
const MODEL_HOSTS = new Set(["source-a.invalid", "source-b.invalid"]);
const usage = { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } };
function answer(content) {
  const rows = [{ id: "runtime-fixture", choices: [{ index: 0, delta: { content }, finish_reason: null }] },
    { id: "runtime-fixture", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage }];
  return new Response(rows.map(row => "data: " + JSON.stringify(row) + "\n\n").join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}
function tool(name, args) {
  const rows = [{ id: "runtime-fixture", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "runtime-" + name,
    type: "function", function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] },
    { id: "runtime-fixture", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage }];
  return new Response(rows.map(row => "data: " + JSON.stringify(row) + "\n\n").join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}
async function until(read, check, label, timeout = 10000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await read(); if (check(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  } while (Date.now() < deadline);
  assert.fail("owned web runtime fixture did not reach " + label);
}
async function stopServer(server) {
  if (!server?.listening) return;
  server.closeAllConnections(); await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

test("app HTTP settings freeze web tools, real SDK executes host requests, and owned facts survive reopen", { timeout: 60000 }, async t => {
  assert.equal(detectPiRuntime(runtimePath).compatible, true, "runtime wire requires the fixed installed SDK, never an implicit skip");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-web-tool-runtime-"));
  const project = path.join(root, "project"), dataDir = path.join(root, "data"), sourceDir = path.join(dataDir, "model-sources");
  await fs.mkdir(project);
  const runtimes = [], held = [], payloads = [], catalogReads = [], hostRequests = [], adapters = [];
  let phase = "default-off", site, credentialResolutions = 0;
  t.after(async () => {
    for (const release of held) release();
    const failures = [];
    for (const runtime of runtimes.slice().reverse()) {
      try { await stopServer(runtime.server); } catch (error) { failures.push(error); }
      try { await runtime.relay.close(); } catch (error) { failures.push(error); }
    }
    try { await stopServer(site); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, "owned web runtime fixture cleanup failed");
    const absolute = await fs.realpath(root), temporary = await fs.realpath(os.tmpdir());
    assert.equal(path.dirname(absolute), temporary); assert.match(path.basename(absolute), /^mh-web-tool-runtime-/);
    await fs.rm(absolute, { recursive: true, force: true });
  });
  site = http.createServer((req, res) => {
    hostRequests.push(req.url);
    if (req.url.startsWith("/search?")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ results: [{ url: "http://public.example:" + site.address().port + "/article", title: "Owned source", content: "ROOT_HTTP_SEARCH_FACT" }] }));
    } else { res.writeHead(200, { "content-type": "text/plain" }); res.end("ROOT_HTTP_FETCH_FACT"); }
  });
  await new Promise(resolve => site.listen(0, "127.0.0.1", resolve));
  const webConfig = { version: 1, search: { enabled: true, driver: "searxng", endpoint: "http://127.0.0.1:" + site.address().port + "/search" }, fetch: { enabled: true } };

  async function openRuntime() {
    const vault = createMemoryVault();
    const sources = createModelSources({ dataDir: sourceDir, vault, fetchImpl: async (input, init = {}) => {
      const url = new URL(input); assert.equal(MODEL_HOSTS.has(url.hostname), true); assert.equal(url.pathname, "/v1/models");
      assert.equal(init.method || "GET", "GET"); catalogReads.push(url.hostname);
      return new Response(JSON.stringify({ data: [{ id: MODEL, context_window: 128000, max_output_tokens: 4096 }] }), { headers: { "content-type": "application/json" } });
    } });
    const scanner = { peek: () => [], scan: async () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), async close() {} };
    const relay = createRelay({ dataDir, modelSources: sources, modelSourceVault: vault, piRuntimePath: runtimePath,
      engineScanner: scanner, harnessScanner: scanner, resolveEngines: () => [],
      artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false }, skillRoots: [], mcpSources: [], integrationEnv: {},
      libraryHome: path.join(root, "empty-home"), nativeHistory: { home: path.join(root, "empty-home"), roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
      git: { run: async () => ({ ok: false, stderr: "synthetic" }) },
      createCodex: () => { throw Error("NO_NATIVE_ENGINE"); }, createGrok: () => { throw Error("NO_NATIVE_ENGINE"); },
      webToolsTestOptions: { allowLoopbackTest: true, lookup: async () => [{ address: "127.0.0.1", family: 4 }] },
      resolveWebCredential: async () => { credentialResolutions++; throw Error("NO_REAL_SEARCH_CREDENTIALS"); },
      createPi(factory) {
        assert.equal(factory.mhSessionId.length > 0, true); assert.equal(typeof factory.webTools?.capabilities, "function");
        const adapter = new PiSdkAdapter({ ...factory, runtimePath, recoveryTransport: { fetch: async (input, init) => {
          const url = new URL(input); assert.equal(MODEL_HOSTS.has(url.hostname), true);
          assert.equal(url.hostname, new URL(factory.modelSource.baseUrl).hostname);
          const payload = JSON.parse(init.body), entry = { phase, owner: factory.mhSessionId, sourceId: factory.modelSource.id, payload };
          payloads.push(entry);
          const names = (payload.tools || []).map(row => row.function?.name);
          if (phase === "default-off") {
            assert.equal(names.includes("mh_web_search"), false); assert.equal(names.includes("mh_web_fetch"), false);
            return answer("DEFAULT_OFF_NATIVE_REPLY");
          }
          assert.ok(names.includes("mh_web_search")); assert.ok(names.includes("mh_web_fetch"));
          if (phase === "hold") return new Promise((resolve, reject) => {
            const release = () => { init.signal?.removeEventListener("abort", abort); resolve(answer("BLOCKER_TERMINAL")); };
            const abort = () => reject(Object.assign(Error("synthetic cancelled transport"), { name: "AbortError" }));
            held.push(release); init.signal?.addEventListener("abort", abort, { once: true });
          });
          const count = payloads.filter(row => row.phase === phase && row.owner === factory.mhSessionId).length;
          if (count === 1) return tool("mh_web_search", { query: "RUNTIME_CURRENT_QUERY" });
          if (count === 2) {
            assert.match(JSON.stringify(payload.messages.filter(row => row.role === "tool")), /ROOT_HTTP_SEARCH_FACT/);
            return tool("mh_web_fetch", { url: "http://public.example:" + site.address().port + "/article" });
          }
          assert.equal(count, 3); assert.match(JSON.stringify(payload.messages.filter(row => row.role === "tool")), /ROOT_HTTP_FETCH_FACT/);
          return answer("ROOT_HTTP_MODEL_CONSUMED_REAL_HOST_FACTS");
        } } });
        adapters.push(adapter); return adapter;
      } });
    const server = createAppServer({ relay, port: 0 });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const origin = "http://127.0.0.1:" + server.address().port;
    const runtime = { relay, server, sources, async request(route, body, method = body === undefined ? "GET" : "POST") {
      const response = await fetch(origin + route, { method, headers: { Origin: origin, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() };
    } };
    runtimes.push(runtime); return runtime;
  }
  const first = await openRuntime();
  const a = await first.sources.upsert({ name: "Synthetic A", kind: "openai-compatible", executionTopology: "direct", baseUrl: "https://source-a.invalid/v1",
    api: "openai-completions", credential: "SYNTHETIC_RUNTIME_CREDENTIAL_A", models: [{ id: MODEL, input: ["text"], reasoning: { mode: "disabled" } }] });
  const b = await first.sources.upsert({ name: "Synthetic B", kind: "openai-compatible", executionTopology: "direct", baseUrl: "https://source-b.invalid/v1",
    api: "openai-completions", credential: "SYNTHETIC_RUNTIME_CREDENTIAL_B", models: [{ id: MODEL, input: ["text"], reasoning: { mode: "disabled" } }] });
  assert.equal((await first.request("/api/settings", { maxConcurrentTasks: 1, maxConcurrentPerEngine: 1, autoCollectArtifacts: false }, "PATCH")).status, 200);
  const create = async source => {
    const out = await first.request("/api/sessions", { engine: "pi", project, model: MODEL, executionMode: "read-only", sourceConnectionId: source.id, sourceConnectionRevision: source.revision });
    assert.equal(out.status, 201); return out.body;
  };
  const sessionA = await create(a);
  const enqueue = async (sid, text) => {
    const out = await first.request("/api/sessions/" + sid + "/tasks", { text, clientRequestId: "runtime-" + text });
    assert.equal(out.status, 202, out.body.error); return out.body.task;
  };
  const settled = id => until(async () => (await first.request("/api/tasks/" + id)).body,
    task => ["completed", "failed", "interrupted", "paused"].includes(task.status), "task settlement");
  const off = await settled((await enqueue(sessionA.id, "DEFAULT_OFF")).id);
  assert.equal(off.status, "completed", off.error); assert.equal(payloads.length, 1); assert.equal(hostRequests.length, 0);
  assert.equal((await first.request("/api/sessions/" + sessionA.id + "/web-capabilities")).body.search.configured, false);

  // credentialRef is a private lookup reference, not a model argument. The
  // settings UI may omit this reference in its public projection when saving.
  const withReference = { ...webConfig, search: { ...webConfig.search, credentialRef: "synthetic-private-reference" } };
  assert.equal((await first.request("/api/settings", { webTools: withReference }, "PATCH")).status, 200);
  assert.equal((await first.request("/api/settings", { webTools: webConfig }, "PATCH")).status, 200);
  assert.equal((await first.request("/api/settings")).body.webTools.search.credentialRef, "synthetic-private-reference");
  const changedEndpoint = { ...webConfig, search: { ...webConfig.search, endpoint: webConfig.search.endpoint + "-other" } };
  assert.equal((await first.request("/api/settings", { webTools: changedEndpoint }, "PATCH")).status, 200);
  assert.equal(Object.hasOwn((await first.request("/api/settings")).body.webTools.search, "credentialRef"), false);
  assert.equal(credentialResolutions, 0); assert.equal(hostRequests.length, 0); assert.equal(payloads.length, 1);
  assert.equal((await first.request("/api/settings", { webTools: webConfig }, "PATCH")).status, 200);
  const enabled = await first.request("/api/sessions/" + sessionA.id + "/web-capabilities");
  assert.equal(enabled.body.search.mode, "host_function"); assert.equal(enabled.body.native.status, "unsupported");
  phase = "web-a";
  const taskA = await settled((await enqueue(sessionA.id, "RUNTIME_ENABLED_A")).id);
  assert.equal(taskA.status, "completed", taskA.error); assert.equal(hostRequests.length, 2);
  const actualA = (await first.request("/api/sessions/" + sessionA.id)).body;
  const messageA = actualA.messages.find(message => message.id === taskA.responseMessageId);
  assert.equal(messageA.finalText, "ROOT_HTTP_MODEL_CONSUMED_REAL_HOST_FACTS");
  assert.equal(messageA.execution.webResults.length, 2); assert.equal(messageA.execution.cacheObservations.length, 3);
  assert.equal(messageA.execution.webResults[1].results[0].content, "ROOT_HTTP_FETCH_FACT");
  for (const result of messageA.execution.webResults) {
    assert.equal(result.ownerSessionId, sessionA.id); assert.equal(result.taskId, taskA.id); assert.equal(result.source.sourceId, a.id);
    assert.equal(result.ownerVerification, "verified"); assert.ok(result.citations.length > 0);
  }
  for (const observation of messageA.execution.cacheObservations) {
    assert.equal(observation.identity.ownerSessionId, sessionA.id); assert.equal(observation.identity.sourceId, a.id);
    assert.match(observation.prefix.systemHash, /^[a-f0-9]{64}$/); assert.match(observation.prefix.toolsHash, /^[a-f0-9]{64}$/);
    assert.equal(observation.policy.providerCaching, "unknown"); assert.equal(observation.usage.billing.state, "unknown");
  }
  const beforeRejectedBinding = payloads.length;
  const refusedRebind = await first.request("/api/sessions/" + sessionA.id, { sourceConnectionId: b.id, sourceConnectionRevision: b.revision }, "PATCH");
  assert.equal(refusedRebind.status, 409); assert.equal(payloads.length, beforeRejectedBinding);
  const sessionB = await create(b); phase = "web-b";
  const taskB = await settled((await enqueue(sessionB.id, "RUNTIME_ENABLED_B")).id);
  assert.equal(taskB.status, "completed", taskB.error); assert.equal(hostRequests.length, 4, "new source and owner cannot reuse A's HTTP evidence cache");
  const messageB = (await first.request("/api/sessions/" + sessionB.id)).body.messages.find(message => message.id === taskB.responseMessageId);
  assert.equal(messageB.execution.webResults.every(row => row.source.sourceId === b.id && row.ownerSessionId === sessionB.id && row.cache.hit === false), true);

  phase = "hold"; const blocker = await enqueue(sessionA.id, "HOLD_FOR_CONFIG_CHANGE");
  await until(async () => held.length, count => count === 1, "owned blocker request");
  const stale = await enqueue(sessionA.id, "QUEUED_OLD_NETWORK_CONFIGURATION");
  assert.equal(stale.status, "queued"); assert.match(stale.input.modelToolConfigurationHash, /^[a-f0-9]{64}$/);
  const beforeStaleProvider = payloads.length, beforeStaleHost = hostRequests.length;
  assert.equal((await first.request("/api/settings", { webTools: { ...webConfig, search: { enabled: false }, fetch: { enabled: false } } }, "PATCH")).status, 200);
  held[0](); await settled(blocker.id);
  const rejected = await settled(stale.id);
  assert.equal(rejected.status, "paused"); assert.equal(rejected.errorCode, "MODEL_TOOL_BINDING_CHANGED");
  assert.equal(rejected.pausedReason, "model-tool-binding-changed"); assert.equal(rejected.startedAt, null);
  assert.equal(payloads.length, beforeStaleProvider); assert.equal(hostRequests.length, beforeStaleHost);
  await until(async () => first.relay.jobs.size, count => count === 0, "native job cleanup");
  const storedFacts = { web: messageA.execution.webResults, cache: messageA.execution.cacheObservations };
  await stopServer(first.server); await first.relay.close();
  const reopened = await openRuntime();
  const restoredSession = (await reopened.request("/api/sessions/" + sessionA.id)).body;
  const restoredMessage = restoredSession.messages.find(message => message.id === taskA.responseMessageId);
  assert.deepEqual(restoredMessage.execution.webResults, storedFacts.web); assert.deepEqual(restoredMessage.execution.cacheObservations, storedFacts.cache);
  assert.equal((await reopened.request("/api/tasks/" + stale.id)).body.errorCode, "MODEL_TOOL_BINDING_CHANGED");
  assert.equal(payloads.length, beforeStaleProvider); assert.equal(hostRequests.length, beforeStaleHost);
  assert.deepEqual([...new Set(catalogReads)].sort(), ["source-a.invalid", "source-b.invalid"]);
  const visible = JSON.stringify(restoredMessage);
  assert.equal(visible.includes("SYNTHETIC_RUNTIME_CREDENTIAL_A"), false); assert.equal(visible.includes("SYNTHETIC_RUNTIME_CREDENTIAL_B"), false);
  assert.equal(credentialResolutions, 0);
});
