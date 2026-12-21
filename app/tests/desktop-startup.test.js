"use strict";
// Run both entry points together. All Electron, child IPC, profile, and HTTP
// interactions below are in-memory; neither the real host nor a desktop is run.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { validIdentity } = require("../../desktop/packaged-host.cjs");
const flush = () => new Promise(resolve => setImmediate(resolve));
const identity = { port: 18224, owner: "a".repeat(64) };
const endpoint = "http://127.0.0.1:18224/";
const stamp = "2026-10-25T00:50:33.0744964Z";
const instance = { application: "mh-local-app", port: 8809, pid: 42, instanceId: "dev",
  processCreatedAtUtc: stamp, workspace: path.resolve("synthetic-root/dist/resources/app") };

function start({ owns = true, args = [], dev } = {}) {
  const root = path.resolve(__dirname, "../../desktop");
  const proc = { argv: ["Huixin.exe", "--url=http://127.0.0.1:1000/",
    "--data-root=" + path.resolve("synthetic-root/profile"), ...args], env: {} };
  const boot = { windows: [], origins: [], forks: 0, http: 0, errors: [], quits: 0 };
  const child = Object.assign(new EventEmitter(), { unref() {} });
  const ready = new Promise(resolve => { boot.ready = () => { boot.started = true; resolve(); }; });
  const app = Object.assign(new EventEmitter(), { isPackaged: !dev, setPath() {},
    relaunch(options) { boot.relaunch = options; },
    requestSingleInstanceLock: () => owns, whenReady: () => ready, isReady: () => !!boot.started,
    quit() { boot.quits++; app.emit("before-quit"); } });
  class BrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this.urls = [];
      this.webContents = Object.assign(new EventEmitter(), {
        session: { setPermissionRequestHandler: fn => { this.permission = fn; } },
        setWindowOpenHandler() {}, send() {},
      });
      boot.windows.push(this);
    }
    loadURL(url) { this.urls.push(url); return Promise.resolve(); }
    show() {}
    focus() { this.focused = true; }
  }
  const request = () => { boot.http++; throw new Error("unexpected HTTP request"); };
  const modules = {
    electron: { app, BrowserWindow, WebContentsView: class {}, ipcMain: new EventEmitter(),
      nativeTheme: {}, shell: {}, dialog: { showErrorBox: (_, text) => boot.errors.push(text) } },
    "node:fs": { realpathSync: { native: p => p }, existsSync: () => true, openSync: () => 1, closeSync() {} },
    "node:child_process": { fork() { boot.forks++; return child; } },
    "node:http": { get: request, request },
    "./packaged-host.cjs": { canonicalRoot: p => p, validIdentity,
      verifyIdentity: () => new Promise((resolve, reject) => {
        boot.verify = () => resolve(identity);
        boot.fail = () => reject(new Error("MH_INSTANCE_IDENTITY_MISMATCH"));
      }) },
    "./browser-host.cjs": { createBrowserHost({ serverOrigin }) { boot.origins.push(serverOrigin); } },
  };
  let now = 0;
  if (dev) {
    proc.argv = ["electron.exe", ...(dev.relaunchArgs || ["desktop", "--pending-host=42," + stamp + ",77"]), ...args];
    proc.kill = (pid, signal) => {
      assert.equal(signal, 0);
      if (pid === dev.exited) throw Object.assign(new Error("exited"), { code: "ESRCH" });
    };
    modules["node:fs/promises"] = {
      async lstat(file) {
        assert.equal(file, path.join(instance.workspace, ".mh-local-app/instance.json"));
        return { isFile: () => true, size: 512 };
      },
      async readFile() { return dev.partial ? "{" : JSON.stringify(dev.record); },
    };
    modules["node:timers/promises"] = { setTimeout: (_, __, { signal }) => new Promise(resolve => {
      boot.poll = (elapsed = 80) => { now += elapsed; resolve(); };
      signal.addEventListener("abort", resolve, { once: true });
    }) };
    modules["node:http"].get = (opts, callback) => {
      boot.http++;
      assert.equal(opts.hostname, "127.0.0.1");
      assert.equal(opts.port, 8809);
      assert.equal(opts.path, "/api/health");
      boot.health = (reply = {}, statusCode = 200) => {
        const res = Object.assign(new EventEmitter(), { setEncoding() {}, statusCode, destroy() {} });
        callback(res);
        res.emit("data", JSON.stringify({ ok: true, noModelCalls: false, bootId: "dev", ...reply }));
        res.emit("end");
      };
      return new EventEmitter();
    };
  }
  function load(name) {
    const filename = path.join(root, name);
    const module = { exports: {} };
    const mock = key => ["./main.cjs", "./dev-host.cjs"].includes(key) ? load(key.slice(2)) : modules[key] || require(key);
    if (name === "packaged-entry.cjs") mock.main = module;
    vm.runInNewContext(fs.readFileSync(filename, "utf8"), { __dirname: path.resolve("synthetic-root/dist/resources/app/desktop"),
      module, require: mock, process: proc, URL, setTimeout, clearTimeout, AbortSignal, AbortController,
      Date: dev ? class extends Date { static now() { return now; } } : Date }, { filename });
    return module.exports;
  }
  load(dev ? "main.cjs" : "packaged-entry.cjs");
  boot.app = app;
  boot.requestRelaunch = () => modules.electron.ipcMain.emit("mh-desktop:relaunch", { sender: boot.windows[0].webContents });
  boot.received = () => child.emit("message", identity);
  return boot;
}

test("development window waits for the exact PID, launcher's UTC stamp, and a matching boot response", async () => {
  const dev = { partial: true };
  const boot = start({ dev });
  boot.ready();
  await flush();
  const [win] = boot.windows;
  assert.equal(win.opts.show, true);
  assert.match(win.urls[0], /^data:text\/html/);
  dev.partial = false;
  for (const record of [{ pid: 43 }, { processCreatedAtUtc: null }, { processCreatedAtUtc: stamp.replace("64Z", "63Z") }]) {
    dev.record = { ...instance, ...record };
    boot.poll(); await flush();
    assert.equal(boot.http, 0);
  }
  dev.record = instance;
  boot.poll(); await flush();
  assert.equal(boot.http, 1);
  assert.deepEqual(boot.origins, []);
  assert.equal(win.urls.length, 1);
  boot.health(); await flush();
  assert.deepEqual(win.urls.slice(1), ["http://127.0.0.1:8809/"]);
  assert.deepEqual(boot.origins, ["http://127.0.0.1:8809"]);
  assert.equal(boot.windows.length, 1);
  assert.deepEqual(boot.errors, []);
});

test("development launch rejects stale or foreign records, redirects, and ownership changes during verification", async () => {
  for (const failure of [
    { record: { workspace: instance.workspace + "-other" } }, { record: { port: 19000 } },
    { record: { application: "other" } }, { args: ["--url=http://127.0.0.1:1000/"] },
    { args: ["--pending-host=bad"] }, { exited: 42 }, { exited: 77, record: { processCreatedAtUtc: null } },
    { health: { bootId: "stale" } }, { health: { noModelCalls: true } }, { health: {}, statusCode: 302 },
    { health: {}, replaced: true },
  ]) {
    const dev = { record: { ...instance, ...failure.record }, exited: failure.exited };
    const boot = start({ dev, args: failure.args });
    boot.ready(); await flush();
    if (failure.replaced) dev.record.instanceId = "replacement";
    if (failure.health) { boot.health(failure.health, failure.statusCode); await flush(); }
    assert.equal(boot.http, failure.health ? 1 : 0, JSON.stringify(failure));
    assert.equal(boot.errors.length, 1, JSON.stringify(failure));
    assert.equal(boot.quits, 1);
    assert.deepEqual(boot.origins, []);
  }
});

test("desktop-only relaunch pins the updated service instead of inheriting the exited Node PID", async () => {
  const dev = { record: instance };
  const boot = start({ dev, args: ["--dark"] });
  boot.ready(); await flush();
  boot.requestRelaunch();
  assert.equal(boot.quits, 0, "an unbound window cannot relaunch");
  boot.health(); await flush();
  dev.exited = 42;
  dev.record = { ...instance, pid: 81, instanceId: "new-boot", processCreatedAtUtc: undefined };
  boot.requestRelaunch();
  boot.requestRelaunch();
  await flush();
  assert.equal(boot.http, 2, "duplicate relaunch ignored during verification");
  boot.health({ bootId: "new-boot" }); await flush();
  assert.equal(boot.quits, 1);
  const relaunchArgs = Array.from(boot.relaunch.args);
  assert.deepEqual(relaunchArgs, ["desktop", "--pending-host=81,relaunch,new-boot", "--dark"]);
  const next = start({ dev: { ...dev, relaunchArgs } });
  next.ready(); await flush();
  assert.deepEqual(next.origins, []);
  next.health({ bootId: "new-boot" }); await flush();
  assert.deepEqual(next.origins, ["http://127.0.0.1:8809"]);
  assert.equal(next.forks, 0);
  for (const replacement of [{ pid: 43 }, { instanceId: "other" }, { workspace: instance.workspace + "-other" }]) {
    const changed = start({ dev: { relaunchArgs, record: { ...dev.record, ...replacement } } });
    changed.ready(); await flush();
    assert.equal(changed.http, 0);
    assert.deepEqual(changed.origins, []);
    assert.equal(changed.quits, 1);
  }
});

test("stale service health at relaunch leaves the current shell and backend intact", async () => {
  const boot = start({ dev: { record: instance } });
  boot.ready(); await flush();
  boot.health(); await flush();
  boot.requestRelaunch(); await flush();
  boot.health({ bootId: "different" }); await flush();
  assert.equal(boot.quits, 0);
  assert.equal(boot.relaunch, undefined);
  assert.equal(boot.forks, 0);
  assert.match(boot.errors[0], /IDENTITY_MISMATCH/);
});

test("pending development window times out, cancels on quit, and respects the single-instance lock", async () => {
  const timed = start({ dev: { partial: true } });
  timed.ready(); await flush();
  timed.poll(81000); await flush();
  assert.match(timed.errors[0], /TIMEOUT/);
  assert.equal(timed.quits, 1);
  const closed = start({ dev: { partial: true } });
  closed.ready(); await flush();
  closed.app.quit(); await flush();
  assert.equal(closed.http, 0);
  assert.deepEqual(closed.errors, []);
  const second = start({ dev: { record: instance }, owns: false });
  second.ready(); await flush();
  assert.equal(second.quits, 1);
  assert.equal(second.windows.length, 0);
  assert.equal(second.http, 0);
});

test("standalone paints one sandboxed window before host verification and never probes a guessed port", async () => {
  const boot = start();
  assert.equal(boot.forks, 1);
  boot.app.emit("second-instance");
  assert.equal(boot.windows.length, 0);
  boot.ready();
  boot.received();
  await flush();
  const [win] = boot.windows;
  assert.equal(win.opts.show, true);
  assert.equal(win.opts.webPreferences.sandbox, true);
  assert.equal(win.opts.webPreferences.nodeIntegration, false);
  assert.equal(win.opts.webPreferences.contextIsolation, true);
  assert.match(win.urls[0], /^data:text\/html/);
  assert.match(decodeURIComponent(win.urls[0]), /正在启动彗心/);
  assert.doesNotMatch(decodeURIComponent(win.urls[0]), /<script|127\.0\.0\.1|href=/i);
  boot.app.emit("second-instance");
  assert.equal(win.focused, true);
  win.webContents.emit("before-input-event", { preventDefault() {} }, { type: "keyDown", key: "F5" });
  win.permission(win.webContents, "clipboard-read", allowed => assert.equal(allowed, false), { requestingUrl: endpoint });
  assert.deepEqual(boot.origins, []);
  assert.equal(boot.http, 0);
  assert.equal(win.urls.length, 1);
  boot.verify();
  await flush();
  assert.equal(boot.windows.length, 1);
  assert.deepEqual(win.urls.slice(1), [endpoint]);
  assert.deepEqual(boot.origins, [new URL(endpoint).origin]);
  assert.deepEqual(boot.errors, []);
});

test("verified host ready before Electron goes directly to the workspace", async () => {
  const boot = start();
  boot.received(); boot.verify();
  await flush();
  assert.equal(boot.windows.length, 0);
  boot.ready();
  await flush();
  assert.deepEqual(boot.windows[0].urls, [endpoint]);
});

test("failed identity leaves no trusted origin and reports startup failure", async () => {
  const boot = start();
  boot.ready(); boot.received();
  await flush();
  boot.fail();
  await flush();
  assert.match(boot.errors[0], /IDENTITY_MISMATCH/);
  assert.equal(boot.quits, 1);
  assert.equal(boot.windows[0].urls.length, 1);
  assert.deepEqual(boot.origins, []);
});

test("secondary launch never forks and late host confirmation after quit cannot open the workspace", async () => {
  const secondary = start({ owns: false });
  assert.equal(secondary.forks, 0);
  assert.equal(secondary.quits, 1);
  const closed = start();
  closed.app.quit();
  closed.ready(); closed.received(); closed.verify();
  await flush();
  assert.equal(closed.windows.length, 0);
  const boot = start();
  boot.ready(); boot.received();
  await flush();
  boot.app.quit();
  boot.verify();
  await flush();
  assert.deepEqual(boot.origins, []);
  assert.equal(boot.windows[0].urls.length, 1);
});

test("explicit connection bypasses standalone launch and shot mode never captures a startup page", async () => {
  const explicit = start({ args: ["--connect=" + endpoint] });
  explicit.ready();
  await flush();
  assert.equal(explicit.forks, 0);
  assert.deepEqual(explicit.windows[0].urls, [endpoint]);
  const shot = start({ args: ["--shot=synthetic.png"] });
  shot.ready(); shot.received();
  await flush();
  assert.equal(shot.windows.length, 0);
  shot.verify();
  await flush();
  assert.equal(shot.windows[0].opts.show, false);
  assert.deepEqual(shot.windows[0].urls, [endpoint]);
});
