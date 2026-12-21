"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { randomUUID } = require("node:crypto");
const { EventEmitter } = require("node:events");
const { setImmediate: nextTick } = require("node:timers/promises");
const updater = require("../lib/app-updater");

const emptyRoot = () => path.join(os.tmpdir(), "mh-mock-host-" + randomUUID());

// Exercise the launcher in a VM. There is no socket, subprocess, real data
// directory, user environment, or timer capable of exiting the test runner.
async function mockLauncher(t, platform = "win32") {
  const root = emptyRoot();
  const source = fs.readFileSync(path.resolve(__dirname, "../../tools/mh-local-app.cjs"), "utf8");
  const host = { exits: [], children: [], logs: new Set(), timers: new Set(), closes: 0, ready: false, signals: {} };
  const server = new EventEmitter();
  server.listen = () => { server.listening = true; server.emit("listening"); };
  server.close = callback => { server.listening = false; callback(); };
  server.closeAllConnections = () => {};
  server.closeRemoteControl = () => host.remoteClose;
  const modules = new Map([
    ["node:path", path],
    ["node:crypto", { randomUUID }],
    ["node:fs", {
      existsSync: file => file.endsWith("relay.js"),
      mkdirSync() {}, writeFileSync() {},
      openSync() {
        if (host.logError && host.logs.size) throw host.logError;
        const fd = host.logs.size + 10;
        host.logs.add(fd);
        return fd;
      },
      closeSync: fd => host.logs.delete(fd),
    }],
    ["node:child_process", {
      spawn(exe, args, options) {
        if (host.spawnError) throw host.spawnError;
        const child = Object.assign(new EventEmitter(), { exe, args, options, unref() { this.detached = true; } });
        host.children.push(child);
        return child;
      },
    }],
    [path.join(root, "app/lib/relay"), {
      createRelay: () => (host.relay = {
        activatePersistence() {}, patchSettings() {},
        async close(options) { host.closes++; host.options = { ...options }; await host.relayClose; },
      }),
    }],
    [path.join(root, "app/lib/http"), {
      createAppServer({ appUpdater }) { host.updater = appUpdater; return server; },
    }],
    [path.join(root, "app/lib/app-updater"), {
      ...updater,
      createAppUpdateTracker: options => updater.createAppUpdateTracker({ ...options, watch: false }),
    }],
  ]);
  vm.runInNewContext(source, {
    __dirname: path.join(root, "tools"), __filename: path.join(root, "tools/mh-local-app.cjs"),
    require(name) { assert.ok(modules.has(name), name); return modules.get(name); },
    process: {
      execPath: "mock-node", pid: 1729, platform, argv: [], env: { NODE_OPTIONS: "--invalid", LOCAL: "mock" },
      on(name, fn) { host.signals[name] = fn; }, exit: code => host.exits.push(code),
      stdout: { write: line => { host.ready = line.startsWith("Huixin ready"); } },
      stderr: { write: line => { host.error = line; } },
    },
    setTimeout(fn) { host.timers.add(fn); return fn; },
    clearTimeout(fn) { host.timers.delete(fn); },
  });
  await nextTick();
  t.after(() => host.updater?.close());
  assert.equal(host.ready, true, host.error);
  return host;
}

function assertStillServing(host) {
  assert.equal(host.updater.status().restarting, false);
  assert.equal(host.logs.size, 0);
  assert.equal(host.timers.size, 0);
  assert.equal(host.closes, 0);
  assert.deepEqual(host.exits, []);
}

test("synchronous restart callbacks still return a synchronous status snapshot", t => {
  const calls = [];
  const tracker = updater.createAppUpdateTracker({
    workspaceRoot: emptyRoot(), watch: false, onRestart: options => calls.push(options),
  });
  t.after(() => tracker.close());
  assert.equal(tracker.triggerRestart({ force: true }).restarting, true);
  assert.equal(tracker.triggerRestart().restarting, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].force, true);
});

test("shutdown retains synchronous status and forwards asynchronous host rejection", async t => {
  let action;
  const tracker = updater.createAppUpdateTracker({
    workspaceRoot: emptyRoot(), watch: false, onShutdown: () => action?.(), onRestart() {},
  });
  t.after(() => tracker.close());
  assert.deepEqual(tracker.triggerShutdown(), { ok: true, shuttingDown: true });
  const failure = new Error("host unavailable");
  action = async () => { await nextTick(); throw failure; };
  const pending = tracker.triggerShutdown();
  assert.equal(tracker.triggerShutdown(), pending);
  assert.throws(() => tracker.triggerRestart(), { code: "MH_RESTART_BUSY" });
  await assert.rejects(pending, error => error === failure);
  action = async () => {};
  assert.deepEqual(await tracker.triggerShutdown(), { ok: true, shuttingDown: true });
  tracker.triggerRestart();
  assert.throws(() => tracker.triggerShutdown(), { code: "MH_RESTART_BUSY" });
});

test("synchronous log and spawn failures release descriptors and both restart guards", async t => {
  const host = await mockLauncher(t);
  const states = [];
  host.updater.subscribe(status => states.push(status.restarting));
  for (const field of ["logError", "spawnError"]) {
    host[field] = new Error(field);
    assert.throws(() => host.updater.triggerRestart(), error => error === host[field]);
    assertStillServing(host);
    delete host[field];
  }
  assert.deepEqual(states, [true, false, true, false]);
});

test("a failed child leaves the old host active; retry hands off only after spawn", async t => {
  const host = await mockLauncher(t);
  const states = [];
  host.updater.subscribe(status => states.push(status.restarting));
  const attempt = host.updater.triggerRestart();
  assert.equal(host.updater.triggerRestart(), attempt);
  assert.equal(host.children.length, 1);
  const failure = Object.assign(new Error("mock child failure"), { code: "EACCES" });
  host.children[0].emit("error", failure);
  await assert.rejects(attempt, error => error === failure);
  assertStillServing(host);
  assert.deepEqual(states, [true, false]);
  const retry = host.updater.triggerRestart();
  await nextTick();
  const child = host.children[1];
  assert.equal(child.args[1], "--wait-pid=1729");
  assert.equal(child.options.windowsHide, true);
  assert.deepEqual(child.options.env, { LOCAL: "mock" });
  assert.equal(host.logs.size, 0);
  assert.equal(host.timers.size, 0);
  assert.equal(host.closes, 0);
  assert.deepEqual(host.exits, []);
  child.emit("spawn");
  assert.equal((await retry).restarting, true);
  await nextTick();
  assert.equal(child.detached, true);
  assert.equal(host.closes, 1);
  assert.equal(host.timers.size, 0);
  assert.deepEqual(host.exits, [0]);
});

test("local host signals request recovery once even while remote teardown is pending", async t => {
  const host = await mockLauncher(t);
  let release;
  host.remoteClose = new Promise(resolve => { release = resolve; });
  const first = host.signals.SIGINT();
  const second = host.signals.SIGTERM();
  host.signals.SIGHUP();
  host.signals.SIGBREAK();
  assert.equal(host.closes, 1);
  assert.deepEqual(host.options, { discardWrites: false, resumeAfterRestart: true });
  release();
  await Promise.all([first, second]);
  assert.equal(host.closes, 1);
  assert.deepEqual(host.exits, []);
  const unix = await mockLauncher(t, "linux");
  assert.equal(unix.signals.SIGHUP, undefined);
  assert.equal(unix.signals.SIGBREAK, undefined);
});

test("API opt-out survives concurrent signals and writer cleanup precedes the exit watchdog", async t => {
  for (const operation of ["triggerRestart", "triggerShutdown"]) {
    const host = await mockLauncher(t);
    let release;
    host.relayClose = new Promise(resolve => { release = resolve; });
    host.relay.appExitScheduled = true;
    host.signals.SIGTERM();
    assert.equal(host.closes, 0);
    const pending = host.updater[operation]({ force: true });
    if (operation === "triggerRestart") host.children[0].emit("spawn");
    await nextTick();
    host.signals.SIGINT();
    await nextTick();
    assert.equal(host.closes, 1);
    assert.deepEqual(host.options, { discardWrites: false, resumeAfterRestart: false });
    assert.equal(host.timers.size, 0, "no hard shutdown during CLI verification or final save");
    assert.deepEqual(host.exits, []);
    release();
    await pending;
    await nextTick();
    assert.equal(host.timers.size, 0);
    assert.deepEqual(host.exits, [0]);
  }
});

// Both other writers install signal handlers only after ownership and listen.
// Keep the packaged pipe, HTTP listener and runtime markers in memory too.
test("standalone and server signals reach the activated writer, never the desktop disconnect", async () => {
  for (const entry of ["desktop/packaged-host.cjs", "app/server.js", "app/server.js --no-model-calls"]) {
    const [filename, option] = entry.split(" ");
    const packaged = filename.startsWith("desktop/");
    const root = emptyRoot();
    const source = fs.readFileSync(path.resolve(__dirname, "../..", filename), "utf8");
    const closes = [], exits = [], records = new Map();
    const proc = Object.assign(new EventEmitter(), {
      argv: ["node", filename, packaged ? "--data-root=" + root : "--data-dir=" + root, ...(option ? [option] : [])],
      env: {}, pid: 875, platform: "win32", stdout: { write() {} }, stderr: { write: message => assert.fail(message) },
      exit: code => exits.push(code),
    });
    const fakeListener = () => Object.assign(new EventEmitter(), {
      listen(...args) { this.listening = true; args.at(-1)(); },
      address: () => ({ port: 18005 }), closeRemoteControl() {}, closeAllConnections() {},
      close(fn) { this.listening = false; fn(); },
    });
    let activated = false;
    const modules = {
      fs: {
        existsSync: name => records.has(name), mkdirSync() {}, realpathSync: { native: value => value },
        writeFileSync: (name, data) => records.set(name, data), readFileSync: name => records.get(name),
        renameSync(from, to) { records.set(to, records.get(from)); records.delete(from); },
        unlinkSync: name => records.delete(name),
      },
      path, os, net: { createServer: fakeListener }, http: {}, crypto: require("node:crypto"),
      "../probes/lib/constants": { PROJECT_ROOT: root },
      "./lib/http": { createAppServer: fakeListener },
      "./lib/relay": {
        createRelay: () => ({
          activatePersistence() { activated = true; }, patchSettings() {},
          async close(options) { assert.equal(activated, true); closes.push({ ...options }); },
        }),
      },
    };
    const module = { exports: {} };
    const load = name => {
      const id = name.startsWith(root) ? "./lib/" + path.basename(name, ".js") : name.replace(/^node:/, "");
      assert.ok(Object.hasOwn(modules, id), name);
      return modules[id];
    };
    load.main = module;
    vm.runInNewContext(source, { process: proc, __dirname: path.join(root, path.dirname(filename)), module, require: load });
    await nextTick();
    assert.equal(activated, true);
    proc.emit("disconnect");
    assert.equal(closes.length, 0);
    for (const signal of ["SIGHUP", "SIGBREAK", "SIGTERM", "SIGINT"]) assert.equal(proc.emit(signal), true);
    await nextTick();
    assert.equal(closes.length, 1);
    assert.equal(closes[0].resumeAfterRestart, !option);
    assert.notEqual(closes[0].discardWrites, true);
    assert.equal(records.size, 0);
    assert.deepEqual(exits, packaged ? [] : [0]);
  }
});
