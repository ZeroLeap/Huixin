"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");

const ROOT = path.resolve(__dirname, "..", "..");
const MAIN_ENTRY = path.join(ROOT, "desktop", "main.cjs");

function mkTmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function httpJson(port, method, route, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      method,
      path: route,
      headers: {
        ...(payload ? { "Content-Type": "application/json", "Content-Length": payload.length } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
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

test("POST /api/app/flush enforces same-origin and flushes pending deferred draft immediately to disk", async (t) => {
  const root = mkTmp(t, "huixin-flush-api-");
  const dataDir = path.join(root, "data");
  const publicDir = path.join(root, "public");
  const projectDir = path.join(root, "proj");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(publicDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, "index.html"), "<!doctype html><title>flush</title>");

  const relay = createRelay({
    dataDir,
    noModelCalls: true,
    resolveEngines: () => [{ id: "codex", name: "Codex", found: true, protocol: "codex" }],
    artifactTimer: false,
    schedules: { timer: false },
    skillRoots: [],
    mcpSources: [],
  });
  const server = createAppServer({ relay, publicDir, port: 0, noModelCalls: true });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const own = `http://127.0.0.1:${port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await relay.close().catch(() => {});
  });

  const session = relay.createSession({ project: projectDir, engine: "codex", title: "Flush Test" });
  relay.patchSession(session.id, { draft: "unsaved-before-shutdown" }, { deferPersist: true });
  assert.ok(relay._saveTimer, "deferred patch should arm _saveTimer before flushing");

  // Cross-origin blocked with 403
  const blocked = await httpJson(port, "POST", "/api/app/flush", {
    headers: { Origin: "http://127.0.0.1:9999" },
    body: {},
  });
  assert.equal(blocked.status, 403);

  // Same-origin flush commits immediately
  const flushed = await httpJson(port, "POST", "/api/app/flush", {
    headers: { Origin: own, "Sec-Fetch-Site": "same-origin" },
    body: {},
  });
  assert.equal(flushed.status, 200);
  assert.equal(flushed.json.ok, true);
  assert.equal(flushed.json.flushed, true);
  assert.equal(relay._saveTimer, null);

  const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8"));
  assert.equal(onDisk.sessions[session.id].draft, "unsaved-before-shutdown");
});

test("POST /api/app/shutdown flushes pending deferred state even when busy tasks return 409", async (t) => {
  const root = mkTmp(t, "huixin-shutdown-busy-flush-");
  const dataDir = path.join(root, "data");
  const publicDir = path.join(root, "public");
  const projectDir = path.join(root, "proj");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(publicDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, "index.html"), "<!doctype html><title>busy</title>");

  const relay = createRelay({
    dataDir,
    noModelCalls: true,
    resolveEngines: () => [{ id: "codex", name: "Codex", found: true, protocol: "codex" }],
    artifactTimer: false,
    schedules: { timer: false },
    skillRoots: [],
    mcpSources: [],
  });
  const server = createAppServer({
    relay,
    publicDir,
    port: 0,
    noModelCalls: true,
    appUpdater: {
      canShutdown: true,
      canForceShutdown: false,
      checkNow: () => ({ supported: false, canShutdown: true }),
      subscribe: () => () => {},
      triggerShutdown: async () => {},
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const own = `http://127.0.0.1:${port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await relay.close().catch(() => {});
  });

  const session = relay.createSession({ project: projectDir, engine: "codex", title: "Busy Flush Test" });
  // Simulate an active running task + a pending deferred streaming text update
  relay.store.state.tasks.t_busy_1 = { id: "t_busy_1", sessionId: session.id, status: "running", engine: "codex" };
  session.messages.push({ id: "m_stream_1", role: "agent", status: "streaming", text: "streaming reply saved on busy shutdown" });
  relay.touchSession(session);
  relay.saveSoon();
  assert.ok(relay._saveTimer, "streaming save should be pending in debounce timer");

  const res = await httpJson(port, "POST", "/api/app/shutdown", {
    headers: { Origin: own, "Sec-Fetch-Site": "same-origin" },
    body: { force: false },
  });
  assert.equal(res.status, 409);
  assert.equal(res.json.error, "tasks_running");

  // Even though 409 kept the backend alive for the running task, the pending message MUST already be on disk
  const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8"));
  assert.equal(
    onDisk.sessions[session.id].messages.find((m) => m.id === "m_stream_1")?.text,
    "streaming reply saved on busy shutdown"
  );
});

test("relay.close checkpoints pending deferred writes BEFORE slow runtime teardown completes", async (t) => {
  const root = mkTmp(t, "huixin-close-checkpoint-");
  const dataDir = path.join(root, "data");
  const projectDir = path.join(root, "proj");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });

  const relay = createRelay({
    dataDir,
    noModelCalls: true,
    resolveEngines: () => [{ id: "codex", name: "Codex", found: true, protocol: "codex" }],
    artifactTimer: false,
    schedules: { timer: false },
    skillRoots: [],
    mcpSources: [],
  });
  const session = relay.createSession({ project: projectDir, engine: "codex", title: "Close Checkpoint" });

  // Attach a slow-closing runtime to simulate Windows killing node mid-shutdown
  let releaseRuntime;
  const runtimeBlocked = new Promise((resolve) => { releaseRuntime = resolve; });
  let runtimeCloseEntered;
  const runtimeCloseStarted = new Promise((resolve) => { runtimeCloseEntered = resolve; });
  relay.runtimes.set(session.id, {
    engine: "codex",
    adapter: {
      async close() {
        runtimeCloseEntered();
        await runtimeBlocked;
        return { cleanupVerified: true };
      },
    },
  });

  session.messages.push({ id: "m_pre_kill", role: "user", text: "must survive abrupt kill during shutdown" });
  relay.touchSession(session);
  relay.saveSoon();
  assert.ok(relay._saveTimer);

  const closingPromise = relay.close();
  await runtimeCloseStarted;

  // BEFORE the slow runtime finishes closing, state.json MUST already have our checkpointed message!
  const onDiskBeforeRuntimeExit = JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8"));
  assert.equal(
    onDiskBeforeRuntimeExit.sessions[session.id].messages.find((m) => m.id === "m_pre_kill")?.text,
    "must survive abrupt kill during shutdown"
  );

  releaseRuntime();
  await closingPromise;
});

test("desktop/main.cjs flushes backend on Windows session-end and powerMonitor shutdown", async (t) => {
  const root = mkTmp(t, "huixin-win-session-end-");
  const shutdownCalls = [];
  const backend = http.createServer((req, res) => {
    if (req.url === "/api/app/shutdown" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        shutdownCalls.push({ url: req.url, origin: req.headers.origin, body: JSON.parse(body || "{}") });
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, shuttingDown: true }));
      });
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => backend.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => backend.close(resolve)));
  const port = backend.address().port;
  const appUrl = `http://127.0.0.1:${port}/`;

  function runDesktopScenario(trigger) {
    const windows = [];
    let quits = 0;
    const ipcMain = new EventEmitter();
    ipcMain.handle = () => {};
    const powerMonitor = new EventEmitter();
    class MockWin extends EventEmitter {
      constructor() {
        super();
        this.webContents = Object.assign(new EventEmitter(), {
          id: 1,
          isDestroyed: () => false,
          getURL: () => appUrl,
          send: () => {},
          session: {},
        });
        windows.push(this);
      }
      isDestroyed() { return false; }
      isMaximized() { return false; }
      isFullScreen() { return false; }
      isVisible() { return true; }
      isMinimized() { return false; }
      isFocused() { return true; }
      isEnabled() { return true; }
      getBounds() { return { x: 0, y: 0, width: 1200, height: 800 }; }
      loadURL() { return Promise.resolve(); }
      show() {}
      hide() {}
      removeMenu() {}
      setTitleBarOverlay() {}
    }
    class MockTray extends EventEmitter {
      setToolTip() {}
      setContextMenu() {}
      destroy() {}
    }
    const app = Object.assign(new EventEmitter(), {
      isPackaged: true,
      setPath() {},
      getPath: () => root,
      setAppUserModelId() {},
      requestSingleInstanceLock: () => true,
      whenReady: () => Promise.resolve(),
      quit() { quits++; app.emit("before-quit"); },
    });
    const native = {
      app,
      BrowserWindow: MockWin,
      ipcMain,
      shell: { openExternal() {} },
      nativeTheme: { shouldUseDarkColors: false },
      Tray: MockTray,
      Menu: { buildFromTemplate: () => ({}) },
      dialog: { showMessageBox: async () => ({ response: 0 }) },
      nativeImage: { createFromPath: () => ({ isEmpty: () => true }), createEmpty: () => ({}) },
      powerMonitor,
    };
    vm.runInNewContext(fs.readFileSync(MAIN_ENTRY, "utf8"), {
      require: (name) => (name === "electron" ? native : require(name)),
      process: { argv: ["Huixin.exe", `--url=${appUrl}`, `--data-root=${root}`], platform: "win32" },
      __dirname: path.dirname(MAIN_ENTRY),
      URL,
      setTimeout,
      clearTimeout,
      console,
    }, { filename: MAIN_ENTRY });
    return { app, windows, powerMonitor, getQuits: () => quits };
  }

  // Scenario 1: Windows WM_ENDSESSION -> BrowserWindow 'session-end'
  const s1 = runDesktopScenario();
  await new Promise((r) => setImmediate(r));
  s1.windows[0].emit("session-end");
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(shutdownCalls.length, 1);
  assert.equal(shutdownCalls[0].url, "/api/app/shutdown");
  assert.equal(shutdownCalls[0].body.force, false);
  assert.equal(s1.getQuits(), 1);

  // Scenario 2: powerMonitor 'shutdown'
  const s2 = runDesktopScenario();
  await new Promise((r) => setImmediate(r));
  let prevented = false;
  s2.powerMonitor.emit("shutdown", { preventDefault() { prevented = true; } });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(prevented, true);
  assert.equal(shutdownCalls.length, 2);
  assert.equal(s2.getQuits(), 1);
});

test("voice API timeout reports voice-specific wording and never leaks chat submission receipt text", async () => {
  const apiSrc = fs.readFileSync(path.join(ROOT, "v05", "js", "api.js"), "utf8");
  const voiceSrc = fs.readFileSync(path.join(ROOT, "v05", "js", "voice-input.js"), "utf8");

  const windowObj = {};
  const sandbox = {
    window: windowObj,
    AbortController,
    fetch: () => new Promise(() => {}), // never resolves -> forces timeout
    setTimeout,
    clearTimeout,
    encodeURIComponent,
    URL,
    Error,
    Promise,
  };
  vm.runInNewContext(apiSrc, sandbox, { filename: "v05/js/api.js" });
  const api = windowObj.MH.api;

  // Voice endpoint timeout must use voice-specific copy, NOT "提交回执待核对，草稿已保留"
  await assert.rejects(
    () => api.get("/api/voice/config", { timeoutMs: 25 }),
    (err) => {
      assert.equal(err.code, "LOCAL_REQUEST_TIMEOUT");
      assert.match(err.message, /语音服务响应超时/);
      assert.doesNotMatch(err.message, /提交回执待核对|草稿已保留/);
      return true;
    }
  );

  // Chat task submission timeout still keeps submission receipt copy
  await assert.rejects(
    () => api.post("/api/tasks", {}, { timeoutMs: 25 }),
    (err) => {
      assert.equal(err.code, "LOCAL_REQUEST_TIMEOUT");
      assert.match(err.message, /提交回执待核对/);
      assert.match(err.message, /草稿已保留/);
      return true;
    }
  );

  // Verify voice-input.js maps LOCAL_REQUEST_TIMEOUT cleanly and exposes retry button
  assert.match(voiceSrc, /err\.code === 'LOCAL_REQUEST_TIMEOUT'/);
  assert.match(voiceSrc, /LOCAL_REQUEST_TIMEOUT\|VOICE_LOCAL_TIMEOUT/);
});
