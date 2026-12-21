"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { once } = require("node:events");
const { BrowserSession, chromeExecutable } = require("../lib/browser-mcp");
const { createManagedBrowserManager } = require("../lib/managed-browser");
const { createSessionResourceTools } = require("../lib/mh-resource-tools");

// The target exists only in pixels. The lower strip makes the image larger
// than the 64 KiB text budget, even though the page has no visible text.
const fixture = `<!doctype html><title>Canvas fixture</title>
<style>body{margin:0}</style><canvas width="520" height="360"></canvas><output></output>
<script>
const canvas = document.querySelector("canvas"), ctx = canvas.getContext("2d");
const strip = ctx.createImageData(520, 200);
let seed = 1;
for (let i = 0; i < strip.data.length; i += 4) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  strip.data[i] = seed >>> 24;
  strip.data[i + 2] = (seed >>> 16) & 255;
  strip.data[i + 3] = 255;
}
ctx.putImageData(strip, 0, 160);
function paint(color) { ctx.fillStyle = color; ctx.fillRect(173, 48, 64, 64); }
paint("#00ff00");
const output = document.querySelector("output");
canvas.addEventListener("mousemove", e => {
  if (e.isTrusted && e.buttons === 1 && e.offsetX > 315) output.textContent = "Scrubbed";
  else if (e.isTrusted && !e.buttons && e.offsetX >= 173 && e.offsetX < 237) output.textContent = "Hover";
});
canvas.addEventListener("click", e => {
  if (!e.isTrusted || e.offsetX < 173 || e.offsetX >= 237 || e.offsetY < 48 || e.offsetY >= 112) return;
  paint("#ff0000");
  output.textContent = "Canvas activated";
});
</script>`;

// Use Chromium as an image decoder, and derive the click from the returned
// pixels alone. No DOM queries for the target or extra image dependencies.
async function locate(browser, frame, channel) {
  const { image, width, height } = frame;
  assert.deepEqual([width, height], [540, 400]);
  assert.equal(image.mimeType, "image/png");
  assert.ok(Buffer.byteLength(image.data, "base64") > 65536);
  const src = JSON.stringify("data:" + image.mimeType + ";base64," + image.data);
  return browser.evaluate(`(async () => {
    const img = new Image();
    img.src = ${src};
    await img.decode();
    const ctx = new OffscreenCanvas(${width}, ${height}).getContext("2d");
    ctx.drawImage(img, 0, 0, ctx.canvas.width, ctx.canvas.height);
    const pixels = ctx.getImageData(0, 0, ctx.canvas.width, 150).data;
    let count = 0, x = 0, y = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i + ${channel}] < 220 || pixels[i + ${1 - channel}] > 40) continue;
      x += (i / 4) % ctx.canvas.width;
      y += Math.floor(i / 4 / ctx.canvas.width);
      count++;
    }
    return count > 3500 ? { x: Math.round(x / count), y: Math.round(y / count) } : null;
  })()`);
}

test("mh_browse sees and activates a canvas target in the panel's resized Chrome page without MCP selection", { timeout: 60000 }, async t => {
  try { chromeExecutable(process.env.MH_BROWSER_EXECUTABLE); } catch { return t.skip("no Chrome installed"); }
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(fixture);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = "http://127.0.0.1:" + server.address().port + "/";
  const session = { id: "member", project: __dirname, engine: "antigravity", executionMode: "full" };
  const job = { engine: session.engine, executionMode: "full", adapter: {}, project: session.project };
  const relay = { getJob: () => job, getSession: () => session, runtimes: new Map([[session.id, job]]) };
  let browser;
  const manager = relay.managedBrowser = createManagedBrowserManager({
    ...relay, createBrowser: opts => (browser = new BrowserSession(opts)),
  });
  t.after(() => manager.close());
  const resources = createSessionResourceTools(relay, session);
  const browse = (op, args) => resources.call("mh_browse", { op, ...args });
  const page = await browse("navigate", { url });
  assert.deepEqual(page.elements, []);
  assert.equal(page.text.trim(), "");
  await manager.action(session.id, { op: "viewport", args: { mode: "desktop", width: 540, height: 400 } });
  const frame = await browse("screenshot");
  t.diagnostic("540x400 noisy canvas PNG: " + Buffer.byteLength(frame.image.data, "base64") + " bytes; text snapshot: " + Buffer.byteLength(JSON.stringify(page)) + " bytes");
  assert.equal(frame.url, url);
  const point = await locate(browser, frame, 1);
  assert.ok(point, "green canvas target missing from screenshot");
  // Still within both viewports. A bounds check alone would click the wrong target.
  await manager.action(session.id, { op: "viewport", args: { mode: "desktop", width: 600, height: 400 } });
  await assert.rejects(browse("clickAt", point), /视口尺寸已变化/);
  assert.equal((await browse("snapshot")).text.trim(), "");
  await manager.action(session.id, { op: "viewport", args: { mode: "desktop", width: 540, height: 400 } });
  await browse("screenshot");
  await browse("clickAt", point);
  const panel = manager.state(session.id);
  assert.match(panel.snapshot.text, /Canvas activated/);
  assert.equal(panel.capabilities.modelConfigured, false);
  assert.equal(panel.aiAction.op, "clickAt");
  assert.ok(Math.abs(panel.aiAction.x - point.x * 100 / 540) < 0.1);
  assert.ok(Math.abs(panel.aiAction.y - point.y * 100 / 400) < 0.1);
  const red = await locate(browser, await browse("screenshot"), 0);
  assert.deepEqual(manager.state(session.id).aiAction, panel.aiAction);
  assert.ok(red && Math.abs(red.x - point.x) <= 1 && Math.abs(red.y - point.y) <= 1);
  await browse("hoverAt", { x: red.x - 8, y: red.y });
  assert.match(manager.state(session.id).snapshot.text, /Hover/);
  await browse("screenshot");
  await browse("dragAt", { ...red, targetX: red.x + 150, targetY: red.y });
  assert.match(manager.state(session.id).snapshot.text, /Scrubbed/);
  const drag = manager.state(session.id).aiAction;
  assert.equal(drag.op, "dragAt");
  assert.ok(Math.abs(drag.x - (red.x + 150) * 100 / 540) < 0.1);
  await manager.action(session.id, { op: "stopAI" });
  assert.equal(manager.state(session.id).aiAction, null);
  await assert.rejects(browse("screenshot"), { statusCode: 403 });
  await assert.rejects(browse("clickAt", point), { statusCode: 403 });
});
