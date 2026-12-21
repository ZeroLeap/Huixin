"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { createRequire } = require("module");
const { CodexAppServerAdapter } = require("../adapters/codex-app-server");
const { JsonRpcStdioClient } = require("../lib/jsonrpc-stdio");

const flush = () => new Promise((resolve) => setImmediate(resolve));
const ingest = (adapter, message) => adapter.client.ingestLine(JSON.stringify(message));
const writes = (adapter) => adapter.client.written.map((line) => JSON.parse(line));
const response = (adapter, id) => writes(adapter).find((message) => message.id === id);
async function fixture(t, options = {}) {
  const adapter = new CodexAppServerAdapter({ fake: true, ...options });
  await adapter.start();
  t.after(() => adapter.close());
  return adapter;
}
function clockAdapter(options) {
  let now = 0, nextId = 0;
  const timers = new Map();
  const filename = path.resolve(__dirname, "../adapters/codex-app-server.js");
  const mod = { exports: {} };
  const load = vm.runInNewContext(`(function(require,module,exports){\n${fs.readFileSync(filename, "utf8")}\n})`, {
    performance: { now: () => now },
    setTimeout(fn, ms) { const id = ++nextId; timers.set(id, { fn, at: now + ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
  }, { filename });
  load(createRequire(filename), mod, mod.exports);
  return { adapter: new mod.exports.CodexAppServerAdapter({ fake: true, ...options }), timers,
    advance(ms) {
      now += ms;
      for (;;) {
        const due = [...timers].find(([, timer]) => timer.at <= now);
        if (!due) break;
        timers.delete(due[0]);
        due[1].fn();
      }
    } };
}

test("permission requests use permission profiles, never command approval decisions", async (t) => {
  const seen = [];
  const adapter = await fixture(t, {
    onApproval: () => assert.fail("permission profile is not a command approval"),
    onInteractionRequest: async (request) => {
      seen.push(request);
      return { permissions: { network: { enabled: true } }, scope: "turn", strictAutoReview: true };
    },
  });
  const params = { threadId: "thread-a", turnId: "turn-a", itemId: "item-a", permissions: { network: { enabled: true } } };
  ingest(adapter, { id: 101, method: "item/permissions/requestApproval", params });
  await flush();
  assert.equal(seen[0].method, "item/permissions/requestApproval");
  assert.deepEqual(seen[0].params, params);
  assert.deepEqual(response(adapter, 101).result, {
    permissions: { network: { enabled: true } }, scope: "turn", strictAutoReview: true,
  });
  assert.equal(adapter.pendingUserInputs.size, 0);
});

test("permission cancellation returns an empty grant and session scopes remain exact", async (t) => {
  for (const result of [{ permissions: {}, scope: "turn" }, { permissions: {}, scope: "session" }]) {
    const adapter = await fixture(t, { onInteractionRequest: async () => result });
    ingest(adapter, { id: 102, method: "item/permissions/requestApproval", params: {} });
    await flush();
    assert.deepEqual(response(adapter, 102).result, result);
  }
  const adapter = await fixture(t, { onInteractionRequest: async () => ({ permissions: { network: null, fileSystem: null } }) });
  ingest(adapter, { id: 108, method: "item/permissions/requestApproval", params: {} });
  await flush();
  assert.deepEqual(response(adapter, 108).result, { permissions: { network: null, fileSystem: null }, scope: "turn" });
});

test("standard MCP form response reaches the wire while all form content and metadata are redacted", async (t) => {
  const events = [];
  const privateValue = "synthetic-elicitation-value";
  const privateMeta = "synthetic-private-metadata";
  const result = { action: "accept", content: { arbitraryField: privateValue }, _meta: { opaque: privateMeta } };
  const adapter = await fixture(t, { onEvent: (event) => events.push(event), onInteractionRequest: async () => result });
  ingest(adapter, { id: 103, method: "mcpServer/elicitation/request", params: {
    threadId: "thread-a", turnId: "turn-a", serverName: "test", mode: "form",
    message: "Fill details", requestedSchema: { type: "object", properties: {} },
  } });
  await flush();
  assert.deepEqual(response(adapter, 103).result, result);
  for (const secret of [privateValue, privateMeta]) {
    assert.equal(JSON.stringify(events).includes(secret), false);
    assert.equal(JSON.stringify(adapter.events).includes(secret), false);
  }
  assert.equal(result.content.arbitraryField, privateValue, "logging must not mutate the wire result");
});

test("URL elicitation supports accept, decline and cancel without implying external completion", async (t) => {
  for (const action of ["accept", "decline", "cancel"]) {
    const adapter = await fixture(t, { onInteractionRequest: async () => ({ action, content: null, _meta: null }) });
    ingest(adapter, { id: 104, method: "mcpServer/elicitation/request", params: {
      threadId: "thread-a", turnId: null, mode: "url", serverName: "test", elicitationId: "external",
      message: "Continue externally", url: "https://example.test/interaction",
    } });
    await flush();
    assert.deepEqual(response(adapter, 104).result, { action, content: null, _meta: null });
  }
});

test("malformed interaction results fail instead of inventing approval or leaking declined form data", async (t) => {
  const cases = [
    ["item/permissions/requestApproval", {}, { decision: "accept" }],
    ["item/permissions/requestApproval", {}, { permissions: {}, scope: "forever" }],
    ["item/permissions/requestApproval", {}, { permissions: {}, scope: "turn", strictAutoReview: "yes" }],
    ["mcpServer/elicitation/request", { mode: "form" }, { action: "accept", content: "wrong-root" }],
    ["mcpServer/elicitation/request", { mode: "form" }, { action: "decline", content: { value: "discard" } }],
    ["mcpServer/elicitation/request", { mode: "url" }, { action: "accept", content: { value: "not-a-form" } }],
    ["mcpServer/elicitation/request", { mode: "openai/form" }, { action: "accept", content: {} }],
  ];
  for (const [method, params, result] of cases) {
    const adapter = await fixture(t, { onInteractionRequest: async () => result });
    ingest(adapter, { id: 105, method, params });
    await flush();
    assert.equal(response(adapter, 105).error.code, -32602);
    assert.equal(adapter.pendingUserInputs.size, 0);
  }
});

test("absent handlers remain unsupported and unimplemented form extensions can only be cancelled", async (t) => {
  const adapter = await fixture(t);
  for (const method of ["item/permissions/requestApproval", "mcpServer/elicitation/request"]) {
    ingest(adapter, { id: method, method, params: { mode: "form" } });
    await flush();
    assert.equal(response(adapter, method).error.code, -32601);
  }
  const seen = [];
  const implemented = await fixture(t, { onInteractionRequest: (request) => {
    seen.push(request.params.mode);
    return { action: "cancel", content: null };
  } });
  for (const mode of ["openai/form", "openaiForm", "unknown"]) {
    ingest(implemented, { id: mode, method: "mcpServer/elicitation/request", params: { mode } });
    await flush();
    assert.deepEqual(response(implemented, mode).result, { action: "cancel", content: null, _meta: null });
  }
  assert.deepEqual(seen, ["openai/form", "openaiForm", "unknown"]);
  const initializing = implemented.initialize();
  const init = writes(implemented).at(-1);
  assert.equal(init.params.capabilities, undefined, "do not advertise unimplemented form extensions");
  ingest(implemented, { id: init.id, result: { userAgent: "fake" } });
  await initializing;
});

test("native resolution and disconnect suppress late elicitation and permission replies", async (t) => {
  for (const method of ["mcpServer/elicitation/request", "item/permissions/requestApproval"]) {
    for (const disconnect of [false, true]) {
    let reply;
    const adapter = await fixture(t, { onInteractionRequest: () => new Promise((resolve) => { reply = resolve; }) });
    ingest(adapter, { id: 106, method, params: { threadId: "thread-a", mode: "form" } });
    if (disconnect) await adapter.close();
    else ingest(adapter, { method: "serverRequest/resolved", params: { threadId: "thread-a", requestId: 106 } });
    reply(method.startsWith("mcp") ? { action: "cancel", content: null, _meta: null } : { permissions: {}, scope: "turn" });
    await flush();
    assert.equal(response(adapter, 106), undefined);
    assert.equal(adapter.client.serverRequests.size, 0);
    assert.equal(adapter.pendingUserInputs.size, 0);
    }
  }
});

test("permission and nullable-turn elicitation pause only the current turn budget", async (t) => {
  for (const method of ["item/permissions/requestApproval", "mcpServer/elicitation/request"]) {
    let reply;
    const clock = clockAdapter({ onInteractionRequest: () => new Promise((resolve) => { reply = resolve; }) });
    const { adapter } = clock;
    await adapter.start();
    t.after(() => adapter.close());
    adapter.currentThreadId = "thread-a";
    adapter.activeTurn = { id: "turn-a" };
    const waiting = adapter.waitForTurnCompleted(100, 0, { threadId: "thread-a", turnId: "turn-a" });
    const rejected = assert.rejects(waiting, /timed out/);
    clock.advance(60);
    const pending = adapter._onServerRequest(method, {
      threadId: "thread-a", turnId: method.startsWith("mcp") ? null : "turn-a", mode: "form",
    }, 107);
    clock.advance(1000);
    assert.equal(adapter.waiters.size, 1);
    assert.equal(clock.timers.size, 0);
    reply(method.startsWith("mcp") ? { action: "cancel", content: null, _meta: null } : { permissions: {}, scope: "turn" });
    await pending;
    clock.advance(39);
    assert.equal(adapter.waiters.size, 1);
    clock.advance(1);
    await rejected;
    assert.equal(adapter.waiters.size, 0);
  }
});

test("optional RPC wrappers preserve native schema and scope, and reload omits params", async (t) => {
  const adapter = await fixture(t);
  const cases = [
    ["skillsList", "skills/list", { cwds: ["project"], forceReload: true }, { data: [{ cwd: "project", skills: [], errors: [] }] }],
    ["mcpServerStatusList", "mcpServerStatus/list", { threadId: "thread-a", serverName: "test", cursor: "next", limit: 5 }, { data: [], nextCursor: null }],
    ["mcpServerToolCall", "mcpServer/tool/call", { threadId: "thread-a", server: "test", tool: "echo", arguments: { value: "hello" } }, { content: [], isError: false }],
  ];
  for (const [name, method, params, result] of cases) {
    const pending = adapter[name](params);
    const sent = writes(adapter).at(-1);
    assert.equal(sent.method, method);
    assert.deepEqual(sent.params, params);
    assert.equal(adapter.nativeCapabilities[method], undefined);
    ingest(adapter, { id: sent.id, result });
    assert.deepEqual(await pending, result);
    assert.equal(adapter.nativeCapabilities[method], true);
  }
  const reload = adapter.reloadMcpConfig();
  const sent = writes(adapter).at(-1);
  assert.equal(sent.method, "config/mcpServer/reload");
  assert.equal(Object.hasOwn(sent, "params"), false);
  ingest(adapter, { id: sent.id, result: {} });
  await reload;
  await assert.rejects(adapter.mcpServerToolCall({ server: "test", tool: "echo" }), (err) => err.status === 400);
});

test("unknown-method capability fallback is explicit, connection-scoped, and does not mask other errors", async (t) => {
  const adapter = await fixture(t);
  const missing = adapter.skillsList();
  const rejected = assert.rejects(missing, (err) => err.status === 501 && err.capability === "skills/list");
  ingest(adapter, { id: writes(adapter).at(-1).id, error: { code: -32601, message: "method not found" } });
  await rejected;
  assert.equal(adapter.nativeCapabilities["skills/list"], false);
  const count = writes(adapter).length;
  await assert.rejects(adapter.skillsList(), (err) => err.status === 501);
  assert.equal(writes(adapter).length, count);
  const invalid = adapter.mcpServerStatusList();
  const invalidRejected = assert.rejects(invalid, (err) => err.rpcError.code === -32602 && err.status !== 501);
  ingest(adapter, { id: writes(adapter).at(-1).id, error: { code: -32602, message: "invalid params" } });
  await invalidRejected;
  assert.equal(adapter.nativeCapabilities["mcpServerStatus/list"], undefined);
  await adapter.close();
  await adapter.start();
  assert.equal(adapter.nativeCapabilities["skills/list"], undefined);
});

test("Codex runtime config and ACP MCP environment/header values are wire-only", async (t) => {
  for (const method of ["thread/start", "thread/resume", "session/new", "session/load"]) {
    const events = [];
    const secret = "synthetic-runtime-environment-value";
    const client = new JsonRpcStdioClient({ fake: true, onEvent: (event) => events.push(event) });
    client.start();
    t.after(() => client.close());
    const params = method.startsWith("thread/")
      ? { threadId: "thread-a", config: { mcp_servers: { test: { env: { ARBITRARY_NAME: secret }, http_headers: { Custom: secret } } } } }
      : { sessionId: "session-a", mcpServers: [{ name: "test", env: [{ name: "ARBITRARY_NAME", value: secret }], headers: [{ name: "Custom", value: secret }] }] };
    const pending = client.request(method, params);
    const sent = JSON.parse(client.written.at(-1));
    assert.deepEqual(sent.params, params);
    assert.equal(JSON.stringify(events).includes(secret), false);
    client.ingestLine(JSON.stringify({ id: sent.id, result: {} }));
    await pending;
  }
});
