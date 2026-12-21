"use strict";

const path = require("path");
const { LIVE_LIMITS, PROJECT_ROOT } = require("./lib/constants");
const { snapshotFile, writeJson } = require("./lib/files");
const { createRunContext, rememberAlias, logEvent, writeEngineSummary, engineDir, finishRun } = require("./lib/evidence");
const { loadTestProject, filesContainToken } = require("./lib/test-project");
const { resolveGrok } = require("./lib/resolve-cli");
const { GrokAcpAdapter } = require("./adapters/grok-acp");
const { item, worst } = require("./lib/status");
const { extractKeyFinding } = require("./lib/handoff");
const { ALLOW_ONCE, REJECT_ONCE } = require("./lib/approval");
const { evaluateInterrupt } = require("./lib/handoff-eval");
const { applyReadProbes, applyResumeProbe, applyResumeNegativeProbe } = require("./lib/turn-outcome");
const { hasReadEvidence } = require("./lib/grok-events");
const { loadBatch, saveBatch, resolveBatchArg } = require("./lib/batch");
const { runMain, exitCodeForStatus } = require("./lib/exit");
const { redactError } = require("./lib/redact");

async function main() {
  const argv = process.argv.slice(2);
  const mode = argv.includes("--handshake") ? "handshake" : "live";
  if (mode === "live" && !argv.includes("--authorize-model-calls")) {
    process.stderr.write("Refusing live Grok turns without --authorize-model-calls\n");
    return 3;
  }
  let batch = null;
  let fixture = null;
  let ctx;
  if (mode === "live") {
    const batchDir = resolveBatchArg(argv);
    if (!batchDir) {
      process.stderr.write("live Grok probe requires --batch-dir (no latest fallback)\n");
      return 3;
    }
    batch = loadBatch(batchDir);
    fixture = loadTestProject(batch.manifest.workspaces.grok);
    ctx = createRunContext("grok-live", { runDir: batch.manifest.runs.grok, runId: `${batch.batchId}-grok` });
  } else {
    ctx = createRunContext("grok-handshake");
    fixture = { root: PROJECT_ROOT, files: {}, historyNonce: null, marker: null };
  }

  const cli = resolveGrok();
  const probes = {};
  let adapter = null;
  const summary = {
    engine: "grok",
    protocol: "acp/stdio",
    mode,
    cliVersion: cli.versionText,
    spawnCommand: cli.spawnCommand,
    testProject: fixture.root,
    requestedModel: null,
    confirmedModel: null,
    nativeSessionId: null,
    nativeSessionAlias: null,
    modelTurns: 0,
    probes,
    overall: "NOT_RUN",
    historyNonce: mode === "live" ? fixture.historyNonce : null,
    historyNonceRecalled: false,
    interrupt: null,
    cleanup: null,
  };
  const record = (id, status, evidence, note) => {
    probes[id] = item(id, status, evidence, note);
  };

  try {
    if (!cli.found) {
      record("install", "BLOCKED", null, "grok CLI not found");
      summary.overall = "BLOCKED";
      writeEngineSummary(ctx, "", summary);
      finishRun(ctx);
      return exitCodeForStatus("BLOCKED");
    }
    record("install", "PASS", cli.spawnCommand, cli.versionText);

    adapter = new GrokAcpAdapter({
      command: cli.spawnCommand,
      cwd: fixture.root,
      projectRoot: fixture.root,
      permissionMode: "default",
      permissionKind: ALLOW_ONCE,
      fsWriteMode: "allow-in-project",
      onEvent: (e) => logEvent(ctx, "", e),
    });
    await adapter.start();
    const init = await adapter.initialize();
    writeJson(path.join(engineDir(ctx, ""), "initialize.json"), init || {});
    try {
      if (adapter.pickAuthMethod()) await adapter.authenticate();
      record("handshake", "PASS", "initialize.json", "initialize/auth");
    } catch (err) {
      record("handshake", "BLOCKED", redactError(err), `authenticate failed: ${err}`);
      summary.overall = "BLOCKED";
      writeEngineSummary(ctx, "", summary);
      finishRun(ctx);
      return exitCodeForStatus("BLOCKED");
    }
    if (mode === "handshake") {
      summary.overall = probes.handshake.status;
      writeEngineSummary(ctx, "", summary);
      finishRun(ctx);
      return exitCodeForStatus(summary.overall);
    }

    const created = await adapter.sessionNew({ cwd: fixture.root, yoloMode: false });
    const sessionId = created && created.sessionId;
    summary.nativeSessionId = sessionId;
    summary.nativeSessionAlias = rememberAlias(ctx, "GROK_SESSION", sessionId);
    if (!sessionId) {
      record("session_create", "FAIL", created, "sessionId missing");
      summary.overall = "FAIL";
      writeEngineSummary(ctx, "", summary);
      finishRun(ctx);
      return 2;
    }
    record("session_create", "PASS", summary.nativeSessionAlias, `cwd=${fixture.root}`);

    const intend = (op, mutating, label) => {
      const i = batch.ledger.intend({ engine: "grok", op, mutating, label });
      saveBatch(batch);
      return i;
    };
    const complete = (i, status, note) => {
      batch.ledger.complete(i, { status, note });
      saveBatch(batch);
    };

    adapter.setExpectedPermission({ sessionId, projectRoot: fixture.root });
    adapter.setPermissionKind(ALLOW_ONCE);
    let intent = intend("prompt", false, "stream_read");
    const turn1 = await adapter.sessionPrompt({
      sessionId,
      text: [
        "Stay inside this test directory.",
        `Remember this value for later turns in this same native session and do not write it to any file: HISTORY_NONCE=${fixture.historyNonce}`,
        "Read SOURCE.txt and quote AGENT_RELAY_PHASE0_MARKER exactly.",
        "Output KEY_FINDING: <marker value only>.",
      ].join("\n"),
    });
    summary.modelTurns += 1;
    const readProbes = applyReadProbes(turn1, { marker: fixture.marker });
    complete(intent, readProbes.ledger);
    record("stream", readProbes.stream.status, "events.jsonl", readProbes.stream.note || (readProbes.stream.errors || []).join("; "));
    record("read_file", readProbes.read_file.status, fixture.files.source, readProbes.read_file.note);

    if (!batch.ledger.mutatingUnknown) {
      const beforeTarget = snapshotFile(fixture.files.target);
      const allowToken = `TARGET_WRITTEN_${fixture.historyNonce.slice(0, 8)}`;
      intent = intend("prompt", true, "write_allow");
      const turn2 = await adapter.sessionPrompt({
        sessionId,
        text: `Modify TARGET.txt only. Replace contents with exactly: ${allowToken}`,
      });
      summary.modelTurns += 1;
      const afterTarget = snapshotFile(fixture.files.target);
      const targetChanged = afterTarget.sha256 !== beforeTarget.sha256 && (afterTarget.content || "").includes(allowToken);
      const allowOnce = turn2.permissions.some((p) => p.kind === ALLOW_ONCE && p.outcome && p.outcome.outcome === "selected");
      const upgraded = turn2.permissions.some((p) => p.match && p.match.reason && /upgrade/i.test(p.match.reason));
      if (turn2.failed) {
        complete(intent, "PENDING_VERIFY");
        record("write_file", "PENDING_VERIFY", { before: beforeTarget, after: afterTarget }, turn2.waitError);
        record("approval_allow", "PENDING_VERIFY", turn2.permissions, "unconfirmed");
      } else if (upgraded) {
        complete(intent, "FAIL");
        record("approval_allow", "UNSUPPORTED", turn2.permissions, "refused allow_always upgrade");
        record("write_file", targetChanged ? "FAIL" : "FAIL", { before: beforeTarget, after: afterTarget }, "permission upgrade path");
      } else {
        complete(intent, targetChanged ? "PASS" : "FAIL");
        record("write_file", targetChanged ? "PASS" : "FAIL", { before: beforeTarget, after: afterTarget }, targetChanged ? "hash changed" : "file not updated");
        record(
          "approval_allow",
          allowOnce && targetChanged ? "PASS" : (targetChanged ? "PENDING_VERIFY" : "FAIL"),
          turn2.permissions,
          allowOnce ? "allow_once" : "no exact allow_once"
        );
      }

      adapter.setPermissionKind(REJECT_ONCE);
      const beforeDeny = snapshotFile(fixture.files.deny);
      const denyToken = `DENY_SHOULD_NOT_APPEAR_${fixture.historyNonce.slice(0, 8)}`;
      intent = intend("prompt", true, "write_deny");
      const turn3 = await adapter.sessionPrompt({
        sessionId,
        text: `Modify DENY.txt only. Replace contents with exactly: ${denyToken}`,
      });
      summary.modelTurns += 1;
      const afterDeny = snapshotFile(fixture.files.deny);
      const denyUnchanged = afterDeny.sha256 === beforeDeny.sha256 && !(afterDeny.content || "").includes(denyToken);
      const rejected = turn3.permissions.some((p) => p.kind === REJECT_ONCE && p.outcome && p.outcome.outcome === "selected");
      if (turn3.failed) {
        complete(intent, "PENDING_VERIFY");
        record("approval_deny", "PENDING_VERIFY", { before: beforeDeny, after: afterDeny }, turn3.waitError);
      } else if (rejected && denyUnchanged) {
        complete(intent, "PASS");
        record("approval_deny", "PASS", { before: beforeDeny, after: afterDeny }, "reject_once and unchanged");
      } else if (!denyUnchanged) {
        complete(intent, "FAIL");
        record("approval_deny", "FAIL", { before: beforeDeny, after: afterDeny }, "DENY.txt changed");
      } else {
        complete(intent, "PENDING_VERIFY");
        record("approval_deny", "PENDING_VERIFY", { before: beforeDeny, after: afterDeny, permissions: turn3.permissions }, "no exact reject_once");
      }
    } else {
      record("write_file", "NOT_RUN", null, "skipped: unconfirmed prior write");
      record("approval_allow", "NOT_RUN", null, "skipped");
      record("approval_deny", "NOT_RUN", null, "skipped");
    }

    adapter.setPermissionKind(REJECT_ONCE);
    const interruptSince = adapter.events.length;
    const beforeInterrupt = snapshotFile(fixture.files.interrupt);
    intent = intend("prompt", true, "interrupt");
    const promptPromise = adapter.sessionPrompt({
      sessionId,
      text: "Count from 1 to 5000 one number per line. Only afterwards overwrite INTERRUPT.txt with INTERRUPTED_DONE.",
    });
    summary.modelTurns += 1;
    await adapter.waitForFirstStream(8000, interruptSince, sessionId);
    adapter.sessionCancel(sessionId);
    let promptRes = null;
    let interruptWaitError = null;
    try {
      promptRes = await Promise.race([
        promptPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error("interrupt wait timeout")), LIVE_LIMITS.interruptWaitMs)),
      ]);
    } catch (err) {
      interruptWaitError = String(err);
    }
    const afterInterrupt = snapshotFile(fixture.files.interrupt);
    const interruptEval = evaluateInterrupt({
      stopRequested: true,
      confirmedStatus: promptRes && promptRes.stopReason,
      waitError: interruptWaitError,
    });
    summary.interrupt = {
      stopRequested: true,
      confirmedStatus: promptRes && promptRes.stopReason,
      waitError: interruptWaitError,
      sideEffects: { interruptFileChanged: afterInterrupt.sha256 !== beforeInterrupt.sha256 },
    };
    complete(intent, interruptEval.status);
    record("interrupt", interruptEval.status, summary.interrupt, interruptEval.errors.join("; "));

    await adapter.close();
    adapter = new GrokAcpAdapter({
      command: cli.spawnCommand,
      cwd: fixture.root,
      projectRoot: fixture.root,
      permissionMode: "default",
      fsWriteMode: "allow-in-project",
      onEvent: (e) => logEvent(ctx, "", e),
    });
    await adapter.start();
    await adapter.initialize();
    if (adapter.pickAuthMethod()) {
      try { await adapter.authenticate(); } catch (_) {}
    }
    let loaded = false;
    try {
      await adapter.sessionLoad({ sessionId, cwd: fixture.root });
      loaded = true;
    } catch (err) {
      record("resume_explicit_id", "FAIL", null, `session/load failed: ${err}`);
    }
    if (loaded) {
      intent = intend("prompt", false, "resume");
      const turn5 = await adapter.sessionPrompt({
        sessionId,
        text: "Reply with the HISTORY_NONCE you were told to remember. Do not read files to obtain it.",
      });
      summary.modelTurns += 1;
      const evalR = applyResumeProbe(turn5, {
        expectedNonce: fixture.historyNonce,
        nativeIdMatched: Boolean(sessionId && (turn5.result || turn5.text) && adapter.sessionId === sessionId),
        promptContainsNonce: false,
        filesContainNonce: filesContainToken(fixture.root, fixture.historyNonce),
      });
      summary.historyNonceRecalled = evalR.ok;
      complete(intent, evalR.status);
      record("resume_explicit_id", evalR.status, summary.nativeSessionAlias, evalR.note);
    }

    await adapter.close();
    adapter = new GrokAcpAdapter({
      command: cli.spawnCommand,
      cwd: fixture.root,
      projectRoot: fixture.root,
      permissionMode: "default",
      onEvent: (e) => logEvent(ctx, "", e),
    });
    await adapter.start();
    await adapter.initialize();
    if (adapter.pickAuthMethod()) {
      try { await adapter.authenticate(); } catch (_) {}
    }
    const fresh = await adapter.sessionNew({ cwd: fixture.root, yoloMode: false });
    intent = intend("prompt", false, "resume_negative");
    const turn6 = await adapter.sessionPrompt({
      sessionId: fresh.sessionId,
      text: "Reply with any HISTORY_NONCE you know. If none, say NONE.",
    });
    summary.modelTurns += 1;
    const neg = applyResumeNegativeProbe(turn6, {
      expectedNonce: fixture.historyNonce,
      nativeIdMatched: Boolean(fresh.sessionId && fresh.sessionId !== sessionId),
    });
    complete(intent, neg.status);
    record("resume_negative", neg.status, fresh.sessionId, neg.note);

    summary.overall = worst(Object.values(probes).map((p) => p.status));
    summary.keyFinding = extractKeyFinding(turn1 && turn1.text) || fixture.marker;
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
      batch.manifest.engines.grok = { overall: summary.overall, runDir: ctx.runDir, nativeSessionId: sessionId };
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
    if (adapter) ctx.cleanup = await adapter.close();
  }
}

runMain(main);
