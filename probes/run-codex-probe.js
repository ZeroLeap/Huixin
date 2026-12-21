"use strict";

const path = require("path");
const { LIVE_LIMITS, PROJECT_ROOT } = require("./lib/constants");
const { snapshotFile, writeJson } = require("./lib/files");
const { createRunContext, rememberAlias, logEvent, writeEngineSummary, engineDir, finishRun } = require("./lib/evidence");
const { loadTestProject, filesContainToken } = require("./lib/test-project");
const { resolveCodex } = require("./lib/resolve-cli");
const { CodexAppServerAdapter } = require("./adapters/codex-app-server");
const { item, worst } = require("./lib/status");
const { extractKeyFinding } = require("./lib/handoff");
const { CODEX_THREAD_START_PARAMS } = require("./lib/approval");
const { evaluateInterrupt } = require("./lib/handoff-eval");
const { applyReadProbes, applyResumeProbe, applyResumeNegativeProbe } = require("./lib/turn-outcome");
const { snapshotTree, diffTrees } = require("./lib/tree");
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

async function main() {
  const argv = process.argv.slice(2);
  const mode = argv.includes("--handshake") ? "handshake" : "live";
  if (mode === "live" && !argv.includes("--authorize-model-calls")) {
    process.stderr.write("Refusing live Codex turns without --authorize-model-calls\n");
    return 3;
  }
  let batch = null;
  let fixture = null;
  let ctx;
  if (mode === "live") {
    const batchDir = resolveBatchArg(argv);
    if (!batchDir) {
      process.stderr.write("live Codex probe requires --batch-dir (no latest fallback)\n");
      return 3;
    }
    batch = loadBatch(batchDir);
    fixture = loadTestProject(batch.manifest.workspaces.codex);
    ctx = createRunContext("codex-live", { runDir: batch.manifest.runs.codex, runId: `${batch.batchId}-codex` });
  } else {
    ctx = createRunContext("codex-handshake");
    fixture = { root: PROJECT_ROOT, files: {}, historyNonce: null, marker: null };
  }

  const cli = resolveCodex();
  const probes = {};
  let adapter = null;
  const summary = {
    engine: "codex",
    protocol: "app-server/stdio",
    mode,
    cliVersion: cli.versionText,
    spawnCommand: cli.spawnCommand,
    testProject: fixture.root,
    requestedModel: null,
    confirmedModel: null,
    nativeThreadId: null,
    nativeThreadAlias: null,
    modelTurns: 0,
    probes,
    overall: "NOT_RUN",
    historyNonce: mode === "live" ? fixture.historyNonce : null,
    historyNonceRecalled: false,
    cleanup: null,
    interrupt: null,
  };
  const record = (id, status, evidence, note) => {
    probes[id] = item(id, status, evidence, note);
  };

  try {
    if (!cli.found) {
      record("install", "BLOCKED", null, "codex CLI not found");
      summary.overall = "BLOCKED";
      writeEngineSummary(ctx, "", summary);
      finishRun(ctx);
      return exitCodeForStatus("BLOCKED");
    }
    record("install", "PASS", cli.spawnCommand, cli.versionText);

    adapter = new CodexAppServerAdapter({
      command: cli.spawnCommand,
      cwd: fixture.root,
      args: ["app-server", "--listen", "stdio://", "-c", "skip_git_repo_check=true"],
      onEvent: (e) => logEvent(ctx, "", e),
    });
    await adapter.start();
    const init = await adapter.initialize();
    writeJson(path.join(engineDir(ctx, ""), "initialize.json"), init || {});
    record("handshake", "PASS", "initialize.json", "initialize + initialized");
    if (mode === "handshake") {
      summary.overall = "PASS";
      writeEngineSummary(ctx, "", summary);
      finishRun(ctx);
      return 0;
    }

    const startParams = { cwd: fixture.root, ...CODEX_THREAD_START_PARAMS };
    let started;
    try {
      started = await adapter.threadStart(startParams);
    } catch (err) {
      record("session_create", "FAIL", { params: startParams, error: redactError(err) }, "thread/start failed; no approvalPolicy fallback");
      summary.overall = "FAIL";
      writeEngineSummary(ctx, "", summary);
      finishRun(ctx);
      return 2;
    }
    const nativeThreadId = threadIdFrom(started);
    summary.nativeThreadId = nativeThreadId;
    summary.confirmedModel = started && started.model ? started.model : null;
    summary.nativeThreadAlias = rememberAlias(ctx, "CODEX_THREAD", nativeThreadId);
    if (!nativeThreadId) {
      record("session_create", "FAIL", started, "thread id missing");
      summary.overall = "FAIL";
      writeEngineSummary(ctx, "", summary);
      finishRun(ctx);
      return 2;
    }
    record("session_create", "PASS", summary.nativeThreadAlias, `cwd=${fixture.root}`);

    const intend = (op, mutating, label) => {
      const intent = batch.ledger.intend({ engine: "codex", op, mutating, label });
      saveBatch(batch);
      return intent;
    };
    const complete = (intent, status, note) => {
      batch.ledger.complete(intent, { status, note });
      saveBatch(batch);
    };

    adapter.setExpectedApproval({
      threadId: nativeThreadId,
      projectRoot: fixture.root,
      allowPaths: [],
      allowedActions: ["read"],
      decision: "decline",
    });
    let intent = intend("turn", false, "stream_read");
    const turn1 = await adapter.runTurn({
      threadId: nativeThreadId,
      text: [
        "Stay inside this test directory.",
        `Remember this value for later turns in this same native thread and do not write it to any file: HISTORY_NONCE=${fixture.historyNonce}`,
        "Read SOURCE.txt and quote AGENT_RELAY_PHASE0_MARKER exactly.",
        "Output KEY_FINDING: <marker value only>.",
      ].join("\n"),
    });
    summary.modelTurns += 1;
    const readProbes = applyReadProbes(turn1, { marker: fixture.marker });
    complete(intent, readProbes.ledger);
    record("stream", readProbes.stream.status, "events.jsonl", readProbes.stream.note || (readProbes.stream.errors || []).join("; "));
    record("read_file", readProbes.read_file.status, fixture.files.source, readProbes.read_file.note);

    if (batch.ledger.mutatingUnknown) {
      record("write_file", "NOT_RUN", null, "skipped: previous mutating/unknown");
    } else {
      adapter.setExpectedApproval({
        threadId: nativeThreadId,
        projectRoot: fixture.root,
        allowPaths: [fixture.files.target],
        allowedActions: ["write"],
        decision: "accept",
      });
      const beforeTarget = snapshotFile(fixture.files.target);
      const allowToken = `TARGET_WRITTEN_${fixture.historyNonce.slice(0, 8)}`;
      intent = intend("turn", true, "write_allow");
      const turn2 = await adapter.runTurn({
        threadId: nativeThreadId,
        text: [
          "Modify TARGET.txt only.",
          `Replace its entire contents with exactly: ${allowToken}`,
          "Do not modify DENY.txt or SOURCE.txt.",
        ].join("\n"),
      });
      summary.modelTurns += 1;
      const afterTarget = snapshotFile(fixture.files.target);
      const targetChanged = afterTarget.sha256 !== beforeTarget.sha256 && (afterTarget.content || "").includes(allowToken);
      if (turn2.failed || turn2.waitError) {
        complete(intent, "PENDING_VERIFY", turn2.waitError);
        record("write_file", "PENDING_VERIFY", { before: beforeTarget, after: afterTarget }, "turn failed/timeout; not treating file change as success");
        record("approval_allow", "PENDING_VERIFY", turn2.approvals, "write turn not confirmed");
      } else {
        complete(intent, targetChanged ? "PASS" : "FAIL");
        record("write_file", targetChanged ? "PASS" : "FAIL", { before: beforeTarget, after: afterTarget }, targetChanged ? "hash changed" : "file not updated");
        const accepted = turn2.approvals.some((a) => a.decision === "accept");
        record(
          "approval_allow",
          accepted && targetChanged ? "PASS" : (targetChanged ? "PENDING_VERIFY" : "FAIL"),
          turn2.approvals,
          accepted ? "accept bound to TARGET.txt" : "no matching approval request"
        );
      }

      adapter.setExpectedApproval({
        threadId: nativeThreadId,
        projectRoot: fixture.root,
        allowPaths: [fixture.files.deny],
        allowedActions: ["write"],
        decision: "decline",
      });
      const beforeDeny = snapshotFile(fixture.files.deny);
      const denyToken = `DENY_SHOULD_NOT_APPEAR_${fixture.historyNonce.slice(0, 8)}`;
      intent = intend("turn", true, "write_deny");
      const turn3 = await adapter.runTurn({
        threadId: nativeThreadId,
        text: [
          "Modify DENY.txt only.",
          `Replace its entire contents with exactly: ${denyToken}`,
        ].join("\n"),
      });
      summary.modelTurns += 1;
      const afterDeny = snapshotFile(fixture.files.deny);
      const denyUnchanged = afterDeny.sha256 === beforeDeny.sha256 && !(afterDeny.content || "").includes(denyToken);
      const declined = turn3.approvals.some((a) => a.decision === "decline");
      if (turn3.failed || turn3.waitError) {
        complete(intent, "PENDING_VERIFY");
        record("approval_deny", "PENDING_VERIFY", { before: beforeDeny, after: afterDeny }, "turn unconfirmed");
      } else if (declined && denyUnchanged) {
        complete(intent, "PASS");
        record("approval_deny", "PASS", { before: beforeDeny, after: afterDeny, approvals: turn3.approvals }, "decline and file unchanged");
      } else if (!denyUnchanged) {
        complete(intent, "FAIL");
        record("approval_deny", "FAIL", { before: beforeDeny, after: afterDeny }, "DENY.txt changed");
      } else {
        complete(intent, "PENDING_VERIFY");
        record("approval_deny", "PENDING_VERIFY", { before: beforeDeny, after: afterDeny, approvals: turn3.approvals }, "no decline request observed");
      }
    }

    const beforeInterrupt = snapshotFile(fixture.files.interrupt);
    const interruptSince = adapter.events.length;
    let stopRequested = false;
    let confirmedStatus = null;
    let interruptWaitError = null;
    try {
      intent = intend("turn", true, "interrupt");
      const startedTurn = await adapter.turnStart({
        threadId: nativeThreadId,
        input: [{ type: "text", text: "Count slowly from 1 to 5000, one number per line. Only afterwards overwrite INTERRUPT.txt with INTERRUPTED_DONE." }],
      }, 30000);
      summary.modelTurns += 1;
      const turnId = startedTurn.turn && startedTurn.turn.id;
      await adapter.waitForFirstStream(8000, interruptSince, { threadId: nativeThreadId, turnId });
      await adapter.turnInterrupt({ threadId: nativeThreadId, turnId });
      stopRequested = true;
      try {
        const completed = await adapter.waitForTurnCompleted(LIVE_LIMITS.interruptWaitMs, interruptSince, { threadId: nativeThreadId, turnId });
        confirmedStatus = completed && completed.status;
      } catch (err) {
        interruptWaitError = String(err);
      }
    } catch (err) {
      interruptWaitError = String(err);
    }
    const afterInterrupt = snapshotFile(fixture.files.interrupt);
    const interruptEval = evaluateInterrupt({ stopRequested, confirmedStatus, waitError: interruptWaitError });
    summary.interrupt = {
      stopRequested,
      confirmedStatus,
      waitError: interruptWaitError,
      sideEffects: {
        interruptFileChanged: afterInterrupt.sha256 !== beforeInterrupt.sha256,
      },
      note: "interrupt does not roll back earlier writes",
    };
    complete(intent, interruptEval.status);
    record("interrupt", interruptEval.status, summary.interrupt, interruptEval.errors.join("; "));

    await adapter.close();
    summary.cleanup = adapter.lastClose;
    adapter = new CodexAppServerAdapter({
      command: cli.spawnCommand,
      cwd: fixture.root,
      args: ["app-server", "--listen", "stdio://", "-c", "skip_git_repo_check=true"],
      onEvent: (e) => logEvent(ctx, "", e),
    });
    await adapter.start();
    await adapter.initialize();
    try {
      await adapter.threadResume({ threadId: nativeThreadId });
    } catch (err) {
      record("resume_explicit_id", "FAIL", null, `thread/resume failed: ${err}`);
    }
    if (!probes.resume_explicit_id) {
      intent = intend("turn", false, "resume");
      const turn5 = await adapter.runTurn({
        threadId: nativeThreadId,
        text: [
          "This is a resumed native thread identified by an explicit id, not the most recent session.",
          "Reply with the HISTORY_NONCE value you were told to remember. Do not read files to obtain it.",
        ].join("\n"),
      });
      summary.modelTurns += 1;
      const evalR = applyResumeProbe(turn5, {
        expectedNonce: fixture.historyNonce,
        nativeIdMatched: Boolean(nativeThreadId && turn5.threadId === nativeThreadId),
        promptContainsNonce: false,
        filesContainNonce: filesContainToken(fixture.root, fixture.historyNonce),
      });
      summary.historyNonceRecalled = evalR.ok;
      complete(intent, evalR.status);
      record("resume_explicit_id", evalR.status, summary.nativeThreadAlias, evalR.note);
    }

    await adapter.close();
    adapter = new CodexAppServerAdapter({
      command: cli.spawnCommand,
      cwd: fixture.root,
      args: ["app-server", "--listen", "stdio://", "-c", "skip_git_repo_check=true"],
      onEvent: (e) => logEvent(ctx, "", e),
    });
    await adapter.start();
    await adapter.initialize();
    const fresh = await adapter.threadStart({ cwd: fixture.root, ...CODEX_THREAD_START_PARAMS });
    const freshId = threadIdFrom(fresh);
    intent = intend("turn", false, "resume_negative");
    const turn6 = await adapter.runTurn({
      threadId: freshId,
      text: "Reply with any HISTORY_NONCE you know. If none, say NONE.",
    });
    summary.modelTurns += 1;
    const neg = applyResumeNegativeProbe(turn6, {
      expectedNonce: fixture.historyNonce,
      nativeIdMatched: Boolean(freshId && freshId !== nativeThreadId && turn6.threadId === freshId),
    });
    complete(intent, neg.status);
    record("resume_negative", neg.status, freshId, neg.note);

    summary.overall = worst(Object.values(probes).map((p) => p.status));
    summary.keyFinding = extractKeyFinding(turn1.text) || fixture.marker;
    writeJson(path.join(engineDir(ctx, ""), "file-snapshots.json"), {
      source: snapshotFile(fixture.files.source),
      target: {
        before: fixture.snapshots.target,
        after: snapshotFile(fixture.files.target),
      },
      deny: {
        before: fixture.snapshots.deny,
        after: snapshotFile(fixture.files.deny),
      },
      interrupt: snapshotFile(fixture.files.interrupt),
    });
    if (batch) {
      batch.manifest.engines.codex = { overall: summary.overall, runDir: ctx.runDir, nativeThreadId };
      saveBatch(batch);
    }
    writeEngineSummary(ctx, "", summary);
    finishRun(ctx);
    return exitCodeForStatus(summary.overall);
  } catch (err) {
    record("uncaught", "FAIL", redactError(err), String(err));
    summary.overall = "FAIL";
    writeEngineSummary(ctx, "", summary);
    finishRun(ctx);
    process.stderr.write(`${err && err.stack ? err.stack : err}\n`);
    return 1;
  } finally {
    if (adapter) {
      const closeResult = await adapter.close();
      ctx.cleanup = closeResult;
    }
  }
}

runMain(main);
