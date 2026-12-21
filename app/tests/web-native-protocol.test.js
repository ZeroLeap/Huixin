"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { normalizeNativeSearch } = require("../lib/web-native-protocol");
const time = "2026-11-15T00:00:00Z";
test("Responses native search separates tool state, sources and exact citation positions and deduplicates repeated call records", () => {
  const call = { type: "web_search_call", id: "search-1", status: "completed", action: { query: "actual query", sources: [{ url: "https://example.com/source", title: "Source" }] } };
  const result = normalizeNativeSearch("openai-responses", { status: "completed", output: [call, call,
    { type: "message", content: [{ type: "output_text", text: "A sourced statement", annotations: [
      { type: "url_citation", url: "https://example.com/source", title: "Source", start_index: 0, end_index: 8 }] }] }] }, { retrievedAt: time });
  assert.equal(result.publicResult.calls.length, 1); assert.equal(result.publicResult.calls[0].callId, "search-1");
  assert.deepEqual(result.publicResult.calls[0].queries, ["actual query"]); assert.equal(result.publicResult.results.length, 1);
  assert.equal(result.publicResult.citations[0].startIndex, 0); assert.equal(result.publicResult.citations[0].endIndex, 8);
  assert.equal(result.publicResult.status, "completed"); assert.equal(result.continuation.required, false);
});
test("Chat dedicated search annotations do not invent a function-tool call identity", () => {
  const result = normalizeNativeSearch("openai-completions-search", { choices: [{ index: 0, finish_reason: "stop", message: {
    content: "actual", annotations: [{ type: "url_citation", url_citation: { url: "https://example.com/", title: "Source", start_index: 0, end_index: 6 } }] } }] });
  assert.equal(result.publicResult.calls[0].callId, null); assert.equal(result.publicResult.calls[0].correlation, "unknown");
  assert.equal(result.publicResult.citations.length, 1);
});
test("Anthropic HTTP200 tool errors remain failures and pause_turn preserves opaque assistant blocks unchanged", () => {
  const blocks = [{ type: "server_tool_use", id: "native-search", name: "web_search", input: { query: "actual query" } },
    { type: "web_search_tool_result", tool_use_id: "native-search", content: [{ type: "web_search_result", url: "https://example.com/", title: "Source", encrypted_content: "OPAQUE_NATIVE_TOKEN" }] }];
  const paused = normalizeNativeSearch("anthropic-messages", { content: blocks, stop_reason: "pause_turn" });
  assert.equal(paused.publicResult.status, "paused"); assert.equal(paused.continuation.required, true);
  assert.deepEqual(paused.continuation.nativeState, { role: "assistant", content: blocks });
  assert.equal(JSON.stringify(paused.publicResult).includes("OPAQUE_NATIVE_TOKEN"), false);
  const errored = normalizeNativeSearch("anthropic-messages", { content: [blocks[0], { type: "web_search_tool_result", tool_use_id: "native-search",
    content: { type: "web_search_tool_result_error", error_code: "too_many_requests" } }], stop_reason: "end_turn" });
  assert.equal(errored.publicResult.status, "failed"); assert.equal(errored.publicResult.calls[0].status, "failed");
  assert.equal(errored.publicResult.calls[0].error.code, "too_many_requests");
});
test("Google generateContent grounding links actual indices and keeps suggestions out of executable public HTML", () => {
  const result = normalizeNativeSearch("google-generative-ai", { candidates: [{ finishReason: "STOP", content: { parts: [{ text: "A grounded answer" }] },
    groundingMetadata: { webSearchQueries: ["actual query"], groundingChunks: [{ web: { uri: "https://example.com/", title: "Source" } }],
      groundingSupports: [{ segment: { startIndex: 0, endIndex: 10 }, groundingChunkIndices: [0] }],
      searchEntryPoint: { renderedContent: "<script>DO_NOT_EXECUTE</script>" } } }] });
  assert.deepEqual(result.publicResult.calls[0].queries, ["actual query"]); assert.equal(result.publicResult.citations[0].endIndex, 10);
  assert.equal(result.publicResult.status, "completed"); assert.equal(result.publicResult.coverage.hasOpaqueNativeMetadata, true);
  assert.equal(JSON.stringify(result.publicResult).includes("DO_NOT_EXECUTE"), false);
  assert.equal(result.continuation.nativeState.searchEntryPoint.renderedContent, "<script>DO_NOT_EXECUTE</script>");
});
test("Google Interactions uses its own steps/annotation schema instead of generateContent grounding", () => {
  const result = normalizeNativeSearch("google-interactions", { status: "completed", steps: [
    { type: "google_search_call", id: "search-a", arguments: { queries: ["actual query"] } },
    { type: "google_search_result", call_id: "search-a", result: [{ search_suggestions: "OPAQUE_SUGGESTION" }] },
    { type: "model_output", content: [{ type: "text", text: "sourced answer", annotations: [
      { type: "url_citation", url: "https://example.com/", title: "Source", start_index: 0, end_index: 7 }] }] }] });
  assert.equal(result.publicResult.calls.length, 1); assert.equal(result.publicResult.calls[0].status, "completed");
  assert.equal(result.publicResult.citations[0].endIndex, 7); assert.equal(JSON.stringify(result.publicResult).includes("OPAQUE_SUGGESTION"), false);
});
test("partial completion never becomes a completed native search and unsafe citation schemes disappear", () => {
  const result = normalizeNativeSearch("openai-responses", { status: "incomplete", output: [{ type: "message", content: [{ text: "received", annotations: [
    { type: "url_citation", url: "javascript:alert(1)", title: "bad", start_index: 0, end_index: 8 }] }] }] });
  assert.equal(result.publicResult.status, "unconfirmed"); assert.equal(result.publicResult.coverage.partial, true);
  assert.equal(result.publicResult.citations.length, 0); assert.equal(result.publicResult.results.length, 0);
});

test("ordinary native answers do not fabricate a search and Google byte offsets bind the actual part", () => {
  const ordinary = normalizeNativeSearch("openai-responses", { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "ordinary answer", annotations: [] }] }] });
  assert.equal(ordinary.publicResult.status, "not_invoked");
  const grounded = normalizeNativeSearch("google-generative-ai", { candidates: [{ finishReason: "STOP", content: { parts: [{ text: "prefix" }, { text: "中文" }] },
    groundingMetadata: { webSearchQueries: ["query"], groundingChunks: [{ web: { uri: "https://example.com/", title: "Source" } }],
      groundingSupports: [{ segment: { partIndex: 1, startIndex: 0, endIndex: 6, text: "中文" }, groundingChunkIndices: [0] }] } }] });
  const citation = grounded.publicResult.citations[0];
  assert.equal(citation.blockIndex, 1); assert.equal(citation.endIndex, 6);
  assert.equal(citation.position.unit, "utf8-byte"); assert.equal(citation.position.state, "provided");
});
