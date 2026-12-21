"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { JsonRpcStdioClient } = require("../lib/jsonrpc-stdio");
const { CodexAppServerAdapter } = require("../adapters/codex-app-server");
const { GrokAcpAdapter } = require("../adapters/grok-acp");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { createRequire } = require("module");

const flush = () => new Promise((resolve) => setImmediate(resolve));
const messages = (client) => client.written.map((line) => JSON.parse(line));
const ingest = (client, message) => client.ingestLine(JSON.stringify(message));
async function codex(t, options = {}) {
  const adapter = new CodexAppServerAdapter({ fake: true, ...options });
  await adapter.start();
  t.after(() => adapter.close());
  return adapter;
}
async function startTurn(adapter) {
  const pending = adapter.runTurn({ threadId: "thread-a", text: "work", timeoutMs: 60000 });
  const start = messages(adapter.client).at(-1);
  ingest(adapter.client, { id: start.id, result: { turn: { id: "turn-a", status: "inProgress" } } });
  await flush();
  return { pending };
}

// Execute the real adapter module with a monotonic fake clock. This tests the
// remaining budget deterministically without sleeping or changing production APIs.
function timedCodex(options) {
  let now = 0;
  let nextTimer = 0;
  const timers = new Map();
  const filename = path.resolve(__dirname, "../adapters/codex-app-server.js");
  const module = { exports: {} };
  const load = vm.runInNewContext(`(function(require, module, exports) {\n${fs.readFileSync(filename, "utf8")}\n})`, {
    performance: { now: () => now },
    setTimeout(fn, ms) { const id = ++nextTimer; timers.set(id, { fn, at: now + ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
  }, { filename });
  load(createRequire(filename), module, module.exports);
  return {
    adapter: new module.exports.CodexAppServerAdapter({ fake: true, ...options }),
    timers,
    advance(ms) {
      now += ms;
      for (;;) {
        const due = [...timers].find(([, timer]) => timer.at <= now);
        if (!due) break;
        timers.delete(due[0]);
        due[1].fn();
      }
    },
  };
}

test("transport close rejects pending requests and prevents writes for both envelopes", async () => {
  for (const includeJsonrpc of [false, true]) {
    const client = new JsonRpcStdioClient({ fake: true, includeJsonrpc });
    client.start();
    const pending = client.request("test", {}, 60000);
    const rejected = assert.rejects(pending, /closed/);
    await client.close();
    await rejected;
    assert.equal(client.pending.size, 0);
    assert.equal(client.closed, true);
    const written = client.written.length;
    await assert.rejects(client.request("test", {}), /closed/);
    assert.equal(client.written.length, written);
    assert.equal(client.pending.size, 0);
  }
});

test("exit before turn/start acknowledgement rejects the RPC without lingering timeout", async (t) => {
  const adapter = await codex(t);
  const pending = adapter.runTurn({ threadId: "thread-a", text: "work" });
  const rejected = assert.rejects(pending, /exited/);
  adapter.client.proc.kill("SIGTERM");
  await rejected;
  assert.equal(adapter.client.pending.size, 0);
  assert.equal(adapter.waiters.size, 0);
});

test("exit after turn/start acknowledgement ends the turn as unconfirmed, preserving partial text", async (t) => {
  const adapter = await codex(t);
  const { pending } = await startTurn(adapter);
  ingest(adapter.client, { method: "item/agentMessage/delta", params: {
    threadId: "thread-a", turnId: "turn-a", itemId: "item-a", delta: "partial",
  } });
  adapter.client.proc.kill("SIGTERM");
  const turn = await pending;
  assert.equal(turn.failed, true);
  assert.equal(turn.completed, null);
  assert.equal(turn.status, null);
  assert.equal(turn.text, "partial");
  assert.match(turn.waitError, /结果尚未确认/);
  assert.equal(adapter.waiters.size, 0);
});

test("transport error ends an acknowledged Codex turn and marks the adapter unusable", async (t) => {
  const adapter = await codex(t);
  const { pending } = await startTurn(adapter);
  adapter.client._failTransport(new Error("test transport failure"));
  adapter._record({ type: "process_error", message: "test transport failure" });
  const turn = await pending;
  assert.equal(turn.failed, true);
  assert.equal(adapter.client.closed, true);
  assert.equal(adapter.waiters.size, 0);
});

test("a confirmed completion stays successful when the process exits afterwards", async (t) => {
  const adapter = await codex(t);
  const { pending } = await startTurn(adapter);
  ingest(adapter.client, { method: "turn/completed", params: {
    threadId: "thread-a", turn: { id: "turn-a", status: "completed" },
  } });
  adapter.client.proc.kill("SIGTERM");
  const turn = await pending;
  assert.equal(turn.failed, false);
  assert.equal(turn.status, "completed");
  assert.equal(adapter.waiters.size, 0);
});

test("a different turn completion cannot hide transport failure", async (t) => {
  const adapter = await codex(t);
  const { pending } = await startTurn(adapter);
  ingest(adapter.client, { method: "turn/completed", params: {
    threadId: "thread-a", turn: { id: "other-turn", status: "completed" },
  } });
  await adapter.close();
  assert.equal((await pending).failed, true);
  assert.equal(adapter.waiters.size, 0);
});

test("turn timeout clears its event waiter", async (t) => {
  const adapter = await codex(t);
  await assert.rejects(adapter.waitForTurnCompleted(1, 0, { threadId: "none" }), /timed out/);
  assert.equal(adapter.waiters.size, 0);
});

test("requestUserInput passes scope and emits the answer schema without invoking approvals", async (t) => {
  let seen;
  const adapter = await codex(t, {
    onApproval: () => assert.fail("input is not a permission request"),
    onUserInput: async (request) => {
      seen = request;
      return { answers: { choice: { answers: ["A"] } } };
    },
  });
  const params = { threadId: "thread-a", turnId: "turn-a", itemId: "item-a", isBlocking: false,
    questions: [{ id: "choice", header: "Pick", question: "A or B?", options: null }] };
  ingest(adapter.client, { id: 91, method: "item/tool/requestUserInput", params });
  await flush();
  assert.equal(seen.id, 91);
  assert.deepEqual(seen.params, params);
  assert.deepEqual(messages(adapter.client).find((m) => m.id === 91).result, { answers: { choice: { answers: ["A"] } } });
});

test("invalid input answers produce an RPC error and unsupported requests stay unsupported", async (t) => {
  const adapter = await codex(t, { onUserInput: async () => ({ answers: { q: { answers: [5] } } }) });
  ingest(adapter.client, { id: 92, method: "item/tool/requestUserInput", params: {} });
  ingest(adapter.client, { id: 93, method: "item/permissions/requestApproval", params: {} });
  ingest(adapter.client, { id: 94, method: "mcpServer/elicitation/request", params: {} });
  await flush();
  assert.equal(messages(adapter.client).find((m) => m.id === 92).error.code, -32602);
  for (const id of [93, 94]) assert.equal(messages(adapter.client).find((m) => m.id === id).error.code, -32601);
  const noHandler = await codex(t);
  ingest(noHandler.client, { id: 95, method: "item/tool/requestUserInput", params: {} });
  await flush();
  assert.equal(messages(noHandler.client).find((m) => m.id === 95).error.code, -32601);
});

test("late input answer after close is discarded without a second response or rejected handler", async (t) => {
  let answer;
  const adapter = await codex(t, { onUserInput: () => new Promise((resolve) => { answer = resolve; }) });
  ingest(adapter.client, { id: 96, method: "item/tool/requestUserInput", params: {} });
  await adapter.close();
  answer({ answers: {} });
  await flush();
  assert.equal(messages(adapter.client).some((m) => m.id === 96), false);
});

test("input answers reach the wire but never diagnostic or adapter events", async (t) => {
  const events = [];
  const secret = "synthetic-private-answer-123";
  const adapter = await codex(t, {
    onEvent: (event) => events.push(event),
    onUserInput: async () => ({ answers: { q: { answers: [secret] } } }),
  });
  ingest(adapter.client, { id: 97, method: "item/tool/requestUserInput", params: {
    questions: [{ id: "q", question: "Private input", isSecret: true }],
  } });
  await flush();
  assert.deepEqual(messages(adapter.client).find((m) => m.id === 97).result.answers.q.answers, [secret]);
  assert.equal(JSON.stringify(events).includes(secret), false);
  assert.equal(JSON.stringify(adapter.events).includes(secret), false);
  assert.equal(events.find((e) => e.type === "rpc_out" && e.message.id === 97).message.result.answers, "[REDACTED]");
});

test("native resolved request suppresses a late reply only for the matching thread and id", async (t) => {
  const answers = [];
  const adapter = await codex(t, { onUserInput: () => new Promise((resolve) => answers.push(resolve)) });
  ingest(adapter.client, { id: 98, method: "item/tool/requestUserInput", params: { threadId: "thread-a" } });
  ingest(adapter.client, { method: "serverRequest/resolved", params: { threadId: "thread-a", requestId: 98 } });
  answers[0]({ answers: {} });
  await flush();
  assert.equal(messages(adapter.client).some((m) => m.id === 98), false);
  assert.equal(adapter.client.serverRequests.size, 0);

  ingest(adapter.client, { id: 99, method: "item/tool/requestUserInput", params: { threadId: "thread-a" } });
  ingest(adapter.client, { method: "serverRequest/resolved", params: { threadId: "thread-b", requestId: 99 } });
  ingest(adapter.client, { method: "serverRequest/resolved", params: { threadId: "thread-a", requestId: "99" } });
  answers[1]({ answers: {} });
  await flush();
  assert.deepEqual(messages(adapter.client).find((m) => m.id === 99).result, { answers: {} });
  assert.equal(adapter.client.serverRequests.size, 0);
});

test("ACP disconnect preserves its envelope and cannot prove the native prompt ended", async (t) => {
  const adapter = new GrokAcpAdapter({ fake: true, executionMode: "read-only" });
  await adapter.start();
  t.after(() => adapter.close());
  const pending = adapter.sessionPrompt({ sessionId: "native-acp", text: "work" }, 60000);
  const sent = messages(adapter.client).at(-1);
  assert.equal(sent.jsonrpc, "2.0");
  assert.equal(sent.method, "session/prompt");
  adapter.client.proc.kill("SIGTERM");
  const turn = await pending;
  assert.equal(turn.failed, true);
  assert.equal(turn.stopReason, null);
  assert.match(turn.waitError, /exited/);
  assert.equal(turn.executionEnded, null);
  assert.equal(adapter.promptInFlight, true);
  await assert.rejects(adapter.sessionPrompt({ sessionId: "native-acp", text: "repeat" }), /one in-flight/);
  assert.equal(adapter.client.pending.size, 0);
});

test("both adapters finish first-stream checks promptly after closure", async (t) => {
  for (const Adapter of [CodexAppServerAdapter, GrokAcpAdapter]) {
    const adapter = new Adapter({ fake: true, executionMode: "read-only" });
    await adapter.start();
    t.after(() => adapter.close());
    await adapter.close();
    assert.equal(await adapter.waitForFirstStream(60000, 0), false);
  }
});

test("native child events cannot replace the parent active turn, model or approval item", async (t) => {
  const adapter = await codex(t);
  const { pending } = await startTurn(adapter);
  adapter.setExpectedApproval({ threadId: "thread-a" });
  ingest(adapter.client, { method: "turn/started", params: { threadId: "thread-child", turn: { id: "turn-child" } } });
  assert.equal(adapter.activeTurn.id, "turn-a");
  assert.equal(adapter.expectedApproval.turnId, undefined);
  ingest(adapter.client, { method: "turn/started", params: { threadId: "thread-a", turn: { id: "turn-a" } } });
  assert.equal(adapter.expectedApproval.turnId, "turn-a");
  ingest(adapter.client, { method: "thread/settings/updated", params: {
    threadId: "thread-a", threadSettings: { model: "parent-model", effort: "high" },
  } });
  for (const params of [
    { threadId: "thread-child", threadSettings: { model: "child-model", effort: "low" } },
    { threadSettings: { model: "ambiguous-model", effort: "low" } },
  ]) ingest(adapter.client, { method: "thread/settings/updated", params });
  ingest(adapter.client, { method: "thread/started", params: { thread: { id: "thread-child", model: "child-model" } } });
  ingest(adapter.client, { method: "item/started", params: {
    threadId: "thread-child", turnId: "turn-child", item: { id: "child-item", type: "commandExecution", command: "echo child" },
  } });
  assert.equal(adapter.currentModel, "parent-model");
  assert.equal(adapter.currentEffort, "high");
  assert.equal(adapter.itemIndex.has("child-item"), false);
  ingest(adapter.client, { method: "turn/completed", params: {
    threadId: "thread-a", turn: { id: "turn-a", status: "completed" },
  } });
  const turn = await pending;
  assert.equal(turn.confirmedModel, "parent-model");
  assert.equal(turn.confirmedEffort, "high");
});

test("thread start binds its response and resume scopes notifications before acknowledgement", async (t) => {
  const adapter = await codex(t);
  const start = adapter.threadStart({ cwd: "test" });
  const startRequest = messages(adapter.client).at(-1);
  ingest(adapter.client, { method: "thread/started", params: { thread: { id: "unrelated", model: "wrong" } } });
  assert.equal(adapter.currentModel, null);
  ingest(adapter.client, { id: startRequest.id, result: { thread: { id: "parent-start" }, model: "start-model" } });
  await start;
  assert.equal(adapter.currentThreadId, "parent-start");
  assert.equal(adapter.currentModel, "start-model");

  const resume = adapter.threadResume({ threadId: "parent-resume" });
  const resumeRequest = messages(adapter.client).at(-1);
  ingest(adapter.client, { method: "turn/started", params: { threadId: "child", turn: { id: "child-turn" } } });
  assert.equal(adapter.activeTurn, null);
  ingest(adapter.client, { method: "turn/started", params: { threadId: "parent-resume", turn: { id: "resumed-turn" } } });
  assert.equal(adapter.activeTurn.id, "resumed-turn");
  ingest(adapter.client, { id: resumeRequest.id, result: { thread: { id: "parent-resume" }, model: "resume-model" } });
  await resume;
  assert.equal(adapter.currentThreadId, "parent-resume");
  assert.equal(adapter.currentModel, "resume-model");
});

test("blocking human wait pauses the deadline and resumes only its remaining budget", async (t) => {
  let answer;
  const clock = timedCodex({ onUserInput: () => new Promise((resolve) => { answer = resolve; }) });
  const { adapter } = clock;
  await adapter.start();
  t.after(() => adapter.close());
  const waiting = adapter.waitForTurnCompleted(100, 0, { threadId: "thread-a", turnId: "turn-a" });
  const rejected = assert.rejects(waiting, /timed out/);
  clock.advance(60);
  const reply = adapter._onServerRequest("item/tool/requestUserInput", {
    threadId: "thread-a", turnId: "turn-a", isBlocking: true,
  }, 200);
  assert.equal(clock.timers.size, 0);
  clock.advance(1000);
  assert.equal(adapter.waiters.size, 1);
  answer({ answers: {} });
  await reply;
  clock.advance(39);
  assert.equal(adapter.waiters.size, 1);
  clock.advance(1);
  await rejected;
  assert.equal(clock.timers.size, 0);
  assert.equal(adapter.waiters.size, 0);
});

test("nonblocking and other-thread questions never pause the turn deadline", async (t) => {
  for (const params of [
    { threadId: "thread-a", turnId: "turn-a", isBlocking: false },
    { threadId: "child-thread", turnId: "turn-a", isBlocking: true },
  ]) {
    let answer;
    const clock = timedCodex({ onUserInput: () => new Promise((resolve) => { answer = resolve; }) });
    const { adapter } = clock;
    await adapter.start();
    t.after(() => adapter.close());
    const waiting = adapter.waitForTurnCompleted(100, 0, { threadId: "thread-a", turnId: "turn-a" });
    const rejected = assert.rejects(waiting, /timed out/);
    const reply = adapter._onServerRequest("item/tool/requestUserInput", params, 201);
    clock.advance(100);
    await rejected;
    answer({ answers: {} });
    await reply;
    assert.equal(clock.timers.size, 0);
  }
});

test("close ends a paused turn immediately and native request expiry resumes the budget", async (t) => {
  for (const close of [true, false]) {
    let answer;
    const clock = timedCodex({ onUserInput: () => new Promise((resolve) => { answer = resolve; }) });
    const { adapter } = clock;
    await adapter.start();
    t.after(() => adapter.close());
    adapter.currentThreadId = "thread-a";
    const waiting = adapter.waitForTurnCompleted(100, 0, { threadId: "thread-a", turnId: "turn-a" });
    const rejected = assert.rejects(waiting, close ? /连接已断开/ : /timed out/);
    const reply = adapter._onServerRequest("item/tool/requestUserInput", {
      threadId: "thread-a", turnId: "turn-a", // Older servers omit isBlocking.
    }, 202);
    clock.advance(1000);
    assert.equal(clock.timers.size, 0);
    if (close) await adapter.close();
    else {
      ingest(adapter.client, { method: "serverRequest/resolved", params: { threadId: "thread-a", requestId: 202 } });
      clock.advance(100);
    }
    await rejected;
    answer({ answers: {} });
    await reply;
    assert.equal(adapter.waiters.size, 0);
    assert.equal(clock.timers.size, 0);
  }
});
