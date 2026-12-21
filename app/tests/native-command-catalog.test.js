"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { attachNativeCommands, NATIVE_COMMAND, extractPromptDirective } = require("../lib/native-commands");
const { NATIVE_EXECUTION_BINDING } = require("../lib/connection-binding");
const { maskSlashCode } = require("../lib/commands");

function fixture() {
  const session = { id: "s", engine: "example", project: "C:/example", nativeId: "n", messages: [], executionMode: "read-only" };
  const relay = {
    store: { state: { connections: { example: {} } } }, runtimes: new Map(), getSession: () => session, getJob: () => null,
    _protocol: () => "acp", _engineAllowed: () => true, nativeExecutionBinding: () => relay.binding, binding: "first",
    previewAcpCommands: () => [{ name: "preview" }],
    send: async (_, text, options) => {
      relay.sent = { text, options };
      session.messages.push({ id: "m", role: "agent", engine: options.engine, nativeCommand: options[NATIVE_COMMAND].name, status: "completed" });
      return session;
    }
  };
  attachNativeCommands(relay);
  const catalog = () => relay.listNativeCommands({ engine: "example", sessionId: "s" });
  return { relay, session, catalog };
}

test("project previews cannot execute; cached commands retain exact identity and native/local name collisions", async () => {
  const { relay, session, catalog } = fixture();
  const preview = catalog().commands.find(c => c.name === "preview");
  assert.equal(preview.previewOnly, true);
  assert.equal(preview.enabled, false);
  const request = (command, argument) => relay.executeNativeCommand("s", { engine: "example", command, argument, expectedBinding: catalog().binding, expectedCatalogIdentity: catalog().identity });
  await assert.rejects(request("preview"), { code: "COMMAND_UNSUPPORTED" });
  relay.observeNativeCommands(session, "example", "n", [{ name: "help", input: { hint: "topic" } }]);
  assert.deepEqual(catalog().commands.filter(c => c.name === "help").map(c => c.kind), ["local", "native"]);
  const native = catalog().commands.find(c => c.advertised);
  assert.equal(native.argumentHint, "topic");
  assert.equal(native.runtimeVerified, false);
  await assert.rejects(request("help", "one\ntwo"), { code: "COMMAND_INVALID" });
  await request("help", "topic");
  assert.equal(relay.sent.text, "/help topic");
  assert.equal(relay.sent.options[NATIVE_COMMAND].argument, "topic");
  const oldIdentity = catalog().identity;
  relay.binding = "new account";
  assert.equal(catalog().commands.some(c => c.advertised && c.name === "help"), false);
  relay.observeNativeCommands(session, "example", "n", [{ name: "help" }]);
  await assert.rejects(relay.executeNativeCommand("s", { engine: "example", command: "help", expectedBinding: catalog().binding,
    expectedCatalogIdentity: oldIdentity }), { code: "COMMAND_BINDING_CHANGED" });
});

test("an explicit empty current declaration overrides cache; disabled connections never expose cached commands", () => {
  const { relay, session, catalog } = fixture();
  relay.observeNativeCommands(session, "example", "n", [{ name: "stale" }]);
  relay.runtimes.set("s", { engine: "example", nativeId: "n", project: session.project, executionMode: "read-only",
    nativeBindingHash: "first", adapter: { listCommands: () => [] } });
  assert.equal(catalog().commands.some(c => c.advertised), false);
  relay.store.state.connections.example.enabled = false;
  assert.equal(catalog().commands.some(c => c.advertised), false);
});

test("24 core names are discoverable without dispatch and disabled commands report their actual limits", async () => {
  const { relay, session } = fixture();
  const expected = "help clear new compact status model effort permissions stop diff rename resume copy review fork plan goal swarm ssh skills mcp plugins team team-new".split(" ").sort();
  relay._protocol = engine => ({ codex: "codex", pi: "pi-sdk" })[engine] || "acp";
  relay.previewAcpCommands = () => ["goal", "review", "plan", "swarm"].map(name => ({ name }));
  const before = structuredClone(session);
  for (const engine of ["codex", "claude", "pi", "antigravity", "group"]) {
    const catalog = relay.listNativeCommands({ engine });
    assert.equal(catalog.binding, null);
    assert.deepEqual(catalog.commands.map(c => c.name).sort(), expected, engine);
    const row = name => catalog.commands.find(c => c.name === name);
    for (const item of catalog.commands) {
      if (item.kind === "local") assert.equal(item.execution, "client");
      if (!item.enabled) assert.ok(item.reason, item.name);
    }
    assert.equal(row("compact").enabled, false);
    assert.equal(row("compact").fallbackAction, null);
    assert.equal(row("fork").enabled, false);
    assert.equal(row("goal").execution, "prompt-goal");
    assert.equal(row("goal").promptPassthrough, true);
    assert.equal(row("plan").execution, "prompt-plan");
    assert.equal(row("plan").runtimeVerified, false);
    assert.equal(row("review").execution, "prompt-review");
    assert.equal(row("swarm").enabled, ["group", "antigravity"].includes(engine));
    assert.equal(row("swarm").allowMidPrompt, false);
  }
  await assert.rejects(relay.executeNativeCommand("s", { engine: "group", command: "compact" }), { code: "COMMAND_ENGINE_INVALID" });
  assert.deepEqual(session, before);
  assert.equal(relay.sent, undefined);
});

test("Codex goal only falls back to a prompt on an eligible first turn", async () => {
  const { relay, session } = fixture();
  session.engine = "codex";
  relay._protocol = () => "codex";
  const catalog = () => relay.listNativeCommands({ engine: "codex", sessionId: session.id });
  const goal = () => catalog().commands.find(c => c.name === "goal");
  session.nativeId = null;
  assert.equal(goal().promptPassthrough, true);
  relay.noModelCalls = true;
  assert.equal(goal().promptPassthrough, false);
  relay.noModelCalls = false;
  relay.store.state.connections.codex = { enabled: false };
  assert.equal(goal().promptPassthrough, false);
  relay.store.state.connections.codex.enabled = true;
  session.nativeId = "thread";
  assert.equal(goal().execution, "native-rpc");
  assert.equal(goal().enabled, true);
  session.steerDelivery = { state: "unknown" };
  assert.equal(goal().enabled, false);
  assert.equal(goal().promptPassthrough, false);
  await assert.rejects(relay.executeNativeCommand("s", { engine: "codex", command: "goal",
    expectedBinding: catalog().binding, expectedCatalogIdentity: catalog().identity }), { code: "COMMAND_BUSY" });
  session.steerDelivery = null;
  relay.noteNativeCommandUnsupported(session, "codex", catalog().binding, "goal");
  assert.equal(goal().enabled, false);
  assert.equal(goal().promptPassthrough, false);
  assert.equal(relay.sent, undefined);
});

test("native requests pin the physical owner and entry point, reject reassignment and honor optional compact identity", async () => {
  const { relay, session } = fixture();
  relay._protocol = () => "codex";
  Object.assign(session, { engine: "codex", memberId: "selected", parentSessionId: "p", spaceId: "space",
    groupLane: { parentSessionId: "p", memberId: "owner" } });
  const parent = { id: "p", project: session.project, spaceId: "space", groupLanes: { owner: session.id } };
  relay.store.state.sessions = { p: parent, s: session };
  relay.store.state.spaces = { space: { members: [{ id: "owner", engine: "codex" }] } };
  const catalog = () => relay.listNativeCommands({ engine: "codex", sessionId: session.id });
  const request = { engine: "codex", command: "compact", expectedBinding: catalog().binding };
  await assert.rejects(relay.executeNativeCommand("s", { ...request, expectedCatalogIdentity: "old" }), { code: "COMMAND_BINDING_CHANGED" });
  parent.groupLanes.owner = "other";
  assert.equal(catalog().commands.find(c => c.name === "compact").enabled, false);
  await assert.rejects(relay.executeNativeCommand("s", request), { code: "COMMAND_BINDING_CHANGED" });
  assert.equal(relay.sent, undefined);
  parent.groupLanes.owner = session.id;
  await relay.executeNativeCommand("s", request);
  assert.equal(relay.sent.options.memberId, "owner");
  assert.equal(relay.sent.options[NATIVE_EXECUTION_BINDING], "first");
  assert.equal(relay.sent.options.keepDraft, true);
  assert.deepEqual(relay.sent.options.attachments, []);
  const guard = () => relay.assertNativeCommandOwner(session, relay.sent.options[NATIVE_COMMAND]);
  assert.doesNotThrow(guard);
  const expectedCatalogIdentity = catalog().identity;
  relay.store.state.spaces.space.revision = 2;
  assert.throws(guard, { code: "COMMAND_BINDING_CHANGED" });
  await assert.rejects(relay.executeNativeCommand("s", { ...request, expectedCatalogIdentity }), { code: "COMMAND_BINDING_CHANGED" });
});

async function isolatedRelay(t, adapters) {
  const fs = require("node:fs/promises");
  const path = require("node:path");
  const home = await fs.mkdtemp(path.join(require("node:os").tmpdir(), "mh-cmd-entry-"));
  const relay = require("../lib/relay").createRelay({
    dataDir: path.join(home, "data"), libraryHome: home, skillRoots: [], mcpSources: [], integrationEnv: {},
    resolveEngines: () => [], nativeHistory: { home, roots: {} }, artifactTimer: false,
    projectMenu: { timer: false }, schedules: { timer: false }, ...adapters,
  });
  t.after(async () => { await relay.close(); await fs.rm(home, { recursive: true, force: true }); });
  return { home, relay };
}

test("an entry point changed during command preparation never starts the replacement adapter", async t => {
  let starts = 0;
  const { home, relay } = await isolatedRelay(t, { createCodex() { starts++; throw Error("must not start"); } });
  const session = relay.createSession({ engine: "codex", project: home });
  session.nativeId = "old-thread";
  session.nativeIds = { codex: session.nativeId };
  session.draft = "preserve";
  const catalog = relay.listNativeCommands({ engine: "codex", sessionId: session.id });
  relay.healLegacyNativeHistoryBinding = async () => {
    await Promise.resolve();
    relay.store.state.connections.codex = { ...relay.store.state.connections.codex, identityRevision: 2 };
  };
  await assert.rejects(relay.executeNativeCommand(session.id, {
    engine: "codex", command: "compact", expectedBinding: catalog.binding,
  }), { code: "NATIVE_BINDING_CHANGED" });
  assert.equal(starts, 0);
  assert.equal(session.messages.length, 0);
  assert.equal(session.draft, "preserve");
});

test("a legacy parent reassigned during native preparation cannot dispatch against the prior owner", async t => {
  let starts = 0;
  const { home, relay } = await isolatedRelay(t, { createCodex() { starts++; throw Error("must not start"); } });
  const space = relay.createSpace({ name: "owners", mode: "mention", folders: [home],
    members: ["A", "B"].map(name => ({ name, engine: "codex", executionMode: "project" })) }).space;
  const [owner, sibling] = space.members;
  const session = relay.createSession({ engine: "codex", project: home, spaceId: space.id, memberId: owner.id });
  session.nativeId = "original";
  session.nativeIds = { codex: session.nativeId };
  session.groupParentMemberId = owner.id;
  const catalog = relay.listNativeCommands({ engine: "codex", sessionId: session.id });
  relay.healLegacyNativeHistoryBinding = async () => {
    await Promise.resolve();
    session.groupParentMemberId = sibling.id;
  };
  await assert.rejects(relay.executeNativeCommand(session.id, {
    engine: "codex", command: "compact", expectedBinding: catalog.binding,
  }), { code: "COMMAND_BINDING_CHANGED" });
  assert.equal(starts, 0);
  assert.equal(session.messages.length, 0);
});

test("ACP compact invalidates prior context receipts once, only after a successful terminal", async t => {
  const { GrokAcpAdapter } = require("../../probes/adapters/grok-acp");
  const prompts = [];
  let stopReason = "end_turn";
  const { home, relay } = await isolatedRelay(t, {
    createGrok(options) {
      const adapter = new GrokAcpAdapter({ ...options, fake: true });
      adapter.start = async () => {};
      adapter.initialize = async () => (adapter.initializeResult = { agentCapabilities: { loadSession: true } });
      adapter.authenticate = async () => ({});
      adapter.close = async () => ({ exited: true, processExitConfirmed: true });
      adapter.client = { async request(method, params) {
        if (method === "session/new" || method === "session/load") {
          adapter._record({ type: "notification", method: "session/update", params: {
            sessionId: "acp", update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact" }, { name: "review" }] },
          } });
          return { sessionId: "acp" };
        }
        assert.equal(method, "session/prompt");
        prompts.push(params.prompt[0].text);
        return { stopReason };
      } };
      return adapter;
    },
  });
  const session = relay.createSession({ engine: "grok", project: home });
  await relay.send(session.id, "initial", { autoCollectArtifacts: false });
  const execute = command => {
    const catalog = relay.listNativeCommands({ engine: "grok", sessionId: session.id });
    return relay.executeNativeCommand(session.id, { engine: "grok", command,
      expectedBinding: catalog.binding, expectedCatalogIdentity: catalog.identity });
  };
  assert.equal((await execute("review")).command.status, "completed");
  assert.equal(session.nativeCompactSeq || 0, 0);
  assert.equal((await execute("compact")).command.status, "completed");
  assert.equal(session.nativeCompactSeq, 1);
  stopReason = "cancelled";
  assert.equal((await execute("compact")).command.status, "interrupted");
  assert.equal(session.nativeCompactSeq, 1);
  assert.deepEqual(prompts.slice(1), ["/review", "/compact", "/compact"]);
});

test("directives respect Markdown boundaries, mixed prefixes and explicit plan selection", () => {
  const quoted = "> /goal quote\n    /review indented\n``data ` /ssh fake``\r\n````js\n/plan text\n```\n/goal nested\n";
  assert.equal(extractPromptDirective(quoted), null);
  assert.equal(maskSlashCode(quoted).length, quoted.length);
  assert.doesNotMatch(maskSlashCode(quoted), /fake|nested|text/);
  const text = quoted + "````\n/ssh web @甲 ＠乙 ／goal 检查\n@全体成员 /review 路由\n/plan 更新";
  const directives = extractPromptDirective(text, { collaborationMode: "plan" });
  assert.deepEqual(directives.kinds, ["plan", "goal", "review"]);
  assert.match(directives.promptSuffix, /检查/);
  assert.doesNotMatch(directives.promptSuffix, /nested|quote|indented/);
  assert.deepEqual(extractPromptDirective("@全体成员 /ssh user@host:2222 /review 日志").kinds, ["review"]);
  assert.equal(extractPromptDirective("~~~sh\n/plan outside"), null);
  assert.equal(extractPromptDirective("/compact\n/review/file\n/goal.json"), null);
});
