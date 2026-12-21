"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { CodexAppServerAdapter } = require("../../probes/adapters/codex-app-server");
const { GrokAcpAdapter } = require("../../probes/adapters/grok-acp");
const { ALLOW_SESSION, acpApprovalDecisions, permissionOutcome } = require("../../probes/lib/approval");

// Fake transports record writes synchronously. One event-loop turn flushes async
// server-request callbacks without sleeping or starting an agent command line.
const flush = () => new Promise((resolve) => setImmediate(resolve));
const messages = (adapter) => adapter.client.written.map((line) => JSON.parse(line));

test("ACP decisions follow each request's exact native options", () => {
  assert.deepEqual(acpApprovalDecisions([
    { kind: "allow_once", optionId: "once" },
    { kind: "allow_always", optionId: "session" },
    { kind: "reject_once", optionId: "reject" },
  ]), ["allow_once", "allow_session", "reject"]);
  assert.deepEqual(acpApprovalDecisions([{ kind: "allow_once", optionId: "once" }]), ["allow_once", "reject"]);
  assert.deepEqual(acpApprovalDecisions([{ kind: "allow_always", optionId: "session" }]), ["allow_session", "reject"]);
  assert.deepEqual(acpApprovalDecisions([
    { kind: "allowAlways", optionId: "alias" },
    { kind: "allow_always" },
  ]), ["reject"]);
  assert.deepEqual(acpApprovalDecisions(null), ["reject"]);
});

test("ACP session choice selects allow_always without downgrading or guessing an option", () => {
  const selected = permissionOutcome(ALLOW_SESSION, [
    { kind: "allow_once", optionId: "once" },
    { kind: "allow_always", optionId: "remember" },
  ]);
  assert.equal(selected.ok, true);
  assert.deepEqual(selected.outcome, { outcome: "selected", optionId: "remember" });
  const unsupported = permissionOutcome(ALLOW_SESSION, [{ kind: "allow_once", optionId: "once" }]);
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.reason, "这个请求不支持总是允许");
  assert.deepEqual(unsupported.outcome, { outcome: "cancelled" });
});

test("ACP callback receives request decisions and sends the selected native option id", async (t) => {
  let request;
  const adapter = new GrokAcpAdapter({
    fake: true,
    onPermission: async (req) => {
      request = req;
      return permissionOutcome(ALLOW_SESSION, req.options);
    },
  });
  await adapter.start();
  t.after(() => adapter.close());
  adapter.client.ingestLine(JSON.stringify({
    jsonrpc: "2.0", id: 77, method: "session/request_permission",
    params: { sessionId: "native-acp", options: [{ kind: "allow_always", optionId: "native-remember" }] },
  }));
  await flush();
  assert.deepEqual(request.decisions, ["allow_session", "reject"]);
  assert.deepEqual(messages(adapter).find((msg) => msg.id === 77).result, {
    outcome: { outcome: "selected", optionId: "native-remember" },
  });
  assert.equal(adapter.canSteer, false);
  assert.equal(typeof adapter.turnSteer, "undefined");
});

test("Codex verified command and file approval types advertise and emit acceptForSession", async (t) => {
  const requests = [];
  const adapter = new CodexAppServerAdapter({
    fake: true,
    onApproval: async (req) => {
      requests.push(req);
      return "acceptForSession";
    },
  });
  await adapter.start();
  t.after(() => adapter.close());
  const methods = ["item/commandExecution/requestApproval", "item/fileChange/requestApproval"];
  methods.forEach((method, i) => adapter.client.ingestLine(JSON.stringify({
    id: 80 + i, method, params: { threadId: "thread-a", turnId: "turn-a", itemId: "item-a" },
  })));
  await flush();
  assert.equal(requests.length, 2);
  requests.forEach((req) => assert.deepEqual(req.decisions, ["allow_once", "allow_session", "reject"]));
  for (const id of [80, 81]) {
    assert.deepEqual(messages(adapter).find((msg) => msg.id === id).result, { decision: "acceptForSession" });
  }
  assert.deepEqual(adapter.getApprovalDecisions("unsupported/request"), []);
});

test("Codex disabled session capability omits it and does not send an invalid session approval", async (t) => {
  let request;
  const adapter = new CodexAppServerAdapter({
    fake: true, supportsSessionApproval: false,
    onApproval: async (req) => { request = req; return "acceptForSession"; },
  });
  await adapter.start();
  t.after(() => adapter.close());
  adapter.client.ingestLine(JSON.stringify({
    id: 82, method: "item/fileChange/requestApproval",
    params: { threadId: "thread-a", turnId: "turn-a", itemId: "item-a" },
  }));
  await flush();
  assert.deepEqual(request.decisions, ["allow_once", "reject"]);
  assert.deepEqual(messages(adapter).find((msg) => msg.id === 82).result, { decision: "decline" });
});

test("Codex steer wire binds new input to the expected running turn", async (t) => {
  const adapter = new CodexAppServerAdapter({ fake: true });
  await adapter.start();
  t.after(() => adapter.close());
  assert.equal(adapter.canSteer, true);
  const params = { threadId: "thread-a", expectedTurnId: "turn-a", input: [{ type: "text", text: "先别改 tests 目录" }] };
  const pending = adapter.turnSteer(params);
  const written = messages(adapter)[0];
  assert.equal(written.method, "turn/steer");
  assert.deepEqual(written.params, params);
  adapter.client.ingestLine(JSON.stringify({ id: written.id, result: { turnId: "turn-a" } }));
  assert.deepEqual(await pending, { turnId: "turn-a" });
});

test("Codex steer requires the turn precondition before sending an RPC", async (t) => {
  const adapter = new CodexAppServerAdapter({ fake: true });
  await adapter.start();
  t.after(() => adapter.close());
  await assert.rejects(adapter.turnSteer({ threadId: "thread-a", input: [{ type: "text", text: "x" }] }), {
    status: 400,
    message: "运行中插话需要会话 ID、正在执行的轮次 ID 和输入内容",
  });
  assert.deepEqual(messages(adapter), []);
});

test("Codex older-server method rejection disables future steer and gives queue fallback", async (t) => {
  const adapter = new CodexAppServerAdapter({ fake: true });
  await adapter.start();
  t.after(() => adapter.close());
  const params = { threadId: "thread-a", expectedTurnId: "turn-a", input: [{ type: "text", text: "x" }] };
  const pending = adapter.turnSteer(params);
  const written = messages(adapter)[0];
  adapter.client.ingestLine(JSON.stringify({ id: written.id, error: { code: -32601, message: "Method not found" } }));
  await assert.rejects(pending, { status: 409, fallback: "queue", message: "这个智能体不支持运行中插话" });
  assert.equal(adapter.canSteer, false);
  await assert.rejects(adapter.turnSteer(params), { status: 409, fallback: "queue" });
  assert.equal(messages(adapter).length, 1);
});

test("Codex stale-turn rejection keeps steer capability available for the next running turn", async (t) => {
  const adapter = new CodexAppServerAdapter({ fake: true });
  await adapter.start();
  t.after(() => adapter.close());
  const pending = adapter.turnSteer({ threadId: "thread-a", expectedTurnId: "stale", input: [{ type: "text", text: "x" }] });
  const written = messages(adapter)[0];
  adapter.client.ingestLine(JSON.stringify({ id: written.id, error: { code: -32600, message: "active turn mismatch" } }));
  await assert.rejects(pending, /active turn mismatch/);
  assert.equal(adapter.canSteer, true);
});
