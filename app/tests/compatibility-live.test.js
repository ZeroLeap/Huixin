"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { createRequire } = require("module");
const { EventEmitter } = require("events");
const { PassThrough } = require("stream");
const { GrokAcpAdapter } = require("../../probes/adapters/grok-acp");
const { parseGrokModels } = require("../lib/native-models");
const { catalogEntry, createHarnessScanner } = require("../lib/harnesses");

test("Kimi native Windows install takes priority over the npm shim", () => {
  const item = catalogEntry("kimi");
  assert.match(item.knownPaths[0], /[\\/]\.kimi-code[\\/]bin[\\/]kimi\.exe$/i);
  assert.deepEqual(item.args, ["acp"]);
});

test("Windows PATH discovery skips PowerShell scripts and trims PATHEXT entries", async () => {
  const directory = path.resolve("fixture-bin");
  const files = new Set(["tool.ps1", "tool.cmd", "tool.exe"].map((name) => path.join(directory, name).toLowerCase()));
  const scanner = createHarnessScanner({
    platform: "win32", cwd: directory, env: { PATH: directory, PATHEXT: ".PS1; .CMD ;.EXE" },
    fs: { promises: { stat: async (file) => { if (!files.has(file.toLowerCase())) throw new Error("absent"); return { isFile: () => true }; } } },
    spawn: () => { throw new Error("Discovery must not spawn any CLI or read credentials"); },
  });
  assert.deepEqual(await scanner.whereAsync("tool"), [path.join(directory, "tool.CMD"), path.join(directory, "tool.EXE")]);
  assert.deepEqual(await scanner.whereAsync("tool.ps1"), []);
  await scanner.close();
});

const written = (adapter) => adapter.client.written.map((line) => JSON.parse(line));
async function init(t, result) {
  const adapter = new GrokAcpAdapter({ fake: true, executionMode: "read-only" });
  await adapter.start();
  t.after(() => adapter.close());
  const pending = adapter.initialize();
  const request = written(adapter).at(-1);
  adapter.client.ingestLine(JSON.stringify({ id: request.id, result }));
  return { adapter, pending };
}

test("ACP v1 is accepted; absent, malformed and incompatible versions close transport", async (t) => {
  const valid = await init(t, { protocolVersion: 1, agentCapabilities: {} });
  await valid.pending;
  assert.equal(valid.adapter.client.closed, false);
  for (const version of [undefined, null, "1", 0, 2]) {
    const fixture = await init(t, { protocolVersion: version });
    await assert.rejects(fixture.pending, { code: "ACP_VERSION_UNSUPPORTED" });
    assert.equal(fixture.adapter.client.closed, true);
    assert.equal(written(fixture.adapter).length, 1);
  }
});

test("ACP loadSession omitted or false refuses before sending session/load", async (t) => {
  for (const caps of [{}, { loadSession: false }]) {
    const { adapter, pending } = await init(t, { protocolVersion: 1, agentCapabilities: caps });
    await pending;
    await assert.rejects(adapter.sessionLoad({ sessionId: "saved", cwd: "C:/fixture" }), { code: "SESSION_LOAD_UNSUPPORTED" });
    await assert.rejects(adapter._readBackSession("saved", "C:/fixture"), { code: "SESSION_LOAD_UNSUPPORTED" });
    assert.equal(written(adapter).length, 1);
  }
});

test("ACP loadSession true sends explicit session ID and selected MCP servers", async (t) => {
  const { adapter, pending } = await init(t, { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } });
  await pending;
  const servers = [{ type: "http", name: "fixture", url: "https://fixture.invalid/mcp", headers: [] }];
  const loading = adapter.sessionLoad({ sessionId: "exact-id", cwd: "C:/fixture", mcpServers: servers });
  const request = written(adapter).at(-1);
  assert.equal(request.method, "session/load");
  assert.equal(request.params.sessionId, "exact-id");
  assert.deepEqual(request.params.mcpServers, servers);
  adapter.client.ingestLine(JSON.stringify({ id: request.id, result: {} }));
  await loading;
  servers[0].name = "mutated";
  const reading = adapter._readBackSession("exact-id", "C:/fixture");
  const rerequest = written(adapter).at(-1);
  assert.equal(rerequest.params.mcpServers[0].name, "fixture");
  adapter.client.ingestLine(JSON.stringify({ id: rerequest.id, result: {} }));
  await reading;
});

test("ACP new session sends stdio MCP and rejects unadvertised HTTP/SSE transport", async (t) => {
  const { adapter, pending } = await init(t, { protocolVersion: 1, agentCapabilities: {} });
  await pending;
  for (const type of ["http", "sse", "unknown"]) {
    await assert.rejects(adapter.sessionNew({ cwd: "C:/fixture", mcpServers: [{ type, name: "fixture", url: "https://fixture.invalid" }] }), { code: "MCP_TRANSPORT_UNSUPPORTED" });
  }
  assert.equal(written(adapter).length, 1);
  const servers = [{ name: "fixture", command: "fake-only", args: ["--stdio"], env: [] }];
  const creating = adapter.sessionNew({ cwd: "C:/fixture", mcpServers: servers });
  const request = written(adapter).at(-1);
  assert.deepEqual(request.params.mcpServers, servers);
  adapter.client.ingestLine(JSON.stringify({ id: request.id, result: { sessionId: "created" } }));
  await creating;
  await adapter._confirmAfterSet("created", { models: { currentModelId: "native-confirmed" } });
  assert.equal(adapter.currentModel, "native-confirmed");
  assert.equal(written(adapter).some((req) => req.method === "session/load"), false);
});

test("Grok CLI model text does not invent effort support", () => {
  const models = parseGrokModels("Default model: grok-a\n* grok-a\n- other-model\n");
  assert.equal(models.length, 2);
  for (const model of models) {
    assert.deepEqual(model.supportedEfforts, []);
    assert.deepEqual(model.efforts, []);
    assert.equal(model.defaultEffort, null);
  }
});

// Execute the complete shim with a fake child_process module and memory stdio.
// No CLI, model call, credential read or user data is involved.
function shim(t) {
  const filename = path.resolve(__dirname, "../lib/agy-acp-shim.js");
  const nativeRequire = createRequire(filename);
  const input = new PassThrough();
  const output = new PassThrough();
  const messages = [];
  const children = [];
  const timers = new Set();
  output.on("data", (chunk) => {
    for (const line of String(chunk).trim().split("\n")) if (line) messages.push(JSON.parse(line));
  });
  const childProcess = {
    spawnSync() { return { status: 0, stdout: "fixture-model\tFixture Model\n", stderr: "" }; },
    spawn(command, args, options) {
      const child = new EventEmitter();
      Object.assign(child, { command, args, options, stdout: new PassThrough(), stderr: new PassThrough(), ended: false });
      child.finish = (code = 0, signal = null) => {
        if (child.ended) return;
        child.ended = true;
        child.stdout.end(); child.stderr.end(); child.emit("close", code, signal);
      };
      child.kill = () => child.finish(null, "SIGTERM");
      child.line = (event) => child.stdout.write(JSON.stringify(event) + "\n");
      children.push(child);
      return child;
    },
  };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
    require: (name) => name === "child_process" ? childProcess : nativeRequire(name), module,
    process: { env: { AGY_BIN: "fixture-agy" }, platform: "win32", cwd: () => "C:/shared-project", stdin: input, stdout: output },
    setTimeout: (fn) => { timers.add(fn); return fn; }, clearTimeout: (fn) => timers.delete(fn),
  }, { filename });
  module.exports.startStdio();
  t.after(() => { for (const child of children) child.finish(); input.end(); output.end(); });
  const send = (id, method, params = {}) => input.write(JSON.stringify({ id, method, params }) + "\n");
  const response = (id) => messages.filter((message) => message.id === id);
  const newSession = (id) => { send(id, "session/new", { cwd: "C:/shared-project" }); return response(id).at(-1).result.sessionId; };
  return { send, response, newSession, messages, children, timers };
}

function success(child, id, text = "hello") {
  child.line({ event: "init", conversation_id: id, init: {} });
  child.line({ event: "step_update", step_update: { conversation_id: id, step_type: "agent_response", text_delta: text } });
  child.line({ event: "result", result: { conversation_id: id, status: "SUCCESS", response: text } });
  child.finish();
}

test("Antigravity sessions in the same cwd resume their own conversation IDs, never --continue", (t) => {
  const fixture = shim(t);
  const a = fixture.newSession(1), b = fixture.newSession(2);
  fixture.send(3, "session/prompt", { sessionId: a, prompt: [{ type: "text", text: "A" }] });
  success(fixture.children[0], "native-a", "answer-a");
  fixture.send(4, "session/prompt", { sessionId: b, prompt: [{ type: "text", text: "B" }] });
  success(fixture.children[1], "native-b", "answer-b");
  fixture.send(5, "session/prompt", { sessionId: a, prompt: [{ type: "text", text: "A again" }] });
  const secondA = fixture.children[2];
  assert.deepEqual(Array.from(secondA.args.slice(0, 2)), ["--conversation", "native-a"]);
  assert.equal(secondA.args.includes("--continue"), false);
  assert.ok(secondA.args.includes("stream-json"));
  success(secondA, "native-a", "continued-a");
  assert.equal(fixture.response(5)[0].result.stopReason, "end_turn");
  const text = fixture.messages.filter((message) => message.method === "session/update" && message.params.sessionId === a).map((message) => message.params.update.content.text).join("");
  assert.equal(text, "answer-acontinued-a");
});

test("Antigravity rejects missing terminal, mismatched conversation and false success after crash", (t) => {
  const fixture = shim(t);
  const a = fixture.newSession(1);
  fixture.send(2, "session/prompt", { sessionId: a, prompt: "first" });
  fixture.children[0].finish(0);
  assert.match(fixture.response(2)[0].error.message, /未返回明确/);
  fixture.send(3, "session/prompt", { sessionId: a, prompt: "retry" });
  assert.match(fixture.response(3)[0].error.message, /无法安全接续/);
  assert.equal(fixture.children.length, 1);
  const b = fixture.newSession(4);
  fixture.send(5, "session/prompt", { sessionId: b, prompt: "second" });
  const child = fixture.children[1];
  child.line({ event: "init", conversation_id: "bound" });
  child.line({ event: "result", result: { conversation_id: "other", status: "SUCCESS", response: "wrong" } });
  child.finish(0);
  assert.match(fixture.response(5)[0].error.message, /其他会话/);
  const c = fixture.newSession(6);
  fixture.send(7, "session/prompt", { sessionId: c, prompt: "third" });
  const crash = fixture.children[2];
  crash.line({ event: "result", result: { conversation_id: "crashed", status: "SUCCESS", response: "partial" } });
  crash.finish(null, "SIGTERM");
  assert.match(fixture.response(7)[0].error.message, /异常退出/);
});

test("Antigravity keeps diagnostics out of agent output and cancellation is not success", (t) => {
  const fixture = shim(t);
  const a = fixture.newSession(1);
  fixture.send(2, "session/prompt", { sessionId: a, prompt: "first" });
  const child = fixture.children[0];
  child.stderr.write("diagnostic-only\n");
  fixture.send(3, "session/prompt", { sessionId: a, prompt: "concurrent" });
  assert.match(fixture.response(3)[0].error.message, /仍在执行/);
  fixture.send(4, "session/cancel", { sessionId: a });
  assert.equal(fixture.response(2)[0].result.stopReason, "cancelled");
  assert.equal(fixture.messages.some((message) => message.method === "session/update"), false);
  assert.equal(fixture.response(2).length, 1);
});

test("Antigravity timeout and process error settle a prompt once", (t) => {
  const fixture = shim(t);
  const a = fixture.newSession(1);
  fixture.send(2, "session/prompt", { sessionId: a, prompt: "first" });
  [...fixture.timers][0]();
  assert.match(fixture.response(2)[0].error.message, /超时/);
  assert.equal(fixture.response(2).length, 1);
  const b = fixture.newSession(3);
  fixture.send(4, "session/prompt", { sessionId: b, prompt: "second" });
  fixture.children[1].emit("error", new Error("fixture spawn failure"));
  fixture.children[1].finish(1);
  assert.equal(fixture.response(4).length, 1);
});

test("Antigravity rejects image content without silently sending only its text and keeps a later text turn usable", (t) => {
  const fixture = shim(t);
  fixture.send(1, "initialize");
  assert.equal(fixture.response(1)[0].result.agentCapabilities.promptCapabilities.image, false);
  const sessionId = fixture.newSession(2);
  fixture.send(3, "session/prompt", { sessionId, prompt: [
    { type: "text", text: "Inspect this synthetic screenshot" },
    { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==" },
  ] });
  assert.equal(fixture.children.length, 0, "an unsupported image cannot launch a text-only CLI request");
  assert.equal(fixture.response(3).length, 1);
  assert.equal(fixture.response(3)[0].error.code, -32602);
  assert.match(fixture.response(3)[0].error.message, /图片|image|不支持/i);
  assert.equal(fixture.response(3)[0].result, undefined);
  fixture.send(4, "session/prompt", { sessionId, prompt: [{ type: "text", text: "SYNTHETIC_TEXT_AFTER_REJECTION" }] });
  assert.equal(fixture.children.length, 1, "a rejected upload never marks this session as already attempted");
  const child = fixture.children[0];
  assert.equal(child.args[child.args.indexOf("-p") + 1], "SYNTHETIC_TEXT_AFTER_REJECTION");
  success(child, "native-text-after-image-rejection", "SYNTHETIC_TEXT_RESULT");
  assert.equal(fixture.response(4)[0].result.stopReason, "end_turn");
});

test("Antigravity rejects embedded resources instead of dropping them while preserving normal text prompts", async (t) => {
  for (const [label, resource] of [
    ["embedded resource", { type: "resource", resource: { uri: "file:///synthetic/note.txt", mimeType: "text/plain", text: "SYNTHETIC_RESOURCE_MUST_NOT_DISAPPEAR" } }],
    ["resource link", { type: "resource_link", uri: "file:///synthetic/note.txt", name: "synthetic note" }],
  ]) await t.test(label, (subtest) => {
    const fixture = shim(subtest);
    fixture.send(1, "initialize");
    assert.equal(fixture.response(1)[0].result.agentCapabilities.promptCapabilities.embeddedContext, false);
    const sessionId = fixture.newSession(2);
    fixture.send(3, "session/prompt", { sessionId, prompt: [{ type: "text", text: "Read the attached resource" }, resource] });
    assert.equal(fixture.children.length, 0, "unsupported resource content must be refused before CLI execution");
    assert.equal(fixture.response(3).length, 1);
    assert.equal(fixture.response(3)[0].error.code, -32602);
    assert.match(fixture.response(3)[0].error.message, /资源|resource|不支持/i);
    fixture.send(4, "session/prompt", { sessionId, prompt: "SYNTHETIC_PLAIN_TEXT_CONTROL" });
    assert.equal(fixture.children.length, 1);
    const child = fixture.children[0];
    assert.equal(child.args[child.args.indexOf("-p") + 1], "SYNTHETIC_PLAIN_TEXT_CONTROL");
    success(child, "native-resource-rejection-control", "SYNTHETIC_PLAIN_RESULT");
    assert.equal(fixture.response(4)[0].result.stopReason, "end_turn");
  });
});

test("Antigravity rejects malformed text and numeric mixed blocks before spawning and keeps valid text usable", async (t) => {
  for (const [label, block] of [
    ["non-string text", { type: "text", text: { value: "bad" } }],
    ["numeric mixed block", 42],
  ]) await t.test(label, (subtest) => {
    const fixture = shim(subtest), sessionId = fixture.newSession(1);
    fixture.send(2, "session/prompt", { sessionId, prompt: [{ type: "text", text: "SYNTHETIC_VALID_PREFIX" }, block] });
    assert.equal(fixture.children.length, 0, "malformed content must not be stringified or silently discarded before execution");
    assert.equal(fixture.response(2).length, 1);
    assert.equal(fixture.response(2)[0].error.code, -32602);
    assert.match(fixture.response(2)[0].error.message, /文字|text|不支持|无效/i);
    fixture.send(3, "session/prompt", { sessionId, prompt: [{ type: "text", text: "SYNTHETIC_VALID_TEXT_AFTER_BAD_BLOCK" }] });
    assert.equal(fixture.children.length, 1);
    const child = fixture.children[0];
    assert.equal(child.args[child.args.indexOf("-p") + 1], "SYNTHETIC_VALID_TEXT_AFTER_BAD_BLOCK");
    success(child, "native-after-malformed-block", "SYNTHETIC_VALID_TEXT_RESPONSE");
    assert.equal(fixture.response(3)[0].result.stopReason, "end_turn");
  });
});
