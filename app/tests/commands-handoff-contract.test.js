"use strict";
// Real loopback HTTP/SSE and independent synthetic data. Engine responses are
// deliberately synthetic: these regressions are not native/model acceptance.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createMemoryVault } = require("../lib/model-sources");
const clone = value => JSON.parse(JSON.stringify(value));
const pause = () => new Promise(resolve => setTimeout(resolve, 5));
async function until(check) { for (let index = 0; index < 250; index++) { const value = check(); if (value) return value; await pause(); } throw new Error("SYNTHETIC_WAIT_TIMEOUT"); }
const scanner = () => ({ peek: () => [{ id: "codex", found: true, protocol: "codex" }],
  commandFor: async () => "synthetic-not-launched", scan: async () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), async close() {} });
function options(port, method, route) { return { hostname: "127.0.0.1", port, method, path: route,
  headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, "content-type": "application/json" } }; }
function request(port, method, route, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(options(port, method, route), res => { const chunks = [];
      res.on("data", chunk => chunks.push(chunk)); res.on("end", () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); } catch (error) { reject(error); }
      }); });
    req.on("error", reject); req.setTimeout(5000, () => req.destroy(new Error("SYNTHETIC_HTTP_TIMEOUT")));
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
function stream(port, route) {
  return new Promise((resolve, reject) => {
    let firstFrameComplete = false;
    const chunks = [], req = http.get(options(port, "GET", route), res => {
      res.setEncoding("utf8");
      res.on("data", chunk => {
        chunks.push(chunk);
        if (!firstFrameComplete && chunks.join("").includes("\n\n")) {
          firstFrameComplete = true;
          resolve({ chunks, close: () => { res.destroy(); req.destroy(); } });
        }
      });
      res.on("error", reject);
    }); req.on("error", reject);
  });
}
async function fixture(t, dataDir) {
  const owned = !dataDir;
  dataDir ||= fs.mkdtempSync(path.join(os.tmpdir(), "mh-commands-handoff-"));
  const project = path.join(dataDir, "synthetic-project"); fs.mkdirSync(project, { recursive: true });
  const calls = [], vaultReads = { get: 0, has: 0 }, memory = createMemoryVault(); let getFailure;
  const vault = { ...memory, async get(id) { vaultReads.get++; if (getFailure) throw getFailure; return memory.get(id); }, async has(id) { vaultReads.has++; return memory.has(id); } };
  let serial = 0;
  const factory = engine => opts => {
    const adapter = { id: `${engine}-synthetic-${++serial}`, async start() {}, async initialize() {},
      async threadStart() { return { thread: { id: adapter.id } }; },
      async threadResume(params) { adapter.id = params.threadId; calls.push({ kind: "resume", engine, id: adapter.id }); },
      async sessionNew() { return { sessionId: adapter.id }; },
      async sessionLoad(params) { adapter.id = params.sessionId; calls.push({ kind: "resume", engine, id: adapter.id }); return { sessionId: adapter.id }; },
      async runTurn(input) { calls.push({ kind: "turn", engine, input: clone(input) }); return { status: "completed", text: "synthetic team proposal result" }; },
      async sessionPrompt(input) { calls.push({ kind: "turn", engine, input: clone(input) }); return { status: "completed", text: "synthetic Pi handoff result" }; },
      async close() { calls.push({ kind: "close", engine }); },
    };
    calls.push({ kind: "create", engine, source: opts.modelSource ? { id: opts.modelSource.id, revision: opts.modelSource.revision } : null });
    return adapter;
  };
  const relay = createRelay({ dataDir, modelSourceVault: vault, engineScanner: scanner(), harnessScanner: scanner(),
    skillRoots: [], mcpSources: [], artifactTimer: false, schedules: { timer: false },
    createCodex: factory("codex"), createPi: factory("pi"), createGrok() { throw new Error("UNEXPECTED_GROK"); } });
  relay.patchSettings({ autoCollectArtifacts: false });
  let sourceId = relay.modelSources.listMetadata()[0]?.id;
  const server = createAppServer({ relay, port: 0, publicDir: path.join(__dirname, "../public") });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve)); const port = server.address().port;
  assert.notEqual(port, 8787); assert.notEqual(port, 8809);
  t.after(async () => { server.closeAllConnections(); if (server.listening) await new Promise(resolve => server.close(resolve)); await relay.close(); });
  // Parent tests with a reloaded fixture remove the directory after both close.
  return { relay, server, calls, dataDir, project, vaultReads, owned,
    get sourceId() { return sourceId; },
    failCredential(error) { getFailure = error; },
    api: (method, route, body) => request(port, method, route, body), stream: route => stream(port, route),
    create: () => relay.createSession({ project, engine: "codex" }),
    async source(models = ["synthetic-exact-model"], name = "Synthetic source") { const result = await relay.modelSources.upsert({ ...(sourceId ? { id: sourceId } : {}), name,
      kind: "cpa", executionTopology: "unknown", baseUrl: "https://synthetic.invalid/v1", api: "openai-completions", models: models.map(id => ({ id })) }); sourceId = result.id; return result; },
    async cleanup() { server.closeAllConnections(); if (server.listening) await new Promise(resolve => server.close(resolve)); await relay.close(); },
  };
}
function removeSynthetic(directory) {
  const relative = path.relative(path.resolve(os.tmpdir()), path.resolve(directory));
  assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
  assert.match(path.basename(directory), /^mh-commands-handoff-/); fs.rmSync(directory, { recursive: true, force: true });
}
async function isolated(t) { const f = await fixture(t); t.after(() => removeSynthetic(f.dataDir)); return f; }
function commandBody(sessionId, goal = "制作合成验证团队") { return { sessionId, text: `/team-new ${goal}`, command: { type: "team-proposal", goal } }; }
async function completed(f, task) { await until(() => ["completed", "failed"].includes(f.relay.getTask(task.id).status)); return f.relay.getTask(task.id); }
const instruction = "只能从以下当前已登记可用智能体";
function publicOnly(value) { const text = typeof value === "string" ? value : JSON.stringify(value); assert.equal(text.includes(instruction), false); assert.equal(text.includes('"commandPlan"'), false); }

test("HTTP team command retains original user text while only adapter receives private engine prompt; public HTTP/SSE omit the frozen plan", async t => {
  const f = await isolated(t), session = f.create(); await f.source();
  f.vaultReads.get = 0; f.vaultReads.has = 0;
  const sessionStream = await f.stream(`/api/sessions/${session.id}/events`); t.after(sessionStream.close);
  const body = commandBody(session.id), response = await f.api("POST", "/api/tasks", body);
  assert.equal(response.status, 202); const task = await completed(f, response.body.task); assert.equal(task.status, "completed");
  const input = f.calls.find(call => call.kind === "turn").input;
  assert.match(input.text, /```mh-team/); assert.ok(input.text.includes(instruction)); assert.ok(input.text.includes(body.command.goal));
  assert.ok(input.text.includes('"sourceConnectionId":"' + f.sourceId + '"')); assert.ok(input.text.includes('"sourceConnectionRevision":1'));
  assert.equal(task.input.text, body.text); assert.deepEqual(task.input.command, body.command);
  assert.equal(session.messages.find(message => message.role === "user").text, body.text); assert.equal(session.originalTask, body.text);
  assert.deepEqual(f.vaultReads, { get: 0, has: 0 });
  for (const route of [`/api/tasks/${task.id}`, "/api/tasks", "/api/state", `/api/sessions/${session.id}`]) {
    const result = await f.api("GET", route); assert.equal(result.status, 200); publicOnly(result.body);
  }
  const taskStream = await f.stream(`/api/tasks/${task.id}/events`); t.after(taskStream.close);
  publicOnly(taskStream.chunks.join("")); publicOnly(sessionStream.chunks.join(""));
  assert.equal(fs.readFileSync(path.join(f.dataDir, "state.json"), "utf8").includes(instruction), false);
  assert.deepEqual(f.relay.store.state.tasks[task.id].commandPlan.sources[0], { sourceConnectionId: f.sourceId, sourceConnectionRevision: 1, models: ["synthetic-exact-model"] });
  const preview = f.relay.previewHandoff(session.id, { sourceMessageId: session.messages.at(-1).id, toEngine: "pi" });
  assert.ok(preview.text.includes(body.text)); assert.ok(preview.text.includes("synthetic team proposal result")); publicOnly(preview);
});

test("without registered model sources team proposals exclude Pi even when its runtime is available", async t => {
  const f = await isolated(t), session = f.create(); const task = f.relay.enqueueTask(commandBody(session.id)); await completed(f, task);
  const plan = f.relay.store.state.tasks[task.id].commandPlan;
  assert.deepEqual(plan.engines, ["codex"]); assert.deepEqual(plan.sources, []);
  assert.match(f.calls.find(call => call.kind === "turn").input.text, /没有匹配来源时禁止提议 Pi/);
});

test("queued team proposal freezes real source IDs/models/revisions and restart/resume preserves the original plan", async t => {
  const f = await fixture(t); let restarted; t.after(async () => { if (restarted) await restarted.cleanup(); await f.cleanup(); removeSynthetic(f.dataDir); });
  await f.source(); const session = f.create(); session.busy = true;
  const task = f.relay.enqueueTask(commandBody(session.id));
  await f.source(["synthetic-replaced-model"], "Changed source");
  assert.equal(f.relay.store.state.tasks[task.id].commandPlan.sources[0].sourceConnectionRevision, 1);
  assert.equal(f.calls.filter(call => call.kind === "create").length, 0);
  await f.cleanup(); restarted = await fixture(t, f.dataDir);
  const replay = restarted.relay.resumeTask(task.id, {}); await completed(restarted, replay);
  const input = restarted.calls.find(call => call.kind === "turn").input.text;
  assert.ok(input.includes('"sourceConnectionRevision":1')); assert.ok(input.includes("synthetic-exact-model"));
  assert.equal(input.includes("synthetic-replaced-model"), false);
  assert.equal(restarted.relay.getTask(task.id).input.text, commandBody(session.id).text);
});

test("malformed commands and client display/engine overrides fail before queue, draft or session mutation", async t => {
  const f = await isolated(t), session = f.create(); session.draft = "unsent synthetic draft"; f.relay.saveNow();
  for (const override of [{ command: null }, { command: { type: "unknown", goal: "goal" } },
    { command: { type: "team-proposal", goal: "different" } }, { command: { type: "team-proposal", goal: "制作合成验证团队", prompt: "spoof" } },
    { displayText: "spoof" }, { engineInput: "spoof" }, { commandPlan: { engines: ["pi"] } }]) {
    const before = clone(session), disk = fs.readFileSync(path.join(f.dataDir, "state.json"), "utf8");
    const response = await f.api("POST", "/api/tasks", { ...commandBody(session.id), clearDraft: true, ...override });
    assert.equal(response.status, 400); assert.deepEqual(clone(session), before); assert.equal(fs.readFileSync(path.join(f.dataDir, "state.json"), "utf8"), disk);
  }
  assert.deepEqual(f.relay.listTasks().tasks, []); assert.equal(f.calls.length, 0);
  await assert.rejects(f.relay.send(session.id, "raw", { displayText: "other" }), { statusCode: 400 });
});

test("command idempotency reuses the same frozen request and rejects a changed goal using its key", async t => {
  const f = await isolated(t), session = f.create(); await f.source();
  const body = { ...commandBody(session.id), clientRequestId: "synthetic-command-one" };
  const first = f.relay.enqueueTask(body); await completed(f, first); await f.source(["changed"]);
  assert.equal(f.relay.enqueueTask(body).id, first.id);
  assert.throws(() => f.relay.enqueueTask({ ...commandBody(session.id, "不同目标"), clientRequestId: body.clientRequestId }), { statusCode: 409 });
  assert.equal(f.calls.filter(call => call.kind === "turn").length, 1);
});

test("a persisted command missing its frozen plan fails explicitly instead of recapturing a changed catalog", async t => {
  const f = await isolated(t), session = f.create(); session.busy = true;
  const task = f.relay.enqueueTask(commandBody(session.id)); delete f.relay.store.state.tasks[task.id].commandPlan;
  await f.source(); session.busy = false; f.relay.emitSession(session);
  const finished = await completed(f, task); assert.equal(finished.status, "failed"); assert.match(finished.error, /冻结配置缺失/);
  assert.equal(f.calls.filter(call => call.kind === "create").length, 0); assert.deepEqual(session.messages, []);
});

async function nativeReply(f) { const session = f.create(); await f.relay.send(session.id, "synthetic original goal"); return { session, reply: session.messages.at(-1) }; }
function piBody(f, reply, overrides = {}) { return { sourceMessageId: reply.id, toEngine: "pi", sourceConnectionId: f.sourceId, sourceConnectionRevision: 1,
  model: "synthetic-exact-model", executionMode: "read-only", ...overrides }; }

test("manual native to Pi handoff requires complete explicit supported source binding before mutating anything", async t => {
  const f = await isolated(t); await f.source(); const { session, reply } = await nativeReply(f);
  assert.equal(f.relay.previewHandoff(session.id, { sourceMessageId: reply.id, toEngine: "pi" }).toEngine, "pi");
  for (const [override, status] of [[{ sourceConnectionId: undefined }, 400], [{ sourceConnectionRevision: undefined }, 400],
    [{ model: undefined }, 400], [{ sourceConnectionRevision: 2 }, 409], [{ model: "not-registered" }, 400],
    [{ executionMode: "auto-approve" }, 400], [{ sourceConnectionRevision: "1" }, 400]]) {
    const before = clone(session), taskCount = f.relay.listTasks().tasks.length;
    await assert.rejects(f.relay.handoff(session.id, piBody(f, reply, override)), { statusCode: status });
    assert.deepEqual(clone(session), before); assert.equal(f.relay.listTasks().tasks.length, taskCount);
  }
  assert.equal(f.calls.filter(call => call.kind === "create").length, 1);
});

test("native to Pi handoff passes exact source revision/model and retains independent native session IDs; incompatible bound Pi refuses", async t => {
  const f = await isolated(t); await f.source(); const { session, reply } = await nativeReply(f), nativeId = session.nativeId;
  const result = await f.relay.handoff(session.id, piBody(f, reply)); const task = await completed(f, result.task); assert.equal(task.status, "completed");
  assert.equal(task.input.sourceConnectionId, f.sourceId); assert.equal(task.input.sourceConnectionRevision, 1); assert.equal(task.input.model, "synthetic-exact-model");
  assert.deepEqual(f.calls.find(call => call.kind === "create" && call.engine === "pi").source, { id: f.sourceId, revision: 1 });
  const piId = session.nativeIds.pi; assert.ok(piId); assert.notEqual(piId, nativeId); assert.equal(session.nativeIds.codex, nativeId);
  await f.relay.send(session.id, "synthetic return", { engine: "codex" }); assert.equal(session.nativeId, nativeId);
  assert.equal(f.calls.some(call => call.kind === "resume" && call.id === nativeId), true);
  await f.source(["synthetic-exact-model", "new-model"]);
  const before = clone(session); await assert.rejects(f.relay.handoff(session.id, piBody(f, session.messages.at(-1), { sourceConnectionRevision: 2 })), { statusCode: 409 });
  assert.deepEqual(clone(session), before); assert.equal(session.nativeIds.pi, piId);
});

test("queued native to Pi handoff fails after source version changes instead of silently rebinding", async t => {
  const f = await isolated(t); await f.source(); const { session, reply } = await nativeReply(f);
  session.busy = true; const { task } = await f.relay.handoff(session.id, piBody(f, reply));
  await f.source(["synthetic-exact-model"], "Changed metadata"); session.busy = false; f.relay.emitSession(session);
  const finished = await completed(f, task); assert.equal(finished.status, "failed"); assert.match(finished.error, /来源配置已改变/);
  assert.equal(session.engine, "codex"); assert.equal(session.nativeIds.pi, undefined);
  assert.equal(f.calls.some(call => call.kind === "create" && call.engine === "pi"), false);
});

test("Pi protected-store failure persists only allowlisted operation/reason and original safe code, with no credential data in HTTP/SSE/disk", async t => {
  const f = await isolated(t); await f.source();
  const secret = "synthetic_must_not_escape_credential_payload";
  f.failCredential(Object.assign(new Error("protected_store_unavailable"), { statusCode: 503,
    credentialFailure: { operation: "unprotect", reason: "process_failed", apiKey: secret, stderr: secret }, apiKey: secret, stderr: secret }));
  const session = f.relay.createSession({ project: f.project, engine: "pi", sourceConnectionId: f.sourceId, sourceConnectionRevision: 1,
    model: "synthetic-exact-model", executionMode: "read-only" });
  const response = await f.api("POST", "/api/tasks", { sessionId: session.id, text: "synthetic Pi request" }); assert.equal(response.status, 202);
  const task = await completed(f, response.body.task), message = session.messages.at(-1);
  assert.equal(task.status, "failed"); assert.equal(message.status, "failed");
  assert.equal(message.error, "protected_store_unavailable"); assert.equal(message.errorCode, "protected_store_unavailable");
  assert.deepEqual(message.credentialFailure, { operation: "unprotect", reason: "process_failed" });
  assert.equal(f.calls.some(call => call.kind === "create"), false);
  for (const route of ["/api/state", `/api/sessions/${session.id}`, `/api/tasks/${task.id}`]) {
    const result = await f.api("GET", route); assert.equal(result.status, 200); assert.equal(JSON.stringify(result.body).includes(secret), false);
  }
  const sse = await f.stream(`/api/sessions/${session.id}/events`); t.after(sse.close);
  assert.equal(sse.chunks.join("").includes(secret), false); assert.ok(sse.chunks.join("").includes('"operation":"unprotect"'));
  assert.equal(fs.readFileSync(path.join(f.dataDir, "state.json"), "utf8").includes(secret), false);
});
