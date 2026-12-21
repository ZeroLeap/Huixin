"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { GrokAcpAdapter } = require("../../probes/adapters/grok-acp");
const { JsonRpcStdioClient } = require("../../probes/lib/jsonrpc-stdio");
const { createRelay } = require("../lib/relay");

function notify(adapter, sessionId, availableCommands) {
  adapter._record({ type: "notification", method: "session/update", params: {
    sessionId, update: { sessionUpdate: "available_commands_update", availableCommands },
  } });
}
const commands = [{ name: "review:code", description: "Review source", input: { hint: "scope" } }];

test("large ACP directories keep late namespaced commands from the wire through reload and dispatch", async () => {
  const { attachNativeCommands } = require("../lib/native-commands");
  const { ACP_COMMAND_LIMIT } = require("../../probes/lib/acp-command-names");
  const adapter = new GrokAcpAdapter({ fake: true });
  adapter.sessionId = "directory";
  const session = { id: "s", engine: "test-acp", project: __dirname, nativeId: "directory", executionMode: "read-only", messages: [] };
  const relay = { store: { state: {} }, getSession: () => session, runtimes: new Map(), getJob: () => null,
    _protocol: () => "acp", _engineAllowed: () => true };
  attachNativeCommands(relay);
  const directory = () => relay.listNativeCommands({ engine: session.engine, sessionId: session.id });
  const entries = Array.from({ length: 135 }, (_, i) => ({ name: "skill-" + i }));
  const tail = { name: "docs.lookup", description: "Search docs" };
  const wire = [...entries, null, { name: "../invalid" }, entries[0], tail];
  notify(adapter, session.nativeId, wire);
  relay.observeNativeCommands(session, session.engine, session.nativeId, adapter.listCommands(session.nativeId));
  session.nativeCommandCatalog = JSON.parse(JSON.stringify(session.nativeCommandCatalog));
  const catalog = directory();
  assert.equal(catalog.commandLimitReached, false);
  assert.equal(catalog.commands.filter(c => c.advertised).length, entries.length + 1);
  assert.ok(catalog.commands.some(c => c.name === tail.name && c.enabled));
  relay.send = async (id, text) => {
    assert.equal(text, "/docs.lookup query");
    session.messages.push({ role: "agent", engine: session.engine, nativeCommand: tail.name, status: "completed" });
    return session;
  };
  await relay.executeNativeCommand(session.id, { engine: session.engine, command: tail.name, argument: "query",
    expectedBinding: catalog.binding, expectedCatalogIdentity: catalog.identity });

  notify(adapter, session.nativeId, [...Array.from({ length: ACP_COMMAND_LIMIT + 25 }, (_, i) => ({ name: "cmd-" + i })), { name: "swarm" }]);
  relay.observeNativeCommands(session, session.engine, session.nativeId, adapter.listCommands(session.nativeId));
  const full = directory();
  assert.equal(full.commandLimitReached, true);
  assert.equal(full.commands.filter(c => c.advertised).length, ACP_COMMAND_LIMIT);
  assert.ok(full.commands.some(c => c.name === "swarm" && c.enabled));
  assert.ok(!full.commands.some(c => c.name === tail.name));
});

test("ACP commands bind even when advertised before new/load replies, and disappear on revocation", async () => {
  const adapter = new GrokAcpAdapter({ fake: true });
  const calls = [];
  adapter.initializeResult = { agentCapabilities: { loadSession: true } };
  adapter.client = { async request(method, params) {
    if (method === "session/new") {
      notify(adapter, "A", commands);
      notify(adapter, "foreign", [{ name: "wrong" }]);
      return { sessionId: "A" };
    }
    if (method === "session/load") return {};
    calls.push(params);
    return { stopReason: "end_turn" };
  } };
  await adapter.sessionNew({ cwd: __dirname });
  assert.deepEqual(adapter.listCommands("A"), commands);
  assert.equal(adapter.listCommands("foreign"), null);
  await assert.rejects(adapter.executeCommand({ name: "wrong", nativeId: "A" }), { code: "COMMAND_UNSUPPORTED" });
  await assert.rejects(adapter.executeCommand({ name: "review:code", nativeId: "A", argument: "x\ny" }), { code: "COMMAND_INVALID" });
  await adapter.executeCommand({ name: "review:code", nativeId: "A", argument: "changed files" });
  assert.deepEqual(calls[0], { sessionId: "A", prompt: [{ type: "text", text: "/review:code changed files" }] });
  notify(adapter, "A", []);
  await assert.rejects(adapter.executeCommand({ name: "review:code", nativeId: "A" }), { code: "COMMAND_UNSUPPORTED" });
  await adapter.sessionLoad({ sessionId: "B", cwd: __dirname });
  assert.equal(adapter.listCommands("B"), null);
  assert.equal(adapter.listCommands("A"), null);
  assert.equal(calls.length, 1);
});

test("Antigravity project preview reuses existing metadata discovery and grants no command execution", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-agy-preview-"));
  const calls = [];
  const relay = createRelay({ dataDir: path.join(root, "data"), resolveEngines: () => [],
    libraryHome: root, integrationEnv: {}, skillRoots: [], mcpSources: [], nativeHistory: { home: root, roots: {} },
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    createGrok(options) {
      calls.push(["create", options.metadataOnly]);
      const adapter = new GrokAcpAdapter({ ...options, fake: true });
      adapter.start = async () => {};
      adapter.initialize = async () => (adapter.initializeResult = { agentCapabilities: {} });
      adapter.close = async () => ({ exited: true, processExitConfirmed: true });
      adapter.client = { async request(method) {
        calls.push(method);
        assert.equal(method, "session/new");
        setImmediate(() => notify(adapter, "temporary", commands));
        return { sessionId: "temporary" };
      } };
      return adapter;
    } });
  t.after(async () => { await relay.close(); await fs.rm(root, { force: true, recursive: true }); });
  relay.store.state.connections.antigravity = { id: "antigravity", command: "synthetic-agy", protocol: "acp", enabled: true };
  await relay.registry.models("antigravity", { project: root });
  const listing = project => relay.listNativeCommands({ engine: "antigravity", project }).commands.find(c => c.advertised);
  const row = listing(root);
  assert.equal(row.name, "review:code");
  assert.equal(row.runtimeVerified, false);
  assert.equal(row.previewOnly, true);
  assert.equal(row.enabled, false);
  assert.equal(row.supported, false);
  assert.equal(listing(path.join(root, "another")), undefined);
  relay.store.state.connections.antigravity.accountConnectionId = "changed-account";
  assert.equal(listing(root), undefined);
  assert.deepEqual(calls, [["create", true], "session/new"]);
});

test("Relay routes advertised ACP commands through the bound session and preserves output for handoff", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-acp-command-"));
  let adapter;
  const prompts = [];
  const relay = createRelay({ dataDir: path.join(root, "data"), noModelCalls: false, resolveEngines: () => [],
    libraryHome: root, integrationEnv: {}, skillRoots: [], mcpSources: [], nativeHistory: { home: root, roots: {} },
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    createGrok(options) {
      adapter = new GrokAcpAdapter({ ...options, fake: true });
      adapter.start = async () => {};
      adapter.initialize = async () => (adapter.initializeResult = { agentCapabilities: { loadSession: true } });
      adapter.authenticate = async () => ({});
      adapter.close = async () => ({ exited: true, processExitConfirmed: true });
      adapter.client = { async request(method, params) {
        if (method === "session/new" || method === "session/load") {
          notify(adapter, "native", commands);
          return { sessionId: "native" };
        }
        assert.equal(method, "session/prompt");
        prompts.push(params.prompt);
        adapter._record({ type: "notification", method: "session/update", params: {
          sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "result" } },
        } });
        return { stopReason: "end_turn" };
      } };
      return adapter;
    } });
  t.after(async () => { await relay.close(); await fs.rm(root, { force: true, recursive: true }); });
  const session = relay.createSession({ engine: "grok", project: root });
  await relay.send(session.id, "initial", { autoCollectArtifacts: false });
  const directory = () => relay.listNativeCommands({ engine: "grok", sessionId: session.id });
  assert.deepEqual(session.nativeCommandCatalog.grok.commands.map(c => c.name), ["review:code"]);
  assert.ok(directory().commands.find(c => c.name === "review:code").runtimeVerified);
  const observed = directory();
  const request = { engine: "grok", command: "review:code", argument: "scope", expectedBinding: observed.binding };
  await assert.rejects(relay.executeNativeCommand(session.id, { ...request, expectedCatalogIdentity: "replaced-connection" }),
    { code: "COMMAND_BINDING_CHANGED" });
  const result = await relay.executeNativeCommand(session.id, { ...request, expectedCatalogIdentity: observed.identity });
  assert.equal(result.command.status, "completed");
  assert.deepEqual(prompts.at(-1), [{ type: "text", text: "/review:code scope" }]);
  assert.equal(session.messages.at(-1).text, "result");
  assert.equal(session.messages.at(-1).kind, "native_workflow");
  const wire = new JsonRpcStdioClient({ fake: true });
  adapter.client = wire;
  const run = () => relay.executeNativeCommand(session.id, { ...request, expectedCatalogIdentity: observed.identity });
  assert.equal((await run()).command.status, "failed");
  assert.equal(session.messages.at(-1).deliveryState, "not_delivered");
  assert.equal(session.messages.at(-1).nativeRun, undefined);
  let capture;
  const sent = new Promise(resolve => { capture = resolve; });
  wire.proc = { stdin: { writable: true, write(line) { capture(JSON.parse(line)); } } };
  const active = run();
  const rpc = await sent;
  const reply = session.messages.at(-1);
  assert.equal(rpc.method, "session/prompt");
  assert.equal(reply.status, "streaming");
  assert.equal(reply.deliveryState, "accepted");
  assert.equal(reply.text, "");
  assert.equal(reply.nativeRun.attemptId, reply.id);
  wire._onLine(JSON.stringify({ id: rpc.id, result: { stopReason: "end_turn" } }));
  assert.equal((await active).command.status, "completed");
  notify(adapter, "foreign", []);
  assert.ok(directory().commands.some(c => c.name === "review:code"));
  notify(adapter, "native", []);
  assert.equal(directory().commands.some(c => c.name === "review:code"), false);
  assert.deepEqual(session.nativeCommandCatalog.grok.commands, []);
});

test("Antigravity routes a first-turn Swarm task after live advertisement and never sends a revoked command", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-swarm-"));
  const prompts = [];
  const sessions = [];
  let advertised = [...Array.from({ length: 125 }, (_, i) => ({ name: "skill-" + i })), { name: "swarm" }];
  let adapter;
  const relay = createRelay({ dataDir: path.join(root, "data"), resolveEngines: () => [],
    libraryHome: root, integrationEnv: {}, skillRoots: [], mcpSources: [], nativeHistory: { home: root, roots: {} },
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    createGrok(options) {
      adapter = new GrokAcpAdapter({ ...options, fake: true });
      adapter.antigravityTransport = "native-acp";
      adapter.start = async () => {};
      adapter.close = async () => ({ exited: true, processExitConfirmed: true });
      adapter.client = { refreshRequestTimeouts() {}, async request(method, params) {
        if (method === "initialize") {
          assert.deepEqual(params.clientCapabilities.elicitation, { form: {} });
          return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
        }
        if (method === "session/new" || method === "session/load") {
          sessions.push([method, params.sessionId]);
          setTimeout(() => notify(adapter, "swarm-session", advertised), 25);
          return { sessionId: "swarm-session", models: { currentModelId: "vendor-default",
            _meta: { reasoningEffort: "medium" }, availableModels: [] } };
        }
        assert.equal(method, "session/prompt");
        prompts.push(params.prompt);
        if (prompts.length === 1) {
          const form = { sessionId: params.sessionId, mode: "form", message: "Which tests?", toolCallId: "worker-a",
            requestedSchema: { type: "object", required: ["suite"], properties: { suite: { type: "string", enum: ["unit", "all"] } } } };
          assert.deepEqual(await adapter._onServerRequest("elicitation/create", { ...form, sessionId: "foreign" }, 12), { action: "cancel" });
          const question = adapter._onServerRequest("elicitation/create", form, 13);
          const card = session.messages.at(-1).interactionRequests.at(-1);
          assert.equal(card.origin, "antigravity");
          assert.throws(() => relay.respondInteractionRequest(session.id, card.id, { action: "accept", content: { suite: "other" } }));
          relay.respondInteractionRequest(session.id, card.id, { action: "accept", content: { suite: "unit" } });
          assert.deepEqual(await question, { action: "accept", content: { suite: "unit" } });
          assert.deepEqual(await adapter._onServerRequest("elicitation/create", { ...form, mode: "url" }, 14), { action: "cancel" });
          const stale = adapter._onServerRequest("elicitation/create", form, 15);
          const pending = session.messages.at(-1).interactionRequests.at(-1);
          const active = adapter.promptToken;
          adapter.promptToken = { id: "other-turn" };
          assert.throws(() => relay.respondInteractionRequest(session.id, pending.id, { action: "accept", content: { suite: "all" } }), { statusCode: 409 });
          assert.deepEqual(await stale, { action: "cancel" });
          adapter.promptToken = active;
        }
        adapter._record({ type: "notification", method: "session/update", params: { sessionId: params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "workers ready" } } } });
        return { stopReason: "end_turn" };
      } };
      return adapter;
    } });
  t.after(async () => { await relay.close(); await fs.rm(root, { recursive: true, force: true }); });
  relay.store.state.connections.antigravity = { id: "antigravity", protocol: "acp", enabled: true, command: "synthetic-agy" };
  const session = relay.createSession({ engine: "antigravity", project: root });
  const send = text => relay.send(session.id, text, { executionMode: "full", autoCollectArtifacts: false });
  await assert.rejects(send("/swarm"), { code: "COMMAND_INVALID" });
  await assert.rejects(send("/swarm board"), { code: "COMMAND_INTERACTIVE_ONLY" });
  relay.systemPrompts.render = async () => "Use the project guide.";
  await send("/swarm Run unit tests\nReview failures");
  assert.equal(session.messages.at(-1).status, "completed", session.messages.at(-1).error);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0][0].text, /^\/swarm Run unit tests\nReview failures\n\n[\s\S]*Use the project guide\./);
  assert.equal(prompts[0][0].text.split("Run unit tests").length, 2);
  assert.doesNotMatch(prompts[0][0].text, /<mh-task-/);
  assert.equal(prompts[0][0].text.split("/swarm").length, 2);
  await relay._closeRuntime(session.id);
  await send("/swarm Review an existing session");
  assert.deepEqual(sessions, [["session/new", undefined], ["session/load", "swarm-session"]]);
  assert.match(prompts[1][0].text, /^\/swarm [\s\S]*Review an existing session/);
  const catalog = relay.listNativeCommands({ engine: "antigravity", sessionId: session.id });
  assert.equal(catalog.binding.nativeModel, "vendor-default");
  assert.equal(catalog.binding.nativeEffort, "medium");
  assert.ok(catalog.commands.some(command => command.name === "skill-99"));
  assert.ok(catalog.commands.some(command => command.name === "swarm" && command.advertised));
  await relay._closeRuntime(session.id);
  const result = await relay.executeNativeCommand(session.id, { engine: "antigravity", command: "swarm",
    expectedBinding: catalog.binding, expectedCatalogIdentity: catalog.identity, argument: "Run checks" });
  assert.equal(result.command.status, "completed");
  assert.deepEqual(prompts[2], [{ type: "text", text: "/swarm Run checks" }]);
  adapter.currentEffort = "high";
  assert.equal(relay.listNativeCommands({ engine: "antigravity", sessionId: session.id }).commands.some(c => c.name === "swarm" && c.enabled), false);
  await assert.rejects(relay.executeNativeCommand(session.id, { engine: "antigravity", command: "swarm", argument: "old choice",
    expectedBinding: catalog.binding, expectedCatalogIdentity: catalog.identity }), { code: "COMMAND_BINDING_CHANGED" });
  advertised = [];
  notify(adapter, "swarm-session", advertised);
  await send("/swarm Second task");
  assert.equal(session.messages.at(-1).errorCode, "COMMAND_UNSUPPORTED");
  assert.equal(session.messages.at(-1).deliveryState, "not_delivered");
  assert.match(session.messages.at(-1).error, /终端/);
  assert.equal(prompts.length, 3);
  const space = relay.createSpace({ name: "Swarm group", folders: [root], mode: "free", members: [
    { id: "reviewer", name: "Reviewer", role: "Review", engine: "antigravity", executionMode: "full", brief: "/swarm role text is context" },
  ] }).space;
  const memberId = space.members[0].id;
  const group = relay.createSession({ engine: "antigravity", executionMode: "full", project: root, spaceId: space.id, memberId });
  const raw = { memberId, text: "/swarm Compare results" };
  const prepared = require("../lib/spaces").prepareSpaceInput(relay, group, raw);
  const queued = require("../lib/tasks").snapshotInput(prepared, group, relay.store.state.settings, relay.store.state.projects);
  assert.equal(queued.text, raw.text);
  assert.equal(queued.spaceBrief, "/swarm role text is context");
  advertised = [{ name: "swarm" }];
  await relay.send(group.id, raw.text, { memberId, autoCollectArtifacts: false });
  assert.match(prompts.at(-1)[0].text, /^\/swarm Compare results\n\n[\s\S]*role text is context/);
});

test("Cold Antigravity session with stale or absent catalog keeps /swarm enabled while current-identity omissions stay disabled", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-cold-swarm-"));
  const sessions = [];
  const prompts = [];
  const relay = createRelay({ dataDir: path.join(root, "data"), resolveEngines: () => [],
    libraryHome: root, integrationEnv: {}, skillRoots: [], mcpSources: [], nativeHistory: { home: root, roots: {} },
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    createGrok(options) {
      const adapter = new GrokAcpAdapter({ ...options, fake: true });
      adapter.antigravityTransport = "native-acp";
      adapter.start = async () => {};
      adapter.close = async () => ({ exited: true, processExitConfirmed: true });
      adapter.client = { refreshRequestTimeouts() {}, async request(method, params) {
        if (method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
        if (method === "session/new" || method === "session/load") {
          sessions.push([method, params.sessionId]);
          notify(adapter, "cold-swarm-session", [{ name: "swarm" }]);
          return { sessionId: "cold-swarm-session", models: { currentModelId: "vendor-default",
            _meta: { reasoningEffort: "medium" }, availableModels: [] } };
        }
        assert.equal(method, "session/prompt");
        prompts.push(params.prompt);
        adapter._record({ type: "notification", method: "session/update", params: { sessionId: params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "cold swarm ok" } } } });
        return { stopReason: "end_turn" };
      } };
      return adapter;
    } });
  t.after(async () => { await relay.close(); await fs.rm(root, { recursive: true, force: true }); });
  relay.store.state.connections.antigravity = { id: "antigravity", protocol: "acp", enabled: true, command: "synthetic-agy" };
  const session = relay.createSession({ engine: "antigravity", project: root });
  await relay.send(session.id, "hello", { executionMode: "full", autoCollectArtifacts: false });
  assert.equal(session.messages.at(-1).status, "completed", session.messages.at(-1).error);
  const currentCatalog = structuredClone(session.nativeCommandCatalog.antigravity);
  assert.ok(currentCatalog?.identity);

  const swarmRow = (engine = "antigravity") => relay.listNativeCommands({ engine, sessionId: session.id })
    .commands.find(c => c.name === "swarm");

  // Cold session with stale catalog identity (e.g. CLI version refresh / restart) keeps /swarm enabled.
  await relay._closeRuntime(session.id);
  assert.equal(relay.runtimes.has(session.id), false);
  session.nativeCommandCatalog.antigravity.identity = "stale-cli-identity";
  const stale = swarmRow();
  assert.equal(stale.supported, true);
  assert.equal(stale.enabled, true);
  assert.equal(stale.reason, null);
  assert.equal(stale.execution, "workflow");

  // Sending /swarm on that cold session wakes session/load and verifies live support.
  await relay.send(session.id, "/swarm Resume cold session", { executionMode: "full", autoCollectArtifacts: false });
  assert.equal(session.messages.at(-1).status, "completed", session.messages.at(-1).error);
  assert.deepEqual(sessions, [["session/new", undefined], ["session/load", "cold-swarm-session"]]);
  assert.match(prompts.at(-1)[0].text, /^\/swarm [\s\S]*Resume cold session/);

  // Cold session without any saved catalog (legacy session) also keeps /swarm enabled.
  await relay._closeRuntime(session.id);
  delete session.nativeCommandCatalog.antigravity;
  const absent = swarmRow();
  assert.equal(absent.supported, true);
  assert.equal(absent.enabled, true);
  assert.equal(absent.reason, null);

  // Cold session with current-identity saved catalog explicitly omitting swarm stays disabled.
  session.nativeCommandCatalog.antigravity = {
    binding: currentCatalog.binding,
    identity: currentCatalog.identity,
    commands: [{ name: "compact" }],
  };
  const omittedCatalog = relay.listNativeCommands({ engine: "antigravity", sessionId: session.id });
  const savedCompact = omittedCatalog.commands.find(c => c.name === "compact");
  assert.equal(savedCompact.advertised, true);
  assert.equal(savedCompact.previewOnly, false);
  const omitted = omittedCatalog.commands.find(c => c.name === "swarm");
  assert.equal(omitted.supported, false);
  assert.equal(omitted.enabled, false);
  assert.equal(omitted.reason, "当前 Antigravity 会话尚未声明蜂群命令");

  // Explicit knownUnsupported("swarm") refusal keeps /swarm disabled even without saved catalog.
  delete session.nativeCommandCatalog.antigravity;
  const coldCatalog = relay.listNativeCommands({ engine: "antigravity", sessionId: session.id });
  relay.noteNativeCommandUnsupported(session, "antigravity", coldCatalog.binding, "swarm");
  const refused = swarmRow();
  assert.equal(refused.supported, false);
  assert.equal(refused.enabled, false);
  assert.equal(refused.reason, "当前 Antigravity 会话尚未声明蜂群命令");

  // Non-Antigravity engine stays disabled with engine-switch message.
  const otherEngine = swarmRow("codex");
  assert.equal(otherEngine.supported, false);
  assert.equal(otherEngine.enabled, false);
  assert.equal(otherEngine.reason, "请切换至 Antigravity 或选择支持蜂群的成员");
});

test("Antigravity /swarm recovers dropped command catalog after model switch via session/resume and distinguishes timeout", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-swarm-refresh-"));
  const calls = [];
  const prompts = [];
  let mode = "drop-until-resume";
  let adapter;
  const relay = createRelay({
    dataDir: path.join(root, "data"),
    resolveEngines: () => [],
    libraryHome: root,
    integrationEnv: {},
    skillRoots: [],
    mcpSources: [],
    nativeHistory: { home: root, roots: {} },
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
    createGrok(options) {
      adapter = new GrokAcpAdapter({ ...options, fake: true });
      adapter.antigravityTransport = "native-acp";
      adapter.start = async () => {};
      adapter.close = async () => ({ exited: true, processExitConfirmed: true });
      adapter.client = {
        refreshRequestTimeouts() {},
        async request(method, params) {
          calls.push([method, params.modelId || params.sessionId || null]);
          if (method === "initialize") {
            return { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } };
          }
          if (method === "session/new") {
            setTimeout(() => notify(adapter, "s-refresh", [{ name: "swarm" }]), 15);
            return {
              sessionId: "s-refresh",
              models: {
                currentModelId: "gemini-4-neon-xhigh",
                availableModels: [
                  { modelId: "gemini-4-neon-xhigh" },
                  { modelId: "gemini-4-carbon-high" },
                ],
              },
              configOptions: [
                { id: "model", category: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon" }, { value: "gemini-4-carbon" }] },
                { id: "thought_level", category: "thought_level", currentValue: "xhigh", options: [{ value: "high" }, { value: "xhigh" }] },
              ],
            };
          }
          if (method === "session/set_model") {
            const isCarbon = params.modelId === "gemini-4-carbon-high";
            const model = isCarbon ? "gemini-4-carbon" : "gemini-4-neon";
            const effort = isCarbon ? "high" : "xhigh";
            setTimeout(() => {
              adapter._onNotification("session/update", {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: "config_option_update",
                  configOptions: [
                    { id: "model", category: "model", currentValue: model, options: [{ value: "gemini-4-neon" }, { value: "gemini-4-carbon" }] },
                    { id: "thought_level", category: "thought_level", currentValue: effort, options: [{ value: "high" }, { value: "xhigh" }] },
                  ],
                },
              });
            }, 10);
            // Simulate agy dropping available_commands_update after set_model!
            return {};
          }
          if (method === "session/resume") {
            const model = adapter.currentModel || "gemini-4-carbon";
            const effort = adapter.currentEffort || "high";
            if (mode === "drop-until-resume") {
              setTimeout(() => notify(adapter, params.sessionId, [{ name: "swarm" }]), 20);
            }
            return {
              sessionId: params.sessionId,
              models: {
                currentModelId: `${model}-${effort}`,
                availableModels: [
                  { modelId: "gemini-4-neon-xhigh" },
                  { modelId: "gemini-4-carbon-high" },
                ],
              },
              configOptions: [
                { id: "model", category: "model", currentValue: model, options: [{ value: "gemini-4-neon" }, { value: "gemini-4-carbon" }] },
                { id: "thought_level", category: "thought_level", currentValue: effort, options: [{ value: "high" }, { value: "xhigh" }] },
              ],
            };
          }
          assert.equal(method, "session/prompt");
          prompts.push(params.prompt[0].text);
          adapter._record({
            type: "notification",
            method: "session/update",
            params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } },
          });
          return { stopReason: "end_turn" };
        },
      };
      return adapter;
    },
  });
  t.after(async () => { await relay.close(); await fs.rm(root, { force: true, recursive: true }); });
  relay.store.state.connections.antigravity = { id: "antigravity", protocol: "acp", enabled: true, command: "synthetic-agy" };
  const session = relay.createSession({ engine: "antigravity", project: root, model: "gemini-4-neon-xhigh" });

  // Turn 1: establishes warm runtime on gemini-4-neon-xhigh
  await relay.send(session.id, "first turn", { executionMode: "full", model: "gemini-4-neon-xhigh", autoCollectArtifacts: false });
  assert.equal(session.messages.at(-1).status, "completed");

  // Switching UI model dropdown on a warm runtime keeps /swarm enabled for live verification.
  session.model = "gemini-4-carbon-high";
  session.enginePrefs = { antigravity: { model: "gemini-4-carbon-high", effort: null, executionMode: "full" } };
  const beforeSwitch = relay.listNativeCommands({ engine: "antigravity", sessionId: session.id }).commands.find(c => c.name === "swarm");
  assert.equal(beforeSwitch.supported, true);
  assert.equal(beforeSwitch.enabled, true);

  // Speed up timeout in unit test while keeping full wait + refresh flow intact.
  const origWait = adapter.waitForCommandCatalog.bind(adapter);
  adapter.waitForCommandCatalog = (id, ms) => origWait(id, Math.min(ms || 1200, 80));

  // Turn 2: switch to gemini-4-carbon-high + /swarm. set_model drops available_commands_update -> refresh via session/resume recovers!
  await relay.send(session.id, "设计方案\n\n/swarm", { executionMode: "full", model: "gemini-4-carbon-high", autoCollectArtifacts: false });
  assert.equal(session.messages.at(-1).status, "completed", session.messages.at(-1).error);
  assert.ok(calls.some(([m]) => m === "session/resume"), "should refresh catalog via session/resume after drop");
  assert.match(prompts.at(-1), /^\/swarm 设计方案/);

  // Turn 3: if catalog stays null even after refresh, fail with retryable COMMAND_CATALOG_TIMEOUT instead of COMMAND_UNSUPPORTED.
  mode = "always-timeout";
  await relay.send(session.id, "再跑一次\n\n/swarm", { executionMode: "full", model: "gemini-4-neon-xhigh", autoCollectArtifacts: false });
  const timedOut = session.messages.at(-1);
  assert.equal(timedOut.status, "failed");
  assert.equal(timedOut.errorCode, "COMMAND_CATALOG_TIMEOUT");
  assert.equal(timedOut.errorInfo?.retryable, true);
  assert.equal(timedOut.deliveryState, "not_delivered");
  assert.match(timedOut.error, /超时/);
});
