"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createAppServer } = require("../lib/http");
const { createExtensionsHost } = require("../lib/extensions-host");

// This function is written to a temporary script. It binds only to loopback
// and rejects unauthenticated requests, including the health probe.
function syntheticSidecar() {
  const http = require("node:http");
  const token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
  const id = process.argv[2];
  let prefs = {};
  const server = http.createServer(async (req, res) => {
    if (!token || req.headers["x-sidecar-token"] !== token) {
      res.writeHead(403).end();
      return;
    }
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/") return res.end("<h1>" + id + "</h1>");
    if (url.pathname === "/preload.js") return res.end("window.sidecar = {};");
    res.setHeader("Content-Type", "application/json");
    if (url.pathname === "/healthz") return res.end('{"ok":true}');
    if (url.pathname === "/api/prefs") {
      if (req.method === "POST") {
        let body = "";
        for await (const chunk of req) body += chunk;
        prefs = JSON.parse(body);
      }
      return res.end(JSON.stringify({ ok: true, prefs }));
    }
    if (url.pathname === "/api/info") {
      return res.end(JSON.stringify({ id, range: url.searchParams.get("range"), pid: process.pid }));
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1", () => console.log("http://127.0.0.1:" + server.address().port));
}

function createPlugin(root, id, huixin) {
  const dir = path.join(root, id);
  const sidecar = path.join(dir, "sidecars", "sample");
  fs.mkdirSync(sidecar, { recursive: true });
  fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({ name: id, displayName: id, huixin }));
  fs.writeFileSync(path.join(sidecar, "sidecar.json"), JSON.stringify({
    has_web_ui: true, command: "node", args: ["fixture.cjs", id],
    ui_config: { views: [{ title: "Fixture " + id, path: "/" }] },
  }));
  fs.writeFileSync(path.join(sidecar, "fixture.cjs"), "(" + syntheticSidecar.toString() + ")();");
  return dir;
}

function createStubRelay(dataDir) {
  return {
    _backendServices: true,
    store: { dataDir, state: { sessions: {}, tasks: {}, settings: {} }, save: () => {} },
    closing: false,
    noModelCalls: true,
    persistenceHealth: () => ({ status: "healthy", writable: true }),
    assertPersistenceWritable: () => {},
    snapshot: () => ({ sessions: {}, tasks: {}, settings: {}, projects: [], spaces: [] }),
    bootstrapSnapshot: async () => ({ sessions: {}, tasks: {}, settings: {}, projects: [], spaces: [] }),
    listSessions: () => ({ sessions: [] }),
    listTasks: () => ({ tasks: [] }),
    close: async () => {},
  };
}

async function reqJson(base, p, { method = "GET", body, origin } = {}) {
  const headers = { Accept: "application/json" };
  if (origin !== false) headers.Origin = origin || base;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${base}${p}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    redirect: "manual",
  });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, headers: res.headers, data };
}

async function fixture(t) {
  const tmp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmp, "huixin-ext-test-"));
  const options = {
    workspaceRoot: root,
    dataDir: path.join(root, "data"),
    antigravityPluginsDir: path.join(root, "available"),
  };
  const relay = createStubRelay(options.dataDir);
  const server = createAppServer({
    relay,
    publicDir: path.join(root, "v05"),
    port: 0,
    noModelCalls: true,
    extensionsOptions: options,
  });
  t.after(async () => {
    if (server.listening) await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    const target = fs.realpathSync(root);
    assert.equal(path.dirname(target), tmp);
    assert.match(path.basename(target), /^huixin-ext-test-/);
    fs.rmSync(target, { recursive: true });
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  return { base: "http://127.0.0.1:" + server.address().port, plugins: path.join(root, "extensions"), options };
}

test("a clean workspace has no extensions, registry, or assigned shortcuts", async (t) => {
  const { base, plugins, options } = await fixture(t);
  const listed = await reqJson(base, "/api/extensions");
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.data.extensions, []);
  assert.equal(listed.data.bundledDir, plugins);
  assert.equal(fs.existsSync(plugins), false);
  assert.equal(fs.existsSync(options.dataDir), false);
  assert.deepEqual((await reqJson(base, "/api/extensions/scan")).data.plugins, []);
  assert.equal((await reqJson(base, "/ext/unknown/")).status, 404);
});

test("only installed plugins can receive local menu preferences, never launch or permission overrides", async (t) => {
  const { base, plugins, options } = await fixture(t);
  fs.mkdirSync(plugins);
  const menuPath = path.join(plugins, ".huixin-menu.json");
  const menu = {
    alpha: { shortTitle: "Local", shortcut: ["Alt", "Shift", "J"], icon: "puzzle", order: 0,
      command: "forbidden", args: [], pluginDir: "other", entryPath: "/other", enabled: false, removable: true },
    beta: { shortcut: ["Ctrl", "K"], icon: "<svg />", order: "first" },
    absent: { shortTitle: "Missing", shortcut: ["Alt", "Shift", "K"] },
  };
  fs.writeFileSync(menuPath, JSON.stringify(menu));
  assert.deepEqual((await reqJson(base, "/api/extensions")).data.extensions, []);
  const dir = createPlugin(plugins, "alpha", { shortTitle: "Manifest", order: 300, shortcut: ["Alt", "Shift", "N"] });
  createPlugin(plugins, "beta");
  const host = createExtensionsHost(options);
  t.after(() => host.dispose());
  const def = host.getDefinition("alpha");
  assert.equal(def.command, "node");
  assert.deepEqual(def.args, ["fixture.cjs", "alpha"]);
  assert.equal(def.pluginDir, dir);
  assert.equal(def.entryPath, "/");
  const [first, second] = (await reqJson(base, "/api/extensions")).data.extensions;
  assert.equal(first.id, "alpha");
  assert.equal(first.shortTitle, "Local");
  assert.equal(first.icon, "puzzle");
  assert.deepEqual(first.shortcut, ["Alt", "Shift", "J"]);
  assert.equal(first.enabled, true);
  assert.equal(first.removable, false);
  assert.equal(second.shortTitle, "Fixture beta");
  assert.equal(second.icon, "plug");
  assert.equal(second.shortcut, null);
  fs.writeFileSync(menuPath, "{}");
  const original = host.getDefinition("alpha");
  assert.equal(original.shortTitle, "Manifest");
  assert.deepEqual(original.shortcut, ["Alt", "Shift", "N"]);
});

test("an explicit shortcut works only for a unique, enabled owner", async (t) => {
  const { base, plugins } = await fixture(t);
  const shortcut = ["Alt", "Shift", "N"];
  for (const id of ["alpha", "beta", "gamma"]) createPlugin(plugins, id, { shortcut });
  createPlugin(plugins, "invalid", { shortcut: ["Alt", "Shift", "NO"] });
  const list = async () => (await reqJson(base, "/api/extensions")).data.extensions;
  assert.deepEqual((await list()).map(row => row.shortcut), [null, null, null, null]);
  for (const id of ["alpha", "beta"]) {
    const disabled = await reqJson(base, "/api/extensions/" + id, { method: "PATCH", body: { enabled: false } });
    assert.equal(disabled.data.extension.shortcut, null);
    assert.equal((await reqJson(base, "/ext/" + id + "/")).status, 409);
  }
  assert.deepEqual((await list()).find(row => row.id === "gamma").shortcut, shortcut);
});

test("local discovery, authenticated loopback proxy, independent sidecars and restart", async (t) => {
  const { base, plugins } = await fixture(t);
  createPlugin(plugins, "alpha");
  createPlugin(plugins, "beta");
  const listed = await reqJson(base, "/api/extensions");
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.data.extensions.map(e => e.id), ["alpha", "beta"]);
  assert.ok(listed.data.extensions.every(e => !e.running && !e.shortcut));
  const redir = await fetch(`${base}/ext/alpha`, { redirect: "manual" });
  assert.equal(redir.status, 302);
  assert.equal(redir.headers.get("location"), "/ext/alpha/");
  for (const id of ["alpha", "beta"]) {
    const page = await fetch(`${base}/ext/${id}/`, { headers: { Accept: "text/html" } });
    assert.equal(page.status, 200);
    assert.equal(await page.text(), "<h1>" + id + "</h1>");
    assert.equal(page.headers.has("x-sidecar-token"), false);
  }
  const preload = await fetch(`${base}/ext/alpha/preload.js`);
  assert.equal(preload.status, 200);
  assert.match(await preload.text(), /window\.sidecar/);
  const info = async id => (await reqJson(base, "/ext/" + id + "/api/info?range=7d")).data;
  const first = await info("alpha"), second = await info("beta");
  assert.equal(first.id, "alpha");
  assert.equal(second.id, "beta");
  assert.equal(second.range, "7d");
  assert.notEqual(first.pid, second.pid);
  const prefs = await reqJson(base, "/ext/alpha/api/prefs", {
    method: "POST",
    body: { label: "合成偏好" },
  });
  assert.equal(prefs.status, 200);
  assert.deepEqual(prefs.data, { ok: true, prefs: { label: "合成偏好" } });
  const crossPost = await reqJson(base, "/ext/alpha/api/prefs", {
    method: "POST",
    body: { label: "cross" },
    origin: "https://example.invalid",
  });
  assert.equal(crossPost.status, 403);
  assert.deepEqual((await reqJson(base, "/ext/alpha/api/prefs")).data.prefs, prefs.data.prefs);
  assert.deepEqual((await reqJson(base, "/ext/beta/api/prefs")).data.prefs, {});
  assert.equal((await reqJson(base, "/api/extensions/alpha", { method: "DELETE" })).status, 409);
  const restarted = await reqJson(base, "/api/extensions/alpha/restart", { method: "POST", body: {} });
  assert.equal(restarted.status, 200);
  assert.equal(restarted.data.extension.running, true);
  assert.deepEqual((await reqJson(base, "/ext/alpha/api/prefs")).data.prefs, {});
  assert.equal((await info("beta")).pid, second.pid);
});

test("explicit registrations stay local, can be disabled and can be removed without deleting files", async (t) => {
  const { base, options } = await fixture(t);
  const dir = createPlugin(options.antigravityPluginsDir, "external");
  const scan = await reqJson(base, "/api/extensions/scan");
  assert.deepEqual(scan.data.plugins.map(p => p.id), ["external"]);
  assert.deepEqual((await reqJson(base, "/api/extensions")).data.extensions, []);
  const added = await reqJson(base, "/api/extensions/register", { method: "POST", body: { kind: "sidecar", dir } });
  assert.equal(added.status, 201);
  assert.equal(added.data.extension.removable, true);
  assert.equal(added.data.extension.running, false);
  assert.equal((await reqJson(base, "/api/extensions/external", { method: "DELETE" })).status, 200);
  assert.equal(fs.existsSync(path.join(dir, "plugin.json")), true);
  const badWeb = await reqJson(base, "/api/extensions/register", {
    method: "POST",
    body: { kind: "web", displayName: "Bad", url: "javascript:alert(1)" },
  });
  assert.equal(badWeb.status, 400);

  const addedWeb = await reqJson(base, "/api/extensions/register", {
    method: "POST",
    body: { kind: "web", displayName: "本地文档", url: "https://example.invalid" },
  });
  assert.equal(addedWeb.status, 201);
  const customId = addedWeb.data.extension.id;
  assert.equal(addedWeb.data.extension.removable, true);

  const disabled = await reqJson(base, `/api/extensions/${customId}`, {
    method: "PATCH",
    body: { enabled: false },
  });
  assert.equal(disabled.status, 200);
  assert.equal(disabled.data.extension.enabled, false);

  const delCustom = await reqJson(base, `/api/extensions/${customId}`, { method: "DELETE" });
  assert.equal(delCustom.status, 200);
  assert.equal(delCustom.data.removedId, customId);
  assert.deepEqual((await reqJson(base, "/api/extensions")).data.extensions, []);
});
