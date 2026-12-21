"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("events");

function fakeSpawn(command, args) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => true;
  queueMicrotask(() => {
    if (args.includes("--version")) child.stdout.emit("data", Buffer.from("fake-cli 1.0.0\n"));
    child.emit("close", 0);
  });
  return child;
}

const { createEngineRegistry } = require("../lib/engines");
const { catalogEntry, createHarnessScanner, installHarness, publicHarness } = require("../lib/harnesses");
const { createAsyncCliResolver, discoverVsCodeCodexPaths } = require("../../probes/lib/resolve-cli");

test("discovery review disabled built-in and custom Codex connections cannot advertise steering", () => {
  const registry = createEngineRegistry({
    resolveEngines: () => [{ id: "codex", protocol: "codex", found: true }],
    getConnections: () => ({
      codex: { id: "codex", protocol: "codex", enabled: false },
      custom: { id: "custom", protocol: "codex", command: "fake-cli", enabled: false },
      enabled: { id: "enabled", protocol: "codex", command: "fake-cli", enabled: true },
    }),
  });
  const rows = registry.list();
  for (const id of ["codex", "custom"]) {
    const row = rows.find((item) => item.id === id);
    assert.equal(row.found, false);
    assert.equal(row.canSteer, false);
  }
  assert.equal(rows.find((item) => item.id === "enabled").canSteer, true);
});

test("discovery review successful install clears installing state before caching the verification scan", async (t) => {
  const command = "C:/fake/codex-test.exe";
  const timers = new Map();
  let nextTimer = 0;
  const scanner = createHarnessScanner({
    spawn: fakeSpawn,
    now: () => 0,
    setTimeout: (callback, delay) => { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; },
    clearTimeout: (id) => timers.delete(id),
    platform: "win32",
    env: { PATH: "" },
    cwd: "C:/fake/empty",
    catalog: [{ id: "codex", name: "Fake Codex", protocol: "codex", bins: [], knownPaths: [command], args: ["app-server"] }],
    authSpecs: {},
    fs: {
      promises: {
        stat: async (file) => {
          if (file !== command) throw new Error("fake missing file");
          return { isFile: () => true };
        },
      },
    },
  });
  t.after(() => scanner.close());
  let installs = 0;
  const result = await installHarness("codex", {
    scanner,
    now: () => 0,
    runChild: async (file, args) => {
      installs += 1;
      assert.deepEqual(args, ["install", "-g", "@openai/codex"]);
      return { ok: true, code: 0, log: "fake install" };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(installs, 1);
  assert.equal(result.installing, false);
  const cached = await scanner.scanHarnessesAsync(false);
  assert.equal(cached[0].installing, false);
  assert.equal(timers.size, 0);
});

test("publicHarness exposes official installCmd for installable agents and null otherwise", () => {
  assert.equal(publicHarness({ ...catalogEntry("codex"), installable: true }).installCmd, "npm install -g @openai/codex");
  assert.equal(publicHarness({ ...catalogEntry("claude"), installable: true }).installCmd, "irm https://claude.ai/install.ps1 | iex");
  assert.equal(publicHarness({ ...catalogEntry("dsh"), installable: false }).installCmd, null);
});

test("Codex VS Code extension fallback selects newest extension binary only when standalone CLI is absent", async (t) => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-vscode-codex-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const oldBin = path.join(homeDir, ".vscode", "extensions", "openai.chatgpt-26.900.1-win32-x64", "bin", "windows-x86_64", "codex.exe");
  const newBin = path.join(homeDir, ".vscode", "extensions", "openai.chatgpt-26.1002.51308-win32-x64", "bin", "windows-x86_64", "codex.exe");
  const standaloneBin = path.join(homeDir, "standalone", "codex.exe");
  for (const file of [oldBin, newBin, standaloneBin]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "");
  }

  assert.deepEqual(discoverVsCodeCodexPaths({ homeDir, platform: "win32", arch: "x64" }), [newBin, oldBin]);
  // Isolated env without USERPROFILE/HOME must never fall back to host home directory.
  assert.deepEqual(discoverVsCodeCodexPaths({ env: { PATH: "" }, platform: "win32", arch: "x64" }), []);

  // Harness scanner falls back to newest VS Code extension when knownPaths & PATH are empty.
  const fallbackScanner = createHarnessScanner({
    spawn: fakeSpawn,
    platform: "win32",
    arch: "x64",
    env: { PATH: "" },
    homeDir,
    cwd: homeDir,
    readLocalAuth: false,
    catalog: [{ ...catalogEntry("codex"), knownPaths: [], bins: [] }],
  });
  t.after(() => fallbackScanner.close());
  const fallbackRows = await fallbackScanner.scanHarnessesAsync(true);
  assert.equal(fallbackRows[0].found, true);
  assert.equal(fallbackRows[0].command, newBin);

  // Standalone knownPaths still takes priority over VS Code extension binary.
  const standaloneScanner = createHarnessScanner({
    spawn: fakeSpawn,
    platform: "win32",
    arch: "x64",
    env: { PATH: "" },
    homeDir,
    cwd: homeDir,
    readLocalAuth: false,
    catalog: [{ ...catalogEntry("codex"), knownPaths: [standaloneBin], bins: [] }],
  });
  t.after(() => standaloneScanner.close());
  const standaloneRows = await standaloneScanner.scanHarnessesAsync(true);
  assert.equal(standaloneRows[0].found, true);
  assert.equal(standaloneRows[0].command, standaloneBin);

  // Async CLI resolver also resolves VS Code extension fallback when standalone Codex is absent.
  const resolver = createAsyncCliResolver({
    platform: "win32",
    arch: "x64",
    env: { PATH: "" },
    homeDir,
    knownCodexPaths: [],
    readLoginStatus: false,
    spawn: (cmd, args) => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => true;
      queueMicrotask(() => {
        if (cmd === "where.exe") { child.emit("close", 1); return; }
        if (args.includes("--version")) child.stdout.emit("data", Buffer.from("codex-cli 0.162.0-alpha.2\n"));
        child.emit("close", 0);
      });
      return child;
    },
  });
  t.after(() => resolver.close());
  const resolved = await resolver.resolveCodexAsync();
  assert.equal(resolved.found, true);
  assert.equal(resolved.spawnCommand, newBin);
  assert.equal(resolved.versionText, "codex-cli 0.162.0-alpha.2");
});

test("broken codex.cmd on PATH falls back to runnable current-arch VS Code extension binary in both resolver and harness scanner", async (t) => {
  const { EventEmitter } = require("node:events");
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-broken-codex-shim-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const binDir = path.join(root, "npm-bin");
  const brokenCmd = path.join(binDir, "codex.cmd");
  const homeDir = path.join(root, "home");
  // Newer extension has arm64 only; slightly older extension has x64 (current simulated CPU arch).
  const armBin = path.join(homeDir, ".vscode", "extensions", "openai.chatgpt-26.1200.1-win32-arm64", "bin", "windows-aarch64", "codex.exe");
  const x64Bin = path.join(homeDir, ".vscode", "extensions", "openai.chatgpt-26.1002.51308-win32-x64", "bin", "windows-x86_64", "codex.exe");
  for (const file of [brokenCmd, armBin, x64Bin]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "");
  }

  // Current arch (x64) MUST precede newer foreign-arch (arm64) candidate!
  assert.deepEqual(
    discoverVsCodeCodexPaths({ homeDir, platform: "win32", arch: "x64" }),
    [x64Bin, armBin],
  );

  const fakeSpawn = (cmd, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => true;
    queueMicrotask(() => {
      if (cmd === "where.exe") {
        child.stdout.emit("data", Buffer.from(brokenCmd + "\r\n"));
        child.emit("close", 0);
        return;
      }
      if (String(cmd).toLowerCase() === brokenCmd.toLowerCase()) {
        child.stderr.emit("data", Buffer.from("broken codex.cmd shim\n"));
        child.emit("close", 1);
        return;
      }
      if (String(cmd).toLowerCase() === armBin.toLowerCase()) {
        child.stderr.emit("data", Buffer.from("wrong cpu arch\n"));
        child.emit("close", 1);
        return;
      }
      if (String(cmd).toLowerCase() === x64Bin.toLowerCase()) {
        if (args.includes("--version")) child.stdout.emit("data", Buffer.from("codex-cli 0.165.0\n"));
        else child.stdout.emit("data", Buffer.from("Usage: codex\n"));
        child.emit("close", 0);
        return;
      }
      child.emit("close", 1);
    });
    return child;
  };

  // 1. CLI resolver falls back from broken codex.cmd on PATH to runnable VS Code x64 codex.exe
  const resolver = createAsyncCliResolver({
    platform: "win32",
    arch: "x64",
    env: { PATH: binDir, USERPROFILE: homeDir },
    knownCodexPaths: [brokenCmd],
    readLoginStatus: false,
    spawn: fakeSpawn,
  });
  t.after(() => resolver.close());
  const resolved = await resolver.resolveCodexAsync();
  assert.equal(resolved.found, true);
  assert.equal(resolved.spawnCommand, x64Bin);
  assert.equal(resolved.nativeExe, x64Bin);
  assert.equal(resolved.versionText, "codex-cli 0.165.0");

  // 2. Harness scanner falls back from broken codex.cmd on PATH to runnable VS Code x64 codex.exe
  const scanner = createHarnessScanner({
    spawn: fakeSpawn,
    platform: "win32",
    arch: "x64",
    env: { PATH: binDir, PATHEXT: ".CMD;.EXE", USERPROFILE: homeDir },
    readLocalAuth: false,
    catalog: [{ id: "codex", name: "Codex", vendor: "OpenAI", protocol: "codex", bins: ["codex"], knownPaths: [brokenCmd], args: [], install: { kind: "npm", package: "@openai/codex" } }],
  });
  t.after(() => scanner.close());
  const rows = await scanner.scanHarnessesAsync(true);
  assert.equal(rows[0].found, true);
  assert.equal(rows[0].command, x64Bin);
  assert.equal(rows[0].versionText, "codex-cli 0.165.0");
});

test("POST /api/harnesses/:id/install rejects invalid JSON/Content-Type/oversized/unknown bodies without running installer and reports commandOk on exit-0 not-found", async (t) => {
  const http = require("node:http");
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { createAppServer } = require("../lib/http");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-install-route-"));

  let installCalls = 0;
  const { createRelay } = require("../lib/relay");
  const realRelay = createRelay({
    dataDir: dir,
    resolveEngines: () => [],
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
    skillRoots: [],
    mcpSources: [],
    integrationEnv: {},
    nativeHistory: { home: path.join(dir, "empty-home"), env: {}, roots: {} },
    harnessScanner: { peek: () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), scanHarnessesAsync: async () => [], async close() {} },
  });
  realRelay.installHarness = async (id) => {
    installCalls += 1;
    return { id, found: false, ok: false, commandOk: true, exitCode: 0, log: "installed but not on PATH" };
  };
  const server = createAppServer({ relay: realRelay, publicDir: dir, port: 0, noModelCalls: true });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await server.closeRemoteControl?.();
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await realRelay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const port = server.address().port;
  const rawPost = (pathname, headers, payload) => new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      agent: false,
      method: "POST",
      path: pathname,
      headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, Connection: "close", ...headers },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (payload != null) req.write(payload);
    req.end();
  });

  // Malformed JSON -> 400, installer NOT invoked
  const badJson = await rawPost("/api/harnesses/codex/install", { "Content-Type": "application/json" }, "{broken");
  assert.equal(badJson.status, 400);
  assert.equal(installCalls, 0);

  // Wrong Content-Type -> 415, installer NOT invoked
  const badCt = await rawPost("/api/harnesses/codex/install", { "Content-Type": "text/plain" }, "{}");
  assert.equal(badCt.status, 415);
  assert.equal(installCalls, 0);

  // Oversized body (> 1MB) -> 413, installer NOT invoked
  const tooBig = await rawPost("/api/harnesses/codex/install", { "Content-Type": "application/json" }, JSON.stringify({ pad: "x".repeat(1_050_000) }));
  assert.equal(tooBig.status, 413);
  assert.equal(installCalls, 0);

  // Unknown key / array -> 400, installer NOT invoked
  const badKeys = await rawPost("/api/harnesses/codex/install", { "Content-Type": "application/json" }, JSON.stringify({ unexpected: true }));
  assert.equal(badKeys.status, 400);
  assert.equal(installCalls, 0);

  // Valid {} -> 200 and invokes installer once
  const valid = await rawPost("/api/harnesses/codex/install", { "Content-Type": "application/json" }, "{}");
  assert.equal(valid.status, 200);
  assert.equal(installCalls, 1);

  // Direct installHarness: exit code 0 when CLI still not detected reports commandOk: true, ok: false, exitCode: 0
  const unfoundScanner = {
    async scanHarnessesAsync() {
      return [{ id: "codex", name: "Codex", vendor: "OpenAI", protocol: "codex", found: false, command: null, versionText: "", installing: false, installable: true }];
    },
  };
  const exitZeroUnfound = await installHarness("codex", {
    scanner: unfoundScanner,
    now: () => 0,
    runChild: async () => ({ ok: true, code: 0, log: "added 1 package" }),
  });
  assert.equal(exitZeroUnfound.ok, false);
  assert.equal(exitZeroUnfound.commandOk, true);
  assert.equal(exitZeroUnfound.exitCode, 0);
  assert.equal(exitZeroUnfound.found, false);
});

test("Round 6 Codex P1/P2 & install cleanup: all-failed VS Code extensions stay found=false, single PATH fallback & app-server probe work, extension loginCmd uses resolved binary, cleanupOnly verifies state", async (t) => {
  const { EventEmitter } = require("node:events");
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const http = require("node:http");
  const { planCliLogin, cleanupHarnessInstall } = require("../lib/harnesses");
  const { createAppServer } = require("../lib/http");
  const { createRelay } = require("../lib/relay");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-codex-r6-"));
  const closers = [];
  t.after(async () => {
    for (const fn of closers.reverse()) { try { await fn(); } catch (_) {} }
    fs.rmSync(root, { recursive: true, force: true });
  });

  const homeFail = path.join(root, "home-all-fail");
  const deadExt = path.join(homeFail, ".vscode", "extensions", "openai.chatgpt-26.1000.1-win32-x64", "bin", "windows-x86_64", "codex.exe");
  fs.mkdirSync(path.dirname(deadExt), { recursive: true });
  fs.writeFileSync(deadExt, "");

  const alwaysFailSpawn = (cmd) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => true;
    queueMicrotask(() => {
      if (cmd === "where.exe") { child.emit("close", 1); return; }
      child.stderr.emit("data", Buffer.from("cannot execute\n"));
      child.emit("close", 1);
    });
    return child;
  };

  // 1. P1-B: Only VS Code extensions exist and ALL fail --version -> found MUST be false in BOTH resolver and scanner,
  // and installHarness exiting 0 MUST return ok: false!
  const deadResolver = createAsyncCliResolver({
    platform: "win32", arch: "x64", env: { PATH: "", USERPROFILE: homeFail }, knownCodexPaths: [], readLoginStatus: false, spawn: alwaysFailSpawn,
  });
  t.after(() => deadResolver.close());
  const deadResolved = await deadResolver.resolveCodexAsync();
  assert.equal(deadResolved.found, false);
  assert.equal(deadResolved.nativeExe, null);
  assert.deepEqual(deadResolved.probeDiagnostics?.failedCandidates, [deadExt]);

  const deadScanner = createHarnessScanner({
    spawn: alwaysFailSpawn, platform: "win32", arch: "x64", env: { PATH: "", PATHEXT: ".CMD;.EXE", USERPROFILE: homeFail }, readLocalAuth: false,
    catalog: [{ id: "codex", name: "Codex", provider: "OpenAI", protocol: "codex", bins: ["codex"], knownPaths: [], args: [], loginCmd: "codex login", install: { kind: "npm", package: "@openai/codex" } }],
  });
  t.after(() => deadScanner.close());
  const deadRows = await deadScanner.scanHarnessesAsync(true);
  assert.equal(deadRows[0].found, false);
  assert.equal(deadRows[0].command, null);
  assert.deepEqual(deadRows[0].probeDiagnostics?.failedCandidates, [deadExt]);
  const failedInstall = await installHarness("codex", {
    scanner: deadScanner,
    now: () => 0,
    runChild: async () => ({ ok: true, code: 0, log: "npm exited 0" }),
  });
  assert.equal(failedInstall.ok, false);
  assert.equal(failedInstall.commandOk, true);
  assert.equal(failedInstall.found, false);

  // 2. P2-A (single PATH fallback): broken knownPaths codex.cmd + exactly ONE working standalone CLI on PATH (fromWhere.length === 1)
  const brokenKnown = path.join(root, "known", "codex.cmd");
  const singlePathCli = path.join(root, "single-path", "codex.cmd");
  for (const f of [brokenKnown, singlePathCli]) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, ""); }
  const singlePathResolver = createAsyncCliResolver({
    platform: "win32", arch: "x64", env: { PATH: path.dirname(singlePathCli) }, knownCodexPaths: [brokenKnown], readLoginStatus: false,
    spawn: (cmd, args) => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => true;
      queueMicrotask(() => {
        if (cmd === "where.exe") { child.stdout.emit("data", Buffer.from(singlePathCli + "\r\n")); child.emit("close", 0); return; }
        if (String(cmd).toLowerCase() === brokenKnown.toLowerCase()) { child.emit("close", 1); return; }
        if (args.includes("--version")) child.stdout.emit("data", Buffer.from("codex-cli 0.170.0\n"));
        else child.stdout.emit("data", Buffer.from("app-server help ok\n"));
        child.emit("close", 0);
      });
      return child;
    },
  });
  t.after(() => singlePathResolver.close());
  const singleResolved = await singlePathResolver.resolveCodexAsync();
  assert.equal(singleResolved.found, true);
  assert.equal(singleResolved.spawnCommand, singlePathCli);
  assert.equal(singleResolved.versionText, "codex-cli 0.170.0");

  // 3. P2-A (app-server --help fallback + extension loginCmd with space path):
  // Primary prints --version OK but FAILS `app-server --help`; VS Code extension under a path with spaces passes both!
  const homeSpace = path.join(root, "User Name");
  const extGood = path.join(homeSpace, ".vscode", "extensions", "openai.chatgpt-26.1050.1-win32-x64", "bin", "windows-x86_64", "codex.exe");
  const noAppServerCmd = path.join(root, "bad-appserver", "codex.cmd");
  for (const f of [extGood, noAppServerCmd]) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, ""); }
  const appServerFallbackSpawn = (cmd, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => true;
    queueMicrotask(() => {
      if (cmd === "where.exe") { child.stdout.emit("data", Buffer.from(noAppServerCmd + "\r\n")); child.emit("close", 0); return; }
      if (String(cmd).toLowerCase() === noAppServerCmd.toLowerCase()) {
        if (args[0] === "--version") { child.stdout.emit("data", Buffer.from("codex-cli 0.1.0\n")); child.emit("close", 0); return; }
        child.stderr.emit("data", Buffer.from("unknown subcommand app-server\n"));
        child.emit("close", 2);
        return;
      }
      if (String(cmd).toLowerCase() === extGood.toLowerCase()) {
        if (args[0] === "--version") child.stdout.emit("data", Buffer.from("codex-cli 0.180.0\n"));
        else child.stdout.emit("data", Buffer.from("Usage: codex app-server\n"));
        child.emit("close", 0);
        return;
      }
      child.emit("close", 1);
    });
    return child;
  };
  const protoResolver = createAsyncCliResolver({
    platform: "win32", arch: "x64", env: { PATH: path.dirname(noAppServerCmd), USERPROFILE: homeSpace }, knownCodexPaths: [noAppServerCmd], readLoginStatus: false, spawn: appServerFallbackSpawn,
  });
  t.after(() => protoResolver.close());
  const protoResolved = await protoResolver.resolveCodexAsync();
  assert.equal(protoResolved.found, true);
  assert.equal(protoResolved.spawnCommand, extGood);
  assert.equal(protoResolved.versionText, "codex-cli 0.180.0");

  const protoScanner = createHarnessScanner({
    spawn: appServerFallbackSpawn, platform: "win32", arch: "x64", env: { PATH: path.dirname(noAppServerCmd), PATHEXT: ".CMD;.EXE", USERPROFILE: homeSpace }, readLocalAuth: false,
    catalog: [{ id: "codex", name: "Codex", provider: "OpenAI", protocol: "codex", bins: ["codex"], knownPaths: [noAppServerCmd], args: [], loginCmd: "codex login", install: { kind: "npm", package: "@openai/codex" } }],
  });
  t.after(() => protoScanner.close());
  const protoRows = await protoScanner.scanHarnessesAsync(true);
  assert.equal(protoRows[0].found, true);
  assert.equal(protoRows[0].command, extGood);
  assert.equal(protoRows[0].versionText, "codex-cli 0.180.0");
  // Login command must target the resolved extension binary rather than bare `codex login`!
  assert.equal(publicHarness(protoRows[0]).loginCmd, `& "${extGood}" login`);
  assert.equal(planCliLogin({ id: "codex", loginCmd: "codex login" }, protoRows[0]).loginCmd, `& "${extGood}" login`);

  // 4. P2-H: cleanupOnly:true verifies unknown agent (404), no pending cleanup (409), and real pending cleanup completion!
  const cleanDir = path.join(root, "clean-http");
  fs.mkdirSync(cleanDir, { recursive: true });
  const relay = createRelay({
    dataDir: cleanDir, resolveEngines: () => [], artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    skillRoots: [], mcpSources: [], integrationEnv: {}, nativeHistory: { home: path.join(cleanDir, "empty"), env: {}, roots: {} },
    harnessScanner: { peek: () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), scanHarnessesAsync: async () => [], async close() {} },
  });
  const server = createAppServer({ relay, publicDir: cleanDir, port: 0, noModelCalls: true });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(async () => {
    await server.closeRemoteControl?.();
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await relay.close();
  });
  const port = server.address().port;
  const postJson = (p, body) => new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port, agent: false, method: "POST", path: p,
      headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, Connection: "close", "Content-Type": "application/json" },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
  // Unknown agent -> 404
  const unknownRes = await postJson("/api/harnesses/nonexistent-cli/install", { cleanupOnly: true });
  assert.equal(unknownRes.status, 404);
  // Known agent with NO pending cleanup -> 409 (must NOT return 200 cleaned:true!)
  const idleRes = await postJson("/api/harnesses/codex/install", { cleanupOnly: true });
  assert.equal(idleRes.status, 409);

  // Real pending cleanup from an install whose cleanup wasn't verified yet -> cleanupHarnessInstall runs retryCleanup!
  let retries = 0;
  const uncleaned = await installHarness("codex", {
    scanner: deadScanner,
    now: () => 0,
    runChild: async () => ({
      ok: false, code: null, log: "timed out",
      cleanup: { verified: false, remaining: [1234] },
      retryCleanup: async () => { retries += 1; return { verified: retries >= 2, remaining: retries >= 2 ? [] : [1234] }; },
    }),
  });
  assert.equal(uncleaned.needsCleanup, true);
  // First cleanup retry still unverified -> needsCleanup:true, cleaned:false
  const firstClean = await cleanupHarnessInstall("codex");
  assert.equal(firstClean.cleaned, false);
  assert.equal(firstClean.needsCleanup, true);
  // Second cleanup retry verified -> cleaned:true, retryInstallRequired:true
  const secondClean = await cleanupHarnessInstall("codex");
  assert.equal(secondClean.cleaned, true);
  assert.equal(secondClean.needsCleanup, false);
  assert.equal(secondClean.retryInstallRequired, true);
});

test("Windows Codex Desktop app binary (WindowsApps + config.toml CODEX_CLI_PATH) is discovered and preferred over older VS Code extension", async (t) => {
  const { discoverWindowsCodexAppPaths, discoverCodexFallbackPaths } = require("../../probes/lib/resolve-cli");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-codex-desktop-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, "home");
  const pf = path.join(root, "ProgramFiles");
  const desktopBin = path.join(pf, "WindowsApps", "OpenAI.Codex_26.1120.6357.0_x64__2p2nqsd0c76g0", "app", "resources", "codex.exe");
  const oldVsCodeBin = path.join(homeDir, ".vscode", "extensions", "openai.chatgpt-26.1002.51308-win32-x64", "bin", "windows-x86_64", "codex.exe");
  for (const file of [desktopBin, oldVsCodeBin]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "");
  }

  // Isolated env without ProgramFiles must not leak host WindowsApps.
  assert.deepEqual(discoverWindowsCodexAppPaths({ env: { PATH: "" }, platform: "win32", arch: "x64" }), []);
  assert.deepEqual(discoverWindowsCodexAppPaths({ env: { ProgramFiles: pf }, platform: "win32", arch: "x64" }), [desktopBin]);
  // Newer Desktop (26.1120) must precede older VS Code extension (26.1002).
  assert.deepEqual(discoverCodexFallbackPaths({ homeDir, env: { ProgramFiles: pf }, platform: "win32", arch: "x64" }), [desktopBin, oldVsCodeBin]);

  // Also discovers CODEX_CLI_PATH from ~/.codex/config.toml even if WindowsApps cannot be enumerated.
  const cfgPath = path.join(homeDir, ".codex", "config.toml");
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, `CODEX_CLI_PATH = '${desktopBin}'\n`);
  assert.deepEqual(discoverWindowsCodexAppPaths({ homeDir, windowsAppsDir: null, platform: "win32", arch: "x64" }), [desktopBin]);

  const fakeSpawn = (cmd, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => true;
    queueMicrotask(() => {
      if (cmd === "where.exe") { child.emit("close", 1); return; }
      if (String(cmd).toLowerCase() === desktopBin.toLowerCase()) {
        child.stdout.emit("data", Buffer.from(args.includes("--version") ? "codex-cli 0.171.0-alpha.13.2\n" : "Usage: codex\n"));
        child.emit("close", 0);
        return;
      }
      child.stdout.emit("data", Buffer.from(args.includes("--version") ? "codex-cli 0.162.0-alpha.2\n" : "Usage: codex\n"));
      child.emit("close", 0);
    });
    return child;
  };
  const resolver = createAsyncCliResolver({
    platform: "win32", arch: "x64", env: { PATH: "", ProgramFiles: pf, USERPROFILE: homeDir },
    knownCodexPaths: [], readLoginStatus: false, spawn: fakeSpawn,
  });
  t.after(() => resolver.close());
  const resolved = await resolver.resolveCodexAsync();
  assert.equal(resolved.found, true);
  assert.equal(resolved.spawnCommand, desktopBin);
  assert.equal(resolved.versionText, "codex-cli 0.171.0-alpha.13.2");

  const scanner = createHarnessScanner({
    spawn: fakeSpawn, platform: "win32", arch: "x64", env: { PATH: "", ProgramFiles: pf, USERPROFILE: homeDir },
    readLocalAuth: false, catalog: [{ ...catalogEntry("codex"), knownPaths: [], bins: [] }],
  });
  t.after(() => scanner.close());
  const rows = await scanner.scanHarnessesAsync(true);
  assert.equal(rows[0].found, true);
  assert.equal(rows[0].command, desktopBin);
  assert.equal(rows[0].versionText, "codex-cli 0.171.0-alpha.13.2");
});
