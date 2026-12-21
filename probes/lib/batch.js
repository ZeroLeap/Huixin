"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { BATCHES_DIR, LIVE_LIMITS } = require("./constants");
const { ensureDir, writeJson } = require("./files");
const { CallLedger } = require("./ledger");
const { bootstrapTestProject } = require("./test-project");

function newBatchId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = [
    d.getFullYear(),
    pad(d.getMonth() + 1),
    pad(d.getDate()),
    "-",
    pad(d.getHours()),
    pad(d.getMinutes()),
    pad(d.getSeconds()),
  ].join("");
  return `${stamp}-${crypto.randomBytes(4).toString("hex")}`;
}

function batchPath(batchId) {
  return path.join(BATCHES_DIR, batchId);
}

function manifestPath(batchDir) {
  return path.join(batchDir, "batch.json");
}

function createBatch(mode) {
  const batchId = newBatchId();
  const batchDir = batchPath(batchId);
  const workspaces = {
    codex: path.join(batchDir, "workspaces", "codex"),
    grok: path.join(batchDir, "workspaces", "grok"),
    handoff: path.join(batchDir, "workspaces", "handoff"),
  };
  const runs = {
    codex: path.join(batchDir, "runs", "codex"),
    grok: path.join(batchDir, "runs", "grok"),
    handoff: path.join(batchDir, "runs", "handoff"),
  };
  ensureDir(batchDir);
  for (const dir of Object.values(workspaces)) ensureDir(dir);
  for (const dir of Object.values(runs)) ensureDir(dir);
  const fixtures = {
    codex: bootstrapTestProject(workspaces.codex),
    grok: bootstrapTestProject(workspaces.grok),
    handoff: bootstrapTestProject(workspaces.handoff),
  };
  const ledger = new CallLedger(LIVE_LIMITS);
  const manifest = {
    batchId,
    mode,
    createdAt: new Date().toISOString(),
    batchDir,
    workspaces,
    runs,
    ledger: ledger.snapshot(),
    engines: {},
    handoff: { status: "NOT_RUN" },
    phaseGate: { passed: false, reason: "NOT_RUN" },
  };
  writeJson(manifestPath(batchDir), manifest);
  return { batchId, batchDir, manifest, ledger, fixtures };
}

function loadBatch(batchDir) {
  const file = manifestPath(batchDir);
  if (!fs.existsSync(file)) {
    const err = new Error(`batch manifest missing: ${file}`);
    err.code = "NO_BATCH";
    throw err;
  }
  const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  const ledger = CallLedger.fromSnapshot(LIVE_LIMITS, manifest.ledger);
  return { batchId: manifest.batchId, batchDir, manifest, ledger };
}

function saveBatch(batch) {
  batch.manifest.ledger = batch.ledger.snapshot();
  writeJson(manifestPath(batch.batchDir), batch.manifest);
}

function resolveBatchArg(argv) {
  const dirFlag = argv.find((a) => a.startsWith("--batch-dir="));
  if (dirFlag) return dirFlag.slice("--batch-dir=".length);
  const idFlag = argv.find((a) => a.startsWith("--batch="));
  if (idFlag) return batchPath(idFlag.slice("--batch=".length));
  const i = argv.indexOf("--batch-dir");
  if (i >= 0 && argv[i + 1]) return argv[i + 1];
  const j = argv.indexOf("--batch");
  if (j >= 0 && argv[j + 1]) return batchPath(argv[j + 1]);
  return null;
}

module.exports = {
  newBatchId,
  batchPath,
  createBatch,
  loadBatch,
  saveBatch,
  resolveBatchArg,
  manifestPath,
};
