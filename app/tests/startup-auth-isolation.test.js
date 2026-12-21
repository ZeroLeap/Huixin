"use strict";

// Synthetic discovery guard only: no real process, credential file or model.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const path = require("node:path");
const { createHarnessScanner } = require("../lib/harnesses");
const { createEngineRegistry } = require("../lib/engines");
const { createAsyncCliResolver } = require("../../probes/lib/resolve-cli");

function discoveryFixture(candidates = [path.resolve("synthetic-cli/codex.exe")]) {
  const calls = [], reads = [];
  const authFile = path.resolve("synthetic-cli/auth.json");
  const present = new Set(candidates);
  const fs = {
    existsSync: file => present.has(file),
    promises: {
      async stat(file) { if (!present.has(file)) throw Error("synthetic_file_absent"); return { isFile: () => true }; },
      async readFile(file) {
        reads.push(file);
        assert.equal(file, authFile);
        return '{"api_key":"synthetic_auth_fixture_only"}';
      },
    },
  };
  function spawn(command, args) {
    calls.push({ command, args: [...args] });
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => true;
    queueMicrotask(() => {
      let output = "synthetic help";
      if (command === "where.exe") output = args[0] === "codex" ? candidates.join("\n") : "";
      else if (command === "cmdkey") output = "Target: synthetic-keyring";
      else if (args[0] === "--version") output = `codex-cli ${command === candidates.at(-1) ? "9.2.0" : "1.0.0"}`;
      else if (args[0] === "login") output = "Logged in using synthetic credentials";
      if (output) child.stdout.emit("data", Buffer.from(output));
      child.emit("close", command === "where.exe" && !output ? 1 : 0);
    });
    return child;
  }
  const input = { fs, spawn, platform: "win32", env: { PATH: "" }, knownCodexPaths: candidates, knownGrokPaths: [] };
  const harnessInput = { fs, spawn, platform: "win32", env: { PATH: "" },
    catalog: [{ id: "codex", name: "Synthetic Codex", protocol: "codex", bins: [], knownPaths: [candidates[0]], args: [] }],
    authSpecs: { codex: { files: [authFile], keyring: ["synthetic-keyring"] } },
  };
  return { calls, reads, candidates, input, harnessInput };
}

test("readLocalAuth false keeps real discovery paths but never reads credentials or lists keyrings", async t => {
  const f = discoveryFixture(), scanner = createHarnessScanner({ ...f.harnessInput, readLocalAuth: false });
  t.after(() => scanner.close());
  for (const force of [false, true]) {
    const [row] = await scanner.scanHarnessesAsync(force);
    assert.equal(row.found, true); assert.equal(row.versionText, "codex-cli 9.2.0");
    assert.equal(row.auth.status, "unknown");
  }
  assert.equal((await scanner.readLocalAuthAsync("codex", f.candidates[0])).status, "unknown");
  assert.equal(await scanner.hasWindowsGenericCredAsync("synthetic-keyring", { cmdkeyText: "Target: synthetic-keyring" }), false);
  assert.equal(f.reads.length, 0);
  assert.equal(f.calls.filter(call => call.command === "cmdkey").length, 0);
  assert.equal(f.calls.filter(call => call.args[0] === "--version").length, 2);
});

test("omitting readLocalAuth preserves existing scanner authentication behavior against synthetic files", async t => {
  const f = discoveryFixture(), scanner = createHarnessScanner(f.harnessInput);
  t.after(() => scanner.close());
  const [row] = await scanner.scanHarnessesAsync();
  assert.equal(row.auth.status, "ok"); assert.equal(f.reads.length, 1);
  assert.equal(f.calls.filter(call => call.command === "cmdkey").length, 1);
});

for (const kind of ["single-native", "multiple-native", "command-shim"]) test(`readLoginStatus false skips both Codex resolution branches: ${kind}`, async t => {
  const candidates = kind === "single-native" ? [path.resolve("synthetic-cli/codex.exe")]
    : kind === "multiple-native" ? [path.resolve("synthetic-cli/old-codex.exe"), path.resolve("synthetic-cli/new-codex.exe")]
      : [path.resolve("synthetic-cli/codex.cmd")];
  const f = discoveryFixture(candidates), resolver = createAsyncCliResolver({ ...f.input, readLoginStatus: false });
  t.after(() => resolver.close());
  const found = await resolver.resolveCodexAsync();
  assert.equal(found.found, true); assert.equal(found.spawnCommand, candidates.at(-1));
  assert.equal(found.versionText, "codex-cli 9.2.0");
  assert.equal(found.loginStatus.status, null); assert.equal(found.loginStatus.skipped, true);
  assert.equal(found.loginStatus.reason, "login_status_probe_disabled");
  assert.equal(f.calls.some(call => call.args[0] === "login"), false);
  assert.ok(f.calls.some(call => call.args[0] === "--help"));
  assert.ok(f.calls.some(call => call.args.join(" ") === "app-server --help"));
});

test("omitting readLoginStatus preserves the existing Codex login-status probe", async t => {
  const f = discoveryFixture(), resolver = createAsyncCliResolver(f.input);
  t.after(() => resolver.close());
  const found = await resolver.resolveCodexAsync();
  assert.equal(found.loginStatus.status, 0);
  assert.equal(f.calls.filter(call => call.args.join(" ") === "login status").length, 1);
});

test("registry resolverOptions passes the privacy setting through without fake engine factories", async t => {
  const f = discoveryFixture(), registry = createEngineRegistry({
    getConnections: () => ({}), engineOptions: { resolverOptions: { ...f.input, readLoginStatus: false } },
  });
  t.after(() => registry.closeEngineDiscovery());
  const codex = (await registry.listAsync()).find(row => row.id === "codex");
  assert.equal(codex.found, true); assert.equal(codex.versionText, "codex-cli 9.2.0");
  assert.equal(codex.auth.status, "unknown");
  assert.equal(f.calls.some(call => call.args[0] === "login"), false);
  assert.equal(f.reads.length, 0);
});
