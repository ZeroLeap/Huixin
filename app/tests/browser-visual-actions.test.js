"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { EventEmitter, once } = require("node:events");
const { BrowserSession, callTool } = require("../lib/browser-mcp");
const { ManagedBrowserProxy } = require("../lib/managed-browser-mcp");
const { makeDriver } = require("../../desktop/browser-driver.cjs");

test("managed MCP screenshot provides the document binding and dimensions for the next pointer action", async () => {
  const calls = [];
  const proxy = new ManagedBrowserProxy({
    url: "http://127.0.0.1:1234/bridge", token: "b".repeat(64),
    fetch: async (_, options) => {
      const body = JSON.parse(options.body);
      calls.push(body);
      return { ok: true, json: async () => ({ state: { documentId: "doc", aiEpoch: 4 }, result: body.op === "screenshot"
        ? { data: "mock", mimeType: "image/png", width: 800, height: 450 } : { dispatched: true } }) };
    },
  });
  const shot = await callTool(proxy, "browser_screenshot");
  assert.equal(shot.content[0].type, "image");
  assert.match(shot.content[1].text, /800 × 450 CSS pixels/);
  for (const [op, args] of [["click_at", { x: 10, y: 20 }], ["hover_at", { x: 0, y: 1 }],
    ["drag_at", { x: 5, y: 7, targetX: 8, targetY: 11 }]]) {
    assert.equal((await callTool(proxy, "browser_" + op, args)).isError, false);
    assert.equal(calls.at(-1).expectedDocument, "doc");
    assert.equal(calls.at(-1).expectedEpoch, 4);
    assert.deepEqual(calls.at(-1).args, args);
  }
});

test("Electron checks document identity on visual input and Stop interrupts a drag without replay", async t => {
  let doc = 1, interrupt = "navigate";
  const url = "https://fixture.invalid/", commands = [];
  const cdp = Object.assign(new EventEmitter(), {
    isAttached: () => false, attach() {},
    async sendCommand(method, params) {
      if (method === "Page.getFrameTree") return { frameTree: { frame: { url, id: "frame" } } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
      if (method === "Runtime.evaluate") {
        assert.equal(params.contextId, 7);
        if (interrupt === "navigate" && params.expression.includes("function marker(")) doc++;
        return { result: { value: true } };
      }
      if (method === "Input.dispatchMouseEvent") {
        commands.push(params);
        if (interrupt === "stop" && params.type === "mousePressed") driver.stopAI();
      }
      return {};
    },
  });
  const driver = makeDriver({ debugger: cdp, getURL: () => url, isDestroyed: () => false },
    { allowURL: target => target === url, getDocumentId: () => doc });
  t.after(() => driver.dispose());
  for (const op of ["clickAt", "hoverAt", "dragAt"]) {
    await assert.rejects(driver.run(op, { x: 5, y: 4, targetX: 19, targetY: 7 }, { actor: "ai" }), { code: "BROWSER_DOCUMENT_CHANGED" });
  }
  assert.deepEqual(commands, []);
  interrupt = "stop";
  await assert.rejects(driver.run("dragAt", { x: 5, y: 4, targetX: 19, targetY: 7 }, { actor: "ai" }), { code: "BROWSER_STOPPED" });
  assert.deepEqual(commands.map(p => [p.type, p.x]), [["mouseMoved", 5], ["mousePressed", 5], ["mouseReleased", -1]]);
});

test("isolated Chrome sees a canvas, moves and clicks the pointer and drags a timeline without a selector",
  { skip: process.env.MH_BROWSER_LIVE !== "1", timeout: 60000 }, async t => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><style>body{margin:0}canvas{display:block;background:green}</style>
        <canvas width="300" height="120"></canvas>
        <a href="file:///invalid">file</a><input type="file">
        <script>
          window.trace = [];
          for (const name of ['mousemove', 'mousedown', 'mouseup', 'click'])
            document.querySelector('canvas').addEventListener(name, e => trace.push([name, e.clientX, e.clientY]));
        </script>`);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const browser = new BrowserSession();
    t.after(() => browser.close());
    await browser.navigate("http://127.0.0.1:" + server.address().port + "/");
    await browser.viewport("desktop", 640, 480);
    const shot = await browser.screenshot();
    assert.deepEqual([shot.width, shot.height], [640, 480]);
    const png = Buffer.from(shot.data, "base64");
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [640, 480]);
    await assert.rejects(browser.clickAt(640, 0), /坐标超出/);
    await assert.rejects(browser.dragAt(5, 7, 10, 480), /坐标超出/);
    await assert.rejects(browser.hoverAt(-1, 0), /超出范围/);
    await assert.rejects(browser.clickAt(5, 129), /本地文件/);
    await assert.rejects(browser.clickAt(60, 129), /上传文件/);
    assert.deepEqual(await browser.evaluate("trace"), []);
    await browser.hoverAt(120, 10);
    await browser.clickAt(16, 22);
    await browser.dragAt(2, 50, 282, 50);
    const events = await browser.evaluate("trace");
    assert.deepEqual(events[0], ["mousemove", 120, 10]);
    assert.ok(events.some(([name, x, y]) => name === "click" && x === 16 && y === 22));
    assert.ok(events.some(([name, x, y]) => name === "mousedown" && x === 2 && y === 50));
    assert.ok(events.some(([name, x, y]) => name === "mouseup" && x === 282 && y === 50));
  });
