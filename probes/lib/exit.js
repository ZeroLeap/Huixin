"use strict";

function isGatePass(status) {
  return status === "PASS";
}

function exitCodeForStatus(status) {
  if (status === "PASS") return 0;
  return 2;
}

function exitCodeForOverall(overall) {
  return exitCodeForStatus(overall);
}

async function runMain(fn) {
  try {
    const code = await fn();
    process.exitCode = typeof code === "number" ? code : 1;
  } catch (err) {
    process.stderr.write(`${err && err.stack ? err.stack : String(err)}\n`);
    process.exitCode = 1;
  }
}

async function runWithCleanup(adapter, work) {
  try {
    return await work(adapter);
  } finally {
    if (adapter && typeof adapter.close === "function") {
      const result = await adapter.close();
      if (adapter && typeof adapter.onCleanup === "function") {
        adapter.onCleanup(result);
      }
    }
  }
}

module.exports = {
  isGatePass,
  exitCodeForStatus,
  exitCodeForOverall,
  runMain,
  runWithCleanup,
};
