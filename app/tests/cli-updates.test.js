"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { catalogEntry, npmBin, resolveSpawnCommand } = require("../lib/harnesses");
const { planCliUpdate, parseLatestJson } = require("../lib/cli-updates");

test("Windows npm spawn resolves to npm.cmd", () => {
  if (process.platform === "win32") {
    assert.equal(resolveSpawnCommand("npm"), "npm.cmd");
    assert.equal(resolveSpawnCommand("npx"), "npx.cmd");
    assert.equal(npmBin(), "npm.cmd");
  } else {
    assert.equal(resolveSpawnCommand("npm"), "npm");
    assert.equal(npmBin(), "npm");
  }
  assert.equal(resolveSpawnCommand("C:\\\\Users\\\\x\\\\grok.exe"), "C:\\\\Users\\\\x\\\\grok.exe");
});

test("Grok and Claude plan native self-update, not npm install", () => {
  const grok = catalogEntry("grok");
  const claude = catalogEntry("claude");
  assert.equal(grok.selfUpdate, true);
  assert.equal(claude.selfUpdate, true);
  const grokPlan = planCliUpdate(grok, { found: true, command: "C:\\\\Users\\\\x\\\\.grok\\\\bin\\\\grok.exe" });
  assert.equal(grokPlan.command, "C:\\\\Users\\\\x\\\\.grok\\\\bin\\\\grok.exe");
  assert.deepEqual(grokPlan.args, ["update"]);
  const claudePlan = planCliUpdate(claude, { found: true, command: "C:\\\\Users\\\\x\\\\.local\\\\bin\\\\claude.exe" });
  assert.equal(claudePlan.command, "C:\\\\Users\\\\x\\\\.local\\\\bin\\\\claude.exe");
  assert.deepEqual(claudePlan.args, ["update"]);
  const kimi = catalogEntry("kimi");
  assert.equal(kimi.selfUpdate, true);
  const kimiPlan = planCliUpdate(kimi, { found: true, command: "C:\\\\npm\\\\kimi.cmd" });
  assert.equal(kimiPlan.command, "C:\\\\npm\\\\kimi.cmd");
  assert.deepEqual(kimiPlan.args, ["update"]);
});

test("Codex/Gemini npm updates use npm.cmd on Windows", () => {
  const item = catalogEntry("codex");
  const shim = item.knownPaths.find(file => /[\\/]npm[\\/][^\\/]+\.cmd$/i.test(file));
  const plan = planCliUpdate(item, { found: true, command: shim });
  assert.equal(plan.command, npmBin());
  assert.equal(plan.prefix, path.dirname(path.resolve(shim)));
  assert.deepEqual(plan.args, ["install", "-g", "@openai/codex@latest", "--prefix=" + plan.prefix, "--registry=https://registry.npmjs.org"]);
  assert.notEqual(plan.command, "npm");
  assert.equal(planCliUpdate(item, { found: true, command: "C:\\custom\\codex.exe" }).statusCode, 400);
});

test("planCliUpdate rejects missing installs", () => {
  const missing = planCliUpdate(catalogEntry("gemini"), { found: false, command: null });
  assert.equal(missing.statusCode, 400);
  assert.match(missing.error, /未安装/);
});

test("parse grok models output", () => {
  const { parseGrokModels } = require("../lib/native-models");
  const text = "You are logged in with grok.com.\n\nDefault model: grok-4.6\n\nAvailable models:\n  * grok-4.6 (default)\n  - grok-4.5\n";
  const models = parseGrokModels(text);
  assert.equal(models.length, 2);
  assert.equal(models[0].id, "grok-4.6");
  assert.equal(models[0].isDefault, true);
  assert.equal(models[1].id, "grok-4.5");
});

test("agy model list parser", () => {
  const { parseModels, groupAgyModels } = require("../lib/agy-acp-shim");
  const text = "Fetching available models...\ngemini-3.8-flash-high\tGemini 3.8 Flash (High)\ngemini-3.8-flash-low\tGemini 3.8 Flash (Low)\nclaude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)\n";
  const models = parseModels(text);
  assert.equal(models[0].id, "gemini-3.8-flash-high");
  assert.equal(models[1].id, "gemini-3.8-flash-low");
  const grouped = groupAgyModels(models);
  const flash = grouped.find((m) => m.id === "gemini-3.8-flash");
  assert.ok(flash);
  assert.ok(flash.supportedEfforts.some((e) => e.id === "high"));
  assert.ok(flash.supportedEfforts.some((e) => e.id === "low"));
});

test("parse grok update --check --json", () => {
  const log = "{\"currentVersion\":\"1.0.0\",\"latestVersion\":\"1.0.25\",\"updateAvailable\":true,\"installer\":\"internal\",\"channel\":\"stable\",\"autoUpdate\":false,\"error\":null}\n";
  assert.equal(parseLatestJson(log), "1.0.25");
  assert.equal(parseLatestJson("not json"), null);
});

test("parseCliProgress reads percent, bytes, CR, and done", () => {
  const { parseCliProgress, snapshotUpdate } = require("../lib/cli-updates");
  const a = parseCliProgress("Downloading update 12%\n", {});
  assert.equal(a.percent, 12);
  assert.equal(a.phase, "download");
  const b = parseCliProgress("12.3 MB / 24.6 MB\r", a);
  assert.equal(b.percent, 50);
  const c = parseCliProgress("still working...\n", b);
  assert.equal(c.percent, 50);
  assert.match(c.line, /still working/);
  const d = parseCliProgress("Successfully updated from 1.0.0 to 1.0.25\n", c);
  assert.equal(d.percent, 100);
  assert.equal(d.phase, "done");
  const idle = snapshotUpdate("missing");
  assert.equal(idle.running, false);
});
