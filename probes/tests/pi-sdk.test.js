"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { randomUUID } = require("node:crypto");
const { PiSdkAdapter, detectPiRuntime } = require("../adapters/pi-sdk");
const { createRestrictedTools } = require("../adapters/pi-tools");
const { textFromEvents } = require("../../app/lib/turn-view");

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-pi-test-"));
  const project = path.join(root, "project"); const sessions = path.join(root, "sessions");
  await fs.mkdir(project); await fs.mkdir(sessions);
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, project, sessions };
}
function stubSdk() {
  const state = { calls: [], sessions: [], persisted: new Map() };
  function manager(cwd, root, id = randomUUID(), file = path.join(root, `${id}.jsonl`)) {
    return { getSessionId: () => id, getSessionFile: () => file, getCwd: () => cwd };
  }
  const sdk = {
    ModelRuntime: { async create(opts) { state.calls.push(["modelRuntime", opts]); const config = JSON.parse(await fs.readFile(opts.modelsPath, "utf8")); return {
      async setRuntimeApiKey(provider, key) { state.calls.push(["key", provider, key]); },
      getModel(provider, id) { return config.providers[provider].models.find(m => m.id === id); },
    }; } },
    SettingsManager: { inMemory: options => options }, createExtensionRuntime: () => ({}),
    SessionManager: { create: (cwd, root) => manager(cwd, root), open(file, root) { const m = state.persisted.get(file); return manager(m.cwd, root, m.id, file); } },
    async createAgentSession(options) {
      state.calls.push(["session", options]); const m = options.sessionManager;
      await fs.writeFile(m.getSessionFile(), JSON.stringify({ id: m.getSessionId(), cwd: m.getCwd() }));
      state.persisted.set(m.getSessionFile(), { id: m.getSessionId(), cwd: m.getCwd() });
      const session = { options, thinkingLevel: options.thinkingLevel, setThinkingLevel(level, opts) { state.calls.push(["effort", level, opts]); session.thinkingLevel = level; }, listener: () => {}, async prompt(text) {
        if (session.run) return session.run(text);
        session.listener({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "done" } });
        session.listener({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop", usage: { input: 1, output: 1 } } });
      }, subscribe(fn) { session.listener = fn; return () => { session.listener = () => {}; }; },
      clearQueue() { session.cleared = true; }, async abort() { session.abortResolve?.(); session.aborted = true; },
      async steer(text, images) { session.steered = text; session.steeredImages = images; }, dispose() { session.disposed = true; } };
      state.sessions.push(session); return { session };
    },
    AgentSessionRuntime: class { constructor(session) { this.session = session; } async dispose() { state.calls.push(["shutdown"]); this.session.dispose(); } },
  };
  return { sdk, state };
}
function opts(f, sdk, extra = {}) { return { cwd: f.project, projectRoot: f.project, sessionRoot: f.sessions,
  modelSource: { id: "fixture", api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", models: [{ id: "fixture-model" }], apiKey: "literal-fixture-secret" },
  sdkLoader: async () => sdk, ...extra }; }

const endSnapshot = (session, text, stopReason = "stop") => session.listener({ type: "message_end", message: { role: "assistant",
  content: [{ type: "text", text }], stopReason, usage: { input: 1, output: 1 } } });
const startAssistant = session => session.listener({ type: "message_start", message: { role: "assistant", content: [] } });
const textDelta = (session, delta) => session.listener({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta } });

for (const [streamed, final] of [[null, "snapshot only"], ["partial-", "partial-FULL_END"], ["outdated words", "corrected"], ["same", "same"], ["obsolete", ""]]) {
  test(`Pi trusted text snapshot replaces delta ${JSON.stringify(streamed)} with ${JSON.stringify(final)}`, async t => {
    const f = await fixture(t), { sdk, state } = stubSdk(), adapter = new PiSdkAdapter(opts(f, sdk));
    t.after(() => adapter.close()); await adapter.start(); const { sessionId } = await adapter.sessionNew();
    const session = state.sessions[0]; session.run = async () => { if (streamed !== null) textDelta(session, streamed); endSnapshot(session, final); };
    const result = await adapter.sessionPrompt({ sessionId, text: "synthetic snapshot" });
    assert.equal(result.status, "completed"); assert.equal(result.executionEnded, true);
    assert.equal(result.text, final); assert.equal(result.answer.selection, "sdk_final_snapshot");
    const snapshots = adapter.events.map(event => event.params.normalized).filter(event => event.kind === "message_snapshot");
    assert.equal(snapshots.length, 1); assert.equal(snapshots[0].text, final); assert.equal(snapshots[0].authoritative, true);
    assert.equal(textFromEvents("pi", adapter.events, { sessionId, turnId: adapter.turnId }, "pi-sdk"), final);
  });
}

test("Pi tool-round commentary remains display only when final assistant snapshot is explicitly empty", async t => {
  const f = await fixture(t), { sdk, state } = stubSdk(), adapter = new PiSdkAdapter(opts(f, sdk));
  t.after(() => adapter.close()); await adapter.start(); const { sessionId } = await adapter.sessionNew();
  const session = state.sessions[0]; session.run = async () => {
    startAssistant(session); textDelta(session, "checking files");
    session.listener({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "checking files" }, { type: "toolCall", id: "synthetic-tool" }] } });
    startAssistant(session); endSnapshot(session, "");
  };
  const result = await adapter.sessionPrompt({ sessionId, text: "synthetic" });
  assert.equal(result.text, ""); assert.equal(result.answer.selection, "sdk_final_snapshot");
  assert.ok(adapter.events.some(event => event.params.normalized.kind === "message_delta" && event.params.normalized.text === "checking files"));
  assert.deepEqual(adapter.events.filter(event => event.params.normalized.kind === "message_snapshot").map(event => event.params.normalized.text), ["checking files", ""]);
  assert.equal(textFromEvents("pi", adapter.events, { sessionId, turnId: adapter.turnId }, "pi-sdk"), "checking files");
});

test("Pi failed final snapshot keeps received partial text without fabricating success", async t => {
  const f = await fixture(t), { sdk, state } = stubSdk(), adapter = new PiSdkAdapter(opts(f, sdk));
  t.after(() => adapter.close()); await adapter.start(); const { sessionId } = await adapter.sessionNew();
  const session = state.sessions[0]; session.run = async () => { textDelta(session, "partial"); endSnapshot(session, "partial received", "error"); };
  const result = await adapter.sessionPrompt({ sessionId, text: "synthetic" });
  assert.equal(result.status, "failed"); assert.equal(result.text, "partial received"); assert.equal(result.executionEnded, true);
});

test("Pi snapshot-only length continuation composes once and retains final selection", async t => {
  const f = await fixture(t), { sdk, state } = stubSdk(), adapter = new PiSdkAdapter(opts(f, sdk));
  t.after(() => adapter.close()); await adapter.start(); const { sessionId } = await adapter.sessionNew();
  const session = state.sessions[0]; session.run = async () => { startAssistant(session); endSnapshot(session, "first ", "length"); };
  session.sendCustomMessage = async () => { startAssistant(session); endSnapshot(session, "second"); };
  const result = await adapter.sessionPrompt({ sessionId, text: "synthetic" });
  assert.equal(result.status, "completed"); assert.equal(result.text, "first second"); assert.equal(result.outputContinuation.attempts, 1);
  const textEvents = adapter.events.map(event => event.params.normalized).filter(event => ["message_delta", "message_snapshot"].includes(event.kind));
  assert.deepEqual(textEvents.map(event => [event.kind, event.messageIndex, event.text]), [["message_snapshot", 1, "first "], ["message_delta", 2, "second"]]);
  assert.equal(textEvents[1].contentIndex, 0);
  const answer = adapter.events.map(event => event.params.normalized).find(event => event.kind === "answer_snapshot");
  assert.deepEqual(answer.messageIndices, [1, 2]); assert.equal(answer.text, "first second"); assert.equal(answer.phase, "final");
  assert.equal(textFromEvents("pi", adapter.events, { sessionId, turnId: adapter.turnId }, "pi-sdk"), "first second");
});

test("accepted length continuation retains multiple original text block identities without duplicating the selected answer", async t => {
  const f = await fixture(t), { sdk, state } = stubSdk(), adapter = new PiSdkAdapter(opts(f, sdk));
  t.after(() => adapter.close()); await adapter.start(); const { sessionId } = await adapter.sessionNew();
  const session = state.sessions[0]; session.run = async () => { startAssistant(session); endSnapshot(session, "First accepted segment. ", "length"); };
  session.sendCustomMessage = async () => {
    startAssistant(session); session.listener({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input: 1, output: 1 }, content: [
      { type: "text", text: "Second segment " }, { type: "thinking", thinking: "Provider supplied summary." }, { type: "text", text: "finishes." } ] } });
  };
  const result = await adapter.sessionPrompt({ sessionId, text: "synthetic continuation" });
  assert.equal(result.status, "completed"); assert.equal(result.text, "First accepted segment. Second segment finishes.");
  const events = adapter.events.map(event => event.params.normalized), accepted = events.find(event => event.kind === "message_snapshot" && event.messageIndex === 2);
  assert.deepEqual(accepted.blocks, [{ contentIndex: 0, text: "Second segment " }, { contentIndex: 2, text: "finishes." }]);
  const selected = events.find(event => event.kind === "answer_snapshot"); assert.deepEqual(selected.messageIndices, [1, 2]); assert.equal(selected.text, result.text);
  assert.equal(textFromEvents("pi", adapter.events, { sessionId, turnId: adapter.turnId }, "pi-sdk"), result.text);
});

test("Pi authoritative snapshot cannot truncate a long answer that already streamed completely", async t => {
  const f = await fixture(t), { sdk, state } = stubSdk(), adapter = new PiSdkAdapter(opts(f, sdk));
  t.after(() => adapter.close()); await adapter.start(); const { sessionId } = await adapter.sessionNew();
  const complete = "长文本 ".repeat(24000), session = state.sessions[0];
  session.run = async () => { startAssistant(session); textDelta(session, complete.slice(0, 50000)); textDelta(session, complete.slice(50000)); endSnapshot(session, complete); };
  const result = await adapter.sessionPrompt({ sessionId, text: "synthetic" });
  const displayed = textFromEvents("pi", adapter.events, { sessionId, turnId: adapter.turnId }, "pi-sdk");
  assert.equal(result.text.length, complete.length); assert.equal(displayed.length, complete.length); assert.equal(displayed, complete);
});

test("Pi accepted snapshot-only continuation keeps its complete long tail in display and final answer", async t => {
  const f = await fixture(t), { sdk, state } = stubSdk(), adapter = new PiSdkAdapter(opts(f, sdk));
  t.after(() => adapter.close()); await adapter.start(); const { sessionId } = await adapter.sessionNew();
  const session = state.sessions[0], tail = "续写尾部 ".repeat(18000);
  session.run = async () => { startAssistant(session); endSnapshot(session, "first ", "length"); };
  session.sendCustomMessage = async () => { startAssistant(session); endSnapshot(session, tail); };
  const result = await adapter.sessionPrompt({ sessionId, text: "synthetic" });
  const displayed = textFromEvents("pi", adapter.events, { sessionId, turnId: adapter.turnId }, "pi-sdk");
  assert.equal(result.status, "completed"); assert.equal(result.text.length, 6 + tail.length);
  assert.equal(displayed.length, result.text.length); assert.equal(displayed, result.text);
});

test("missing optional component is detected without importing or launching", async () => {
  assert.equal(detectPiRuntime("Z:/not-installed/pi/dist/index.js").installed, false);
  const adapter = new PiSdkAdapter({ sessionRoot: path.resolve("isolated"), runtimePath: path.resolve("missing-pi.js") });
  await assert.rejects(adapter.start(), { code: "PI_COMPONENT_MISSING" });
});
test("SDK receives only isolated resources, literal credentials and explicit tools", async t => {
  const f = await fixture(t); const { sdk, state } = stubSdk(); const a = new PiSdkAdapter(opts(f, sdk));
  await a.start(); await a.initialize(); const { sessionId } = await a.sessionNew();
  assert.equal(a.protocol, "pi-sdk"); assert.equal(a.capabilities.sandbox, false);
  assert.equal(a.capabilities.managedPlan, false); assert.equal(a.capabilities.managedSubagents, false);
  const sessionOptions = state.calls.find(c => c[0] === "session")[1];
  assert.deepEqual(sessionOptions.tools, ["mh_read_file", "mh_list_directory", "mh_read_files", "mh_write_file", "mh_run_command", "mh_read_tool_result"]);
  await assert.rejects(sessionOptions.customTools.find(t => t.name === "mh_write_file").execute("ro", {path: "denied.txt", content: "no"}), {code: "PI_TOOL_POLICY"});
  await assert.rejects(sessionOptions.customTools.find(t => t.name === "mh_run_command").execute("ro-shell", {command: "echo no"}), {code: "PI_TOOL_POLICY"});
  assert.equal(sessionOptions.noTools, "builtin"); assert.deepEqual(sessionOptions.resourceLoader.getAgentsFiles(), { agentsFiles: [] });
  assert.equal(state.calls[0][1].refreshOnCreate, false);
  assert.equal(state.calls.find(c => c[0] === "key")[2], "literal-fixture-secret");
  const out = await a.sessionPrompt({ sessionId, text: "hello" });
  assert.equal(out.status, "completed"); assert.equal(out.text, "done");
  assert.ok(a.events.some(e => e.params.normalized.kind === "message_delta"));
  assert.ok(!JSON.stringify(a.events).includes("literal-fixture-secret"));
  await a.close(); assert.equal(state.sessions[0].disposed, true); assert.equal(a.source, null);
});

for (const allowDelegate of [true, false]) test(`actual session tool registry receives host schemas with delegation ${allowDelegate}`, async t => {
  const f = await fixture(t), { sdk, state } = stubSdk();
  const managedTools = { allowDelegate, readPlan: async () => ({ steps: [], revision: 0 }), writePlan: async () => ({ steps: [], revision: 1 }),
    spawnAgent: async () => ({ sessionId: "child" }), waitAgents: async () => ({ children: [] }), delegateTasks: async () => ({ children: [] }) };
  const adapter = new PiSdkAdapter(opts(f, sdk, { managedTools }));
  t.after(() => adapter.close()); await adapter.start(); await adapter.sessionNew();
  const registered = state.calls.find(call => call[0] === "session")[1];
  for (const name of ["mh_plan_read", "mh_plan_write"]) {
    assert.ok(registered.tools.includes(name)); assert.ok(registered.customTools.find(tool => tool.name === name));
  }
  assert.equal(registered.tools.includes("mh_delegate_tasks"), allowDelegate);
  assert.equal(adapter.capabilities.managedPlan, true); assert.equal(adapter.capabilities.managedSubagents, allowDelegate);
  const planTool = registered.customTools.find(tool => tool.name === "mh_plan_write");
  await assert.rejects(planTool.execute("out-of-turn", { steps: [] }), { code: "PI_MANAGED_SCOPE_INVALID" });
});

for (const available of [false, true]) test(`context evidence capability reflects the actual SDK registry ${available}`, async t => {
  const f = await fixture(t), { sdk, state } = stubSdk();
  const adapter = new PiSdkAdapter(opts(f, sdk, { contextEvidenceTools: available ? { read: async () => ({ text: "bounded evidence" }) } : undefined }));
  t.after(() => adapter.close()); await adapter.start(); await adapter.sessionNew();
  assert.equal(adapter.capabilities.contextEvidenceRead, available);
  assert.equal(state.sessions[0].options.tools.includes("mh_read_context_evidence"), available);
  await adapter.close(); assert.equal(adapter.capabilities.contextEvidenceRead, false);
});
test("resume preserves exact persisted ID across host permission changes and rejects invalid identity", async t => {
  const f = await fixture(t); const { sdk } = stubSdk(); const a = new PiSdkAdapter(opts(f, sdk));
  await a.start(); const first = await a.sessionNew(); await a.sessionPrompt({ sessionId: first.sessionId, text: "a" }); await a.close();
  const b = new PiSdkAdapter(opts(f, sdk)); await b.start();
  assert.equal((await b.sessionLoad({ sessionId: first.sessionId })).sessionId, first.sessionId); await b.close();
  const c = new PiSdkAdapter(opts(f, sdk, { executionMode: "project" })); await c.start();
  assert.equal((await c.sessionLoad({ sessionId: first.sessionId })).sessionId, first.sessionId); assert.equal(c.executionPolicy().mode, "project"); await c.close();
  const d = new PiSdkAdapter(opts(f, sdk)); await d.start();
  await assert.rejects(d.sessionLoad({ sessionId: "../../recent" }), { code: "PI_SESSION_MISMATCH" }); await d.close();
});
test("read-only tools omit writes and shell, reject traversal and protected configuration", async t => {
  const f = await fixture(t); await fs.writeFile(path.join(f.project, "file.txt"), "hello"); await fs.writeFile(path.join(f.project, ".env"), "secret");
  const tools = await createRestrictedTools({ projectRoot: f.project, executionMode: "read-only" });
  assert.deepEqual(tools.map(tool => tool.name), ["mh_read_file", "mh_list_directory", "mh_read_files"]); const read = tools.find(x => x.name === "mh_read_file");
  assert.match((await read.execute("r", { path: "file.txt" })).content[0].text, /^hello(?:\n|$)/);
  await assert.rejects(read.execute("r", { path: "../outside" }), { code: "PI_TOOL_POLICY" });
  await assert.rejects(read.execute("r", { path: ".env" }), { code: "PI_TOOL_POLICY" });
});
test("project writes wait for approval and never write after rejection", async t => {
  const f = await fixture(t); const { sdk, state } = stubSdk(); let approve;
  const a = new PiSdkAdapter(opts(f, sdk, { executionMode: "project", onApproval: () => new Promise(r => { approve = r; }) }));
  await a.start(); const { sessionId } = await a.sessionNew();
  const s = state.sessions[0]; s.run = async () => { await s.options.customTools.find(t => t.name === "mh_write_file").execute("write-1", { path: "out.txt", content: "ok" }); s.listener({ type: "message_end", message: { role: "assistant", stopReason: "stop" } }); };
  const turn = a.sessionPrompt({ sessionId, text: "write" });
  while (!approve) await new Promise(r => setImmediate(r));
  await assert.rejects(fs.access(path.join(f.project, "out.txt")));
  approve("reject"); assert.equal((await turn).status, "failed");
  await assert.rejects(fs.access(path.join(f.project, "out.txt"))); await a.close();
});
test("cancel releases pending approval; late allow cannot write", async t => {
  const f = await fixture(t); const { sdk, state } = stubSdk(); let approve;
  const a = new PiSdkAdapter(opts(f, sdk, { executionMode: "project", onApproval: () => new Promise(r => { approve = r; }) }));
  await a.start(); const { sessionId } = await a.sessionNew(); const s = state.sessions[0];
  s.run = () => s.options.customTools.find(t => t.name === "mh_write_file").execute("write-1", { path: "out.txt", content: "ok" });
  const pending = a.sessionPrompt({ sessionId, text: "write" }); while (!approve) await new Promise(r => setImmediate(r));
  await a.sessionCancel(sessionId); assert.equal((await pending).status, "interrupted"); approve("allow_once");
  await assert.rejects(fs.access(path.join(f.project, "out.txt"))); assert.equal(s.cleared, true); await a.close();
});
test("writes reject outside-root junctions and hardlinks", async t => {
  const f = await fixture(t); const outside = path.join(f.root, "outside"); await fs.mkdir(outside); await fs.writeFile(path.join(outside, "keep.txt"), "keep");
  await fs.symlink(outside, path.join(f.project, "linked"), process.platform === "win32" ? "junction" : "dir");
  await fs.link(path.join(outside, "keep.txt"), path.join(f.project, "hard.txt"));
  const tools = await createRestrictedTools({ projectRoot: f.project, executionMode: "project", approve: async () => {} }); const write = tools.find(t => t.name === "mh_write_file");
  await assert.rejects(write.execute("w", { path: "linked/keep.txt", content: "bad" }), { code: "PI_TOOL_POLICY" });
  await assert.rejects(write.execute("w", { path: "hard.txt", content: "bad" }), { code: "PI_TOOL_POLICY" });
  assert.equal(await fs.readFile(path.join(outside, "keep.txt"), "utf8"), "keep");
});
test("SDK errors and missing completion never become successful turns", async t => {
  const f = await fixture(t); const { sdk, state } = stubSdk(); const a = new PiSdkAdapter(opts(f, sdk)); await a.start(); const { sessionId } = await a.sessionNew();
  state.sessions[0].run = async () => { throw new Error("literal-fixture-secret provider failed"); };
  const failed = await a.sessionPrompt({ sessionId, text: "error" }); assert.equal(failed.status, "failed"); assert.ok(!failed.error.includes("literal-fixture-secret"));
  state.sessions[0].run = async () => {};
  assert.equal((await a.sessionPrompt({ sessionId, text: "empty" })).status, "failed"); await a.close();
});

test("evidence capture failure cannot replay or fail an already successful command", async t => {
  const f = await fixture(t), { sdk, state } = stubSdk(), adapter = new PiSdkAdapter(opts(f, sdk, { executionMode: "full" }));
  t.after(() => adapter.close()); await adapter.start(); await adapter.sessionNew();
  adapter.toolEvidence.capture = async () => { throw new Error("synthetic snapshot storage failure"); };
  const run = state.sessions[0].options.customTools.find(tool => tool.name === "mh_run_command");
  const command = `"${process.execPath}" -e "require('fs').appendFileSync('executed.txt','once\\n')"`;
  const output = await run.execute("capture-failure", { command });
  assert.equal(output.details.exitCode, 0); assert.equal(output.details.toolEvidence.recoverable, false);
  assert.equal(output.details.toolEvidence.reason, "snapshot_capture_failed");
  assert.equal(await fs.readFile(path.join(f.project, "executed.txt"), "utf8"), "once\n");
});

test("unconfirmed owned command cannot become a completed SDK turn or be disposed by close", async t => {
  const f = await fixture(t), { sdk, state } = stubSdk(), adapter = new PiSdkAdapter(opts(f, sdk));
  await adapter.start(); const { sessionId } = await adapter.sessionNew();
  let command, finish;
  const completion = new Promise(resolve => { finish = resolve; });
  const session = state.sessions[0]; session.run = async () => {
    command = { key: "owned-command", nativeSessionId: sessionId, taskId: "real-task", turnId: adapter.turnId,
      toolCallId: "command-call", toolName: "mh_run_command", phase: "unconfirmed", executionEnded: false, cleanupVerified: false,
      rootExited: true, treeConfirmed: false, completion, stop: async () => command };
    adapter._onCommandState(command);
    endSnapshot(session, "Model said done despite unknown descendants.");
  };
  const result = await adapter.sessionPrompt({ sessionId, text: "synthetic", attemptId: "original-attempt" });
  assert.equal(result.status, "failed"); assert.equal(result.executionEnded, false); assert.equal(result.errorInfo.executionEnded, false);
  await assert.rejects(adapter.sessionPrompt({ sessionId, text: "must not overlap" }), { code: "PI_COMMAND_STOP_UNCONFIRMED" });
  await assert.rejects(adapter.close(), { code: "PI_CLEANUP_FAILED" });
  assert.notEqual(session.disposed, true); assert.equal(adapter.activeToolCommands.size, 1);
  const verified = { ...command, phase: "closed", executionEnded: true, cleanupVerified: true, treeConfirmed: true };
  adapter._onCommandState(verified); finish(verified); await Promise.resolve();
  const terminal = adapter.events.find(event => event.type === "native_terminal");
  assert.equal(terminal.params.attemptId, "original-attempt"); assert.equal(terminal.outcome.executionEnded, true);
  assert.equal(terminal.outcome.status, "failed");
  await adapter.close(); assert.equal(session.disposed, true);
});
test("steer is bound to exact active turn and close disposes only once", async t => {
  const f = await fixture(t); const { sdk, state } = stubSdk(); const a = new PiSdkAdapter(opts(f, sdk)); await a.start(); const { sessionId } = await a.sessionNew();
  const s = state.sessions[0]; s.run = () => new Promise(r => { s.abortResolve = r; });
  const p = a.sessionPrompt({ sessionId, text: "wait" });
  await a.turnSteer({ sessionId, turnId: a.turnId, text: "new" }); assert.equal(s.steered, "new"); assert.equal(s.steeredImages, undefined);
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK9sAAAAASUVORK5CYII=";
  await a.turnSteer({ sessionId, turnId: a.turnId, text: "with img", images: [{ type: "image", data: png, mimeType: "image/png" }] });
  assert.equal(s.steered, "with img"); assert.equal(s.steeredImages.length, 1); assert.equal(s.steeredImages[0].mimeType, "image/png");
  await assert.rejects(a.turnSteer({ sessionId, turnId: "wrong", text: "bad" }), { code: "PI_NOT_RUNNING" });
  await Promise.all([a.close(), a.close()]); assert.equal((await p).status, "interrupted"); assert.equal(state.calls.filter(c => c[0] === "shutdown").length, 1);
});
test("failed abort still disposes and preserves a retryable cleanup handle", async t => {
  const f = await fixture(t); const { sdk, state } = stubSdk(); const a = new PiSdkAdapter(opts(f, sdk));
  await a.start(); await a.sessionNew(); const s = state.sessions[0];
  s.abort = async () => { throw new Error("abort failed"); };
  await assert.rejects(a.close(), { code: "PI_CLEANUP_FAILED" });
  assert.equal(s.disposed, true); assert.equal(a.session, s);
  s.abort = async () => {}; const closed = await a.close();
  assert.equal(closed.exited, true); assert.equal(a.session, null);
});
test("initialization errors redact literal key in message and stack", async t => {
  const f = await fixture(t); const { sdk } = stubSdk();
  sdk.ModelRuntime.create = async () => { throw new Error("provider said literal-fixture-secret"); };
  const a = new PiSdkAdapter(opts(f, sdk));
  await assert.rejects(a.start(), e => !e.stack.includes("literal-fixture-secret") && e.message.includes("[redacted]")); await a.close();
});
test("path changed to junction while approval is pending is rechecked before write", async t => {
  const f = await fixture(t); const outside = path.join(f.root, "outside"); const folder = path.join(f.project, "folder");
  await fs.mkdir(outside); await fs.mkdir(folder); await fs.writeFile(path.join(outside, "keep.txt"), "keep");
  const tools = await createRestrictedTools({ projectRoot: f.project, executionMode: "project", approve: async () => {
    await fs.rmdir(folder); await fs.symlink(outside, folder, process.platform === "win32" ? "junction" : "dir");
  } });
  await assert.rejects(tools.find(x => x.name === "mh_write_file").execute("w", { path: "folder/keep.txt", content: "bad" }), { code: "PI_TOOL_POLICY" });
  assert.equal(await fs.readFile(path.join(outside, "keep.txt"), "utf8"), "keep");
});
const explicitRuntimePath = Object.hasOwn(process.env, "MH_PI_TEST_RUNTIME_PATH");
if (explicitRuntimePath && !path.isAbsolute(process.env.MH_PI_TEST_RUNTIME_PATH)) {
  throw new Error("MH_PI_TEST_RUNTIME_PATH must be an absolute Pi SDK entry path");
}
const runtimePath = explicitRuntimePath ? process.env.MH_PI_TEST_RUNTIME_PATH
  : path.resolve(__dirname, "../../runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
const runtimeDetection = detectPiRuntime(runtimePath);
if (explicitRuntimePath && !runtimeDetection.compatible) {
  throw new Error("MH_PI_TEST_RUNTIME_PATH must reference a compatible installed Pi SDK 1.4.0; explicit coverage cannot be skipped");
}
test("installed real SDK constructs an isolated session with only restricted tools (no model calls)", { skip: !explicitRuntimePath && !runtimeDetection.compatible }, async t => {
  const f = await fixture(t);
  const options = opts(f, null, { runtimePath, executionMode: "project" }); delete options.sdkLoader;
  const adapter = new PiSdkAdapter(options);
  t.after(() => adapter.close());
  await adapter.start(); await adapter.initialize(); const created = await adapter.sessionNew();
  assert.ok(created.sessionId);
  assert.deepEqual(adapter.session.getActiveToolNames().sort(), ["mh_list_directory", "mh_read_file", "mh_read_files", "mh_read_tool_result", "mh_run_command", "mh_write_file"]);
  assert.equal(adapter.session.settingsManager.getCacheWarmingMode(), "off");
  assert.equal(adapter.session.settingsManager.getImageAutoResize(), false);
});

const manualEffort = {mode: "manual", api: "openai-responses", levels: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "medium", protocol: {}};
function reasoningOpts(f, sdk, extra = {}) {
  const options = opts(f, sdk, extra);
  options.modelSource = {...options.modelSource, revision: 7, api: "openai-responses", models: [{id: "fixture-model", reasoning: manualEffort}]};
  return options;
}
test("reasoning effort reaches SDK registration, bind, turn and exact recovery without persisting global defaults", async t => {
  const f = await fixture(t); const {sdk, state} = stubSdk();
  const a = new PiSdkAdapter(reasoningOpts(f, sdk, {effort: "high"})); await a.start();
  assert.equal(a.model.reasoning, true); assert.equal(a.model.thinkingLevelMap.max, "max"); assert.ok(a.model.maxTokens > 4096);
  const first = await a.sessionNew(); assert.equal(first.currentEffort, "high");
  assert.equal((await a.sessionPrompt({sessionId: first.sessionId, text: "synthetic"})).currentEffort, "high");
  assert.ok(state.calls.filter(c => c[0] === "effort").every(c => c[2].persist === false));
  await a.close();
  const b = new PiSdkAdapter(reasoningOpts(f, sdk)); await b.start();
  assert.equal((await b.sessionLoad({sessionId: first.sessionId})).currentEffort, "high");
  assert.equal((await b.setEffort({sessionId: first.sessionId, effort: null})).currentEffort, "medium");
  await b.close();
  const c = new PiSdkAdapter(reasoningOpts(f, sdk)); c.source.revision = 8; await c.start();
  await assert.rejects(c.sessionLoad({sessionId: first.sessionId}), {code: "PI_SESSION_SOURCE_REVISION_CHANGED"}); await c.close();
});
test("a saved session follows a source edit only through the exact revision step confirmed by the host", async t => {
  const f = await fixture(t); const {sdk} = stubSdk();
  const index = id => path.join(f.sessions, `${id}.index.json`);
  const a = new PiSdkAdapter(reasoningOpts(f, sdk, {effort: "max"})); await a.start();
  const first = await a.sessionNew(); await a.close();
  assert.equal(JSON.parse(await fs.readFile(index(first.sessionId), "utf8")).sourceRevision, 7);
  const at = (revision, extra, models) => { const options = reasoningOpts(f, sdk, extra); options.modelSource = {...options.modelSource, revision, ...(models ? {models} : {})}; return new PiSdkAdapter(options); };
  // Some other step (a stale confirmation, or a later edit nobody confirmed) is not accepted.
  for (const piSourceRebind of [{fromRevision: 6, toRevision: 8}, {fromRevision: 7, toRevision: 9}, {fromRevision: 8, toRevision: 8}]) {
    const wrong = at(8, {piSourceRebind}); await wrong.start();
    await assert.rejects(wrong.sessionLoad({sessionId: first.sessionId}), {code: "PI_SESSION_SOURCE_REVISION_CHANGED"}); await wrong.close();
  }
  assert.equal(JSON.parse(await fs.readFile(index(first.sessionId), "utf8")).sourceRevision, 7);
  // The confirmed step loads the same session; a saved effort the edited model no longer lists gives way to this turn's.
  const fewer = [{id: "fixture-model", input: ["text", "image"], reasoning: {...manualEffort, levels: ["low", "medium", "high"]}}];
  const b = at(8, {piSourceRebind: {fromRevision: 7, toRevision: 8}, effort: "low"}, fewer); await b.start();
  const loaded = await b.sessionLoad({sessionId: first.sessionId});
  assert.equal(loaded.sessionId, first.sessionId); assert.equal(loaded.currentEffort, "low"); assert.equal(b.capabilities.imageInputStatus, "declared");
  await b.close();
  const saved = JSON.parse(await fs.readFile(index(first.sessionId), "utf8"));
  assert.equal(saved.sourceRevision, 8); assert.equal(saved.piContextSnapshot.binding.sourceConnectionRevision, 8);
  // From then on it is an ordinary session of revision 8.
  const c = at(8, {}, fewer); await c.start();
  assert.equal((await c.sessionLoad({sessionId: first.sessionId})).currentEffort, "low"); await c.close();
});
test("unknown, unsupported and SDK-clamped efforts fail before a prompt, while disabled means no tuning", async t => {
  const f = await fixture(t); const {sdk, state} = stubSdk();
  const unknown = new PiSdkAdapter(opts(f, sdk, {effort: "high"}));
  await assert.rejects(unknown.start(), {code: "PI_EFFORT_UNSUPPORTED"}); await unknown.close();
  const a = new PiSdkAdapter(reasoningOpts(f, sdk)); await a.start(); const {sessionId} = await a.sessionNew();
  await assert.rejects(a.setEffort({sessionId, effort: "ultra"}), {code: "PI_EFFORT_UNSUPPORTED"});
  state.sessions.at(-1).setThinkingLevel = () => { state.sessions.at(-1).thinkingLevel = "low"; };
  await assert.rejects(a.setEffort({sessionId, effort: "max"}), {code: "PI_EFFORT_MISMATCH"});
  await assert.rejects(a.sessionPrompt({sessionId, text: "must not run"}), {code: "PI_EFFORT_MISMATCH"}); await a.close();
  const options = reasoningOpts(f, sdk); options.modelSource.models[0].reasoning = {mode: "disabled"};
  const disabled = new PiSdkAdapter(options); await disabled.start(); const created = await disabled.sessionNew();
  assert.equal(disabled.model.reasoning, false); assert.equal(created.currentEffort, null);
  await assert.rejects(disabled.setEffort({sessionId: created.sessionId, effort: "high"}), {code: "PI_EFFORT_UNSUPPORTED"}); await disabled.close();
});
test("explicit off-only manual calibration retains native none serialization capability", async t => {
  const f = await fixture(t); const {sdk} = stubSdk(); const options = reasoningOpts(f, sdk);
  options.modelSource.models[0].reasoning = {...manualEffort, levels: ["off"], defaultEffort: "off"};
  const a = new PiSdkAdapter(options); await a.start(); const created = await a.sessionNew();
  assert.equal(a.model.reasoning, true); assert.equal(a.model.thinkingLevelMap.off, "none"); assert.equal(created.currentEffort, "off"); await a.close();
});

function syntheticSse(chunks) {
  return new Response(chunks.map(value => `data: ${JSON.stringify(value)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}
const delta = (value, finish_reason = null) => ({ id: "synthetic", choices: [{ index: 0, delta: value, finish_reason }] });
async function realSyntheticAdapter(t, fetch, extra = {}) {
  const f = await fixture(t);
  const options = opts(f, null, { runtimePath, recoveryTransport: { fetch }, ...extra }); delete options.sdkLoader;
  const adapter = new PiSdkAdapter(options); t.after(() => adapter.close());
  await adapter.start(); const { sessionId } = await adapter.sessionNew();
  return { adapter, sessionId, ...f };
}
test("real fixed SDK normal SSE succeeds with one synthetic request", { skip: !runtimeDetection.compatible }, async t => {
  let calls = 0;
  const { adapter, sessionId } = await realSyntheticAdapter(t, async () => { calls++; return syntheticSse([delta({ content: "done" }), delta({}, "stop")]); });
  const result = await adapter.sessionPrompt({ sessionId, text: "synthetic input" });
  assert.equal(result.status, "completed"); assert.equal(result.text, "done"); assert.equal(calls, 1); assert.equal(result.executionEnded, true);
  assert.equal(adapter.session.settingsManager.getRetrySettings().enabled, false);
  assert.equal(adapter.session.settingsManager.getProviderRetrySettings().maxRetries, 2);
});
test("real fixed SDK content_filter fails without prompt replay or model change", { skip: !runtimeDetection.compatible }, async t => {
  let calls = 0;
  const { adapter, sessionId } = await realSyntheticAdapter(t, async () => { calls++; return syntheticSse([delta({}, "content_filter")]); });
  const result = await adapter.sessionPrompt({ sessionId, text: "synthetic input" });
  assert.equal(result.status, "failed"); assert.equal(calls, 1); assert.equal(result.errorInfo.category, "content_filter");
  assert.equal(result.errorInfo.httpStatus, 200); assert.equal(result.errorInfo.retryable, false); assert.equal(result.currentModel, "fixture-model");
});
test("real fixed SDK HTTP2 midstream failure keeps failure and never replays a completed write tool", { skip: !runtimeDetection.compatible }, async t => {
  let calls = 0, approvals = 0;
  const { adapter, sessionId, project } = await realSyntheticAdapter(t, async () => {
    if (++calls === 1) return syntheticSse([delta({ tool_calls: [{ index: 0, id: "write1", type: "function", function: { name: "mh_write_file", arguments: JSON.stringify({ path: "result.txt", content: "once" }) } }] }), delta({}, "tool_calls")]);
    let sent = false;
    return new Response(new ReadableStream({ pull(controller) {
      if (!sent) { sent = true; controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(delta({ content: "partial" }))}\n\n`)); }
      else controller.error(new Error("HTTP/2 stream failed"));
    } }), { headers: { "content-type": "text/event-stream" } });
  }, { executionMode: "project", onApproval: async () => { approvals++; return "allow_once"; } });
  const result = await adapter.sessionPrompt({ sessionId, text: "synthetic write" });
  assert.equal(result.status, "failed"); assert.equal(calls, 2); assert.equal(approvals, 1);
  assert.equal(await fs.readFile(path.join(project, "result.txt"), "utf8"), "once");
  assert.equal(result.executionEnded, true); assert.equal(result.errorInfo.httpStatus, 200);
  assert.equal(result.errorInfo.category, "transport");
  assert.equal(adapter.events.filter(e => e.params.normalized.kind === "tool_start").length, 1);
});

test("real fixed SDK generic body abort after HTTP200 is a failed stream with unknown initiator", { skip: !runtimeDetection.compatible }, async t => {
  let calls = 0;
  const { adapter, sessionId } = await realSyntheticAdapter(t, async () => {
    calls++;
    let sent = false;
    return new Response(new ReadableStream({ pull(controller) {
      if (!sent) { sent = true; controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(delta({ content: "partial" }))}\n\n`)); }
      else controller.error(Object.assign(new Error("Request aborted"), { name: "AbortError" }));
    } }), { headers: { "content-type": "text/event-stream" } });
  });
  const result = await adapter.sessionPrompt({ sessionId, text: "synthetic input" });
  assert.equal(result.status, "failed"); assert.equal(result.text, "partial"); assert.equal(calls, 1);
  assert.equal(result.errorInfo.httpStatus, 200); assert.equal(result.errorInfo.phase, "response_body");
  assert.equal(result.errorInfo.streamState, "interrupted"); assert.equal(result.errorInfo.abortSource, "unknown");
  assert.equal(result.errorInfo.category, "transport"); assert.equal(result.errorInfo.retries, 0);
});

test("raw SDK events retain names without requests, headers, images or full model context", async t => {
  const f = await fixture(t); const { sdk, state } = stubSdk(); const adapter = new PiSdkAdapter(opts(f, sdk));
  await adapter.start(); const { sessionId } = await adapter.sessionNew(); t.after(() => adapter.close());
  state.sessions[0].run = async () => {
    state.sessions[0].listener({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "private-user-context" }, { type: "image", data: "private-base64-image" }] }, headers: { authorization: "private-header" } });
    state.sessions[0].listener({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "visible-model-output" }], stopReason: "stop" } });
    state.sessions[0].listener({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "private-model-context" }] }] });
  };
  assert.equal((await adapter.sessionPrompt({ sessionId, text: "private-user-context" })).status, "completed");
  const diagnostics = JSON.stringify(adapter.events);
  for (const value of ["private-user-context", "private-base64-image", "private-model-context", "private-header"]) assert.equal(diagnostics.includes(value), false);
  assert.equal(adapter.events.find(event => event.params.normalized.kind === "message_snapshot").params.normalized.text, "visible-model-output");
  assert.ok(adapter.events.some(event => event.params.event?.type === "message_start"));
});

test("real fixed SDK serializes explicit image input exactly once without retaining image diagnostics", { skip: !runtimeDetection.compatible }, async t => {
  const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==" };
  let calls = 0, payload;
  const { adapter, sessionId } = await realSyntheticAdapter(t, async (_input, init) => {
    calls++; payload = JSON.parse(init.body);
    return syntheticSse([delta({ content: "done" }), delta({}, "stop")]);
  }, { modelSource: { id: "fixture", api: "openai-completions", baseUrl: "https://synthetic.invalid/v1", models: [{ id: "fixture-model", input: ["text", "image"] }], apiKey: "literal-fixture-secret" } });
  const result = await adapter.sessionPrompt({ sessionId, text: "synthetic-image-input", images: [image] });
  assert.equal(result.status, "completed"); assert.equal(calls, 1);
  const user = payload.messages.filter(message => message.role === "user");
  assert.equal(user.length, 1); assert.ok(Array.isArray(user[0].content));
  assert.equal(user[0].content.filter(content => content.type === "image_url").length, 1);
  assert.deepEqual(user[0].content.find(content => content.type === "image_url"), { type: "image_url", image_url: { url: `data:${image.mimeType};base64,${image.data}` } });
  assert.ok(user[0].content.some(content => content.type === "text" && content.text === "synthetic-image-input"));
  assert.equal(JSON.stringify(adapter.events).includes(image.data), false);
  assert.equal(JSON.stringify(adapter.events).includes("synthetic-image-input"), false);
});

test("fixed SDK cannot silently omit malformed image before a provider rejection", { skip: !runtimeDetection.compatible }, async t => {
  // Has a valid PNG signature but intentionally broken CRC. MH does not decode
  // images; fixed SDK resize must not turn this into a successful text-only turn.
  const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+c3ioAAAAASUVORK5CYII=" };
  let calls = 0, seenImage;
  const { adapter, sessionId } = await realSyntheticAdapter(t, async (_input, init) => {
    calls++;
    const payload = JSON.parse(init.body);
    seenImage = payload.messages.find(message => message.role === "user").content.find(content => content.type === "image_url");
    return new Response(JSON.stringify({ error: { type: "invalid_request_error", message: "Synthetic image decode rejected" } }), { status: 400, headers: { "content-type": "application/json", "x-should-retry": "true" } });
  }, { modelSource: { id: "fixture", api: "openai-completions", baseUrl: "https://synthetic.invalid/v1", models: [{ id: "fixture-model", input: ["text", "image"] }], apiKey: "literal-fixture-secret" } });
  assert.equal(adapter.session.settingsManager.getImageAutoResize(), false);
  const result = await adapter.sessionPrompt({ sessionId, text: "synthetic-bad-image", images: [image] });
  assert.equal(result.status, "failed"); assert.equal(calls, 1); assert.equal(result.errorInfo.httpStatus, 400); assert.equal(result.errorInfo.retryable, false);
  assert.equal(seenImage.image_url.url, `data:${image.mimeType};base64,${image.data}`);
  assert.equal(JSON.stringify(adapter.events).includes(image.data), false);
});

test('live permission changes reuse the same SDK session and enforce every existing tool', async t => {
  const f = await fixture(t), {sdk,state} = stubSdk(), a = new PiSdkAdapter(opts(f,sdk));
  t.after(()=>a.close()); await a.start(); const {sessionId} = await a.sessionNew();
  const tools = state.sessions[0].options.customTools, write = tools.find(x=>x.name==='mh_write_file'), read=tools.find(x=>x.name==='mh_read_file');
  const outside = path.join(f.root,'external.txt');
  a.setExecutionMode({executionMode:'full'});
  await write.execute('full-write',{path:outside,content:'authorized'});
  assert.match((await read.execute('full-read',{path:outside})).content[0].text,/^authorized(?:\n|$)/);
  a.setExecutionMode({executionMode:'read-only'});
  await assert.rejects(write.execute('denied-write',{path:outside,content:'denied'}),{code:'PI_TOOL_POLICY'});
  await assert.rejects(read.execute('denied-read',{path:outside}),{code:'PI_TOOL_POLICY'});
  assert.equal(await fs.readFile(outside,'utf8'),'authorized');
  assert.equal(a.sessionId,sessionId); assert.equal(state.sessions.length,1);
});
test('permission changes cancel a pending approval and late approval cannot perform the write', async t => {
  const f=await fixture(t),{sdk,state}=stubSdk(); let allow;
  const a=new PiSdkAdapter(opts(f,sdk,{executionMode:'project',onApproval:()=>new Promise(r=>{allow=r;})}));
  t.after(()=>a.close()); await a.start(); await a.sessionNew();
  const write=state.sessions[0].options.customTools.find(x=>x.name==='mh_write_file');
  const pending=write.execute('pending',{path:'pending.txt',content:'must not exist'});
  const rejected=assert.rejects(pending,e=>['ABORT_ERR','PI_PERMISSION_CHANGED'].includes(e.code));
  while(!allow) await new Promise(r=>setImmediate(r));
  a.setExecutionMode({executionMode:'full'}); allow('allow_once'); await rejected;
  await assert.rejects(fs.access(path.join(f.project,'pending.txt')));
  await write.execute('new-full',{path:'approved-new-call.txt',content:'new authorization'});
  assert.equal(await fs.readFile(path.join(f.project,'approved-new-call.txt'),'utf8'),'new authorization');
});
test('full-access shell runs a real command; project shell shows exact command and rejection prevents it', async t => {
  const f=await fixture(t),{sdk,state}=stubSdk();const approvals=[];
  const a=new PiSdkAdapter(opts(f,sdk,{executionMode:'full',onApproval:async p=>{approvals.push(p);return 'reject';}}));
  t.after(()=>a.close());await a.start();await a.sessionNew();
  const shell=state.sessions[0].options.customTools.find(x=>x.name==='mh_run_command');
  const cmd=`"${process.execPath}" -e "require('fs').writeFileSync('shell-marker.txt','yes')"`;
  const ran=await shell.execute('full-shell',{command:cmd});assert.equal(ran.details.exitCode,0);
  assert.equal(await fs.readFile(path.join(f.project,'shell-marker.txt'),'utf8'),'yes');assert.equal(approvals.length,0);
  await fs.unlink(path.join(f.project,'shell-marker.txt'));a.setExecutionMode({executionMode:'project'});
  await assert.rejects(shell.execute('project-shell',{command:cmd}),{code:'PI_APPROVAL_DENIED'});
  assert.equal(approvals[0].params.command,cmd);await assert.rejects(fs.access(path.join(f.project,'shell-marker.txt')));
});
test('downgrade terminates an active command and prevents its delayed side effect', async t => {
  const f=await fixture(t),{sdk,state}=stubSdk(),a=new PiSdkAdapter(opts(f,sdk,{executionMode:'full'}));
  t.after(()=>a.close());await a.start();await a.sessionNew();
  const shell=state.sessions[0].options.customTools.find(x=>x.name==='mh_run_command');
  const run=shell.execute('sleeping',{command:`"${process.execPath}" -e "require('fs').writeFileSync('started.txt','ready');setTimeout(()=>require('fs').writeFileSync('late.txt','bad'),1000)"`});
  const rejected=assert.rejects(run,{code:'PI_PERMISSION_CHANGED'});
  for(let n=0;n<300;n++){try{await fs.access(path.join(f.project,'started.txt'));break;}catch{}await new Promise(r=>setTimeout(r,10));}
  await fs.access(path.join(f.project,'started.txt'));a.setExecutionMode({executionMode:'project'});await rejected;
  await new Promise(r=>setTimeout(r,1100));await assert.rejects(fs.access(path.join(f.project,'late.txt')));
});
test('command timeout terminates process and does not claim success',async t=>{
  const f=await fixture(t),{sdk,state}=stubSdk(),a=new PiSdkAdapter(opts(f,sdk,{executionMode:'full'}));
  t.after(()=>a.close());await a.start();await a.sessionNew();
  const shell=state.sessions[0].options.customTools.find(x=>x.name==='mh_run_command');
  await assert.rejects(shell.execute('timeout',{command:`"${process.execPath}" -e "setTimeout(()=>{},10000)"`,timeoutMs:100}),{code:'PI_COMMAND_TIMEOUT'});
});

// A virtual clock crosses the old 180s deadline without a slow/sleeping test.
test("Pi unlimited turn survives three minutes and remains manually cancellable", async t => {
  const f = await fixture(t), {sdk, state} = stubSdk(), a = new PiSdkAdapter(opts(f, sdk));
  await a.start(); const {sessionId} = await a.sessionNew();
  const s = state.sessions[0]; let finish, calls = 0;
  s.run = () => { calls++; return new Promise(r => { finish = r; s.abortResolve = r; }); };
  t.mock.timers.enable({apis: ['setTimeout']});
  const run = a.sessionPrompt({sessionId, text: 'long coding task', timeoutMs: 0});
  t.mock.timers.tick(180001); await new Promise(setImmediate);
  assert.equal(a.promptInFlight, true); assert.notEqual(s.aborted, true); assert.equal(calls, 1);
  t.mock.timers.tick(3600000); await new Promise(setImmediate);
  assert.equal(a.promptInFlight, true); assert.notEqual(s.aborted, true);
  await a.sessionCancel(sessionId); const result = await run;
  assert.equal(result.status, 'interrupted'); assert.equal(result.errorInfo.category, 'cancelled');
  assert.notEqual(result.errorCode, 'PI_TURN_TIMEOUT'); assert.equal(calls, 1);
  finish(); t.mock.timers.reset(); await a.close();
});
for (const rejects of [false, true]) test(`Pi finite deadline reports timeout, never user interruption (abort rejects=${rejects})`, async t => {
  const f = await fixture(t), {sdk, state} = stubSdk(), a = new PiSdkAdapter(opts(f, sdk));
  await a.start(); const {sessionId} = await a.sessionNew(); const s = state.sessions[0]; let calls = 0;
  s.run = () => { calls++; return new Promise((resolve, reject) => { s.abortResolve = () => rejects ? reject(new Error('Request was aborted')) : resolve(); }); };
  t.mock.timers.enable({apis: ['setTimeout']});
  const run = a.sessionPrompt({sessionId, text: 'bounded task', timeoutMs: 250});
  t.mock.timers.tick(249); assert.notEqual(s.aborted, true);
  t.mock.timers.tick(1); const result = await run;
  assert.equal(result.status, 'failed'); assert.equal(result.errorCode, 'PI_TURN_TIMEOUT');
  assert.equal(result.stopReason, 'timeout'); assert.equal(result.errorInfo.category, 'timeout');
  assert.equal(result.errorInfo.executionEnded, true); assert.equal(result.errorInfo.retryable, false);
  assert.match(result.error, /0.25 秒/); assert.match(result.error, /已完成的改动不会撤销/); assert.equal(calls, 1);
  // A new turn does not inherit the old turn's timeout flag or timer.
  delete s.run; const next = await a.sessionPrompt({sessionId, text: 'explicit next task', timeoutMs: 0});
  assert.equal(next.status, 'completed'); assert.equal(next.errorCode, undefined);
  t.mock.timers.reset(); await a.close();
});
test("Pi timeout retains the executing slot until cancellation actually settles", async t => {
  const f = await fixture(t), {sdk, state} = stubSdk(), a = new PiSdkAdapter(opts(f, sdk));
  await a.start(); const {sessionId} = await a.sessionNew(); const s = state.sessions[0]; let finish;
  s.run = () => new Promise(r => {finish = r;}); // SDK abort acknowledges but prompt is still unwinding.
  t.mock.timers.enable({apis: ['setTimeout']});
  const run = a.sessionPrompt({sessionId, text: 'slow unwind', timeoutMs: 50});
  t.mock.timers.tick(50); await new Promise(setImmediate);
  assert.equal(a.promptInFlight, true);
  await assert.rejects(a.sessionPrompt({sessionId, text: 'overlap'}), {code: 'PI_BUSY'});
  finish(); assert.equal((await run).errorCode, 'PI_TURN_TIMEOUT');
  t.mock.timers.reset(); await a.close();
});
test("successful Pi completion clears its deadline before the next turn", async t => {
  const f = await fixture(t), {sdk, state} = stubSdk(), a = new PiSdkAdapter(opts(f, sdk));
  await a.start(); const {sessionId} = await a.sessionNew(); const s = state.sessions[0];
  t.mock.timers.enable({apis: ['setTimeout']});
  assert.equal((await a.sessionPrompt({sessionId, text: 'complete', timeoutMs: 50})).status, 'completed');
  s.run = () => new Promise(r => {s.abortResolve = r;});
  const next = a.sessionPrompt({sessionId, text: 'new long task', timeoutMs: 0});
  t.mock.timers.tick(180001); await new Promise(setImmediate);
  assert.notEqual(s.aborted, true); assert.equal(a.promptInFlight, true);
  await a.sessionCancel(sessionId); assert.equal((await next).status, 'interrupted');
  t.mock.timers.reset(); await a.close();
});
test("invalid Pi deadlines reject before a prompt and cannot overflow a Node timer", async t => {
  const f = await fixture(t), {sdk, state} = stubSdk(), a = new PiSdkAdapter(opts(f, sdk));
  await a.start(); const {sessionId} = await a.sessionNew(); let calls = 0;
  state.sessions[0].run = () => { calls++; };
  for (const timeoutMs of [-1, 0.1, '180000', NaN, Infinity, 86400001, 2147483648]) {
    await assert.rejects(a.sessionPrompt({sessionId, text: 'must not send', timeoutMs}), {code: 'PI_TIMEOUT_INVALID'});
  }
  assert.equal(calls, 0); assert.ok(!a.promptInFlight); await a.close();
});
test("manual cancellation before the deadline remains manual while SDK unwinds", async t => {
  const f = await fixture(t), {sdk, state} = stubSdk(), a = new PiSdkAdapter(opts(f, sdk));
  await a.start(); const {sessionId} = await a.sessionNew(); const s = state.sessions[0]; let finish;
  s.run = () => new Promise(r => {finish = r;});
  t.mock.timers.enable({apis: ['setTimeout']});
  const run = a.sessionPrompt({sessionId, text: 'cancel before deadline', timeoutMs: 50});
  await a.sessionCancel(sessionId); t.mock.timers.tick(100); finish(); const result = await run;
  assert.equal(result.status, 'interrupted'); assert.equal(result.errorInfo.category, 'cancelled');
  assert.equal(result.errorCode, undefined);
  t.mock.timers.reset(); await a.close();
});

test("threshold preflight compacts once before prompt and accounts SDK summary usage once", async t => {
  const f = await fixture(t), {sdk, state} = stubSdk(), a = new PiSdkAdapter(opts(f, sdk));
  await a.start(); const {sessionId} = await a.sessionNew(); t.after(() => a.close());
  const s = state.sessions[0], order = [];
  s.getContextUsage = () => ({tokens: a.options.piContextSnapshot.effective.compaction.triggerTokens});
  s.compact = async () => {
    order.push("compact");
    s.listener({type: "compaction_start"});
    s.listener({type: "compaction_end", result: {usage: {input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12}}});
  };
  s.run = async () => {order.push("prompt"); s.listener({type: "message_end", message: {role: "assistant", stopReason: "stop", usage: {input: 1, output: 1}}});};
  const result = await a.sessionPrompt({sessionId, text: "next"});
  assert.equal(result.status, "completed"); assert.deepEqual(order, ["compact", "prompt"]);
  assert.equal(a._compactionAttempts, 1); assert.equal(a._compactionAccounted, 1);
  assert.equal(result.usage.input, 11); assert.equal(result.usage.output, 3);
  assert.equal(a.events.filter(e => e.params.normalized.kind === "compaction_start").length, 1);
  assert.equal(a.events.filter(e => e.params.normalized.kind === "compaction_end").length, 1);
});

test("preflight compaction errors remain visible and allow prompt; disabled/below threshold do not compact", async t => {
  const f = await fixture(t), {sdk, state} = stubSdk(), a = new PiSdkAdapter(opts(f, sdk));
  await a.start(); const {sessionId} = await a.sessionNew(); t.after(() => a.close());
  const s = state.sessions[0], c = a.options.piContextSnapshot.effective.compaction; let compacted = 0;
  s.getContextUsage = () => ({tokens: c.triggerTokens});
  s.compact = async () => {compacted++; throw new Error("fixture summary failed");};
  assert.equal((await a.sessionPrompt({sessionId, text: "next"})).status, "completed");
  assert.equal(compacted, 1);
  assert.match(a.events.find(e => e.params.normalized.kind === "compaction_end").params.normalized.error, /fixture summary failed/);
  s.getContextUsage = () => ({tokens: c.triggerTokens - 1});
  await a.sessionPrompt({sessionId, text: "below"});
  c.enabled = false; s.getContextUsage = () => ({tokens: c.triggerTokens + 1});
  await a.sessionPrompt({sessionId, text: "disabled"}); assert.equal(compacted, 1);
});

test("cancellation in SDK compact startup aborts its late controller and never dispatches prompt", async t => {
  const f = await fixture(t), {sdk, state} = stubSdk(), a = new PiSdkAdapter(opts(f, sdk));
  await a.start(); const {sessionId} = await a.sessionNew(); t.after(() => a.close());
  const s = state.sessions[0]; let release, started, ready, active = false, aborted = 0, prompts = 0;
  const entered = new Promise(resolve => {ready = resolve;});
  s.getContextUsage = () => ({tokens: a.options.piContextSnapshot.effective.compaction.triggerTokens});
  s.abortCompaction = () => {if (active) aborted++;};
  s.compact = async () => {
    started = new Promise(resolve => {release = resolve;}); ready(); await started;
    active = true; s.listener({type: "compaction_start"});
    if (aborted) throw new Error("aborted late controller");
  };
  s.run = async () => {prompts++;};
  const run = a.sessionPrompt({sessionId, text: "cancel"}); await entered;
  const cancel = a.sessionCancel(sessionId); release();
  await cancel; assert.equal((await run).status, "interrupted");
  assert.equal(prompts, 0); assert.equal(aborted, 1);
});

test("real SDK request hook omits old recoverable results while leaving session history intact", {skip: !runtimeDetection.compatible}, async t => {
  let payload;
  const {adapter, sessionId} = await realSyntheticAdapter(t, async (_input, init) => {
    payload = JSON.parse(init.body); return syntheticSse([delta({content: "done"}), delta({}, "stop")]);
  });
  const manager = adapter.session.sessionManager;
  manager.appendMessage({role: "user", content: "first", timestamp: 0});
  manager.appendMessage({role: "assistant", content: [{type: "toolCall", id: "old-read", name: "mh_read_file", arguments: {path: "source.txt"}}],
    api: "openai-completions", provider: adapter.provider, model: adapter.currentModel, stopReason: "toolUse", timestamp: 0,
    usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}}});
  const original = "old-tool-result-body-".repeat(500);
  manager.appendMessage({role: "toolResult", toolCallId: "old-read", toolName: "mh_read_file", content: [{type: "text", text: original}], isError: false, timestamp: 0});
  manager.appendMessage({role: "user", content: "second", timestamp: 1});
  manager.appendMessage({role: "user", content: "third", timestamp: 2});
  const result = await adapter.sessionPrompt({sessionId, text: "fourth"});
  assert.equal(result.status, "completed", JSON.stringify(result));
  const sent = payload.messages.find(message => message.role === "tool");
  assert.match(sent.content, /mh_read_file path="source.txt" 已省略/);
  assert.equal(JSON.stringify(payload).includes(original), false);
  assert.equal(manager.buildSessionProjection().messages.find(message => message.role === "toolResult").content[0].text, original);
});

test("PiSdkAdapter scales requestRecovery.firstContentTimeoutMs from active currentEffort unless explicitly overridden", async t => {
  for (const [effort, expectedMs, overrideMs] of [
    ["low", 180000, undefined],
    ["high", 480000, undefined],
    ["max", 900000, undefined],
    ["max", 123, 123],
  ]) {
    const f = await fixture(t), { sdk, state } = stubSdk();
    const adapter = new PiSdkAdapter(opts(f, sdk, {
      effort,
      modelSource: {
        id: "fixture", api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", apiKey: "literal-fixture-secret",
        models: [{ id: "fixture-model", reasoning: { mode: "manual", api: "openai-completions", levels: ["low", "high", "max"], defaultEffort: "low", protocol: { thinkingFormat: "openai", supportsReasoningEffort: true } } }],
      },
      ...(overrideMs !== undefined ? { recoveryTransport: { firstContentTimeoutMs: overrideMs } } : {}),
    }));
    t.after(() => adapter.close());
    await adapter.start();
    const { sessionId } = await adapter.sessionNew();
    let observedTimeout = null;
    state.sessions[0].run = async () => {
      observedTimeout = adapter.requestRecovery?.firstContentTimeoutMs;
      endSnapshot(state.sessions[0], "ok");
    };
    const result = await adapter.sessionPrompt({ sessionId, text: "check timeout scaling" });
    assert.equal(result.status, "completed");
    assert.equal(observedTimeout, expectedMs);
  }
});
