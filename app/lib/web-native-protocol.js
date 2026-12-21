"use strict";

// Protocol parsing is deliberately separate from declaring a live adapter
// supported. The current Pi SDK does not transport these records end to end.
const crypto = require("node:crypto");
const hash = value => crypto.createHash("sha256").update(value).digest("hex");
const copy = value => JSON.parse(JSON.stringify(value));
const fail = code => Object.assign(new Error(code), { code });
const bounded = (value, max) => typeof value === "string" ? value.slice(0, max) : "";
function normalizeNativeSearch(api, payload, { retrievedAt = null } = {}) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || JSON.stringify(payload).length > 1024 * 1024) throw fail("WEB_NATIVE_RESPONSE_INVALID");
  const calls = new Map(), sources = new Map(), citations = [];
  let partial = false, pause = false, nativeState = null;
  function source(url, title) {
    let safe;
    try { safe = require("./web-tools-host").safeUrl(url).href; } catch { return null; }
    const id = "web_" + hash(safe).slice(0, 20);
    if (!sources.has(id)) {
      if (sources.size >= 50) { partial = true; return null; }
      sources.set(id, { id, url: safe, title: bounded(title, 500), retrievedAt });
    }
    return sources.get(id);
  }
  function call(id, name, query, status, error) {
    const nativeId = typeof id === "string" && id && id.length <= 512 ? id : null;
    const key = nativeId || "observation_" + calls.size;
    if (!calls.has(key) && calls.size >= 100) { partial = true; return; }
    const old = calls.get(key);
    const value = { callId: nativeId, correlation: nativeId ? "native" : "unknown", name,
      queries: Array.isArray(query) ? query.filter(value => typeof value === "string").slice(0, 20).map(value => bounded(value, 2000)) : query ? [bounded(query, 2000)] : [], status };
    if (error) value.error = { code: bounded(error, 100) };
    calls.set(key, old ? { ...old, ...value, queries: value.queries.length ? value.queries : old.queries } : value);
  }
  function citation(value, blockIndex, answer, url, title, start, end, unit = "unknown") {
    if (citations.length >= 200) { partial = true; return; }
    const item = source(url, title); if (!item) return;
    const rec = { sourceId: item.id, url: item.url, title: item.title, blockIndex, position: { state: "unknown" } };
    const bound = unit === "utf8-byte" ? Buffer.byteLength(answer, "utf8") : 4 * 1024 * 1024;
    if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end > start && end <= bound) {
      rec.startIndex = start; rec.endIndex = end;
      rec.position = { state: "provided", unit, startIndex: start, endIndex: end, blockIndex };
    }
    citations.push(rec);
  }
  if (api === "openai-responses") {
    for (const item of payload.output || []) {
      if (item?.type === "web_search_call") {
        const action = item.action || {};
        // CPA's Claude -> Responses translator preserves native result rows in
        // item.results. A completed envelope can still contain a tool error.
        const rows = Array.isArray(item.results) ? item.results : [];
        const error = rows.find(row => typeof row?.type === "string" && row.type.endsWith("_error"));
        call(item.id, "web_search", action.queries || action.query, error || item.status === "failed" ? "failed" : item.status === "completed" ? "completed" : "unconfirmed", error ? error.error_code || "unknown" : null);
        for (const row of action.sources || []) source(row?.url, row?.title);
        for (const row of rows) if (row?.url) source(row.url, row.title);
      }
      if (item?.type === "message") (item.content || []).forEach((block, index) => {
        for (const ann of block?.annotations || []) if (ann?.type === "url_citation") citation(ann, index, block.text || "", ann.url, ann.title, ann.start_index, ann.end_index);
      });
    }
    partial ||= payload.status !== "completed";
  } else if (api === "openai-completions-search") {
    (payload.choices || []).forEach(choice => {
      for (const ann of choice?.message?.annotations || []) if (ann?.type === "url_citation") {
        const value = ann.url_citation || ann;
        citation(ann, choice.index ?? 0, choice.message.content || "", value.url, value.title, value.start_index, value.end_index);
      }
      partial ||= choice?.finish_reason !== "stop";
    });
    // Chat's dedicated search model does not expose a client function call ID.
    call(null, "web_search", [], partial ? "unconfirmed" : "completed");
  } else if (api === "anthropic-messages") {
    const blocks = payload.content || [];
    for (const block of blocks) {
      if (block?.type === "server_tool_use" && ["web_search", "web_fetch"].includes(block.name)) call(block.id, block.name, block.input?.query || block.input?.url, "running");
      if (["web_search_tool_result", "web_fetch_tool_result"].includes(block?.type)) {
        const error = !Array.isArray(block.content) && block.content?.type?.endsWith("_error") ? block.content.error_code || "unknown" : null;
        call(block.tool_use_id, block.type === "web_fetch_tool_result" ? "web_fetch" : "web_search", [], error ? "failed" : "completed", error);
        for (const row of Array.isArray(block.content) ? block.content : [block.content]) if (row?.url) source(row.url, row.title || row.content?.title);
      }
      if (block?.type === "text") for (const ann of block.citations || []) if (ann?.url) citation(ann, blocks.indexOf(block), block.text || "", ann.url, ann.title);
    }
    pause = payload.stop_reason === "pause_turn";
    partial ||= !["end_turn", "tool_use", "pause_turn"].includes(payload.stop_reason);
    // Opaque server blocks must be replayed unchanged for continuation. This
    // private return channel is never part of the public citations/result.
    if (pause) nativeState = { role: "assistant", content: copy(blocks) };
  } else if (api === "google-generative-ai") {
    for (const candidate of payload.candidates || []) {
      const metadata = candidate?.groundingMetadata;
      if (!metadata) continue;
      const chunks = (metadata.groundingChunks || []).map(row => row?.web ? source(row.web.uri, row.web.title) : null);
      const parts = candidate.content?.parts || [];
      for (const support of metadata.groundingSupports || []) for (const index of support.groundingChunkIndices || []) {
        const item = chunks[index], partIndex = Number.isSafeInteger(support.segment?.partIndex) ? support.segment.partIndex : 0;
        if (item) citation(support, partIndex, parts[partIndex]?.text || "", item.url, item.title,
          support.segment?.startIndex, support.segment?.endIndex, "utf8-byte");
      }
      call(null, "web_search", metadata.webSearchQueries || [], candidate.finishReason === "STOP" ? "completed" : "unconfirmed");
      partial ||= candidate.finishReason !== "STOP";
      if (metadata.searchEntryPoint) nativeState = { searchEntryPoint: copy(metadata.searchEntryPoint) };
    }
  } else if (api === "google-interactions") {
    for (const step of payload.steps || []) {
      if (step?.type === "google_search_call") call(step.id || step.call_id, "web_search", step.arguments?.queries || [], "running");
      if (step?.type === "google_search_result") {
        call(step.call_id, "web_search", [], step.error ? "failed" : "completed", step.error?.code);
        if (Array.isArray(step.result)) nativeState = { searchSuggestions: step.result.filter(row => typeof row?.search_suggestions === "string").map(row => row.search_suggestions) };
      }
      if (step?.type === "model_output") (step.content || []).forEach((block, index) => {
        for (const ann of block?.annotations || []) if (ann?.type === "url_citation") citation(ann, index, block.text || "", ann.url, ann.title, ann.start_index, ann.end_index);
      });
    }
    partial ||= payload.status !== "completed";
  } else throw fail("WEB_NATIVE_PROTOCOL_UNSUPPORTED");
  const list = [...calls.values()];
  partial ||= list.some(item => ["running", "unconfirmed"].includes(item.status));
  return { publicResult: { version: 1, executionSource: "provider_native", api, status: pause ? "paused" : list.some(item => item.status === "failed") ? "failed"
    : !list.length && !sources.size && !partial ? "not_invoked" : partial ? "unconfirmed" : "completed",
    retrievedAt, calls: list, results: [...sources.values()], citations, coverage: { partial, hasOpaqueNativeMetadata: nativeState !== null } },
    continuation: { required: pause, reason: pause ? "pause_turn" : null, nativeState } };
}

module.exports = { normalizeNativeSearch };
