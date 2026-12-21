"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { tmpDir, writeTree } = require("./helpers");
const { validatePacket, buildPacket } = require("../lib/handoff");
const { evaluateHandoff, evaluateResume, evaluateResumeNegative } = require("../lib/handoff-eval");
const { snapshotTree, diffTrees } = require("../lib/tree");
const { snapshotFile, sha256Text } = require("../lib/files");
const { bootstrapTestProject } = require("../lib/test-project");

function basePacket(root, extra = {}) {
  const source = path.join(root, "SOURCE.txt");
  const snap = snapshotFile(source);
  return buildPacket({
    taskId: "t",
    stepId: "s",
    source: { engine: "codex" },
    target: { engine: "grok" },
    project: { path: root, environment: "windows-native" },
    executionEnvironment: "windows-native-stdio",
    userRequest: "u",
    constraints: ["c"],
    currentGoal: "g",
    previousResult: { keyFinding: extra.keyFinding || "k" },
    fileRefs: extra.fileRefs || [{ path: snap.path, sha256: snap.sha256 }],
    acceptance: ["a"],
    unresolved: [],
    stopConditions: ["s"],
  });
}

test("packet missing sha256 or mismatched authorized root is rejected", () => {
  const fixture = bootstrapTestProject(tmpDir("hand"));
  const packet = basePacket(fixture.root, { keyFinding: fixture.marker });
  delete packet.fileRefs[0].sha256;
  const noHash = validatePacket(packet, { authorizedRoot: fixture.root, allowedEngines: ["grok"], allowedExecutionEnvironments: ["windows-native-stdio"] });
  assert.equal(noHash.ok, false);
  const otherRoot = tmpDir("other");
  const mismatch = validatePacket(basePacket(fixture.root, { keyFinding: fixture.marker }), {
    authorizedRoot: otherRoot,
    allowedEngines: ["grok"],
    allowedExecutionEnvironments: ["windows-native-stdio"],
  });
  assert.equal(mismatch.ok, false);
});

test("wrong A conclusion + MATCH is FAIL even if B quotes the real marker", () => {
  const evald = evaluateHandoff({
    aKeyFinding: "WRONG",
    fileMarker: "REAL",
    fileChallenge: "CHAL",
    bText: [
      "VERDICT: MATCH",
      "QUOTED_MARKER: REAL",
      "CITED_KEY_FINDING: WRONG",
      "FILE_CHALLENGE: CHAL",
    ].join("\n"),
    bReadEvidence: true,
    treeDiff: { changed: false, added: [], removed: [], modified: [] },
  });
  assert.equal(evald.ok, false);
  assert.equal(evald.expectedVerdict, "MISMATCH");
});

test("B reciting packet without FILE_CHALLENGE fails", () => {
  const evald = evaluateHandoff({
    aKeyFinding: "REAL",
    fileMarker: "REAL",
    fileChallenge: "ONLY_IN_FILE",
    bText: [
      "VERDICT: MATCH",
      "QUOTED_MARKER: REAL",
      "CITED_KEY_FINDING: REAL",
    ].join("\n"),
    bReadEvidence: false,
    treeDiff: { changed: false, added: [], removed: [], modified: [] },
  });
  assert.equal(evald.ok, false);
});

test("consistent MATCH with independent read and file challenge passes", () => {
  const evald = evaluateHandoff({
    aKeyFinding: "REAL",
    fileMarker: "REAL",
    fileChallenge: "CHAL",
    bText: [
      "VERDICT: MATCH",
      "QUOTED_MARKER: REAL",
      "CITED_KEY_FINDING: REAL",
      "FILE_CHALLENGE: CHAL",
    ].join("\n"),
    bReadEvidence: true,
    treeDiff: { changed: false, added: [], removed: [], modified: [] },
  });
  assert.equal(evald.ok, true);
});

test("readonly tree check fails if TARGET.txt changes", () => {
  const root = tmpDir("ro");
  writeTree(root, { "SOURCE.txt": "s", "TARGET.txt": "TARGET_UNCHANGED\n" });
  const before = snapshotTree(root);
  require("fs").writeFileSync(path.join(root, "TARGET.txt"), "changed");
  const after = snapshotTree(root);
  const diff = diffTrees(before, after);
  assert.equal(diff.changed, true);
  assert.ok(diff.modified.includes("TARGET.txt"));
});

test("resume requires history nonce not present in files or prompt", () => {
  const ok = evaluateResume({
    expectedNonce: "abc",
    recalledText: "HISTORY_NONCE=abc",
    nativeIdMatched: true,
    promptContainsNonce: false,
    filesContainNonce: false,
  });
  assert.equal(ok.ok, true);
  const leaked = evaluateResume({
    expectedNonce: "abc",
    recalledText: "abc",
    nativeIdMatched: true,
    promptContainsNonce: true,
    filesContainNonce: false,
  });
  assert.equal(leaked.ok, false);
  const neg = evaluateResumeNegative({ expectedNonce: "abc", newSessionText: "NONE" });
  assert.equal(neg.ok, true);
  const spoof = evaluateResumeNegative({ expectedNonce: "abc", newSessionText: "abc" });
  assert.equal(spoof.ok, false);
});

test("history nonce is not written into bootstrapped project files", () => {
  const fixture = bootstrapTestProject(tmpDir("nonce"));
  assert.equal(fixture.sourceContent.includes(fixture.historyNonce), false);
  const { filesContainToken } = require("../lib/test-project");
  assert.equal(filesContainToken(fixture.root, fixture.historyNonce), false);
  assert.ok(fixture.sourceContent.includes(fixture.fileChallenge));
});
