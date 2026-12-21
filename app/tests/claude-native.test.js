"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { ClaudeSession, mcpConfig, nativeCommand } = require("../lib/claude-acp-shim");
const id = "22e78199-5bef-488d-8c5e-4e52f309ba7a";
function fixture(options = {}) {
  const output = [], writes = []; let argv;
  const child = new EventEmitter(); child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => { child.killed = true; };
  child.stdin.on("data", bytes => { for (const line of bytes.toString().trim().split("\n")) writes.push(JSON.parse(line)); });
  const s = new ClaudeSession({ id, command: "claude.exe", notify: e => output.push(e), spawn: (_cmd, args) => { argv = args; return child; }, ...options });
  return { s, child, writes, output, get args() { return argv; }, async start() { const p = s.start(); s.receive({ type: "control_response", response: { subtype: "success", request_id: writes[0].request_id, response: { models: [{ value: "sonnet", displayName: "Sonnet" }] } } }); await p; } };
}
test("native handshake and isolated MCP configuration; explicit UUID resume", async () => {
  const f = fixture({ resume: true, executionMode: "read-only", mcpServers: [{ name: "local", command: "node", args: ["fixture.js"], env: [{ name: "TEST", value: "1" }] }] });
  await f.start(); assert.ok(f.args.includes(`--resume=${id}`)); assert.ok(!f.args.includes("--continue")); assert.ok(f.args.includes("--strict-mcp-config")); assert.ok(f.args.includes("Read,Glob,Grep,WebFetch,WebSearch"));
  assert.equal(f.s.state().models.availableModels[0].modelId, "sonnet"); f.s.close();
});
test("stream text is not duplicated by full assistant and result", async () => {
  const f = fixture(); await f.start(); const p = f.s.prompt([{ type: "text", text: "test" }]);
  f.s.receive({ type: "stream_event", session_id: id, event: { delta: { type: "text_delta", text: "hello" } } });
  f.s.receive({ type: "assistant", session_id: id, message: { content: [{ type: "text", text: "hello" }] } });
  f.s.receive({ type: "result", session_id: id, subtype: "success", result: "hello" });
  assert.equal((await p).stopReason, "end_turn"); assert.equal(f.output.length, 1); f.s.close();
});
test("permission waits for explicit once decision; no session grant", async () => {
  let decide; const f = fixture({ ask: () => new Promise(r => { decide = r; }) }); await f.start(); const p = f.s.prompt([{ type: "text", text: "test" }]);
  const permission = f.s.permission({ type: "control_request", request_id: "p1", request: { subtype: "can_use_tool", tool_name: "Write", input: { file_path: "synthetic" } } });
  assert.equal(f.writes.filter(x => x.type === "control_response").length, 0);
  decide({ outcome: { outcome: "selected", optionId: "allow_once" } }); await permission;
  const r = f.writes.at(-1).response.response; assert.equal(r.behavior, "allow"); assert.equal(r.updatedPermissions, undefined);
  f.s.receive({ type: "result", session_id: id, subtype: "success" }); await p; f.s.close();
});
test("cancelled native permission cannot write late approval", async () => {
  let decide; const f = fixture({ ask: () => new Promise(r => { decide = r; }) }); await f.start(); const p = f.s.prompt([{ type: "text", text: "test" }]);
  const permission = f.s.permission({ request_id: "p1", request: { subtype: "can_use_tool", tool_name: "Write", input: {} } });
  f.s.receive({ type: "control_cancel_request", request_id: "p1" }); decide({ outcome: { outcome: "selected", optionId: "allow_once" } }); await permission;
  assert.equal(f.writes.filter(x => x.type === "control_response").length, 0); f.s.receive({ type: "result", subtype: "success" }); await p; f.s.close();
});
test("failure result and child exit fail pending turn", async () => {
  const f = fixture(); await f.start(); const p = f.s.prompt([{ type: "text", text: "test" }]);
  f.s.receive({ type: "result", subtype: "success", is_error: true }); await assert.rejects(p, /执行失败/);
  const p2 = f.s.prompt([{ type: "text", text: "again" }]); f.child.emit("exit", 1, null); await assert.rejects(p2, /连接断开/); assert.equal(f.s.dead, true);
});
test("cross-session output aborts; child text is not parent text", async () => {
  const f = fixture(); await f.start(); const p = f.s.prompt([{ type: "text", text: "test" }]);
  f.s.receive({ type: "assistant", session_id: id, parent_tool_use_id: "child", message: { content: [{ type: "text", text: "not parent" }] } }); assert.equal(f.output.length, 0);
  f.s.receive({ type: "assistant", session_id: "wrong" }); await assert.rejects(p, /不同会话/);
});
test("MCP unsupported transports and shell wrappers fail explicitly", () => {
  assert.throws(() => mcpConfig([{ name: "bad", type: "websocket" }]), /不支持/);
  assert.throws(() => nativeCommand("claude.cmd"), /原生/);
  assert.throws(() => new ClaudeSession({ id: "--continue" }), /UUID/);
});
test("session MCP status reads the existing child and forwards only public connected tool names", async t => {
  const f = fixture();
  t.after(() => f.s.close());
  await assert.rejects(f.s.readMcpStatus(), /连接/);
  await f.start();
  const request = f.s.readMcpStatus();
  const query = f.writes.at(-1);
  assert.equal(query.type, "control_request");
  assert.deepEqual(query.request, { subtype: "mcp_status" });
  f.s.receive({ type: "control_response", response: { subtype: "success", request_id: query.request_id, response: { mcpServers: [
    { name: "studio", status: "connected", config: { env: { KEY: "private-fixture" } }, tools: [{ name: "read", secret: "private-fixture" }] },
    { name: "needs-login", status: "needs-auth", error: "private-fixture", tools: [{ name: "obsolete" }] },
    { name: "unreported", status: "connected" },
    { name: "empty", status: "connected", tools: [] },
  ] } } });
  assert.deepEqual(await request, { servers: [
    { name: "studio", status: "connected", tools: [{ name: "read" }] },
    { name: "needs-login", status: "needs-auth" }, { name: "unreported", status: "connected" },
    { name: "empty", status: "connected", tools: [] },
  ] });
  assert.deepEqual(f.output, []);
  assert.deepEqual(f.writes.map(item => item.type), ["control_request", "control_request"]);
  f.s.close();
  await assert.rejects(f.s.readMcpStatus(), /连接/);
});
test("malformed or rejected MCP status responses never expose raw errors or imply an empty list", async t => {
  const f = fixture();
  t.after(() => f.s.close());
  await f.start();
  for (const response of [{ subtype: "success", response: {} }, { subtype: "unknown", response: { mcpServers: [] } }, { subtype: "error", error: "private-fixture" }]) {
    const query = f.s.readMcpStatus();
    f.s.receive({ type: "control_response", response: { ...response, request_id: f.writes.at(-1).request_id } });
    await assert.rejects(query, err => !err.message.includes("private-fixture") && /目录|控制/.test(err.message));
  }
  const query = f.s.readMcpStatus();
  f.s.receive({ type: "control_response", session_id: "another-thread", response: {
    subtype: "success", request_id: f.writes.at(-1).request_id, response: { mcpServers: [] },
  } });
  await assert.rejects(query, /不同会话/);
});
test("cancel settles promptly and requires exact resume before reuse", async () => {
  const f = fixture(); await f.start(); const p = f.s.prompt([{ type: "text", text: "test" }]);
  const stop = f.s.cancel(); const request = f.writes.at(-1); f.s.receive({ type: "control_response", response: { subtype: "success", request_id: request.request_id, response: {} } }); await stop;
  assert.equal((await p).stopReason, "cancelled"); assert.equal(f.child.killed, true); await assert.rejects(f.s.prompt([{ type: "text", text: "again" }]), /恢复/);
});
test("result event forwards Anthropic usage and total_cost_usd for native usage accounting", async () => {
  const { usageFromNative } = require("../lib/turn-view");
  const f = fixture(); await f.start(); const p = f.s.prompt([{ type: "text", text: "test" }]);
  f.s.receive({
    type: "result", session_id: id, subtype: "success", result: "ok", total_cost_usd: 0.0421,
    usage: { input_tokens: 120, cache_creation_input_tokens: 1500, cache_read_input_tokens: 24000, output_tokens: 350 },
  });
  const res = await p;
  assert.equal(res.stopReason, "end_turn");
  assert.equal(res.total_cost_usd, 0.0421);
  assert.deepEqual(res.usage, {
    input_tokens: 120, output_tokens: 350, cache_read_input_tokens: 24000, cache_creation_input_tokens: 1500,
    inputIncludesCached: false, total_tokens: 25970, costUsd: 0.0421,
  });
  const extracted = usageFromNative({ result: res, stopReason: res.stopReason, failed: false }, [], { engine: "claude", protocol: "acp", nativeId: id });
  assert.deepEqual(extracted, {
    inputTokens: 120, outputTokens: 350, totalTokens: 25970, cachedInputTokens: 24000, cacheWriteInputTokens: 1500,
    inputIncludesCached: false, costUsd: 0.0421, usageComplete: true, usageSource: "native_result",
  });
  f.s.close();
});
