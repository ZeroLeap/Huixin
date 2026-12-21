"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { CATALOG, where, scanHarnesses, syncToConnections, catalogEntry, runChild, planCliLogin, parseCmdkeyHasTarget, inspectAuthBlob, loginHarness } = require("../lib/harnesses");
const { isInteractiveAuthMethod } = require("../lib/engines");

test("catalog covers mainstream harnesses with official installers", () => {
  const ids = CATALOG.map((x) => x.id);
  for (const id of ["codex", "grok", "claude", "kimi", "gemini", "antigravity", "copilot", "qwen", "opencode"]) {
    assert.ok(ids.includes(id), id);
    const row = catalogEntry(id);
    assert.ok(row.protocol === "codex" || row.protocol === "acp");
    assert.ok(row.install && (row.install.kind === "npm" || row.install.kind === "ps1"));
  }
});

test("scanHarnesses returns found flags without throwing", () => {
  const rows = scanHarnesses();
  assert.equal(rows.length, CATALOG.length);
  const codex = rows.find((r) => r.id === "codex");
  assert.equal(typeof codex.found, "boolean");
});

test("where locates node.exe from PATH", () => {
  const hits = where("node");
  assert.ok(hits.some((p) => /node\.exe$/i.test(p)), JSON.stringify(hits.slice(0, 5)));
});

test("syncToConnections writes catalog ids and clears missing commands", () => {
  const { connections, harnesses } = syncToConnections({
    claude: { id: "claude", name: "Claude Code", protocol: "acp", command: "C:\\missing\\claude.exe", enabled: true },
  });
  assert.ok(connections.codex);
  assert.ok(connections.claude);
  const scanned = harnesses.find((h) => h.id === "claude");
  if (!scanned.found) assert.equal(connections.claude.command, null);
});

test("terminal login methods are treated as interactive", () => {
  assert.equal(isInteractiveAuthMethod("login"), true);
  assert.equal(isInteractiveAuthMethod("browser"), true);
  assert.equal(isInteractiveAuthMethod("cached_token"), false);
  assert.equal(isInteractiveAuthMethod("login", {
    initializeResult: { authMethods: [{ id: "login", type: "terminal" }] },
  }), true);
});

test("antigravity uses agy CLI and Google login", () => {
  const row = catalogEntry("antigravity");
  assert.equal(row.protocol, "acp");
  assert.deepEqual(row.bins, ["agy"]);
  assert.equal(row.loginCmd, "agy");
  assert.equal(row.selfUpdate, true);
  const scanned = scanHarnesses(true).find((r) => r.id === "antigravity");
  assert.ok(scanned);
  if (scanned.found) {
    assert.match(String(scanned.command), /agy/i);
    assert.ok(scanned.acpCommand);
    assert.ok(Array.isArray(scanned.acpArgs));
  }
  const plan = planCliLogin(row, { found: true, command: "C:\\\\agy\\\\agy.EXE" });
  assert.equal(plan.command, "C:\\\\agy\\\\agy.EXE");
  assert.equal(plan.loginCmd, "agy");
  const sample = "Currently stored credentials:\n\n    Target: LegacyGeneric:target=gemini:antigravity\n    Type: Generic\n    User: antigravity\n";
  assert.equal(parseCmdkeyHasTarget(sample, "gemini:antigravity"), true);
  assert.equal(parseCmdkeyHasTarget(sample, "missing"), false);
});

test("inspectAuthBlob detects tokens without treating empty files as logged in", () => {
  assert.equal(inspectAuthBlob('{"tokens":{"access_token":"sk-abcdefghijklmnopqrst"}}').ok, true);
  assert.equal(inspectAuthBlob('{"claudeAiOauth":{"accessToken":"atok_abcdefghijk"}}').ok, true);
  assert.equal(inspectAuthBlob("GEMINI_API_KEY=AIzaSyDummyKeyValue\n").ok, true);
  assert.equal(inspectAuthBlob("{}").ok, false);
  assert.equal(inspectAuthBlob("").ok, false);
});

test("loginHarness never opens a terminal window", () => {
  const r = loginHarness("codex");
  assert.equal(r.opened, false);
  assert.equal(typeof r.already, "boolean");
});

test("kimi is ACP with acp args and official npm package", () => {
  const row = catalogEntry("kimi");
  assert.equal(row.protocol, "acp");
  assert.deepEqual(row.args, ["acp"]);
  assert.equal(row.install.package, "@moonshot-ai/kimi-code");
  assert.equal(row.selfUpdate, true);
  const scanned = scanHarnesses(true).find((r) => r.id === "kimi");
  assert.ok(scanned);
  if (scanned.found) assert.match(String(scanned.command), /kimi/i);
});

test("runChild can launch npm even when called as npm not npm.cmd", async () => {
  const r = await runChild("npm", ["-v"], 12000);
  assert.equal(r.ok, true, r.log);
  assert.match(String(r.log), /\d+\.\d+/);
});

test("runChild onChunk receives live stdout", async () => {
  const chunks = [];
  const r = await runChild(process.execPath, ["-e", "process.stdout.write('hello-12%\\n')"], 8000, (c) => chunks.push(c));
  assert.equal(r.ok, true, r.log);
  assert.match(chunks.join(""), /hello-12%/);
});
