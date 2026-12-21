"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const {
  createHarnessScanner, loginHarnessAsync, SCAN_TTL_MS,
} = require("../lib/harnesses");
const { createEngineRegistry } = require("../lib/engines");
const { checkCliUpdates, updateCli } = require("../lib/cli-updates");

function fakeClock() {
  let stamp = Date.UTC(2026, 9, 13);
  let serial = 0;
  const timers = new Map();
  return {
    now: () => stamp,
    setTimeout(fn, delay) { const id = ++serial; timers.set(id, { fn, at: stamp + delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
    advance(ms) {
      stamp += ms;
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= stamp).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]); due[1].fn();
      }
    },
    pending: () => timers.size,
  };
}

async function until(predicate) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
  assert.ok(predicate(), "fake async probe reached the expected phase");
}

function fixture(ids, options) {
  const opts = options || {};
  const time = fakeClock();
  const calls = [];
  const catalog = ids.map((id) => ({
    id, name: id, bins: [id], protocol: id === "codex" ? "codex" : "acp",
    args: [], knownPaths: [opts.platform === "linux" ? `/fake/${id}` : `C:\\fake\\${id}.${opts.extension || "exe"}`],
  }));
  const present = new Set(catalog.flatMap((row) => row.knownPaths));
  const filesystem = {
    existsSync: (file) => present.has(file),
    statSync: (file) => ({ isFile: () => present.has(file) }),
    readFileSync: () => { throw new Error("fake auth file absent"); },
  };
  function spawn(command, args, spawnOptions) {
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.killed = 0;
    if (opts.pid) child.pid = opts.pid;
    child.complete = (code, text, stderr) => {
      if (text) child.stdout.emit("data", Buffer.from(text));
      if (stderr) child.stderr.emit("data", Buffer.from(stderr));
      child.emit("close", code);
    };
    child.kill = () => { child.killed += 1; child.emit("close", null); return true; };
    calls.push({ command, args, options: spawnOptions, child });
    if (command === "cmdkey") {
      if (!opts.holdCredentials) queueMicrotask(() => child.complete(0, opts.credentials || ""));
    } else if (command === "which") {
      const row = catalog.find((item) => item.bins.includes(args[1]));
      queueMicrotask(() => child.complete(row ? 0 : 1, row ? row.knownPaths[0] + "\n" : ""));
    } else if (args[0] === "app-server" && !opts.holdAppServer) {
      queueMicrotask(() => child.complete(opts.appServerCode ?? 0));
    } else if (command === "taskkill.exe") queueMicrotask(() => child.complete(0));
    return child;
  }
  const scanner = createHarnessScanner({
    catalog, spawn, fs: filesystem, platform: opts.platform || "win32", env: { PATH: "" },
    cwd: opts.platform === "linux" ? "/missing" : "C:\\missing",
    authSpecs: opts.authSpecs || Object.fromEntries(ids.map((id) => [id, { files: [] }])),
    now: time.now, setTimeout: time.setTimeout, clearTimeout: time.clearTimeout,
    killProcess: opts.killProcess,
  });
  const versions = () => calls.filter((call) => call.args[0] === "--version");
  return { time, calls, catalog, scanner, versions };
}

test("a sole Codex command must support app-server before it can be selected", async (t) => {
  const f = fixture(["codex"], { appServerCode: 2 });
  t.after(() => f.scanner.close());
  const scan = f.scanner.scanHarnessesAsync();
  await until(() => f.versions().length === 1);
  f.versions()[0].child.complete(0, "codex 1.2.3");
  const [row] = await scan;
  assert.equal(row.found, false);
  assert.equal(row.command, null);
  assert.deepEqual(row.probeDiagnostics.failedCandidates, f.catalog[0].knownPaths);
});

test("a protocol timeout is inconclusive and is retried on a fresh scan", async (t) => {
  const f = fixture(["codex"], { holdAppServer: true });
  t.after(() => f.scanner.close());
  async function probe(index, timeout) {
    const scan = f.scanner.scanHarnessesAsync(true);
    await until(() => f.versions().length > index);
    f.versions()[index].child.complete(0, "codex 1.2.3");
    const help = () => f.calls.filter((call) => call.args[0] === "app-server");
    await until(() => help().length > index);
    if (timeout) f.time.advance(4000);
    else help()[index].child.complete(0, "help");
    return (await scan)[0];
  }
  const timedOut = await probe(0, true);
  assert.equal(timedOut.found, false);
  assert.deepEqual(timedOut.probeDiagnostics, { timedOutCandidates: f.catalog[0].knownPaths });
  const available = await probe(1, false);
  assert.equal(available.found, true);
  assert.equal(available.probeDiagnostics, undefined);
});

test("async discovery runs version probes in parallel and joins simultaneous cold scans", async () => {
  const f = fixture(["codex", "grok"]);
  const first = f.scanner.scanHarnessesAsync();
  const second = f.scanner.scanHarnessesAsync();
  assert.strictEqual(first, second);
  assert.equal(f.scanner.status().scanning, true);
  await until(() => f.versions().length === 2);
  assert.equal(f.calls.filter((call) => call.command === "cmdkey").length, 1);
  f.versions()[0].child.complete(0, "codex 1.2.3\n");
  assert.equal(f.scanner.peek(), null, "the remaining version probe is still pending");
  f.time.advance(3000);
  f.versions()[1].child.complete(0, "grok 2.3.4\n");
  const rows = await first;
  assert.deepEqual(rows.map((row) => row.versionText), ["codex 1.2.3", "grok 2.3.4"]);
  assert.equal(f.scanner.status().scanning, false);
  assert.equal(f.scanner.status().scannedAt, new Date(f.time.now()).toISOString());
  assert.equal(f.time.pending(), 0);
  await f.scanner.close();
});

test("fresh cache skips spawn, stale cache returns immediately and refreshes once", async () => {
  const f = fixture(["codex"]);
  const notifications = [];
  f.scanner.subscribe((rows) => notifications.push(rows[0].versionText));
  const warm = f.scanner.scanHarnessesAsync();
  await until(() => f.versions().length === 1);
  f.versions()[0].child.complete(0, "old 1.0.0");
  const old = await warm;
  const count = f.calls.length;
  assert.strictEqual(await f.scanner.scanHarnessesAsync(), old);
  assert.equal(f.calls.length, count);
  f.time.advance(SCAN_TTL_MS);
  assert.strictEqual(await f.scanner.scanHarnessesAsync(), old);
  assert.equal(f.scanner.status().scanning, true);
  assert.strictEqual(await f.scanner.scanHarnessesAsync(), old);
  await until(() => f.versions().length === 2);
  assert.equal(f.calls.filter((call) => call.command === "cmdkey").length, 2);
  const force = f.scanner.scanHarnessesAsync(true);
  f.versions()[1].child.complete(0, "new 2.0.0");
  const latest = await force;
  assert.equal(latest[0].versionText, "new 2.0.0");
  assert.deepEqual(notifications, ["old 1.0.0", "new 2.0.0"]);
  assert.strictEqual(await f.scanner.scanHarnessesAsync(), latest);
  await f.scanner.close();
});

test("forced scans await new results and unchanged results do not emit a change", async () => {
  const f = fixture(["codex"]);
  let changes = 0;
  f.scanner.subscribe(() => { changes += 1; });
  let scan = f.scanner.scanHarnessesAsync();
  await until(() => f.versions().length === 1);
  f.versions()[0].child.complete(0, "1.0.0");
  await scan;
  scan = f.scanner.scanHarnessesAsync(true);
  assert.strictEqual(scan, f.scanner.scanHarnessesAsync(true));
  let returned = false;
  scan.then(() => { returned = true; });
  await until(() => f.versions().length === 2);
  assert.equal(returned, false);
  f.versions()[1].child.complete(0, "1.0.0");
  await scan;
  assert.equal(changes, 1);
  await f.scanner.close();
});

test("one cmdkey listing serves all keyring targets and the scan waits for it", async () => {
  const f = fixture(["kimi", "copilot", "antigravity"], {
    holdCredentials: true,
    authSpecs: { kimi: { keyring: ["kimi", "moonshot"] }, copilot: { keyring: ["github.com"] }, antigravity: { keyring: ["gemini:antigravity"] } },
  });
  const scan = f.scanner.scanHarnessesAsync();
  await until(() => f.versions().length === 3);
  for (const call of f.versions()) call.child.complete(0, "1.0.0");
  const credentials = f.calls.filter((call) => call.command === "cmdkey");
  assert.equal(credentials.length, 1);
  assert.equal(f.scanner.peek(), null);
  credentials[0].child.complete(0, "Target: kimi\nTarget: github.com\nTarget: gemini:antigravity\n");
  const rows = await scan;
  assert.deepEqual(rows.map((row) => row.auth.status), ["ok", "ok", "ok"]);
  assert.equal(await f.scanner.hasWindowsGenericCredAsync("github.com"), true);
  assert.equal(f.calls.filter((call) => call.command === "cmdkey").length, 1);
  await f.scanner.close();
});

test("a version timeout kills its child and preserves the other CLI result", async () => {
  const f = fixture(["codex", "grok"]);
  const scan = f.scanner.scanHarnessesAsync();
  await until(() => f.versions().length === 2);
  f.versions()[1].child.complete(0, "grok 9.9.9");
  f.time.advance(4000);
  const rows = await scan;
  assert.equal(rows[0].found, true);
  assert.equal(rows[0].versionText, "");
  assert.equal(rows[1].versionText, "grok 9.9.9");
  assert.equal(f.versions()[0].child.killed, 1);
  assert.equal(f.time.pending(), 0);
  await f.scanner.close();
});

test("failed version commands are isolated and partial error output is not a version", async () => {
  const f = fixture(["codex", "grok"]);
  const scan = f.scanner.scanHarnessesAsync();
  await until(() => f.versions().length === 2);
  f.versions()[0].child.stdout.emit("data", Buffer.from("partial 1.0.0"));
  f.versions()[0].child.emit("error", new Error("fake spawn failed"));
  f.versions()[1].child.complete(0, "", "grok 2.0.0");
  assert.deepEqual((await scan).map((row) => row.versionText), ["", "grok 2.0.0"]);
  assert.equal(f.time.pending(), 0);
  await f.scanner.close();
});

test("non-Windows command lookup uses async which and skips Windows credentials", async () => {
  const f = fixture(["codex", "grok"], { platform: "linux" });
  const scan = f.scanner.scanHarnessesAsync();
  await until(() => f.versions().length === 2);
  assert.equal(f.calls.filter((call) => call.command === "which").length, 2);
  assert.equal(f.calls.filter((call) => call.command === "cmdkey").length, 0);
  for (const call of f.versions()) call.child.complete(0, "1.0.0");
  assert.equal((await scan).length, 2);
  assert.equal(await f.scanner.hasWindowsGenericCredAsync("github.com"), false);
  assert.deepEqual(await f.scanner.whereAsync("missing"), []);
  assert.equal(f.time.pending(), 0);
  await f.scanner.close();
});

test("a failed background refresh preserves old cache and reports a recoverable error", async () => {
  const f = fixture(["codex"]);
  let scan = f.scanner.scanHarnessesAsync();
  await until(() => f.versions().length === 1);
  f.versions()[0].child.complete(0, "1.0.0");
  const old = await scan;
  let broken = true;
  Object.defineProperty(f.catalog[0], "bins", { configurable: true, enumerable: true, get: () => { if (broken) throw new Error("fake catalog failed"); return ["codex"]; } });
  f.time.advance(SCAN_TTL_MS);
  assert.strictEqual(await f.scanner.scanHarnessesAsync(), old);
  assert.strictEqual(await f.scanner.scanHarnessesAsync(true), old);
  assert.equal(f.scanner.status().scanning, false);
  assert.match(f.scanner.status().error, /检测失败.*fake catalog failed/);
  broken = false;
  scan = f.scanner.scanHarnessesAsync(true);
  await until(() => f.versions().length === 2);
  f.versions()[1].child.complete(0, "2.0.0");
  assert.equal((await scan)[0].versionText, "2.0.0");
  assert.equal(f.scanner.status().error, undefined);
  await f.scanner.close();
});

test("shutdown kills pending version and credential probes and ignores their late output", async () => {
  const f = fixture(["codex", "grok"], { holdCredentials: true });
  let changes = 0;
  f.scanner.subscribe(() => { changes += 1; });
  const scan = f.scanner.scanHarnessesAsync();
  const rejected = assert.rejects(scan, /已关闭/);
  await until(() => f.versions().length === 2);
  await f.scanner.close();
  await rejected;
  assert.equal(f.calls.length, 3);
  for (const call of f.calls) assert.equal(call.child.killed, 1);
  assert.equal(f.time.pending(), 0);
  for (const call of f.versions()) call.child.complete(0, "late 99.0.0");
  assert.equal(f.scanner.peek(), null);
  assert.equal(changes, 0);
  assert.equal(f.scanner.status().scanning, false);
  await assert.rejects(f.scanner.scanHarnessesAsync(), /已关闭/);
  await f.scanner.close();
});

test("a failed scan drains sibling probes before permitting another scan", async () => {
  const f = fixture(["codex", "grok"]);
  const warm = f.scanner.scanHarnessesAsync();
  await until(() => f.versions().length === 2);
  for (const call of f.versions()) call.child.complete(0, "1.0.0");
  const old = await warm;
  Object.defineProperty(f.catalog[0], "bins", { configurable: true, enumerable: true, get: () => { throw new Error("fake failed row"); } });
  const refresh = f.scanner.scanHarnessesAsync(true);
  await until(() => f.versions().length === 3);
  assert.equal(f.scanner.status().scanning, true);
  assert.strictEqual(refresh, f.scanner.scanHarnessesAsync(true));
  assert.strictEqual(await f.scanner.scanHarnessesAsync(), old);
  assert.equal(f.versions().length, 3);
  f.versions()[2].child.complete(0, "2.0.0");
  assert.strictEqual(await refresh, old);
  assert.equal(f.scanner.status().scanning, false);
  assert.match(f.scanner.status().error, /fake failed row/);
  assert.equal(f.time.pending(), 0);
  await f.scanner.close();
});

test("Windows shell version timeout terminates the entire child process tree", async () => {
  const f = fixture(["codex"], { extension: "cmd", pid: 424242 });
  const scan = f.scanner.scanHarnessesAsync();
  await until(() => f.versions().length === 1);
  assert.equal(f.versions()[0].options.shell, true);
  assert.equal(f.versions()[0].options.windowsHide, true);
  f.time.advance(4000);
  assert.equal((await scan)[0].versionText, "");
  await f.scanner.close();
  const kill = f.calls.find((call) => call.command === "taskkill.exe");
  assert.deepEqual(kill.args, ["/PID", "424242", "/T", "/F"]);
  assert.equal(f.time.pending(), 0);
});

test("registry list and inspect use scanner metadata and injected asynchronous auth", async () => {
  const f = fixture(["codex", "kimi"]);
  const scan = f.scanner.scanHarnessesAsync();
  await until(() => f.versions().length === 2);
  for (const call of f.versions()) call.child.complete(0, "fake 3.0.0");
  await scan;
  const adapter = { command: "fake", initializeResult: {}, async start() {}, async initialize() {}, async close() {}, canSteer: true, turnSteer() {} };
  const registry = createEngineRegistry({
    harnessScanner: f.scanner,
    getConnections: () => ({ codex: { id: "codex", name: "Codex", protocol: "codex", enabled: true }, kimi: { id: "kimi", name: "Kimi", protocol: "acp", enabled: true } }),
    createCodex: () => adapter,
  });
  const before = f.calls.length;
  assert.equal(registry.list().find((row) => row.id === "codex").versionText, "fake 3.0.0");
  assert.equal(registry.list().find((row) => row.id === "kimi").found, true);
  assert.equal(registry.list().find((row) => row.id === "codex").canSteer, true);
  const inspected = await registry.inspect("codex");
  assert.equal(inspected.connected, true);
  assert.equal(inspected.capabilities.canSteer, true);
  assert.equal(f.calls.length, before, "inspection used cached async authentication without a process probe");
  await f.scanner.close();
});

test("CLI login awaits a forced asynchronous scan without opening a terminal", async () => {
  const f = fixture(["codex"]);
  const login = loginHarnessAsync("codex", { scanner: f.scanner });
  await until(() => f.versions().length === 1);
  f.versions()[0].child.complete(0, "1.0.0");
  const result = await login;
  assert.equal(result.opened, false);
  assert.equal(result.already, false);
  assert.equal(result.command, f.catalog[0].knownPaths[0]);
  assert.equal(f.calls.filter((call) => call.command === "cmdkey").length, 1);
  await f.scanner.close();
});

test("CLI checks and both update scans use the async scanner with fake execution", async () => {
  const time = fakeClock();
  const scans = [];
  let version = "1.0.0";
  const scanner = { scanVersionsAsync: async (force) => { scans.push(force); return [{ id: "codex", name: "Codex", command: catalogEntryForTest().knownPaths[0], found: true, versionText: version }]; }, scanHarnessesAsync: async () => { throw new Error("Version checks must not scan authentication"); } };
  function catalogEntryForTest() { return require("../lib/harnesses").catalogEntry("codex"); }
  const latest = await checkCliUpdates(true, { scanner, now: time.now, npmViewLatest: async () => "2.0.0" });
  assert.equal(latest[0].updateAvailable, true);
  assert.equal(latest[0].checkedAt, new Date(time.now()).toISOString());
  const updated = await updateCli("codex", { scanner, now: time.now, runChild: async () => { version = "2.0.0"; return { ok: true, code: 0, log: "fake installed" }; } });
  assert.equal(updated.before, "1.0.0");
  assert.equal(updated.after, "2.0.0");
  assert.equal(updated.verified, true);
  assert.deepEqual(scans, [true, true, true]);
});

test("aborting temporary model discovery closes an adapter once and prevents late work", async () => {
  const abort = new AbortController();
  let starts = 0;
  let closes = 0;
  let catalogReads = 0;
  let release;
  const adapter = {
    async start() { starts += 1; await new Promise((resolve) => { release = resolve; }); },
    async initialize() {},
    async close() { closes += 1; },
    async listModels() { catalogReads += 1; return { data: [], complete: true }; },
  };
  const registry = createEngineRegistry({
    getConnections: () => ({}), resolveEngines: () => [{ id: "codex", protocol: "codex", found: true }],
    createCodex: () => adapter,
  });
  const pending = registry.models("codex", { signal: abort.signal });
  await until(() => starts === 1);
  abort.abort();
  const result = await pending;
  assert.equal(result.error.code, "MODELS_ABORTED");
  assert.equal(closes, 1);
  assert.equal(catalogReads, 0);
  release();
  await Promise.resolve();
  assert.equal(closes, 1);
  const preAborted = await registry.models("codex", { signal: abort.signal });
  assert.equal(preAborted.error.code, "MODELS_ABORTED");
  assert.equal(starts, 1);
});

test("registry shutdown waits for temporary adapter cleanup and cancels held model reads", async () => {
  const adapters = [];
  let modelReads = 0;
  const registry = createEngineRegistry({
    getConnections: () => ({}), resolveEngines: () => [{ id: "codex", protocol: "codex", found: true }],
    createCodex: () => {
      const adapter = {
        closes: 0,
        async start() {}, async initialize() {},
        async listModels() { modelReads += 1; await new Promise(() => {}); },
        async close() { this.closes += 1; await new Promise((resolve) => { this.completeClose = resolve; }); },
      };
      adapters.push(adapter);
      return adapter;
    },
  });
  const one = registry.models("codex");
  const two = registry.models("codex");
  await until(() => modelReads === 2);
  const closing = registry.closeTemporaryAdapters();
  assert.strictEqual(closing, registry.closeTemporaryAdapters());
  let completed = false;
  closing.then(() => { completed = true; });
  await until(() => adapters.every((adapter) => adapter.closes === 1));
  assert.equal(completed, false);
  for (const adapter of adapters) adapter.completeClose();
  await closing;
  assert.deepEqual((await Promise.all([one, two])).map((row) => row.error.code), ["ENGINE_CLOSED", "ENGINE_CLOSED"]);
  assert.equal((await registry.models("codex")).error.code, "ENGINE_CLOSED");
  assert.equal(adapters.length, 2);
  assert.deepEqual(adapters.map((adapter) => adapter.closes), [1, 1]);
});
