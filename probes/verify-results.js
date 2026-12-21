"use strict";

const path = require("path");
const { verifyBatch } = require("./lib/verify-batch");
const { resolveBatchArg } = require("./lib/batch");
const { writeJson } = require("./lib/files");
const { runMain } = require("./lib/exit");

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--offline")) {
    process.stdout.write("Use: node --test probes/tests\n");
    process.stdout.write("verify-results --offline no longer treats a weak packet sample as success.\n");
    return 2;
  }
  const batchDir = resolveBatchArg(argv) || argv.find((a) => !a.startsWith("-"));
  if (!batchDir) {
    process.stderr.write("verify-results requires --batch-dir; refusing to guess latest\n");
    return 2;
  }
  const report = verifyBatch(path.resolve(batchDir));
  writeJson(path.join(path.resolve(batchDir), "verify.json"), report);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return report.exitCode;
}

runMain(main);
