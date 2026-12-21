"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createAsyncCliResolver, resolveCodexAsync, resolveGrokAsync, runHelpAsync } = require("../lib/resolve-cli");

function clock() {
  let value = Date.UTC(2026, 9, 13);
  let serial = 0;
  const pending = new Map();
  return {
    now: () => value,
    setTimeout(fn, ms) { const id = ++serial; pending.set(id, { fn, at: value + ms }); return id; },
    clearTimeout(id) { pending.delete(id); },
    advance(ms) {
      value += ms;
      for (;;) {
        const due = [...pending].filter(([, timer]) => timer.at <= value).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) return;
        pending.delete(due[0]); due[1].fn();
      }
    },
    count: () => pending.size,
  };
}

async function until(predicate) {
  for (let index = 0; index < 100; index += 1) { if (predicate()) return; await Promise.resolve(); }
  assert.ok(predicate(), "fake resolver reached the expected phase");
}

function fixture(options) {
  const opts = options || {};
  const time = clock();
  const calls = [];
  const codex = opts.codexPaths || ["C:\\fake\\codex.exe"];
  const grok = opts.grokPaths || ["C:\\fake\\grok.exe"];
  const present = new Set(opts.present || [...codex, ...grok]);
  const where = opts.where || { codex, grok };
  const fs = {
    promises: { stat: async (file) => { if (!present.has(file)) throw new Error("fake file missing"); return { isFile: () => true }; } },
  };
  function spawn(command, args, spawnOptions) {
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.killed = 0;
    if (opts.pid) child.pid = opts.pid;
    child.complete = (text, code) => { if (text) child.stdout.emit("data", Buffer.from(text)); child.emit("close", code == null ? 0 : code); };
    child.kill = () => { child.killed += 1; child.emit("close", null); return true; };
    const call = { command, args, options: spawnOptions, child };
    calls.push(call);
    const locate = command === "where.exe" || command === "which";
    const id = locate ? args[args.length - 1] : null;
    if (locate && opts.holdWhere && opts.holdWhere.includes(id)) return child;
    if (!locate && opts.hold && opts.hold(command, args)) return child;
    queueMicrotask(() => {
      if (opts.fail && opts.fail(command, args)) { child.emit("error", new Error("fake launch failed")); return; }
      if (locate) { child.complete((where[id] || []).join("\n"), (where[id] || []).length ? 0 : 1); return; }
      if (command === "taskkill.exe") { child.complete(""); return; }
      if (args[0] === "--version") { child.complete(opts.versions && opts.versions[command] || "fake-cli 1.2.3\n"); return; }
      if (args[0] === "login") { child.complete("Logged in using fake credentials\n"); return; }
      child.complete("fake help " + args.join(" ") + "\n");
    });
    return child;
  }
  const input = {
    spawn, fs, platform: opts.platform || "win32", knownCodexPaths: codex, knownGrokPaths: grok,
    now: time.now, setTimeout: time.setTimeout, clearTimeout: time.clearTimeout, env: { PATH: "" },
  };
  return { calls, time, input, resolver: createAsyncCliResolver(input), codex, grok };
}

test("async Codex runs version, help, app-server help and login in parallel for one native executable", async () => {
  const f = fixture({ hold: (command, args) => command.includes("codex") && args[0] === "--version" });
  const pending = f.resolver.resolveCodexAsync();
  await until(() => f.calls.filter((call) => call.command === f.codex[0]).length === 4);
  const version = f.calls.find((call) => call.command === f.codex[0] && call.args[0] === "--version");
  let completed = false;
  pending.then(() => { completed = true; });
  await Promise.resolve();
  assert.equal(completed, false);
  f.time.advance(3000);
  version.child.complete("codex 9.8.7");
  const result = await pending;
  assert.equal(result.spawnCommand, f.codex[0]);
  assert.equal(result.nativeExe, f.codex[0]);
  assert.equal(result.versionText, "codex 9.8.7");
  assert.match(result.helpHead, /fake help --help/);
  assert.match(result.appServerHelpHead, /app-server --help/);
  assert.equal(result.loginStatus.status, 0);
  assert.equal(f.calls.filter((call) => call.args[0] === "--version").length, 1);
  assert.equal(f.time.count(), 0);
  await f.resolver.close();
});

test("async Codex compares native candidates concurrently and selects the newest executable", async () => {
  const old = "C:\\fake\\old-codex.exe";
  const newest = "C:\\fake\\new-codex.exe";
  const shim = "C:\\fake\\codex.cmd";
  const js = "C:\\fake\\codex.js";
  const f = fixture({
    codexPaths: [shim, js, old], present: [shim, js, old, newest], where: { codex: [newest], grok: [] },
    hold: (command, args) => args[0] === "--version",
  });
  const pending = f.resolver.resolveCodexAsync();
  await until(() => f.calls.filter((call) => call.args[0] === "--version").length === 2);
  f.calls.find((call) => call.command === newest).child.complete("codex 2.0.0");
  f.calls.find((call) => call.command === old).child.complete("codex 1.9.9");
  const result = await pending;
  assert.equal(result.spawnCommand, newest);
  assert.equal(result.cmdShim, shim);
  assert.equal(result.jsEntry, js);
  assert.equal(result.versionText, "codex 2.0.0");
  assert.equal(f.calls.filter((call) => call.args[0] === "--version").length, 2, "the selected candidate version is reused");
  assert.equal(f.time.count(), 0);
  await f.resolver.close();
});

test("Windows async command shims retain shell and hidden-window options", async () => {
  const f = fixture({ codexPaths: ["C:\\fake\\codex.cmd"], where: { codex: [], grok: [] } });
  const result = await f.resolver.resolveCodexAsync();
  assert.equal(result.found, true);
  assert.equal(result.nativeExe, null);
  const probes = f.calls.filter((call) => call.command.endsWith(".cmd"));
  assert.equal(probes.length, 4);
  for (const call of probes) { assert.equal(call.options.shell, true); assert.equal(call.options.windowsHide, true); }
  await f.resolver.close();
});

test("an eight-second where timeout reports one CLI missing while the other resolver succeeds", async () => {
  const f = fixture({ codexPaths: [], where: { codex: [], grok: [] }, holdWhere: ["codex"] });
  const codex = f.resolver.resolveCodexAsync();
  const grok = await f.resolver.resolveGrokAsync();
  assert.equal(grok.found, true);
  assert.equal(grok.versionText, "fake-cli 1.2.3");
  const where = f.calls.find((call) => call.command === "where.exe" && call.args[0] === "codex");
  assert.ok(where);
  f.time.advance(8000);
  const missing = await codex;
  assert.equal(missing.found, false);
  assert.equal(missing.versionText, "");
  assert.equal(where.child.killed, 1);
  assert.equal(f.calls.some((call) => call.command === "codex"), false);
  assert.equal(f.time.count(), 0);
  await f.resolver.close();
});

test("twenty-second version/help timeouts discard partial output and preserve other help and CLI results", async () => {
  const f = fixture({ hold: (command, args) => command.includes("codex") && ["--version", "--help"].includes(args[0]) });
  const codex = f.resolver.resolveCodexAsync();
  const grok = f.resolver.resolveGrokAsync();
  await until(() => f.calls.filter((call) => call.command === f.codex[0]).length === 4);
  const held = f.calls.filter((call) => call.command === f.codex[0] && ["--version", "--help"].includes(call.args[0]));
  for (const call of held) call.child.stdout.emit("data", Buffer.from("partial 5.0.0"));
  f.time.advance(20000);
  const [one, two] = await Promise.all([codex, grok]);
  assert.equal(one.versionText, "");
  assert.equal(one.helpHead, "");
  assert.match(one.appServerHelpHead, /app-server --help/);
  assert.equal(one.loginStatus.status, 0);
  assert.equal(two.versionText, "fake-cli 1.2.3");
  assert.deepEqual(held.map((call) => call.child.killed), [1, 1]);
  assert.equal(f.time.count(), 0);
  await f.resolver.close();
});

test("a failed command is isolated without inventing a version from its error output", async () => {
  const f = fixture({ fail: (command, args) => command.includes("codex") && args[0] === "--version" });
  const [codex, grok] = await Promise.all([f.resolver.resolveCodexAsync(), f.resolver.resolveGrokAsync()]);
  assert.equal(codex.found, true);
  assert.equal(codex.versionText, "");
  assert.match(codex.helpHead, /fake help/);
  assert.equal(grok.versionText, "fake-cli 1.2.3");
  assert.equal(f.time.count(), 0);
  await f.resolver.close();
});

test("a single versioned CLI cannot be dispatched when its app-server probe fails or times out", async (t) => {
  for (const timedOut of [false, true]) {
    const f = fixture({ hold: (command, args) => args[0] === "app-server" });
    t.after(() => f.resolver.close());
    const scan = f.resolver.resolveCodexAsync();
    await until(() => f.calls.some((call) => call.args[0] === "app-server"));
    const protocol = f.calls.find((call) => call.args[0] === "app-server");
    if (timedOut) f.time.advance(20000);
    else protocol.child.complete("unknown subcommand", 2);
    const result = await scan;
    assert.equal(result.found, false);
    assert.equal(result.nativeExe, null);
    assert.deepEqual(result.probeDiagnostics, { [timedOut ? "timedOutCandidates" : "failedCandidates"]: [f.codex[0]] });
  }
});

test("async resolver shutdown cancels active probes and cannot launch subsequent help processes", async () => {
  const f = fixture({ holdWhere: ["codex", "grok"], pid: 424343 });
  const codex = f.resolver.resolveCodexAsync();
  const grok = f.resolver.resolveGrokAsync();
  await until(() => f.calls.length === 2);
  const closing = f.resolver.close();
  assert.strictEqual(closing, f.resolver.close());
  await closing;
  await Promise.all([codex, grok]);
  assert.equal(f.calls.filter((call) => call.command === "taskkill.exe").length, 2);
  for (const call of f.calls.filter((call) => call.command === "taskkill.exe")) assert.deepEqual(call.args, ["/PID", "424343", "/T", "/F"]);
  assert.equal(f.calls.some((call) => call.args[0] === "--version"), false);
  assert.equal(f.time.count(), 0);
});

test("non-Windows async lookup uses which and process-group-safe spawn options", async () => {
  const f = fixture({ platform: "linux", codexPaths: ["/fake/codex"], grokPaths: ["/fake/grok"] });
  const result = await f.resolver.resolveGrokAsync();
  assert.equal(result.found, true);
  const locate = f.calls.find((call) => call.command === "which");
  assert.deepEqual(locate.args, ["-a", "grok"]);
  for (const call of f.calls) { assert.equal(call.options.shell, false); assert.equal(call.options.detached, true); }
  await f.resolver.close();
});

test("public async wrappers accept injected spawn and timers and leave no pending timeout", async () => {
  const f = fixture();
  assert.equal((await resolveCodexAsync(f.input)).versionText, "fake-cli 1.2.3");
  assert.equal((await resolveGrokAsync(f.input)).versionText, "fake-cli 1.2.3");
  assert.equal((await runHelpAsync(f.codex[0], ["--help"], f.input)).status, 0);
  assert.equal(f.time.count(), 0);
  await f.resolver.close();
});
