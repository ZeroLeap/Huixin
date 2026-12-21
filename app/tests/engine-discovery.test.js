"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createEngineScanner, ENGINE_SCAN_TTL_MS } = require("../lib/engine-discovery");
const { createEngineRegistry } = require("../lib/engines");

function deferred() { let resolve; let reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
async function until(predicate) { for (let i = 0; i < 100; i += 1) { if (predicate()) return; await Promise.resolve(); } assert.ok(predicate()); }
function fixture() {
  let now = Date.UTC(2026, 9, 13);
  let reads = 0;
  let next = null;
  let command = "C:\\fake\\codex.exe";
  let version = "1.0.0";
  const present = new Set([command]);
  const fs = { promises: { stat: async (file) => { if (!present.has(file)) throw new Error("fake absent"); return { isFile: () => true }; } } };
  const rows = () => [{ id: "codex", name: "Codex", protocol: "codex", found: true, command, versionText: version, cli: { found: true, spawnCommand: command, nativeExe: command, helpHead: "fake full help" } }];
  const scanner = createEngineScanner({ now: () => now, fs, resolveEngines: () => { reads += 1; return next ? next.promise : rows(); } });
  return {
    scanner, fs, present, rows, reads: () => reads,
    advance(ms) { now += ms; }, now: () => now,
    hold() { next = deferred(); return next; },
    release(gate, newVersion) { if (newVersion) version = newVersion; gate.resolve(rows()); next = null; },
    replace(path) { present.delete(command); present.add(path); command = path; },
  };
}

test("engine discovery primes an injected synchronous fake once and fresh reads never reprobe", async () => {
  const f = fixture();
  assert.equal(f.reads(), 1);
  assert.equal(f.scanner.peek()[0].versionText, "1.0.0");
  assert.strictEqual(await f.scanner.scan(), f.scanner.peek());
  assert.strictEqual(await f.scanner.scan(), f.scanner.peek());
  assert.equal(f.reads(), 1);
  assert.equal(f.scanner.status().scannedAt, new Date(f.now()).toISOString());
  await f.scanner.close();
});

test("cold async engine discovery starts both full CLI resolvers in parallel and coalesces callers", async () => {
  const codex = deferred();
  const grok = deferred();
  let codexCalls = 0;
  let grokCalls = 0;
  let closes = 0;
  const scanner = createEngineScanner({ now: () => 1000, resolver: {
    resolveCodexAsync: () => { codexCalls += 1; return codex.promise; },
    resolveGrokAsync: () => { grokCalls += 1; return grok.promise; },
    close: async () => { closes += 1; },
  } });
  const first = scanner.scan();
  assert.strictEqual(first, scanner.scan());
  await until(() => codexCalls === 1 && grokCalls === 1);
  assert.equal(scanner.status().scanning, true);
  codex.resolve({ found: true, spawnCommand: "fake-codex", versionText: "2.0.0", nativeExe: null, loginStatus: { stdout: "Logged in" } });
  grok.resolve({ found: true, spawnCommand: "fake-grok", versionText: "3.0.0" });
  const rows = await first;
  assert.deepEqual(rows.map((row) => row.versionText), ["2.0.0", "3.0.0"]);
  assert.equal(rows[0].auth.status, "logged_in");
  assert.equal(scanner.status().scanning, false);
  await scanner.close();
  assert.equal(closes, 1);
});

test("cold command lookup resolves just its engine and shares work with concurrent task starts", async t => {
  const gate = deferred();
  const calls = [];
  const scanner = createEngineScanner({ resolver: {
    resolveCodexAsync() { calls.push("codex"); return gate.promise; },
    resolveGrokAsync() { calls.push("grok"); throw new Error("unrelated resolver"); },
  } });
  t.after(() => scanner.close());
  const one = scanner.commandFor("codex");
  const two = scanner.resolveEngine("codex");
  gate.resolve({ found: true, spawnCommand: "fake-codex", nativeExe: "fake-native" });
  const [command, cli] = await Promise.all([one, two]);
  assert.equal(command, "fake-codex");
  assert.equal(cli.nativeExe, "fake-native");
  assert.equal(await scanner.commandFor("codex"), "fake-codex");
  assert.deepEqual(calls, ["codex"]);
  assert.equal(scanner.status().scannedAt, null, "a partial lookup isn't a complete inventory");
  assert.equal(scanner.peek().find(row => row.id === "codex").command, "fake-codex");
});

test("Codex can start during a held Grok scan and a forced full refresh still refreshes both", async t => {
  const grok = deferred();
  let codexCalls = 0, grokCalls = 0;
  const scanner = createEngineScanner({ resolver: {
    async resolveCodexAsync() { return { found: true, spawnCommand: "fake-codex-" + (++codexCalls) }; },
    resolveGrokAsync() { grokCalls++; return grok.promise; },
  } });
  t.after(() => scanner.close());
  const scan = scanner.scan();
  await until(() => grokCalls === 1);
  let command;
  const started = scanner.commandFor("codex").then(value => { command = value; });
  try {
    await until(() => command === "fake-codex-1");
    assert.equal(scanner.status().scanning, true);
    assert.equal(codexCalls, 1);
  } finally {
    grok.resolve({ found: true, spawnCommand: "fake-grok" });
    await Promise.all([scan, started]);
  }
  assert.deepEqual((await scan).map(row => row.id), ["codex", "grok"]);
  await scanner.scan(true);
  assert.equal(await scanner.commandFor("codex"), "fake-codex-2");
  assert.equal(grokCalls, 2);
});

test("closing a scanner cancels a single-engine lookup without caching its late result", async () => {
  const gate = deferred();
  let calls = 0;
  const scanner = createEngineScanner({ resolver: {
    resolveCodexAsync() { calls++; return gate.promise; },
    resolveGrokAsync() { return Promise.resolve({ found: false }); },
  } });
  const rejected = assert.rejects(scanner.commandFor("codex"), /已关闭/);
  await until(() => calls === 1);
  await scanner.close();
  await rejected;
  gate.resolve({ found: true, spawnCommand: "late" });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(scanner.peek(), null);
  assert.equal(scanner.status().scanning, false);
});

test("a failed inventory still lets the healthy engine start without re-probing", async t => {
  let codexCalls = 0;
  const scanner = createEngineScanner({ resolver: {
    async resolveCodexAsync() { codexCalls++; return { found: true, spawnCommand: "fake-codex" }; },
    async resolveGrokAsync() { throw new Error("grok unavailable"); },
  } });
  t.after(() => scanner.close());
  await assert.rejects(scanner.scan(), /grok unavailable/);
  assert.equal(await scanner.commandFor("codex"), "fake-codex");
  assert.equal(codexCalls, 1);
  assert.equal(scanner.status().scannedAt, null);
  assert.match(scanner.status().error, /grok unavailable/);
});

test("stale engine rows return immediately, share one background refresh and update after completion", async () => {
  const f = fixture();
  const old = f.scanner.peek();
  const gate = f.hold();
  f.advance(ENGINE_SCAN_TTL_MS);
  assert.strictEqual(await f.scanner.scan(), old);
  assert.equal(f.scanner.status().scanning, true);
  assert.strictEqual(await f.scanner.scan(), old);
  await until(() => f.reads() === 2);
  const pending = f.scanner.scan(true);
  assert.strictEqual(pending, f.scanner.scan(true));
  f.release(gate, "2.0.0");
  assert.equal((await pending)[0].versionText, "2.0.0");
  assert.equal(f.scanner.status().scannedAt, new Date(f.now()).toISOString());
  assert.equal(f.reads(), 2);
  await f.scanner.close();
});

test("force refresh waits for new full engine results and advances scannedAt", async () => {
  const f = fixture();
  const oldStamp = f.scanner.status().scannedAt;
  const gate = f.hold();
  f.advance(3000);
  const pending = f.scanner.scan(true);
  let returned = false;
  pending.then(() => { returned = true; });
  await until(() => f.reads() === 2);
  assert.equal(returned, false);
  f.release(gate, "3.0.0");
  assert.equal((await pending)[0].versionText, "3.0.0");
  assert.notEqual(f.scanner.status().scannedAt, oldStamp);
  await f.scanner.close();
});

test("failed engine refresh retains the previous rows and reports a Chinese retry explanation", async () => {
  const f = fixture();
  const old = f.scanner.peek();
  const gate = f.hold();
  const pending = f.scanner.scan(true);
  await until(() => f.reads() === 2);
  gate.reject(new Error("fake resolver unavailable"));
  assert.strictEqual(await pending, old);
  assert.match(f.scanner.status().error, /引擎探测失败.*请重新检测/);
  await f.scanner.close();
});

test("cached task starts use the full resolved path without running another discovery", async () => {
  const f = fixture();
  const received = [];
  const registry = createEngineRegistry({ engineScanner: f.scanner, createCodex: (opts) => { received.push(opts.connection.command); return { command: opts.connection.command }; } });
  assert.equal((await registry.createAsync("codex", { cwd: "C:\\fake" })).command, f.rows()[0].command);
  assert.equal((await registry.createAsync("codex", { cwd: "C:\\fake" })).command, f.rows()[0].command);
  assert.deepEqual(received, [f.rows()[0].command, f.rows()[0].command]);
  assert.equal(f.reads(), 1);
  assert.equal((await registry.resolveEngine("codex")).helpHead, "fake full help");
  await registry.closeEngineDiscovery();
});

test("disappearing cached executables trigger one async rescan before simultaneous task starts", async () => {
  const f = fixture();
  const old = f.rows()[0].command;
  f.present.delete(old);
  const gate = f.hold();
  const registry = createEngineRegistry({ engineScanner: f.scanner, createCodex: (opts) => ({ command: opts.connection.command }) });
  const one = registry.createAsync("codex");
  const two = registry.createAsync("codex");
  await until(() => f.reads() === 2);
  f.replace("C:\\fake\\updated-codex.exe");
  f.release(gate);
  assert.deepEqual((await Promise.all([one, two])).map((adapter) => adapter.command), [f.rows()[0].command, f.rows()[0].command]);
  assert.equal(f.reads(), 2);
  await registry.closeEngineDiscovery();
});

test("a missing explicit command errors without probing or silently choosing the installed default", async () => {
  const f = fixture();
  let factories = 0;
  const registry = createEngineRegistry({
    engineScanner: f.scanner,
    getConnections: () => ({ codex: { id: "codex", protocol: "codex", command: "C:\\missing\\override.exe", enabled: true } }),
    createCodex: () => { factories += 1; return {}; },
  });
  await assert.rejects(registry.createAsync("codex"), (failure) => failure.code === "ENGINE_NOT_FOUND" && /配置.*不存在/.test(failure.message));
  assert.equal(f.reads(), 1);
  assert.equal(factories, 0);
  assert.equal((await registry.listAsync()).find((row) => row.id === "codex").found, false);
  await registry.closeEngineDiscovery();
});

test("cache-only registry list never invokes the resolver and honors async configured-command checks", async () => {
  const f = fixture();
  const valid = "C:\\fake\\configured.exe";
  f.present.add(valid);
  const config = { codex: { id: "codex", protocol: "codex", enabled: true, command: valid } };
  const registry = createEngineRegistry({ engineScanner: f.scanner, getConnections: () => config });
  const before = f.reads();
  registry.list(); registry.list();
  assert.equal(f.reads(), before);
  assert.equal((await registry.listAsync()).find((row) => row.id === "codex").found, true);
  f.present.delete(valid);
  assert.equal((await registry.listAsync()).find((row) => row.id === "codex").found, false);
  assert.equal(f.reads(), before);
  assert.equal(Object.hasOwn(registry.list()[0], "cli"), false, "raw help/login probes remain internal");
  await registry.closeEngineDiscovery();
});

test("closing discovery cancels an unresponsive injected refresh and ignores its late result", async () => {
  const f = fixture();
  const old = f.scanner.peek();
  const gate = f.hold();
  const pending = f.scanner.scan(true);
  const rejected = assert.rejects(pending, /已关闭/);
  await until(() => f.reads() === 2);
  await f.scanner.close();
  await rejected;
  f.release(gate, "late 99.0.0");
  await Promise.resolve(); await Promise.resolve();
  assert.strictEqual(f.scanner.peek(), old);
  assert.equal(f.scanner.status().scanning, false);
  await assert.rejects(f.scanner.scan(), /已关闭/);
});

test("temporary adapter creation that finishes during shutdown is closed before it can start", async () => {
  const gate = deferred();
  let factories = 0;
  let starts = 0;
  let closes = 0;
  const registry = createEngineRegistry({
    resolveEngines: () => [{ id: "codex", protocol: "codex", found: true }],
    createCodex: async () => { factories += 1; return gate.promise; },
  });
  const models = registry.models("codex");
  await until(() => factories === 1);
  const closing = registry.closeTemporaryAdapters();
  let returned = false;
  closing.then(() => { returned = true; });
  await Promise.resolve();
  assert.equal(returned, false);
  gate.resolve({ async start() { starts += 1; }, async close() { closes += 1; } });
  await closing;
  assert.equal((await models).error.code, "ENGINE_CLOSED");
  assert.equal(starts, 0);
  assert.equal(closes, 1);
  await registry.closeEngineDiscovery();
});
