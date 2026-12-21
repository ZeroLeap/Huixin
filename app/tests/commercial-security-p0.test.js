"use strict";

// Track B1 P0 commercial security boundaries & source hygiene tests.
// Synthetic local servers and isolated temp fixtures only.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const { tmpDir } = require("./helpers");
const { createRelay } = require("../lib/relay");
const { createAppServer, isAllowedRequest } = require("../lib/http");
const { discoverRoots } = require("../lib/library-sources");
const { startHost, fetchHostAuth, IDENTITY_PATH } = require("../../desktop/packaged-host.cjs");

function rawRequest(port, method, route, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const reqHeaders = {
      ...(payload ? { "Content-Type": "application/json", "Content-Length": payload.length } : {}),
      ...headers,
    };
    const req = http.request({ hostname: "127.0.0.1", port, method, path: route, headers: reqHeaders }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function rawUpgradeStatus(port, route, extraHeaders = []) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    let buf = "";
    const finish = (err, status) => {
      socket.destroy();
      if (err) reject(err);
      else resolve(status);
    };
    socket.setTimeout(3000, () => finish(new Error("upgrade timeout")));
    socket.once("error", (err) => finish(err));
    socket.once("connect", () => {
      const lines = [
        `GET ${route} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        `Origin: http://127.0.0.1:${port}`,
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
        ...extraHeaders,
        "",
        "",
      ];
      socket.write(lines.join("\r\n"));
    });
    socket.on("data", (chunk) => {
      buf += chunk.toString("latin1");
      const firstLine = buf.split("\r\n")[0];
      const match = /^HTTP\/1\.1\s+(\d{3})/.exec(firstLine);
      if (match) finish(null, Number(match[1]));
    });
    socket.once("end", () => {
      const match = /^HTTP\/1\.1\s+(\d{3})/.exec(buf.split("\r\n")[0] || "");
      finish(null, match ? Number(match[1]) : 0);
    });
  });
}

async function createTestServer(t, extraOpts = {}) {
  const dataDir = tmpDir("commercial-p0");
  const publicDir = path.join(dataDir, "public");
  fs.mkdirSync(publicDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, "index.html"), "<!doctype html><html><head><title>Huixin</title></head><body>ok</body></html>");
  fs.writeFileSync(path.join(publicDir, "app.js"), "window.__huixinTest = true;\n");
  const relay = createRelay({
    dataDir,
    noModelCalls: true,
    resolveEngines: () => [{ id: "codex", name: "Codex", found: true }],
    createCodex: () => { throw new Error("NO_ENGINE"); },
    artifactTimer: false,
    schedules: { timer: false },
    skillRoots: [],
    mcpSources: [],
  });
  const server = createAppServer({ relay, publicDir, port: 0, noModelCalls: true, ...extraOpts });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await relay.close().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { server, relay, port, dataDir, own: `http://127.0.0.1:${port}` };
}

test("port: 0 enforces real bound Host port and /api/health reports actual bound port", async (t) => {
  const f = await createTestServer(t);
  assert.ok(f.port > 0);

  // Direct isAllowedRequest checks for missing or malformed port when listenPort > 0
  assert.equal(isAllowedRequest({ headers: { host: `127.0.0.1:${f.port}` } }, f.port), true);
  assert.equal(isAllowedRequest({ headers: { host: "127.0.0.1" } }, f.port), false);
  assert.equal(isAllowedRequest({ headers: { host: "127.0.0.1:9999" } }, f.port), false);
  assert.equal(isAllowedRequest({ headers: { host: "127.0.0.1:abc" } }, f.port), false);
  assert.equal(isAllowedRequest({ headers: { host: "127.0.0.1" } }, 80), true);

  // Valid Host headers succeed and /api/health reports real bound port (never :0)
  const health = await rawRequest(f.port, "GET", "/api/health");
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.listen, `127.0.0.1:${f.port}`);
  assert.notEqual(health.json.listen, "127.0.0.1:0");

  const localhostHealth = await rawRequest(f.port, "GET", "/api/health", {
    headers: { Host: `localhost:${f.port}` },
  });
  assert.equal(localhostHealth.status, 200);

  // Spoofed Host headers with wrong, missing, or non-local ports are rejected even though opts.port was 0
  const wrongPort = f.port === 65530 ? 65529 : f.port + 1;
  for (const badHost of [
    `127.0.0.1:${wrongPort}`,
    `localhost:${wrongPort}`,
    "127.0.0.1",
    "127.0.0.1:notaport",
    `evil.example:${f.port}`,
  ]) {
    const res = await rawRequest(f.port, "GET", "/api/health", { headers: { Host: badHost } });
    assert.equal(res.status, 403, `Expected 403 for Host: ${badHost}`);
    assert.equal(res.text, "forbidden host");
  }
});

test("baseline security headers and HTML Content-Security-Policy are attached across responses", async (t) => {
  const f = await createTestServer(t);

  const html = await rawRequest(f.port, "GET", "/");
  assert.equal(html.status, 200);
  assert.equal(html.headers["x-content-type-options"], "nosniff");
  assert.equal(html.headers["x-frame-options"], "SAMEORIGIN");
  assert.equal(html.headers["referrer-policy"], "no-referrer");
  const csp = html.headers["content-security-policy"] || "";
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /script-src 'self' 'unsafe-inline' blob:/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /base-uri 'self'/);
  assert.match(csp, /frame-ancestors 'self'/);
  assert.equal(csp.includes("unsafe-eval"), false);

  const js = await rawRequest(f.port, "GET", "/app.js");
  assert.equal(js.status, 200);
  assert.equal(js.headers["x-content-type-options"], "nosniff");
  assert.equal(js.headers["x-frame-options"], "SAMEORIGIN");
  assert.equal(js.headers["referrer-policy"], "no-referrer");
  assert.equal(js.headers["content-security-policy"], undefined);

  const notFound = await rawRequest(f.port, "GET", "/does-not-exist.txt");
  assert.equal(notFound.status, 404);
  assert.equal(notFound.headers["x-content-type-options"], "nosniff");
  assert.equal(notFound.headers["x-frame-options"], "SAMEORIGIN");
  assert.equal(notFound.headers["referrer-policy"], "no-referrer");

  const api = await rawRequest(f.port, "GET", "/api/health");
  assert.equal(api.status, 200);
  assert.equal(api.headers["x-content-type-options"], "nosniff");
  assert.equal(api.headers["x-frame-options"], "SAMEORIGIN");
  assert.equal(api.headers["referrer-policy"], "no-referrer");
});

test("authToken enforces header/cookie auth on APIs & WS upgrade and supports one-time cookie bootstrap", async (t) => {
  const authToken = crypto.randomBytes(32).toString("hex");
  const f = await createTestServer(t, { authToken });

  // Static HTML shell remains loadable with security headers
  const shell = await rawRequest(f.port, "GET", "/");
  assert.equal(shell.status, 200);
  assert.ok(shell.headers["content-security-policy"]);

  // Unauthenticated API calls are rejected with 401
  for (const [method, route, body] of [
    ["GET", "/api/health", undefined],
    ["GET", "/api/sessions", undefined],
    ["GET", "/api/extensions", undefined],
    ["POST", "/api/antigravity/accounts/export", {}],
  ]) {
    const res = await rawRequest(f.port, method, route, { headers: { Origin: f.own }, body });
    assert.equal(res.status, 401, `${method} ${route} should require auth`);
    assert.deepEqual(res.json, { error: "auth_required", code: "AUTH_REQUIRED" });
  }

  // Wrong token header is rejected
  const badHeader = await rawRequest(f.port, "GET", "/api/health", {
    headers: { "X-Huixin-Token": "0".repeat(64) },
  });
  assert.equal(badHeader.status, 401);

  // Correct X-Huixin-Token header succeeds
  const okHeader = await rawRequest(f.port, "GET", "/api/health", {
    headers: { "X-Huixin-Token": authToken },
  });
  assert.equal(okHeader.status, 200);
  assert.equal(okHeader.json.listen, `127.0.0.1:${f.port}`);

  // Unauthenticated WebSocket upgrade is rejected with 401
  const wsUnauth = await rawUpgradeStatus(f.port, "/api/voice/stream");
  assert.equal(wsUnauth, 401);

  // One-time bootstrap URL sets HttpOnly; SameSite=Strict cookie and redirects
  const boot = f.server.issueAuthBootstrapCode("/?view=home");
  assert.ok(boot && boot.code && boot.path.startsWith("/_mh/auth-bootstrap?code="));

  // Cross-site bootstrap attempt is blocked without consuming the code
  const crossSite = await rawRequest(f.port, "GET", boot.path, {
    headers: { "Sec-Fetch-Site": "cross-site" },
  });
  assert.equal(crossSite.status, 403);

  // First legitimate bootstrap succeeds
  const redeemed = await rawRequest(f.port, "GET", boot.path, {
    headers: { "Sec-Fetch-Site": "none" },
  });
  assert.equal(redeemed.status, 302);
  assert.equal(redeemed.headers.location, "/?view=home");
  const setCookie = String(redeemed.headers["set-cookie"] || "");
  assert.match(setCookie, /^hx_auth=/);
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Strict/i);
  assert.match(setCookie, /Path=\//i);
  const cookiePair = setCookie.split(";")[0];

  // Replaying the same one-time bootstrap URL fails with 403
  const replay = await rawRequest(f.port, "GET", boot.path);
  assert.equal(replay.status, 403);
  assert.deepEqual(replay.json, { error: "invalid_auth_bootstrap", code: "AUTH_BOOTSTRAP_INVALID" });

  // Open-redirect attempts in `next` are clamped back to "/"
  const boot2 = f.server.issueAuthBootstrapCode("/");
  const openRedir = await rawRequest(f.port, "GET", `/_mh/auth-bootstrap?code=${boot2.code}&next=//evil.example/phish`);
  assert.equal(openRedir.status, 302);
  assert.equal(openRedir.headers.location, "/");

  // Cookie authenticates subsequent API requests
  const okCookie = await rawRequest(f.port, "GET", "/api/health", {
    headers: { Cookie: cookiePair },
  });
  assert.equal(okCookie.status, 200);
  assert.equal(okCookie.json.ok, true);

  // Forged cookie is rejected
  const badCookie = await rawRequest(f.port, "GET", "/api/health", {
    headers: { Cookie: "hx_auth=forged_token_value" },
  });
  assert.equal(badCookie.status, 401);

  // POST /_mh/auth-bootstrap requires valid X-Huixin-Token
  const badPostBoot = await rawRequest(f.port, "POST", "/_mh/auth-bootstrap", {
    headers: { Origin: f.own },
  });
  assert.equal(badPostBoot.status, 401);
  const okPostBoot = await rawRequest(f.port, "POST", "/_mh/auth-bootstrap", {
    headers: { Origin: f.own, "X-Huixin-Token": authToken },
  });
  assert.equal(okPostBoot.status, 200);
  assert.match(String(okPostBoot.headers["set-cookie"] || ""), /HttpOnly.*SameSite=Strict/i);
});

test("dev mode without authToken stays backward-compatible and disables auth bootstrap", async (t) => {
  const f = await createTestServer(t);
  assert.equal(f.server.issueAuthBootstrapCode(), null);
  assert.equal((await rawRequest(f.port, "GET", "/api/health")).status, 200);
  assert.equal((await rawRequest(f.port, "GET", "/_mh/auth-bootstrap")).status, 404);
});

test("packaged-host supports opt-in per-boot authToken and sets security headers on identity endpoint", async (t) => {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, "huixin-p0-host-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const appRoot = path.join(root, "pkg", "resources", "app");
  const dataRoot = path.join(root, "profile");
  const lib = path.join(appRoot, "backend", "app", "lib");
  fs.mkdirSync(lib, { recursive: true });
  fs.mkdirSync(path.join(appRoot, "v05"), { recursive: true });
  fs.writeFileSync(path.join(appRoot, "v05", "index.html"), "<!doctype html><title>packaged</title>");
  fs.writeFileSync(path.join(lib, "http.js"), `module.exports = require(${JSON.stringify(require.resolve("../lib/http.js"))});`);
  fs.writeFileSync(path.join(lib, "relay.js"), `
    exports.createRelay = () => ({
      _backendServices: {},
      store: { state: { tasks: {} } },
      activatePersistence() {},
      patchSettings() {},
      runningTasks() { return []; },
      cliUpdateSummary() { return { runningCount: 0, ids: [] }; },
      async close() {},
    });
  `);

  const host = await startHost({ appRoot, dataRoot, requireAuthToken: true });
  t.after(async () => { await host.close(); });
  assert.match(host.authToken || "", /^[a-f0-9]{64}$/);
  assert.equal(typeof host.issueAuthBootstrapCode, "function");

  // Identity endpoint returns security headers
  const ident = await rawRequest(host.identity.port, "GET", IDENTITY_PATH, {
    headers: { "X-MH-Owner": host.identity.owner },
  });
  assert.equal(ident.status, 200);
  assert.equal(ident.headers["x-content-type-options"], "nosniff");
  assert.equal(ident.headers["x-frame-options"], "DENY");
  assert.equal(ident.headers["referrer-policy"], "no-referrer");

  // /api/health requires authToken and reports live bound port
  assert.equal((await rawRequest(host.identity.port, "GET", "/api/health")).status, 401);
  const okHealth = await rawRequest(host.identity.port, "GET", "/api/health", {
    headers: { "X-Huixin-Token": host.authToken },
  });
  assert.equal(okHealth.status, 200);
  assert.equal(okHealth.json.listen, `127.0.0.1:${host.identity.port}`);

  // Bootstrap flow works via packaged-host handle
  const boot = host.issueAuthBootstrapCode("/");
  const redeemed = await rawRequest(host.identity.port, "GET", boot.path);
  assert.equal(redeemed.status, 302);
  const cookie = String(redeemed.headers["set-cookie"] || "").split(";")[0];
  const cookieHealth = await rawRequest(host.identity.port, "GET", "/api/health", {
    headers: { Cookie: cookie },
  });
  assert.equal(cookieHealth.status, 200);
});

test("extensions-ui.js isolates extension iframes with strict sandbox omitting allow-same-origin", async () => {
  const source = fs.readFileSync(path.join(__dirname, "../../v05/js/extensions-ui.js"), "utf8");
  const createdIframes = [];
  const postedMessages = [];

  function makeEl(tag) {
    const attrs = new Map();
    const classes = new Set();
    const listeners = new Map();
    const el = {
      tagName: String(tag || "div").toUpperCase(),
      className: "",
      innerHTML: "",
      textContent: "",
      src: "",
      dataset: {},
      style: { setProperty() {} },
      children: [],
      classList: {
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
        toggle(c, on) { if (on === undefined) { classes.has(c) ? classes.delete(c) : classes.add(c); } else if (on) classes.add(c); else classes.delete(c); },
        contains(c) { return classes.has(c); },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      appendChild(child) { this.children.push(child); return child; },
      remove() {},
      addEventListener(ev, fn) { listeners.set(ev, fn); },
      querySelector(sel) {
        if (sel === "#extTabs") return tabsEl;
        if (sel === "#extBody") return bodyEl;
        if (sel === ".ext-resizer") return makeEl("div");
        if (sel === "[data-ext-action]") return null;
        return null;
      },
      querySelectorAll() { return []; },
      _trigger(ev) { const fn = listeners.get(ev); if (fn) fn(); },
    };
    if (tag === "iframe") {
      el.contentWindow = {
        postMessage(msg, targetOrigin) { postedMessages.push({ msg, targetOrigin }); },
      };
      createdIframes.push(el);
    }
    return el;
  }

  const paneEl = makeEl("aside");
  const tabsEl = makeEl("div");
  const bodyEl = makeEl("div");
  const headActsEl = makeEl("div");
  const resizerEl = makeEl("div");
  const slotEl = makeEl("div");
  const appEl = makeEl("div");

  paneEl.querySelector = (sel) => {
    if (sel === ".ext-head-acts") return headActsEl;
    if (sel === "[data-ext-resize]") return resizerEl;
    return null;
  };
  slotEl.contains = (child) => child === paneEl;
  slotEl.querySelector = (sel) => {
    if (sel === ".ext-pane") return paneEl;
    if (sel === ".ext-tabs") return tabsEl;
    if (sel === ".ext-body") return bodyEl;
    return null;
  };

  const entries = [
    { id: "sidecar-ext", displayName: "Sidecar Demo", shortTitle: "Sidecar", kind: "sidecar", status: "running", enabled: true, entryUrl: "/ext/sidecar-ext/" },
    { id: "web-ext", displayName: "Web Demo", shortTitle: "Web", kind: "web", status: "running", enabled: true, entryUrl: "https://example.test/tool" },
  ];

  const window = {
    MH: { icon: () => "", isTyping: () => false },
    innerWidth: 1440,
    location: { origin: "http://127.0.0.1:8787" },
    addEventListener() {},
  };
  const document = {
    readyState: "complete",
    documentElement: { dataset: { theme: "dark", sidebar: "open" } },
    addEventListener() {},
    createElement: makeEl,
    getElementById(id) {
      if (id === "ext-slot") return slotEl;
      if (id === "app") return appEl;
      return null;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
  };

  vm.runInNewContext(source, {
    window,
    document,
    localStorage: { getItem: () => null, setItem() {} },
    MutationObserver: class { observe() {} },
    fetch: async () => ({ ok: true, json: async () => ({ extensions: entries }) }),
  });

  await window.MH.extensions.refresh();
  await window.MH.extensions.open("sidecar-ext");
  await window.MH.extensions.open("web-ext");

  assert.equal(createdIframes.length, 2);
  for (const frame of createdIframes) {
    const sandbox = frame.getAttribute("sandbox") || "";
    const tokens = sandbox.split(/\s+/).filter(Boolean);
    assert.deepEqual(tokens.sort(), ["allow-downloads", "allow-forms", "allow-popups", "allow-scripts"]);
    assert.equal(tokens.includes("allow-same-origin"), false, "sandbox must never grant allow-same-origin");
  }

  // Trigger sidecar iframe load and verify non-sensitive theme postMessage works with opaque origin ('*')
  createdIframes[0]._trigger("load");
  assert.equal(postedMessages.length, 1);
  assert.equal(postedMessages[0].msg.type, "theme-change");
  assert.equal(postedMessages[0].targetOrigin, "*");
});

test("harnesses.js and library-sources.js contain no hardcoded personal D:\\DSH paths and resolve via env", () => {
  const harnessesSrc = fs.readFileSync(path.join(__dirname, "../lib/harnesses.js"), "utf8");
  const librarySrc = fs.readFileSync(path.join(__dirname, "../lib/library-sources.js"), "utf8");
  for (const [name, src] of [["harnesses.js", harnessesSrc], ["library-sources.js", librarySrc]]) {
    assert.equal(/D:[\\/]+DSH/i.test(src), false, `${name} must not hardcode D:\\DSH`);
    assert.equal(src.includes('path.join("D:\\\\"'), false, `${name} must not hardcode D:\\`);
  }

  const fakeHome = tmpDir("dsh-lib-home");
  try {
    const isolated = discoverRoots({ libraryHome: fakeHome, libraryEnv: {} });
    assert.equal(isolated.some((r) => r.source === "dsh-builtin"), false);

    const customDsh = path.join(fakeHome, "custom-dsh");
    const withEnv = discoverRoots({ libraryHome: fakeHome, libraryEnv: { DSH_HOME: customDsh } });
    const builtin = withEnv.find((r) => r.source === "dsh-builtin");
    assert.ok(builtin, "DSH_HOME should enable portable dsh-builtin discovery");
    assert.equal(
      builtin.dir(),
      path.join(customDsh, "resources", "app", "dsh", "node_modules", "@deepseek-ai", "dsh-agent-preset", "skills")
    );
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("packaged-host enables authToken by default and desktop/main.cjs connectHost bootstraps cookie + authenticates shutdown", async (t) => {
  const { EventEmitter } = require("node:events");
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, "huixin-r1-auth-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const appRoot = path.join(root, "pkg", "resources", "app");
  const dataRoot = path.join(root, "profile");
  const lib = path.join(appRoot, "backend", "app", "lib");
  fs.mkdirSync(lib, { recursive: true });
  fs.mkdirSync(path.join(appRoot, "v05"), { recursive: true });
  fs.writeFileSync(path.join(appRoot, "v05", "index.html"), "<!doctype html><title>packaged</title>");
  fs.writeFileSync(path.join(lib, "http.js"), `module.exports = require(${JSON.stringify(require.resolve("../lib/http.js"))});`);
  fs.writeFileSync(path.join(lib, "relay.js"), `
    exports.createRelay = () => ({
      _backendServices: {},
      store: { state: { tasks: {} } },
      activatePersistence() {},
      patchSettings() {},
      runningTasks() { return []; },
      cliUpdateSummary() { return { runningCount: 0, ids: [] }; },
      async close() {},
    });
  `);

  // 1. Default-ON authToken without passing requireAuthToken: true
  const host = await startHost({ appRoot, dataRoot });
  t.after(async () => { await host.close().catch(() => {}); });
  assert.match(host.authToken || "", /^[a-f0-9]{64}$/);
  assert.equal((await rawRequest(host.identity.port, "GET", "/api/health")).status, 401);

  // 2. POST /_mh/standalone-identity rejects wrong owner, missing header, or browser Origin/Cookie
  for (const headers of [
    { "X-MH-Owner": "0".repeat(64), "X-MH-Auth-Bootstrap": "1" },
    { "X-MH-Owner": host.identity.owner },
    { "X-MH-Owner": host.identity.owner, "X-MH-Auth-Bootstrap": "1", Origin: `http://127.0.0.1:${host.identity.port}` },
    { "X-MH-Owner": host.identity.owner, "X-MH-Auth-Bootstrap": "1", Cookie: "a=b" },
  ]) {
    const res = await rawRequest(host.identity.port, "POST", IDENTITY_PATH, { headers });
    assert.equal(res.status, 403);
  }
  const fetched = await fetchHostAuth(host.identity);
  assert.equal(fetched.authToken, host.authToken);
  assert.match(fetched.bootstrapPath || "", /^\/_mh\/auth-bootstrap\?code=[a-f0-9]{64}$/);

  // 3. desktop/main.cjs connectHost automatically loads bootstrap URL & authenticates idle shutdown
  const loadedUrls = [];
  let loadResolve;
  const loaded = new Promise((resolve) => { loadResolve = resolve; });
  let quitResolve;
  const quitDone = new Promise((resolve) => { quitResolve = resolve; });
  const ipcMain = new EventEmitter();
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true,
    setPath() {},
    requestSingleInstanceLock: () => true,
    whenReady: async () => {},
    quit() { quitResolve(); },
  });
  class FakeWindow extends EventEmitter {
    constructor() {
      super();
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: {},
        getURL: () => loadedUrls.at(-1) || "",
        send() {},
      });
    }
    async loadURL(url) {
      loadedUrls.push(url);
      if (url.includes("/_mh/auth-bootstrap")) loadResolve(url);
    }
    show() {}
    hide() {}
    removeMenu() {}
    setBackgroundColor() {}
    setTitleBarOverlay() {}
  }
  const electron = {
    app,
    ipcMain,
    BrowserWindow: FakeWindow,
    Menu: { buildFromTemplate: (x) => x, setApplicationMenu() {} },
    Tray: class { setToolTip() {} setContextMenu() {} on() {} destroy() {} },
    shell: { openExternal() {} },
    nativeTheme: { shouldUseDarkColors: false },
    dialog: { showErrorBox() {} },
  };
  const mainEntry = path.resolve(__dirname, "../../desktop/main.cjs");
  const mod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(mainEntry, "utf8"), {
    module: mod,
    exports: mod.exports,
    __dirname: path.dirname(mainEntry),
    process: { platform: "darwin", argv: ["Huixin", `--data-root=${dataRoot}`], env: {} },
    URL,
    setTimeout,
    clearTimeout,
    require: (name) => (name === "electron" ? electron : require(name)),
  }, { filename: mainEntry });

  assert.equal(typeof mod.exports.connectHost, "function");
  await mod.exports.connectHost(Promise.resolve(host.identity));
  const bootUrl = await loaded;
  assert.match(bootUrl, new RegExp(`^http://127\\.0\\.0\\.1:${host.identity.port}/_mh/auth-bootstrap\\?code=[a-f0-9]{64}$`));

  // Redeeming the exact URL main.cjs loaded sets the HttpOnly SameSite=Strict cookie & authenticates /api/health
  const parsedBoot = new URL(bootUrl);
  const redeemed = await rawRequest(host.identity.port, "GET", parsedBoot.pathname + parsedBoot.search);
  assert.equal(redeemed.status, 302);
  assert.equal(redeemed.headers.location, "/");
  const cookiePair = String(redeemed.headers["set-cookie"] || "").split(";")[0];
  assert.equal((await rawRequest(host.identity.port, "GET", "/api/health", { headers: { Cookie: cookiePair } })).status, 200);

  // Triggering packaged macOS quit sends authenticated POST /api/app/shutdown with X-Huixin-Token and stops idle host
  app.emit("before-quit", { preventDefault() {} });
  await quitDone;
  const recordFile = path.join(dataRoot, "standalone-instance.json");
  for (let i = 0; i < 60 && fs.existsSync(recordFile); i += 1) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(fs.existsSync(recordFile), false);

  // 4. Explicit opt-out (requireAuthToken: false) still works for non-auth fixtures
  const optOutHost = await startHost({ appRoot, dataRoot: path.join(root, "profile-optout"), requireAuthToken: false });
  t.after(async () => { await optOutHost.close().catch(() => {}); });
  assert.equal(optOutHost.authToken, undefined);
  assert.equal((await rawRequest(optOutHost.identity.port, "GET", "/api/health")).status, 200);
});
