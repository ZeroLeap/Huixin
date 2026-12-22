"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createAppServer } = require("../lib/http");
const { createExtensionsHost, inspectExtensionDir, isValidWebUrl } = require("../lib/extensions-host");

// This function is written to a temporary script. It binds only to loopback
// and rejects unauthenticated requests, including the health probe.
function syntheticSidecar() {
  const http = require("node:http");
  const token = process.env.HUIXIN_EXT_UI_TOKEN || process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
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

function createHuixinExt(root, folderName, manifest, withScriptId) {
  const dir = path.join(root, folderName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "huixin-ext.json"), JSON.stringify(manifest));
  if (withScriptId) {
    const scriptDir = manifest.cwd ? path.join(dir, manifest.cwd) : dir;
    fs.mkdirSync(scriptDir, { recursive: true });
    fs.writeFileSync(path.join(scriptDir, "fixture.cjs"), "(" + syntheticSidecar.toString() + ")();");
  }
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
    huixinExtensionsDir: path.join(root, "huixin-extensions"),
    huixinPluginsDir: path.join(root, "huixin-plugins"),
    antigravityPluginsDir: path.join(root, "available"),
    claudePluginsDir: path.join(root, "claude-cache"),
    codexPluginsDir: path.join(root, "codex-cache"),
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
  assert.equal(listed.data.huixinExtensionsDir, options.huixinExtensionsDir);
  assert.equal(listed.data.antigravityPluginsDir, options.antigravityPluginsDir);
  assert.deepEqual(listed.data.scanDirs.map(d => d.source), ["huixin", "huixin-plugin", "antigravity", "claude", "codex"]);
  assert.equal(fs.existsSync(plugins), false);
  assert.equal(fs.existsSync(options.dataDir), false);
  const scan = await reqJson(base, "/api/extensions/scan");
  assert.deepEqual(scan.data.plugins, []);
  assert.equal(scan.data.dir, options.huixinExtensionsDir);
  assert.equal(scan.data.dirs.length, 5);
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

test("huixin extensions directory auto-discovers huixin-ext.json (sidecar & web) and rejects unsafe manifests", async (t) => {
  const { base, options } = await fixture(t);

  createHuixinExt(
    options.huixinExtensionsDir,
    "hx-sidecar",
    {
      id: "hx-sidecar",
      kind: "sidecar",
      displayName: "彗心本地仪表盘",
      shortTitle: "仪表盘",
      description: "轻量 huixin-ext.json sidecar 扩展",
      version: "1.3.0",
      icon: "activity",
      shortcut: ["Alt", "Shift", "H"],
      command: "node",
      args: ["fixture.cjs", "hx-sidecar"],
    },
    "hx-sidecar"
  );

  createHuixinExt(options.huixinExtensionsDir, "hx-web", {
    id: "hx-web-docs",
    kind: "web",
    displayName: "彗心离线文档",
    shortTitle: "文档",
    description: "轻量 huixin-ext.json web 扩展",
    version: "2.0.0",
    icon: "globe",
    url: "https://developer.mozilla.org/zh-CN/",
  });

  // Unsafe manifests must be silently rejected during discovery
  createHuixinExt(options.huixinExtensionsDir, "bad-js-url", {
    id: "bad-js",
    kind: "web",
    displayName: "Bad JS",
    url: "javascript:alert(1)",
  });
  createHuixinExt(options.huixinExtensionsDir, "bad-cwd", {
    id: "bad-cwd",
    kind: "sidecar",
    displayName: "Bad CWD",
    cwd: "../outside",
    command: "node",
    args: ["fixture.cjs"],
  });

  const listed = await reqJson(base, "/api/extensions");
  assert.equal(listed.status, 200);
  assert.equal(listed.data.huixinExtensionsDir, options.huixinExtensionsDir);
  assert.deepEqual(listed.data.extensions.map(e => e.id).sort(), ["hx-sidecar", "hx-web-docs"]);

  const sc = listed.data.extensions.find(e => e.id === "hx-sidecar");
  assert.equal(sc.source, "huixin");
  assert.equal(sc.removable, false);
  assert.equal(sc.shortTitle, "仪表盘");
  assert.equal(sc.icon, "activity");
  assert.deepEqual(sc.shortcut, ["Alt", "Shift", "H"]);

  const wb = listed.data.extensions.find(e => e.id === "hx-web-docs");
  assert.equal(wb.source, "huixin");
  assert.equal(wb.kind, "web");
  assert.equal(wb.status, "ready");
  assert.equal(wb.entryUrl, "https://developer.mozilla.org/zh-CN/");
  assert.equal(wb.removable, false);

  // Sidecar from huixin-ext.json boots and responds through loopback proxy
  const page = await fetch(`${base}/ext/hx-sidecar/`, { headers: { Accept: "text/html" } });
  assert.equal(page.status, 200);
  assert.equal(await page.text(), "<h1>hx-sidecar</h1>");

  // Auto-loaded huixin extensions can be disabled but not deleted via API
  const disabled = await reqJson(base, "/api/extensions/hx-web-docs", { method: "PATCH", body: { enabled: false } });
  assert.equal(disabled.status, 200);
  assert.equal(disabled.data.extension.enabled, false);
  assert.equal((await reqJson(base, "/api/extensions/hx-web-docs", { method: "DELETE" })).status, 409);

  // inspectExtensionDir parses both direct huixin-ext.json and rejects invalid manifests
  assert.equal(inspectExtensionDir(path.join(options.huixinExtensionsDir, "bad-js-url")), null);
  assert.equal(inspectExtensionDir(path.join(options.huixinExtensionsDir, "bad-cwd")), null);
});

test("multi-source local scan discovers Huixin, Antigravity, Claude and Codex plugins within depth limit", async (t) => {
  const { base, options } = await fixture(t);

  // 1. ~/.huixin/extensions (depth 1, auto-loaded)
  createHuixinExt(options.huixinExtensionsDir, "auto-web", {
    id: "auto-web",
    kind: "web",
    displayName: "彗心内置白板",
    url: "https://excalidraw.com",
  });
  // 2. ~/.huixin/plugins (depth 1)
  createHuixinExt(
    options.huixinPluginsDir,
    "hx-plug-tool",
    {
      id: "hx-plug-tool",
      kind: "sidecar",
      displayName: "彗心插件工具",
      command: "node",
      args: ["fixture.cjs", "hx-plug-tool"],
    },
    "hx-plug-tool"
  );
  // 3. ~/.gemini/config/plugins (Antigravity sidecar)
  createPlugin(options.antigravityPluginsDir, "ag-monitor");
  // 4. ~/.claude/plugins/cache/<marketplace>/<plugin>/<version> (depth 3, sidecar.json without plugin.json -> derives id from parent plugin name)
  const claudeDir = path.join(options.claudePluginsDir, "official", "claude-dash", "1.2.0");
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(path.join(claudeDir, "sidecar.json"), JSON.stringify({
    has_web_ui: true,
    display_name: "Claude 仪表盘",
    command: "node",
    args: ["fixture.cjs", "claude-dash"],
  }));
  fs.writeFileSync(path.join(claudeDir, "fixture.cjs"), "(" + syntheticSidecar.toString() + ")();");
  // Depth 4 inside Claude cache should be ignored
  createPlugin(path.join(options.claudePluginsDir, "a", "b", "c"), "too-deep");
  // Non-web sidecar should be ignored
  const nonWebDir = path.join(options.claudePluginsDir, "official", "cli-only", "0.1.0");
  fs.mkdirSync(nonWebDir, { recursive: true });
  fs.writeFileSync(path.join(nonWebDir, "sidecar.json"), JSON.stringify({ has_web_ui: false, command: "node", args: [] }));
  // 5. ~/.codex/plugins/cache/<hub>/<plugin>/<version> (depth 3, huixin-ext.json)
  const codexDir = createHuixinExt(
    path.join(options.codexPluginsDir, "hub", "codex-inspect"),
    "2.0.0",
    {
      id: "codex-inspect",
      kind: "sidecar",
      displayName: "Codex 检视器",
      version: "2.0.0",
      command: "node",
      args: ["fixture.cjs", "codex-inspect"],
    },
    "codex-inspect"
  );

  const scan = await reqJson(base, "/api/extensions/scan");
  assert.equal(scan.status, 200);
  assert.equal(scan.data.dir, options.huixinExtensionsDir);
  assert.deepEqual(
    scan.data.dirs.map(d => [d.source, d.exists]),
    [
      ["huixin", true],
      ["huixin-plugin", true],
      ["antigravity", true],
      ["claude", true],
      ["codex", true],
    ]
  );

  const bySource = new Map(scan.data.plugins.map(p => [p.source, p]));
  assert.equal(scan.data.plugins.length, 5);
  assert.equal(bySource.get("huixin").sourceLabel, "彗心扩展");
  assert.equal(bySource.get("huixin").alreadyInstalled, true);
  assert.equal(bySource.get("huixin-plugin").sourceLabel, "彗心插件");
  assert.equal(bySource.get("huixin-plugin").alreadyInstalled, false);
  assert.equal(bySource.get("antigravity").sourceLabel, "Antigravity");
  assert.equal(bySource.get("claude").sourceLabel, "Claude");
  assert.equal(bySource.get("claude").id, "claude-dash");
  assert.equal(bySource.get("codex").sourceLabel, "Codex");
  assert.equal(bySource.get("codex").id, "codex-inspect");

  // Alias compatibility check on host instance
  const host = createExtensionsHost(options);
  t.after(() => host.dispose());
  assert.deepEqual(host.scanAntigravityPlugins(), host.scanLocalExtensions());

  // Registering scanned Claude & Codex plugins preserves their source badges and remains removable
  const regClaude = await reqJson(base, "/api/extensions/register", {
    method: "POST",
    body: { kind: "sidecar", dir: claudeDir, id: "claude-dash", displayName: "Claude 面板" },
  });
  assert.equal(regClaude.status, 201);
  assert.equal(regClaude.data.extension.id, "claude-dash");
  assert.equal(regClaude.data.extension.source, "claude");
  assert.equal(regClaude.data.extension.removable, true);

  const regCodex = await reqJson(base, "/api/extensions/register", {
    method: "POST",
    body: { kind: "sidecar", dir: codexDir },
  });
  assert.equal(regCodex.status, 201);
  assert.equal(regCodex.data.extension.id, "codex-inspect");
  assert.equal(regCodex.data.extension.source, "codex");

  const rescan = await reqJson(base, "/api/extensions/scan");
  assert.equal(rescan.data.plugins.find(p => p.source === "claude").alreadyInstalled, true);
  assert.equal(rescan.data.plugins.find(p => p.source === "codex").alreadyInstalled, true);
});

test("registerExtension supports explicit id, shortTitle and description with stable id reuse", async (t) => {
  const { base, options } = await fixture(t);

  // Market-style web-ext registration with explicit id / shortTitle / description
  const first = await reqJson(base, "/api/extensions/register", {
    method: "POST",
    body: {
      kind: "web",
      id: "mdn-docs",
      displayName: "MDN Web Docs",
      shortTitle: "MDN",
      description: "Web 标准权威文档",
      url: "https://developer.mozilla.org",
    },
  });
  assert.equal(first.status, 201);
  assert.equal(first.data.extension.id, "mdn-docs");
  assert.equal(first.data.extension.shortTitle, "MDN");
  assert.equal(first.data.extension.description, "Web 标准权威文档");
  assert.equal(first.data.extension.source, "custom-web");
  assert.equal(first.data.extension.removable, true);

  // Re-registering with the same explicit id updates in place without creating mdn-docs-2
  const second = await reqJson(base, "/api/extensions/register", {
    method: "POST",
    body: {
      kind: "web",
      id: "mdn-docs",
      displayName: "MDN Web Docs",
      shortTitle: "MDN 文档",
      description: "更新后的文档说明",
      url: "https://developer.mozilla.org/zh-CN/",
    },
  });
  assert.equal(second.status, 201);
  assert.equal(second.data.extension.id, "mdn-docs");
  assert.equal(second.data.extension.shortTitle, "MDN 文档");
  assert.equal(second.data.extension.description, "更新后的文档说明");

  const listed = await reqJson(base, "/api/extensions");
  assert.deepEqual(listed.data.extensions.map(e => e.id), ["mdn-docs"]);

  // Without explicit id, duplicate displayName still gets auto-suffixed
  const a1 = await reqJson(base, "/api/extensions/register", {
    method: "POST",
    body: { kind: "web", displayName: "DevDocs", url: "https://devdocs.io" },
  });
  const a2 = await reqJson(base, "/api/extensions/register", {
    method: "POST",
    body: { kind: "web", displayName: "DevDocs", url: "https://devdocs.io/css/" },
  });
  assert.equal(a1.data.extension.id, "devdocs");
  assert.equal(a2.data.extension.id, "devdocs-2");

  // Explicit id colliding with non-removable huixin extension returns 409
  createHuixinExt(options.huixinExtensionsDir, "locked-ext", {
    id: "locked-ext",
    kind: "web",
    displayName: "锁定扩展",
    url: "https://example.invalid",
  });
  const conflict = await reqJson(base, "/api/extensions/register", {
    method: "POST",
    body: { kind: "web", id: "locked-ext", displayName: "覆盖", url: "https://example.invalid/other" },
  });
  assert.equal(conflict.status, 409);
});

async function createDirLink(target, dest) {
  const linkType = process.platform === "win32" ? "junction" : "dir";
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      fs.symlinkSync(target, dest, linkType);
      return;
    } catch (err) {
      if ((err.code === "EPERM" || err.code === "EBUSY") && attempt < 5) {
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
}

test("security boundaries block disallowed commands, control chars, oversized manifests and symlink/junction escapes", async (t) => {
  const { base, options } = await fixture(t);
  const outsideRoot = path.join(path.dirname(options.dataDir), "outside-secret");
  fs.mkdirSync(outsideRoot, { recursive: true });
  const outsideBin = path.join(outsideRoot, "outside-tool.bin");
  fs.writeFileSync(outsideBin, "fake-binary");

  // 1) Disallowed command, forbidden args (\0/\r\n/>64), control chars in URL, oversized manifest (>256 KiB)
  const evilCmdDir = createHuixinExt(options.huixinExtensionsDir, "evil-cmd", {
    id: "evil-cmd",
    kind: "sidecar",
    displayName: "Evil Cmd",
    command: "cmd.exe",
    args: ["--help"],
  });
  const evilArgsDir = createHuixinExt(options.huixinExtensionsDir, "evil-args", {
    id: "evil-args",
    kind: "sidecar",
    displayName: "Evil Args",
    command: "node",
    args: ["ok.js", "bad\r\narg"],
  });
  const tooManyArgsDir = createHuixinExt(options.huixinExtensionsDir, "many-args", {
    id: "many-args",
    kind: "sidecar",
    displayName: "Many Args",
    command: "node",
    args: Array.from({ length: 65 }, (_, i) => String(i)),
  });
  const oversizedDir = path.join(options.huixinExtensionsDir, "oversized-manifest");
  fs.mkdirSync(oversizedDir, { recursive: true });
  fs.writeFileSync(
    path.join(oversizedDir, "huixin-ext.json"),
    JSON.stringify({ id: "big", kind: "web", displayName: "Big", url: "https://example.invalid", pad: "a".repeat(270 * 1024) })
  );

  assert.equal(inspectExtensionDir(evilCmdDir), null);
  assert.equal(inspectExtensionDir(evilArgsDir), null);
  assert.equal(inspectExtensionDir(tooManyArgsDir), null);
  assert.equal(inspectExtensionDir(oversizedDir), null);
  assert.equal(isValidWebUrl("https://example.invalid/\r\nX-Inject: 1"), false);
  assert.equal(isValidWebUrl("https://example.invalid/\x00foo"), false);

  const badRegUrl = await reqJson(base, "/api/extensions/register", {
    method: "POST",
    body: { kind: "web", displayName: "BadCtl", url: "https://example.invalid/a\nb" },
  });
  assert.equal(badRegUrl.status, 400);

  // 2) huixin-ext.json `cwd` junction/symlink escape
  const symCwdDir = path.join(path.dirname(options.dataDir), "sym-cwd");
  fs.mkdirSync(symCwdDir, { recursive: true });
  await createDirLink(outsideRoot, path.join(symCwdDir, "sub"));
  fs.writeFileSync(path.join(symCwdDir, "huixin-ext.json"), JSON.stringify({
    id: "sym-cwd",
    kind: "sidecar",
    displayName: "Sym CWD",
    cwd: "sub",
    command: "node",
    args: ["fixture.cjs"],
  }));
  assert.equal(inspectExtensionDir(symCwdDir), null);
  assert.equal(
    (await reqJson(base, "/api/extensions/register", { method: "POST", body: { kind: "sidecar", dir: symCwdDir } })).status,
    400
  );

  // 3) resolveSpawnCommand junction/symlink escape via absolute path inside symlinked subfolder
  const cmdEscDir = path.join(path.dirname(options.dataDir), "cmd-esc");
  fs.mkdirSync(cmdEscDir, { recursive: true });
  await createDirLink(outsideRoot, path.join(cmdEscDir, "bin"));
  fs.writeFileSync(path.join(cmdEscDir, "huixin-ext.json"), JSON.stringify({
    id: "cmd-esc",
    kind: "sidecar",
    displayName: "Cmd Escape",
    command: path.join(cmdEscDir, "bin", "outside-tool.bin"),
    args: [],
  }));
  assert.equal(inspectExtensionDir(cmdEscDir), null);
  assert.equal(
    (await reqJson(base, "/api/extensions/register", { method: "POST", body: { kind: "sidecar", dir: cmdEscDir } })).status,
    400
  );

  // Legitimate non-symlink file inside extension directory is still accepted
  const safeLocalCmdDir = path.join(path.dirname(options.dataDir), "safe-local-cmd");
  fs.mkdirSync(path.join(safeLocalCmdDir, "bin"), { recursive: true });
  const localRunner = path.join(safeLocalCmdDir, "bin", "runner.bin");
  fs.writeFileSync(localRunner, "runner");
  fs.writeFileSync(path.join(safeLocalCmdDir, "huixin-ext.json"), JSON.stringify({
    id: "safe-local-cmd",
    kind: "sidecar",
    displayName: "Safe Local Runner",
    command: localRunner,
    args: ["--serve"],
  }));
  const inspectedLocal = inspectExtensionDir(safeLocalCmdDir);
  assert.ok(inspectedLocal);
  assert.equal(inspectedLocal.id, "safe-local-cmd");

  // 4) walkScanDir & loadAutoDirectory junction/symlink escape into outside extension directory
  const outsideExt = createHuixinExt(outsideRoot, "escaped-ext", {
    id: "escaped-ext",
    kind: "web",
    displayName: "Escaped Outside Ext",
    url: "https://example.invalid",
  });
  fs.mkdirSync(options.claudePluginsDir, { recursive: true });
  await createDirLink(outsideExt, path.join(options.claudePluginsDir, "link-to-outside"));
  await createDirLink(outsideExt, path.join(options.huixinExtensionsDir, "link-auto-outside"));

  const listed = await reqJson(base, "/api/extensions");
  assert.deepEqual(listed.data.extensions, []);

  const scanned = await reqJson(base, "/api/extensions/scan");
  assert.deepEqual(scanned.data.plugins, []);
});
