"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { EventEmitter, once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const { createFileVerifier, createLocalSherpa } = require("../lib/voice-local-sherpa");
const { createVoiceInstaller, MODEL_FILES } = require("../lib/voice-install");

const digest = text => createHash("sha256").update(text).digest("hex");
const integrity = { code: "VOICE_LOCAL_INTEGRITY", statusCode: 409 };
const timestamp = 1700000000;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-sherpa-cache-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dll = path.join(root, "library.dll");
  const model = path.join(root, "encoder.onnx");
  fs.writeFileSync(dll, "library");
  fs.writeFileSync(model, "model");
  for (const file of [dll, model]) fs.utimesSync(file, timestamp, timestamp);
  const files = [[dll, digest("library")], [model, digest("model"), 5]];
  const opened = [];
  const open = fs.promises.open;
  const hooks = {};
  t.mock.method(fs.promises, "open", async (file, ...args) => {
    opened.push(file);
    hooks.beforeOpen?.(file);
    return open(hooks.redirect?.(file) || file, ...args);
  });
  const verifier = createFileVerifier();
  const check = (manifest = files, dir = root, signal = new AbortController().signal) => verifier(manifest, signal, dir);
  return { root, dll, model, files, opened, hooks, verifier, check };
}

test("a verified Sherpa manifest survives idle shutdown but not uninstall or reinstall", async t => {
  const { root, files, opened, verifier } = fixture(t);
  const { paths } = createVoiceInstaller({ dataDir: root });
  const stat = fs.lstatSync;
  // Only virtualize installation discovery. The verifier still hashes real, tiny fixture files.
  t.mock.method(fs, "lstatSync", (file, opts) => String(file).startsWith(paths.installDir + path.sep)
    ? { isFile: () => true, size: MODEL_FILES[path.basename(file)]?.bytes || 1 } : stat(file, opts));
  const verify = Object.assign((_, signal, dir) => {
    assert.equal(dir, paths.installDir);
    return verifier(files, signal, dir);
  }, { clear: verifier.clear });
  const installer = { paths, install() {}, async uninstall() {}, async close() {} };
  let worker;
  function spawn() {
    worker = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, signalCode: null, kill() { queueMicrotask(() => this.emit("close")); },
    });
    queueMicrotask(() => worker.stdout.write('{"ready":true}\n'));
    return worker;
  }
  const local = createLocalSherpa({ installer, verify, spawn, supported: true });
  t.after(() => local.close());
  const config = { numThreads: 2, idleShutdownMinutes: 10 };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await Promise.all([local.start(config), local.start(config)]);
  assert.equal(opened.length, 2);
  const closed = once(worker, "close");
  t.mock.timers.tick(600001);
  await closed;
  await local.start(config);
  assert.equal(opened.length, 2);
  await local.uninstall();
  await local.start(config);
  assert.equal(opened.length, 4);
  await local.stop();
  local.install("auto");
  await local.start(config);
  assert.equal(opened.length, 6);
});

test("installation root, custom paths and pinned digest changes cannot reuse stale hashes", async t => {
  const { root, dll, model, files, opened, check } = fixture(t);
  await check();
  await check(files, root + "-new");
  const copy = path.join(root, "custom.onnx");
  fs.copyFileSync(model, copy);
  await check([files[0], [copy, digest("model"), 5]], root + "-new");
  assert.deepEqual(opened, [dll, model, dll, model, dll, copy]);
  await assert.rejects(check([files[0], [copy, digest("wrong"), 5]], root + "-new"), integrity);
  assert.equal(opened.at(-1), copy);
  await assert.rejects(check([files[0], [model, digest("model"), 6]]), integrity);
});

test("only changed files are rehashed, including rolled back timestamps and size changes", async t => {
  const { dll, model, opened, check } = fixture(t);
  await check();
  fs.utimesSync(model, timestamp, timestamp - 60);
  await check();
  assert.deepEqual(opened, [dll, model, model]);
  fs.appendFileSync(dll, "!");
  fs.utimesSync(dll, timestamp, timestamp);
  await assert.rejects(check(), integrity);
  assert.deepEqual(opened, [dll, model, model, dll]);
});

test("same-size edits with restored mtime and replacements are revalidated before use", async t => {
  const { root, model, check } = fixture(t);
  await check();
  fs.writeFileSync(model, "other");
  fs.utimesSync(model, timestamp, timestamp);
  await assert.rejects(check(), integrity);
  fs.writeFileSync(model, "model");
  fs.utimesSync(model, timestamp, timestamp);
  await check();
  const replacement = path.join(root, "replacement");
  fs.writeFileSync(replacement, "other");
  fs.utimesSync(replacement, timestamp, timestamp);
  fs.renameSync(replacement, model);
  await assert.rejects(check(), integrity);
});

test("a DLL modified during model verification invalidates the entire pass", async t => {
  const { dll, model, hooks, check, opened } = fixture(t);
  await check();
  fs.utimesSync(model, timestamp, timestamp + 60);
  hooks.beforeOpen = file => { if (file === model) fs.utimesSync(dll, timestamp, timestamp + 1); };
  await assert.rejects(check(), integrity);
  hooks.beforeOpen = null;
  await check();
  assert.deepEqual(opened, [dll, model, model, dll, model]);
});

test("a swapped file handle cannot validate the path inspected before hashing", async t => {
  const { root, dll, hooks, check } = fixture(t);
  const shadow = path.join(root, "swapped");
  fs.writeFileSync(shadow, "library");
  fs.utimesSync(shadow, timestamp, timestamp);
  hooks.redirect = file => file === dll ? shadow : file;
  await assert.rejects(check(), integrity);
});

test("an aborted or partial verification never publishes a usable manifest", async t => {
  const { root, dll, model, files, hooks, check, opened } = fixture(t);
  const controller = new AbortController();
  hooks.beforeOpen = file => { if (file === model) controller.abort(); };
  await assert.rejects(check(files, root, controller.signal), { name: "AbortError" });
  hooks.beforeOpen = null;
  await check();
  assert.deepEqual(opened, [dll, model, dll, model]);
});

test("a cold-start launch timeout preserves verified manifest cache and releases engine on exit for immediate retry", async t => {
  const { root, files, opened, verifier } = fixture(t);
  const { paths } = createVoiceInstaller({ dataDir: root });
  const stat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (file, opts) => String(file).startsWith(paths.installDir + path.sep)
    ? { isFile: () => true, size: MODEL_FILES[path.basename(file)]?.bytes || 1 } : stat(file, opts));
  const verify = Object.assign((_, signal, dir) => verifier(files, signal, dir), { clear: verifier.clear });
  const installer = { paths, install() {}, async uninstall() {}, async close() {} };
  let spawns = 0;
  function spawn() {
    spawns++;
    const attempt = spawns;
    const worker = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, signalCode: null, killed: false,
      kill() {
        this.killed = true;
        // Simulate Windows csc.exe holding stdio open so "exit" fires before "close".
        queueMicrotask(() => this.emit("exit", 1, null));
      },
    });
    if (attempt >= 2) queueMicrotask(() => worker.stdout.write('{"ready":true}\n'));
    return worker;
  }
  const local = createLocalSherpa({ installer, verify, spawn, supported: true, startTimeoutMs: 40 });
  t.after(() => local.close());
  const config = { numThreads: 2, idleShutdownMinutes: 10 };
  await assert.rejects(local.start(config), { code: "VOICE_LOCAL_TIMEOUT" });
  assert.equal(opened.length, 2);
  // Allow exit microtask to settle; retry must succeed without rehashing already-verified files.
  await new Promise(r => setImmediate(r));
  await local.start(config);
  assert.equal(spawns, 2);
  assert.equal(opened.length, 2);
});
