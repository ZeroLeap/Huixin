"use strict";

// Authorized staging/send contract; exact async intake is covered separately by HTTP tests.
// Actual Relay attachment storage and the actual ACP serializer/initialize
// adapter, with memory JSON-RPC transport only. No CLI, auth, model or browser.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const childProcess = require("node:child_process");
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  childProcess[name] = () => { throw Error("ACP_IMAGE_FIXTURE_NO_REAL_PROCESS:" + name); };
}
globalThis.fetch = () => { throw Error("ACP_IMAGE_FIXTURE_NO_EXTERNAL_FETCH"); };
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const http = require("node:http");
const { waitUntil } = require("./helpers");
const { createMemoryVault } = require("../lib/model-sources");
const { GrokAcpAdapter } = require("../../probes/adapters/grok-acp");

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
const image = () => ({ name: "synthetic-pixel.png", mime: "image/png", data: PNG });
const TRUE = { promptCapabilities: { image: true, embeddedContext: false } };
const FALSE = { promptCapabilities: { image: false } };

function fixture(t, capabilities, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-acp-image-http-")), project = path.join(root, "project");
  fs.mkdirSync(project);
  let server;
  const home = path.join(root, "empty-home"), transports = [], adapters = [], unexpected = [];
  const vault = createMemoryVault(); let credentialReads = 0;
  vault.get = async () => { credentialReads++; throw Error("ACP_IMAGE_FIXTURE_NO_CREDENTIAL_READ"); };
  const scanner = { peek: () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {},
    status: () => ({ scanning: false }), readLocalAuthAsync: async () => ({ status: "unknown" }), async close() {} };
  const profiles = new Map(["claude", "grok", "kimi", "antigravity"].map(engine => [engine, structuredClone(capabilities[0] || {})]));
  const rows = ["claude", "grok", "kimi", "antigravity"].map(id => ({ id, name: id, found: true, protocol: "acp", versionText: "synthetic" }));
  const relay = createRelay({ dataDir: path.join(root, "data"), resolveEngines: () => rows, harnessScanner: scanner,
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false }, libraryHome: home,
    skillRoots: [], mcpSources: [], integrationEnv: {}, modelSourceVault: vault,
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    git: { run: async () => ({ ok: false, stderr: "synthetic" }) },
    createCodex() { throw Error("UNEXPECTED_CODEX_ADAPTER"); },
    createGrok(factoryOptions) {
      const index = adapters.length;
      const caps = structuredClone(!factoryOptions.metadataOnly && options.actualCapabilities !== undefined ? options.actualCapabilities : profiles.get(factoryOptions.engineId) || {});
      const requests = [], nativeId = "synthetic-acp-image-" + index;
      const adapter = new GrokAcpAdapter({ ...factoryOptions, fake: true, command: "synthetic-acp-never-executed" });
      const start = adapter.start.bind(adapter);
      adapter.start = async () => {
        await start();
        const write = adapter.client.proc.stdin.write;
        adapter.client.proc.stdin.write = function (line) {
          const result = write.call(this, line), request = JSON.parse(line);
          if (request.id != null && request.method) {
            requests.push(request);
            let response;
            if (request.method === "initialize") response = { protocolVersion: 1, agentCapabilities: caps, authMethods: [] };
            else if (request.method === "session/new") response = { sessionId: nativeId };
            else if (request.method === "session/load") response = {};
            else if (request.method === "session/prompt") response = { stopReason: "end_turn" };
            else { unexpected.push(request.method); response = null; }
            queueMicrotask(async () => {
              if (request.method === "initialize" && options.initializeGate) await options.initializeGate.promise;
              if (adapter.client.closed) return;
              adapter.client.ingestLine(JSON.stringify(response
              ? { jsonrpc: "2.0", id: request.id, result: response }
              : { jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "Unexpected synthetic RPC" } }));
            });
          }
          return result;
        };
      };
      adapters.push(adapter); transports.push({ engine: factoryOptions.engineId, metadataOnly: Boolean(factoryOptions.metadataOnly), requests, adapter, capabilities: caps });
      return adapter;
    },
  });
  relay.patchSettings({ autoCollectArtifacts: false, executionMode: "read-only" });
  for (const engine of ["claude", "kimi", "antigravity"]) relay.putConnection(engine, {
    name: "Synthetic " + engine, protocol: "acp", command: "synthetic-" + engine + "-never-executed", enabled: true,
  });
  t.after(async () => {
    options.initializeGate?.resolve();
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    await relay.close();
    assert.equal(credentialReads, 0); assert.deepEqual(unexpected, []);
    const absolute = path.resolve(root);
    assert.equal(path.dirname(absolute), path.resolve(os.tmpdir()));
    assert.match(path.basename(absolute), /^mh-acp-image-/);
    fs.rmSync(absolute, { recursive: true, force: true });
  });
  const session = (engine = "claude") => relay.createSession({ project, engine, executionMode: "read-only" });
  const prompts = transport => transport.requests.filter(request => request.method === "session/prompt");
  return { relay, session, transports, adapters, prompts, setCapabilities: (engine, value) => profiles.set(engine, structuredClone(value)),
    actual: () => transports.filter(transport => !transport.metadataOnly), metadata: () => transports.filter(transport => transport.metadataOnly), async listen() {
    server = createAppServer({ relay, publicDir: project, port: 0 });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    assert.ok(![8787, 8809].includes(server.address().port));
    return server.address().port;
  } };
}

function request(port, method, route, body) {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, method, path: route,
      headers: { Host: "127.0.0.1:" + port, Origin: "http://127.0.0.1:" + port,
        ...(payload ? { "Content-Type": "application/json", "Content-Length": payload.length } : {}) } }, response => {
      const chunks = []; response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
      response.on("end", () => { const bytes = Buffer.concat(chunks); let json;
        try { json = JSON.parse(bytes.toString("utf8")); } catch (_) {}
        resolve({ status: response.statusCode, json, bytes }); });
    });
    req.on("error", reject); req.setTimeout(5000, () => req.destroy(Error("Synthetic ACP image HTTP timeout")));
    req.end(payload);
  });
}
const options = { timeout: 15000 };
const taskBody = (session, file, extra = {}) => ({ sessionId: session.id, text: "SYNTHETIC_HTTP_IMAGE_REQUEST", engine: session.engine,
  executionMode: "read-only", attachments: [file.id], clientRequestId: "synthetic-http-image-" + session.id, ...extra });
async function upload(port, session) {
  const response = await request(port, "POST", "/api/sessions/" + session.id + "/attachments", image());
  assert.equal(response.status, 201, "ACP upload may stage the file without starting an uninitialized adapter");
  assert.equal(response.json.kind, "image"); return response.json;
}

test("ACP HTTP upload stages PNG then task acceptance waits for actual image negotiation and sends the same base64 once", options, async t => {
  let release; const gate = { promise: new Promise(resolve => { release = resolve; }), resolve: () => release() };
  const f = fixture(t, [TRUE], { initializeGate: gate }), session = f.session(), port = await f.listen();
  const file = await upload(port, session); assert.equal(f.adapters.length, 0);
  let responded = false;
  const pending = request(port, "POST", "/api/sessions/" + session.id + "/tasks", taskBody(session, file)).then(value => { responded = true; return value; });
  await waitUntil(() => f.transports[0]?.requests.some(item => item.method === "initialize"), 2000);
  assert.equal(responded, false, "an unnegotiated image cannot be acknowledged as an accepted task");
  assert.equal(Object.values(f.relay.store.state.tasks).length, 0);
  assert.equal(f.prompts(f.transports[0]).length, 0);
  gate.resolve();
  const response = await pending; assert.equal(response.status, 202);
  await waitUntil(() => f.relay.getTask(response.json.task.id).status === "completed", 2000);
  assert.equal(f.metadata().length, 1); assert.equal(f.actual().length, 1);
  const prompts = f.prompts(f.actual()[0]); assert.equal(prompts.length, 1);
  assert.deepEqual(prompts[0].params.prompt.filter(block => block.type === "image"), [{ type: "image", mimeType: "image/png", data: PNG }]);
  assert.deepEqual(Buffer.from(prompts[0].params.prompt.find(block => block.type === "image").data, "base64"), Buffer.from(PNG, "base64"));
  const downloaded = await request(port, "GET", "/api/files/" + file.id); assert.equal(downloaded.status, 200);
  assert.deepEqual(downloaded.bytes, Buffer.from(PNG, "base64"));
});

test("ACP HTTP intake rejects false, absent and standard-false capabilities before task acceptance while retaining the original upload", options, async t => {
  for (const [label, capabilities, alias] of [
    ["false", FALSE, false], ["absent", {}, true],
    ["standard false overrides legacy true", { promptCapabilities: { image: false }, image: true, prompt: { image: true } }, false],
  ]) await t.test(label, async subtest => {
    const f = fixture(subtest, [capabilities]), session = f.session(), port = await f.listen();
    f.relay.patchSession(session.id, { draft: "SYNTHETIC_UNACCEPTED_TEXT_DRAFT" });
    const file = await upload(port, session);
    const route = alias ? "/api/tasks" : "/api/sessions/" + session.id + "/tasks";
    const rejected = await request(port, "POST", route, taskBody(session, file));
    assert.equal(rejected.status, 400); assert.match(rejected.json.error, /图片|image/i);
    assert.equal(f.metadata().length, 1, "intake checks the initialized metadata adapter for this engine/project");
    assert.equal(f.actual().length, 0);
    assert.equal(f.prompts(f.metadata()[0]).length, 0);
    assert.equal(Object.values(f.relay.store.state.tasks).length, 0, "unsupported image is never queued or dispatched");
    const stored = f.relay.getSession(session.id);
    assert.equal(stored.messages.length, 0); assert.equal(stored.draft, "SYNTHETIC_UNACCEPTED_TEXT_DRAFT");
    assert.deepEqual(stored.draftAttachments.map(item => item.id), [file.id]);
    assert.equal(stored.busy, false);
    const downloaded = await request(port, "GET", "/api/files/" + file.id); assert.equal(downloaded.status, 200);
    assert.deepEqual(downloaded.bytes, Buffer.from(PNG, "base64"));
  });
});

test("ACP HTTP image acceptance cannot borrow a different MH conversation or engine capability or a foreign attachment", options, async t => {
  const f = fixture(t, [TRUE]), port = await f.listen(), first = f.session("claude");
  const firstFile = await upload(port, first);
  const accepted = await request(port, "POST", "/api/tasks", taskBody(first, firstFile)); assert.equal(accepted.status, 202);
  await waitUntil(() => f.relay.getTask(accepted.json.task.id).status === "completed", 2000);
  assert.equal(f.prompts(f.actual()[0]).length, 1);
  f.setCapabilities("claude", FALSE);
  const second = f.session("claude"), secondFile = await upload(port, second);
  const foreign = await request(port, "POST", "/api/tasks", taskBody(second, firstFile));
  assert.equal(foreign.status, 400); assert.equal(f.metadata().length, 1, "foreign attachment is refused before opening the other agent");
  const rejected = await request(port, "POST", "/api/sessions/" + second.id + "/tasks", taskBody(second, secondFile));
  assert.equal(rejected.status, 400); assert.equal(f.actual().length, 1); assert.equal(f.prompts(f.metadata().at(-1)).length, 0);
  f.setCapabilities("kimi", {});
  const third = f.session("kimi"), thirdFile = await upload(port, third);
  const other = await request(port, "POST", "/api/tasks", taskBody(third, thirdFile));
  assert.equal(other.status, 400); assert.equal(f.actual().length, 1); assert.equal(f.prompts(f.metadata().at(-1)).length, 0);
  assert.equal(f.prompts(f.actual()[0]).length, 1);
  assert.equal(Object.values(f.relay.store.state.tasks).length, 1);
});

test("ACP HTTP accepted image task still refuses a later actual adapter with image:false without calling session/prompt", options, async t => {
  const f = fixture(t, [TRUE], { actualCapabilities: FALSE }), session = f.session(), port = await f.listen();
  const file = await upload(port, session);
  const accepted = await request(port, "POST", "/api/tasks", taskBody(session, file)); assert.equal(accepted.status, 202);
  await waitUntil(() => f.relay.getTask(accepted.json.task.id).status === "failed", 2000);
  assert.equal(f.metadata().length, 1); assert.equal(f.actual().length, 1);
  assert.equal(f.metadata()[0].adapter.agentCapabilities().promptCapabilities.image, true);
  assert.equal(f.actual()[0].adapter.agentCapabilities().promptCapabilities.image, false);
  assert.equal(f.prompts(f.actual()[0]).length, 0);
  assert.equal(f.relay.getTask(accepted.json.task.id).executionEnded, true);
  const downloaded = await request(port, "GET", "/api/files/" + file.id); assert.equal(downloaded.status, 200);
  assert.deepEqual(downloaded.bytes, Buffer.from(PNG, "base64"));
});

test("ACP messages sync and async routes negotiate before accepting images and preserve rejected drafts", options, async t => {
  for (const async of [false, true]) for (const supported of [false, true]) await t.test(`${async ? "async" : "sync"} image:${supported}`, async subtest => {
    const f = fixture(subtest, [supported ? TRUE : FALSE]), session = f.session(), port = await f.listen();
    f.relay.patchSession(session.id, { draft: "SYNTHETIC_MESSAGES_UNACCEPTED_DRAFT" });
    const file = await upload(port, session);
    const response = await request(port, "POST", `/api/sessions/${session.id}/messages`, { ...taskBody(session, file), async });
    if (!supported) {
      assert.equal(response.status, 400); assert.match(response.json.error, /图片|image/i);
      assert.equal(Object.values(f.relay.store.state.tasks).length, 0);
      assert.equal(session.messages.length, 0); assert.equal(f.actual().length, 0);
      assert.equal(session.draft, "SYNTHETIC_MESSAGES_UNACCEPTED_DRAFT");
      assert.deepEqual(session.draftAttachments.map(item => item.id), [file.id]);
    } else {
      assert.equal(response.status, async ? 202 : 200);
      if (async) await waitUntil(() => f.relay.getTask(response.json.task.id).status === "completed", 2000);
      else assert.equal(response.json.messages.at(-1).status, "completed");
      assert.equal(f.actual().length, 1);
      const prompts = f.prompts(f.actual()[0]); assert.equal(prompts.length, 1);
      assert.deepEqual(prompts[0].params.prompt.filter(block => block.type === "image"), [{ type: "image", mimeType: "image/png", data: PNG }]);
      assert.equal(Object.values(f.relay.store.state.tasks).length, async ? 1 : 0);
    }
    assert.equal(f.metadata().length, 1, "HTTP image intake is reused by sync dispatch for this exact binding");
    for (const metadata of f.metadata()) assert.equal(f.prompts(metadata).length, 0);
    const downloaded = await request(port, "GET", "/api/files/" + file.id);
    assert.equal(downloaded.status, 200); assert.deepEqual(downloaded.bytes, Buffer.from(PNG, "base64"));
  });
});

test("ACP HTTP resume checks images before creating a continuation and retries one accepted resume without another prompt", options, async t => {
  const f = fixture(t, [TRUE]), session = f.session(), port = await f.listen();
  f.relay.patchSession(session.id, { draft: "SYNTHETIC_RESUME_UNRELATED_DRAFT" });
  const file = await upload(port, session);
  // Establish a real scheduler task, then cancel it synchronously before its
  // first dispatch. The tested resume itself always traverses real HTTP intake.
  const prepared = await f.relay.prepareImageInput(session.id, taskBody(session, file, { keepDraft: true }));
  const original = f.relay.enqueueTask(prepared);
  const cancelled = await f.relay.cancelTask(original.id);
  assert.equal(cancelled.status, "cancelled"); assert.equal(cancelled.startedAt, null);
  assert.equal(f.actual().length, 0); assert.equal(session.messages.length, 0);
  const route = `/api/tasks/${original.id}/resume`, body = { clientRequestId: "synthetic-image-resume-one" };
  f.setCapabilities("claude", FALSE);
  const denied = await request(port, "POST", route, body);
  assert.equal(denied.status, 400); assert.match(denied.json.error, /图片|image/i);
  assert.equal(Object.values(f.relay.store.state.tasks).length, 1);
  assert.equal(f.relay.getTask(original.id).resumedBy, null);
  assert.equal(f.actual().length, 0); assert.equal(session.messages.length, 0);
  assert.equal(session.draft, "SYNTHETIC_RESUME_UNRELATED_DRAFT");
  assert.deepEqual(session.draftAttachments.map(item => item.id), [file.id]);
  f.setCapabilities("claude", TRUE);
  const accepted = await request(port, "POST", route, body);
  assert.equal(accepted.status, 202);
  const continued = accepted.json.task;
  assert.notEqual(continued.id, original.id); assert.equal(continued.resumedFrom, original.id);
  await waitUntil(() => f.relay.getTask(continued.id).status === "completed", 2000);
  assert.equal(f.actual().length, 1);
  assert.deepEqual(f.prompts(f.actual()[0])[0].params.prompt.filter(block => block.type === "image"), [{ type: "image", mimeType: "image/png", data: PNG }]);
  const metadataCount = f.metadata().length;
  f.setCapabilities("claude", FALSE);
  const duplicate = await request(port, "POST", route, body);
  assert.equal(duplicate.status, 202); assert.equal(duplicate.json.task.id, continued.id);
  assert.equal(f.metadata().length, metadataCount, "rechecking an accepted request is readback, not new negotiation or dispatch");
  assert.equal(Object.values(f.relay.store.state.tasks).length, 2);
  assert.equal(f.prompts(f.actual()[0]).length, 1);
  assert.equal(session.draft, "SYNTHETIC_RESUME_UNRELATED_DRAFT");
  assert.deepEqual(session.draftAttachments.map(item => item.id), [file.id]);
  const downloaded = await request(port, "GET", "/api/files/" + file.id);
  assert.equal(downloaded.status, 200); assert.deepEqual(downloaded.bytes, Buffer.from(PNG, "base64"));
});

