"use strict";

const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const { PROBES_ROOT } = require("./lib/constants");
const { createBatch } = require("./lib/batch");

function run(script, extraArgs) {
  const args = [path.join(PROBES_ROOT, script), ...extraArgs];
  process.stdout.write(`\n>>> node ${args.join(" ")}\n`);
  const r = spawnSync(process.execPath, args, { stdio: "inherit", windowsHide: true });
  return r.status == null ? 1 : r.status;
}

function main() {
  const argv = process.argv.slice(2);
  const mode = (argv.find((a) => a.startsWith("--mode=")) || "--mode=env").split("=")[1];
  const authorize = argv.includes("--authorize-model-calls") ? ["--authorize-model-calls"] : [];

  if (mode === "env") {
    process.exitCode = run("env-check.js", []);
    return;
  }
  if (mode === "handshake") {
    process.exitCode = run("env-check.js", ["--handshake"]);
    return;
  }
  if (mode === "offline") {
    const testsDir = path.join(PROBES_ROOT, "tests");
    const files = fs.readdirSync(testsDir)
      .filter((f) => f.endsWith(".test.js"))
      .map((f) => path.join(testsDir, f));
    process.stdout.write(`\n>>> node --test ${files.length} test files\n`);
    const r = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit", windowsHide: true });
    process.exitCode = r.status == null ? 1 : r.status;
    return;
  }
  if (mode === "live") {
    if (!authorize.length) {
      process.stderr.write("live mode requires --authorize-model-calls\n");
      process.exitCode = 3;
      return;
    }
    const hs = run("env-check.js", ["--handshake"]);
    if (hs !== 0) {
      process.stderr.write("handshake/env-check did not pass; not dispatching live probes\n");
      process.exitCode = hs;
      return;
    }
    const batch = createBatch("live");
    process.stdout.write(`batchId=${batch.batchId}\nbatchDir=${batch.batchDir}\n`);
    const batchArg = [`--batch-dir=${batch.batchDir}`];
    const codexCode = run("run-codex-probe.js", [...authorize, ...batchArg]);
    const grokCode = run("run-grok-probe.js", [...authorize, ...batchArg]);
    if (codexCode !== 0 || grokCode !== 0) {
      process.stderr.write("engine probes did not pass; not dispatching handoff\n");
      const verifyCode = run("verify-results.js", batchArg);
      process.exitCode = verifyCode !== 0 ? verifyCode : 2;
      return;
    }
    const handoffCode = run("run-handoff.js", [...authorize, ...batchArg]);
    const verifyCode = run("verify-results.js", batchArg);
    process.exitCode = [handoffCode, verifyCode].every((c) => c === 0) ? 0 : 2;
    return;
  }
  process.stderr.write("Usage: node probes/run-all.js --mode=env|handshake|offline|live [--authorize-model-calls]\n");
  process.exitCode = 1;
}

main();
