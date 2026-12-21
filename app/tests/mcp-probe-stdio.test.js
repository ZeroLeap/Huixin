"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { withStdio } = require("../lib/mcp-probe-stdio");

// The only child ever started here is the current Node binary with synthetic
// inline fixtures. Never load user MCP configuration or launch a package runner.
function fixture(handler, env) {
  return {
    command: process.execPath, env,
    args: ["-e", [
      'const rl = require("node:readline").createInterface({ input: process.stdin });',
      'const send = data => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...data }) + "\\n");',
      'let initialized = false;',
      'rl.on("line", line => { const { method, id } = JSON.parse(line);',
      handler,
      '});',
    ].join("\n")],
  };
}
const init = { jsonrpc: "2.0", id: 0, method: "initialize" };
const list = { jsonrpc: "2.0", id: "list-1", method: "tools/list" };
const initialize = exchange => exchange(init);

test("stdio probe uses an isolated cwd and explicit env, handles fragmented UTF-8, and cleans up", async t => {
  const local = fixture([
    'if (method === "initialize") {',
    '  send({ method:"notifications/message", params:{ level:"info" } });',
    '  send({ id, result:{ cwd:process.cwd(), home:process.env.HOME, temp:process.env.TEMP,',
    '    clean:!process.env.HUIXIN_TEST_STDIO_SENTINEL, synthetic:process.env.STDIO_FIXTURE } });',
    '} else if (method === "notifications/initialized") initialized = true;',
    'else if (method === "tools/list" && initialized) {',
    '  const frame = Buffer.from(JSON.stringify({ jsonrpc:"2.0", id, result:{ tools:[{ name:"合成工具" }] } }) + "\\r\\n");',
    '  const offset = frame.indexOf("合") + 1;',
    '  process.stdout.write(frame.subarray(0, offset));',
    '  setTimeout(() => process.stdout.write(frame.subarray(offset)), 10);',
    '} else process.exit(1);',
  ].join("\n"), { STDIO_FIXTURE: "explicit" });
  process.env.HUIXIN_TEST_STDIO_SENTINEL = "do-not-inherit";
  t.after(() => { delete process.env.HUIXIN_TEST_STDIO_SENTINEL; });
  let dir;
  const reply = await withStdio(local, null, async exchange => {
    const { result } = await exchange(init);
    dir = result.cwd;
    assert.notEqual(dir, process.cwd());
    assert.match(path.basename(dir), /^huixin-probe-/);
    assert.equal(result.home, dir);
    assert.equal(result.temp, dir);
    assert.equal(result.clean, true);
    assert.equal(result.synthetic, "explicit");
    await exchange({ jsonrpc: "2.0", method: "notifications/initialized" });
    return exchange(list);
  });
  assert.equal(fs.existsSync(dir), false);
  assert.deepEqual(reply, { jsonrpc: "2.0", id: list.id, result: { tools: [{ name: "合成工具" }] } });
});

test("stdio probe rejects invalid launch paths, package wrappers, and process control variables", async () => {
  for (const command of ["node", path.resolve("wrapper.cmd"), path.resolve("script.BAT"), path.resolve("npx.exe"), path.resolve("cmd.exe")]) {
    await assert.rejects(withStdio({ command }, null, initialize), { statusCode: 400 });
  }
  await assert.rejects(withStdio(fixture("", { NoDe_OpTiOnS: "synthetic" }), null, initialize), { statusCode: 400 });
  await assert.rejects(withStdio({ command: path.join(process.execPath, "huixin-probe-nonexistent.exe") }, null, initialize),
    err => err.statusCode === 502 && !err.message.includes("nonexistent"));
});

test("local probe rejects malformed messages, unmatched ids, reverse RPC and premature exit without exposing logs", async () => {
  for (const handler of [
    'process.stdout.write("STDIO_SECRET\\n");',
    'send({ id: 99, result: "STDIO_SECRET" });',
    'send({ id, result: {}, error: { message: "STDIO_SECRET" } });',
    'send({ id, error: { code: "not-an-integer", message: "STDIO_SECRET" } });',
    'send({ id, method: "sampling/createMessage", params: { secret:"STDIO_SECRET" } });',
    'process.stderr.write("STDIO_SECRET"); process.exit(1);',
  ]) {
    await assert.rejects(withStdio(fixture(handler), null, initialize),
      err => err.statusCode === 502 && !String(err.stack).includes("STDIO_SECRET"));
  }
});

test("stdio probe preserves valid protocol errors for the caller and cleans up on its rejection", async () => {
  const local = fixture('send({ id, error: { code:-32601, message:"unsupported", data:{ cwd:process.cwd() } } });');
  let dir;
  await assert.rejects(withStdio(local, null, async exchange => {
    const result = await exchange(init);
    assert.equal(result.error.code, -32601);
    dir = result.error.data.cwd;
    throw new Error("caller rejected protocol error");
  }), /caller rejected protocol error/);
  assert.ok(dir);
  assert.equal(fs.existsSync(dir), false);
});

test("probe refuses tools/call and enforces both per-line and cumulative byte limits", async () => {
  await assert.rejects(withStdio(fixture(""), null, exchange => exchange({ ...list, method: "tools/call" })), /JSON-RPC/);
  await assert.rejects(withStdio(fixture('process.stdout.write("x".repeat(1024 * 1024 + 1));'), null, initialize), /单条消息超过上限/);
  const flood = fixture('for (let i = 0; i < 5; ++i) send({ method: "notifications/message", params:{ data: "x".repeat(512 * 1024) } });');
  await assert.rejects(withStdio(flood, null, initialize), /输出超过上限/);
});

test("abort before start and during an unanswered request stops the probe and removes only its own directory", async () => {
  const controller = new AbortController();
  const local = fixture('if (method === "initialize") send({ id, result:{ cwd:process.cwd() } });');
  let dir;
  await assert.rejects(withStdio(local, controller.signal, async exchange => {
    dir = (await exchange(init)).result.cwd;
    const waiting = exchange(list);
    controller.abort(new Error("private cancellation reason"));
    return waiting;
  }), err => err.statusCode === 504 && !err.message.includes("private"));
  assert.ok(dir);
  assert.equal(fs.existsSync(dir), false);
  await assert.rejects(withStdio(local, controller.signal, () => assert.fail("should never start")), { statusCode: 504 });
  await assert.rejects(withStdio(local, AbortSignal.timeout(60), exchange => exchange(list)), { statusCode: 504 });
});
