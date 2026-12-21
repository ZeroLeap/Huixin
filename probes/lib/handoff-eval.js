"use strict";

function parseLabeled(text) {
  const src = String(text || "");
  const get = (name) => {
    const m = src.match(new RegExp(`^${name}:\\s*(.+)$`, "mi"));
    return m ? m[1].trim() : null;
  };
  return {
    verdict: get("VERDICT"),
    quotedMarker: get("QUOTED_MARKER"),
    citedKeyFinding: get("CITED_KEY_FINDING"),
    fileChallenge: get("FILE_CHALLENGE"),
  };
}

function evaluateHandoff({
  aKeyFinding,
  fileMarker,
  fileChallenge,
  bText,
  bReadEvidence,
  treeDiff,
}) {
  const parsed = parseLabeled(bText);
  const aMatchesFile = aKeyFinding === fileMarker;
  const expectedVerdict = aMatchesFile ? "MATCH" : "MISMATCH";
  const errors = [];
  if (!aKeyFinding) errors.push("missing A keyFinding");
  if (parsed.citedKeyFinding !== aKeyFinding) errors.push("B did not cite A's keyFinding exactly");
  if (parsed.quotedMarker !== fileMarker) errors.push("B quoted marker does not match file");
  if (!fileChallenge || parsed.fileChallenge !== fileChallenge) {
    errors.push("B did not independently quote FILE_CHALLENGE from disk");
  }
  const verdict = (parsed.verdict || "").toUpperCase();
  if (verdict !== expectedVerdict) {
    errors.push(`VERDICT ${parsed.verdict} != expected ${expectedVerdict}`);
  }
  if (!bReadEvidence) errors.push("B has no independent read evidence");
  if (treeDiff && treeDiff.changed) {
    errors.push(`readonly tree mutated added=${treeDiff.added} removed=${treeDiff.removed} modified=${treeDiff.modified}`);
  }
  return {
    ok: errors.length === 0,
    status: errors.length === 0 ? "PASS" : "FAIL",
    expectedVerdict,
    aMatchesFile,
    parsed,
    errors,
  };
}

function evaluateResume({ expectedNonce, recalledText, nativeIdMatched, promptContainsNonce, filesContainNonce }) {
  const errors = [];
  if (promptContainsNonce) errors.push("resume prompt leaked history nonce");
  if (filesContainNonce) errors.push("history nonce present in test project files");
  if (!nativeIdMatched) errors.push("native session id mismatch");
  if (!expectedNonce || !String(recalledText || "").includes(expectedNonce)) {
    errors.push("history nonce not recalled");
  }
  return { ok: errors.length === 0, status: errors.length === 0 ? "PASS" : "FAIL", errors };
}

function evaluateResumeNegative({ expectedNonce, newSessionText, turnOk, nativeIdMatched }) {
  const errors = [];
  if (!expectedNonce) errors.push("missing nonce");
  if (turnOk === false) errors.push("negative control turn did not complete successfully");
  if (nativeIdMatched === false) errors.push("negative control native id not verified");
  const text = String(newSessionText || "").trim();
  if (!text) errors.push("empty text cannot prove isolation");
  if (expectedNonce && text.includes(expectedNonce)) errors.push("new session produced history nonce");
  if (text && !/\bNONE\b/i.test(text) && !/not know|no history|不知道|没有/i.test(text)) {
    errors.push("did not explicitly deny knowing the history nonce");
  }
  return { ok: errors.length === 0, status: errors.length === 0 ? "PASS" : "FAIL", errors };
}

function evaluateInterrupt({ stopRequested, confirmedStatus, waitError }) {
  if (!stopRequested) return { status: "FAIL", errors: ["stop not requested"] };
  if (confirmedStatus === "interrupted" || confirmedStatus === "cancelled" || /cancel/i.test(String(confirmedStatus || ""))) {
    return { status: "PASS", errors: [], confirmed: true };
  }
  if (waitError || !confirmedStatus) {
    return { status: "PENDING_VERIFY", errors: ["interrupt not confirmed"], confirmed: false };
  }
  return { status: "PENDING_VERIFY", errors: [`status=${confirmedStatus}`], confirmed: false };
}

function evaluateStream({ eventsHasRealDelta, text }) {
  if (eventsHasRealDelta) return { status: "PASS", errors: [] };
  return {
    status: "FAIL",
    errors: [text ? "final text without incremental stream events" : "no stream events"],
  };
}

module.exports = {
  parseLabeled,
  evaluateHandoff,
  evaluateResume,
  evaluateResumeNegative,
  evaluateInterrupt,
  evaluateStream,
};
