"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createAgentMemory } = require("../lib/agent-memory");

const api = "/api/memory/facts";
function fixture(t, options = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-memory-test-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const memory = createAgentMemory({ dataDir, ...options });
  const project = path.join(dataDir, "demo");
  let sequence = 0;
  function observe(text, engine = "codex", patch = {}) {
    const n = ++sequence;
    const session = { id: "s" + n, project, ...patch.session };
    const user = { id: "u" + n, role: "user", text, createdAt: new Date(1000 * n).toISOString(), ...patch.user };
    const agent = { role: "agent", engine, deliveryState: "completed", status: "completed", ...patch.agent };
    return memory.observeTurn(session, user, agent);
  }
  const list = () => memory.dispatch("GET", api);
  const change = (action, row, body = {}) => memory.dispatch("POST", api + "/" + action, { id: row.id, expectedRevision: row.revision, ...body });
  return { memory, dataDir, project, observe, list, change };
}

test("completed user turns produce reviewable atoms and approved project scenes and cross-engine persona", async t => {
  const f = fixture(t);
  await f.observe("以后请用中文回复。项目约定：输出格式=Markdown。", "claude");
  const before = await f.list();
  assert.equal(before.layers.L0.length, 1);
  assert.equal(before.layers.L0[0].engine, "claude");
  assert.equal(before.layers.L1.length, 2);
  assert.deepEqual(await f.memory.recall(f.project), []);
  await Promise.all(before.layers.L1.map(row => f.change("approve", row)));
  const approved = await f.list();
  assert.equal(approved.layers.L2[0].items.length, 2);
  assert.deepEqual(approved.layers.L3.map(r => r.value), ["中文"]);
  assert.deepEqual((await f.memory.recall(f.project)).map(r => r.value), ["Markdown", "中文"]);
  assert.deepEqual((await f.memory.recall(f.project + "-other")).map(r => r.value), ["中文"]);
  const restarted = createAgentMemory({ dataDir: f.dataDir });
  assert.deepEqual(await restarted.dispatch("GET", api), approved);
});

test("cross-engine replacement can be edited, rejected or approved while old approved value remains available", async t => {
  const f = fixture(t);
  const row = async () => (await f.list()).layers.L1[0];
  await f.observe("我的编辑器是 Vim", "pi");
  await f.change("approve", await row());
  const old = await row();
  await f.observe("My editor is now Helix", "gemini");
  await assert.rejects(f.change("edit", old, { value: "example" }), { statusCode: 409 });
  assert.deepEqual(await f.memory.recall(""), [{key: "编辑器", value: "Vim"}]);
  await f.change("reject", await row());
  assert.equal((await row()).value, "Vim");
  await f.observe("我的编辑器改为 Helix", "codex");
  await f.change("edit", await row(), { value: "Helix editor" });
  await f.change("approve", await row());
  assert.deepEqual(await f.memory.recall(""), [{key: "编辑器", value: "Helix editor"}]);
  assert.equal((await row()).approved.source.engine, "codex");
  await f.change("delete", await row());
  await f.observe("我的编辑器改为 Helix", "codex", {session:{id:"s3"}, user:{id:"u3", createdAt:new Date(3000).toISOString()}});
  const empty = await f.list();
  for (const layer of Object.values(empty.layers)) assert.equal(layer.length, 0);
  assert.doesNotMatch(fs.readFileSync(path.join(f.dataDir, "agent-memory.json"), "utf8"), /Helix|Vim|编辑器/);
});

test("delayed or duplicate turns cannot overwrite newer values and stale clients cannot review twice", async t => {
  const f = fixture(t);
  await f.observe("我的时区是 UTC", "claude", { user: { createdAt: new Date(100000).toISOString() } });
  await f.observe("我的时区是 UTC+2", "codex");
  const {layers} = await f.list();
  assert.equal(layers.L1[0].value, "UTC");
  const results = await Promise.allSettled([f.change("approve", layers.L1[0]), f.change("delete", layers.L1[0])]);
  assert.equal(results[1].reason.statusCode, 409);
});

test("manual facts require review, retain their source on reopen and isolate project overrides", async t => {
  const f = fixture(t);
  const create = body => f.memory.dispatch("POST", api + "/create", body);
  const global = {key:"交付格式", value:"Markdown", scope:"global"};
  const submitted = await create(global);
  const project = await create({key:global.key, value:"JSON", scope:"project", project:f.project});
  assert.notEqual(submitted.id, project.id);
  const before = await f.list();
  assert.equal(before.layers.L0.length, 0);
  assert.equal(before.layers.L1[0].pending.source.kind, "manual");
  assert.equal(before.layers.L1[0].status, "pending");
  assert.deepEqual(await f.memory.recall(f.project), []);
  await Promise.all(before.layers.L1.map(row => f.change("approve", row)));
  const reopened = createAgentMemory({dataDir:f.dataDir});
  assert.deepEqual(await reopened.recall(f.project), [{key:global.key, value:"JSON"}]);
  assert.deepEqual(await reopened.recall(f.project + "-other"), [{key:global.key, value:"Markdown"}]);
  const view = await reopened.dispatch("GET", api);
  assert.equal(view.layers.L2.length, 1);
  assert.equal(view.layers.L3.length, 1);
  assert.equal(view.layers.L0.length, 0);
});

test("manual replacement of an extracted fact uses compare-and-swap; creation rejects ambiguous scopes", async t => {
  const f = fixture(t);
  const create = body => f.memory.dispatch("POST", api + "/create", body);
  const item = {key:"编辑器", value:"Helix", scope:"global"};
  await f.observe("我的编辑器是 Vim");
  await f.change("approve", (await f.list()).layers.L1[0]);
  const approved = (await f.list()).layers.L1[0];
  await assert.rejects(create(item), {statusCode:409});
  const results = await Promise.allSettled([create({...item, expectedRevision:approved.revision}), create({...item, expectedRevision:approved.revision})]);
  assert.equal(results[0].value.id, approved.id);
  assert.equal(results[1].reason.statusCode, 409);
  await f.observe("我的编辑器改为 unrelated");
  const pending = (await f.list()).layers.L1[0];
  assert.equal(pending.value, "Helix");
  assert.equal(pending.approved.value, "Vim");
  assert.equal(pending.pending.source.kind, "manual");
  await f.change("reject", pending);
  for (const invalid of [
    {key:"语言", value:"中文"}, {...item, scope:"project"}, {...item, project:f.project},
    {...item, scope:"project", project:"relative/path"}, {...item, key:"密码"}, {...item, expectedRevision:null},
    {...item, scope:"team"}, {...item, value:"token=fixture"}, {...item, key:"x".repeat(49)},
  ]) await assert.rejects(create(invalid), {statusCode:400});
});

test("skips agent-authored, unsuccessful, quoted, fenced and sensitive content; ordinary turns cause no writes", async t => {
  const f = fixture(t);
  await f.observe("我的编辑器是 Example", "pi", {session:{managedOrigin:{}}});
  await f.observe("我的编辑器是 Example", "pi", {user:{kind:"group_turn"}});
  await f.observe("我的编辑器是 Example", "pi", {agent:{status:"failed"}});
  await f.observe("我的编辑器是 Example 吗？");
  await f.observe("> 我的编辑器是 Example\n```md\n我的时区是 UTC\n```\n请记住 密码=fixture\n今天下雨");
  assert.equal((await f.list()).revision, 0);
  assert.deepEqual(fs.readdirSync(f.dataDir), []);
  await f.observe("我的时区是 UTC");
  await assert.rejects(f.change("edit", (await f.list()).layers.L1[0], { value: "token=fixture" }), {statusCode:400});
});

test("failed persistence retains the prior state and exposes a background error without failing the turn", async t => {
  let allowed = true;
  const f = fixture(t, {assertWritable() { if (!allowed) throw Error("test store closed"); }});
  await f.observe("我的编辑器是 Vim");
  allowed = false;
  await f.observe("我的时区是 UTC");
  const view = await f.list();
  assert.equal(view.layers.L1.length, 1);
  assert.equal(typeof view.error, "string");
  allowed = true;
  await f.observe("我的时区是 UTC");
  assert.equal((await f.list()).error, null);
  assert.equal((await f.list()).layers.L1.length, 2);
});

test("damaged file fails closed without being replaced on the next write", async t => {
  const f = fixture(t);
  const filename = path.join(f.dataDir, "agent-memory.json");
  fs.writeFileSync(filename, "{bad");
  await f.observe("我的时区是 UTC");
  await assert.rejects(f.list(), {statusCode:500});
  assert.equal(fs.readFileSync(filename, "utf8"), "{bad");
});

function relayOptions(root, prompts, configureAdapter) {
  const { GrokAcpAdapter } = require("../../probes/adapters/grok-acp");
  return {
    dataDir: path.join(root, "state"), libraryHome: root, integrationEnv: {}, skillRoots: [], mcpSources: [], nativeHistory: { home: root, roots: {} },
    resolveEngines: () => [], artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    harnessScanner: { peek: () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {}, status: () => ({}), close: async () => {} },
    createGrok(config) {
      const adapter = new GrokAcpAdapter({ ...config, fake: true });
      adapter.start = async () => {};
      adapter.initialize = async () => (adapter.initializeResult = { agentCapabilities: {loadSession: true} });
      adapter.authenticate = async () => ({});
      adapter.close = async () => ({exited:true, processExitConfirmed:true});
      adapter.client = {async request(method, params) {
        if (method === "session/new" || method === "session/load") return {sessionId:"memory-fixture"};
        assert.equal(method, "session/prompt");
        prompts.push(params.prompt);
        adapter._record({ type:"notification", method:"session/update", params:{sessionId:params.sessionId,
          update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"fixture reply"}}} });
        return {stopReason:"end_turn"};
      }};
      configureAdapter?.(adapter, config);
      return adapter;
    },
  };
}

test("normal ACP send survives a damaged memory index after reopening the local data directory", async () => {
  const { createRelay } = require("../lib/relay");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-memory-relay-test-"));
  const prompts = [];
  const options = relayOptions(root, prompts);
  let relay;
  try {
    relay = createRelay(options);
    const session = relay.createSession({ project:root, engine:"grok" });
    await relay.send(session.id, "我的编辑器是 Vim", {autoCollectArtifacts:false});
    const {layers} = await relay.agentMemory.dispatch("GET", api);
    assert.equal(layers.L1[0].value, "Vim");
    await relay.agentMemory.dispatch("POST", api + "/approve", {id:layers.L1[0].id, expectedRevision:layers.L1[0].revision});
    await relay.send(session.id, "继续", {autoCollectArtifacts:false});
    assert.match(JSON.stringify(prompts[1]), /已审核记忆/);
    await relay.close();
    const filename = path.join(options.dataDir, "agent-memory.json");
    fs.writeFileSync(filename, "{bad");
    relay = createRelay(options);
    const resumed = relay.createSession({ project:root, engine:"grok" });
    await relay.send(resumed.id, "请回答", {autoCollectArtifacts:false});
    assert.equal(resumed.messages.at(-1).status, "completed");
    assert.doesNotMatch(JSON.stringify(prompts[2]), /已审核记忆/);
    await assert.rejects(relay.agentMemory.dispatch("GET", api), {statusCode:500});
    assert.equal(fs.readFileSync(filename, "utf8"), "{bad");
  } finally {
    await relay?.close();
    fs.rmSync(root, {force:true, recursive:true});
  }
});

test("parked ACP turn captures its original human message only after an exact late successful terminal", async () => {
  const { createRelay } = require("../lib/relay");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-memory-late-test-"));
  let emit;
  const options = relayOptions(root, [], (adapter, config) => {
    emit = config.onEvent;
    adapter.sessionPrompt = async () => ({failed:true, waitError:"synthetic timeout", executionEnded:null});
  });
  const relay = createRelay(options);
  try {
    const session = relay.createSession({ project:root, engine:"grok" });
    await relay.send(session.id, "我的时区是 UTC", { autoCollectArtifacts:false });
    const [user, agent] = session.messages;
    const terminal = (attemptId, stopReason) => emit({
      type:"native_terminal", params:{sessionId:"memory-fixture", attemptId}, outcome:{stopReason, executionEnded:true},
    });
    assert.equal(agent.deliveryState, "unknown");
    terminal("wrong-attempt", "end_turn");
    assert.equal(agent.deliveryState, "unknown");
    assert.equal((await relay.agentMemory.dispatch("GET", api)).revision, 0);
    terminal(agent.id, "end_turn");
    terminal(agent.id, "end_turn");
    assert.equal(agent.deliveryState, "completed");
    const result = await relay.agentMemory.dispatch("GET", api);
    assert.equal(result.revision, 1);
    assert.equal(result.layers.L1[0].pending.source.messageId, user.id);
    await relay.send(session.id, "我的时区是 UTC+1", { autoCollectArtifacts:false });
    const interrupted = session.messages.at(-1);
    terminal(interrupted.id, "interrupted");
    assert.equal(interrupted.deliveryState, "confirmed_ended");
    assert.equal((await relay.agentMemory.dispatch("GET", api)).revision, 1);
  } finally {
    await relay.close();
    fs.rmSync(root, {force:true, recursive:true});
  }
});
