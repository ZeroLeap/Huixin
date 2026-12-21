"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createRelay } = require("../lib/relay");
const { waitUntil } = require("./helpers");

async function fixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "mh-ssh-turn-"));
  const calls = [];
  const relay = createRelay({
    dataDir: path.join(home, "state"), libraryHome: home, resolveEngines: () => [], artifactTimer: false,
    schedules: { timer: false }, projectMenu: { timer: false }, skillRoots: [], mcpSources: [], integrationEnv: {},
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    harnessScanner: { peek: () => [], subscribe: () => () => {}, status: () => ({}), async close() {} },
    git: { run: async () => ({ ok: false, stderr: "synthetic" }) },
    createCodex: () => ({
      async initialize() {}, async start() {}, async close() {}, async threadStart() { return { thread: { id: "fixture-thread" } }; },
      async runTurn(input) { calls.push(input.input[0].text); return { status: "completed", text: "ok", completed: { status: "completed" } }; },
    }),
  });
  t.after(async () => { try { await relay.close(); } finally { await fs.rm(home, { recursive: true, force: true }); } });
  relay.sshWorkspace.getConnection = id => ({ id, status: "connected", host: id + ".example", port: 2222, identity: "PRIVATE_MARKER" });
  relay.store.state.settings.autoCollectArtifacts = false;
  const project = path.join(home, "project");
  await fs.mkdir(project);
  const s = relay.createSession({ engine: "codex", project });
  const bind = async (connectionId, expectedBindingId = null) => (await relay.sshChat.dispatch("POST", "/api/sessions/" + s.id + "/ssh/bind", {
    connectionId, expectedBindingId,
  })).binding.id;
  const enqueue = (text, more = {}) => {
    const receipt = relay.enqueueTask({ sessionId: s.id, text, ...more });
    return relay.store.state.tasks[receipt.id];
  };
  const wait = task => waitUntil(() => ["completed", "failed"].includes(task.status), 5000);
  return { relay, s, bind, enqueue, wait, calls };
}

test("queue keeps accepted SSH target private and fails before adapter work when a different connection is selected", async t => {
  const { relay, s, bind, enqueue, wait, calls } = await fixture(t);
  s.busy = true;
  const a = await bind("alpha");
  const task = enqueue("review", { sshTurnBinding: { host: "forged" } });
  assert.deepEqual(task.sshTurnBinding, { bindingId: a, connectionId: "alpha", host: "alpha.example", port: 2222 });
  assert.equal(task.input.sshTurnBinding, undefined);
  await bind("beta", a);
  s.busy = false;
  relay._backendServices.scheduler.kick();
  await wait(task);
  assert.equal(task.status, "failed");
  assert.match(task.error, /SSH 绑定/);
  assert.equal(calls.length, 0);
  assert.throws(() => relay._backendServices.scheduler.resume(task.id, {}), /SSH 绑定/);
});

test("normal turn injects only host and port, while unbound queued and slash command turns get no annotation", async t => {
  const { relay, s, bind, enqueue, wait, calls } = await fixture(t);
  s.busy = true;
  const old = enqueue("early");
  assert.equal(old.sshTurnBinding, undefined);
  await bind("alpha");
  s.busy = false;
  relay._backendServices.scheduler.kick();
  await wait(old);
  assert.equal(old.status, "completed", old.error);
  assert.doesNotMatch(calls.at(-1), /本轮 SSH 工作台关联主机/);
  const normal = enqueue("current");
  await wait(normal);
  assert.equal(normal.status, "completed", normal.error);
  assert.match(calls.at(-1), /本轮 SSH 工作台关联主机 .*alpha\.example.*2222/);
  assert.doesNotMatch(calls.at(-1), /PRIVATE_MARKER|connectionId|bindingId/);
  assert.equal(s.messages.filter(m => m.role === "user").at(-1).text, "current");
  await relay.send(s.id, "/custom");
  assert.doesNotMatch(calls.at(-1), /本轮 SSH 工作台关联主机/);
});

test("direct send rechecks the selected host after asynchronous prompt preparation", async t => {
  const { relay, s, bind, calls } = await fixture(t);
  const first = await bind("alpha");
  const reached = Promise.withResolvers(), resume = Promise.withResolvers();
  relay.systemPrompts.render = async () => { reached.resolve(); await resume.promise; return ""; };
  const send = relay.send(s.id, "report");
  await reached.promise;
  await bind("beta", first);
  resume.resolve();
  await send;
  assert.equal(calls.length, 0);
  const last = s.messages.at(-1);
  assert.equal(last.status, "failed");
  assert.match(last.error, /SSH 绑定/);
});
