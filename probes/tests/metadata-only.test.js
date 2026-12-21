"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { GrokAcpAdapter } = require("../adapters/grok-acp");
const { CodexAppServerAdapter } = require("../adapters/codex-app-server");
const flush = () => new Promise(resolve => setImmediate(resolve));
const messages = adapter => adapter.client.written.map(line => JSON.parse(line));
const ingest = (adapter, message) => adapter.client.ingestLine(JSON.stringify(message));

async function fixture(t, options = {}) {
  const adapter = new GrokAcpAdapter({ fake: true, ...options });
  await adapter.start();
  adapter.sessionId = "metadata-session";
  t.after(() => adapter.close());
  return adapter;
}

test("metadata-only ACP advertises no filesystem or terminal capabilities even with full-mode overrides", async t => {
  const adapter = await fixture(t, { metadataOnly: true, executionMode: "full", terminalEnabled: true, fsWriteMode: "allow-in-project" });
  const pending = adapter.initialize();
  const request = messages(adapter).find(message => message.method === "initialize");
  ingest(adapter, { id: request.id, result: { protocolVersion: 1, agentInfo: { name: "synthetic" } } });
  await pending;
  assert.deepEqual(request.params.clientCapabilities.fs, { readTextFile: false, writeTextFile: false });
  assert.equal(request.params.clientCapabilities.terminal, false);
  assert.equal(adapter.terminals, null);
});

test("metadata-only ACP rejects every reverse request before filesystem, terminal, approval, or interaction dispatch", async t => {
  let sideEffects = 0;
  const adapter = await fixture(t, {
    metadataOnly: true,
    onPermission: async () => { sideEffects++; return { outcome: { outcome: "selected", optionId: "allow" } }; },
    onInteractionRequest: async () => { sideEffects++; return { outcome: "accept" }; }
  });
  adapter._fsRead = () => { sideEffects++; return { content: "must-not-be-read" }; };
  adapter._fsWrite = () => { sideEffects++; return {}; };
  adapter._handleTerminal = () => { sideEffects++; return {}; };
  const methods = ["fs/read_text_file", "fs/write_text_file", "fs/future_operation", "terminal/create", "terminal/output", "terminal/wait_for_exit", "terminal/kill", "terminal/release", "session/request_permission", "x.ai/mcp/elicit", "_x.ai/mcp/elicit", "tool/call", "unknown/interaction"];
  for (const [index, method] of methods.entries()) {
    const id = 200 + index;
    ingest(adapter, { id, method, params: { sessionId: adapter.sessionId, path: "synthetic-only", options: [{ optionId: "allow", kind: "allow_once" }] } });
    await flush();
    const response = messages(adapter).find(message => message.id === id);
    assert.equal(response && response.error && response.error.code, -32601, method);
    assert.match(response.error.message, /metadata-only/i, method);
    assert.equal(response.result, undefined, method);
  }
  assert.equal(sideEffects, 0);
  assert.equal(adapter.permissions.length, 0);
  assert.equal(adapter.events.filter(event => event.type === "metadata_request_denied").length, methods.length);
});

test("normal task ACP keeps filesystem capability and product approval/interaction routing", async t => {
  let approvals = 0, interactions = 0;
  const adapter = await fixture(t, {
    executionMode: "read-only",
    onPermission: async () => { approvals++; return { outcome: { outcome: "cancelled" } }; },
    onInteractionRequest: async () => { interactions++; return { outcome: "decline" }; }
  });
  const pending = adapter.initialize();
  const init = messages(adapter).find(message => message.method === "initialize");
  ingest(adapter, { id: init.id, result: { protocolVersion: 1 } });
  await pending;
  assert.deepEqual(init.params.clientCapabilities.fs, { readTextFile: true, writeTextFile: false });
  ingest(adapter, { id: 901, method: "session/request_permission", params: { sessionId: adapter.sessionId, options: [] } });
  ingest(adapter, { id: 902, method: "x.ai/mcp/elicit", params: { sessionId: adapter.sessionId, mode: "form" } });
  await flush();
  assert.equal(approvals, 1);
  assert.equal(interactions, 1);
  assert.deepEqual(messages(adapter).find(message => message.id === 901).result, { outcome: { outcome: "cancelled" } });
  assert.deepEqual(messages(adapter).find(message => message.id === 902).result, { outcome: "decline" });
});

test("metadata-only Codex rejects approval, user input, MCP elicitation and unknown tool requests without callbacks", async t => {
  let callbacks = 0;
  const adapter = new CodexAppServerAdapter({ fake: true, metadataOnly: true,
    onApproval: async () => { callbacks++; return "accept"; },
    onUserInput: async () => { callbacks++; return { answers: {} }; },
    onInteractionRequest: async () => { callbacks++; return { action: "accept", permissions: {} }; }
  });
  await adapter.start();
  t.after(() => adapter.close());
  for (const [index, method] of ["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval", "item/tool/requestUserInput", "mcpServer/elicitation/request", "item/tool/call", "fs/read_text_file"].entries()) {
    const id = 1000 + index;
    ingest(adapter, { id, method, params: { threadId: "synthetic", turnId: "no-prompt", mode: "form" } });
    await flush();
    const response = messages(adapter).find(message => message.id === id);
    assert.equal(response && response.error && response.error.code, -32601, method);
    assert.match(response.error.message, /metadata-only/i, method);
  }
  assert.equal(callbacks, 0);
  assert.equal(adapter.approvals.length, 0);
  assert.equal(adapter.pendingUserInputs.size, 0);
});

test("Codex forwards an explicit child env object without changing the parent environment", async t => {
  const parentEnvironment = process.env;
  const isolatedEnvironment = { MH_SYNTHETIC_CHILD_ONLY: "synthetic" };
  const adapter = new CodexAppServerAdapter({ fake: true, metadataOnly: true, env: isolatedEnvironment });
  await adapter.start();
  t.after(() => adapter.close());
  assert.ok(adapter.client.env === isolatedEnvironment, "explicit child env must be forwarded (values omitted)");
  assert.ok(process.env === parentEnvironment, "parent env object must be unchanged (values omitted)");
  assert.equal(process.env.MH_SYNTHETIC_CHILD_ONLY, undefined);
});
