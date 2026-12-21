"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createMemoryVault } = require("../lib/model-sources");
const { pluginCommandName } = require("../lib/commands");
const { plan } = require("../../v05/js/group-address");
const { waitUntil } = require("./helpers");

const definition = {
  name: "editor", displayName: "文字助手", instructions: "PLUGIN_INSTRUCTIONS",
  commands: [
    { name: "polish", description: "润色文案", prompt: "POLISH_TEMPLATE\n/ssh unused\n/plan ignored\n/swarm ignored" },
    { name: "draft", prompt: "DRAFT_TEMPLATE" },
  ],
  mcpServerNames: ["not_authorized"],
};
const privateFields = /PLUGIN_INSTRUCTIONS|POLISH_TEMPLATE|DRAFT_TEMPLATE|not_authorized|pluginCommandHash/;

async function fixture(t, { onInitialize } = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "mh-plugin-slash-"));
  const project = path.join(home, "project");
  await fs.mkdir(project);
  const turns = [];
  let id = 0;
  const relay = createRelay({
    dataDir: path.join(home, "data"), libraryHome: home, artifactTimer: false, schedules: { timer: false },
    projectMenu: { timer: false }, integrationEnv: {}, skillRoots: [], mcpSources: [], modelSourceVault: createMemoryVault(),
    resolveEngines: () => [], nativeHistory: { home }, git: { run: async () => ({ ok: false }) },
    harnessScanner: { peek: () => [], subscribe: () => () => {}, status: () => ({}), async close() {} },
    createCodex: () => ({
      async start() {}, async initialize() { onInitialize?.(); }, async close() { return { exited: true, processExitConfirmed: true }; },
      async threadStart() { return { thread: { id: "thread-" + ++id } }; },
      async threadResume({ threadId }) { return { thread: { id: threadId } }; },
      async runTurn(body) {
        turns.push(body.input[0].text);
        return { status: "completed", text: "done", completed: { status: "completed" } };
      },
    }),
    createGrok: () => ({
      async start() {}, async initialize() { return { agentCapabilities: { loadSession: true } }; },
      async authenticate() {}, async close() { return { exited: true, processExitConfirmed: true }; },
      async sessionNew() { return { sessionId: "acp-" + ++id }; },
      async sessionLoad({ sessionId }) { return { sessionId }; },
      listCommands() { return []; },
      async sessionPrompt(body) {
        turns.push(body.prompt.map(part => part.text).join("\n"));
        return { status: "completed", text: "done", stopReason: "end_turn" };
      },
    }),
  });
  relay.store.state.connections.claude = { id: "claude", enabled: true, protocol: "acp", command: "synthetic" };
  relay.store.state.settings.autoCollectArtifacts = false;
  const server = createAppServer({ relay, port: 0, publicDir: path.join(__dirname, "../public") });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await relay.close();
    await fs.rm(home, { recursive: true, force: true });
  });
  const origin = "http://127.0.0.1:" + server.address().port;
  const api = async (route, body) => {
    const result = await fetch(origin + route, body ? {
      method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body),
    } : { headers: { origin } });
    return { status: result.status, body: await result.json() };
  };
  const finished = async (taskId, status = "completed") => {
    await waitUntil(() => ["completed", "failed"].includes(relay.getTask(taskId).status), 6000);
    const task = relay.getTask(taskId);
    assert.equal(task.status, status, task.error);
    return task;
  };
  const plugin = relay.createCustomPlugin(definition).plugin;
  const session = relay.createSession({ project, engine: "codex" });
  return { relay, api, plugin, session, turns, finished, home, project };
}

test("plugin names are exact leading tokens, not quotes, paths or nested commands", () => {
  assert.equal(pluginCommandName("／Polish hello"), "polish");
  assert.equal(pluginCommandName("@A @B\n/polish hello", true), "polish");
  for (const text of ["@A /polish", "    /polish", "\t/polish", "> /polish", "`/polish`", "~~~\n/polish", "/polish.txt", "/polish/file", "example\n/polish"]) {
    assert.equal(pluginCommandName(text), "");
  }
  assert.equal(pluginCommandName("/draft /polish"), "draft");
});

test("catalog returns only metadata, excludes disabled and reserved names, and fails closed on ambiguous aliases", async t => {
  const { relay, api, plugin, session, turns } = await fixture(t);
  relay.createCustomPlugin({ name: "reserved", commands: ["Help", "approvals", "exit", "swarm", "compact"].map(name => ({ name })) });
  relay.createCustomPlugin({ name: "off", enabled: false, commands: [{ name: "invisible" }] });
  for (const engine of ["codex", "group", "claude", "pi"]) {
    const result = await api("/api/commands?engine=" + engine);
    assert.equal(result.status, 200);
    const entries = result.body.commands.filter(c => c.source === "custom-plugin");
    assert.deepEqual(entries.map(c => c.name), ["polish", "draft"]);
    assert.equal(entries[0].pluginId, plugin.id);
    assert.equal(entries[0].pluginName, "文字助手");
    assert.equal(entries[0].description, "润色文案");
    assert.equal(entries[0].execution, "prompt-plugin");
    assert.equal(entries[0].enabled, true);
    assert.doesNotMatch(JSON.stringify(result.body), privateFields);
  }
  relay.previewAcpCommands = () => [{ name: "Polish" }];
  const acp = relay.listNativeCommands({ engine: "claude" }).commands;
  assert.ok(acp.some(c => c.name === "Polish" && c.kind === "native"));
  assert.ok(!acp.some(c => c.name === "polish" && c.source === "custom-plugin"));
  assert.throws(() => relay.resolvePluginCommand(session, "claude", "/polish"), { code: "PLUGIN_COMMAND_CONFLICT" });
  relay.createCustomPlugin({ name: "second", commands: [{ name: "POLISH", prompt: "conflicting" }] });
  const result = await api("/api/commands?engine=codex");
  assert.equal(result.body.commands.find(c => c.name === "polish").enabled, false);
  const conflict = await api("/api/sessions/" + session.id + "/tasks", { text: "/polish 文章" });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, "PLUGIN_COMMAND_AMBIGUOUS");
  assert.equal(turns.length, 0);
  assert.equal(session.messages.length, 0);
});

test("HTTP submission dispatches only the selected template and keeps history and queue public input unchanged", async t => {
  const { relay, api, session, turns, finished } = await fixture(t);
  const text = "/PoLiSh 文案 $& 和 $1 /draft";
  const body = {
    text, clientRequestId: "plugin-request", engine: "codex", model: null, effort: null, executionMode: "project",
    expectedBindingSwitchSeq: 0, collaborationMode: "default", attachments: [], references: [],
    skillNames: [], mcpServerNames: [], keepDraft: false,
  };
  const result = await api("/api/sessions/" + session.id + "/tasks", body);
  assert.equal(result.status, 202);
  assert.doesNotMatch(JSON.stringify(result.body), privateFields);
  const task = await finished(result.body.task.id);
  assert.equal(task.input.text, text);
  assert.equal(session.messages.find(m => m.role === "user").text, text);
  assert.doesNotMatch(JSON.stringify([task, session.messages]), privateFields);
  assert.match(turns[0], /PLUGIN_INSTRUCTIONS/);
  assert.match(turns[0], /POLISH_TEMPLATE/);
  assert.ok(turns[0].includes(text));
  assert.doesNotMatch(turns[0], /DRAFT_TEMPLATE|not_authorized|计划模式要求|本轮关联 SSH 目标主机/);
  assert.doesNotMatch(JSON.stringify(relay.store.state.tasks), /POLISH_TEMPLATE|PLUGIN_INSTRUCTIONS/);
});

test("literalBody preserves inline plan text and SSH selection while suppressing only plugin parsing", async t => {
  const { api, session, turns, finished } = await fixture(t);
  const saved = await api("/api/ssh/hosts/save", { alias: "fixture", host: "fixture.example", user: "worker" });
  assert.equal(saved.status, 200);
  const route = "/api/sessions/" + session.id + "/tasks";
  const body = {
    text: "/draft literal /ssh fixture", engine: "codex", collaborationMode: "plan",
    literalBody: true, clientRequestId: "literal-task",
  };
  const result = await api(route, body);
  assert.equal(result.status, 202);
  await finished(result.body.task.id);
  assert.equal((await api(route, body)).body.task.id, result.body.task.id);
  assert.equal((await api(route, { ...body, literalBody: false })).status, 409);
  assert.equal(turns.length, 1);
  assert.match(turns[0], /\/draft literal/);
  assert.match(turns[0], /计划模式要求/);
  assert.match(turns[0], /worker@fixture\.example/);
  assert.doesNotMatch(turns[0], privateFields);
});

test("a plugin also selected by its resource token only contributes the active template once", async t => {
  const { relay, plugin, session, turns, finished } = await fixture(t);
  const task = relay.enqueueTask({ sessionId: session.id, text: "/draft", skillNames: ["mhcap_plg_" + plugin.id] });
  await finished(task.id);
  assert.equal(turns[0].split("DRAFT_TEMPLATE").length, 2);
  assert.equal(turns[0].split("PLUGIN_INSTRUCTIONS").length, 2);
  assert.doesNotMatch(turns[0], /POLISH_TEMPLATE|not_authorized/);
});

test("a manifest disabled during engine preparation never reaches the adapter", async t => {
  const { relay, plugin, session, turns, finished } = await fixture(t, {
    onInitialize: () => relay.updateCustomPlugin(plugin.id, { enabled: false }),
  });
  const task = relay.enqueueTask({ sessionId: session.id, text: "/draft hello" });
  const failed = await finished(task.id, "failed");
  assert.equal(failed.errorCode, "PLUGIN_COMMAND_CHANGED");
  assert.equal(turns.length, 0);
  assert.doesNotMatch(JSON.stringify(session.messages), privateFields);
});

test("queued edits can change arguments without silently switching the bound plugin command", async t => {
  const { relay, session, turns, finished } = await fixture(t);
  const task = relay.enqueueTask({ sessionId: session.id, text: "/draft first" });
  assert.throws(() => relay.editQueuedTask(task.id, { text: "/polish second" }), { code: "PLUGIN_COMMAND_CHANGED" });
  assert.equal(relay.getTask(task.id).input.text, "/draft first");
  relay.editQueuedTask(task.id, { text: "/draft third" });
  await finished(task.id);
  assert.match(turns[0], /\/draft third/);
  assert.match(turns[0], /DRAFT_TEMPLATE/);
  assert.doesNotMatch(turns[0], /POLISH_TEMPLATE/);
});

test("group broadcast and addressed lanes inject the command from each member's submitted text only", async t => {
  const { relay, project, turns, finished } = await fixture(t);
  const space = relay.createSpace({ name: "插件组", mode: "free", folders: [project], members: [
    { name: "A", engine: "codex", executionMode: "project", brief: "/draft this is a brief" },
    { name: "B", engine: "claude", executionMode: "project" },
  ] }).space;
  const session = relay.createSession({ project, engine: "codex", spaceId: space.id });
  const all = relay.enqueueTask({ sessionId: session.id, text: "@全体成员 /polish all", groupBroadcast: true });
  for (const id of all.groupTaskIds) await finished(id);
  assert.equal(turns.length, 2);
  for (const text of turns) {
    assert.match(text, /POLISH_TEMPLATE/);
    assert.doesNotMatch(text, /DRAFT_TEMPLATE/);
    assert.doesNotMatch(text, /^\s*[/／]/);
  }
  const text = "@A /draft sample\n@B /polish sample";
  const memberId = space.members[0].id;
  const split = plan(space, text, memberId);
  assert.equal(split.split, true);
  const result = relay.enqueueTask({ sessionId: session.id, memberId, groupDefaultMemberId: memberId, text, groupMembers: split.addresses });
  for (const id of result.groupTaskIds) await finished(id);
  assert.equal(turns.length, 4);
  assert.equal(turns.slice(2).filter(value => value.includes("DRAFT_TEMPLATE")).length, 1);
  assert.equal(turns.slice(2).filter(value => value.includes("POLISH_TEMPLATE")).length, 1);
  const literal = {
    sessionId: session.id, text: "@全体成员 /draft literal", groupBroadcast: true,
    literalBody: true, clientRequestId: "group-literal",
  };
  const accepted = relay.enqueueTask(literal);
  for (const id of accepted.groupTaskIds) await finished(id);
  assert.equal(relay.enqueueTask(literal).id, accepted.id);
  assert.throws(() => relay.enqueueTask({ ...literal, literalBody: false }), { statusCode: 409 });
  assert.equal(turns.length, 6);
  for (const value of turns.slice(4)) assert.doesNotMatch(value, privateFields);
});

test("a queued binding cannot silently switch plugins, pick up a changed file, or activate a newly installed command", async t => {
  const { relay, home, plugin, session, turns, finished } = await fixture(t);
  const queue = text => relay.enqueueTask({ sessionId: session.id, text });
  const accepted = queue("/polish one");
  relay.updateCustomPlugin(plugin.id, { enabled: false });
  assert.equal((await finished(accepted.id, "failed")).errorCode, "PLUGIN_COMMAND_CHANGED");
  const file = path.join(home, "SKILL.md");
  await fs.writeFile(file, "old plugin body");
  relay.updateCustomPlugin(plugin.id, { enabled: true, localDir: home });
  const changed = queue("/polish two");
  require("node:fs").writeFileSync(file, "new plugin body");
  assert.equal((await finished(changed.id, "failed")).errorCode, "PLUGIN_COMMAND_CHANGED");
  assert.equal(turns.length, 0);
  const plain = queue("/later example");
  relay.createCustomPlugin({ name: "late", commands: [{ name: "later", prompt: "NEVER_AUTO_RUN" }] });
  await finished(plain.id);
  assert.doesNotMatch(turns[0], /NEVER_AUTO_RUN/);
});

test("direct steer keeps the original message and adds the template once, including after receipt replay", async t => {
  const { relay, session, plugin, api } = await fixture(t);
  const payloads = [];
  session.busy = true;
  relay.jobs.set(session.id, {
    sessionId: session.id, engine: "codex", protocol: "codex", nativeId: "thread", turnId: "turn",
    consumeEvents: true, pendingApprovals: new Map(),
    adapter: { canSteer: true, async turnSteer(body) { payloads.push(body.input[0].text); return { turnId: body.expectedTurnId }; } },
  });
  try {
    const request = { text: "/draft hello", expectedTurnId: "turn", clientRequestId: "plugin-steer", collaborationMode: "default" };
    const route = "/api/sessions/" + session.id + "/steer";
    const literal = { ...request, literalBody: true, clientRequestId: "literal-steer" };
    assert.equal((await api(route, literal)).status, 200);
    assert.equal((await api(route, literal)).status, 200);
    assert.equal((await api(route, { ...literal, literalBody: false })).status, 409);
    assert.equal(payloads.length, 1);
    assert.doesNotMatch(payloads[0], privateFields);
    const response = await api(route, request);
    assert.equal(response.status, 200);
    assert.doesNotMatch(JSON.stringify(response.body), privateFields);
    relay.updateCustomPlugin(plugin.id, { enabled: false });
    assert.equal((await api(route, request)).status, 200);
    assert.equal(payloads.length, 2);
    assert.match(payloads[1], /DRAFT_TEMPLATE/);
    assert.doesNotMatch(payloads[1], /POLISH_TEMPLATE/);
    assert.equal(session.messages.find(m => m.role === "user").text, request.text);
  } finally {
    relay.jobs.delete(session.id);
    session.busy = false;
  }
});

test("queued steer rechecks its command after disable and never converts literal text into a command", async t => {
  const { relay, session, plugin } = await fixture(t);
  const payloads = [];
  session.busy = true;
  relay.jobs.set(session.id, {
    sessionId: session.id, engine: "codex", protocol: "codex", nativeId: "thread", turnId: "queued-turn",
    consumeEvents: true, pendingApprovals: new Map(),
    adapter: { canSteer: true, async turnSteer(body) { payloads.push(body.input[0].text); return { turnId: body.expectedTurnId }; } },
  });
  try {
    const queue = literalBody => relay.enqueueTask({ sessionId: session.id, text: "/draft hello", literalBody });
    const steer = task => relay.steerQueuedTask(task.id, { expectedTurnId: "queued-turn", clientRequestId: "steer-" + task.id });
    const literal = queue(true);
    await steer(literal);
    await steer(literal);
    assert.equal(payloads.length, 1);
    assert.doesNotMatch(payloads[0], privateFields);
    const active = queue(false);
    await steer(active);
    assert.match(payloads[1], /DRAFT_TEMPLATE/);
    const stale = queue(false);
    relay.updateCustomPlugin(plugin.id, { enabled: false });
    await assert.rejects(steer(stale), { deliveryState: "rejected", code: "PLUGIN_COMMAND_CHANGED" });
    assert.equal(relay.getTask(stale.id).status, "queued");
    assert.equal(payloads.length, 2);
    await relay.cancelTask(stale.id);
  } finally {
    relay.jobs.delete(session.id);
    session.busy = false;
  }
});
