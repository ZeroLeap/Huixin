"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { setImmediate: nextTick } = require("node:timers/promises");
const { createAppUpdateTracker, scanWorkspaceSources } = require("../lib/app-updater");
const { createAppServer } = require("../lib/http");

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-cold-boot-"));
  const file = path.join(dir, "app/lib/sample.js");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "module.exports = 1;");
  t.after(() => {
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(dir).startsWith("mh-cold-boot-"));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, file };
}

test("initial update status reads no source bodies, but immediately blocks a broken startup edit", t => {
  const { dir, file } = workspace(t);
  const reads = t.mock.method(fs, "readFileSync");
  const tracker = createAppUpdateTracker({ workspaceRoot: dir, watch: false });
  try {
    const status = tracker.checkNow();
    assert.equal(status.fingerprint, status.bootFingerprint);
    assert.equal(status.available, false);
    assert.equal(reads.mock.calls.length, 0);
    fs.writeFileSync(file, "function broken( {");
    assert.deepEqual(tracker.checkNow().changedFiles, ["app/lib/sample.js"]);
    assert.equal(tracker.validateBeforeRestart().ok, false);
    assert.match(scanWorkspaceSources(dir).get("app/lib/sample.js").sha256, /^[a-f0-9]{64}$/);
  } finally {
    tracker.close();
  }
});

test("restart preflight validates unverified files even if filesystem timestamps have not advanced", t => {
  const { dir, file } = workspace(t);
  const stat = fs.statSync;
  const unchanged = stat(file);
  t.mock.method(fs, "statSync", (name, ...args) => name === file ? unchanged : stat(name, ...args));
  const tracker = createAppUpdateTracker({ workspaceRoot: dir, watch: false });
  try {
    fs.writeFileSync(file, "module.exports = (;");
    const preflight = tracker.validateBeforeRestart();
    assert.equal(preflight.ok, false);
    assert.equal(preflight.file, "app/lib/sample.js");
  } finally {
    tracker.close();
  }
});

test("a change while the asynchronous boot read is in flight cannot replace the startup version", async t => {
  const { dir, file } = workspace(t);
  const read = fs.promises.readFile;
  let changed = false;
  t.mock.method(fs.promises, "readFile", async (name, ...args) => {
    if (name === file) {
      fs.writeFileSync(file, "module.exports = (");
      changed = true;
      return fs.readFileSync(file);
    }
    return read(name, ...args);
  });
  const tracker = createAppUpdateTracker({ workspaceRoot: dir, watch: false });
  try {
    await nextTick();
    assert.equal(changed, true);
    assert.equal(tracker.validateBeforeRestart().ok, false);
    assert.equal(tracker.status().backendChanged, true);
  } finally {
    tracker.close();
  }
});

test("closing immediately cancels deferred update hashing", async t => {
  const { dir } = workspace(t);
  const reads = t.mock.method(fs.promises, "readFile");
  const tracker = createAppUpdateTracker({ workspaceRoot: dir, watch: false });
  tracker.close();
  await nextTick();
  assert.equal(reads.mock.calls.length, 0);
});

test("server boot, health and shutdown skip speech modules until a voice request", async t => {
  const voiceModule = require.resolve("../lib/voice-http");
  const asrModule = require.resolve("../lib/voice-asr");
  const idle = createAppServer({ relay: { _backendServices: true }, port: 0, noModelCalls: true });
  idle.listen(0, "127.0.0.1");
  await once(idle, "listening");
  await idle[Symbol.asyncDispose]();
  const server = createAppServer({ relay: { _backendServices: true }, port: 0, noModelCalls: true });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server[Symbol.asyncDispose]());
  const base = "http://127.0.0.1:" + server.address().port;
  const health = await fetch(base + "/api/health");
  assert.equal((await health.json()).ok, true);
  assert.equal(require.cache[voiceModule], undefined);
  assert.equal(require.cache[asrModule], undefined);
  const blocked = await fetch(base + "/api/voice/config", { headers: { Origin: "https://cross.example" } });
  assert.equal(blocked.status, 403);
  await blocked.text();
  assert.equal(require.cache[voiceModule], undefined);
  const unavailable = await fetch(base + "/api/voice/config");
  assert.equal(unavailable.status, 503);
  assert.equal((await unavailable.json()).code, "VOICE_UNAVAILABLE");
  assert.ok(require.cache[voiceModule]);
});
