"use strict";

// Product HTTP/scheduler contracts with controlled adapters. No native CLI,
// credentials, user skill roots, or model calls are involved in this suite.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { tmpDir, waitUntil } = require("./helpers");

function request(port, method, route, body) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({ hostname: "127.0.0.1", port, method, path: route,
      headers: { Host: `127.0.0.1:${port}`, ...(data ? { "Content-Type": "application/json", "Content-Length": data.length } : {}) } }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => { try { resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); } catch (err) { reject(err); } });
    });
    req.on("error", reject); req.setTimeout(3000, () => req.destroy(new Error("isolated HTTP timeout")));
    req.end(data || undefined);
  });
}

async function fixture(t) {
  const root = tmpDir("native-collaboration");
  const adapters = [];
  const resumeCalls = [];
  let nextNative = 0;
  function createAdapter(engine, factory) {
    const adapter = {
      engine, nativeId: `${engine}-${++nextNative}`, interrupted: 0, pending: null,
      async start() {}, async initialize() {},
      async threadStart() { return { thread: { id: this.nativeId } }; },
      async threadResume(p) { this.nativeId = p.threadId; resumeCalls.push({ engine, id: p.threadId }); return { thread: { id: p.threadId } }; },
      async sessionNew() { return { sessionId: this.nativeId }; },
      async sessionLoad(p) { this.nativeId = p.sessionId; resumeCalls.push({ engine, id: p.sessionId }); return { sessionId: p.sessionId }; },
      async runTurn() {
        return new Promise(resolve => {
          this.pending = resolve;
          if (engine === "codex") factory.onEvent({ type: "notification", method: "turn/started", params: { threadId: this.nativeId, turn: { id: `${this.nativeId}-turn`, status: "inProgress" } } });
        });
      },
      async sessionPrompt(p) { return this.runTurn(p); },
      finish(status = "completed") {
        const resolve = this.pending; this.pending = null;
        if (resolve) resolve({ text: `${engine} synthetic result`, status, turnId: `${this.nativeId}-turn`, completed: { status }, stopReason: status === "completed" ? "end_turn" : "cancelled" });
      },
      async turnInterrupt() { this.interrupted++; this.finish("interrupted"); },
      async sessionCancel() { this.interrupted++; this.finish("interrupted"); },
      async close() { this.finish("interrupted"); },
    };
    adapters.push(adapter); return adapter;
  }
  const relay = createRelay({ dataDir: root, artifactTimer: false, schedules: { timer: false }, resolveEngines: () => [],
    harnessScanner: { peek: () => [], status: () => ({ scanning: false }), subscribe: () => () => {}, async close() {} },
    createCodex: factory => createAdapter("codex", factory), createGrok: factory => createAdapter("grok", factory),
  });
  relay.patchSettings({ maxConcurrentTasks: 4, maxConcurrentPerEngine: 4, autoCollectArtifacts: false });
  const server = createAppServer({ relay, port: 0, publicDir: path.join(__dirname, "..", "public") });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  assert.notEqual(port, 8787);
  t.after(async () => {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await relay.close();
    const relative = path.relative(os.tmpdir(), root);
    assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
    assert.match(path.basename(root), /^agent-relay-app-native-collaboration-/);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const createSession = engine => {
    const project = path.join(root, `workspace-${Object.keys(relay.store.state.sessions).length}`);
    fs.mkdirSync(project, { recursive: true });
    return relay.createSession({ project, engine: engine || "codex" });
  };
  return { relay, port, adapters, resumeCalls, createSession, http: (method, route, body) => request(port, method, route, body) };
}

test("HTTP concurrency 4 to 6 fills two slots; lowering to 2 preserves running tasks and stops admission", async t => {
  const h = await fixture(t);
  const taskIds = [];
  for (let i = 0; i < 7; i++) {
    const s = h.createSession();
    const res = await h.http("POST", "/api/tasks", { sessionId: s.id, engine: "codex", text: `Synthetic job ${i}`, executionMode: "read-only" });
    assert.equal(res.status, 202); taskIds.push(res.body.task.id);
  }
  const states = () => taskIds.map(id => h.relay.getTask(id).status);
  await waitUntil(() => h.adapters.filter(a => a.pending).length === 4);
  assert.equal(states().filter(s => s === "running").length, 4);
  assert.equal(states().filter(s => s === "queued").length, 3);
  const raised = await h.http("PATCH", "/api/settings", { maxConcurrentTasks: 6, maxConcurrentPerEngine: 6 });
  assert.equal(raised.status, 200); assert.equal(raised.body.maxConcurrentTasks, 6);
  await waitUntil(() => h.adapters.filter(a => a.pending).length === 6);
  assert.equal(states().filter(s => s === "queued").length, 1);
  const lowered = await h.http("PATCH", "/api/settings", { maxConcurrentTasks: 2, maxConcurrentPerEngine: 2 });
  assert.equal(lowered.status, 200);
  assert.equal(h.adapters.filter(a => a.pending).length, 6);
  assert.equal(h.adapters.reduce((sum, a) => sum + a.interrupted, 0), 0);
  const running = h.adapters.filter(a => a.pending);
  running.slice(0, 4).forEach(a => a.finish());
  await waitUntil(() => states().filter(s => s === "completed").length === 4);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.adapters.length, 6, "no queued task starts while the new limit is fully occupied");
  assert.equal(states().filter(s => s === "queued").length, 1);
  running[4].finish();
  await waitUntil(() => h.adapters.length === 7 && h.adapters[6].pending);
  assert.equal(states().filter(s => s === "running").length, 2);
  assert.equal(states().filter(s => s === "queued").length, 0);
});

test("reading historical session over HTTP never constructs an adapter", async t => {
  const h = await fixture(t), session = h.createSession();
  session.nativeIds.codex = "historical-thread";
  session.messages.push({ id: "historical-message", role: "user", text: "synthetic history" });
  for (let i = 0; i < 2; i++) {
    const response = await h.http("GET", `/api/sessions/${session.id}`);
    assert.equal(response.status, 200); assert.equal(response.body.id, session.id);
    assert.equal(response.body.nativeIds.codex, "historical-thread");
  }
  assert.equal(h.adapters.length, 0);
});

test("Grok then Codex then Grok resumes the exact original native session", async t => {
  const h = await fixture(t), session = h.createSession("grok");
  async function run(engine) {
    const response = await h.http("POST", "/api/tasks", { sessionId: session.id, engine, text: `Synthetic ${engine} task`, executionMode: "read-only" });
    assert.equal(response.status, 202);
    await waitUntil(() => h.adapters.some(a => a.engine === engine && a.pending));
    const adapter = h.adapters.find(a => a.engine === engine && a.pending);
    const nativeId = adapter.nativeId; adapter.finish();
    await waitUntil(() => h.relay.getTask(response.body.task.id).status === "completed");
    return nativeId;
  }
  const grok = await run("grok"), codex = await run("codex"), resumed = await run("grok");
  assert.notEqual(grok, codex); assert.equal(resumed, grok);
  assert.deepEqual(h.resumeCalls, [{ engine: "grok", id: grok }]);
  assert.deepEqual(session.nativeIds, { grok, codex });
});
