"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { DshAcpAdapter } = require("../adapters/dsh-acp");
const flush = () => new Promise(resolve => setImmediate(resolve));
const messages = a => a.client.written.map(line => JSON.parse(line));
const model = '["synthetic-provider","synthetic-model"]';
const config = (selected = model, effort = "") => [
  { id: "model", category: "model", type: "select", currentValue: selected, options: [{ group: "synthetic-provider", options: [{ value: model, name: "Synthetic" }] }] },
  { id: "reasoning_effort", category: "thought_level", type: "select", currentValue: effort, options: [{ value: "", name: "Provider default" }, { value: "high", name: "High" }] },
];
async function reply(a, operation, result, error) {
  const start = messages(a).length;
  const pending = operation();
  await flush();
  const request = messages(a).slice(start).find(m => m.method);
  assert.ok(request, "operation must issue an RPC");
  a.client.ingestLine(JSON.stringify({ id: request.id, ...(error ? { error } : { result }) }));
  return { request, result: await pending };
}
async function fixture(t, options = {}) {
  const a = new DshAcpAdapter({ fake: true, cwd: process.cwd(), ...options });
  await a.start();
  a.initializeResult = { protocolVersion: 1, authMethods: [], agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {}, list: {}, close: {} } } };
  // Test cleanup only closes fake transport; explicit native close is tested below.
  t.after(() => { a.activeSessions.clear(); return a.close(); });
  return a;
}
test("DSH launch and initialize omit Grok extensions, fs and terminal claims", async t => {
  const a = await fixture(t);
  assert.deepEqual(a.argv(), ["--profile", "acp"]);
  assert.equal(a.command, "dsh");
  const { request } = await reply(a, () => a.initialize(), a.initializeResult);
  assert.deepEqual(request.params.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
  const count = messages(a).length;
  assert.deepEqual(await a.authenticate(), { methodId: null, result: { notRequired: true, providerAuthenticationVerified: false } });
  assert.equal(messages(a).length, count, "empty auth methods do not mean model credentials were checked");
  a.initializeResult.authMethods = [{ id: "future" }];
  await assert.rejects(a.authenticate(), { code: "AUTH_METHOD_UNSUPPORTED" });
});
test("DSH rejects unimplemented execution modes before spawning", async () => {
  for (const executionMode of ["read-only", "project", "full"]) {
    const a = new DshAcpAdapter({ fake: true, executionMode });
    await assert.rejects(a.start(), { code: "EXECUTION_MODE_UNSUPPORTED" });
    assert.equal(a.client, null);
  }
});
test("new is plain ACP and resume preserves exact ID without session/load", async t => {
  const a = await fixture(t);
  const cwd = process.cwd();
  const created = await reply(a, () => a.sessionNew({ cwd }), { sessionId: "exact-one", configOptions: config() });
  assert.deepEqual(created.request, { jsonrpc: "2.0", id: created.request.id, method: "session/new", params: { cwd, mcpServers: [] } });
  assert.equal(a.currentModel, model);
  const resumed = await reply(a, () => a.sessionLoad({ sessionId: "exact-two", cwd }), { configOptions: [] });
  assert.equal(resumed.request.method, "session/resume");
  assert.equal(resumed.result.sessionId, "exact-two", "Relay receives the acknowledged requested ID when native resume omits it");
  assert.deepEqual(resumed.request.params, { sessionId: "exact-two", cwd, mcpServers: [] });
  assert.equal(a.sessionId, "exact-two");
  assert.equal(a.currentModel, null, "resuming an empty route cannot retain a previous session model");
  assert.equal(messages(a).some(m => m.method === "session/load"), false);
  await assert.rejects(reply(a, () => a.sessionLoad({ sessionId: "requested", cwd }), { sessionId: "different", configOptions: [] }), { code: "SESSION_ID_MISMATCH" });
  assert.equal(a.sessionId, "exact-two");
  a.initializeResult.agentCapabilities.sessionCapabilities = {};
  await assert.rejects(a.sessionLoad({ sessionId: "exact-two", cwd }), { code: "SESSION_RESUME_UNSUPPORTED" });
});
test("opaque model and empty default effort are exact advertised config values", async t => {
  const a = await fixture(t);
  a.sessionId = "synthetic";
  a._captureSessionModelState({ configOptions: config() });
  const selected = await reply(a, () => a.setModel({ model }), { configOptions: config() });
  assert.equal(selected.request.method, "session/set_config_option");
  assert.deepEqual(selected.request.params, { sessionId: "synthetic", configId: "model", value: model });
  const effort = await reply(a, () => a.setEffort({ effort: "" }), { configOptions: config() });
  assert.equal(effort.request.params.value, "");
  assert.equal(a.currentEffort, "");
  const count = messages(a).length;
  await assert.rejects(a.setModel({ model: "synthetic-model" }), { code: "MODEL_UNAVAILABLE" });
  await assert.rejects(a.setEffort({ effort: "unadvertised" }), { code: "EFFORT_UNSUPPORTED" });
  assert.equal(messages(a).length, count);
  const pending = reply(a, () => a.setModel({ model }), { configOptions: [] });
  await assert.rejects(pending, { code: "MODEL_UNCONFIRMED" });
});
test("native config errors propagate and MCP SSE is refused", async t => {
  const a = await fixture(t);
  a._captureSessionModelState({ configOptions: config() });
  await assert.rejects(reply(a, () => a.setEffort({ effort: "high" }), null, { code: -32602, message: "native synthetic refusal" }), /native synthetic refusal/);
  await assert.rejects(a.sessionNew({ cwd: process.cwd(), mcpServers: [{ type: "sse", url: "http://synthetic.invalid" }] }), { code: "MCP_TRANSPORT_UNSUPPORTED" });
  await assert.rejects(a.sessionNew({ cwd: process.cwd(), yoloMode: true }), { code: "EXECUTION_MODE_UNSUPPORTED" });
});
test("only current owned session permission reaches callback; fs/terminal/elicitation rejected", async t => {
  let calls = 0;
  const a = await fixture(t, { onPermission: async () => { calls++; return { outcome: { outcome: "cancelled" } }; } });
  a.sessionId = "one"; a.activeSessions.add("one");
  await assert.rejects(a._onServerRequest("session/request_permission", { sessionId: "other", options: [] }, 1), { code: -32602 });
  for (const method of ["fs/read_text_file", "fs/write_text_file", "terminal/create", "x.ai/mcp/elicit"]) {
    await assert.rejects(a._onServerRequest(method, { sessionId: "one" }, 2), { code: -32601 });
  }
  assert.deepEqual(await a._onServerRequest("session/request_permission", { sessionId: "one", options: [] }, 3), { outcome: { outcome: "cancelled" } });
  assert.equal(calls, 1);
  a.metadataOnly = true;
  await assert.rejects(a._onServerRequest("session/request_permission", { sessionId: "one" }, 4), { code: -32601 });
  assert.equal(calls, 1);
});
test("list forwards cursor; close independently releases exact session before transport", async t => {
  const a = await fixture(t);
  const listed = await reply(a, () => a.sessionList({ cursor: "opaque-cursor" }), { sessions: [] });
  assert.deepEqual(listed.request.params, { cursor: "opaque-cursor" });
  a.activeSessions.add("one"); a.activeSessions.add("two"); a.sessionId = "two";
  const closed = await reply(a, () => a.sessionClose("one"), {});
  assert.deepEqual(closed.request.params, { sessionId: "one" });
  assert.equal(a.activeSessions.has("two"), true);
  assert.equal(a.sessionId, "two");
  await assert.rejects(a.sessionClose("unowned"), { code: "SESSION_NOT_OWNED" });
  const before = messages(a).length;
  const closing = a.close();
  await flush();
  const request = messages(a).slice(before).find(m => m.method === "session/close");
  assert.deepEqual(request.params, { sessionId: "two" });
  a.client.ingestLine(JSON.stringify({ id: request.id, result: {} }));
  const result = await closing;
  assert.equal(result.nativeSessionsClosed, true);
  assert.deepEqual(result.nativeSessionCloseResults.map(item => item.sessionId), ["one", "two"]);
  assert.equal(a.close(), closing, "cleanup is memoized");
});
test("failed native close is recorded and cleanup cannot claim verified", async t => {
  const a = await fixture(t);
  a.activeSessions.add("one");
  const closing = a.close();
  await flush();
  const request = messages(a).find(m => m.method === "session/close");
  a.client.ingestLine(JSON.stringify({ id: request.id, error: { code: -32603, message: "synthetic failure" } }));
  const result = await closing;
  assert.equal(result.nativeSessionsClosed, false);
  assert.equal(result.cleanupVerified, false);
  assert.equal(result.nativeSessionCloseResults[0].ok, false);
  assert.equal(a.activeSessions.has("one"), true);
  const before = messages(a).length, retry = a.close(); await flush();
  assert.notEqual(retry, closing);
  const requestAgain = messages(a).slice(before).find(m => m.method === "session/close");
  assert.equal(requestAgain.params.sessionId, "one");
  a.client.ingestLine(JSON.stringify({ id: requestAgain.id, result: {} }));
  assert.equal((await retry).nativeSessionsClosed, true);
});
test("unhandled permissions cancel and metadata-only prompt never reaches transport", async t => {
  const a = await fixture(t, { metadataOnly: true });
  await assert.rejects(a.sessionPrompt({ text: "must never be submitted" }), { code: "METADATA_ONLY" });
  assert.equal(messages(a).length, 0);
  a.metadataOnly = false; a.sessionId = "one"; a.activeSessions.add("one");
  assert.deepEqual(await a._onServerRequest("session/request_permission", { sessionId: "one", toolCall: { toolCallId: "opaque" }, options: [{ optionId: "allow-once", kind: "allow_once" }] }, 1), { outcome: { outcome: "cancelled" } });
});
test("observed child cleanup failure after root exit does not memoize a failed DSH close", async t => {
  const a = await fixture(t); let attempts = 0;
  a.client.close = async () => ++attempts === 1
    ? { exited: true, rootProcessExitConfirmed: true, processExitConfirmed: false, processTree: { observedReleased: false, remaining: [{ pid: 12345 }] } }
    : { exited: true, rootProcessExitConfirmed: true, processExitConfirmed: true, processTree: { observedReleased: true, remaining: [] } };
  const first = a.close(); assert.equal((await first).processExitConfirmed, false);
  const retry = a.close(); assert.notEqual(retry, first);
  assert.equal((await retry).processExitConfirmed, true); assert.equal(attempts, 2);
});
