"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { createRelay } = require("../lib/relay");
const { createMemoryVault } = require("../lib/model-sources");
const { createAppServer } = require("../lib/http");
const { createStore } = require("../lib/store");

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-native-binding-")), adapters = [];
  const scanner = { peek: () => [], commandFor: async (_id, opts) => opts.command, scan: async () => { throw Error("NO_SCAN"); }, subscribe: () => () => {}, status: () => ({ scanning: false }), close: async () => {} };
  let releaseFactory, holdFactory = false;
  const relay = createRelay({ dataDir: path.join(root, "data"), engineScanner: scanner, harnessScanner: scanner,
    modelSourceVault: createMemoryVault(), skillRoots: [], mcpSources: [], integrationEnv: {},
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    nativeHistory: { home: path.join(root, "home"), roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    async createCodex(opts) {
      const adapter = { connection: opts.connection, starts: 0, turns: 0, closes: 0,
        async start() { adapter.starts++; }, async initialize() {},
        async threadStart() { return { thread: { id: "synthetic-thread" } }; },
        async threadResume({ threadId }) { return { thread: { id: threadId } }; },
        async runTurn() { adapter.turns++; return { status: "completed", text: "synthetic reply", turnId: "synthetic-turn", completed: { id: "synthetic-turn", status: "completed" }, executionEnded: true }; },
        async close() { adapter.closes++; return { cleanupVerified: true }; } };
      adapters.push(adapter);
      if (holdFactory) await new Promise(resolve => { releaseFactory = resolve; });
      return adapter;
    },
  });
  relay.putConnection("codex", { command: "synthetic-entry-A", args: ["A"], enabled: true });
  const session = relay.createSession({ project: root, engine: "codex", executionMode: "read-only" });
  t.after(async () => {
    releaseFactory?.(); await relay.close();
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); assert.match(path.basename(root), /^mh-native-binding-/);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { relay, session, adapters, hold() { holdFactory = true; }, release() { releaseFactory?.(); }, isHeld: () => !!releaseFactory };
}

test("native runtime reuses an unchanged entry but adopts changed command and args on the next turn", async t => {
  const f = await fixture(t);
  await f.relay.send(f.session.id, "first"); await f.relay.send(f.session.id, "second");
  assert.equal(f.adapters.length, 1); assert.equal(f.adapters[0].turns, 2);
  f.relay.putConnection("codex", { command: "synthetic-entry-B", args: ["B"], enabled: true });
  await f.relay.send(f.session.id, "third");
  assert.equal(f.adapters.length, 2); assert.equal(f.adapters[0].closes, 1);
  assert.equal(f.adapters[1].connection.command, "synthetic-entry-B"); assert.deepEqual(f.adapters[1].connection.args, ["B"]);
  assert.equal(f.adapters[1].turns, 1);
});

test("disabling a connection refuses a warm runtime without starting another turn", async t => {
  const f = await fixture(t); await f.relay.send(f.session.id, "first");
  f.relay.putConnection("codex", { command: "synthetic-entry-A", args: ["A"], enabled: false });
  await assert.rejects(f.relay.send(f.session.id, "second"), err => err.code === "ENGINE_UNAVAILABLE");
  assert.equal(f.adapters.length, 1); assert.equal(f.adapters[0].turns, 1);
  f.relay.putConnection("codex", { command: "synthetic-entry-A", args: ["A"], enabled: true });
  await f.relay.send(f.session.id, "third");
  assert.equal(f.adapters.length, 2); assert.equal(f.adapters[1].turns, 1);
});

test("a connection changed during asynchronous factory creation is closed before native startup", async t => {
  const f = await fixture(t); f.hold();
  const pending = f.relay.send(f.session.id, "first");
  for (let i = 0; i < 100 && !f.isHeld(); i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.isHeld(), true);
  f.relay.putConnection("codex", { command: "synthetic-entry-B", args: ["B"], enabled: true }); f.release();
  await pending;
  assert.equal(f.adapters[0].starts, 0); assert.equal(f.adapters[0].turns, 0); assert.equal(f.adapters[0].closes, 1);
  assert.match(f.session.messages.find(msg => msg.role === "agent").error, /接入执行配置已变化/);
});

test("labels and version-scan metadata do not change the execution binding", async t => {
  const f = await fixture(t); await f.relay.send(f.session.id, "first");
  const binding = f.relay.nativeExecutionBinding("codex");
  Object.assign(f.relay.store.state.connections.codex, { name: "renamed", versionText: "synthetic-scan-version" });
  assert.equal(f.relay.nativeExecutionBinding("codex"), binding);
  await f.relay.send(f.session.id, "second"); assert.equal(f.adapters.length, 1);
});

test("real HTTP configuration changes replace a warm binding and disabled entries refuse the next request", async t => {
  const f = await fixture(t), server = createAppServer({ relay: f.relay, port: 0 });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function request(route, method, body) {
    const response = await fetch(origin + route, { method, headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }
  const send = text => request(`/api/sessions/${f.session.id}/messages`, "POST", { text });
  assert.equal((await send("first")).status, 200); assert.equal((await send("second")).status, 200);
  assert.equal(f.adapters.length, 1); assert.equal(f.adapters[0].turns, 2);
  assert.equal((await request("/api/connections/codex", "PUT", { command: "synthetic-entry-B", args: ["B"], enabled: true })).status, 200);
  assert.equal((await send("third")).status, 200); assert.equal(f.adapters.length, 2);
  assert.equal(f.adapters[1].connection.command, "synthetic-entry-B"); assert.deepEqual(f.adapters[1].connection.args, ["B"]);
  assert.equal((await request("/api/connections/codex", "PUT", { command: "synthetic-entry-B", args: ["B"], enabled: false })).status, 200);
  assert.equal((await send("fourth")).status, 409); assert.equal(f.adapters[1].turns, 1);
});

test("a recovery appearing during asynchronous preparation prevents native admission and preserves the draft", async t => {
  const f = await fixture(t); let release, waiting = false, recoveryPending = false;
  f.session.draft = "ORIGINAL_DRAFT";
  f.relay.assertRevertProjectAvailable = () => {
    if (recoveryPending) throw Object.assign(Error("project recovery pending"), { code: "REVERT_RECOVERY_PENDING", statusCode: 409 });
  };
  f.relay.managedBrowser.prepare = async () => { waiting = true; await new Promise(resolve => { release = resolve; }); };
  const pending = f.relay.send(f.session.id, "synthetic input");
  for (let i = 0; i < 100 && !waiting; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(waiting, true); recoveryPending = true; release();
  await assert.rejects(pending, error => error.code === "REVERT_RECOVERY_PENDING");
  assert.equal(f.adapters.length, 0); assert.equal(f.session.busy, false); assert.equal(f.session.draft, "ORIGINAL_DRAFT");
  assert.equal(f.session.messages.length, 0);
});

test("a late never-started factory cannot overwrite a new writer after normal shutdown", async t => {
  const f = await fixture(t); f.hold();
  const pending = f.relay.send(f.session.id, "factory pending at quit");
  for (let i = 0; i < 100 && !f.isHeld(); i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.isHeld(), true); await f.relay.close();
  const replacement = createStore(f.relay.store.dataDir);
  try {
    const restored = replacement.state.sessions[f.session.id];
    assert.equal(restored.busy, false);
    const reply = restored.messages.find(message => message.role === "agent");
    assert.equal(reply.status, "interrupted"); assert.equal(reply.executionEnded, true);
    replacement.state.settings.theme = "light"; replacement.save();
    const before = fs.readFileSync(path.join(replacement.dataDir, "state.json"), "utf8");
    f.release(); await pending;
    // The cancelled send settles independently of the late factory's disposer.
    assert.equal(f.adapters[0].starts, 0);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.adapters[0].starts, 0); assert.equal(f.adapters[0].turns, 0); assert.equal(f.adapters[0].closes, 1);
    assert.equal(fs.readFileSync(path.join(replacement.dataDir, "state.json"), "utf8"), before);
    assert.throws(() => f.relay.saveNow(), error => error.code === "STORE_CLOSED");
  } finally { replacement.close(); }
});
