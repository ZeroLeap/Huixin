"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { once } = require("node:events");
const { createManagedBrowserManager } = require("../lib/managed-browser");
const { createSessionResourceTools, resourceCatalogHint } = require("../lib/mh-resource-tools");
const { chromeExecutable } = require("../lib/browser-mcp");

function setup(t, real = false) {
  const session = { id: "member", engine: "codex", project: __dirname };
  const runtime = { project: __dirname, adapter: {} };
  const result = { url: "https://example.org/", title: "Fixture", text: "Ready", elements: [] };
  const managedBrowser = createManagedBrowserManager({
    getSession: id => id === session.id && session,
    ...(!real && { createBrowser: () => ({ async navigate() { return result; },
      async snapshot() { return result; }, async close() {}, async click() { result.text = "clicked"; } }) }),
  });
  t.after(() => managedBrowser.close());
  let count = 0, job = { ...runtime, engine: session.engine };
  const relay = { managedBrowser, getSession: () => session, getJob: () => job,
    listProjects: () => ({ projects: [] }), getCapabilityCatalog: () => ({ status: "cold" }),
    runtimes: new Map([[session.id, runtime]]), _waitApproval: async () => { count++; return "accept"; } };
  const resources = createSessionResourceTools(relay, session);
  return { relay, session, manager: managedBrowser, job, result, approvals: () => count, next: () => { job = { ...job }; },
    browse: (op, args) => resources.call("mh_browse", { op, ...args }) };
}

test("cold catalogue, no manual MCP, no page: discover without opening Chrome or prompting twice", async t => {
  const f = setup(t);
  assert.match(resourceCatalogHint(f.relay, f.session, { contextEvidenceHandle: { resourceTools: true }, contextEvidenceConfigured: true }), /mh_browse/);
  assert.equal((await f.browse("snapshot")).open, false);
  for (const args of [{ op: "navigate", url: "file:///invalid" }, { op: "enable" }, { op: "snapshot", sessionId: "other" },
    { op: "type", selector: "input" }]) await assert.rejects(f.browse(args.op, args), { statusCode: 400 });
  assert.equal(f.approvals(), 0);
  f.result.text = "\u0001".repeat(24000);
  f.result.elements = Array.from({ length: 100 }, () => ({ name: "测试".repeat(120) }));
  const page = await f.browse("navigate", { url: f.result.url });
  assert.ok(Buffer.byteLength(JSON.stringify({ result: page })) < 65536);
  assert.equal(page.textTruncated, true);
  assert.equal(page.elementsTruncated, true);
  assert.equal(f.approvals(), 1);
  assert.equal(f.manager.state("member").capabilities.modelConfigured, false);
});

test("browser grants end with the job or page, and stale selectors never click another document", async t => {
  const f = setup(t);
  await f.browse("navigate", { url: f.result.url });
  await f.manager.action("member", { op: "navigate", args: { url: f.result.url } });
  await assert.rejects(f.browse("click", { selector: "#go" }), { statusCode: 409 });
  assert.equal(f.result.text, "Ready");
  await f.browse("snapshot");
  await f.browse("click", { selector: "#go" });
  assert.equal(f.result.text, "clicked");
  assert.equal(f.approvals(), 1);
  f.next();
  await f.browse("snapshot");
  assert.equal(f.approvals(), 2);
  await f.manager.closeSession("member");
  await f.browse("navigate", { url: f.result.url });
  assert.equal(f.approvals(), 3);
});

test("a stale image never authorizes a click on a replacement document", async t => {
  const f = setup(t);
  assert.equal((await f.browse("screenshot")).open, false);
  assert.equal(f.approvals(), 0);
  await f.browse("navigate", { url: f.result.url });
  const entry = f.manager.entries.get("member");
  entry.browser.screenshot = async () => {
    entry.documentId = "different-document";
    return { data: "iVBORw0KGgo=", mimeType: "image/png" };
  };
  await assert.rejects(f.browse("screenshot"), { statusCode: 409 });
  await assert.rejects(f.browse("clickAt", { x: 2, y: 2 }), /快照/);
  await assert.rejects(f.browse("clickAt", { x: -2, y: 2 }), { statusCode: 400 });
});

test("Pi receives the visual block once, without storing pixels in details", async () => {
  const { createResourceTools } = require("../../probes/adapters/pi-resource-tools");
  const image = { data: "iVBORw0KGgo=", mimeType: "image/png" };
  let calls = 0;
  const host = { async call() { calls++; return { width: 800, height: 450, image }; } };
  const tool = enabled => createResourceTools(host, () => enabled).find(t => t.name === "mh_browse");
  await assert.rejects(tool(false).execute("read", { op: "screenshot" }), /不支持图片/);
  const result = await tool(true).execute("read", { op: "screenshot" });
  assert.equal(calls, 1);
  assert.deepEqual(result.content[1], { type: "image", ...image });
  assert.equal(result.details.height, 450);
  assert.doesNotMatch(JSON.stringify(result.details), /iVBOR/);
});

test("approval or queued action cannot outlive its task", async t => {
  const f = setup(t);
  const url = f.result.url;
  f.relay._waitApproval = async () => { f.next(); return "accept"; };
  await assert.rejects(f.browse("navigate", { url }), { statusCode: 409 });
  assert.equal(f.manager.entries.size, 0);
  await f.manager.prepare("member", "codex", { mcpServerNames: ["mh_browser"] });
  await f.browse("navigate", { url });
  const entry = f.manager.entries.get("member");
  let release;
  entry.queue = new Promise(resolve => { release = resolve; });
  const click = f.browse("click", { selector: "#go" });
  await new Promise(resolve => setImmediate(resolve));
  f.next(); release();
  await assert.rejects(click, { statusCode: 409 });
  assert.equal(f.result.text, "Ready");
});

test("isolated Chrome uses the same page for the right panel and the on-demand tool", { timeout: 30000 }, async t => {
  try { chromeExecutable(); } catch { return t.skip("no Chrome installed"); }
  const server = http.createServer((req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end('<title>Local fixture</title><input id="entry"><button id="go" onclick="document.querySelector(\'p\').textContent=document.querySelector(\'input\').value">Go</button><p>start</p>');
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const f = setup(t, true);
  const url = "http://127.0.0.1:" + server.address().port + "/";
  assert.equal((await f.browse("navigate", { url })).title, "Local fixture");
  await f.browse("type", { selector: "#entry", text: "页面已共享" });
  await f.browse("click", { selector: "#go" });
  const panel = await f.manager.action("member", { op: "snapshot" });
  assert.match(panel.state.snapshot.text, /页面已共享/);
  assert.equal(f.approvals(), 1);
});

test("full executionMode auto-permits mh_browse without prompting while still honoring Stop and permission downgrade", async t => {
  const f = setup(t);
  f.session.executionMode = "full";
  f.job.executionMode = "full";
  await f.browse("navigate", { url: f.result.url });
  await f.browse("snapshot");
  await f.browse("click", { selector: "#go" });
  assert.equal(f.approvals(), 0);
  // Stop still blocks AI immediately even in full access
  await f.manager.action("member", { op: "stopAI" });
  await assert.rejects(f.browse("snapshot"), { statusCode: 403, message: /用户已停止浏览器操作/ });
  // Downgrading executionMode back to project restores approval requirement
  await f.manager.action("member", { op: "resumeAI" });
  f.session.executionMode = "project";
  f.session.permissionRevision = 1;
  f.job.executionMode = "project";
  f.next();
  await f.browse("snapshot");
  assert.equal(f.approvals(), 1);
});
