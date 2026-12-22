"use strict";

const { assembleAgentText } = require("../../probes/lib/codex-events");
const { assembleGrokText } = require("../../probes/lib/grok-events");
const { collectPaths } = require("../../probes/lib/approval");
const { redactString } = require("../../probes/lib/redact");
const { RESOURCE_TOOLS } = require("../../probes/adapters/pi-resource-tools");
const { normalizePiContextDetails } = require("./pi-context-components");
const { observeAntigravityAgents } = require("./antigravity-subagents");

function isTransport(event) {
  const t = event && event.type;
  return t === "rpc_in" || t === "rpc_out" || t === "stderr" || t === "process_spawn" || t === "process_exit" || t === "process_error" || t === "stdout_non_json";
}

function keepEvent(event) {
  if (!event || typeof event !== "object") return false;
  if (isTransport(event)) return false;
  return event.type === "notification" || event.type === "server_request";
}

const PI_DELTA_IDENTITY = ["sessionId", "turnId", "ownerSessionId", "taskId", "attemptId", "attempt", "nativeId", "nativeSessionId", "requestId", "jobId"];
const PI_DELTA_FIELDS = new Set(["kind", "messageIndex", "contentIndex", "sequence", "coalescedThroughSequence", "text", ...PI_DELTA_IDENTITY]);
const PI_DELTA_PARAMS = new Set(["normalized", "event", ...PI_DELTA_IDENTITY]);
function piDeltaTrace(event) {
  const trace = event?.params?.event;
  if (trace === undefined) return "absent";
  const assistant = trace?.assistantMessageEvent;
  const expected = event.params.normalized?.kind === "message_delta" ? "text_delta" : "thinking_delta";
  return trace && !Array.isArray(trace) && Object.keys(trace).length === 2
    && Object.keys(trace).every(key => key === "type" || key === "assistantMessageEvent") && trace.type === "message_update"
    && assistant && !Array.isArray(assistant) && Object.keys(assistant).length === 1 && Object.hasOwn(assistant, "type") && assistant.type === expected
    ? expected : null;
}
function indexedPiDelta(event) {
  if (event?.type !== "notification" || event.method !== "pi/event") return false;
  const params = event.params, normalized = params?.normalized;
  // Only the fully indexed normalized wire is safe to compact. Keep unknown
  // metadata/side effects and legacy events verbatim rather than guessing.
  return typeof params?.sessionId === "string" && params.sessionId.length > 0
    && typeof params.turnId === "string" && params.turnId.length > 0
    && normalized && ["message_delta", "thinking_delta"].includes(normalized.kind)
    && typeof normalized.text === "string"
    && [normalized.messageIndex, normalized.contentIndex, normalized.sequence].every(n => Number.isSafeInteger(n) && n >= 0)
    && Number.isSafeInteger(normalized.coalescedThroughSequence ?? normalized.sequence)
    && (normalized.coalescedThroughSequence ?? normalized.sequence) >= normalized.sequence
    && piDeltaTrace(event) !== null
    && Object.keys(event).every(key => ["type", "method", "params"].includes(key))
    && Object.keys(normalized).every(key => PI_DELTA_FIELDS.has(key))
    && Object.keys(params).every(key => PI_DELTA_PARAMS.has(key));
}

const ACP_TEXT_UPDATES = new Set(["agent_message_chunk", "agent_thought_chunk"]);
function isPlainObj(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}
function acpTextDelta(event) {
  if (event?.type !== "notification" || event.method !== "session/update") return false;
  if (!Object.keys(event).every(k => k === "type" || k === "method" || k === "params")) return false;
  const params = event.params;
  if (!isPlainObj(params) || !Object.keys(params).every(k => k === "sessionId" || k === "update")) return false;
  const update = params.update;
  if (!isPlainObj(update) || !ACP_TEXT_UPDATES.has(update.sessionUpdate)) return false;
  if (!Object.keys(update).every(k => k === "sessionUpdate" || k === "content" || k === "sessionId")) return false;
  const content = update.content;
  if (!isPlainObj(content) || content.type !== "text" || typeof content.text !== "string") return false;
  return Object.keys(content).every(k => k === "type" || k === "text");
}
const CODEX_DELTA_METHODS = new Set(["item/agentMessage/delta", "item/reasoning/summaryTextDelta", "item/commandExecution/outputDelta"]);
const CODEX_DELTA_PARAMS = new Set(["threadId", "turnId", "itemId", "summaryIndex", "delta"]);
function codexStringDelta(event) {
  if (event?.type !== "notification" || !CODEX_DELTA_METHODS.has(event.method)) return false;
  if (!Object.keys(event).every(k => k === "type" || k === "method" || k === "params")) return false;
  const params = event.params;
  if (!isPlainObj(params) || typeof params.delta !== "string") return false;
  return Object.keys(params).every(k => CODEX_DELTA_PARAMS.has(k));
}

function applyAdapterEvent(buf, event) {
  if (!keepEvent(event)) return buf;
  const last = buf[buf.length - 1];
  if (indexedPiDelta(last) && indexedPiDelta(event)) {
    const a = last.params, b = event.params, before = a.normalized, after = b.normalized;
    if (before.kind === after.kind && before.messageIndex === after.messageIndex && before.contentIndex === after.contentIndex
      && piDeltaTrace(last) === piDeltaTrace(event)
      && PI_DELTA_IDENTITY.every(key => a[key] === b[key] && before[key] === after[key])
      && after.sequence > (before.coalescedThroughSequence ?? before.sequence)) {
      // The adapter retains the same record in its own event history. Clone all
      // changed levels so coalescing cannot duplicate text in that history.
      buf[buf.length - 1] = { ...last, params: { ...a, normalized: { ...before,
        text: before.text + after.text, coalescedThroughSequence: after.coalescedThroughSequence ?? after.sequence } } };
      return buf;
    }
  }
  if (acpTextDelta(last) && acpTextDelta(event)) {
    const a = last.params, b = event.params;
    if (a.sessionId === b.sessionId && a.update.sessionId === b.update.sessionId
      && a.update.sessionUpdate === b.update.sessionUpdate) {
      buf[buf.length - 1] = {
        ...last,
        params: {
          ...a,
          update: {
            ...a.update,
            content: { ...a.update.content, text: a.update.content.text + b.update.content.text },
          },
        },
      };
      return buf;
    }
  }
  if (codexStringDelta(last) && codexStringDelta(event) && last.method === event.method) {
    const a = last.params, b = event.params;
    if (a.threadId === b.threadId && a.turnId === b.turnId && a.itemId === b.itemId && a.summaryIndex === b.summaryIndex) {
      const nextDelta = last.method === "item/commandExecution/outputDelta"
        ? clipCommandOutput(a.delta + b.delta, 65536) : a.delta + b.delta;
      buf[buf.length - 1] = { ...last, params: { ...a, delta: nextDelta } };
      return buf;
    }
  }
  const progress = e => e?.method === "pi/event" && e.params?.normalized?.kind === "tool_progress"
    && e.params.normalized.outputMode === "snapshot";
  if (progress(last) && progress(event)) {
    const a = last.params, b = event.params;
    const fields = ["sessionId", "turnId", "ownerSessionId", "taskId", "attemptId", "attempt", "nativeId", "nativeSessionId", "requestId", "jobId"];
    if (a.sessionId && a.turnId && a.normalized.toolCallId && fields.every(k => a[k] === b[k])
      && fields.every(k => a.normalized[k] === b.normalized[k])
      && a.normalized.toolCallId === b.normalized.toolCallId
      && Number.isSafeInteger(b.normalized.sequence) && b.normalized.sequence > a.normalized.sequence) {
      buf[buf.length - 1] = event;
      return buf;
    }
  }
  buf.push(event);
  return buf;
}

function useAcp(engine, protocol) {
  return protocol === "acp" || (!protocol && engine === "grok");
}

function piEvents(events, scope) {
  return (events || []).filter((e) => e && e.method === "pi/event" && e.params &&
    (!scope || !scope.sessionId || e.params.sessionId === scope.sessionId) &&
    (!scope || !scope.turnId || e.params.turnId === scope.turnId)).map((e) => e.params.normalized || {});
}

const WEB_RECORD_LIMIT = 32, CACHE_RECORD_LIMIT = 64;
const factText = (value, max) => typeof value === "string" ? redactString(value).slice(0, max) : "";
const factId = value => typeof value === "string" && value.length > 0 && value.length <= 512
  && /^[\w.:|/@+\-]+$/.test(value) && !/:\/\/|\b(?:sk-|xai-|Bearer\b|eyJ[A-Za-z0-9_-]{20})/i.test(value) ? value : null;
const factCount = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const factHash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value) ? value : null;
const factEnum = (value, values, fallback = "unknown") => values.includes(value) ? value : fallback;
const factTime = value => typeof value === "string" && value.length <= 40 && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
function factUrl(value) {
  if (typeof value !== "string" || value.length > 4096 || /[\x00-\x20\x7f]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    for (const key of url.searchParams.keys()) if (/^(?:api[_-]?key|access[_-]?token|authorization|password|secret|token)$/i.test(key)) return null;
    return url.href;
  } catch (_) { return null; }
}

function webFact(event, scope, budget) {
  if (event.kind !== "tool_result" || !["mh_web_search", "mh_web_fetch"].includes(event.name)) return null;
  const value = event.result?.details?.web;
  const kind = event.name === "mh_web_search" ? "search" : "fetch";
  if (!value || value.version !== 1 || value.executionSource !== "host" || value.kind !== kind
    || !factId(value.callId) || value.callId !== event.toolCallId || !factId(value.ownerSessionId)
    || !["completed", "failed", "cancelled", "unconfirmed", "partial"].includes(value.status)
    || scope?.ownerSessionId && scope.ownerSessionId !== value.ownerSessionId
    || scope?.taskId && value.taskId !== scope.taskId) return null;
  const source = value.source || {}, out = {
    version: 1, callId: value.callId, ownerSessionId: value.ownerSessionId, taskId: factId(value.taskId), kind,
    status: value.status, executionSource: "host", driverId: factEnum(value.driverId, ["searxng", "direct-http", "provider-native"]),
    ownerVerification: scope?.ownerSessionId ? "verified" : "unverified",
    source: { sourceId: factId(source.sourceId), revision: factCount(source.revision), api: factId(source.api), provider: factId(source.provider),
      model: factId(source.model), adapterVersion: factId(source.adapterVersion), endpointHash: factHash(source.endpointHash) },
    ...(kind === "search" ? { query: factText(value.query, 2000) } : { url: factUrl(value.url) }),
    retrievedAt: factTime(value.retrievedAt), cache: { hit: typeof value.cache?.hit === "boolean" ? value.cache.hit : null,
      expiresAt: factTime(value.cache?.expiresAt), revision: factHash(value.cache?.revision) },
    results: [], citations: [], projectionTruncated: false,
    coverage: { returned: factCount(value.coverage?.returned), notReturned: factCount(value.coverage?.notReturned),
      providerReportedTotal: factCount(value.coverage?.providerReportedTotal), partial: typeof value.coverage?.partial === "boolean" ? value.coverage.partial : null },
  };
  if (value.driverId === "provider-native" && kind === "search") {
    out.nativeProtocol = factEnum(value.nativeProtocol, ["openai-responses", "anthropic-messages", "google-generative-ai"]);
    out.text = factText(value.text, Math.min(24000, budget.remaining)); budget.remaining -= out.text.length;
    if (typeof value.text === "string" && value.text.length > out.text.length) out.projectionTruncated = true;
    const counts = ["promptTokens", "inputTokens", "outputTokens", "totalTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "searchRequests"];
    const usage = value.usage && typeof value.usage === "object" && !Array.isArray(value.usage) ? value.usage : null;
    // Native search is a separate provider request. Never merge these counts
    // into ordinary generation usage or infer a main-turn cache-hit ratio.
    out.usage = usage ? Object.fromEntries(counts.filter(key => Object.hasOwn(usage, key)).map(key => [key, factCount(usage[key])])) : null;
    if (usage?.version === 1) Object.assign(out.usage, { version: 1, requestCount: factCount(usage.requestCount), complete: typeof usage.complete === "boolean" ? usage.complete : null,
      requests: (Array.isArray(usage.requests) ? usage.requests : []).slice(0, 3).filter(row => row && typeof row === "object").map(row => ({ attempt: factCount(row.attempt),
        api: factEnum(row.api, ["openai-responses", "anthropic-messages", "google-generative-ai"]), basis: factEnum(row.basis, ["provider_raw"]),
        terminal: typeof row.terminal === "boolean" ? row.terminal : null, reported: typeof row.reported === "boolean" ? row.reported : null,
        ...Object.fromEntries(counts.map(key => [key, factCount(row[key])])) })) });
    out.attempts = factCount(value.attempts);
    out.calls = (Array.isArray(value.calls) ? value.calls : []).slice(0, 64).filter(call => call && typeof call === "object")
      .map(call => ({ ...Object.fromEntries(["id", "type", "status", "name", "query", "correlation"].filter(key => typeof call[key] === "string")
        .map(key => [key, factText(call[key], key === "query" ? 2000 : 200)])),
        ...(Object.hasOwn(call, "callId") ? { callId: factId(call.callId) } : {}),
        ...(Array.isArray(call.queries) ? { queries: call.queries.filter(q => typeof q === "string").slice(0, 20).map(q => factText(q, 2000)) } : {}),
        ...(call.error && typeof call.error.code === "string" ? { error: { code: factText(call.error.code, 100) } } : {}) }));
  }
  for (const item of (Array.isArray(value.results) ? value.results : []).slice(0, kind === "search" ? 10 : 1)) {
    const url = factUrl(item?.url), id = factId(item?.id);
    if (!url || !id || out.results.some(row => row.id === id)) continue;
    const row = { id, url, title: factText(item.title, 500), retrievedAt: factTime(item.retrievedAt), snippet: "" };
    for (const [key, max] of [["snippet", 2000], ["content", 24000]]) {
      if (typeof item[key] !== "string") continue;
      row[key] = factText(item[key], Math.min(max, budget.remaining)); budget.remaining -= row[key].length;
      if (row[key].length < item[key].length) out.projectionTruncated = true;
    }
    if (typeof item.truncated === "boolean") row.truncated = item.truncated;
    out.results.push(row);
  }
  for (const item of (Array.isArray(value.citations) ? value.citations : []).slice(0, 10)) {
    const url = factUrl(item?.url), sourceId = factId(item?.sourceId);
    if (!url || !sourceId || !out.results.some(row => row.id === sourceId && row.url === url)) continue;
    if (out.citations.some(row => row.sourceId === sourceId && row.url === url)) continue;
    // Host search/fetch supplies source citations, not answer-string offsets.
    out.citations.push({ callId: out.callId, sourceId, url, title: factText(item.title, 500), position: { state: "unknown", unit: "unknown" } });
  }
  if (value.error && typeof value.error === "object") out.error = {
    code: typeof value.error.code === "string" && /^(?:WEB_[A-Z_]+|ABORT_ERR)$/.test(value.error.code) ? value.error.code.slice(0, 100) : "WEB_OPERATION_FAILED",
    retryable: typeof value.error.retryable === "boolean" ? value.error.retryable : null,
    remoteExecution: factEnum(value.error.remoteExecution, ["unknown", "not_started"]),
  };
  return out;
}

const CACHE_CHANGES = ["baseline_unavailable", "binding_changed", "unknown", "history_rewritten", "history_appended", "history_shortened", "unchanged"];
const CACHE_REASONS = ["old_tool_result_compacted", "tool_result_stable_projection", "context_compacted", "compaction_request", "permission_changed", "tool_schema_changed", "instructions_changed", "context_coverage_changed", "steer_or_queue", "history_restored"];
const CACHE_FIELDS = ["prompt_tokens", "completion_tokens", "prompt_tokens_details.cached_tokens", "prompt_tokens_details.cache_write_tokens", "prompt_cache_hit_tokens", "cached_tokens", "input_tokens", "output_tokens", "input_tokens_details.cached_tokens", "input_tokens_details.cache_write_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"];
const enumList = (value, values, limit = 16) => [...new Set((Array.isArray(value) ? value : []).filter(item => values.includes(item)))].slice(0, limit);
function cacheFact(value, scope) {
  const identity = value?.identity;
  if (!value || value.version !== 1 || !factId(value.requestId) || !identity || !factId(identity.ownerSessionId)
    || scope?.ownerSessionId && identity.ownerSessionId !== scope.ownerSessionId
    || scope?.turnId && identity.turnId !== scope.turnId) return null;
  const prefix = value.prefix || {}, policy = value.policy || {}, coverage = value.contextCoverage || {}, usage = value.usage || {};
  const fields = ["prompt", "fresh", "read", "write", "output"], counts = Object.fromEntries(fields.map(key => [key, factCount(usage.counts?.[key])]));
  const conflicts = usage.conflicting === true || counts.prompt !== null && (counts.read !== null && counts.read > counts.prompt
    || counts.read !== null && counts.write !== null && counts.read + counts.write > counts.prompt);
  const complete = usage.reported === true && usage.complete === true && usage.state === "reported_complete" && usage.protocolTerminal === true
    && ["ended", "sdk_closed_after_terminal"].includes(value.bodyState) && !conflicts && [counts.prompt, counts.read, counts.output].every(count => count !== null);
  const wireField = field => ({ state: factEnum(field?.state, ["sent", "omitted", "unsupported", "unknown"]) });
  const requestElapsed = value => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : null;
  const rawLatency = value.latency;
  const latency = rawLatency?.version === 1 && rawLatency.basis === "actual_fetch" ? {
    version: 1, basis: "actual_fetch", purpose: factEnum(rawLatency.purpose, ["model_turn", "compaction", "unknown"]),
    ...Object.fromEntries(["requestPreparationMs", "responseHeadersMs", "firstByteMs", "firstModelEventMs", "firstReasoningMs",
      "firstToolCallMs", "firstOutputTextMs", "totalMs"].map(key => [key, requestElapsed(rawLatency[key])])),
    firstModelEventKind: factEnum(rawLatency.firstModelEventKind, ["reasoning", "text", "tool_call"], null),
  } : null;
  const hashes = (Array.isArray(prefix.messageHashes) ? prefix.messageHashes : []).slice(0, 128).map(factHash).filter(Boolean);
  const lengths = prefix.segmentLengths || {}, drift = prefix.drift || {};
  const messageLengths = (Array.isArray(lengths.messageUtf8Bytes) ? lengths.messageUtf8Bytes : []).slice(0, 128).map(factCount);
  const historyBytes = factCount(lengths.historyUtf8Bytes);
  const lengthsComplete = lengths.complete === true && prefix.hashesComplete === true && hashes.length === prefix.messageCount
    && hashes.length === prefix.messageHashes?.length && messageLengths.length === hashes.length
    && messageLengths.every(length => length !== null) && messageLengths.reduce((sum, length) => sum + length, 0) === historyBytes;
  const comparable = drift.comparable === true && lengthsComplete && value.bindingMatches === true
    && factId(identity.sourceId) !== null && factCount(identity.revision) !== null && factId(identity.model) !== null
    && ["openai-completions", "openai-responses", "anthropic-messages"].includes(identity.api) && factHash(identity.nativeSessionIdHash) !== null
    && factId(identity.provider) !== null && factHash(identity.cacheNamespaceHash) !== null && drift.cacheKeyChanged !== true;
  const driftNumber = name => comparable ? factCount(drift[name]) : null;
  const driftBoolean = name => comparable && typeof drift[name] === "boolean" ? drift[name] : null;
  return {
    version: 1, requestId: value.requestId, sequence: factCount(value.sequence), attempt: factCount(value.attempt),
    ...(factTime(value.startedAt) ? { startedAt: factTime(value.startedAt) } : {}),
    ownerVerification: scope?.ownerSessionId ? "verified" : "unverified",
    identity: { sourceId: factId(identity.sourceId), revision: factCount(identity.revision), api: factEnum(identity.api, ["openai-completions", "openai-responses", "anthropic-messages"]),
      model: factId(identity.model), provider: factId(identity.provider), cacheNamespaceHash: factHash(identity.cacheNamespaceHash),
      ownerSessionId: identity.ownerSessionId, nativeSessionIdHash: factHash(identity.nativeSessionIdHash), turnId: factId(identity.turnId) },
    httpStatus: Number.isInteger(value.httpStatus) && value.httpStatus >= 100 && value.httpStatus <= 599 ? value.httpStatus : null,
    bodyState: factEnum(value.bodyState, ["not_started", "reading", "ended", "interrupted", "cancelled", "sdk_closed_after_terminal", "transport_failed", "discarded_error"]),
    payloadObserved: value.payloadObserved === true, bindingMatches: typeof value.bindingMatches === "boolean" ? value.bindingMatches : null,
    ...(latency ? { latency } : {}),
    contextCoverage: { state: factEnum(coverage.state, ["complete", "partial", "unknown"]), source: factEnum(coverage.source, ["host_projection", "adapter_transform", "sdk_context"], null),
      ...Object.fromEntries(["includedMessages", "omittedMessages", "includedToolResults", "omittedToolResults"].map(key => [key, factCount(coverage[key])])), reasons: enumList(coverage.reasons, CACHE_REASONS) },
    declaredChangeReasons: enumList(value.declaredChangeReasons, CACHE_REASONS),
    prefix: { hashScope: prefix.hashScope === "hmac_sha256_runtime" ? prefix.hashScope : "unknown", systemHash: factHash(prefix.systemHash), toolsHash: factHash(prefix.toolsHash),
      messageHashes: hashes, messageCount: factCount(prefix.messageCount), hashesComplete: prefix.hashesComplete === true && hashes.length === prefix.messageHashes?.length,
      messageHashesOmitted: Math.max(0, (Array.isArray(prefix.messageHashes) ? prefix.messageHashes.length : 0) - hashes.length),
      previousRequestId: factId(prefix.previousRequestId), commonPrefixMessages: factCount(prefix.commonPrefixMessages), change: factEnum(prefix.change, CACHE_CHANGES),
      segmentLengths: { systemUtf8Bytes: factCount(lengths.systemUtf8Bytes), toolsUtf8Bytes: factCount(lengths.toolsUtf8Bytes), historyUtf8Bytes: historyBytes,
        messageUtf8Bytes: messageLengths, complete: lengthsComplete },
      drift: { comparable: Boolean(comparable), firstChangedRegion: comparable ? factEnum(drift.firstChangedRegion, ["system", "tools", "history", "none", "unknown"]) : "unknown",
        firstChangedMessageIndex: driftNumber("firstChangedMessageIndex"), stableHistoryUtf8Bytes: driftNumber("stableHistoryUtf8Bytes"),
        previousTailUtf8Bytes: driftNumber("previousTailUtf8Bytes"), currentTailUtf8Bytes: driftNumber("currentTailUtf8Bytes"), previousMessageCount: driftNumber("previousMessageCount"),
        cacheControlOnly: driftBoolean("cacheControlOnly"), cacheKeyChanged: typeof drift.cacheKeyChanged === "boolean" ? drift.cacheKeyChanged : null,
        semanticCommonPrefixMessages: driftNumber("semanticCommonPrefixMessages"), stableSemanticHistoryUtf8Bytes: driftNumber("stableSemanticHistoryUtf8Bytes"),
        cacheCheckpointsChanged: driftBoolean("cacheCheckpointsChanged") },
      observedChanges: enumList(prefix.observedChanges, ["system_changed", "tools_changed", ...CACHE_CHANGES]), rootCause: "unknown" },
    policy: { cacheWarming: factEnum(policy.cacheWarming, ["off", "on", "unknown"]), cacheWarmingScope: "extra_keepalive_only", providerCaching: "unknown",
      promptCacheKey: { ...wireField(policy.promptCacheKey), ...(factHash(policy.promptCacheKey?.hash) ? { hash: factHash(policy.promptCacheKey.hash) } : {}) },
      promptCacheRetention: { ...wireField(policy.promptCacheRetention), ...(["24h", "in-memory", "1h", "5m", "30m", "other"].includes(policy.promptCacheRetention?.value) ? { value: policy.promptCacheRetention.value } : {}) },
      promptCacheOptions: { ...wireField(policy.promptCacheOptions), mode: factEnum(policy.promptCacheOptions?.mode, ["explicit", "auto"], null), ttl: factEnum(policy.promptCacheOptions?.ttl, ["30m", "12h", "24h", "1h", "5m"], null) },
      cacheControl: { ...wireField(policy.cacheControl), count: factCount(policy.cacheControl?.count), locations: enumList(policy.cacheControl?.locations, ["system", "tools", "messages"]), ttl: enumList(policy.cacheControl?.ttl, ["1h", "5m"]) },
      supportBasis: policy.supportBasis === "installed_sdk_api" ? policy.supportBasis : "unknown", effect: "wire_fields_do_not_prove_provider_cache_or_billing" },
    usage: { reported: usage.reported === true, complete, state: complete ? "reported_complete" : usage.reported === true ? "reported_partial" : "not_reported",
      inputSemantics: factEnum(usage.inputSemantics, ["fresh_excludes_cache_read_and_write", "prompt_includes_cache_read_and_write"]), counts,
      ...(factCount(usage.reasoningTokens) !== null ? { reasoningTokens: factCount(usage.reasoningTokens) } : {}),
      rawFieldPresence: enumList(usage.rawFieldPresence, CACHE_FIELDS), breakdownComplete: complete && fields.every(key => counts[key] !== null), conflicting: conflicts,
      protocolTerminal: usage.protocolTerminal === true, cacheHitRatio: complete && counts.prompt > 0 ? counts.read / counts.prompt : null,
      cacheHitEvidence: complete ? counts.read > 0 ? "provider_reported_hit" : "provider_reported_zero_read" : "unknown",
      ttft: { clientFirstTextMs: typeof usage.ttft?.clientFirstTextMs === "number" && Number.isFinite(usage.ttft.clientFirstTextMs) && usage.ttft.clientFirstTextMs >= 0 ? usage.ttft.clientFirstTextMs : null, cacheEffect: "unknown" },
      billing: { state: "unknown", reason: "provider_billing_not_observed" } },
    ...(["payload_observation_unavailable", "response_observation_unavailable", "stream_observation_unavailable"].includes(value.observationIssue) ? { observationIssue: value.observationIssue } : {}),
  };
}

function hostBridgeWebEvent(event, scope) {
  const p = event?.params, n = p?.normalized;
  if (event?.type !== "notification" || event.method !== "mh/web_result" || p?.correlation !== "host_bridge"
    || !scope?.ownerSessionId || !scope.sessionId || !scope.turnId || p.ownerSessionId !== scope.ownerSessionId
    || p.sessionId !== scope.sessionId || p.turnId !== scope.turnId || p.threadId && p.threadId !== scope.sessionId
    || !["native_turn", "accepted_attempt"].includes(p.turnIdentity)
    || n?.kind !== "tool_result" || !["mh_web_search", "mh_web_fetch"].includes(n.name)) return null;
  return n;
}

function piEvidenceFacts(events, scope, includePi = true) {
  const web = new Map(), observations = new Map(), webOrder = new Map(), cacheSeen = new Set();
  for (const original of events || []) {
    const bridge = hostBridgeWebEvent(original, scope);
    const event = bridge || (includePi ? piEvents([original], scope)[0] : null);
    if (!event) continue;
    const result = webFact(event, scope, { remaining: 262144 });
    if (result) {
      if (bridge) { result.correlation = "host_bridge"; result.turnIdentity = original.params.turnIdentity; }
      if (!webOrder.has(result.callId)) webOrder.set(result.callId, webOrder.size);
      web.set(result.callId, result);
      if (web.size > WEB_RECORD_LIMIT) web.delete([...web.keys()].sort((a, b) => webOrder.get(a) - webOrder.get(b))[0]);
    }
    if (event.kind === "request_observation") {
      const row = cacheFact(event.observation, scope);
      if (row) {
        cacheSeen.add(row.requestId); observations.set(row.requestId, row);
        if (observations.size > CACHE_RECORD_LIMIT) observations.delete([...observations.values()].sort((a, b) => (a.sequence ?? -1) - (b.sequence ?? -1))[0].requestId);
      }
    }
  }
  const retainedWeb = [...web.values()].sort((a, b) => webOrder.get(a.callId) - webOrder.get(b.callId));
  // Upsert first. Duplicate callbacks must neither consume another display
  // budget nor reorder earlier citations. Give the newest retained facts room.
  let remaining = 262144;
  for (const row of retainedWeb.slice().reverse()) {
    if (typeof row.text === "string") {
      if (row.text.length > remaining) { row.text = row.text.slice(0, remaining); row.projectionTruncated = true; }
      remaining -= row.text.length;
    }
    for (const result of row.results) for (const key of ["snippet", "content"]) {
      if (typeof result[key] !== "string") continue;
      if (result[key].length > remaining) { result[key] = result[key].slice(0, remaining); row.projectionTruncated = true; }
      remaining -= result[key].length;
    }
  }
  return { webResults: retainedWeb, citations: retainedWeb.flatMap(result => result.citations), webResultsOmitted: webOrder.size - web.size,
    cacheObservations: [...observations.values()].sort((a, b) => (a.sequence ?? -1) - (b.sequence ?? -1)), cacheObservationsOmitted: cacheSeen.size - observations.size,
    cacheObservationCoverage: { limit: CACHE_RECORD_LIMIT, projectionOmitted: cacheSeen.size - observations.size, upstreamOmitted: null, upstreamCoverage: "unknown" } };
}

function piThoughts(events, scope) {
  const byId = new Map();
  const closedMessages = new Set();
  let autoIndex = 0;
  for (const event of piEvents(events, scope)) {
    if (event.kind === "thinking_delta" && typeof event.text === "string" && event.text) {
      if (closedMessages.has(event.messageIndex)) continue;
      const id = `thought_${event.messageIndex ?? 0}_${event.contentIndex ?? 0}`;
      const rec = byId.get(id) || { deltas: [], final: null };
      rec.deltas.push(event.text);
      byId.set(id, rec);
    } else if (event.kind === "thinking_end" && typeof event.text === "string") {
      if (closedMessages.has(event.messageIndex)) continue;
      const id = `thought_${event.messageIndex ?? 0}_${event.contentIndex ?? 0}`;
      const rec = byId.get(id) || { deltas: [], final: null };
      rec.final = event.text;
      byId.set(id, rec);
    } else if (event.kind === "thinking_message" && (Array.isArray(event.blocks) || Array.isArray(event.thoughts))) {
      const msgIdx = event.messageIndex ?? (++autoIndex);
      // message_end is the SDK's authoritative snapshot, including on failure.
      // Original content indexes prevent text/tool blocks from shifting thought IDs.
      const blocks = Array.isArray(event.blocks) ? event.blocks
        : event.thoughts.map((text, contentIndex) => ({ contentIndex, text }));
      if (event.authoritative === true) {
        closedMessages.add(msgIdx);
        const keep = new Set(blocks.map(b => `thought_${msgIdx}_${b.contentIndex}`));
        for (const id of byId.keys()) if (id.startsWith(`thought_${msgIdx}_`) && !keep.has(id)) byId.delete(id);
      }
      for (const block of blocks) {
        if (!block || !Number.isSafeInteger(block.contentIndex) || block.contentIndex < 0 || typeof block.text !== "string") continue;
        const id = `thought_${msgIdx}_${block.contentIndex}`;
        byId.set(id, { deltas: [], final: block.text });
      }
    }
  }
  const thoughts = [];
  for (const [id, rec] of byId) {
    const text = String(rec.final != null ? rec.final : rec.deltas.join("")).trim();
    if (text) thoughts.push({ id, text });
  }
  return thoughts;
}

const PI_COMPACTION_REASON = {
  pre_prompt_threshold: "上下文达到设定的压缩阈值，发送前自动压缩",
  threshold: "上下文达到设定的压缩阈值，自动压缩",
  overflow: "上下文超出模型窗口，自动压缩后重试",
  manual: "手动压缩",
};
// A context compaction inside a Pi turn, shown as one step of that turn.
// The adapter reports its own pre-prompt compaction (`compaction_start` /
// `compaction_end`) around the SDK's events (`native_event.compaction`); both
// describe the same operation, so one step stays open until either ends it.
function piCompactionStep(byId, state, event) {
  const sdk = event.kind === "native_event" && event.compaction && typeof event.compaction === "object" ? event.compaction : null;
  const own = event.kind === "compaction_start" || event.kind === "compaction_end";
  if (!sdk && !own) return false;
  const starting = sdk ? sdk.phase === "start" : event.kind === "compaction_start";
  const reason = (sdk ? sdk.reason : event.reason) || null;
  if (starting) {
    if (state.open) return true;
    const id = `compaction_${++state.count}`;
    state.open = id; state.ownOpen = own;
    byId.set(id, { id, name: "contextCompaction", kind: "contextCompaction", type: "contextCompaction", summary: "上下文", title: "上下文",
      detail: PI_COMPACTION_REASON[reason] || "压缩上下文", output: "", command: "", cwd: "", exitCode: null, durationMs: null,
      files: [], diffs: [], reads: [], locations: [], status: "running", compaction: { reason, outcome: null } });
    return true;
  }
  const step = state.open && byId.get(state.open);
  if (!step) return true;
  const outcome = sdk ? sdk.outcome : event.aborted ? "aborted" : event.error ? "failed" : "completed";
  // The adapter's end follows the SDK's and closes the step; it supplies the
  // outcome only when the SDK reported none.
  if (own || !state.ownOpen) state.open = null;
  if (step.compaction.outcome) return true;
  const error = String((sdk ? sdk.error : event.error) || "").trim();
  const why = PI_COMPACTION_REASON[step.compaction.reason] || "压缩上下文";
  byId.set(step.id, { ...step, status: outcome === "completed" ? "done" : outcome === "aborted" ? "interrupted" : "failed",
    compaction: { ...step.compaction, outcome },
    detail: outcome === "completed" ? `${why}；已完成，较早的内容换成了摘要`
      : outcome === "aborted" ? `${why}；已中断，上下文没有压缩`
      : `${why}；压缩失败${error ? `：${error}` : ""}。上下文没有压缩，下一轮达到阈值时会再试；可在设置 → Pi 上下文里调整阈值或关闭自动压缩` });
  return true;
}

// Chronology is available only from the adapter's indexed, sequenced events.
// Old imported histories retain their legacy projection instead of a guessed order.
function piActivity(events, scope, tools) {
  const rows = new Map(), toolById = new Map(tools.map(t => [t.id, t]));
  const relevant = new Set(["thinking_delta", "thinking_end", "thinking_message", "message_delta", "message_snapshot", "tool_start", "tool_progress", "tool_result", "answer_snapshot"]);
  const validIndex = n => Number.isSafeInteger(n) && n >= 0;
  let lastSequence = -1, observed = false, answer = null;
  const frozen = new Set(), closedMessages = new Set();
  function block(type, event, contentIndex, text, snapshot) {
    const id = `${type}_${event.messageIndex}_${contentIndex}`;
    let row = rows.get(id);
    if (!row) {
      row = { id, type, sequence: event.sequence, messageIndex: event.messageIndex, contentIndex,
        text: "", ...(type === "text" ? { phase: "partial" } : {}) };
      rows.set(id, row);
    }
    if (snapshot) { row.text = text; frozen.add(id); }
    else if (!frozen.has(id)) row.text += text;
  }
  for (const event of piEvents(events, scope)) {
    if (!relevant.has(event.kind)) continue;
    const throughSequence = event.coalescedThroughSequence ?? event.sequence;
    if (!validIndex(event.sequence) || !validIndex(throughSequence) || throughSequence < event.sequence || event.sequence <= lastSequence) return {};
    lastSequence = throughSequence; observed = true;
    if (["thinking_delta", "thinking_end", "message_delta"].includes(event.kind)) {
      if (!validIndex(event.messageIndex) || !validIndex(event.contentIndex) || typeof event.text !== "string") return {};
      const type = event.kind.startsWith("thinking") ? "thought" : "text";
      if (!closedMessages.has(`${type}_${event.messageIndex}`)) block(type, event, event.contentIndex, event.text, event.kind === "thinking_end");
    } else if (event.kind === "thinking_message" || event.kind === "message_snapshot") {
      if (!validIndex(event.messageIndex) || event.authoritative !== true || !Array.isArray(event.blocks)
        || event.blocks.some(b => !b || !validIndex(b.contentIndex) || typeof b.text !== "string")
        || new Set(event.blocks.map(b => b.contentIndex)).size !== event.blocks.length) return {};
      if (event.kind === "message_snapshot" && !Array.isArray(event.contentBlocks)
        && event.blocks.some(b => !rows.has(`text_${event.messageIndex}_${b.contentIndex}`))) return {};
      if (event.kind === "message_snapshot" && Array.isArray(event.contentBlocks)) {
        // A single authoritative SDK content array proves the relative order of
        // blocks first seen at message_end, even without any streaming deltas.
        const blocks = event.contentBlocks;
        if (blocks.some(b => !b || !["thought", "text"].includes(b.type) || !validIndex(b.contentIndex) || typeof b.text !== "string")
          || new Set(blocks.map(b => b.contentIndex)).size !== blocks.length) return {};
        const keep = new Set(blocks.map(b => `${b.type}_${event.messageIndex}_${b.contentIndex}`));
        for (const [id, row] of rows) if (["thought", "text"].includes(row.type) && row.messageIndex === event.messageIndex && !keep.has(id)) rows.delete(id);
        for (const type of ["thought", "text"]) closedMessages.add(`${type}_${event.messageIndex}`);
        for (const b of [...blocks].sort((a, b) => a.contentIndex - b.contentIndex)) block(b.type, event, b.contentIndex, b.text, true);
      }
      const type = event.kind === "thinking_message" ? "thought" : "text";
      closedMessages.add(`${type}_${event.messageIndex}`);
      const keep = new Set(event.blocks.map(b => `${type}_${event.messageIndex}_${b.contentIndex}`));
      for (const [id, row] of rows) if (row.type === type && row.messageIndex === event.messageIndex && !keep.has(id)) rows.delete(id);
      for (const b of event.blocks) block(type, event, b.contentIndex, b.text, true);
      if (event.stopReason === "toolUse") for (const row of rows.values()) {
        if (row.type === "text" && row.messageIndex === event.messageIndex) row.phase = "commentary";
      }
    } else if (event.kind === "tool_start") {
      if (typeof event.toolCallId !== "string" || !toolById.has(event.toolCallId)) return {};
      const id = `tool_${event.toolCallId}`;
      if (!rows.has(id)) rows.set(id, { id, type: "tool", itemId: event.toolCallId, sequence: event.sequence });
    } else if (event.kind === "tool_result" || event.kind === "tool_progress") {
      if (!rows.has(`tool_${event.toolCallId}`)) return {};
    } else if (event.kind === "answer_snapshot") {
      if (event.authoritative !== true || typeof event.text !== "string" || !Array.isArray(event.messageIndices)
        || event.messageIndices.some(n => !validIndex(n)) || new Set(event.messageIndices).size !== event.messageIndices.length) return {};
      answer = event;
    }
  }
  if (!observed) return {};
  const result = {}, all = [...rows.values()].filter(r => r.type === "tool" || r.text);
  for (const row of all) if (row.type === "tool") row.status = toolById.get(row.itemId)?.status || "unknown";
  let answerMappingComplete = null, answerTextOmitted = false;
  if (answer) {
    const accepted = answer.messageIndices.flatMap(mi => all.filter(r => r.type === "text" && r.messageIndex === mi).sort((a, b) => a.contentIndex - b.contentIndex));
    answerMappingComplete = accepted.map(r => r.text).join("") === answer.text;
    const final = answer.phase === "final" && answer.status === "completed" && answer.executionEnded === true;
    for (const row of accepted) { row.phase = final && answerMappingComplete ? "final" : "partial"; row.status = answer.status; }
    const key = final ? "final" : "partial";
    if (answer.text.length <= 1048576) result[`${key}Text`] = answer.text;
    else answerTextOmitted = true;
    result[`${key}ActivityIds`] = answerMappingComplete ? accepted.map(r => r.id) : [];
    result[`${key}ActivityId`] = answerMappingComplete && accepted.length ? accepted[accepted.length - 1].id : null;
  }
  const kept = all.slice(-256);
  let remaining = 262144, truncatedTextChars = 0;
  for (let i = kept.length - 1; i >= 0; i--) if (typeof kept[i].text === "string") {
    const original = kept[i].text.length;
    if (original > remaining) {
      kept[i] = { ...kept[i], text: remaining ? kept[i].text.slice(-remaining) : "", textTruncated: true };
      truncatedTextChars += original - remaining;
    }
    remaining -= Math.min(original, remaining);
  }
  result.activity = kept;
  result.activityCoverage = { source: "sequenced-canonical-events", entryLimit: 256, textLimit: 262144,
    omittedEntries: all.length - kept.length, truncatedTextChars, answerMappingComplete, answerTextOmitted,
    complete: all.length === kept.length && truncatedTextChars === 0 && answerMappingComplete !== false && !answerTextOmitted };
  return result;
}

function piTools(events, scope) {
  const display = (value) => {
    if (value == null) return "";
    if (typeof value === "string") return value.slice(0, 32768);
    if (Array.isArray(value.content)) return value.content.filter((p) => p.type === "text").map((p) => p.text || "").join("\n").slice(0, 32768);
    return JSON.stringify(value).slice(0, 32768);
  };
  const byId = new Map();
  const compactions = { count: 0, open: null };
  for (const event of piEvents(events, scope)) {
    if (piCompactionStep(byId, compactions, event)) continue;
    if (event.kind === "tool_progress") {
      const old = byId.get(event.toolCallId);
      if (old?.status === "running" && event.outputMode === "snapshot" && typeof event.output === "string") {
        byId.set(old.id, { ...old, progress: event.output.slice(0, 32768),
          outputTruncated: event.outputTruncated === true || event.output.length > 32768 });
      }
      continue;
    }
    if (event.kind !== "tool_start" && event.kind !== "tool_result") continue;
    const id = event.toolCallId;
    if (!id) continue;
    if (event.kind === "tool_start" && byId.has(id) && ["done", "failed", "interrupted"].includes(byId.get(id).status)) continue;
    const name = event.name || (byId.get(id) && byId.get(id).name) || "tool";
    const kind = name === "mh_read_file" || name === "mh_read_files" || name === "mh_list_directory" ? "read"
      : name === "mh_write_file" ? "edit"
      : name === "mh_run_command" ? "commandExecution"
      : name;
    const old = byId.get(id) || {
      id, name, kind, type: kind,
      summary: event.title || name || "工具",
      title: event.title || name || "工具",
      detail: "", output: "",
      command: "", cwd: "", exitCode: null, durationMs: null,
      files: [], diffs: [], reads: [], locations: []
    };
    const args = event.kind === "tool_start" && event.detail && typeof event.detail === "object" && !Array.isArray(event.detail) ? event.detail : null;
    if (args) {
      if (name === "mh_run_command" && typeof args.command === "string") {
        old.command = args.command;
        old.summary = args.command;
        old.title = args.command;
      } else if (name === "mh_read_files" && Array.isArray(args.files) && args.files.length <= 4
        && args.files.every(f => f && typeof f.path === "string" && f.path)) {
        old.reads = args.files.map((f, index) => ({ type: "read", index, path: f.path, status: "running" }));
        old.locations = args.files.map(f => ({ path: f.path, ...(Number.isSafeInteger(f.offset) && f.offset >= 1 ? { line: f.offset } : {}) }));
        old.readBatch = { requested: old.reads.length, completed: 0, failed: 0, notStarted: 0 };
        old.summary = old.title = args.files.map(f => f.path).join("、");
      } else if ((name === "mh_read_file" || name === "mh_list_directory") && typeof args.path === "string") {
        const p = args.path || ".";
        old.summary = p;
        old.title = p;
        if (!old.reads.some((r) => r.path === p)) old.reads.push({ type: "read", path: p });
        if (!old.locations.some((l) => l.path === p)) old.locations.push({ path: p });
      } else if (name === "mh_write_file" && typeof args.path === "string") {
        const p = args.path;
        old.summary = p;
        old.title = p;
        if (!old.files.some((f) => f.path === p)) old.files.push({ path: p, kind: "update", diff: "", changeState: "attempted" });
        if (!old.locations.some((l) => l.path === p)) old.locations.push({ path: p });
      } else if (name === "mh_delegate_tasks" && Array.isArray(args.tasks)) {
        const children = args.tasks.slice(0, 32).map((t, index) => ({
          index,
          title: factText(t?.title, 80) || `子任务 ${index + 1}`,
          role: factText(t?.role, 24) || null,
          mode: factText(t?.mode, 16) || null,
          status: "running",
          provenance: "host",
        }));
        old.summary = old.title = children.length <= 3
          ? children.map(c => c.title).join("、")
          : `${children.slice(0, 2).map(c => c.title).join("、")} 等 ${children.length} 个子代理`;
        old.collaboration = { source: "pi-managed", tool: name, provenance: "host", children };
      } else if (name === "mh_spawn_agent") {
        const child = {
          index: 0,
          title: factText(args.title, 80) || "子任务",
          role: factText(args.role, 24) || null,
          mode: factText(args.mode, 16) || null,
          status: "preparing",
          provenance: "host",
        };
        old.summary = old.title = child.title;
        old.collaboration = { source: "pi-managed", tool: name, provenance: "host", children: [child] };
      } else if (name === "mh_wait_agents" && Array.isArray(args.sessionIds)) {
        const ids = args.sessionIds.slice(0, 32).map(x => factText(x, 200)).filter(Boolean);
        old.summary = old.title = ids.length ? `等待 ${ids.length} 个子代理` : "等待子代理";
        old.collaboration = {
          source: "pi-managed",
          tool: name,
          provenance: "host",
          children: ids.map((sid, index) => ({ index, sessionId: sid, status: "running", provenance: "host" })),
        };
      } else if (name === "mh_read_agent_result") {
        const sid = factText(args.sessionId, 200) || null;
        old.summary = old.title = sid ? `读取子代理输出 (${sid})` : "读取子代理输出";
        old.collaboration = { source: "pi-managed", tool: name, provenance: "host", sessionId: sid, children: [] };
      } else if (name === "AskUserQuestion" && Array.isArray(args.questions)) {
        const count = args.questions.length;
        const first = factText(args.questions[0]?.header || args.questions[0]?.question, 56);
        old.summary = old.title = count > 1 && first ? `${first} 等 ${count} 个问题` : (first || `询问 ${count || 1} 个问题`);
      } else if (name === "mh_load_skill" && typeof args.name === "string") {
        const skillName = factText(args.name, 80) || "技能";
        old.summary = old.title = skillName;
      }
    }
    const resText = event.kind === "tool_result" ? display(event.result) : "";
    const rawDetail = resText || (args ? display(args) : display(event.detail)) || old.detail;
    const rawOutput = event.kind === "tool_result" ? resText : old.output;
    const clipKeepEnds = (text, max, headLen) => {
      const s = String(text || "");
      if (s.length <= max) return s;
      const tailLen = Math.max(512, max - headLen - 48);
      return `${s.slice(0, headLen)}\n…[已折叠 ${s.length - headLen - tailLen} 字符]…\n${s.slice(-tailLen)}`;
    };
    const detailText = clipKeepEnds(rawDetail, 4000, 1400);
    const outputText = clipKeepEnds(rawOutput, 8000, 2400);
    if ((name === "mh_delegate_tasks" || name === "mh_spawn_agent" || name === "mh_wait_agents" || name === "mh_read_agent_result")
      && event.kind === "tool_result") {
      let details = event.result?.details && typeof event.result.details === "object" && !Array.isArray(event.result.details)
        ? event.result.details : null;
      if (!details && resText && resText.trim().startsWith("{")) {
        try {
          const parsed = JSON.parse(resText);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) details = parsed;
        } catch (_) {}
      }
      if (details) {
        const normalizeChild = (c, index) => {
          const prev = old.collaboration?.children?.[index] || {};
          return {
            index: Number.isSafeInteger(c?.index) ? c.index : index,
            sessionId: factText(c?.sessionId, 200) || prev.sessionId || null,
            taskId: factText(c?.taskId, 200) || prev.taskId || null,
            title: factText(c?.title, 80) || prev.title || null,
            role: factText(c?.role, 24) || prev.role || null,
            mode: factText(c?.executionMode || c?.mode, 16) || prev.mode || null,
            status: factText(c?.status, 32) || "unknown",
            provenance: "host",
            model: factText(c?.model, 120) || null,
            effort: factText(c?.effort, 24) || null,
            bindingBasis: factText(c?.bindingBasis, 48) || null,
            conclusion: factText(c?.structured?.conclusion, 400) || factText(c?.text, 240) || "",
            evidenceRefs: Array.isArray(c?.structured?.evidenceRefs) ? c.structured.evidenceRefs.slice(0, 8).map(r => factText(r, 160)).filter(Boolean) : [],
            unresolved: Array.isArray(c?.structured?.unresolved) ? c.structured.unresolved.slice(0, 4).map(u => factText(u, 200)).filter(Boolean) : [],
            error: factText(c?.error, 300) || "",
            textTruncated: c?.textTruncated === true,
          };
        };
        if (Array.isArray(details.children)) {
          old.collaboration = {
            source: "pi-managed",
            tool: name,
            provenance: "host",
            state: factText(details.state, 32) || null,
            children: details.children.slice(0, 32).map(normalizeChild),
          };
        } else if (name === "mh_spawn_agent") {
          old.collaboration = {
            source: "pi-managed",
            tool: name,
            provenance: "host",
            state: factText(details.status, 32) || null,
            children: [normalizeChild(details, 0)],
          };
        } else if (name === "mh_read_agent_result") {
          old.collaboration = {
            source: "pi-managed",
            tool: name,
            provenance: "host",
            sessionId: factText(details.sessionId, 200) || old.collaboration?.sessionId || null,
            title: factText(details.title, 80) || null,
            offset: Number.isSafeInteger(details.offset) ? details.offset : 0,
            totalLength: Number.isSafeInteger(details.totalLength) ? details.totalLength : null,
            children: [],
          };
        }
      }
    }
    if (name === "mh_read_files" && event.kind === "tool_result" && old.readBatch) {
      const results = Array.isArray(event.result?.details?.items) ? event.result.details.items.slice(0, 4) : [];
      old.reads = old.reads.map((read, index) => {
        const item = results.find(r => r && r.index === index && r.path === read.path);
        const status = ["completed", "failed", "not_started"].includes(item?.status) ? item.status : "unknown";
        const page = item?.page && Object.fromEntries(["totalLines", "nextOffset", "nextColumn"]
          .filter(k => item.page[k] === null || Number.isSafeInteger(item.page[k]) && item.page[k] >= 0).map(k => [k, item.page[k]]));
        const error = item?.error && { code: factText(item.error.code, 128), message: factText(item.error.message, 1024) };
        return { ...read, status, ...(page ? { page } : {}), ...(error ? { error } : {}) };
      });
      old.locations = old.locations.map((location, index) => ({ ...location, status: old.reads[index].status }));
      old.readBatch = { requested: old.reads.length, completed: old.reads.filter(r => r.status === "completed").length,
        failed: old.reads.filter(r => r.status === "failed").length, notStarted: old.reads.filter(r => r.status === "not_started").length,
        unknown: old.reads.filter(r => r.status === "unknown").length };
    }
    let exitCode = old.exitCode;
    if (name === "mh_run_command" && resText) {
      const m = /^Exit code:\s*(-?\d+)/i.exec(resText);
      if (m) exitCode = Number(m[1]);
    }
    if (name === "mh_write_file" && !old.files.length && resText) {
      const m = /^Wrote\s+(.+)$/i.exec(resText.trim());
      if (m && m[1]) {
        const p = m[1].trim();
        old.summary = p;
        old.title = p;
        old.files.push({ path: p, kind: "update", diff: "" });
        old.locations.push({ path: p });
      }
    }
    const durationMs = Number.isFinite(event.durationMs) ? event.durationMs : old.durationMs;
    const status = event.kind === "tool_start" ? "running" : event.status === "failed" || event.result?.isError === true ? "failed" : "done";
    if (name === "mh_write_file") old.files = old.files.map(file => ({ ...file,
      changeState: status === "done" ? "confirmed" : status === "failed" ? "failed" : "attempted" }));
    byId.set(id, { ...old, detail: detailText, output: outputText, exitCode, durationMs, status });
  }
  return [...byId.values()];
}

function textFromEvents(engine, events, scope, protocol) {
  if (protocol === "pi-sdk") {
    const messages = new Map();
    let legacy = 0;
    for (const event of piEvents(events, scope)) {
      const indexed = Number.isSafeInteger(event.messageIndex) && event.messageIndex >= 0;
      if (event.kind === "message_delta" && typeof event.text === "string") {
        const id = indexed ? `message_${event.messageIndex}` : `legacy_${++legacy}`;
        messages.set(id, (messages.get(id) || "") + event.text);
      } else if (event.kind === "message_snapshot" && event.authoritative === true && indexed && typeof event.text === "string") {
        // Correct only this SDK message, retaining prior tool commentary and
        // allowing an explicitly empty final snapshot to replace its deltas.
        messages.set(`message_${event.messageIndex}`, event.text);
      }
    }
    return [...messages.values()].join("");
  }
  if (useAcp(engine, protocol)) return assembleGrokText(events, scope);
  return assembleAgentText(events, scope, { separateAsync: true });
}

function isChatItemType(type) {
  const t = String(type || "").toLowerCase().replace(/[_-]/g, "");
  return t === "agentmessage" || t === "usermessage";
}

function skipItemType(type) {
  const t = String(type || "").toLowerCase();
  if (!t) return true;
  if (isChatItemType(t)) return true;
  return t.includes("reason") || t.includes("progress");
}

const browseOps = new Set(RESOURCE_TOOLS.find(t => t.name === "mh_browse").inputSchema.properties.op.enum);
const browserTools = new Map([...browseOps, "close"].map(op => ["browser_" + op.replace(/Tab$/, "_tab").replace(/At$/, "_at"), op]));
// Sparse ACP updates may carry the input after the tool name. Keep only the
// wire identity on the in-memory row, never the input or a global call ID.
const browserCalls = new WeakMap();
function projectBrowserAction(row, call, acp = false) {
  const previous = browserCalls.get(row);
  let server = call.server ?? (acp ? call.serverName : undefined) ?? previous?.server;
  let tool = call.tool ?? (acp ? call.toolName : undefined) ?? previous?.tool;
  if (acp && !tool && typeof call.title === "string") {
    if (["execute", "commandExecution", "terminal"].includes(call.kind)) return false;
    tool = call.title.replace(/^(?:MCP Tool|Tool|Run) /, "");
    const pair = /^(mh_context_evidence|mh_browser)\s*[/:.]\s*(\w+)$/.exec(tool);
    if (pair && (server == null || server === pair[1])) {
      server = pair[1];
      tool = pair[2];
    }
  }
  if (typeof tool !== "string") return false;
  const full = /^mcp__(mh_context_evidence|mh_browser)__(\w+)$/.exec(tool);
  if (full && (server == null || server === full[1])) {
    server = full[1];
    tool = full[2];
  }
  const expected = tool === "mh_browse" ? "mh_context_evidence" : browserTools.has(tool) ? "mh_browser" : null;
  // An unqualified ACP title is enough to suppress a raw input preview,
  // never enough to attribute a browser operation to this session.
  if (!expected || (server !== expected && !(acp && server == null))) {
    if (previous) {
      browserCalls.delete(row);
      delete row.browserAction;
    }
    return false;
  }
  browserCalls.set(row, { server, tool });
  const title = server ? server + " / " + tool : tool;
  if ("summary" in row) {
    row.summary = title;
    row.detail = "";
  } else {
    row.title = title;
    row.progress = "";
    if (acp && !previous) {
      row.locations = [];
      row.texts = [];
      row.diffs = [];
      row.output = "";
    }
  }
  const input = acp ? call.rawInput : call.arguments;
  const requested = input && typeof input === "object" && Object.hasOwn(input, "op") ? input.op : null;
  const op = tool === "mh_browse" ? (browseOps.has(requested) ? requested : null) : browserTools.get(tool);
  if (server && op) row.browserAction = { op };
  return true;
}

// Both projections must intercept private receipts before generic diagnostics.
// Question cards live in userInputs. Native Computer Use can return scripts,
// screenshots and page text, and does not operate the Huixin browser session.
const privateMcpCalls = new WeakSet();
function isDirectQuestion(raw) {
  const server = raw.server === "mh_context_evidence";
  return (server && raw.tool === "huixin_ask_user") ||
    ((server || raw.server == null) && raw.tool === "mcp__mh_context_evidence__huixin_ask_user");
}

function computerUseOp(raw) {
  if (raw.server != null && raw.server !== "cua_repl") return null;
  if (raw.server === "cua_repl" && (raw.tool === "js" || raw.tool === "js_reset")) return raw.tool;
  if (raw.tool === "mcp__cua_repl__js") return "js";
  if (raw.tool === "mcp__cua_repl__js_reset") return "js_reset";
  return null;
}

function computerUseIssue(raw) {
  const first = raw.result?.content?.[0];
  const error = typeof raw.error === "string" ? raw.error : raw.error?.message;
  for (const message of [error, first?.type === "text" && first.text]) {
    if (typeof message !== "string") continue;
    if (message.startsWith("The browser access host is unavailable")) return "browser_unavailable";
    if (message.startsWith("Computer Use native pipe is unavailable")) return "desktop_unavailable";
  }
  return null;
}

function projectPrivateCodexCall(method, params, rows, byId, summary, scope) {
  if (method === "turn/completed" && Array.isArray(params.turn?.items)) {
    for (const item of params.turn.items) {
      if (!item) continue;
      if ((item.type || item.kind) !== "mcpToolCall" && !byId.get(String(item.id))?.computerUse) continue;
      if (item.threadId && item.threadId !== (params.threadId || params.turn.threadId)) continue;
      if (item.turnId && item.turnId !== (params.turnId || params.turn.id)) continue;
      projectPrivateCodexCall("item/completed", { item }, rows, byId, summary, scope);
    }
    return false;
  }
  if (method === "item/mcpToolCall/progress") {
    if (privateMcpCalls.has(byId.get(String(params.itemId))) || isDirectQuestion(params)) return true;
    if (!computerUseOp(params)) return false;
    // A joined stream can lack item/started. Remember the exact identity for
    // a later receipt without retaining any progress text.
    if (!params.itemId) return true;
    const item = { id: params.itemId, type: "mcpToolCall", server: params.server, tool: params.tool };
    return projectPrivateCodexCall("item/started", { item }, rows, byId, summary, scope);
  }
  if (method !== "item/started" && method !== "item/completed") return false;
  const raw = params.item;
  const type = raw?.type || raw?.kind;
  if (!raw || (type && type !== "mcpToolCall")) return false;
  const id = String(raw.id || params.itemId || "item_" + rows.length);
  let row = byId.get(id);
  const op = computerUseOp(raw);
  const threadId = params.threadId || scope?.threadId, turnId = params.turnId || scope?.turnId;
  if ((row?.computerUse || op) &&
    ((raw.threadId && threadId && raw.threadId !== threadId) || (raw.turnId && turnId && raw.turnId !== turnId))) return true;
  if (!privateMcpCalls.has(row)) {
    if (type !== "mcpToolCall") return false;
    if (!op && !isDirectQuestion(raw)) return false;
    const title = !op ? "向用户提问" : op === "js_reset" ? "重置 Computer Use" : "Computer Use";
    if (summary) {
      if (!row) {
        row = { id, kind: "mcpToolCall", status: "running" };
        byId.set(id, row);
        rows.push(row);
      }
      row.summary = title;
      row.detail = "";
    } else {
      row = ensureItem(rows, byId, id, "mcpToolCall");
      row.type = "mcpToolCall";
      row.title = title;
      row.progress = "";
      delete row.detail;
      delete row.error;
    }
    if (op) row.computerUse = { op };
    privateMcpCalls.add(row);
  }
  if (method === "item/completed") {
    const status = raw.status || params.status || "completed";
    const terminal = ["completed", "failed", "declined", "interrupted", "cancelled", "canceled"].includes(status) ? status : "failed";
    const failed = raw.result?.isError === true || raw.error != null;
    if (row.computerUse && !row.computerUse.issue && (failed || status === "failed" || status === "error")) {
      const issue = computerUseIssue(raw);
      if (issue) row.computerUse.issue = issue;
    }
    if (row.status === "failed") return true;
    if (!summary && raw.result?.isError === true) row.transportStatus = terminal;
    row.status = failed ? "failed" : summary && terminal === "completed" ? "done" : terminal;
  }
  return true;
}

function toolsFromEvents(engine, events, protocol, scope) {
  if (protocol === "pi-sdk") {
    return piTools(events, scope).map((t) => ({
      id: t.id,
      name: t.name,
      kind: t.kind,
      summary: t.summary,
      title: t.title,
      detail: clip(t.detail, 1200),
      status: t.status,
      ...(t.exitCode != null ? { exitCode: t.exitCode } : {}),
      ...(t.durationMs != null ? { durationMs: t.durationMs } : {}),
    }));
  }
  const tools = [];
  const byId = new Map();
  for (const event of events || []) {
    if (event.type !== "notification") continue;
    const method = event.method;
    const params = event.params || {};
    if (!inExecScope(engine, params, scope, protocol)) continue;
    if (useAcp(engine, protocol)) {
      if (method !== "session/update") continue;
      const update = params.update || {};
      if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") continue;
      const id = String(update.toolCallId || update.tool_call_id || update.id || `tool_${tools.length}`);
      let tool = byId.get(id);
      if (!tool) {
        tool = { id, kind: update.kind || "tool", summary: update.title || update.kind || "工具", detail: "", status: "running" };
        byId.set(id, tool);
        tools.push(tool);
      }
      if (update.title) tool.summary = String(update.title);
      if (update.kind) tool.kind = String(update.kind);
      if (update.status) tool.status = String(update.status);
      if (projectBrowserAction(tool, update, true)) continue;
      if ((update.kind === "terminal" || /terminal/i.test(String(update.title || ""))) && !String(tool.summary).includes("未支持")) {
        tool.summary = `${tool.summary}（终端能力未支持）`;
      }
      const extra = update.locations || update.content || update.rawInput;
      if (extra) {
        const raw = typeof extra === "string" ? extra : JSON.stringify(extra);
        tool.detail = raw.length > 4000 ? raw.slice(0, 4000) : raw;
      }
      continue;
    }
    if ((protocol === "codex" || engine === "codex") && projectPrivateCodexCall(method, params, tools, byId, true, scope)) continue;
    if (method === "item/started" && params.item) {
      const item = params.item;
      if (skipItemType(item.type)) continue;
      const id = String(item.id || `item_${tools.length}`);
      if (byId.has(id)) continue;
      const tool = {
        id,
        kind: item.type || "tool",
        summary: item.type === "commandExecution"
          ? (item.command ? `命令 ${item.command}` : "执行命令")
          : (item.type === "fileChange" ? "文件变更" : String(item.type || "工具")),
        detail: item.command
          ? String(item.command)
          : (item.changes || []).map((c) => c && c.path).filter(Boolean).join("\n"),
        status: "running",
      };
      if (item.type === "mcpToolCall") projectBrowserAction(tool, item);
      byId.set(id, tool);
      tools.push(tool);
    }
    if (method === "item/completed" && params.item && params.item.id && byId.has(params.item.id)) {
      const tool = byId.get(params.item.id);
      const browser = params.item.type === "mcpToolCall" && projectBrowserAction(tool, params.item);
      tool.status = browser && (params.item.result?.isError === true || params.item.status === "failed") ? "failed" : "done";
    }
  }
  return tools;
}

function describeApproval(engine, req, protocol) {
  const params = (req && req.params) || {};
  if (req?.method === "mh/browser/access") return { action: "使用对话浏览器", command: "", files: [], reason: params.reason || "" };
  if (protocol === "pi-sdk") return { action: params.title || params.toolName || "受控工具请求", command: params.command || "", files: params.path ? [params.path] : [], reason: params.reason || "本次授权仅允许这一项工具操作" };
  if (!useAcp(engine, protocol)) {
    const recorded = req.itemIndex && typeof req.itemIndex.get === "function" ? req.itemIndex.get(params.itemId) : req.recorded;
    if (recorded && recorded.kind === "command") {
      return {
        action: "执行命令",
        command: params.command || recorded.command || "",
        files: [],
        reason: params.reason || "",
      };
    }
    if (recorded && recorded.kind === "fileChange") {
      return {
        action: "修改文件",
        command: "",
        files: recorded.paths || [],
        reason: params.reason || "",
      };
    }
    return {
      action: req.method && String(req.method).includes("fileChange") ? "修改文件" : "执行命令",
      command: params.command || "",
      files: [],
      reason: params.reason || "",
    };
  }
  const tool = params.toolCall || {};
  return {
    action: tool.title || tool.kind || "权限请求",
    command: "",
    files: collectPaths(params),
    reason: params.reason || "",
  };
}

function nativeErrorText(turn) {
  if (!turn) return null;
  const completedErr = turn.completed && turn.completed.error;
  const raw =
    (completedErr && typeof completedErr === "object" && completedErr.message) ||
    (typeof completedErr === "string" && completedErr) ||
    turn.waitError ||
    (turn.error && typeof turn.error === "object" && turn.error.message) ||
    (typeof turn.error === "string" && turn.error) ||
    null;
  if (raw == null || raw === "") return null;
  return redactString(String(raw));
}

function inExecScope(engine, params, scope, protocol) {
  if (!scope) return true;
  if (useAcp(engine, protocol)) {
    const sid = params.sessionId || (params.update && params.update.sessionId) || null;
    if (scope.sessionId && sid && sid !== scope.sessionId) return false;
    return true;
  }
  const threadId = params.threadId || (params.turn && params.turn.threadId) || (params.item && params.item.threadId) || null;
  const turnId = params.turnId || (params.turn && params.turn.id) || null;
  if (scope.threadId && threadId && threadId !== scope.threadId) return false;
  if (scope.turnId && turnId && turnId !== scope.turnId) return false;
  return true;
}

function clip(s, n) {
  const t = String(s || "");
  return t.length > n ? t.slice(0, n) : t;
}

// Use the same split at both limits so repeated deltas keep one marker and
// the newest terminal output survives the event buffer and the desktop view.
function clipCommandOutput(text, max = 8000) {
  if (text.length <= max) return text;
  const head = 2400, marker = "\n…[中间输出已折叠]…\n";
  return text.slice(0, head) + marker + text.slice(-(max - head - marker.length));
}

function mcpDiagnostics(item, raw, params) {
  const safeText = (value, max = 4000) => typeof value === "string" ? clip(redactString(value), max) : "";
  for (const key of ["server", "tool"]) {
    if (typeof raw[key] === "string") item[key] = safeText(raw[key], 256);
  }
  item.threadId = safeText(params.threadId, 512) || item.threadId || null;
  item.turnId = safeText(params.turnId, 512) || item.turnId || null;
  if (!raw.title && (item.server || item.tool)) item.title = [item.server, item.tool].filter(Boolean).join(" / ");
  const browser = projectBrowserAction(item, raw);
  if (Object.prototype.hasOwnProperty.call(raw, "error")) {
    const error = raw.error;
    if (error == null) item.error = null;
    else {
      const code = error && typeof error === "object" ? error.code : null;
      const httpStatus = error && typeof error === "object" ? error.httpStatus ?? error.status : null;
      item.error = { message: browser ? "浏览器操作失败" : safeText(typeof error === "string" ? error : error.message),
        code: typeof code === "number" && Number.isFinite(code) ? code : browser ? null : safeText(code, 128) || null,
        httpStatus: Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599 ? httpStatus : null };
    }
  }
  // Only error text is diagnostic. Do not publish arbitrary result objects,
  // request arguments, structuredContent, headers or provider payloads.
  if (!browser && raw.result && (raw.result.isError === true || raw.status === "failed") && Array.isArray(raw.result.content)) {
    item.detail = clip(raw.result.content.filter(p => p && p.type === "text").map(p => safeText(p.text)).filter(Boolean).join("\n"), 8000);
  }
}

// Read-only projection of the native Codex ThreadItem.collabAgentToolCall.
// A tool call completing does not imply that any of its recipient agents did.
// Keep native thread IDs separate from Relay session IDs and do not copy unknown payload fields.
function nativeCollaboration(raw, params, previous) {
  const id = (value) => typeof value === "string" && value.length > 0 && value.length <= 512 ? value : null;
  const text = (value, limit) => typeof value === "string" ? clip(redactString(value), limit) : null;
  const has = (key) => Object.prototype.hasOwnProperty.call(raw, key);
  const out = { ...(previous || {}), source: "codex-native" };
  out.threadId = id(params.threadId) || id(raw.senderThreadId) || out.threadId || null;
  out.turnId = id(params.turnId) || out.turnId || null;
  for (const key of ["tool", "senderThreadId", "model", "reasoningEffort"]) {
    if (has(key)) out[key] = id(raw[key]);
    else if (!Object.prototype.hasOwnProperty.call(out, key)) out[key] = null;
  }
  if (has("prompt")) out.prompt = text(raw.prompt, 4000);
  else if (!Object.prototype.hasOwnProperty.call(out, "prompt")) out.prompt = null;
  if (has("receiverThreadIds")) {
    const receivers = Array.isArray(raw.receiverThreadIds) ? [...new Set(raw.receiverThreadIds.filter((v) => id(v)))] : [];
    out.receiverThreadIds = receivers.slice(0, 128);
    out.receiversTruncated = receivers.length > 128;
  } else if (!out.receiverThreadIds) out.receiverThreadIds = [];
  if (has("agentsStates")) {
    const states = raw.agentsStates && typeof raw.agentsStates === "object" && !Array.isArray(raw.agentsStates)
      ? Object.entries(raw.agentsStates) : [];
    const safe = [];
    for (const [threadId, state] of states) {
      if (!id(threadId) || !state || typeof state !== "object" || Array.isArray(state)) continue;
      safe.push([threadId, { status: id(state.status), message: text(state.message, 8000) }]);
      if (safe.length === 128) break;
    }
    out.agentsStates = Object.fromEntries(safe);
    out.statesTruncated = states.length > safe.length;
  } else if (!out.agentsStates) out.agentsStates = {};
  return out;
}

function claudeNativeCollaboration(raw, params, itemStatus, previous) {
  const id = (value, max = 512) => typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
  const text = (value, limit) => typeof value === "string" ? clip(redactString(value), limit) : null;
  const has = (key) => Object.prototype.hasOwnProperty.call(raw, key);
  const out = {
    ...(previous || {}),
    source: "claude-native",
    provenance: "native",
    controllable: false,
  };
  out.sessionId = id(params.sessionId) || out.sessionId || null;
  out.toolCallId = id(raw.toolCallId) || out.toolCallId || null;
  out.tool = id(raw.tool, 64) || out.tool || "Task";
  if (has("subagentType")) out.subagentType = id(raw.subagentType, 120);
  else if (!Object.prototype.hasOwnProperty.call(out, "subagentType")) out.subagentType = null;
  if (has("description")) out.description = text(raw.description, 240);
  else if (!Object.prototype.hasOwnProperty.call(out, "description")) out.description = null;
  if (has("prompt")) out.prompt = text(raw.prompt, 4000);
  else if (!Object.prototype.hasOwnProperty.call(out, "prompt")) out.prompt = null;
  if (has("model")) out.model = id(raw.model, 120);
  else if (!Object.prototype.hasOwnProperty.call(out, "model")) out.model = null;
  const rawStatus = id(raw.status, 32) || id(itemStatus, 32);
  if (rawStatus) out.status = rawStatus === "in_progress" ? "running" : rawStatus;
  else if (!out.status) out.status = "running";
  if (has("message") && raw.message != null) out.message = text(raw.message, 8000);
  else if (!Object.prototype.hasOwnProperty.call(out, "message")) out.message = null;
  return out;
}

function ensureItem(items, byId, id, type) {
  let item = byId.get(id);
  if (!item) {
    item = {
      id,
      type: type || "tool",
      title: "",
      status: "running",
      command: "",
      cwd: "",
      output: "",
      outputFinal: null,
      exitCode: null,
      durationMs: null,
      reads: [],
      files: [],
      locations: [],
      texts: [],
      diffs: [],
      progress: "",
    };
    byId.set(id, item);
    items.push(item);
  }
  return item;
}

function mergeReads(item, actions) {
  for (const a of actions || []) {
    if (!a || a.type !== "read") continue;
    const rec = { path: a.path || "", name: a.name || "", command: a.command || "" };
    const key = rec.path || rec.name || rec.command;
    if (!key) continue;
    if (item.reads.some((r) => (r.path || r.name || r.command) === key)) continue;
    item.reads.push(rec);
  }
}

function mergeFiles(item, changes) {
  for (const c of changes || []) {
    if (!c) continue;
    const kind = (c.kind && (c.kind.type || c.kind)) || "update";
    const rec = {
      path: c.path || "",
      kind: String(kind),
      diff: c.diff || "",
      movePath: (c.kind && (c.kind.move_path || c.kind.movePath)) || "",
    };
    const idx = item.files.findIndex((f) => f.path && rec.path && f.path === rec.path);
    if (idx >= 0) item.files[idx] = { ...item.files[idx], ...rec };
    else item.files.push(rec);
  }
}

function thoughtText(parts) {
  const out = [];
  const keys = [...parts.keys()].sort((a, b) => a - b);
  for (const k of keys) {
    const rec = parts.get(k);
    const fromDeltas = (rec.deltas || []).join("");
    if (rec.final != null) out.push(rec.final);
    else out.push(fromDeltas);
  }
  return out.join("\n");
}

function executionFromEvents(engine, events, scope, protocol) {
  if (protocol === "pi-sdk") {
    const tools = piTools(events, scope);
    const thoughts = piThoughts(events, scope);
    let plan = null;
    for (const event of piEvents(events, scope)) {
      const value = event.kind === "plan_updated" && event.plan;
      if (!value || !Array.isArray(value.steps) || value.steps.length > 32
        || value.steps.some(step => !step || typeof step.step !== "string" || !["pending", "in_progress", "completed"].includes(step.status))) continue;
      plan = { source: "mh-plan-tool", revision: Number.isSafeInteger(value.revision) ? value.revision : null,
        explanation: typeof value.explanation === "string" ? clip(value.explanation, 4000) : "",
        steps: value.steps.map(step => ({ ...(typeof step.id === "string" ? { id: clip(step.id, 128) } : {}), step: clip(step.step, 4000), status: step.status })) };
    }
    return {
      thoughts,
      plan,
      items: tools.map((t) => ({ ...t, type: t.type || t.kind, title: t.title || t.summary, output: typeof t.output === "string" ? t.output : "" })),
      ...piEvidenceFacts(events, scope),
      ...piActivity(events, scope, tools),
      turnDiff: "",
      counts: {
        tools: tools.filter((t) => t.kind !== "edit" && t.kind !== "contextCompaction").length,
        reads: tools.reduce((count, t) => count + (t.readBatch ? t.readBatch.completed : t.kind === "read" && t.status === "done" ? 1 : 0), 0),
        files: new Set(tools.filter(t => t.kind === "edit" && t.status === "done").flatMap(t => t.files || []).map(f => f.path).filter(Boolean)).size,
      },
    };
  }
  const thoughts = [];
  const thoughtParts = new Map();
  let plan = null;
  const items = [];
  const byId = new Map();
  let turnDiff = "";
  let grokThought = "";
  const acp = useAcp(engine, protocol);
  const agyCalls = engine === "antigravity" && acp ? new Map() : null;
  let observationOrder = 0;

  for (const event of events || []) {
    observationOrder++;
    if (event.type !== "notification") continue;
    const method = event.method;
    const params = event.params || {};
    if (!inExecScope(engine, params, scope, protocol)) continue;

    if (acp) {
      if (method === "mh/context_compaction") {
        const id = String(params.id || "mh_compaction_1");
        const item = ensureItem(items, byId, id, "contextCompaction");
        item.name = "contextCompaction";
        item.kind = "contextCompaction";
        item.type = "contextCompaction";
        item.title = typeof params.title === "string" && params.title ? params.title : "上下文";
        item.summary = typeof params.summary === "string" && params.summary ? params.summary : item.title;
        item.status = typeof params.status === "string" && params.status ? params.status : "completed";
        if (typeof params.detail === "string") item.detail = params.detail;
        continue;
      }
      if (method !== "session/update") continue;
      const update = params.update || {};
      const kind = update.sessionUpdate;
      if (kind === "agent_thought_chunk" && update.content && update.content.text) {
        grokThought += String(update.content.text);
      }
      if (kind === "plan" && Array.isArray(update.entries)) {
        plan = {
          explanation: update.explanation || "",
          steps: update.entries.map((e) => ({
            step: e.content || e.step || "",
            status: e.status || "pending",
            priority: e.priority || "",
          })),
        };
      }
      if (kind === "tool_call" || kind === "tool_call_update") {
        const id = String(update.toolCallId || update.tool_call_id || update.id || `tool_${items.length}`);
        const item = ensureItem(items, byId, id, update.kind || "tool");
        if (agyCalls && params.sessionId && (!scope?.sessionId || scope.sessionId === params.sessionId)) {
          const observation = observeAntigravityAgents(update, params.sessionId, agyCalls, observationOrder);
          if (observation) item.collaboration = observation;
        }
        if (update.title) item.title = String(update.title);
        if (update.kind) item.type = String(update.kind);
        if (update.status) item.status = String(update.status);
        if (projectBrowserAction(item, update, true)) continue;
        const rawInput = update.rawInput && typeof update.rawInput === "object" && !Array.isArray(update.rawInput) ? update.rawInput : null;
        if (rawInput && Array.isArray(rawInput.questions) && /\b(?:ask[_-]?question|askuserquestion)\b/i.test(`${item.title || ""} ${update.title || ""} ${item.type || ""}`)) {
          const qs = rawInput.questions.slice(0, 20).flatMap((q, qi) => {
            if (!q || typeof q !== "object" || Array.isArray(q)) return [];
            const question = typeof q.question === "string" ? q.question.trim().slice(0, 16000) : "";
            if (!question) return [];
            const opts = Array.isArray(q.options) ? q.options.slice(0, 50).flatMap((o) => {
              const label = typeof o === "string" ? o.trim() : (o && typeof o.label === "string" ? o.label.trim() : "");
              if (!label) return [];
              const description = typeof o === "object" && o && typeof o.description === "string" ? o.description.slice(0, 4000) : "";
              return [{ label: label.slice(0, 1000), description }];
            }) : [];
            return [{
              id: typeof q.id === "string" && q.id.trim() ? q.id.trim().slice(0, 200) : `q_${qi + 1}`,
              header: typeof q.header === "string" ? q.header.slice(0, 200) : "",
              question,
              multiSelect: q.multiSelect === true || q.is_multi_select === true,
              isOther: q.isOther !== false,
              isSecret: q.isSecret === true,
              options: opts,
            }];
          });
          if (qs.length) item.askQuestions = qs;
        }
        if (Array.isArray(update.locations)) {
          item.locations = update.locations.map((l) => ({ path: (l && l.path) || "", line: l && l.line })).filter((l) => l.path);
        }
        if (Object.prototype.hasOwnProperty.call(update, "content") && Array.isArray(update.content)) {
          const texts = [];
          const diffs = [];
          for (const block of update.content) {
            if (!block) continue;
            if (block.type === "diff") {
              diffs.push({ path: block.path || "", oldText: block.oldText || "", newText: block.newText || "" });
            } else if (block.type === "content" && block.content && block.content.text) {
              texts.push(String(block.content.text));
            } else if (block.type === "text" && block.text) {
              texts.push(String(block.text));
            }
          }
          item.texts = texts;
          item.diffs = diffs;
          // ACP tool content is a replacement snapshot, not an output delta.
          // Canonicalize execute output for the same UI path used by native
          // commands; an explicit [] must also clear the previous snapshot.
          if (item.type === "execute" || item.type === "commandExecution") item.output = clip(texts.join("\n"), 8000);
        }
        if ((item.type === "execute" || item.type === "commandExecution") && !Object.prototype.hasOwnProperty.call(update, "content")) item.output = clip(item.texts.join("\n"), 8000);
        const claudeMeta = update._meta && typeof update._meta === "object" && !Array.isArray(update._meta) ? update._meta.claudeSubagent : null;
        if (engine === "claude" && claudeMeta && typeof claudeMeta === "object" && !Array.isArray(claudeMeta)) {
          item.collaboration = claudeNativeCollaboration({ ...claudeMeta, toolCallId: claudeMeta.toolCallId || id }, params, item.status, item.collaboration);
          item.collaboration.observedOrder = observationOrder;
          if (!update.title || update.title === "Task" || update.title === "Agent") {
            item.title = item.collaboration.description || "Claude 原生子代理";
          }
        }
      }
      continue;
    }

    if (method === "item/reasoning/textDelta" || method === "item/reasoning/raw") continue;
    if (method === "item/reasoning/summaryTextDelta") {
      const id = params.itemId || "_reason";
      const idx = Number(params.summaryIndex) || 0;
      if (!thoughtParts.has(id)) thoughtParts.set(id, new Map());
      const parts = thoughtParts.get(id);
      if (!parts.has(idx)) parts.set(idx, { deltas: [], final: null });
      parts.get(idx).deltas.push(params.delta || "");
    }
    if (method === "item/reasoning/summaryPartAdded") {
      const id = params.itemId || "_reason";
      const idx = Number(params.summaryIndex != null ? params.summaryIndex : (thoughtParts.get(id) ? thoughtParts.get(id).size : 0));
      if (!thoughtParts.has(id)) thoughtParts.set(id, new Map());
      const parts = thoughtParts.get(id);
      if (!parts.has(idx)) parts.set(idx, { deltas: [], final: null });
    }
    if (method === "turn/plan/updated") {
      const list = params.plan || [];
      plan = {
        explanation: params.explanation || "",
        steps: list.map((s) => ({ step: s.step || s.content || "", status: s.status || "pending" })),
      };
    }
    if ((protocol === "codex" || engine === "codex") && projectPrivateCodexCall(method, params, items, byId, false, scope)) continue;
    if (method === "item/commandExecution/outputDelta") {
      const item = ensureItem(items, byId, params.itemId || "_cmd", "commandExecution");
      item.output = clipCommandOutput((item.output || "") + (params.delta || ""));
    }
    if (method === "item/mcpToolCall/progress") {
      const item = ensureItem(items, byId, params.itemId || "_mcp", "mcp");
      if (params.message && !browserCalls.has(item)) item.progress = String(params.message);
    }
    if (method === "item/fileChange/patchUpdated") {
      const item = ensureItem(items, byId, params.itemId || "_file", "fileChange");
      item.type = "fileChange";
      item.status = item.status === "completed" ? item.status : "running";
      mergeFiles(item, params.changes);
    }
    if (method === "turn/diff/updated" && params.diff) {
      turnDiff = String(params.diff);
    }
    if ((method === "item/started" || method === "item/completed") && params.item) {
      const raw = params.item;
      const type = raw.type || raw.kind || "";
      if (isChatItemType(type)) continue;
      // Some older notifications omit the envelope thread ID. The sender still
      // identifies ownership; never attribute another native thread's work to this turn.
      if (type === "collabAgentToolCall" && typeof raw.senderThreadId === "string" && raw.senderThreadId &&
        ((scope && scope.threadId && raw.senderThreadId !== scope.threadId) ||
          (params.threadId && raw.senderThreadId !== params.threadId))) continue;
      if (type === "reasoning") {
        const id = raw.id || params.itemId || "_reason";
        if (!thoughtParts.has(id)) thoughtParts.set(id, new Map());
        const explicit = Object.prototype.hasOwnProperty.call(raw, "summary")
          ? raw.summary
          : (raw.reasoning && Object.prototype.hasOwnProperty.call(raw.reasoning, "summary") ? raw.reasoning.summary : undefined);
        if (Array.isArray(explicit)) {
          const parts = new Map();
          explicit.forEach((part, i) => {
            const text = typeof part === "string" ? part : (part && (part.text || part.summary)) || "";
            parts.set(i, { deltas: [], final: text });
          });
          thoughtParts.set(id, parts);
        }
        continue;
      }
      const id = String(raw.id || params.itemId || `item_${items.length}`);
      const item = ensureItem(items, byId, id, type);
      item.type = type || item.type;
      if (type === "commandExecution") {
        if (raw.command) item.command = String(raw.command);
        if (raw.cwd) item.cwd = String(raw.cwd);
        item.title = item.command ? `命令 ${item.command}` : "执行命令";
        mergeReads(item, raw.commandActions);
        if (method === "item/completed" && Object.prototype.hasOwnProperty.call(raw, "aggregatedOutput")) {
          item.hasOutputFinal = true;
          item.outputFinal = clipCommandOutput(String(raw.aggregatedOutput == null ? "" : raw.aggregatedOutput));
        }
        if (raw.exitCode != null) item.exitCode = raw.exitCode;
        if (raw.durationMs != null) item.durationMs = raw.durationMs;
      }
      if (type === "fileChange") {
        item.title = "文件改动";
        mergeFiles(item, raw.changes);
      }
      if (type === "mcpToolCall") {
        if (raw.title) item.title = clip(redactString(String(raw.title)), 512);
        mcpDiagnostics(item, raw, params);
      }
      if (type === "collabAgentToolCall") {
        item.title = "原生智能体协作";
        item.collaboration = nativeCollaboration(raw, params, item.collaboration);
        // Tool completion may carry no new child state. Do not let its old
        // spawn snapshot overwrite a later wait/status observation in the UI.
        if (Object.prototype.hasOwnProperty.call(raw, "agentsStates") || !Number.isSafeInteger(item.collaboration.observedOrder)) {
          item.collaboration.observedOrder = observationOrder;
        }
      }
      if (engine === "codex" && type === "subAgentActivity" && typeof params.threadId === "string" && params.threadId
          && typeof raw.id === "string" && raw.id && typeof raw.agentThreadId === "string"
          && raw.agentThreadId && raw.agentThreadId.length <= 512 && raw.agentThreadId !== params.threadId
          && ["started", "interacted", "interrupted", "completed"].includes(raw.kind)) {
        const previous = item.collaboration;
        const child = raw.agentThreadId;
        const status = raw.kind === "started" ? "running" : raw.kind === "interacted" ? null : raw.kind;
        // Both item/started and item/completed can carry the identical activity.
        // Its second envelope is a receipt for the item, not a later child state.
        const sameActivity = previous?.tool === raw.kind && previous.receiverThreadIds[0] === child;
        item.title = "子智能体活动";
        item.collaboration = {
          source: "codex-native", threadId: params.threadId, turnId: params.turnId || null,
          tool: raw.kind, receiverThreadIds: [child], agentsStates: status ? { [child]: { status, message: null } } : {},
          agentPath: typeof raw.agentPath === "string" ? clip(redactString(raw.agentPath), 200) : null,
          model: typeof raw.model === "string" ? clip(raw.model, 200) : null,
          reasoningEffort: typeof raw.reasoningEffort === "string" ? clip(raw.reasoningEffort, 64) : null,
          observedOrder: sameActivity ? previous.observedOrder : observationOrder,
        };
      }
      if (method === "item/completed") {
        const st = raw.status || params.status || "completed";
        item.status = st;
        if (type === "mcpToolCall" && raw.result?.isError === true) {
          item.transportStatus = st;
          item.status = "failed";
        }
      } else if (item.status !== "completed" && item.status !== "failed" && item.status !== "declined") {
        item.status = raw.status || "running";
      }
    }
  }

  if (acp) {
    if (grokThought) thoughts.push({ id: "thought", text: grokThought });
  } else {
    for (const [id, parts] of thoughtParts) {
      const text = thoughtText(parts);
      if (text) thoughts.push({ id, text });
    }
  }

  for (const item of items) {
    if (item.hasOutputFinal) item.output = item.outputFinal;
    delete item.outputFinal;
    delete item.hasOutputFinal;
  }

  let tools = 0;
  let reads = 0;
  const changedPaths = new Set();
  for (const item of items) {
    const ok = item.status === "completed";
    if (item.type === "contextCompaction" || item.kind === "contextCompaction") continue;
    if (item.type === "fileChange" || item.files.length || item.diffs.length) {
      if (ok) for (const file of [...item.files, ...item.diffs]) if (file.path) changedPaths.add(String(file.path).replace(/\\/g, "/"));
      continue;
    }
    tools += 1;
    if (ok && (item.type === "read" || item.kind === "read")) {
      const locReads = (item.locations || []).filter((l) => l && l.path).length;
      reads += locReads || (item.reads || []).length;
    } else if (ok) {
      reads += (item.reads || []).length;
    }
  }

  return {
    thoughts,
    plan,
    items,
    ...((events || []).some(event => hostBridgeWebEvent(event, scope)) ? piEvidenceFacts(events, scope, false) : {}),
    turnDiff: turnDiff || "",
    counts: { tools, reads, files: changedPaths.size },
  };
}

function extractUsageFields(src) {
  if (!src || typeof src !== "object") return null;
  const names = {
    inputTokens: ["input_tokens", "inputTokens", "prompt_tokens", "promptTokens", "promptTokenCount", "prompt_token_count", "input"],
    outputTokens: ["output_tokens", "outputTokens", "completion_tokens", "completionTokens", "candidatesTokenCount", "candidates_token_count", "output"],
    totalTokens: ["total_tokens", "totalTokens", "totalTokenCount", "total_token_count"],
    cachedInputTokens: ["cached_input_tokens", "cachedInputTokens", "cached_read_tokens", "cachedReadTokens", "cache_read_input_tokens", "cachedContentTokenCount", "cached_content_token_count", "cacheRead"],
    cacheWriteInputTokens: ["cache_write_input_tokens", "cacheWriteInputTokens", "cached_write_tokens", "cachedWriteTokens", "cache_creation_tokens", "cacheCreationTokens", "cache_creation_input_tokens", "cacheWrite"],
    reasoningOutputTokens: ["reasoning_output_tokens", "reasoningOutputTokens", "reasoning_tokens", "reasoningTokens", "thoughtTokens", "thought_tokens", "thoughtsTokenCount", "thoughts_token_count"],
  };
  const out = {};
  let any = false;
  for (const [key, aliases] of Object.entries(names)) {
    for (const n of aliases) {
      if (Number.isSafeInteger(src[n]) && src[n] >= 0) {
        out[key] = src[n];
        any = true;
        break;
      }
    }
  }
  for (const [key, value] of [
    ["cachedInputTokens", src.input_tokens_details?.cached_tokens ?? src.prompt_tokens_details?.cached_tokens],
    ["reasoningOutputTokens", src.output_tokens_details?.reasoning_tokens ?? src.completion_tokens_details?.reasoning_tokens],
  ]) if (!Object.hasOwn(out, key) && Number.isSafeInteger(value) && value >= 0) { out[key] = value; any = true; }
  if (!any) return null;
  if (typeof src.inputIncludesCached === "boolean") out.inputIncludesCached = src.inputIncludesCached;
  for (const n of ["costUsd", "cost_usd", "total_cost_usd", "totalCostUsd"]) {
    if (typeof src[n] === "number" && Number.isFinite(src[n]) && src[n] >= 0) {
      out.costUsd = src[n];
      break;
    }
  }
  return out;
}

function pickCostUsd(src) {
  if (!src || typeof src !== "object") return null;
  for (const n of ["costUsd", "cost_usd", "total_cost_usd", "totalCostUsd"]) {
    if (typeof src[n] === "number" && Number.isFinite(src[n]) && src[n] >= 0) return src[n];
  }
  return null;
}

function piCacheAccounting(value, usageComplete) {
  if (!value || value.version !== 1 || value.basis !== "provider_request_observer" || factCount(value.requestCount) === null) return null;
  const out = { version: 1, basis: "provider_request_observer", requestCount: value.requestCount, coverageComplete: value.coverageComplete === true };
  for (const [field, known] of [["promptInputTokens", "promptKnown"], ["freshInputTokens", "freshKnown"], ["cachedInputTokens", "readKnown"], ["cacheWriteInputTokens", "writeKnown"]]) {
    out[known] = value[known] === true && factCount(value[field]) !== null && out.coverageComplete && out.requestCount > 0;
    out[field] = out[known] ? value[field] : null;
  }
  if (out.promptKnown && out.readKnown && out.cachedInputTokens > out.promptInputTokens) { out.readKnown = false; out.cachedInputTokens = null; }
  out.complete = usageComplete !== false && value.complete === true && out.coverageComplete && out.requestCount > 0 && out.promptKnown && out.readKnown;
  return out;
}

function pickUsage(obj, options) {
  if (!obj || typeof obj !== "object") return null;
  const observer = (usage, source) => {
    const accounting = usage && options?.piCacheAccounting ? piCacheAccounting(source?.cacheAccounting, options.usageComplete) : null;
    const withAccounting = accounting ? { ...usage, cacheAccounting: accounting } : usage;
    if (withAccounting && withAccounting.costUsd === undefined) {
      const siblingCost = pickCostUsd(obj);
      if (siblingCost !== null) return { ...withAccounting, costUsd: siblingCost };
    }
    return withAccounting;
  };
  const nested = obj.usage || obj.tokenUsage || obj.token_usage || obj.usageMetadata || obj.usage_metadata || obj.stats || null;
  if (nested && typeof nested === "object") {
    const fromLast = extractUsageFields(nested.last);
    if (fromLast) return fromLast;
    const fromFlat = extractUsageFields(nested);
    if (fromFlat) return observer(fromFlat, nested);
  }
  return observer(extractUsageFields(obj), obj);
}

// Codex reports, after each model call, that call (`last`) and the thread's
// running ledger (`total`). A turn that uses tools makes several calls, so
// `last` alone is only the final one. What the turn spent is how far the ledger
// moved: the final `total` minus the ledger just before the turn's first call.
// During compaction, `last` can report a context estimate while the ledger
// stays put. See usage-codex-turn-ledger.test.js for worked examples.
// Returns null when the ledger cannot be used, so the caller keeps `last`.
function codexTurnUsage(updates) {
  const keys = Object.keys(updates[0].last);
  if (updates.some(update => !update.total || Object.keys(update.last).length !== keys.length
    || keys.some(key => !Object.hasOwn(update.last, key) || !Object.hasOwn(update.total, key)))) return null;
  for (let i = 1; i < updates.length; i++) {
    if (keys.some(key => updates[i].total[key] < updates[i - 1].total[key])) return null;
  }
  const first = updates[0], final = updates[updates.length - 1];
  // A real call's total is its input plus its output. Anything else is the
  // snapshot Codex sends after compacting: it did not move the ledger, and what
  // the compaction itself cost is not reported anywhere, so such a turn is
  // recorded as incomplete rather than as a measured amount.
  const isCall = last => ["inputTokens", "outputTokens", "totalTokens"].every(key => Object.hasOwn(last, key))
    && last.inputTokens + last.outputTokens === last.totalTokens;
  const firstIsCall = isCall(first.last);
  if (firstIsCall && keys.some(key => first.total[key] < first.last[key])) return null;
  const usage = {};
  for (const key of keys) usage[key] = final.total[key] - (first.total[key] - (firstIsCall ? first.last[key] : 0));
  return { usage, complete: updates.every(update => isCall(update.last)) };
}

function usageFromNative(turn, events, scope) {
  const meta = turn?.result?._meta;
  const nativeId = scope?.nativeId || scope?.sessionId || scope?.threadId;
  const turnId = scope?.turnId || turn?.turnId || meta?.promptId || meta?.requestId;
  const exact = (params, strict = false) => {
    const sessions = [params?.sessionId, params?.threadId, params?.turn?.threadId].filter(value => typeof value === "string" && value);
    const turns = [params?.turnId, params?.promptId, params?.prompt_id, params?.requestId, params?.turn?.id].filter(value => typeof value === "string" && value);
    if (new Set(sessions).size > 1 || new Set(turns).size > 1) return false;
    if (nativeId && (sessions.length ? sessions.some(id => id !== nativeId) : strict)) return false;
    if (turnId && (turns.length ? turns.some(id => id !== turnId) : strict)) return false;
    return true;
  };
  const measured = (usage, source, complete) => usage ? { ...usage, usageComplete: complete, usageSource: source,
    ...(source === "pi_turn" ? { inputIncludesCached: false } : {}) } : null;
  const grokPrompt = (value) => {
    const usage = extractUsageFields(value);
    return measured(usage, "grok_prompt", value?.usageIsIncomplete !== true
      && ["inputTokens", "outputTokens", "totalTokens"].every(key => Object.hasOwn(usage || {}, key)));
  };
  // Grok's whole-prompt ledger is authoritative. Its sibling token fields are
  // only the last model call, and its per-model rows already belong to totals.
  // See fixed xai-grok-shell PromptResponseMeta / PromptUsage source evidence.
  if (meta && typeof meta.sessionId === "string" && meta.sessionId && exact(meta)
      && (!scope?.engine || scope.engine === "grok")) {
    const usage = grokPrompt(meta.usage);
    if (usage) return usage;
  }
  let grokResult = null;
  for (const event of events || []) {
    if (scope?.engine && scope.engine !== "grok") continue;
    if (isTransport(event) || !["_x.ai/session/update", "x.ai/session/update"].includes(event?.method)) continue;
    const params = event.params;
    const update = params?.update;
    if (update?.sessionUpdate !== "turn_completed" || !turnId || (scope && !nativeId) || !exact({ ...params, prompt_id: update.prompt_id }, true)) continue;
    const found = grokPrompt(update.usage);
    if (found) grokResult = found;
  }
  if (grokResult) return grokResult;
  if (meta && typeof meta.sessionId === "string" && meta.sessionId && exact(meta)
      && (!scope?.engine || scope.engine === "grok")) {
    const lastCall = extractUsageFields(meta);
    if (lastCall) {
      // This total has a different native provenance than the sibling last-call
      // buckets. Do not combine them into an invented whole-prompt measurement.
      delete lastCall.totalTokens;
      if (Object.keys(lastCall).length) return measured(lastCall, "grok_last_call", false);
    }
  }
  let last = null;
  const codexUpdates = [];
  for (const event of events || []) {
    if (isTransport(event)) continue;
    const params = event && event.params;
    // ACP usage_update is context occupancy plus cumulative session cost, not
    // billable tokens for this prompt. Never reinterpret used/size as usage.
    if (params?.update?.sessionUpdate === "usage_update") continue;
    if (scope) {
      if (event?.method === "thread/tokenUsage/updated") {
        if ((scope.engine && scope.engine !== "codex") || !nativeId || !turnId || !exact(params, true)) continue;
        const found = extractUsageFields(params?.tokenUsage?.last);
        if (found) {
          last = measured(found, "codex_last_call", false);
          codexUpdates.push({ last: found, total: extractUsageFields(params?.tokenUsage?.total) });
        }
      } else if (event?.method === "pi/event") {
        if ((scope.engine && scope.engine !== "pi") || !nativeId || !turnId || !exact(params, true)) continue;
        const found = pickUsage(params?.normalized, scope.protocol === "pi-sdk" && params?.normalized?.kind === "usage"
          ? { piCacheAccounting: true, usageComplete: params.normalized.usageComplete !== false } : undefined);
        if (found) last = { ...measured(found, "pi_turn", params.normalized.usageComplete !== false),
          ...(typeof params.normalized.compactionUsageIncluded === "boolean" ? { compactionUsageIncluded: params.normalized.compactionUsageIncluded } : {}) };
      } else if (event?.method === "turn/completed" && exact(params, true)) {
        const found = pickUsage(params?.turn);
        if (found) last = measured(found, "native_turn", false);
      }
      continue;
    }
    const found = pickUsage(params && params.normalized) || pickUsage(params) || pickUsage(params && params.turn) || pickUsage(params && params.item);
    if (found) last = found;
  }
  const codexTurn = codexUpdates.length ? codexTurnUsage(codexUpdates) : null;
  if (codexTurn) return measured(codexTurn.usage, "codex_turn_total", codexTurn.complete);
  if (last) return scope?.protocol === "pi-sdk" && turn?.usageComplete === false
    ? { ...last, usageComplete: false, ...(last.cacheAccounting ? { cacheAccounting: { ...last.cacheAccounting, complete: false } } : {}), ...(turn.compactionUsageIncluded === false ? { compactionUsageIncluded: false } : {}) } : last;
  if (scope && (!exact(turn) || (meta && !exact(meta)))) return null;
  const resultUsage = pickUsage(turn, scope?.protocol === "pi-sdk" && (!scope.engine || scope.engine === "pi")
    ? { piCacheAccounting: true, usageComplete: turn?.usageComplete !== false } : undefined)
    || pickUsage(turn && turn.completed)
    || (!scope ? pickUsage(turn && turn.start) : null)
    || pickUsage(turn && turn.result)
    || (meta && (!scope?.engine || scope.engine !== "grok") ? pickUsage(meta) : null)
    || pickUsage(turn && turn.turn);
  if (!resultUsage) return null;
  if (!scope) return resultUsage;
  if (scope.protocol === "pi-sdk") {
    return { ...measured(resultUsage, "pi_turn", turn?.usageComplete !== false),
      ...(typeof turn?.compactionUsageIncluded === "boolean" ? { compactionUsageIncluded: turn.compactionUsageIncluded } : {}) };
  }
  const hasIn = Number.isSafeInteger(resultUsage.inputTokens);
  const hasOut = Number.isSafeInteger(resultUsage.outputTokens);
  const hasTot = Number.isSafeInteger(resultUsage.totalTokens);
  const readN = Number.isSafeInteger(resultUsage.cachedInputTokens) ? resultUsage.cachedInputTokens : 0;
  const writeN = Number.isSafeInteger(resultUsage.cacheWriteInputTokens) ? resultUsage.cacheWriteInputTokens : 0;
  const exclusiveClosure = hasIn && hasOut && hasTot && resultUsage.inputTokens + readN + writeN + resultUsage.outputTokens === resultUsage.totalTokens;
  const inclusiveClosure = hasIn && hasOut && hasTot && resultUsage.inputTokens + resultUsage.outputTokens === resultUsage.totalTokens;
  const detectedExclusive = typeof resultUsage.inputIncludesCached === "boolean"
    ? !resultUsage.inputIncludesCached
    : (readN > 0 || writeN > 0) && exclusiveClosure;
  const stop = turn?.stopReason || turn?.result?.stopReason || turn?.result?.stop_reason || null;
  const turnOk = turn?.usageComplete !== false && turn?.failed !== true && !["cancelled", "interrupted", "error", "timeout"].includes(stop);
  const nativeComplete = turnOk && hasIn && hasOut && (detectedExclusive ? (hasTot ? exclusiveClosure : true) : inclusiveClosure);
  const normalizedResult = typeof resultUsage.inputIncludesCached === "boolean"
    ? resultUsage
    : detectedExclusive ? { ...resultUsage, inputIncludesCached: false } : resultUsage;
  return measured(normalizedResult, "native_result", nativeComplete);
}

// Context occupancy is a snapshot of an engine session, not billable turn usage.
// In particular Codex tokenUsage.total and Pi's accumulated usage are not context.
function contextUsageFromEvent(event, scope) {
  if (!scope || !scope.engine || !scope.nativeId || !event || event.type !== "notification" || isTransport(event)) return null;
  const params = event.params;
  if (!params || typeof params !== "object") return null;
  const sessions = [params.sessionId, params.threadId, params.turn?.threadId].filter(value => typeof value === "string" && value);
  const turns = [params.turnId, params.promptId, params.prompt_id, params.turn?.id, params.update?.prompt_id].filter(value => typeof value === "string" && value);
  if (!sessions.length || sessions.some(id => id !== scope.nativeId) || new Set(sessions).size > 1 || new Set(turns).size > 1) return null;
  if (turns.length && (!scope.turnId || turns.some(id => id !== scope.turnId))) return null;
  const count = value => value == null || Number.isSafeInteger(value) && value >= 0;
  let usedTokens = null, capacityTokens = null, source, estimated = false, capacitySource = "engine_reported", capacityVerified = false;
  let configuredCapacityTokens = null, providerCapacityTokens = null, unavailable = false;
  if (scope.protocol === "pi-sdk" && event.method === "pi/event" && params.normalized?.kind === "context_usage") {
    if (!scope.turnId || !turns.length) return null;
    const normalized = params.normalized;
    if (![normalized.usedTokens, normalized.capacityTokens, normalized.configuredCapacityTokens, normalized.providerCapacityTokens].every(count)) return null;
    usedTokens = normalized.usedTokens ?? null;
    capacityTokens = normalized.capacityTokens > 0 ? normalized.capacityTokens : null;
    configuredCapacityTokens = normalized.configuredCapacityTokens > 0 ? normalized.configuredCapacityTokens : capacityTokens;
    providerCapacityTokens = normalized.providerCapacityTokens > 0 ? normalized.providerCapacityTokens : null;
    source = "pi_sdk_estimate"; estimated = true;
    unavailable = normalized.unavailable === true;
    if (unavailable) usedTokens = null;
    capacitySource = ["source_configured", "mh_fallback", "model_catalog", "provider_catalog", "user_override"].includes(normalized.capacitySource) ? normalized.capacitySource : "source_configured";
  } else if (scope.protocol === "acp" && ["session/update", "_x.ai/session/update", "x.ai/session/update"].includes(event.method) && params.update?.sessionUpdate === "usage_update") {
    const update = params.update;
    if (![update.used, update.size].every(count)) return null;
    if (update.used == null && update.size == null) return null;
    usedTokens = update.used ?? null; capacityTokens = update.size > 0 ? update.size : null;
    source = "acp_usage_update";
  } else if (scope.protocol === "codex" && scope.engine === "codex" && event.method === "thread/tokenUsage/updated") {
    if (!scope.turnId || !turns.length) return null;
    const rawCapacity = params.tokenUsage?.modelContextWindow;
    const rawLast = params.tokenUsage?.last;
    const lastTotal = rawLast && typeof rawLast === "object"
      ? (rawLast.totalTokens ?? rawLast.total_tokens ?? null)
      : null;
    if (!count(rawCapacity) || !count(lastTotal)) return null;
    capacityTokens = rawCapacity > 0 ? rawCapacity : null;
    usedTokens = lastTotal ?? null;
    if (usedTokens === null && capacityTokens === null) return null;
    source = usedTokens !== null ? "codex_last_usage" : "codex_context_capacity";
  } else return null;
  const observedAt = scope.observedAt || new Date().toISOString();
  if (typeof observedAt !== "string" || !Number.isFinite(Date.parse(observedAt))) return null;
  return { usedTokens, capacityTokens, configuredCapacityTokens, providerCapacityTokens,
    ...(source === "pi_sdk_estimate" ? normalizePiContextDetails(params.normalized, usedTokens, capacityTokens) : {}),
    source, estimated, capacitySource, capacityVerified, observedAt, unavailable,
    engine: scope.engine, nativeSessionId: scope.nativeId, turnId: scope.turnId || null, turnScoped: turns.length > 0,
    model: scope.model || null, project: scope.project || null,
    sourceConnectionId: scope.sourceConnectionId || null, sourceConnectionRevision: scope.sourceConnectionRevision ?? null,
    accountConnectionId: scope.accountConnectionId ?? null };
}

function thoughtsForDisplay(exec, showThoughts) {
  if (showThoughts === false) return [];
  return ((exec && exec.thoughts) || []).slice();
}

function summarizeExecution(exec, status) {
  const st = status === "completed" ? "已完成"
    : status === "failed" ? "失败"
      : status === "interrupted" ? "已中断"
        : status === "stopping" ? "正在停止"
          : "进行中";
  const c = (exec && exec.counts) || { tools: 0, reads: 0, files: 0 };
  const parts = [st];
  if (c.tools) parts.push(`${c.tools} 次工具调用`);
  if (c.reads) parts.push(`读取 ${c.reads} 个文件`);
  if (c.files) parts.push(`${c.files} 个文件改动`);
  return parts.join(" · ");
}

module.exports = {
  isTransport,
  keepEvent,
  applyAdapterEvent,
  textFromEvents,
  toolsFromEvents,
  describeApproval,
  nativeErrorText,
  executionFromEvents,
  summarizeExecution,
  inExecScope,
  isChatItemType,
  skipItemType,
  usageFromNative,
  contextUsageFromEvent,
  pickUsage,
  useAcp,
  thoughtsForDisplay,
};
