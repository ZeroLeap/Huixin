"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPanelWorkspace } = require("../lib/panel-workspace");
const { planSessionContentCleanup, executeSessionContentCleanup } = require("../lib/session-content-cleanup");
const { createManagedBrowserManager } = require("../lib/managed-browser");
const { BrowserSession } = require("../lib/browser-mcp");

function fixture(t, opts = {}) {
  const sessions = Object.fromEntries(["alpha", "beta"].map(id => [id, { id, project: __dirname }]));
  const dataDir = opts.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), "mh-panel-fixture-"));
  if (!opts.dataDir) t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const panel = createPanelWorkspace({ dataDir, getSession: id => sessions[id], ...opts });
  t.after(() => panel.close());
  const request = (method, rest, body = {}, sid = "alpha") => panel.dispatch({ method, pathname: "/api/sessions/" + sid + "/panel/" + rest, body });
  return { panel, sessions, dataDir, request };
}
const status = code => err => err.statusCode === code;

test("page templates, restart, revision conflicts and session isolation", async t => {
  const { dataDir, sessions, request } = fixture(t);
  const templates = (await request("GET", "pages")).body.templates;
  assert.equal(templates.length, 5);
  const { body: page } = await request("POST", "pages", { template: "todo" });
  assert.equal(page.content, "- [ ] ");
  const route = "pages/" + page.id;
  const writes = await Promise.allSettled(["A", "B"].map(content => request("PUT", route, { content, expectedRevision: 1 })));
  assert.equal(writes.filter(w => w.status === "fulfilled").length, 1);
  assert.equal(writes.find(w => w.status === "rejected").reason.statusCode, 409);
  assert.equal((await request("GET", route)).body.revision, 2);
  assert.equal((await request("GET", "pages")).body.pages[0].content, undefined);
  await assert.rejects(request("GET", route, {}, "beta"), status(404));
  await assert.rejects(request("POST", "pages", { template: "__proto__" }), status(400));
  assert.ok(!Object.hasOwn(sessions.alpha, "panelPages"));
  const reopened = fixture(t, { dataDir });
  assert.equal((await reopened.request("GET", route)).body.content, "A");
});
test("failed durable save leaves the previous page and revision intact", async t => {
  let fail = false;
  const { request } = fixture(t, { assertWritable() { if (fail) throw new Error("disk full"); } });
  const { body: page } = await request("POST", "pages");
  fail = true;
  await assert.rejects(request("PUT", "pages/" + page.id, { expectedRevision: 1, content: "draft" }), /disk full/);
  assert.deepEqual((await request("GET", "pages/" + page.id)).body, page);
});
test("conditional deletion is session-scoped and survives restart", async t => {
  let writable = true;
  const { request, dataDir } = fixture(t, { assertWritable() { if (!writable) throw Error("readonly"); } });
  const original = (await request("POST", "pages")).body;
  const keep = (await request("POST", "pages", { template: "weekly" })).body;
  const route = "pages/" + original.id;
  const version = { expectedRevision: original.revision };
  await assert.rejects(request("DELETE", route, version, "beta"), status(404));
  await assert.rejects(request("DELETE", route), status(400));
  await assert.rejects(request("DELETE", route, { ...version, deleteAll: true }), status(400));
  const updated = (await request("PUT", route, { ...version, content: "new revision" })).body;
  await assert.rejects(request("DELETE", route, version), status(409));
  writable = false;
  await assert.rejects(request("DELETE", route, { expectedRevision: updated.revision }), /readonly/);
  assert.deepEqual((await request("GET", route)).body, updated);
  writable = true;
  const result = await request("DELETE", route, { expectedRevision: updated.revision });
  assert.deepEqual(result, { status: 200, body: { deleted: true, id: original.id } });
  const reopened = fixture(t, { dataDir });
  await assert.rejects(reopened.request("GET", route), status(404));
  await assert.rejects(reopened.request("DELETE", route, version), status(404));
  assert.deepEqual((await reopened.request("GET", "pages/" + keep.id)).body, keep);
});
test("permanent content cleanup includes exact session pages and preserves other workspaces", async t => {
  const { dataDir, sessions, request } = fixture(t);
  await request("POST", "pages", { content: "alpha body" });
  const other = (await request("POST", "pages", { content: "beta body" }, "beta")).body;
  const relay = { store: { dataDir, state: { sessions, order: Object.keys(sessions) } } };
  const plan = planSessionContentCleanup(relay, ["alpha"]);
  const cleaned = executeSessionContentCleanup(relay, plan);
  assert.equal(cleaned.filesDeleted, 1);
  assert.equal(fs.existsSync(path.join(dataDir, "panel-pages", "alpha.json")), false);
  assert.equal((await request("GET", "pages/" + other.id, {}, "beta")).body.content, "beta body");
});
test("terminal lifecycle, clean output ownership, bounded history and fixed CLI profile", async t => {
  let args, writes = [], closes = 0, sizes = [];
  const executable = process.execPath;
  const { request } = fixture(t, { terminalOptions: { resolveAgy: () => executable, pty: {
    canUsePanelPty: () => true,
    async openPanelPty(opts) { args = opts; return { write: async s => writes.push(s), resize: async (...s) => sizes.push(s), close: async () => { closes++; } }; },
  } } });
  const { body: tab } = await request("POST", "terminals", { profile: "antigravity" });
  assert.equal(tab.interactive, "pty");
  assert.equal((await request("GET", "terminals")).body.terminals[0].exitStatus, null);
  assert.equal(args.cwd, __dirname);
  assert.equal(args.executable, executable);
  assert.deepEqual(args.args, []);
  const route = "terminals/" + tab.terminalId;
  await assert.rejects(request("POST", "terminals", { executable }), status(400));
  await assert.rejects(request("POST", route, { input: "private" }, "beta"), status(404));
  await request("POST", route, { input: "hello\r" });
  await request("POST", route, { cols: 90, rows: 25 });
  assert.deepEqual(writes, ["hello\r"]);
  assert.deepEqual(sizes, [[90, 25]]);
  args.onData(Buffer.alloc(300000, 42)); args.onData(Buffer.from("trailing"));
  const output = (await request("GET", route)).body;
  assert.equal(output.truncated, true);
  assert.equal(output.output.length, 262144);
  assert.ok(output.output.endsWith("trailing"));
  args.onExit({ code: 7 });
  assert.equal((await request("GET", route)).body.exitStatus.exitCode, 7);
  assert.deepEqual((await request("GET", "terminals")).body.terminals, [
    { ...tab, exitStatus: { exitCode: 7, signal: null } },
  ]);
  await assert.rejects(request("POST", route, { input: "exit" }), status(409));
  await assert.rejects(request("DELETE", route, { expectedRevision: 1 }), status(400));
  await request("DELETE", route); assert.equal(closes, 1);
  await assert.rejects(request("GET", route), status(404));
});
test("line terminal list preserves exit status without copying the output", {timeout: 15000}, async t => {
  const { request } = fixture(t, { terminalOptions: { pty: { canUsePanelPty: () => false } } });
  const { body: tab } = await request("POST", "terminals");
  const route = "terminals/" + tab.terminalId;
  assert.equal(tab.interactive, "line");
  assert.equal((await request("GET", "terminals")).body.terminals[0].exitStatus, null);
  await request("POST", route, { input: "echo synthetic-output\nexit 7\n" });
  let summary;
  const deadline = Date.now() + 8000;
  do {
    summary = (await request("GET", "terminals")).body.terminals[0];
    if (summary.exitStatus) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  } while (Date.now() < deadline);
  assert.deepEqual(summary, { ...tab, exitStatus: { exitCode: 7, signal: null } });
  assert.deepEqual((await request("GET", route)).body.exitStatus, summary.exitStatus);
  await assert.rejects(request("POST", route, { input: "exit\n" }), status(409));
});
test("closing during PTY startup reaps the late child and rejects the pending create", async t => {
  let complete, closes = 0;
  const { request, panel } = fixture(t, { terminalOptions: { pty: { canUsePanelPty: () => true, openPanelPty: () => new Promise(r => { complete = r; }) } } });
  const create = request("POST", "terminals");
  assert.equal(panel.hasTerminals("alpha"), true);
  const closing = panel.closeSession("alpha");
  complete({ close: async () => { closes++; } });
  await closing;
  await assert.rejects(create, status(409));
  assert.equal(closes, 1);
  assert.equal(panel.hasTerminals("alpha"), false);
});
test("native profile fails explicitly on machines without a PTY", async t => {
  const { request } = fixture(t, { terminalOptions: { pty: { canUsePanelPty: () => false } } });
  await assert.rejects(request("POST", "terminals", { profile: "antigravity" }), status(501));
});
test("browser changes real viewport metrics and binds point picking to the current document", async t => {
  const commands = [];
  const browser = new BrowserSession();
  browser.ensureWebPage = async () => {};
  browser.command = async (...args) => commands.push(args);
  browser.snapshot = async () => ({ url: "https://example.invalid", title: "test" });
  browser.navigate = async () => browser.snapshot();
  browser.close = async () => {};
  browser.evaluate = async expression => ({ tag: expression.includes("elementFromPoint") ? "button" : "invalid" });
  const manager = createManagedBrowserManager({ getSession: () => ({ engine: "pi" }), createBrowser: () => browser });
  t.after(() => manager.close());
  const { state } = await manager.action("alpha", { op: "navigate", args: { url: "https://example.invalid" } });
  const version = { expectedGeneration: state.generation, expectedDocument: state.documentId };
  await manager.action("alpha", { ...version, op: "viewport", args: { mode: "mobile" } });
  assert.equal(commands[0][0], "Emulation.setDeviceMetricsOverride"); assert.equal(commands[0][1].width, 390);
  assert.equal(manager.state("alpha").viewport, "mobile");
  await manager.action("alpha", { ...version, op: "viewport", args: { mode: "desktop" } });
  assert.equal(commands[1][0], "Emulation.clearDeviceMetricsOverride");
  await assert.rejects(manager.action("alpha", { ...version, op: "pick", args: { x: 2, y: 0 } }), status(400));
  await assert.rejects(manager.action("alpha", { ...version, expectedDocument: "stale", op: "pick", args: { x: 0, y: 0 } }), status(409));
  const picked = await manager.action("alpha", { ...version, op: "pick", args: { x: .5, y: .5 } });
  assert.equal(picked.result.tag, "button");
});

test("isolated Chrome picks without clicking and captures the 390px viewport", { skip: process.env.MH_BROWSER_LIVE !== "1", timeout: 45000 }, async t => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end('<button id="target" style="position:fixed;inset:0;width:100%;height:100%" onclick="document.title=123">Inspect</button>');
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = new BrowserSession({ timeoutMs: 10000 });
  t.after(() => browser.close());
  await browser.navigate("http://127.0.0.1:" + server.address().port);
  await browser.viewport("mobile");
  assert.deepEqual(await browser.evaluate("[innerWidth,innerHeight]"), [390, 844]);
  const element = await browser.pick(.5, .5);
  assert.equal(element.selector, "#target");
  assert.equal(element.name, "Inspect");
  assert.equal(await browser.evaluate("document.title"), "");
  const png = Buffer.from((await browser.screenshot()).data, "base64");
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [390, 844]);
  await browser.viewport("desktop");
  assert.ok(await browser.evaluate("innerWidth > 390"));
});
