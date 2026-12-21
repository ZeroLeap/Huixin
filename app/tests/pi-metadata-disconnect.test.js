"use strict";
// Real HTTP route handler, synthetic request/response transport and catalog.
// No listening service, real credentials, CLI, SDK or provider requests.
const {test} = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const {Readable} = require("node:stream"), {EventEmitter} = require("node:events");
const {createRelay} = require("../lib/relay");
const {createAppServer} = require("../lib/http");
const {createModelSources, createMemoryVault} = require("../lib/model-sources");
const flush = async () => {for (let index = 0; index < 30; index++) await Promise.resolve();};
for (const mode of ["handoff", "sync message", "async message"]) test(`HTTP ${mode} disconnect cancels catalog lookup before accepting tasks or model calls`, async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-pi-metadata-disconnect-"));
  let entered, transportSignal, calls = 0, modelCalls = 0;
  const started = new Promise(resolve => {entered = resolve;});
  const manager = createModelSources({dataDir: path.join(dir, "sources"), vault: createMemoryVault(), metadataTimeoutMs: 1000,
    fetchImpl: async (_url, options) => {calls++; transportSignal = options.signal; entered(); return new Promise((_, reject) => {
      options.signal.addEventListener("abort", () => reject(Object.assign(new Error("synthetic catalog aborted"), {name: "AbortError"})), {once: true});
    });}});
  const source = await manager.upsert({name: "Synthetic disconnect source", kind: "openai-compatible", executionTopology: "unknown", api: "openai-completions",
    baseUrl: "https://synthetic-disconnect.invalid/v1", models: [{id: "model-fixture", reasoning: {mode: "disabled"}}], credential: "synthetic-unused-key"});
  const scanner = {peek: () => [], scan: async () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {}, status: () => ({}), close: async () => {}};
  const relay = createRelay({dataDir: path.join(dir, "relay"), modelSources: manager, resolveEngines: () => [], harnessScanner: scanner, engineScanner: scanner,
    artifactTimer: false, schedules: {timer: false}, projectMenu: {timer: false}, integrationEnv: {}, skillRoots: [], mcpSources: [], libraryHome: path.join(dir, "home"),
    createPi: () => {modelCalls++; throw new Error("NO_MODEL_CALL");}, createCodex: () => {modelCalls++; throw new Error("NO_MODEL_CALL");}, createGrok: () => {modelCalls++; throw new Error("NO_MODEL_CALL");}});
  relay.store.state.settings.autoCollectArtifacts = false;
  t.after(async () => {await relay.close(); await manager.close(); assert.equal(path.dirname(dir), path.resolve(os.tmpdir())); assert.ok(path.basename(dir).startsWith("mh-pi-metadata-disconnect-")); fs.rmSync(dir, {recursive: true, force: true});});
  const session = relay.createSession({engine: mode === "handoff" ? "codex" : "pi", project: dir, ...(mode === "handoff" ? {} : {
    model: "model-fixture", sourceConnectionId: source.id, sourceConnectionRevision: source.revision})});
  session.messages.push({id: "completed-fixture", role: "agent", engine: "codex", status: "completed", text: "synthetic prior result"});
  const body = mode === "handoff" ? {sourceMessageId: "completed-fixture", toEngine: "pi", model: "model-fixture", sourceConnectionId: source.id,
    sourceConnectionRevision: source.revision, executionMode: "read-only", text: "synthetic handoff", clientRequestId: "disconnect-handoff"}
    : {text: "synthetic new message", ...(mode === "async message" ? {async: true, clientRequestId: "disconnect-message"} : {})};
  const req = Readable.from([Buffer.from(JSON.stringify(body))]); req.method = "POST";
  req.url = `/api/sessions/${session.id}/${mode === "handoff" ? "handoff" : "messages"}`;
  req.headers = {host: "127.0.0.1", "content-type": "application/json"}; req.socket = {remoteAddress: "127.0.0.1", localPort: 0};
  const res = new EventEmitter(); res.writableEnded = false; res.destroyed = false;
  res.writeHead = code => {res.statusCode = code;}; res.end = () => {res.writableEnded = true;};
  const server = createAppServer({relay, port: 0}), pending = server.listeners("request")[0](req, res);
  await started; res.destroyed = true; res.emit("close"); await flush();
  assert.equal(transportSignal.aborted, true, "response disconnect must cancel the catalog, before its deadline");
  await pending;
  assert.equal(calls, 1); assert.equal(modelCalls, 0); assert.equal(Object.keys(relay.store.state.tasks).length, 0);
  assert.equal(relay.modelSources.getModelMetadata(source.id, "model-fixture"), null);
  assert.equal(session.messages.filter(message => message.role === "user" || message.role === "handoff").length, 0);
  assert.equal(res.listenerCount("close"), 0);
});
