"use strict";

// Real pinned Pi SDK and Relay admission. Synthetic 200 SSE heartbeat stream,
// injected inference/catalog, empty home, memory credentials and owned temp only.
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises"), os = require("node:os"), path = require("node:path");
const http = require("node:http"), https = require("node:https"), child = require("node:child_process");
const originalFetch = globalThis.fetch, originalHttp = http.request, originalHttps = https.request;
const origins = new Set(), originalProcesses = {};
function requireOwned(input) {
  const url = input instanceof URL ? input : typeof input === "string" ? new URL(input) : new URL("http://" + (input.hostname || input.host) + ":" + input.port + (input.path || "/"));
  assert.ok(origins.has(url.origin), "no unowned network request");
}
globalThis.fetch = (input, init) => { requireOwned(input); return originalFetch(input, init); };
http.request = function(input, ...args) { requireOwned(input); return originalHttp.call(this, input, ...args); };
https.request = () => { throw Error("NO_EXTERNAL_HTTPS"); };
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync"]) {
  originalProcesses[name] = child[name]; child[name] = () => { throw Error("NO_NATIVE_PROCESS_" + name); };
}
after(() => { globalThis.fetch = originalFetch; http.request = originalHttp; https.request = originalHttps; Object.assign(child, originalProcesses); });
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createMemoryVault, createModelSources } = require("../lib/model-sources");
const { PiSdkAdapter, detectPiRuntime } = require("../../probes/adapters/pi-sdk");
const runtimePath = path.resolve(__dirname, "../../runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
const MODEL = "synthetic-no-content-model", BASE = "https://no-content.invalid/v1", KEY = "SYNTHETIC_NO_CONTENT_CREDENTIAL";
async function until(read, predicate, label, timeout = 3000) {
  const end = Date.now() + timeout;
  do { const value = await read(); if (predicate(value)) return value; await new Promise(resolve => setTimeout(resolve, 5)); } while (Date.now() < end);
  assert.fail("no-content admission fixture did not reach " + label);
}
function answer() {
  return new Response([
    { id: "synthetic-b", choices: [{ index: 0, delta: { content: "NEXT_TASK_ADVANCED" }, finish_reason: null }] },
    { id: "synthetic-b", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 } },
  ].map(row => "data: " + JSON.stringify(row) + "\n\n").join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}

test("HTTP 200 heartbeat without effective model content fails once, confirms termination, and releases the only scheduler slot to queued B", { timeout: 30000 }, async t => {
  assert.equal(detectPiRuntime(runtimePath).compatible, true, "uses the fixed installed SDK; no skipped fake adapter");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-pi-no-content-")), project = path.join(root, "project"); await fs.mkdir(project);
  const requests = [], errors = [], adapters = [], intervals = new Set(), callbacks = [];
  let relay, server, origin, sessionA;
  t.after(async () => {
    for (const callback of callbacks) callback();
    for (const timer of intervals) clearInterval(timer);
    if (server?.listening) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    if (relay) await relay.close();
    origins.delete(origin);
    const absolute = await fs.realpath(root), temporary = await fs.realpath(os.tmpdir());
    assert.equal(path.dirname(absolute), temporary); assert.match(path.basename(absolute), /^mh-pi-no-content-/);
    await fs.rm(absolute, { recursive: true, force: true });
  });
  const vault = createMemoryVault();
  const sources = createModelSources({ dataDir: path.join(root, "model-sources"), vault, fetchImpl: async (input, init = {}) => {
    assert.equal(new URL(input).href, BASE + "/models"); assert.equal(init.method || "GET", "GET");
    return new Response(JSON.stringify({ data: [{ id: MODEL, context_window: 128000, max_output_tokens: 4096 }] }), { headers: { "content-type": "application/json" } });
  } });
  const scanner = { peek: () => [], scan: async () => [], status: () => ({ scanning: false }), subscribe: () => () => {}, async close() {} };
  relay = createRelay({ dataDir: path.join(root, "data"), modelSources: sources, modelSourceVault: vault, piRuntimePath: runtimePath,
    engineScanner: scanner, harnessScanner: scanner, resolveEngines: () => [], artifactTimer: false,
    schedules: { timer: false }, projectMenu: { timer: false }, skillRoots: [], mcpSources: [], integrationEnv: {}, libraryHome: path.join(root, "empty-home"),
    nativeHistory: { home: path.join(root, "empty-home"), roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    git: { run: async () => ({ ok: false, stderr: "synthetic" }) },
    createCodex() { throw Error("NO_NATIVE_AGENT"); }, createGrok() { throw Error("NO_NATIVE_AGENT"); },
    createPi(factory) {
      const adapter = new PiSdkAdapter({ ...factory, runtimePath, recoveryTransport: { firstContentTimeoutMs: 100,
        fetch: async (input, init) => {
          try {
            assert.equal(new URL(input).href, BASE + "/chat/completions");
            const payload = JSON.parse(init.body), row = { owner: factory.mhSessionId, at: Date.now(), payload, signal: init.signal, heartbeats: 0, aborted: false, cancelled: false };
            requests.push(row);
            if (factory.mhSessionId !== sessionA.id) return answer();
            const encoder = new TextEncoder();
            let streamController, timer, ended = false;
            const stop = () => { ended = true; clearInterval(timer); intervals.delete(timer); };
            const abort = () => { row.aborted = true; stop(); try { streamController.error(Object.assign(Error("synthetic transport abort acknowledged"), { name: "AbortError" })); } catch {} };
            callbacks.push(abort);
            return new Response(new ReadableStream({
              start(controller) {
                streamController = controller;
                controller.enqueue(encoder.encode(": HTTP200 heartbeat\n\n")); row.heartbeats++;
                timer = setInterval(() => {
                  if (ended) return;
                  controller.enqueue(encoder.encode(": heartbeat\n\ndata: " + JSON.stringify({ id: "usage-only", choices: [], usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 } }) + "\n\n")); row.heartbeats++;
                }, 5);
                intervals.add(timer); init.signal.addEventListener("abort", abort, { once: true });
                if (init.signal.aborted) abort();
              },
              cancel() { row.cancelled = true; stop(); init.signal.removeEventListener("abort", abort); },
            }), { status: 200, headers: { "content-type": "text/event-stream" } });
          } catch (error) { errors.push(error.stack || String(error)); throw error; }
        },
      } });
      adapters.push(adapter); return adapter;
    },
  });
  server = createAppServer({ relay, port: 0 }); await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  origin = "http://127.0.0.1:" + server.address().port; origins.add(origin);
  const request = async (route, body, method = body === undefined ? "GET" : "POST") => {
    const response = await fetch(origin + route, { method, headers: { Origin: origin, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  };
  const source = await sources.upsert({ name: "Synthetic no-content", kind: "openai-compatible", executionTopology: "direct", baseUrl: BASE, api: "openai-completions", credential: KEY,
    models: [{ id: MODEL, input: ["text"], reasoning: { mode: "disabled" } }] });
  assert.equal((await request("/api/settings", { maxConcurrentTasks: 1, maxConcurrentPerEngine: 1, autoCollectArtifacts: false, webTools: { search: { enabled: false }, fetch: { enabled: false } } }, "PATCH")).status, 200);
  const create = async title => {
    const out = await request("/api/sessions", { engine: "pi", title, project, model: MODEL, executionMode: "read-only", sourceConnectionId: source.id, sourceConnectionRevision: source.revision });
    assert.equal(out.status, 201); return out.body;
  };
  sessionA = await create("SYNTHETIC_STALLED_A"); const sessionB = await create("SYNTHETIC_QUEUED_B");
  const enqueue = async (sid, text) => {
    const out = await request("/api/sessions/" + sid + "/tasks", { text, clientRequestId: "synthetic-" + text });
    assert.equal(out.status, 202, out.body.error); return out.body.task;
  };
  const a = await enqueue(sessionA.id, "NO_CONTENT_A"), b = await enqueue(sessionB.id, "NORMAL_B");
  assert.equal(b.status, "queued", "B must genuinely await the one occupied slot");
  await until(async () => requests.find(row => row.owner === sessionA.id), row => row && row.heartbeats > 0, "A actual HTTP200 heartbeat stream", 10000);
  const doneA = await until(async () => (await request("/api/tasks/" + a.id)).body, row => ["failed", "completed", "interrupted", "paused"].includes(row.status), "A no-content timeout");
  assert.equal(doneA.status, "failed"); assert.equal(doneA.executionEnded, true, JSON.stringify({ errorCode: doneA.errorCode, errorInfo: doneA.errorInfo,
    streams: requests.filter(row => row.owner === sessionA.id).map(row => ({ aborted: row.aborted, cancelled: row.cancelled, signal: row.signal.aborted, heartbeats: row.heartbeats })), jobs: relay.jobs.size }));
  assert.equal(doneA.errorInfo.category, "timeout"); assert.equal(doneA.errorInfo.abortSource, "response_no_content");
  assert.equal(doneA.errorInfo.phase, "response_body"); assert.equal(doneA.errorInfo.retryable, false);
  assert.equal(doneA.errorInfo.attempts, 1); assert.equal(doneA.errorInfo.retries, 0);
  const stalledRequests = requests.filter(row => row.owner === sessionA.id);
  assert.equal(stalledRequests.length, 1, "never resend the original prompt after a 200/no-content request");
  assert.ok(stalledRequests[0].heartbeats > 1, "heartbeat and usage records cannot extend the effective-content budget");
  assert.equal(stalledRequests[0].signal.aborted, true); assert.ok(stalledRequests[0].aborted || stalledRequests[0].cancelled);
  const messagesA = (await request("/api/sessions/" + sessionA.id)).body.messages;
  const userA = messagesA.find(row => row.role === "user" && row.text === "NO_CONTENT_A");
  assert.equal(userA.taskId, a.id); assert.equal(userA.clientRequestId, "synthetic-NO_CONTENT_A");
  const messageA = messagesA.find(row => row.id === doneA.responseMessageId);
  assert.equal(messageA.status, "failed"); assert.equal(messageA.errorCode, "TIMEOUT"); assert.equal(messageA.text || "", ""); assert.equal(messageA.finalText || "", "");
  assert.equal(messageA.executionEnded, true); assert.equal((messageA.execution.items || []).length, 0);
  const doneB = await until(async () => (await request("/api/tasks/" + b.id)).body, row => ["completed", "failed", "interrupted", "paused"].includes(row.status), "B released admission");
  assert.equal(doneB.status, "completed", doneB.error); assert.equal(doneB.executionEnded, true);
  const messagesB = (await request("/api/sessions/" + sessionB.id)).body.messages;
  const userB = messagesB.find(row => row.role === "user" && row.text === "NORMAL_B");
  assert.equal(userB.taskId, b.id); assert.equal(userB.clientRequestId, "synthetic-NORMAL_B");
  const messageB = messagesB.find(row => row.id === doneB.responseMessageId);
  assert.equal(messageB.finalText, "NEXT_TASK_ADVANCED");
  assert.ok(Date.parse(doneB.startedAt) >= Date.parse(doneA.finishedAt), "B cannot start before A's confirmed terminal");
  assert.equal(requests.filter(row => row.owner === sessionB.id).length, 1);
  await until(async () => relay.jobs.size, count => count === 0, "all actual SDK jobs released");
  assert.equal(adapters.every(adapter => !adapter.promptInFlight), true); assert.deepEqual(errors, []);
  assert.equal(JSON.stringify({ messageA, messageB }).includes(KEY), false);
});
