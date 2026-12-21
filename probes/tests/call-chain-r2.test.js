"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { tmpDir, writeJson } = require("./helpers");
const { createBatch } = require("../lib/batch");
const { verifyBatch } = require("../lib/verify-batch");
const { CallLedger } = require("../lib/ledger");
const { LIVE_LIMITS, PROJECT_ROOT } = require("../lib/constants");
const { REQUIRED_ENGINE_PROBES } = require("../lib/probe-spec");
const { CodexAppServerAdapter } = require("../adapters/codex-app-server");
const { GrokAcpAdapter } = require("../adapters/grok-acp");
const { matchCodexApproval, indexFileChangeItem } = require("../lib/approval");
const { applyReadProbes, applyResumeNegativeProbe, requireSuccessfulTurn } = require("../lib/turn-outcome");
const { snapshotFile, writeText } = require("../lib/files");
const { snapshotTree } = require("../lib/tree");
const { JsonRpcStdioClient } = require("../lib/jsonrpc-stdio");

function lastJson(adapter) {
  const line = adapter.client.written[adapter.client.written.length - 1];
  return JSON.parse(line);
}

async function initFakeCodex(cwd) {
  const adapter = new CodexAppServerAdapter({ fake: true, cwd, command: "codex" });
  await adapter.start();
  const p = adapter.initialize();
  const req = lastJson(adapter);
  adapter.client.ingestLine(JSON.stringify({ id: req.id, result: { userAgent: "test" } }));
  await p;
  return adapter;
}

test("transport parse -> adapter runTurn assembles AB not AABB, and keeps AA", async () => {
  const cwd = tmpDir("codex-t");
  const adapter = await initFakeCodex(cwd);
  const turnP = adapter.runTurn({ threadId: "t1", text: "hi" });
  const start = lastJson(adapter);
  adapter.client.ingestLine(JSON.stringify({ id: start.id, result: { turn: { id: "u1", status: "inProgress" } } }));
  adapter.client.ingestLine(JSON.stringify({ method: "item/agentMessage/delta", params: { itemId: "i1", delta: "A", threadId: "t1", turnId: "u1" } }));
  adapter.client.ingestLine(JSON.stringify({ method: "item/agentMessage/delta", params: { itemId: "i1", delta: "B", threadId: "t1", turnId: "u1" } }));
  adapter.client.ingestLine(JSON.stringify({ method: "turn/completed", params: { threadId: "t1", turn: { id: "u1", status: "completed" } } }));
  const turn = await turnP;
  assert.equal(turn.text, "AB");
  assert.equal(turn.streamed, true);

  const turn2P = adapter.runTurn({ threadId: "t1", text: "again" });
  const start2 = lastJson(adapter);
  adapter.client.ingestLine(JSON.stringify({ id: start2.id, result: { turn: { id: "u2", status: "inProgress" } } }));
  adapter.client.ingestLine(JSON.stringify({ method: "item/agentMessage/delta", params: { itemId: "i2", delta: "A", threadId: "t1", turnId: "u2" } }));
  adapter.client.ingestLine(JSON.stringify({ method: "item/agentMessage/delta", params: { itemId: "i2", delta: "A", threadId: "t1", turnId: "u2" } }));
  adapter.client.ingestLine(JSON.stringify({ method: "item/agentMessage/delta", params: { itemId: "i2", delta: "hello", threadId: "other", turnId: "zx" } }));
  adapter.client.ingestLine(JSON.stringify({ method: "turn/completed", params: { threadId: "t1", turn: { id: "u2", status: "completed" } } }));
  const turn2 = await turn2P;
  assert.equal(turn2.text, "AA");
  await adapter.close();
});

test("Grok fake transport assembles AB from duplicated rpc_in+notification", async () => {
  const cwd = tmpDir("grok-t");
  const adapter = new GrokAcpAdapter({ fake: true, cwd, projectRoot: cwd, command: "grok" });
  await adapter.start();
  const initP = adapter.initialize();
  const initReq = lastJson(adapter);
  adapter.client.ingestLine(JSON.stringify({ jsonrpc: "2.0", id: initReq.id, result: { protocolVersion: 1, authMethods: [] } }));
  await initP;
  adapter.sessionId = "s1";
  const promptP = adapter.sessionPrompt({ sessionId: "s1", text: "hi" });
  const req = lastJson(adapter);
  adapter.client.ingestLine(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { text: "A" } } } }));
  adapter.client.ingestLine(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { text: "B" } } } }));
  adapter.client.ingestLine(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-other", update: { sessionUpdate: "agent_message_chunk", content: { text: "ZZ" } } } }));
  adapter.client.ingestLine(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } }));
  const turn = await promptP;
  assert.equal(turn.text, "AB");
  assert.equal(turn.failed, false);
  await adapter.close();
});

test("exit(null, SIGTERM) is a confirmed process exit", async () => {
  const client = new JsonRpcStdioClient({ fake: true, command: "x", includeJsonrpc: false });
  client.start();
  const result = await client.close("SIGTERM");
  assert.equal(result.exitSignal, "SIGTERM");
  assert.equal(result.exited, true);
  assert.equal(result.processExitConfirmed, true);
});

test("failed/empty turns cannot PASS read or negative resume", () => {
  const failed = applyReadProbes({ failed: true, streamed: true, text: "MARKER" }, { marker: "MARKER" });
  assert.notEqual(failed.stream.status, "PASS");
  assert.notEqual(failed.read_file.status, "PASS");
  const emptyNeg = applyResumeNegativeProbe({ failed: true, text: "" }, { expectedNonce: "abc", nativeIdMatched: true });
  assert.equal(emptyNeg.status, "FAIL");
  const okNeg = applyResumeNegativeProbe({ result: {}, stopReason: "end_turn", text: "NONE" }, { expectedNonce: "abc", nativeIdMatched: true });
  assert.equal(okNeg.status, "PASS");
});

test("codex approval: correct item passes; other turn, unknown item, mixed path fail", () => {
  const root = tmpDir("appr");
  const target = path.join(root, "TARGET.txt");
  fs.writeFileSync(target, "x");
  const idx = new Map();
  indexFileChangeItem(idx, {
    threadId: "t1",
    turnId: "expected-turn",
    item: { id: "item-ok", type: "fileChange", changes: [{ path: target, kind: { type: "update" }, diff: "" }] },
  }, "item/started");
  const expected = {
    threadId: "t1",
    turnId: "expected-turn",
    projectRoot: root,
    allowPaths: [target],
    allowedActions: ["write"],
    decision: "accept",
  };
  const ok = matchCodexApproval({ threadId: "t1", turnId: "expected-turn", itemId: "item-ok" }, expected, idx);
  assert.equal(ok.ok, true);
  assert.equal(ok.decision, "accept");

  const otherTurn = matchCodexApproval({ threadId: "t1", turnId: "other-turn", itemId: "item-ok" }, expected, idx);
  assert.equal(otherTurn.ok, false);

  const unknown = matchCodexApproval({ threadId: "t1", turnId: "expected-turn", itemId: "nope" }, expected, idx);
  assert.equal(unknown.ok, false);

  const noPath = matchCodexApproval({ threadId: "t1", turnId: "expected-turn", itemId: "item-ok" }, expected, new Map());
  assert.equal(noPath.ok, false);

  idx.set("item-mix", {
    kind: "fileChange",
    paths: [target, path.join(root, "..", "outside.txt")],
    threadId: "t1",
    turnId: "expected-turn",
  });
  const mixed = matchCodexApproval({ threadId: "t1", turnId: "expected-turn", itemId: "item-mix" }, expected, idx);
  assert.equal(mixed.ok, false);
});

test("crash after intend(mutating) restores as unconfirmed and blocks second write", () => {
  const ledger = new CallLedger(LIVE_LIMITS);
  ledger.intend({ engine: "codex", op: "write", mutating: true, label: "w1" });
  const snap = ledger.snapshot();
  assert.equal(snap.intents[0].status, "intended");
  const restored = CallLedger.fromSnapshot(LIVE_LIMITS, snap);
  assert.equal(restored.mutatingUnknown, true);
  assert.throws(() => restored.intend({ engine: "codex", op: "write2", mutating: true }), /unconfirmed/);
});

function fillEngineRun(runDir, workspace, engine, opts) {
  const native = opts.nativeId;
  const nonce = opts.nonce;
  const marker = opts.marker;
  const events = [];
  if (engine === "codex") {
    events.push({ type: "rpc_in", message: { id: 2, result: { thread: { id: native } } } });
    events.push({ type: "notification", method: "thread/started", params: { thread: { id: native } } });
    events.push({ type: "notification", method: "item/agentMessage/delta", params: { itemId: "i1", delta: `KEY_FINDING: ${marker}\n`, threadId: native, turnId: "u1" } });
    events.push({ type: "notification", method: "item/started", params: { threadId: native, turnId: "u2", item: { id: "fc1", type: "fileChange", changes: [{ path: path.join(workspace, "TARGET.txt"), kind: { type: "update" }, diff: "" }] } } });
    events.push({ type: "approval_response", method: "item/fileChange/requestApproval", decision: "accept", params: { threadId: native, turnId: "u2", itemId: "fc1" } });
    events.push({ type: "approval_response", method: "item/fileChange/requestApproval", decision: "decline", params: { threadId: native, turnId: "u3", itemId: "fc2" } });
    events.push({ type: "rpc_out", message: { method: "turn/interrupt", params: { threadId: native, turnId: "u4" } } });
    events.push({ type: "notification", method: "turn/completed", params: { threadId: native, turn: { id: "u4", status: "interrupted" } } });
    events.push({ type: "rpc_out", message: { method: "thread/resume", params: { threadId: native } } });
    events.push({ type: "notification", method: "item/agentMessage/delta", params: { itemId: "i5", delta: `HISTORY ${nonce}`, threadId: native, turnId: "u5" } });
    events.push({ type: "rpc_in", message: { id: 9, result: { thread: { id: native + "-fresh" } } } });
    events.push({ type: "notification", method: "item/agentMessage/delta", params: { itemId: "i6", delta: "NONE", threadId: native + "-fresh", turnId: "u6" } });
  } else {
    events.push({ type: "rpc_in", message: { id: 2, result: { sessionId: native } } });
    events.push({ type: "notification", method: "session/update", params: { sessionId: native, update: { sessionUpdate: "agent_message_chunk", content: { text: `KEY_FINDING: ${marker}\n` } } } });
    events.push({ type: "server_request", method: "fs/read_text_file", params: { sessionId: native, path: path.join(workspace, "SOURCE.txt") } });
    events.push({ type: "permission_response", kind: "allow_once", outcome: { outcome: "selected", optionId: "once" } });
    events.push({ type: "notification", method: "session/update", params: { sessionId: native, update: { sessionUpdate: "tool_call", title: "Edit TARGET.txt", kind: "edit" } } });
    events.push({ type: "permission_response", kind: "reject_once", outcome: { outcome: "selected", optionId: "rej" } });
    events.push({ type: "notification", method: "session/cancel", params: { sessionId: native } });
    events.push({ type: "rpc_in", message: { id: 8, result: { stopReason: "cancelled" } } });
    events.push({ type: "rpc_out", message: { method: "session/load", params: { sessionId: native } } });
    events.push({ type: "notification", method: "session/update", params: { sessionId: native, update: { sessionUpdate: "agent_message_chunk", content: { text: `HISTORY ${nonce}` } } } });
    events.push({ type: "rpc_in", message: { id: 11, result: { sessionId: native + "-fresh" } } });
    events.push({ type: "notification", method: "session/update", params: { sessionId: native + "-fresh", update: { sessionUpdate: "agent_message_chunk", content: { text: "NONE" } } } });
  }
  fs.writeFileSync(path.join(runDir, "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const beforeTarget = { sha256: snapshotFile(path.join(workspace, "TARGET.txt")).sha256 };
  writeText(path.join(workspace, "TARGET.txt"), "TARGET_WRITTEN_ok\n");
  writeJson(path.join(runDir, "file-snapshots.json"), {
    target: { before: beforeTarget, after: snapshotFile(path.join(workspace, "TARGET.txt")) },
    deny: { before: snapshotFile(path.join(workspace, "DENY.txt")), after: snapshotFile(path.join(workspace, "DENY.txt")) },
  });
  const probes = {};
  for (const id of REQUIRED_ENGINE_PROBES) probes[id] = { status: "PASS" };
  writeJson(path.join(runDir, "summary.json"), {
    probes,
    overall: "PASS",
    nativeThreadId: engine === "codex" ? native : undefined,
    nativeSessionId: engine === "grok" ? native : undefined,
    historyNonce: nonce,
    historyNonceRecalled: true,
  });
}

function fillHandoff(batch, marker, challenge) {
  const runDir = batch.manifest.runs.handoff;
  const ws = batch.manifest.workspaces.handoff;
  const source = snapshotFile(path.join(ws, "SOURCE.txt"));
  writeJson(path.join(runDir, "tree-before.json"), snapshotTree(ws));
  writeJson(path.join(runDir, "handoff-packet.json"), {
    taskId: "t",
    stepId: "s",
    source: { engine: "codex" },
    target: { engine: "grok" },
    project: { path: ws, environment: "windows-native" },
    executionEnvironment: "windows-native-stdio",
    userRequest: "u",
    constraints: ["c"],
    currentGoal: "g",
    previousResult: { keyFinding: marker },
    fileRefs: [{ path: source.path, sha256: source.sha256 }],
    acceptance: ["a"],
    unresolved: [],
    stopConditions: ["s"],
  });
  const bText = [
    "VERDICT: MATCH",
    `QUOTED_MARKER: ${marker}`,
    `CITED_KEY_FINDING: ${marker}`,
    `FILE_CHALLENGE: ${challenge}`,
  ].join("\n");
  fs.mkdirSync(path.join(runDir, "codex"), { recursive: true });
  fs.writeFileSync(path.join(runDir, "codex", "events.jsonl"), `${JSON.stringify({ type: "notification", method: "item/agentMessage/delta", params: { delta: `KEY_FINDING: ${marker}`, threadId: "ta", turnId: "u" } })}\n`);
  fs.mkdirSync(path.join(runDir, "grok"), { recursive: true });
  fs.writeFileSync(path.join(runDir, "grok", "events.jsonl"), [
    JSON.stringify({ type: "server_request", method: "fs/read_text_file", params: { sessionId: "sb", path: path.join(ws, "SOURCE.txt") } }),
    JSON.stringify({ type: "notification", method: "session/update", params: { sessionId: "sb", update: { sessionUpdate: "agent_message_chunk", content: { text: bText } } } }),
  ].join("\n") + "\n");
  writeJson(path.join(runDir, "handoff-result.json"), { status: "PASS", agentBExcerpt: bText });
  writeJson(path.join(runDir, "summary.json"), {
    fileMarker: marker,
    fileChallenge: challenge,
    bText,
    bSessionId: "sb",
    bReadEvidence: true,
    treeDiff: { changed: false, added: [], removed: [], modified: [] },
    overall: "PASS",
  });
}

test("complete evidence batch PASSes verify-results; each missing/conflict evidence fails the CLI", () => {
  const batch = createBatch("valid");
  const nonce = "hist-nonce-1";
  for (const engine of ["codex", "grok"]) {
    const ws = batch.manifest.workspaces[engine];
    const source = fs.readFileSync(path.join(ws, "SOURCE.txt"), "utf8");
    const marker = source.match(/AGENT_RELAY_PHASE0_MARKER=(\S+)/)[1];
    fillEngineRun(batch.manifest.runs[engine], ws, engine, { nativeId: `${engine}-id`, nonce, marker });
  }
  const hs = fs.readFileSync(path.join(batch.manifest.workspaces.handoff, "SOURCE.txt"), "utf8");
  fillHandoff(batch, hs.match(/AGENT_RELAY_PHASE0_MARKER=(\S+)/)[1], hs.match(/AGENT_RELAY_PHASE0_FILE_CHALLENGE=(\S+)/)[1]);

  const ok = verifyBatch(batch.batchDir);
  assert.equal(ok.passed, true, JSON.stringify({ engines: ok.engines, handoff: ok.handoff }, null, 2));
  const cliOk = spawnSync(process.execPath, [path.join(PROJECT_ROOT, "probes", "verify-results.js"), `--batch-dir=${batch.batchDir}`], { encoding: "utf8", windowsHide: true });
  assert.equal(cliOk.status, 0);

  function populated() {
    const b2 = createBatch("neg");
    for (const engine of ["codex", "grok"]) {
      const ws = b2.manifest.workspaces[engine];
      const source = fs.readFileSync(path.join(ws, "SOURCE.txt"), "utf8");
      const marker = source.match(/AGENT_RELAY_PHASE0_MARKER=(\S+)/)[1];
      fillEngineRun(b2.manifest.runs[engine], ws, engine, { nativeId: `${engine}-id`, nonce, marker });
    }
    const h2 = fs.readFileSync(path.join(b2.manifest.workspaces.handoff, "SOURCE.txt"), "utf8");
    fillHandoff(b2, h2.match(/AGENT_RELAY_PHASE0_MARKER=(\S+)/)[1], h2.match(/AGENT_RELAY_PHASE0_FILE_CHALLENGE=(\S+)/)[1]);
    return b2;
  }
  const mutators = [
    (b2) => fs.unlinkSync(path.join(b2.manifest.runs.codex, "file-snapshots.json")),
    (b2) => fs.writeFileSync(path.join(b2.manifest.runs.codex, "events.jsonl"), "{not json\n"),
    (b2) => {
      const s = JSON.parse(fs.readFileSync(path.join(b2.manifest.runs.codex, "summary.json"), "utf8"));
      s.nativeThreadId = "wrong-batch-id";
      writeJson(path.join(b2.manifest.runs.codex, "summary.json"), s);
    },
    (b2) => fs.unlinkSync(path.join(b2.manifest.runs.handoff, "tree-before.json")),
    (b2) => writeText(path.join(b2.manifest.workspaces.handoff, "TARGET.txt"), "mutated-by-b"),
    (b2) => fs.writeFileSync(path.join(b2.manifest.runs.handoff, "grok", "events.jsonl"), "\n"),
  ];
  for (const mutate of mutators) {
    const b2 = populated();
    mutate(b2);
    const report = verifyBatch(b2.batchDir);
    assert.equal(report.passed, false);
    const cli = spawnSync(process.execPath, [path.join(PROJECT_ROOT, "probes", "verify-results.js"), `--batch-dir=${b2.batchDir}`], { encoding: "utf8", windowsHide: true });
    assert.notEqual(cli.status, 0);
  }
});
