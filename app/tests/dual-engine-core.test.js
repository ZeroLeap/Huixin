"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createRelay } = require("../lib/relay");
const { tmpDir } = require("./helpers");
const { engineCapabilities } = require("../lib/engine-capabilities");
const { executionFromEvents, textFromEvents, toolsFromEvents, usageFromNative } = require("../lib/turn-view");

function setup(t, config = {}) {
  const dataDir = tmpDir("dual-engine-core");
  const calls = [];
  const source = { id: "source-test", revision: 1, api: "openai-completions", models: [{ id: "test-model" }], apiKey: "fixture-secret" };
  const sources = { get: id => id === source.id ? { ...source, apiKey: undefined } : null, resolve: async () => ({ ...source }), getModels: async () => source.models, list: async () => [] };
  const factory = (proto) => (opts) => {
    calls.push({ kind: "create", proto });
    let id; let cancelled = false;
    return { canSteer: true, client: { closed: false }, async start() {}, async initialize() {},
      async threadStart() { id = `native-${calls.length}`; return { thread: { id } }; },
      async threadResume(p) { id = p.threadId; calls.push({ kind: "resume", id }); },
      async sessionNew() { id = `pi-${calls.length}`; return { sessionId: id }; },
      async sessionLoad(p) { id = p.sessionId; calls.push({ kind: "resume", id }); return { sessionId: id }; },
      async runTurn() { return { status: "completed", text: "native" }; },
      async sessionPrompt(p) {
        const event = normalized => opts.onEvent({ type: "notification", method: "pi/event", params: { sessionId: id, turnId: "turn-pi", normalized } });
        event({ kind: "turn_started" });
        if (config.approval) {
          const answer = await opts.onApproval({ id: 11, method: "pi/tool/requestApproval", params: { sessionId: id, turnId: "turn-pi", toolName: "read", path: "sample.txt" } });
          calls.push({ kind: "decision", answer });
        }
        event({ kind: "message_delta", text: "pi answer" });
        return { status: cancelled ? "interrupted" : "completed", text: "pi answer" };
      },
      async sessionCancel() { cancelled = true; calls.push({ kind: "cancel", id }); },
      async close() { calls.push({ kind: "close", id }); if (config.closeError) throw new Error("close failed"); this.client.closed = true; },
      getApprovalDecisions() { return ["allow_once", "reject"]; },
    };
  };
  const relay = createRelay({ dataDir, modelSources: sources, schedules: { timer: false }, createCodex: factory("codex"), createPi: factory("pi-sdk"), ...config.options });
  relay.store.state.settings.autoCollectArtifacts = false;
  if (!config.closeError) t.after(() => relay.close());
  const create = engine => relay.createSession({ project: path.join(dataDir, "project"), engine, model: engine === "pi" ? "test-model" : null, sourceConnectionId: engine === "pi" ? source.id : null });
  return { relay, source, calls, create };
}

test("capabilities expose Pi restrictions without conflating engine with source", () => {
  assert.equal(engineCapabilities("pi-sdk").canSteer, true);
  assert.equal(engineCapabilities("pi-sdk").restrictionGuarantee, "controlled_tools");
  assert.equal(engineCapabilities("pi-sdk").mcp, false);
  assert.equal(engineCapabilities("unknown").resume, false);
});

test("native and embedded runtimes coexist, history reads neither create nor release engines", async t => {
  const { relay, create, calls } = setup(t);
  const pi = create("pi"); const codex = create("codex");
  await relay.send(pi.id, "one"); await relay.send(codex.id, "two");
  assert.equal(pi.messages.at(-1).status, "completed");
  assert.equal(codex.messages.at(-1).status, "completed");
  assert.equal(relay.runtimes.size, 2);
  assert.equal(calls.filter(c => c.kind === "close").length, 0);
  relay.getSession(pi.id); relay.snapshot();
  assert.equal(calls.filter(c => c.kind === "create").length, 2);
  assert.equal(relay.runtimeStatus().runtimes.every(r => r.state === "idle"), true);
});

test("explicit idle release preserves native ID and exact resume; healthy session reused", async t => {
  const { relay, create, calls } = setup(t);
  const session = create("pi");
  await relay.send(session.id, "one"); const nativeId = session.nativeId;
  await relay.send(session.id, "two");
  assert.equal(calls.filter(c => c.kind === "create").length, 1);
  await relay.releaseIdleRuntime(session.id);
  assert.equal(relay.runtimes.size, 0); assert.equal(session.nativeId, nativeId);
  await relay.send(session.id, "three");
  assert.equal(calls.find(c => c.kind === "resume").id, nativeId);
});

test("Pi approval survives view switch and cannot be idly released", async t => {
  const { relay, create, calls } = setup(t, { approval: true });
  const session = create("pi");
  const run = relay.send(session.id, "ask");
    for (let i = 0; !relay.getJob(session.id)?.pendingApprovals.size && i < 100; i++) await new Promise(r => setTimeout(r, 5));
    assert.ok(relay.getJob(session.id)?.pendingApprovals.size, JSON.stringify(session.messages.at(-1)));
  const pending = [...relay.getJob(session.id).pendingApprovals.values()][0];
  relay.getSession(session.id);
  assert.equal(relay.runtimeStatus().runtimes[0].state, "waiting_user");
  await assert.rejects(relay.releaseIdleRuntime(session.id), { statusCode: 409 });
  relay.respondApproval(session.id, pending.approvalId, "allow_once");
  await run;
  assert.equal(calls.find(c => c.kind === "decision").answer, "allow_once");
  assert.equal(session.messages.at(-1).status, "completed");
});

test("source revision and model cannot silently resume an existing Pi session", async t => {
  const { relay, create, source } = setup(t);
  const session = create("pi"); await relay.send(session.id, "one");
  assert.equal(session.sourceConnectionRevision, 1);
  source.revision = 2;
  await assert.rejects(relay.send(session.id, "two"), { statusCode: 409 });
  assert.throws(() => relay.patchSession(session.id, { model: "different" }), { statusCode: 409 });
  assert.equal(JSON.stringify(relay.snapshot()).includes("fixture-secret"), false);
});

test("stopping a Pi approval rejects the old card and cancels its explicit session", async t => {
  const { relay, create, calls } = setup(t, { approval: true });
  const session = create("pi");
  const run = relay.send(session.id, "ask");
  for (let i = 0; !relay.getJob(session.id)?.pendingApprovals.size && i < 100; i++) await new Promise(r => setTimeout(r, 5));
  assert.ok(relay.getJob(session.id)?.pendingApprovals.size);
  const card = [...relay.getJob(session.id).pendingApprovals.values()][0];
  await relay.stop(session.id); await run;
  assert.equal(calls.find(c => c.kind === "decision").answer, "reject");
  assert.throws(() => relay.respondApproval(session.id, card.approvalId, "allow_once"), { statusCode: 409 });
  // The rejected tool may finish before cancellation reaches the adapter; no new turn is started.
  assert.equal(calls.filter(c => c.kind === "create").length, 1);
  assert.equal(relay.getJob(session.id), null);
});

test("Pi binding survives native-engine handoff without inheriting its model or account", async t => {
  const { relay, create } = setup(t);
  const session = create("pi");
  await relay.send(session.id, "pi start"); const piNative = session.nativeId;
  await relay.send(session.id, "native review", { engine: "codex", model: "native-model" });
  assert.equal(session.sourceConnectionId, null);
  await relay.send(session.id, "pi continue", { engine: "pi", model: "test-model", sourceConnectionId: "source-test", executionMode: "project" });
  assert.equal(session.nativeId, piNative);
  assert.equal(session.messages.at(-1).status, "completed");
});

test("idle TTL and LRU reclaim only unused environments", async t => {
  let now = Date.now();
  const { relay, create } = setup(t, { options: { now: () => new Date(now) } });
  relay.store.state.settings.maxIdleRuntimes = 1;
  relay.store.state.settings.idleRuntimeTtlMs = 1000;
  const a = create("pi"); const b = create("codex");
  await relay.send(a.id, "one"); now += 1; await relay.send(b.id, "two");
  await relay.reapIdleRuntimes();
  assert.equal(relay.runtimes.has(a.id), false); assert.equal(relay.runtimes.has(b.id), true);
  now += 1001; await relay.reapIdleRuntimes(); assert.equal(relay.runtimes.size, 0);
});

test("close errors remain visible and do not claim resource release", async t => {
  const { relay, create, calls } = setup(t, { closeError: true });
  await relay.send(create("pi").id, "one"); await relay.send(create("codex").id, "two");
  await assert.rejects(relay.close(), AggregateError);
  assert.equal(calls.filter(c => c.kind === "close").length, 2);
  assert.equal(relay.runtimeStatus().runtimes.every(r => r.state === "release_failed"), true);
});

test("failed idle close can be retried while concurrent attempts share one close", async t => {
  const { relay, create } = setup(t);
  const session = create("pi"); await relay.send(session.id, "one");
  const adapter = relay.runtimes.get(session.id).adapter;
  let attempts = 0;
  adapter.close = async () => { attempts++; await new Promise(r => setImmediate(r)); if (attempts === 1) throw new Error("retryable close"); };
  const results = await Promise.allSettled([relay.releaseIdleRuntime(session.id), relay.releaseIdleRuntime(session.id)]);
  assert.equal(attempts, 1); assert.equal(results.every(r => r.status === "rejected"), true);
  assert.equal(relay.runtimeStatus().runtimes[0].state, "release_failed");
  await relay.releaseIdleRuntime(session.id);
  assert.equal(attempts, 2); assert.equal(relay.runtimes.size, 0);
});

test("Codex spawn failure preserves the startup error and does not strand the session", async t => {
  const { CodexAppServerAdapter } = require("../../probes/adapters/codex-app-server");
  const { relay, create } = setup(t, { options: {
    createCodex: opts => new CodexAppServerAdapter({
      ...opts, command: process.execPath, args: ["-e", ""], env: {},
      cwd: path.join(opts.cwd, "missing-cwd"),
    }),
  } });
  const session = create("codex");
  await relay.send(session.id, "startup");
  const msg = relay.getSession(session.id).messages.at(-1);
  assert.equal(msg.status, "failed");
  assert.equal(msg.errorCode, "PROCESS", msg.error);
  assert.match(msg.error, /ENOENT/);
  assert.match(msg.error, /项目目录/);
  assert.equal(relay.runtimes.has(session.id), false);
  assert.equal(relay.getJob(session.id), null);
});

test("native close result must confirm process exit before releasing runtime", async t => {
  const { relay, create } = setup(t);
  const session = create("codex"); await relay.send(session.id, "one");
  const adapter = relay.runtimes.get(session.id).adapter;
  adapter.close = async () => ({ closeRequested: true, exited: false, processExitConfirmed: false });
  await assert.rejects(relay.releaseIdleRuntime(session.id), { code: "RUNTIME_EXIT_UNCONFIRMED" });
  assert.equal(relay.runtimes.has(session.id), true);
  adapter.close = async () => ({ closeRequested: true, exited: true, processExitConfirmed: true, processTree: { supported: true, observedReleased: false, remaining: [{ pid: 123 }] } });
  await assert.rejects(relay.releaseIdleRuntime(session.id), { code: "RUNTIME_CHILD_EXIT_UNCONFIRMED" });
  assert.equal(relay.runtimes.has(session.id), true);
  adapter.close = async () => ({ closeRequested: true, exited: true, processExitConfirmed: true });
  await relay.releaseIdleRuntime(session.id);
  assert.equal(relay.runtimes.has(session.id), false);
});

for (const phase of ["start", "initialize", "stop_during_initialize"]) {
  test(`failed startup cleanup remains owned and retryable: ${phase}`, async t => {
    let attempts = 0;
    let enterInitialize; const entered = new Promise(resolve => { enterInitialize = resolve; });
    let finishInitialize; const gate = new Promise(resolve => { finishInitialize = resolve; });
    const { relay, create } = setup(t, { options: { createPi() { return {
      async start() { if (phase === "start") throw new Error("start failed"); },
      async initialize() {
        enterInitialize();
        if (phase === "initialize") throw new Error("initialize failed");
        if (phase === "stop_during_initialize") await gate;
      },
      async sessionCancel() {},
      async close() { attempts++; if (attempts === 1) throw new Error("first close failed"); },
    }; } } });
    const session = create("pi");
    const run = relay.send(session.id, "startup");
    if (phase === "stop_during_initialize") { await entered; await relay.stop(session.id); finishInitialize(); }
    await run;
    assert.equal(relay.getJob(session.id), null);
    assert.equal(relay.runtimeStatus().runtimes[0].state, "release_failed");
    assert.equal(attempts, 1, "the failed cleanup is retained rather than swallowed by a second abort");
    await relay.releaseIdleRuntime(session.id);
    assert.equal(attempts, 2);
    assert.equal(relay.runtimes.size, 0);
  });
}

test("terminal unobserved root exit releases host handle with an explicit coverage warning", async t => {
  const { relay, create } = setup(t);
  const session = create("codex"); await relay.send(session.id, "one");
  relay.runtimes.get(session.id).adapter.close = async () => ({ closeRequested: true, exited: true,
    processExitConfirmed: false, rootProcessExitConfirmed: true,
    processTree: { supported: true, terminalUnobservedExit: true, coverageIncomplete: true, observedReleased: false } });
  const result = await relay.releaseIdleRuntime(session.id);
  assert.equal(result.released, true);
  assert.equal(result.cleanupVerified, false);
  assert.equal(result.warning, "PROCESS_TREE_UNOBSERVED");
  assert.equal(relay.runtimes.size, 0);
  assert.equal(relay.runtimeStatus().warnings[0].sessionId, session.id);
  assert.equal(relay.runtimeStatus().warnings[0].code, "PROCESS_TREE_UNOBSERVED");
});

test("Pi deltas and tool results are scoped and normalized", () => {
  const ev = normalized => ({ type: "notification", method: "pi/event", params: { sessionId: "s", turnId: "t", normalized } });
  const events = [
    ev({ kind: "thinking_delta", messageIndex: 1, contentIndex: 0, text: "First I will inspect " }),
    ev({ kind: "thinking_end", messageIndex: 1, contentIndex: 0, text: "First I will inspect app/lib/spaces.js." }),
    ev({ kind: "tool_start", toolCallId: "read-1", name: "mh_read_file", detail: { path: "app/lib/spaces.js" } }),
    ev({ kind: "tool_result", toolCallId: "read-1", name: "mh_read_file", status: "completed", result: { content: [{ type: "text", text: "file content" }] } }),
    ev({ kind: "tool_start", toolCallId: "cmd-1", name: "mh_run_command", detail: { command: "node --test app/tests/spaces.test.js" } }),
    ev({ kind: "tool_result", toolCallId: "cmd-1", name: "mh_run_command", status: "completed", durationMs: 420, result: { content: [{ type: "text", text: "Exit code: 0\npass" }] } }),
    ev({ kind: "tool_start", toolCallId: "write-1", name: "mh_write_file", detail: { path: "app/lib/spaces.js" } }),
    ev({ kind: "tool_result", toolCallId: "write-1", name: "mh_write_file", status: "completed", result: { content: [{ type: "text", text: "Wrote app/lib/spaces.js" }] } }),
    ev({ kind: "message_delta", text: "hello" }),
    ev({ kind: "tool_start", toolCallId: "tool", name: "read" }),
    ev({ kind: "tool_result", toolCallId: "tool", status: "failed", result: "denied" }),
    ev({ kind: "usage", usage: { inputTokens: 3 } }),
  ];
  assert.equal(textFromEvents("pi", events, { sessionId: "s", turnId: "t" }, "pi-sdk"), "hello");
  assert.equal(textFromEvents("pi", events, { sessionId: "other" }, "pi-sdk"), "");
  assert.equal(toolsFromEvents("pi", events, "pi-sdk")[3].status, "failed");
  assert.equal(usageFromNative(null, events).inputTokens, 3);
  const exec = executionFromEvents("pi", events, { sessionId: "s", turnId: "t" }, "pi-sdk");
  assert.equal(exec.thoughts.length, 1);
  assert.equal(exec.thoughts[0].text, "First I will inspect app/lib/spaces.js.");
  assert.equal(exec.items[0].type, "read");
  assert.equal(exec.items[0].title, "app/lib/spaces.js");
  assert.equal(exec.items[1].type, "commandExecution");
  assert.equal(exec.items[1].command, "node --test app/tests/spaces.test.js");
  assert.equal(exec.items[1].exitCode, 0);
  assert.equal(exec.items[1].durationMs, 420);
  assert.equal(exec.items[2].type, "edit");
  assert.equal(exec.items[2].files[0].path, "app/lib/spaces.js");
  assert.equal(exec.counts.reads, 1);
  assert.equal(exec.counts.files, 1);
});
