"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { GrokAcpAdapter } = require("../adapters/grok-acp");

const flush = () => new Promise((resolve) => setImmediate(resolve));
const ingest = (adapter, message) => adapter.client.ingestLine(JSON.stringify(message));
const response = (adapter, id) => adapter.client.written.map((line) => JSON.parse(line)).find((message) => message.id === id);

async function fixture(t, options = {}) {
  const adapter = new GrokAcpAdapter({ fake: true, ...options });
  await adapter.start();
  adapter.sessionId = options.sessionId === undefined ? "sess-1" : options.sessionId;
  t.after(() => adapter.close());
  return adapter;
}

const formParams = (extra = {}) => ({
  sessionId: "sess-1",
  toolCallId: "tool-1",
  serverName: "fixture",
  message: "Need a value",
  mode: "form",
  requestedSchema: { type: "object", properties: { note: { type: "string" } }, additionalProperties: false },
  ...extra,
});

test("Grok elicitation rejects a mismatched session before the product callback", async (t) => {
  let called = false;
  const adapter = await fixture(t, { onInteractionRequest: () => { called = true; return { outcome: "accept" }; } });
  ingest(adapter, { id: 7, method: "x.ai/mcp/elicit", params: formParams({ sessionId: "other-session" }) });
  await flush();
  assert.equal(called, false);
  assert.equal(response(adapter, 7).error.code, -32602);
});

test("Grok form answers use outcome and keep the value off adapter events", async (t) => {
  const secret = "synthetic-grok-form-value";
  const events = [];
  const adapter = await fixture(t, {
    onEvent: (event) => events.push(event),
    onInteractionRequest: async () => ({ outcome: "accept", content: { note: secret } }),
  });
  ingest(adapter, { id: 8, method: "x.ai/mcp/elicit", params: formParams() });
  await flush();
  assert.deepEqual(response(adapter, 8).result, { outcome: "accept", content: { note: secret } });
  assert.equal(JSON.stringify(response(adapter, 8).result).includes("action"), false);
  assert.equal(JSON.stringify(events).includes(secret), false);
  assert.equal(JSON.stringify(adapter.events).includes(secret), false);
});

test("Grok decline and cancel stay distinct and URL accept carries no form content", async (t) => {
  for (const outcome of ["decline", "cancel"]) {
    const adapter = await fixture(t, { onInteractionRequest: async () => ({ outcome }) });
    ingest(adapter, { id: 9, method: "x.ai/mcp/elicit", params: formParams({ mode: "url", requestedSchema: undefined, url: "https://example.test/continue", elicitationId: "el-9" }) });
    await flush();
    assert.deepEqual(response(adapter, 9).result, { outcome });
  }
  const adapter = await fixture(t, { onInteractionRequest: async () => ({ outcome: "accept" }) });
  ingest(adapter, { id: 10, method: "x.ai/mcp/elicit", params: formParams({ mode: "url", requestedSchema: undefined, url: "https://example.test/continue", elicitationId: "el-10" }) });
  await flush();
  assert.deepEqual(response(adapter, 10).result, { outcome: "accept" });
});

test("Grok rejects Codex-shaped answers and a missing callback cancels instead of declining", async (t) => {
  const adapter = await fixture(t, { onInteractionRequest: async () => ({ action: "accept", content: { note: "leak" } }) });
  ingest(adapter, { id: 11, method: "x.ai/mcp/elicit", params: formParams() });
  await flush();
  assert.equal(response(adapter, 11).error.code, -32602);
  assert.equal(JSON.stringify(adapter.events).includes("leak"), false);

  const absent = await fixture(t);
  ingest(absent, { id: 12, method: "x.ai/mcp/elicit", params: formParams() });
  await flush();
  assert.deepEqual(response(absent, 12).result, { outcome: "cancel" });
  assert.ok(absent.events.some((event) => event.type === "mcp_elicit_unhandled"));
});

test("grok 1.0.44 underscore methods use the same form and completion path", async (t) => {
  let forwarded = null;
  const adapter = await fixture(t, {
    onInteractionRequest: async (request) => {
      forwarded = request.method;
      return { outcome: "accept", content: { note: "kept-on-wire" } };
    },
  });
  ingest(adapter, { id: 21, method: "_x.ai/mcp/elicit", params: formParams() });
  await flush();
  assert.equal(forwarded, "x.ai/mcp/elicit");
  assert.deepEqual(response(adapter, 21).result, { outcome: "accept", content: { note: "kept-on-wire" } });
  assert.ok(adapter.events.some((event) => event.type === "server_request" && event.method === "x.ai/mcp/elicit"));
  assert.equal(adapter.events.some((event) => event.method === "_x.ai/mcp/elicit"), false);

  ingest(adapter, { method: "_x.ai/mcp/elicit_complete", params: { sessionId: "sess-1", elicitationId: "el-21", serverName: "fixture" } });
  await flush();
  assert.equal(adapter.client.written.filter((line) => JSON.parse(line).id === undefined).length, 0);
  assert.ok(adapter.events.some((event) => event.type === "notification" && event.method === "x.ai/mcp/elicit_complete" && event.params.elicitationId === "el-21"));
  assert.ok(adapter.events.some((event) => event.type === "mcp_elicit_complete" && event.elicitationId === "el-21"));
  assert.equal(adapter.events.some((event) => event.method === "_x.ai/mcp/elicit_complete"), false);
});

test("Grok completion notification is recorded and does not invent an accept", async (t) => {
  let called = false;
  const adapter = await fixture(t, { onInteractionRequest: () => { called = true; } });
  ingest(adapter, { method: "x.ai/mcp/elicit_complete", params: { sessionId: "sess-1", elicitationId: "el-1", serverName: "fixture" } });
  await flush();
  assert.equal(called, false);
  assert.equal(adapter.client.written.length, 0);
  assert.ok(adapter.events.some((event) => event.type === "mcp_elicit_complete" && event.elicitationId === "el-1" && event.serverName === "fixture"));
});
