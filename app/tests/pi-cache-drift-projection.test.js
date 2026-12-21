"use strict";
// Synthetic event projection only: no files containing conversations, no model or network.
const { test } = require("node:test"), assert = require("node:assert/strict");
const { executionFromEvents } = require("../lib/turn-view");
const scope = { sessionId: "native-cache", turnId: "turn-cache", ownerSessionId: "mh-cache" };
function observation() {
  return { version: 1, requestId: "request-cache", identity: { sourceId: "source-cache", revision: 1, api: "anthropic-messages", model: "synthetic",
    provider: "mh-source-cache", ownerSessionId: scope.ownerSessionId, turnId: scope.turnId, nativeSessionIdHash: "a".repeat(64), cacheNamespaceHash: "b".repeat(64) },
    payloadObserved: true, bindingMatches: true, declaredChangeReasons: ["compaction_request"],
    prefix: { hashScope: "hmac_sha256_runtime", messageHashes: ["c".repeat(64), "d".repeat(64)], messageCount: 2, hashesComplete: true,
      segmentLengths: { systemUtf8Bytes: 32, toolsUtf8Bytes: 64, historyUtf8Bytes: 192, messageUtf8Bytes: [64, 128], complete: true },
      drift: { comparable: true, firstChangedRegion: "history", firstChangedMessageIndex: 1, stableHistoryUtf8Bytes: 64,
        previousTailUtf8Bytes: 80, currentTailUtf8Bytes: 128, previousMessageCount: 2, cacheControlOnly: false, cacheKeyChanged: false,
        semanticCommonPrefixMessages: 2, stableSemanticHistoryUtf8Bytes: 192, cacheCheckpointsChanged: true } } };
}
function project(value) {
  return executionFromEvents("pi", [{ type: "notification", method: "pi/event", params: { ...scope,
    normalized: { kind: "request_observation", observation: value } } }], scope, "pi-sdk");
}
test("safe structural cache diagnostics retain provenance and semantic checkpoint evidence, never invent a hit", () => {
  const value = project(observation()).cacheObservations[0];
  assert.equal(value.identity.provider, "mh-source-cache"); assert.equal(value.identity.cacheNamespaceHash, "b".repeat(64));
  assert.equal(value.prefix.segmentLengths.historyUtf8Bytes, 192); assert.equal(value.prefix.drift.firstChangedRegion, "history");
  assert.equal(value.prefix.drift.semanticCommonPrefixMessages, 2); assert.equal(value.prefix.drift.cacheCheckpointsChanged, true);
  assert.equal(value.prefix.drift.cacheControlOnly, false); assert.equal(value.usage.cacheHitRatio, null);
  assert.deepEqual(value.declaredChangeReasons, ["compaction_request"]);
});
test("cache diagnostics discard raw inputs and invalid or incomplete structural comparisons", () => {
  const input = observation(); input.identity.cacheNamespace = "PRIVATE_RAW_PREFIX_TEST";
  input.prefix.rawPrompt = "PRIVATE_RAW_PREFIX_TEST"; input.prefix.drift.rawPrefix = "PRIVATE_RAW_PREFIX_TEST";
  input.prefix.messageCount = 300; input.prefix.segmentLengths.messageUtf8Bytes = [-1, Infinity, "PRIVATE_RAW_PREFIX_TEST"];
  input.prefix.drift.firstChangedRegion = "PRIVATE_RAW_PREFIX_TEST";
  const value = project(input).cacheObservations[0];
  assert.equal(JSON.stringify(value).includes("PRIVATE_RAW_PREFIX_TEST"), false);
  assert.equal(value.prefix.drift.comparable, false); assert.equal(value.prefix.drift.firstChangedRegion, "unknown");
  assert.equal(value.prefix.drift.stableHistoryUtf8Bytes, null);
});
test("foreign cache provenance is not projected into this owner", () => {
  const input = observation(); input.identity.ownerSessionId = "foreign-owner";
  assert.equal(project(input).cacheObservations.length, 0);
});
test("structural comparisons fail closed when any required source provenance is missing", () => {
  for (const field of ["sourceId", "revision", "api", "model", "nativeSessionIdHash"]) {
    const input = observation(); delete input.identity[field];
    const value = project(input).cacheObservations[0];
    assert.equal(value.prefix.drift.comparable, false, field);
    assert.equal(value.prefix.drift.stableHistoryUtf8Bytes, null, field);
    assert.equal(value.usage.cacheHitRatio, null);
  }
});
