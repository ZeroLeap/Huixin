"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { PassThrough } = require("node:stream");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { BrowserSession, CdpConnection, TOOLS, validateUrl, chromeExecutable, callTool, runStdio } = require("../lib/browser-mcp");

test("browser validates navigation without permitting files, internal pages or URL credentials", () => {
  assert.equal(validateUrl("http://127.0.0.1:1234/"), "http://127.0.0.1:1234/");
  assert.equal(validateUrl("https://example.com"), "https://example.com/");
  for (const value of ["file:///C:/secret", "chrome://version", "devtools://devtools", "javascript:alert(1)", "data:text/html,test", "https://u:p@example.com", "bad", null]) assert.throws(() => validateUrl(value));
  assert.throws(() => chromeExecutable(path.join(os.tmpdir(), "mh-missing-browser.exe")), /未找到/);
});

test("tool schema and errors expose unsupported arguments and failed browser actions honestly", async () => {
  assert.equal(TOOLS.length, 15);
  const calls = [];
  const browser = { navigate: async (url) => { calls.push(url); throw new Error("网页导航失败：ERR_CONNECTION_REFUSED"); } };
  const unknown = await callTool(browser, "browser_navigate", { url: "http://localhost/", userDataDir: "C:/Users" });
  assert.equal(unknown.isError, true);
  assert.deepEqual(calls, []);
  const failed = await callTool(browser, "browser_navigate", { url: "http://localhost/" });
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /CONNECTION_REFUSED/);
  assert.equal((await callTool(browser, "unknown", {})).isError, true);
  assert.equal((await callTool(browser, "browser_type", { selector: "#x" })).isError, true);
});

test("stdio initialization, tool listing and calls work without logging non-protocol stdout", async () => {
  const input = new PassThrough(), output = new PassThrough();
  let wire = "", closed = 0;
  output.on("data", (chunk) => { wire += chunk; });
  const browser = { snapshot: async () => ({ title: "fixture", elements: [] }), close: async () => { closed++; return { closed: true }; } };
  const server = runStdio({ input, output, browser });
  const send = (id, method, params) => input.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }) + "\n");
  send(1, "tools/list");
  send(2, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  send(3, "tools/list");
  send(4, "tools/call", { name: "browser_snapshot", arguments: {} });
  send(5, "not-supported");
  await server.drained();
  const replies = wire.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(replies.length, 5);
  assert.equal(replies[0].error.code, -32002);
  assert.equal(replies[1].result.protocolVersion, "2025-06-18");
  assert.equal(replies[2].result.tools.length, 15);
  assert.equal(replies[3].result.structuredContent.title, "fixture");
  assert.equal(replies[4].error.code, -32601);
  await server.close();
  assert.equal(closed, 1);
});

test("stdio serializes state-changing tool calls and rejects active duplicate IDs", async () => {
  const input = new PassThrough(), output = new PassThrough();
  const order = []; let unblock;
  const gate = new Promise((resolve) => { unblock = resolve; });
  const browser = {
    navigate: async (url) => { order.push(url); if (url.endsWith("/a")) await gate; return { url }; },
    close: async () => ({ closed: true }),
  };
  let wire = ""; output.on("data", (chunk) => { wire += chunk; });
  const server = runStdio({ input, output, browser });
  const send = (id, method, params) => input.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  send(1, "initialize", { protocolVersion: "future" });
  send(2, "tools/call", { name: "browser_navigate", arguments: { url: "http://local/a" } });
  send(2, "tools/call", { name: "browser_navigate", arguments: { url: "http://local/duplicate" } });
  send(3, "tools/call", { name: "browser_navigate", arguments: { url: "http://local/b" } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ["http://local/a"]);
  unblock(); await server.drained();
  assert.deepEqual(order, ["http://local/a", "http://local/b"]);
  const replies = wire.trim().split("\n").map(JSON.parse);
  assert.equal(replies.some((reply) => reply.id === 2 && reply.error && reply.error.code === -32600), true);
  await server.close();
});

test("CDP disconnect rejects every outstanding request and cleans its timers", async () => {
  const connection = new CdpConnection("ws://127.0.0.1:1", { timeoutMs: 1000 });
  connection.ws = { readyState: 1, send() {}, close() {} };
  const request = connection.call("Page.navigate", { url: "http://local/" });
  connection.fail(new Error("fixture disconnected"));
  await assert.rejects(request, /fixture disconnected/);
  assert.equal(connection.pending.size, 0);
  await assert.rejects(connection.call("Page.navigate"), /未连接/);
});

test("MCP cancellation skips queued actions and reports active actions as unconfirmed", async () => {
  const input = new PassThrough(), output = new PassThrough();
  const calls = []; let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let wire = ""; output.on("data", (chunk) => { wire += chunk; });
  const server = runStdio({ input, output, browser: {
    click: async (selector) => { calls.push(selector); if (selector === "#active") await gate; return { clicked: true }; },
    close: async () => ({ closed: true }),
  } });
  const send = (id, method, params) => input.write(JSON.stringify({ jsonrpc: "2.0", ...(id === null ? {} : { id }), method, params }) + "\n");
  send(1, "initialize", {}); await server.drained();
  send(2, "tools/call", { name: "browser_click", arguments: { selector: "#active" } });
  send(3, "tools/call", { name: "browser_click", arguments: { selector: "#queued" } });
  await new Promise((resolve) => setImmediate(resolve));
  send(null, "notifications/cancelled", { requestId: 2 });
  send(null, "notifications/cancelled", { requestId: 3 });
  send(null, "notifications/cancelled", { requestId: 999 });
  release(); await server.drained();
  assert.deepEqual(calls, ["#active"]);
  const replies = wire.trim().split("\n").map(JSON.parse);
  assert.equal(replies.find((reply) => reply.id === 2).error.code, -32800);
  assert.match(replies.find((reply) => reply.id === 2).error.message, /无法撤销.*结果未确认/);
  assert.match(replies.find((reply) => reply.id === 3).error.message, /尚未执行/);
  send(4, "tools/call", { name: "browser_click", arguments: { selector: "#later" } });
  await server.drained();
  assert.deepEqual(calls, ["#active", "#later"]);
  await server.close();
});

test("EOF and explicit shutdown skip queued actions and never accept later actions", async () => {
  for (const viaEof of [false, true]) {
    const input = new PassThrough(), output = new PassThrough();
    const calls = []; let release, closes = 0;
    const gate = new Promise((resolve) => { release = resolve; });
    const server = runStdio({ input, output, browser: {
      click: async (selector) => { calls.push(selector); await gate; return { clicked: true }; },
      close: async () => { closes++; return { closed: true }; },
    } });
    const send = (id, selector) => input.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "browser_click", arguments: { selector } } }) + "\n");
    input.write('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n'); await server.drained();
    send(2, "#active"); send(3, "#queued");
    await new Promise((resolve) => setImmediate(resolve));
    if (viaEof) { input.end(); await new Promise((resolve) => setImmediate(resolve)); }
    const closing = server.close();
    assert.equal(server.close(), closing);
    if (!viaEof) send(4, "#after-shutdown");
    release(); await closing;
    if (!viaEof) send(5, "#after-close");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, ["#active"]);
    assert.equal(closes, 1);
  }
});

test("typing reports success only after page-side equality check without returning input", async () => {
  const browser = new BrowserSession();
  browser.element = async () => true;
  browser.command = async () => ({});
  browser.evaluate = async () => false;
  const failed = await callTool(browser, "browser_type", { selector: "#secret", text: "PRIVATE_TEST_INPUT" });
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /未接受完整内容/);
  assert.equal(JSON.stringify(failed).includes("PRIVATE_TEST_INPUT"), false);
  browser.evaluate = async () => true;
  const success = await callTool(browser, "browser_type", { selector: "#secret", text: "PRIVATE_TEST_INPUT" });
  assert.deepEqual(success.structuredContent, { typed: true, characters: 18, verified: true });
  assert.equal(JSON.stringify(success).includes("PRIVATE_TEST_INPUT"), false);
});

test("read, click and type require a page; screenshot results preserve image content", async () => {
  const browser = new BrowserSession();
  await assert.rejects(browser.snapshot(), /未打开/);
  await assert.rejects(browser.click("#x"), /未打开/);
  await assert.rejects(browser.type("#x", "test"), /未打开/);
  const result = await callTool({ screenshot: async () => ({ data: "fixture", mimeType: "image/png", path: "/tmp/fixture.png" }) }, "browser_screenshot", {});
  assert.equal(result.isError, false);
  assert.equal(result.content[0].type, "image");
  assert.equal(result.content[0].data, "fixture");
  assert.match(result.content[1].text, /fixture.png/);
  await browser.close();
});

test("live isolated Chrome navigates, snapshots, types, clicks, screenshots and cleans up", { skip: process.env.MH_BROWSER_LIVE !== "1", timeout: 60000 }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-browser-test-"));
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end('<!doctype html><title>Huixin browser fixture</title><label for="entry">Message</label><input id="entry"><input id="secret" type="password" value="DO_NOT_SNAPSHOT"><button id="submit">Apply</button><p id="result">Ready</p><button class="duplicate">One</button><button class="duplicate">Two</button><button id="disabled" disabled>Disabled</button><input id="upload" type="file"><input id="limited" maxlength="3"><input id="blocked"><input id="numeric" type="number"><script>submit.onclick=()=>{result.textContent="Received: "+entry.value};blocked.onbeforeinput=(event)=>event.preventDefault();</script>');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const browser = new BrowserSession({ artifactDir: path.join(root, "shots"), profileRoot: root, timeoutMs: 10000 });
  t.after(async () => { await browser.close(); await new Promise((resolve) => server.close(resolve)); await fs.rm(root, { recursive: true, force: true }); });
  const first = await browser.navigate("http://127.0.0.1:" + server.address().port + "/");
  const profile = browser.profileDir, proc = browser.proc;
  assert.equal(first.title, "Huixin browser fixture");
  assert.equal(first.elements.some((el) => el.selector === "#entry"), true);
  assert.equal(JSON.stringify(first).includes("DO_NOT_SNAPSHOT"), false);
  await assert.rejects(browser.click(".duplicate"), /多个元素/);
  await assert.rejects(browser.click("#disabled"), /禁用/);
  await assert.rejects(browser.type("#upload", "file"), /上传不受支持/);
  await browser.type("#entry", "browser actual input");
  await browser.click("#submit");
  assert.match((await browser.snapshot()).text, /Received: browser actual input/);
  await browser.type("#entry", "replacement");
  await browser.click("#submit");
  assert.match((await browser.snapshot()).text, /Received: replacement/);
  assert.equal((await browser.snapshot()).text.includes("browser actual input"), false);
  await browser.type("#entry", "");
  await browser.click("#submit");
  assert.match((await browser.snapshot()).text, /Received:/);
  assert.equal((await browser.snapshot()).text.includes("replacement"), false);
  for (const [selector, value] of [["#limited", "TOO_LONG"], ["#blocked", "BLOCKED"], ["#numeric", "NOT_A_NUMBER"]]) {
    const rejected = await callTool(browser, "browser_type", { selector, text: value });
    assert.equal(rejected.isError, true, selector);
    assert.match(rejected.content[0].text, /未接受完整内容/);
    assert.equal(JSON.stringify(rejected).includes(value), false);
  }
  const shot = await browser.screenshot();
  const image = Buffer.from(shot.data, "base64");
  assert.equal(image.subarray(1, 4).toString(), "PNG");
  assert.equal((await fs.stat(shot.path)).size, image.length);
  await browser.close();
  assert.equal(proc.exitCode != null || proc.signalCode != null, true);
  await assert.rejects(fs.stat(profile), { code: "ENOENT" });
});
