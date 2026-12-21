"use strict";
// Pure stored-event projection and context transfer. No HTTP, model, CLI,
// credentials or user data are read; all hosts/identities below are synthetic.
const test = require("node:test");
const assert = require("node:assert/strict");
const { executionFromEvents, usageFromNative, pickUsage } = require("../lib/turn-view");
const { planTransfer } = require("../lib/context");
const scope = { sessionId: "native-synthetic", turnId: "turn-synthetic", ownerSessionId: "mh-owner", taskId: "task-synthetic" };
const event = normalized => ({ type: "notification", method: "pi/event", params: { sessionId: scope.sessionId, turnId: scope.turnId, normalized } });
const project = events => executionFromEvents("pi", events, scope, "pi-sdk");
const web = extra => ({ version: 1, callId: "web-call", ownerSessionId: scope.ownerSessionId, taskId: scope.taskId, kind: "search", status: "completed", executionSource: "host", driverId: "searxng",
  source: { sourceId: "source-a", revision: 3, api: "openai-completions", provider: "configured", model: "synthetic", adapterVersion: "1", endpointHash: "a".repeat(64) },
  query: "synthetic query", retrievedAt: "2026-11-15T01:00:00.000Z", cache: { hit: true, revision: "b".repeat(64), expiresAt: "2026-11-15T02:00:00.000Z" },
  results: [{ id: "source-1", url: "https://example.com/source", title: "Actual host source", snippet: "Retrieved content", retrievedAt: "2026-11-15T01:00:00.000Z" }],
  citations: [{ sourceId: "source-1", url: "https://example.com/source", title: "Actual host source" }], coverage: { returned: 1, notReturned: 2, providerReportedTotal: null, partial: true }, ...extra });
const webEvent = value => event({ kind: "tool_result", toolCallId: "web-call", name: "mh_web_search", status: value.status === "completed" ? "completed" : "failed", result: { content: [{ type: "text", text: "Safe host response" }], details: { web: value } } });
const cache = extra => ({ version: 1, requestId: "request-1", sequence: 1, attempt: 1,
  identity: { sourceId: "source-a", revision: 3, api: "openai-completions", model: "synthetic", ownerSessionId: scope.ownerSessionId, nativeSessionIdHash: "a".repeat(64), turnId: scope.turnId },
  httpStatus: 200, bodyState: "ended", payloadObserved: true, bindingMatches: true,
  policy: { cacheWarming: "off", cacheWarmingScope: "extra_keepalive_only", providerCaching: "unknown", promptCacheKey: { state: "sent", hash: "b".repeat(64) }, promptCacheRetention: { state: "sent", value: "24h" }, promptCacheOptions: { state: "unsupported" }, cacheControl: { state: "omitted", count: 0, locations: [], ttl: [] }, supportBasis: "installed_sdk_api", effect: "wire_fields_do_not_prove_provider_cache_or_billing" },
  prefix: { hashScope: "hmac_sha256_runtime", systemHash: "c".repeat(64), toolsHash: "d".repeat(64), messageHashes: ["e".repeat(64)], messageCount: 1, hashesComplete: true, previousRequestId: null, commonPrefixMessages: null, change: "baseline_unavailable", observedChanges: [], rootCause: "unknown" },
  contextCoverage: { state: "unknown", source: null, includedMessages: null, omittedMessages: null, includedToolResults: null, omittedToolResults: null, reasons: [] }, declaredChangeReasons: [],
  usage: { reported: true, complete: true, state: "reported_complete", inputSemantics: "prompt_includes_cache_read_and_write", counts: { prompt: 100, fresh: 55, read: 40, write: 5, output: 10 }, rawFieldPresence: ["prompt_tokens", "prompt_tokens_details.cached_tokens"], breakdownComplete: true, conflicting: false, protocolTerminal: true, cacheHitRatio: 0.4, cacheHitEvidence: "provider_reported_hit", ttft: { clientFirstTextMs: 25, cacheEffect: "unknown" }, billing: { state: "unknown", reason: "provider_billing_not_observed" } }, ...extra });

test("Pi tool arguments remain process detail and never become transferable result output", () => {
  const exec = project([event({ kind: "tool_start", toolCallId: "read-a", name: "mh_read_file", detail: { path: "synthetic.txt", privateArgument: "PRIVATE_ARGS_MUST_NOT_TRANSFER" } })]);
  assert.equal(exec.items[0].output, ""); assert.match(exec.items[0].detail, /PRIVATE_ARGS/);
  const m = { id: "message", role: "agent", engine: "pi", status: "completed", text: "Inspection finished", finalText: "Inspection finished", execution: exec };
  const transfer = planTransfer({ engine: "codex", currentText: "continue", unseen: [m], session: { id: scope.ownerSessionId, messages: [m] } });
  assert.doesNotMatch(transfer.text, /PRIVATE_ARGS_MUST_NOT_TRANSFER/);
  const empty = project([event({ kind: "tool_start", toolCallId: "read-a", name: "mh_read_file", detail: { privateArgument: "PRIVATE_ARGS" } }), event({ kind: "tool_result", toolCallId: "read-a", name: "mh_read_file", status: "completed", result: { content: [] } })]);
  assert.equal(empty.items[0].output, "");
});

test("host web results preserve real retrieval/cache/source facts and never infer citation offsets from prose", () => {
  const value = web({ headers: { Authorization: "PRIVATE_HEADER" }, raw: "PRIVATE_PAYLOAD", arguments: "PRIVATE_ARGS" });
  const exec = project([webEvent(value), webEvent(value)]);
  assert.equal(exec.webResults.length, 1); assert.equal(exec.citations.length, 1);
  assert.equal(exec.webResults[0].retrievedAt, "2026-11-15T01:00:00.000Z");
  assert.equal(exec.webResults[0].cache.hit, true); assert.equal(exec.webResults[0].coverage.notReturned, 2);
  assert.deepEqual(exec.citations[0].position, { state: "unknown", unit: "unknown" });
  assert.equal(exec.webResults[0].ownerVerification, "verified");
  assert.doesNotMatch(JSON.stringify(exec.webResults), /PRIVATE_/);
});

test("native search facts retain actual answer and separate usage without becoming main-turn cache accounting", () => {
  const value = web({ driverId: "provider-native", nativeProtocol: "openai-responses", text: "Actual native answer", attempts: 2,
    usage: { inputTokens: 30, outputTokens: 7, cacheReadTokens: 12, apiKey: "PRIVATE_KEY", nested: { completed: 1, raw: "PRIVATE_RAW" } },
    calls: [{ id: "native-search-call", type: "web_search", status: "completed", raw: "PRIVATE_CALL" }] });
  const execution = project([webEvent(value)]), fact = execution.webResults[0];
  assert.equal(fact.driverId, "provider-native"); assert.equal(fact.nativeProtocol, "openai-responses"); assert.equal(fact.text, "Actual native answer");
  assert.equal(fact.usage.inputTokens, 30); assert.equal(fact.attempts, 2); assert.equal(fact.calls[0].id, "native-search-call");
  assert.equal(execution.cacheObservations.length, 0); assert.doesNotMatch(JSON.stringify(fact), /PRIVATE_/);
});

test("internal host-bridge search results require exact owner/native turn and only enter web facts", () => {
  const value = web({ driverId: "provider-native", nativeProtocol: "openai-responses", text: "Trusted bridged answer" });
  const normalized = webEvent(value).params.normalized;
  const bridge = { type: "notification", method: "mh/web_result", params: { sessionId: scope.sessionId, threadId: scope.sessionId,
    turnId: scope.turnId, ownerSessionId: scope.ownerSessionId, correlation: "host_bridge", turnIdentity: "native_turn", normalized } };
  for (const [engine, protocol] of [["codex", "app-server"], ["grok", "acp"]]) {
    const execution = executionFromEvents(engine, [bridge], scope, protocol);
    assert.equal(execution.webResults[0].text, "Trusted bridged answer"); assert.equal(execution.webResults[0].correlation, "host_bridge");
    assert.equal(execution.webResults[0].turnIdentity, "native_turn"); assert.equal(execution.items.length, 0); assert.equal(execution.thoughts.length, 0);
    for (const patch of [{ ownerSessionId: "foreign" }, { turnId: "foreign" }, { sessionId: "foreign" }, { correlation: undefined }, { turnIdentity: "guessed" }]) {
      const invalid = executionFromEvents(engine, [{ ...bridge, params: { ...bridge.params, ...patch } }], scope, protocol);
      assert.equal(invalid.webResults?.length || 0, 0);
    }
    const unowned = executionFromEvents(engine, [bridge], { sessionId: scope.sessionId, turnId: scope.turnId }, protocol);
    assert.equal(unowned.webResults?.length || 0, 0);
  }
});

test("web evidence rejects wrong owner/call/turn, fake content JSON and unsafe URLs", () => {
  const wrongTurn = webEvent(web()); wrongTurn.params.turnId = "other-turn";
  const wrongName = webEvent(web()); wrongName.params.normalized.name = "other-tool";
  const fakeContent = webEvent(web()); delete fakeContent.params.normalized.result.details;
  const invalid = project([webEvent(web({ ownerSessionId: "other-owner" })), webEvent(web({ callId: "other-call" })), wrongTurn, wrongName, fakeContent]);
  assert.equal(invalid.webResults.length, 0);
  const unsafe = project([webEvent(web({ results: [{ id: "bad", url: "javascript:alert(1)", title: "unsafe" }], citations: [{ sourceId: "bad", url: "https://example.com/?token=PRIVATE_TOKEN", title: "unsafe" }] }))]);
  assert.equal(unsafe.webResults[0].results.length, 0); assert.equal(unsafe.citations.length, 0);
});

test("cache observations upsert request stages and keep wire policy separate from provider hit, latency and billing", () => {
  const first = cache({ bodyState: "not_started", usage: { reported: false, complete: false } });
  const final = cache({ headers: { authorization: "PRIVATE_HEADER" }, payload: "PRIVATE_BODY" });
  const exec = project([event({ kind: "request_observation", observation: first }), event({ kind: "request_observation", observation: final })]);
  assert.equal(exec.cacheObservations.length, 1);
  const row = exec.cacheObservations[0];
  assert.equal(row.policy.cacheWarming, "off"); assert.equal(row.policy.providerCaching, "unknown");
  assert.equal(row.usage.cacheHitRatio, 0.4); assert.equal(row.usage.cacheHitEvidence, "provider_reported_hit");
  assert.equal(row.usage.ttft.cacheEffect, "unknown"); assert.equal(row.usage.billing.state, "unknown");
  assert.equal(exec.cacheObservationCoverage.upstreamOmitted, null);
  assert.doesNotMatch(JSON.stringify(exec.cacheObservations), /PRIVATE_/);
});

test("cache partial/conflicting/missing usage stays unknown and record retention is explicitly bounded", () => {
  const value = cache(); value.usage.complete = false; value.usage.state = "reported_partial"; value.usage.cacheHitRatio = 0.9;
  const wrong = cache(); wrong.identity = { ...wrong.identity, ownerSessionId: "other-owner" };
  const exec = project([event({ kind: "request_observation", observation: wrong }), ...Array.from({ length: 70 }, (_, i) => event({ kind: "request_observation", observation: { ...value, requestId: "request-" + i, sequence: i + 1 } }))]);
  assert.equal(exec.cacheObservations.length, 64); assert.equal(exec.cacheObservationsOmitted, 6);
  assert.ok(exec.cacheObservations.every(row => row.usage.cacheHitRatio === null && row.usage.cacheHitEvidence === "unknown"));
  assert.equal(exec.cacheObservationCoverage.upstreamOmitted, null);
});

test("duplicate web callbacks consume the display budget only once and keep citation order stable", () => {
  const fetched = web({ kind: "fetch", url: "https://example.com/source", driverId: "direct-http",
    results: [{ id: "source-1", url: "https://example.com/source", title: "Actual source", snippet: "S".repeat(2000), content: "C".repeat(24000), retrievedAt: "2026-11-15T01:00:00.000Z" }] });
  const normalized = webEvent(fetched); normalized.params.normalized.name = "mh_web_fetch";
  const once = project([normalized]);
  const duplicate = project(Array.from({ length: 12 }, () => normalized));
  assert.deepEqual(duplicate.webResults, once.webResults); assert.deepEqual(duplicate.citations, once.citations);
});

test("late updates to an earlier cache request do not reorder actual request sequence", () => {
  const a = cache(), b = cache({ requestId: "request-2", sequence: 2, attempt: 2 });
  const exec = project([event({ kind: "request_observation", observation: a }), event({ kind: "request_observation", observation: b }), event({ kind: "request_observation", observation: a })]);
  assert.deepEqual(exec.cacheObservations.map(row => row.requestId), ["request-1", "request-2"]);
});

test("only exact Pi turn usage carries provider-observer aggregate availability, and unknown write stays null", () => {
  const accounting = { version: 1, basis: "provider_request_observer", requestCount: 2, coverageComplete: true, complete: true,
    promptInputTokens: 100, freshInputTokens: null, cachedInputTokens: 40, cacheWriteInputTokens: null,
    promptKnown: true, freshKnown: false, readKnown: true, writeKnown: false, payload: "PRIVATE_PAYLOAD" };
  const normalized = { kind: "usage", usage: { inputTokens: 100, outputTokens: 10, cacheAccounting: accounting }, usageComplete: true };
  const exact = { ...scope, engine: "pi", protocol: "pi-sdk" };
  const usage = usageFromNative(null, [event(normalized)], exact);
  assert.equal(usage.cacheAccounting.complete, true); assert.equal(usage.cacheAccounting.cacheWriteInputTokens, null);
  assert.equal(usage.cacheAccounting.writeKnown, false); assert.equal(usage.inputTokens, 100);
  assert.doesNotMatch(JSON.stringify(usage), /PRIVATE_PAYLOAD/);
  assert.equal(pickUsage(normalized).cacheAccounting, undefined, "generic extraction cannot upgrade provider cache availability");
  assert.equal(usageFromNative(null, [event(normalized)], { ...exact, turnId: "other-turn" }), null);
  const partial = usageFromNative({ usageComplete: false }, [event(normalized)], exact);
  assert.equal(partial.cacheAccounting.complete, false); assert.equal(partial.inputTokens, 100);
});

test("Pi result fallback preserves the observer envelope only at turn aggregate level and not nested last-call usage", () => {
  const accounting = { version: 1, basis: "provider_request_observer", requestCount: 1, coverageComplete: true, complete: true,
    promptInputTokens: 100, freshInputTokens: 60, cachedInputTokens: 40, cacheWriteInputTokens: null,
    promptKnown: true, freshKnown: true, readKnown: true, writeKnown: false };
  const turn = { sessionId: scope.sessionId, turnId: scope.turnId, usage: { inputTokens: 100, outputTokens: 10, cacheAccounting: accounting } };
  const exact = { ...scope, engine: "pi", protocol: "pi-sdk" };
  assert.equal(usageFromNative(turn, [], exact).cacheAccounting.complete, true);
  const rawLast = { ...turn, usage: { last: turn.usage } };
  assert.equal(usageFromNative(rawLast, [], exact).cacheAccounting, undefined);
});
