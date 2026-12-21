"use strict";

const { evaluateStream, evaluateResume, evaluateResumeNegative } = require("./handoff-eval");
const { worst } = require("./status");

const SUCCESS_STATUS = new Set(["completed", "end_turn", "end-turn", "endTurn", "stop"]);

function requireSuccessfulTurn(turn) {
  if (!turn) return { ok: false, status: "FAIL", reason: "missing turn" };
  if (turn.failed || turn.waitError) {
    return { ok: false, status: "PENDING_VERIFY", reason: turn.waitError || "turn failed" };
  }
  const st = (turn.completed && turn.completed.status) || turn.status || turn.stopReason;
  if (st === "failed") return { ok: false, status: "FAIL", reason: "turn status failed" };
  if (st && SUCCESS_STATUS.has(String(st))) return { ok: true, status: "PASS" };
  return { ok: false, status: "PENDING_VERIFY", reason: `no successful terminal status (${st || "none"})` };
}

function applyReadProbes(turn, { marker }) {
  const term = requireSuccessfulTurn(turn);
  if (!term.ok) {
    return {
      stream: { status: term.status, note: term.reason },
      read_file: { status: term.status, note: term.reason },
      ledger: term.status,
    };
  }
  const stream = evaluateStream({ eventsHasRealDelta: Boolean(turn.streamed), text: turn.text });
  const readOk = Boolean(marker && String(turn.text || "").includes(marker));
  const read = { status: readOk ? "PASS" : "FAIL", note: readOk ? "marker quoted" : "marker not in text" };
  return {
    stream,
    read_file: read,
    ledger: worst([stream.status, read.status]),
  };
}

function applyResumeProbe(turn, opts) {
  const term = requireSuccessfulTurn(turn);
  if (!term.ok) {
    return { status: term.status, note: term.reason, ok: false };
  }
  const evalR = evaluateResume({
    expectedNonce: opts.expectedNonce,
    recalledText: turn.text,
    nativeIdMatched: Boolean(opts.nativeIdMatched),
    promptContainsNonce: Boolean(opts.promptContainsNonce),
    filesContainNonce: Boolean(opts.filesContainNonce),
  });
  return { ...evalR, note: evalR.errors.join("; ") };
}

function applyResumeNegativeProbe(turn, opts) {
  const term = requireSuccessfulTurn(turn);
  const evalN = evaluateResumeNegative({
    expectedNonce: opts.expectedNonce,
    newSessionText: turn && turn.text,
    turnOk: term.ok,
    nativeIdMatched: Boolean(opts.nativeIdMatched),
  });
  return { ...evalN, note: evalN.errors.join("; ") };
}

module.exports = {
  requireSuccessfulTurn,
  applyReadProbes,
  applyResumeProbe,
  applyResumeNegativeProbe,
  SUCCESS_STATUS,
};
