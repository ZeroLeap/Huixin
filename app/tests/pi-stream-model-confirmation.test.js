"use strict";
// Real Relay, isolated temporary store and injected protocol only: no model or process.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const child = require("node:child_process");
for (const key of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) child[key] = () => { throw Error("NO_PROCESS"); };
globalThis.fetch = async () => { throw Error("NO_NETWORK"); };
const { createRelay } = require("../lib/relay");

function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
function fixture(t, { known = true, failAt = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-pi-stream-model-"));
  const entered = deferred(), finish = deferred(), pushes = [];
  let prompts = 0;
  const source = { id: "synthetic-source", revision: 1, api: "openai-responses", baseUrl: "https://synthetic.invalid/v1",
    models: [{ id: "requested-model", input: ["text"], reasoning: { mode: "manual", api: "openai-responses", levels: ["low", "high"], defaultEffort: "low", protocol: {} } }] };
  const relay = createRelay({ dataDir: path.join(root, "data"), noModelCalls: false,
    modelSources: { get: () => source, resolve: async () => ({ ...source, apiKey: "synthetic-only" }), getModels: async () => source.models, list: async () => [] },
    resolveEngines: () => [], integrationEnv: {}, skillRoots: [], mcpSources: [],
    nativeHistory: { roots: { codex: [], grok: [], claude: [], kimi: [], pi: [] }, home: path.join(root, "home") },
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    createPi: () => {
      const adapter = { client: { closed: false }, model: "requested-model", effort: "high",
        async start() {}, async initialize() {},
        async sessionNew() { return { sessionId: "synthetic-native" }; },
        async setModel() { if (failAt === "model") throw Error("synthetic model rejection"); if (known) adapter.currentModel = "runtime-model"; },
        async setEffort() { if (failAt === "effort") throw Error("synthetic effort rejection"); if (known) adapter.currentEffort = "low"; },
        async sessionPrompt() { prompts++; entered.resolve(); await finish.promise; return { status: "completed", executionEnded: true, text: "synthetic result" }; },
        async close() { adapter.client.closed = true; return { cleanupVerified: true }; } };
      return adapter;
    } });
  const session = relay.createSession({ engine: "pi", project: root, model: "requested-model", effort: "high", sourceConnectionId: source.id });
  const unsubscribe = relay.subscribe(session.id, { write: text => { pushes.push(text); return true; } });
  t.after(async () => {
    finish.resolve(); unsubscribe(); await relay.close();
    const target = fs.realpathSync(root), base = fs.realpathSync(os.tmpdir());
    assert.equal(path.dirname(target), base); assert.match(path.basename(target), /^mh-pi-stream-model-/);
    fs.rmSync(target, { recursive: true });
  });
  return { relay, session, entered, finish, pushes, prompts: () => prompts };
}

test("Pi publishes runtime-confirmed model and effort before a pending prompt produces any event", async t => {
  const f = fixture(t), pending = f.relay.send(f.session.id, "synthetic request", { effort: "high" });
  try {
    await f.entered.promise;
    const msg = f.session.messages.at(-1);
    assert.equal(msg.status, "streaming");
    assert.equal(msg.requestedModel, "requested-model"); assert.equal(msg.requestedEffort, "high");
    assert.equal(msg.confirmedModel, "runtime-model"); assert.equal(msg.model, "runtime-model");
    assert.equal(msg.confirmedEffort, "low"); assert.equal(msg.effort, "low");
    assert.ok(f.pushes.some(text => text.includes('"confirmedModel":"runtime-model"') && text.includes('"confirmedEffort":"low"')), "subscriber receives confirmation while prompt is pending");
  } finally { f.finish.resolve(); await pending; }
});

test("Pi keeps unconfirmed runtime metadata unknown instead of using requested or generic adapter fields", async t => {
  const f = fixture(t, { known: false }), pending = f.relay.send(f.session.id, "synthetic request");
  try {
    await f.entered.promise;
    const msg = f.session.messages.at(-1);
    for (const key of ["model", "confirmedModel", "effort", "confirmedEffort"]) assert.equal(msg[key], null, key);
  } finally { f.finish.resolve(); await pending; }
  assert.equal(f.session.messages.at(-1).confirmedModel, null);
});

for (const failAt of ["model", "effort"]) test(`Pi ${failAt} setup rejection does not publish a false running confirmation`, async t => {
  const f = fixture(t, { failAt });
  await f.relay.send(f.session.id, "synthetic request");
  const msg = f.session.messages.at(-1);
  assert.equal(msg.status, "failed"); assert.equal(f.prompts(), 0);
  for (const key of ["model", "confirmedModel", "effort", "confirmedEffort"]) assert.equal(msg[key], null, key);
  assert.equal(f.pushes.some(text => text.includes('"confirmedModel":"runtime-model"')), false);
});

test("Codex publishes confirmedModel and confirmedEffort during streaming from thread/settings/updated while ignoring child threads", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-codex-stream-model-"));
  const entered = deferred(), finish = deferred(), pushes = [];
  let emitEvent = null;
  const relay = createRelay({
    dataDir: path.join(root, "data"), noModelCalls: false,
    resolveEngines: () => [], integrationEnv: {}, skillRoots: [], mcpSources: [],
    nativeHistory: { roots: { codex: [], grok: [], claude: [], kimi: [], pi: [] }, home: path.join(root, "home") },
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    createCodex: (opts) => {
      emitEvent = opts.onEvent;
      return {
        client: { closed: false },
        currentModel: null,
        currentEffort: null,
        async start() {},
        async initialize() {},
        async threadStart() { return { thread: { id: "thread-main" }, model: "gpt-6.2-astra" }; },
        async runTurn({ threadId }) {
          emitEvent({ type: "notification", method: "turn/started", params: { threadId, turn: { id: "turn-1" } } });
          // Child thread settings must be ignored.
          emitEvent({ type: "notification", method: "thread/settings/updated", params: { threadId: "thread-child", threadSettings: { model: "child-wrong", reasoningEffort: "low" } } });
          // Exact parent thread settings update confirms model immediately while streaming.
          emitEvent({ type: "notification", method: "thread/settings/updated", params: { threadId, threadSettings: { model: "gpt-6.2-astra", reasoningEffort: "high" } } });
          entered.resolve();
          await finish.promise;
          return { status: "completed", completed: { status: "completed" }, executionEnded: true, turnId: "turn-1", text: "done", confirmedModel: "gpt-6.2-astra", confirmedEffort: "high" };
        },
        async close() { return { exited: true, processExitConfirmed: true, cleanupVerified: true }; },
      };
    },
  });
  const session = relay.createSession({ engine: "codex", project: root, model: "gpt-6.2-astra", effort: "high" });
  const unsubscribe = relay.subscribe(session.id, { write: text => { pushes.push(text); return true; } });
  t.after(async () => {
    finish.resolve(); unsubscribe(); await relay.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const pending = relay.send(session.id, "synthetic codex request", { model: "gpt-6.2-astra", effort: "high" });
  try {
    await entered.promise;
    const msg = session.messages.at(-1);
    assert.equal(msg.status, "streaming");
    assert.equal(msg.confirmedModel, "gpt-6.2-astra");
    assert.equal(msg.model, "gpt-6.2-astra");
    assert.equal(msg.confirmedEffort, "high");
    assert.equal(msg.effort, "high");
    assert.ok(pushes.some(text => text.includes('"confirmedModel":"gpt-6.2-astra"') && text.includes('"confirmedEffort":"high"')));
  } finally {
    finish.resolve();
    await pending;
  }
});
