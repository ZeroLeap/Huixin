"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("events");
const { listNativeModels } = require("../lib/native-models");

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kills = 0;
  child.kill = () => { child.kills += 1; return true; };
  return child;
}

function fakeSpawn(model, calls) {
  return (command, args, options) => {
    const child = fakeChild();
    if (calls) calls.push({ command, args, options, child });
    queueMicrotask(() => {
      child.stdout.emit("data", Buffer.from(`Default model: ${model}\n  * ${model} (default)\n`));
      child.emit("close", 0);
    });
    return child;
  };
}

test("native models forced refresh bypasses the existing five minute cache", async () => {
  const calls = [];
  const options = { spawn: fakeSpawn("grok-old", calls), now: () => 0 };
  const first = await listNativeModels("grok", "task3-force-fake-cli", options);
  assert.equal(first[0].id, "grok-old");
  const hit = await listNativeModels("grok", "task3-force-fake-cli", { ...options, spawn: fakeSpawn("grok-new", calls) });
  assert.equal(hit[0].id, "grok-old");
  assert.equal(calls.length, 1);
  const fresh = await listNativeModels("grok", "task3-force-fake-cli", { ...options, force: true, spawn: fakeSpawn("grok-new", calls) });
  assert.equal(fresh[0].id, "grok-new");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].args, ["models"]);
  assert.equal(calls[1].options.windowsHide, true);
});

test("native models cancellation kills the running process once and ignores late output", async () => {
  const child = fakeChild();
  const controller = new AbortController();
  const reason = new Error("服务已关闭");
  const pending = listNativeModels("grok", "task3-abort-fake-cli", { spawn: () => child, signal: controller.signal });
  const rejected = assert.rejects(pending, (err) => err === reason);
  controller.abort(reason);
  controller.abort(reason);
  await rejected;
  assert.equal(child.kills, 1);
  child.stdout.emit("data", Buffer.from("  * grok-late\n"));
  child.emit("close", 0);
  const calls = [];
  const next = await listNativeModels("grok", "task3-abort-fake-cli", { spawn: fakeSpawn("grok-next", calls) });
  assert.equal(next[0].id, "grok-next");
  assert.equal(calls.length, 1);
});

test("native models rejects pre-aborted requests before spawning or returning cached data", async () => {
  const command = "task3-preabort-fake-cli";
  await listNativeModels("grok", command, { spawn: fakeSpawn("grok-cached"), now: () => 0 });
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  await assert.rejects(listNativeModels("grok", command, {
    signal: controller.signal,
    now: () => 0,
    spawn: () => { calls += 1; return fakeChild(); },
  }));
  assert.equal(calls, 0);
});

test("native models timeout settles even if the child never closes and preserves its old cache", async () => {
  const command = "task3-timeout-fake-cli";
  await listNativeModels("grok", command, { spawn: fakeSpawn("grok-old"), now: () => 0 });
  const child = fakeChild();
  let timeout;
  let delay;
  let cleared = 0;
  const pending = listNativeModels("grok", command, {
    force: true,
    now: () => 0,
    spawn: () => child,
    setTimeout: (callback, ms) => { timeout = callback; delay = ms; return 11; },
    clearTimeout: (id) => { assert.equal(id, 11); cleared += 1; },
  });
  child.stdout.emit("data", Buffer.from("  * grok-partial\n"));
  timeout();
  assert.deepEqual(await pending, []);
  assert.equal(child.kills, 1);
  assert.equal(delay, 12000);
  assert.equal(cleared, 1);
  child.emit("close", 0);
  const hit = await listNativeModels("grok", command, { now: () => 0, spawn: () => { throw new Error("cache should avoid spawning"); } });
  assert.equal(hit[0].id, "grok-old");
});

test("native models failed exits do not accept partial catalogs or overwrite its old cache", async () => {
  const command = "task3-failedexit-fake-cli";
  await listNativeModels("grok", command, { spawn: fakeSpawn("grok-old"), now: () => 0 });
  const child = fakeChild();
  const pending = listNativeModels("grok", command, { force: true, now: () => 0, spawn: () => child });
  child.stdout.emit("data", Buffer.from("  * grok-incomplete\n"));
  child.emit("close", 1);
  assert.deepEqual(await pending, []);
  assert.equal((await listNativeModels("grok", command, { now: () => 0 }))[0].id, "grok-old");
});

test("native models reports spawn failures without hanging", async () => {
  const child = fakeChild();
  const pending = listNativeModels("grok", "task3-spawnerror-fake-cli", { spawn: () => child });
  child.emit("error", new Error("spawn failed"));
  assert.deepEqual(await pending, []);
  const thrown = await listNativeModels("grok", "task3-spawnthrow-fake-cli", { spawn: () => { throw new Error("invalid command"); } });
  assert.deepEqual(thrown, []);
});

test("native Antigravity refresh keeps model grouping and its original timeout", async () => {
  const child = fakeChild();
  let delay;
  const pending = listNativeModels("antigravity", "task3-agy-fake-cli", {
    force: true,
    spawn: () => child,
    setTimeout: (callback, ms) => { delay = ms; return 12; },
    clearTimeout: () => {},
  });
  child.stdout.emit("data", Buffer.from("gemini-test-high\tGemini Test (High)\ngemini-test-low\tGemini Test (Low)\n"));
  child.emit("close", 0);
  const models = await pending;
  assert.equal(models[0].id, "gemini-test");
  assert.deepEqual(models[0].efforts, ["high", "low"]);
  assert.equal(delay, 20000);
});
