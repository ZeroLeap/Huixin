"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { tmpDir, writeJson } = require("./helpers");
const { verifyBatch } = require("../lib/verify-batch");
const { createBatch, loadBatch, saveBatch } = require("../lib/batch");
const { CallLedger } = require("../lib/ledger");
const { LIVE_LIMITS, PROJECT_ROOT } = require("../lib/constants");
const { REQUIRED_ENGINE_PROBES } = require("../lib/probe-spec");

test("empty directory is not a passing batch (old verify exited 0)", () => {
  const dir = tmpDir("empty");
  const report = verifyBatch(dir);
  assert.equal(report.passed, false);
  assert.notEqual(report.exitCode, 0);
  assert.match(report.errors.join(" "), /batch.json missing/);
});

test("verify-results CLI refuses latest fallback and exits non-zero", () => {
  const r = spawnSync(process.execPath, [path.join(PROJECT_ROOT, "probes", "verify-results.js")], {
    encoding: "utf8",
    windowsHide: true,
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr || "", /batch-dir/);
});

test("one delta plus all-PASS summary still fails verifyBatch", () => {
  const batch = createBatch("false-pass");
  for (const engine of ["codex", "grok"]) {
    const runDir = batch.manifest.runs[engine];
    const native = `${engine}-n`;
    const events = engine === "codex"
      ? [{ type: "notification", method: "item/agentMessage/delta", params: { itemId: "i", delta: "hi", threadId: native, turnId: "u" } }]
      : [{ type: "notification", method: "session/update", params: { sessionId: native, update: { sessionUpdate: "agent_message_chunk", content: { text: "hi" } } } }];
    fs.writeFileSync(path.join(runDir, "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
    const probes = {};
    for (const id of REQUIRED_ENGINE_PROBES) probes[id] = { status: "PASS" };
    writeJson(path.join(runDir, "summary.json"), {
      probes,
      overall: "PASS",
      nativeThreadId: engine === "codex" ? native : undefined,
      nativeSessionId: engine === "grok" ? native : undefined,
      historyNonceRecalled: true,
      bReadEvidence: true,
    });
  }
  writeJson(path.join(batch.manifest.runs.handoff, "summary.json"), {
    bReadEvidence: true,
    treeDiff: { changed: false },
    fileMarker: "x",
    fileChallenge: "y",
    bText: "VERDICT: MATCH",
  });
  writeJson(path.join(batch.manifest.runs.handoff, "handoff-result.json"), { status: "PASS" });
  const report = verifyBatch(batch.batchDir);
  assert.equal(report.passed, false);
  assert.notEqual(report.exitCode, 0);
});

test("summary PASS without events is rejected", () => {
  const batch = createBatch("test");
  const runDir = batch.manifest.runs.codex;
  const probes = {};
  for (const id of REQUIRED_ENGINE_PROBES) probes[id] = { status: "PASS", note: "claimed" };
  writeJson(path.join(runDir, "summary.json"), {
    probes,
    overall: "PASS",
    nativeThreadId: "thr_test",
    historyNonceRecalled: true,
  });
  const report = verifyBatch(batch.batchDir);
  assert.equal(report.passed, false);
  const stream = report.engines.codex.items.find((i) => i.id === "stream");
  assert.equal(stream.status, "FAIL");
});

test("batch ids are unique and workspaces isolated", () => {
  const a = createBatch("t");
  const b = createBatch("t");
  assert.notEqual(a.batchId, b.batchId);
  assert.notEqual(a.manifest.workspaces.codex, b.manifest.workspaces.codex);
  assert.notEqual(a.manifest.workspaces.codex, a.manifest.workspaces.grok);
  assert.ok(fs.existsSync(path.join(a.manifest.workspaces.codex, "SOURCE.txt")));
});

test("ledger records intent before complete and refuses mutating retry when unknown", () => {
  const ledger = new CallLedger(LIVE_LIMITS);
  const intent = ledger.intend({ engine: "codex", op: "write", mutating: true, label: "w" });
  assert.equal(intent.status, "intended");
  ledger.complete(intent, { status: "PENDING_VERIFY" });
  assert.throws(() => ledger.intend({ engine: "codex", op: "write2", mutating: true }), /unconfirmed/);
});

test("ledger persists attempted count after simulated crash snapshot", () => {
  const ledger = new CallLedger(LIVE_LIMITS);
  ledger.intend({ engine: "codex", op: "a", mutating: false });
  ledger.intend({ engine: "grok", op: "b", mutating: false });
  const restored = CallLedger.fromSnapshot(LIVE_LIMITS, ledger.snapshot());
  assert.equal(restored.total(), 2);
});
