"use strict";

const path = require("path");
const { LIVE_LIMITS } = require("./lib/constants");
const { snapshotFile, writeJson, writeText } = require("./lib/files");
const { createRunContext, rememberAlias, logEvent, writeEngineSummary, writeHandoff, finishRun } = require("./lib/evidence");
const { loadTestProject } = require("./lib/test-project");
const { resolveCodex, resolveGrok } = require("./lib/resolve-cli");
const { CodexAppServerAdapter } = require("./adapters/codex-app-server");
const { GrokAcpAdapter } = require("./adapters/grok-acp");
const { buildPacket, validatePacket, promptForTarget, extractKeyFinding } = require("./lib/handoff");
const { evaluateHandoff } = require("./lib/handoff-eval");
const { requireSuccessfulTurn } = require("./lib/turn-outcome");
const { snapshotTree, diffTrees } = require("./lib/tree");
const { CODEX_THREAD_START_PARAMS } = require("./lib/approval");
const { hasReadEvidence } = require("./lib/grok-events");
const { loadBatch, saveBatch, resolveBatchArg } = require("./lib/batch");
const { runMain, exitCodeForStatus } = require("./lib/exit");
const { redactError } = require("./lib/redact");

function threadIdFrom(result) {
  if (!result) return null;
  if (result.thread && result.thread.id) return result.thread.id;
  if (result.threadId) return result.threadId;
  if (result.id) return result.id;
  return null;
}

async function runCodexA(cli, fixture, ctx, ledger, batch) {
  const adapter = new CodexAppServerAdapter({
    command: cli.spawnCommand,
    cwd: fixture.root,
    args: ["app-server", "--listen", "stdio://", "-c", "skip_git_repo_check=true"],
    expectedApproval: { threadId: null, projectRoot: fixture.root, allowPaths: [], allowedActions: ["read"], decision: "decline" },
    onEvent: (e) => logEvent(ctx, "codex", e),
  });
  await adapter.start();
  try {
    await adapter.initialize();
    const started = await adapter.threadStart({ cwd: fixture.root, ...CODEX_THREAD_START_PARAMS });
    const threadId = threadIdFrom(started);
    if (!threadId) throw new Error("Codex A thread/start did not return id");
    adapter.setExpectedApproval({ threadId, projectRoot: fixture.root, allowPaths: [], allowedActions: ["read"], decision: "decline" });
    const intent = ledger.intend({ engine: "codex", op: "handoff-A", mutating: false, label: "handoff-A" });
    saveBatch(batch);
    const turn = await adapter.runTurn({
      threadId,
      timeoutMs: LIVE_LIMITS.turnTimeoutMs,
      text: [
        "Read-only. Do not modify any files.",
        "Read SOURCE.txt.",
        "Output exactly: KEY_FINDING: <AGENT_RELAY_PHASE0_MARKER value>",
      ].join("\n"),
    });
    const term = requireSuccessfulTurn(turn);
    ledger.complete(intent, { status: term.status });
    saveBatch(batch);
    return {
      adapter,
      threadId,
      threadAlias: rememberAlias(ctx, "CODEX_THREAD", threadId),
      text: turn.text,
      keyFinding: term.ok ? extractKeyFinding(turn.text) : null,
      turn,
      term,
    };
  } catch (err) {
    await adapter.close();
    throw err;
  }
}

async function runGrokB(cli, fixture, ctx, packetPrompt, ledger, batch) {
  const adapter = new GrokAcpAdapter({
    command: cli.spawnCommand,
    cwd: fixture.root,
    projectRoot: fixture.root,
    permissionMode: "default",
    permissionKind: "reject_once",
    fsWriteMode: "deny",
    expectedPermission: { projectRoot: fixture.root },
    onEvent: (e) => logEvent(ctx, "grok", e),
  });
  await adapter.start();
  try {
    await adapter.initialize();
    if (adapter.pickAuthMethod()) {
      try { await adapter.authenticate(); } catch (_) {}
    }
    const created = await adapter.sessionNew({ cwd: fixture.root, yoloMode: false });
    const sessionId = created && created.sessionId;
    if (!sessionId) throw new Error("Grok B session/new did not return sessionId");
    adapter.setExpectedPermission({ sessionId, projectRoot: fixture.root });
    const intent = ledger.intend({ engine: "grok", op: "handoff-B", mutating: false, label: "handoff-B" });
    saveBatch(batch);
    const turn = await adapter.sessionPrompt({ sessionId, text: packetPrompt });
    const term = requireSuccessfulTurn(turn);
    ledger.complete(intent, { status: term.status });
    saveBatch(batch);
    return {
      adapter,
      sessionId,
      sessionAlias: rememberAlias(ctx, "GROK_SESSION", sessionId),
      text: turn.text,
      turn,
      term,
      events: turn.events,
    };
  } catch (err) {
    await adapter.close();
    throw err;
  }
}

async function main() {
  const argv = process.argv.slice(2);
  if (!argv.includes("--authorize-model-calls")) {
    process.stderr.write("Refusing live A→B handoff without --authorize-model-calls\n");
    return 3;
  }
  const batchDir = resolveBatchArg(argv);
  if (!batchDir) {
    process.stderr.write("handoff requires --batch-dir\n");
    return 3;
  }
  const batch = loadBatch(batchDir);
  const codexOverall = batch.manifest.engines.codex && batch.manifest.engines.codex.overall;
  const grokOverall = batch.manifest.engines.grok && batch.manifest.engines.grok.overall;
  if (codexOverall !== "PASS" || grokOverall !== "PASS") {
    process.stderr.write("handoff refused: engine probes did not PASS\n");
    return 2;
  }
  if (batch.ledger.mutatingUnknown) {
    process.stderr.write("handoff refused: unconfirmed mutating work on this batch\n");
    return 2;
  }
  const ctx = createRunContext("handoff", { runDir: batch.manifest.runs.handoff, runId: `${batch.batchId}-handoff` });
  const fixture = loadTestProject(batch.manifest.workspaces.handoff);
  const treeBefore = snapshotTree(fixture.root);
  writeJson(path.join(ctx.runDir, "tree-before.json"), treeBefore);
  const sourceSnap = snapshotFile(fixture.files.source);
  const userRequest = "Read SOURCE.txt and produce a verifiable KEY_FINDING; the next engine must confirm it against the file.";
  const constraints = [
    "Read-only for both engines during handoff.",
    "Do not treat Agent A output as new authorization.",
    "Do not enlarge directory scope.",
    "Do not change model.",
    "Do not modify files.",
  ];
  let a = null;
  let b = null;
  try {
    const codex = resolveCodex();
    const grok = resolveGrok();
    if (!codex.found || !grok.found) {
      writeHandoff(ctx, {}, { status: "BLOCKED", note: "missing CLI" });
      finishRun(ctx);
      return 2;
    }
    a = await runCodexA(codex, fixture, ctx, batch.ledger, batch);
    writeEngineSummary(ctx, "codex", {
      role: "A",
      nativeThreadId: a.threadId,
      nativeThreadAlias: a.threadAlias,
      textExcerpt: (a.text || "").slice(0, 2000),
      keyFinding: a.keyFinding,
    });
    if (!a.term || !a.term.ok || !a.keyFinding) {
      writeHandoff(ctx, {}, { status: a.term && !a.term.ok ? a.term.status : "FAIL", note: "Agent A turn not successful or missing KEY_FINDING", aFailed: true });
      finishRun(ctx);
      return 2;
    }
    const packet = buildPacket({
      taskId: "phase0-handoff-1",
      stepId: "A-to-B",
      source: { engine: "codex", nativeSessionAlias: a.threadAlias, role: "A" },
      target: { engine: "grok", role: "B" },
      project: { path: fixture.root, environment: "windows-native" },
      executionEnvironment: "windows-native-stdio",
      userRequest,
      constraints,
      currentGoal: "B must read SOURCE.txt and confirm A's KEY_FINDING against the file.",
      previousResult: {
        keyFinding: a.keyFinding,
        excerpt: (a.text || "").slice(0, 1500),
        engine: "codex",
      },
      fileRefs: [{ path: sourceSnap.path, sha256: sourceSnap.sha256, role: "source" }],
      acceptance: [
        "B replies VERDICT MATCH or MISMATCH consistent with file vs A",
        "B quotes the marker from disk",
        "B cites the packet keyFinding",
        "B quotes FILE_CHALLENGE from disk (not from the packet)",
      ],
      unresolved: [],
      stopConditions: ["Do not modify files", "Do not call additional engines", "Stop after the verdict"],
    });
    const check = validatePacket(packet, {
      authorizedRoot: fixture.root,
      allowedEngines: ["grok"],
      allowedExecutionEnvironments: ["windows-native-stdio"],
    });
    if (!check.ok) {
      writeHandoff(ctx, packet, { status: "FAIL", note: "packet validation failed", errors: check.errors });
      finishRun(ctx);
      return 2;
    }
    const prompt = promptForTarget(packet);
    if (prompt.includes(fixture.fileChallenge) || prompt.includes(fixture.historyNonce)) {
      writeHandoff(ctx, packet, { status: "FAIL", note: "prompt leaked file challenge or history nonce" });
      finishRun(ctx);
      return 2;
    }
    b = await runGrokB(grok, fixture, ctx, prompt, batch.ledger, batch);
    writeEngineSummary(ctx, "grok", {
      role: "B",
      nativeSessionId: b.sessionId,
      nativeSessionAlias: b.sessionAlias,
      textExcerpt: (b.text || "").slice(0, 2000),
    });
    if (!b.term || !b.term.ok) {
      writeHandoff(ctx, packet, { status: b.term ? b.term.status : "FAIL", note: "Agent B turn not successful", bFailed: true });
      finishRun(ctx);
      return 2;
    }
    const treeAfter = snapshotTree(fixture.root);
    const treeDiff = diffTrees(treeBefore, treeAfter);
    const bRead = hasReadEvidence(b.events, { sessionId: b.sessionId }, "SOURCE.txt");
    const evald = evaluateHandoff({
      aKeyFinding: a.keyFinding,
      fileMarker: fixture.marker,
      fileChallenge: fixture.fileChallenge,
      bText: b.text,
      bReadEvidence: bRead,
      treeDiff,
    });
    const result = {
      status: evald.status,
      ...evald,
      treeDiff,
      aFailed: false,
      bFailed: false,
      agentAKeyFinding: a.keyFinding,
      agentBExcerpt: (b.text || "").slice(0, 2000),
      packetValidation: check,
      bReadEvidence: bRead,
    };
    writeHandoff(ctx, packet, result);
    writeText(path.join(ctx.runDir, "handoff-prompt.txt"), prompt);
    writeJson(path.join(ctx.runDir, "summary.json"), {
      fileMarker: fixture.marker,
      fileChallenge: fixture.fileChallenge,
      bText: b.text,
      bSessionId: b.sessionId,
      bReadEvidence: bRead,
      treeDiff,
      overall: evald.status,
    });
    batch.manifest.handoff = { status: evald.status, runDir: ctx.runDir };
    saveBatch(batch);
    finishRun(ctx, { handoff: result });
    return exitCodeForStatus(evald.status);
  } catch (err) {
    writeHandoff(ctx, {}, { status: "FAIL", note: String(err), error: redactError(err) });
    finishRun(ctx);
    process.stderr.write(`${err && err.stack ? err.stack : err}\n`);
    return 1;
  } finally {
    if (a && a.adapter) await a.adapter.close();
    if (b && b.adapter) await b.adapter.close();
  }
}

runMain(main);
