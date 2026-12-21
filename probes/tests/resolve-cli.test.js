"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { parseCodexVersion, nativeExePaths, pickNewestNativeExe } = require("../lib/resolve-cli");

const OLD_NPM_EXE =
  "C:\\Users\\Fixture\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe";
const NEWER_PATH_EXE = "C:\\Users\\Fixture\\AppData\\Local\\OpenAI\\Codex\\bin\\newer-install\\codex.exe";

test("native exe candidates include PATH hits and drop non-exe / duplicates", () => {
  const known = [OLD_NPM_EXE, OLD_NPM_EXE.replace(/\\/g, "/"), "C:\\Users\\Fixture\\AppData\\Roaming\\npm\\codex.cmd"];
  const fromWhere = [NEWER_PATH_EXE, "C:\\Users\\Fixture\\AppData\\Roaming\\npm\\codex.cmd", OLD_NPM_EXE];
  const paths = nativeExePaths(known, fromWhere);
  assert.equal(paths.includes(OLD_NPM_EXE), true);
  assert.equal(paths.includes(NEWER_PATH_EXE), true);
  assert.equal(paths.some((p) => p.toLowerCase().endsWith(".cmd")), false);
  assert.equal(paths.filter((p) => pathKey(p) === pathKey(OLD_NPM_EXE)).length, 1);
});

test("picks the newer native Codex by numeric --version, not first known npm exe", () => {
  const versions = {
    [OLD_NPM_EXE]: "codex-cli 0.145.0",
    [NEWER_PATH_EXE]: "codex-cli 0.153.0",
  };
  const versionTextOf = (exe) => versions[exe];
  assert.deepEqual(parseCodexVersion("codex-cli 0.153.0"), [0, 153, 0]);
  assert.equal(pickNewestNativeExe([OLD_NPM_EXE, NEWER_PATH_EXE], versionTextOf), NEWER_PATH_EXE);
  assert.equal(pickNewestNativeExe([NEWER_PATH_EXE, OLD_NPM_EXE], versionTextOf), NEWER_PATH_EXE);
  assert.equal(pickNewestNativeExe([OLD_NPM_EXE], versionTextOf), OLD_NPM_EXE);
  assert.equal(pickNewestNativeExe([OLD_NPM_EXE, NEWER_PATH_EXE], () => "not a version"), null);
});

function pathKey(p) {
  return String(p).replace(/\//g, "\\").toLowerCase();
}
