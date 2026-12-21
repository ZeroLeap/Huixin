"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { CodexAppServerAdapter } = require("../adapters/codex-app-server");
const { GrokAcpAdapter } = require("../adapters/grok-acp");

const flush = () => new Promise(resolve => setImmediate(resolve));
function clock(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.mock.method(performance, "now", () => Date.now());
}
function complete(adapter) {
  adapter.client.ingestLine(JSON.stringify({ method: "turn/completed", params: {
    threadId: "thread", turn: { id: "turn", status: "completed" },
  } }));
}

test("runtime Codex turn with no total budget survives output and a long silent tool", async t => {
  clock(t);
  const adapter = new CodexAppServerAdapter({ fake: true, cwd: __dirname });
  await adapter.start();
  const pending = adapter.waitForTurnCompleted(0, 0, { threadId: "thread", turnId: "turn" });
  let settled = false; pending.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 200; i++) {
    t.mock.timers.tick(1000);
    adapter.client.ingestLine(JSON.stringify({ method: "item/agentMessage/delta", params: { threadId: "thread", turnId: "turn", delta: "x" } }));
  }
  t.mock.timers.tick(600000); await flush();
  assert.equal(settled, false);
  complete(adapter);
  assert.equal((await pending).status, "completed");
  t.mock.timers.reset(); await adapter.close();
});

test("Codex runTurn forwards zero budget while start acknowledgement remains bounded", async t => {
  clock(t);
  const adapter = new CodexAppServerAdapter({ fake: true, cwd: __dirname });
  await adapter.start();
  const pending = adapter.runTurn({ threadId: "thread", text: "fixture", timeoutMs: 0 });
  const sent = JSON.parse(adapter.client.written.at(-1));
  assert.equal(sent.method, "turn/start");
  assert.equal(adapter.client.pending.get(sent.id).timer !== null, true);
  adapter.client.ingestLine(JSON.stringify({ id: sent.id, result: { turn: { id: "turn", status: "inProgress" } } }));
  await flush(); t.mock.timers.tick(600000); await flush();
  assert.equal(adapter.waiters.size, 1);
  complete(adapter);
  assert.equal((await pending).executionEnded, true);
  t.mock.timers.reset(); await adapter.close();
});

for (const method of ["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval", "item/tool/requestUserInput", "mcpServer/elicitation/request"]) {
  test(`explicit Codex budget excludes human wait for ${method}`, async t => {
    clock(t);
    let answer;
    const response = new Promise(resolve => { answer = resolve; });
    const adapter = new CodexAppServerAdapter({ fake: true, cwd: __dirname,
      onApproval: () => response, onUserInput: () => response, onInteractionRequest: () => response });
    await adapter.start(); adapter.currentThreadId = "thread"; adapter.activeTurn = { id: "turn" };
    const pending = adapter.waitForTurnCompleted(100, 0, { threadId: "thread", turnId: "turn" });
    let settled = false; pending.then(() => { settled = true; }, () => { settled = true; });
    t.mock.timers.tick(20);
    adapter.client.ingestLine(JSON.stringify({ id: 90, method, params: { threadId: "thread", turnId: "turn", mode: "form" } }));
    t.mock.timers.tick(200000); await flush();
    assert.equal(settled, false, "human wait must not consume the execution budget");
    answer(method.includes("requestUserInput") ? { answers: {} } : method.includes("permissions") ? { permissions: {}, scope: "turn" } : method.includes("elicitation") ? { action: "cancel" } : "decline");
    await flush(); t.mock.timers.tick(20); complete(adapter);
    assert.equal((await pending).status, "completed");
    assert.equal(adapter.pendingUserInputs.size, 0);
    t.mock.timers.reset(); await adapter.close();
  });
}

test("runtime ACP prompt has no probe deadline but still rejects a broken transport", async t => {
  clock(t);
  const adapter = new GrokAcpAdapter({ fake: true, cwd: __dirname });
  await adapter.start();
  const pending = adapter.sessionPrompt({ sessionId: "session", text: "fixture", timeoutMs: 0 });
  let settled = false; pending.then(() => { settled = true; });
  t.mock.timers.tick(600000); await flush();
  assert.equal(settled, false);
  adapter.client.proc.kill();
  const result = await pending;
  assert.equal(result.executionEnded, null);
  assert.equal(result.failed, true);
  assert.equal(adapter.promptInFlight, true);
  t.mock.timers.reset(); await adapter.close();
});

for (const method of ["session/request_permission", "x.ai/mcp/elicit"]) {
  test(`explicit ACP budget excludes human wait for ${method}`, async t => {
    clock(t);
    let answer;
    const response = new Promise(resolve => { answer = resolve; });
    const adapter = new GrokAcpAdapter({ fake: true, cwd: __dirname, onPermission: () => response, onInteractionRequest: () => response });
    await adapter.start(); adapter.sessionId = "session";
    const pending = adapter.sessionPrompt({ sessionId: "session", text: "fixture" }, 100);
    const sent = JSON.parse(adapter.client.written.at(-1));
    let settled = false; pending.then(() => { settled = true; });
    t.mock.timers.tick(20);
    adapter.client.ingestLine(JSON.stringify({ id: 90, method, params: { sessionId: "session", mode: "form", options: [] } }));
    t.mock.timers.tick(200000); await flush();
    assert.equal(settled, false);
    answer(method === "session/request_permission" ? { outcome: { outcome: "cancelled" } } : { outcome: "cancel" });
    await flush(); t.mock.timers.tick(20);
    adapter.client.ingestLine(JSON.stringify({ id: sent.id, result: { stopReason: "end_turn" } }));
    assert.equal((await pending).executionEnded, true);
    t.mock.timers.reset(); await adapter.close();
  });
}

for (const kind of ["foreign-thread", "foreign-turn", "nonblocking"]) {
  test(`Codex ${kind} question does not pause the current turn`, async t => {
    clock(t);
    let answer;
    const adapter = new CodexAppServerAdapter({ fake: true, cwd: __dirname,
      onUserInput: () => new Promise(resolve => { answer = resolve; }) });
    await adapter.start(); adapter.currentThreadId = "thread"; adapter.activeTurn = { id: "turn" };
    const pending = adapter.waitForTurnCompleted(100, 0, { threadId: "thread", turnId: "turn" });
    const rejection = assert.rejects(pending, /timed out/);
    const request = adapter._onServerRequest("item/tool/requestUserInput", {
      threadId: kind === "foreign-thread" ? "other" : "thread",
      turnId: kind === "foreign-turn" ? "other" : "turn", isBlocking: kind !== "nonblocking",
    }, 91);
    t.mock.timers.tick(100); await rejection;
    answer({ answers: {} }); await request;
    t.mock.timers.reset(); await adapter.close();
  });
}

test("ACP explicit budget resumes after human answer and leaves an expired native execution unknown", async t => {
  clock(t);
  let answer;
  const adapter = new GrokAcpAdapter({ fake: true, cwd: __dirname,
    onPermission: () => new Promise(resolve => { answer = resolve; }) });
  await adapter.start(); adapter.sessionId = "session";
  const pending = adapter.sessionPrompt({ sessionId: "session", text: "fixture" }, 100);
  t.mock.timers.tick(40);
  const request = adapter._onServerRequest("session/request_permission", { sessionId: "session", options: [] }, 92);
  t.mock.timers.tick(200000);
  answer({ outcome: { outcome: "cancelled" } }); await request;
  t.mock.timers.tick(59); await flush();
  assert.equal(adapter.client.pending.size, 1);
  t.mock.timers.tick(1);
  const result = await pending;
  assert.equal(result.errorInfo.category, "timeout");
  assert.equal(result.executionEnded, null);
  assert.equal(adapter.promptInFlight, true);
  t.mock.timers.reset(); await adapter.close();
});

test("ACP foreign-session permission cannot pause the current prompt", async t => {
  clock(t);
  let answer;
  const adapter = new GrokAcpAdapter({ fake: true, cwd: __dirname,
    onPermission: () => new Promise(resolve => { answer = resolve; }) });
  await adapter.start(); adapter.sessionId = "session";
  const pending = adapter.sessionPrompt({ sessionId: "session", text: "fixture" }, 100);
  const request = adapter._onServerRequest("session/request_permission", { sessionId: "foreign", options: [] }, 93);
  t.mock.timers.tick(100);
  assert.equal((await pending).errorInfo.category, "timeout");
  answer({ outcome: { outcome: "cancelled" } }); await request;
  t.mock.timers.reset(); await adapter.close();
});

test("JSON-RPC session/new timeout surfaces redacted stderr tail for diagnosis", async t => {
  clock(t);
  const adapter = new GrokAcpAdapter({ fake: true, cwd: __dirname });
  await adapter.start();
  adapter.client.stderrChunks.push("booting language server...\nwaiting on MCP server foo\n");
  const pending = adapter.sessionNew({ cwd: __dirname, mcpServers: [] }, 100);
  const rejection = assert.rejects(pending, /session\/new timed out after 100ms \(booting language server\.\.\. \| waiting on MCP server foo\)/);
  t.mock.timers.tick(100);
  await rejection;
  t.mock.timers.reset(); await adapter.close();
});
