"use strict";

const { createHmac, randomBytes, randomUUID } = require("node:crypto");
// Private per-fetch lifecycle hook. Never an HTTP header or persisted record.
const PI_MODEL_CONTENT = Symbol("pi-model-content");
const { performance } = require("node:perf_hooks");

const APIS = new Set(["openai-completions", "openai-responses", "anthropic-messages"]);
const COUNTS = ["prompt", "fresh", "read", "write", "output"];
const REASONS = new Set(["old_tool_result_compacted", "context_compacted", "permission_changed", "tool_schema_changed",
  "instructions_changed", "context_coverage_changed", "steer_or_queue", "history_restored", "compaction_request", "tool_result_stable_projection"]);
const number = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const sum = values => values.every(value => value !== null) && Number.isSafeInteger(values.reduce((a, b) => a + b, 0))
  ? values.reduce((a, b) => a + b, 0) : null;
const clone = value => JSON.parse(JSON.stringify(value));
const own = (value, key) => Boolean(value && Object.hasOwn(value, key));

// Only identifiers supplied by the host factory are eligible for clear text.
// Payload model names, URLs, cache keys, headers and errors are never copied.
function safeId(value, model = false) {
  return typeof value === "string" && value.length <= 160
    && (model ? /^[\w][\w.:/@+\-]*$/ : /^[\w][\w.:\-]*$/).test(value)
    && !/:\/\/|\b(?:sk-|xai-|Bearer\b|eyJ[A-Za-z0-9_-]{20})/i.test(value) ? value : null;
}
function canonical(value, depth = 0) {
  if (depth > 64) throw new Error("observation_depth");
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(item => canonical(item, depth + 1)).join(",") + "]";
  return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + canonical(value[key], depth + 1)).join(",") + "}";
}
function coverageOf(value) {
  const result = { state: "unknown", source: null, includedMessages: null, omittedMessages: null,
    includedToolResults: null, omittedToolResults: null, reasons: [] };
  if (!value || typeof value !== "object") return result;
  if (["complete", "partial", "unknown"].includes(value.state)) result.state = value.state;
  if (["host_projection", "adapter_transform", "sdk_context"].includes(value.source)) result.source = value.source;
  for (const key of ["includedMessages", "omittedMessages", "includedToolResults", "omittedToolResults"]) result[key] = number(value[key]);
  result.reasons = [...new Set((Array.isArray(value.reasons) ? value.reasons : []).filter(reason => REASONS.has(reason)))];
  return result;
}

function wirePolicy(payload, api, hash, cacheWarming) {
  const supported = APIS.has(api), openai = api === "openai-completions" || api === "openai-responses";
  const field = (key, allowed) => ({ state: own(payload, key) ? "sent" : !supported ? "unknown" : allowed ? "omitted" : "unsupported" });
  const key = field("prompt_cache_key", openai);
  if (key.state === "sent") key.hash = hash(payload.prompt_cache_key);
  const retention = field("prompt_cache_retention", openai);
  if (retention.state === "sent") retention.value = ["24h", "in-memory", "1h", "5m", "30m"].includes(payload.prompt_cache_retention)
    ? payload.prompt_cache_retention : "other";
  const options = field("prompt_cache_options", api === "openai-responses");
  if (options.state === "sent") {
    options.mode = ["explicit", "auto"].includes(payload.prompt_cache_options?.mode) ? payload.prompt_cache_options.mode : null;
    options.ttl = ["30m", "24h", "1h", "5m"].includes(payload.prompt_cache_options?.ttl) ? payload.prompt_cache_options.ttl : null;
  }
  let controls = 0; const locations = new Set(), ttls = new Set();
  function control(value, location) {
    if (!value || typeof value !== "object") return;
    if (own(value, "cache_control")) {
      controls++; locations.add(location);
      if (["1h", "5m"].includes(value.cache_control?.ttl)) ttls.add(value.cache_control.ttl);
    }
  }
  for (const block of Array.isArray(payload?.system) ? payload.system : []) control(block, "system");
  for (const tool of Array.isArray(payload?.tools) ? payload.tools : []) control(tool, "tools");
  for (const message of Array.isArray(payload?.messages) ? payload.messages : []) {
    const location = ["system", "developer"].includes(message?.role) ? "system" : "messages";
    control(message, location);
    for (const block of Array.isArray(message?.content) ? message.content : []) control(block, location);
  }
  return { cacheWarming: ["off", "on"].includes(cacheWarming) ? cacheWarming : "unknown",
    cacheWarmingScope: "extra_keepalive_only", providerCaching: "unknown", promptCacheKey: key,
    promptCacheRetention: retention, promptCacheOptions: options,
    cacheControl: { state: controls ? "sent" : !supported ? "unknown" : api === "openai-responses" ? "unsupported" : "omitted",
      count: controls, locations: [...locations].sort(), ttl: [...ttls].sort() },
    supportBasis: "installed_sdk_api", effect: "wire_fields_do_not_prove_provider_cache_or_billing" };
}

const unknownDrift = () => ({ comparable: false, firstChangedRegion: "unknown", firstChangedMessageIndex: null,
  stableHistoryUtf8Bytes: null, previousTailUtf8Bytes: null, currentTailUtf8Bytes: null, previousMessageCount: null,
  semanticCommonPrefixMessages: null, stableSemanticHistoryUtf8Bytes: null, cacheCheckpointsChanged: null,
  cacheControlOnly: null, cacheKeyChanged: null });
const unknownLengths = () => ({ systemUtf8Bytes: null, toolsUtf8Bytes: null, historyUtf8Bytes: null, messageUtf8Bytes: [], complete: false });

// Remove only fields at protocol-defined cache-control locations. A schema
// property, tool input or model text called cache_control remains semantic data.
function withoutControl(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== "cache_control")) : value;
}
function messageWithoutControl(message) {
  const result = withoutControl(message);
  return result && typeof result === "object" && Array.isArray(result.content)
    ? { ...result, content: result.content.map(withoutControl) } : result;
}
function cacheCheckpoints(payload, api) {
  if (!["openai-completions", "anthropic-messages"].includes(api)) return [];
  const checkpoints = [], add = (value, path) => { if (own(value, "cache_control")) checkpoints.push([path, value.cache_control]); };
  if (api === "anthropic-messages") for (const [index, block] of (Array.isArray(payload.system) ? payload.system : []).entries()) add(block, ["system", index]);
  for (const [index, tool] of (Array.isArray(payload.tools) ? payload.tools : []).entries()) add(tool, ["tools", index]);
  for (const [index, message] of (Array.isArray(payload.messages) ? payload.messages : []).entries()) {
    add(message, ["messages", index]);
    for (const [blockIndex, block] of (Array.isArray(message?.content) ? message.content : []).entries()) add(block, ["messages", index, "content", blockIndex]);
  }
  return checkpoints;
}
function prefixEvidence(payload, api, hash, previous, identity, maxMessageHashes) {
  let system, messages;
  if (api === "openai-completions") {
    const rows = Array.isArray(payload.messages) ? payload.messages : null;
    system = rows?.filter(row => ["system", "developer"].includes(row?.role));
    messages = rows?.filter(row => !["system", "developer"].includes(row?.role));
  } else if (api === "openai-responses") {
    const rows = Array.isArray(payload.input) ? payload.input : typeof payload.input === "string" ? [payload.input] : null;
    system = { instructions: payload.instructions ?? null, messages: rows?.filter(row => ["system", "developer"].includes(row?.role)) || [] };
    messages = rows?.filter(row => !["system", "developer"].includes(row?.role));
  } else if (api === "anthropic-messages") {
    system = payload.system ?? null; messages = Array.isArray(payload.messages) ? payload.messages : null;
  }
  const tools = payload.tools ?? [], systemHash = system === undefined ? null : hash(system), toolsHash = hash(tools);
  const complete = Array.isArray(messages) && messages.length <= maxMessageHashes;
  const messageHashes = Array.isArray(messages) ? messages.slice(0, maxMessageHashes).map(hash) : [];
  const bytes = value => Buffer.byteLength(canonical(value));
  const messageUtf8Bytes = Array.isArray(messages) ? messages.slice(0, maxMessageHashes).map(bytes) : [];
  // History byte sums describe complete canonical messages, excluding the
  // outer array framing. They are neither tokenizer output nor cached tokens.
  const segmentLengths = { systemUtf8Bytes: system === undefined ? null : bytes(system), toolsUtf8Bytes: bytes(tools),
    historyUtf8Bytes: complete ? sum(messageUtf8Bytes) : null, messageUtf8Bytes, complete };
  let normalizedHash = null, semanticMessageHashes = [], semanticMessageUtf8Bytes = [];
  if (complete && system !== undefined) {
    const strip = api !== "openai-responses";
    const normalizedSystem = !strip ? system : api === "openai-completions" ? system.map(messageWithoutControl)
      : Array.isArray(system) ? system.map(withoutControl) : system;
    const normalizedTools = strip && Array.isArray(tools) ? tools.map(withoutControl) : tools;
    const normalizedMessages = strip ? messages.map(messageWithoutControl) : messages;
    semanticMessageHashes = normalizedMessages.map(hash); semanticMessageUtf8Bytes = normalizedMessages.map(bytes);
    normalizedHash = hash({ system: hash(normalizedSystem), tools: hash(normalizedTools), messages: semanticMessageHashes });
  }
  const fingerprint = { ...identity, systemHash, toolsHash, messageHashes, complete, segmentLengths, normalizedHash,
    semanticMessageHashes, semanticMessageUtf8Bytes, cacheCheckpointsHash: hash(cacheCheckpoints(payload, api)),
    bindingMatches: Boolean(identity.model && payload.model === identity.model),
    cacheKeyFingerprint: own(payload, "prompt_cache_key") ? hash(payload.prompt_cache_key) : "omitted" };
  const result = { hashScope: "hmac_sha256_runtime", systemHash, toolsHash, messageHashes,
    messageCount: Array.isArray(messages) ? messages.length : null, hashesComplete: complete,
    segmentLengths, drift: unknownDrift(), previousRequestId: previous?.requestId || null,
    commonPrefixMessages: null, change: "unknown", observedChanges: [], rootCause: "unknown" };
  if (!previous) { result.change = "baseline_unavailable"; return { result, fingerprint }; }
  const prior = previous.fingerprint;
  const provenance = ["sourceId", "revision", "api", "provider", "model", "ownerSessionId", "nativeSessionIdHash", "cacheNamespaceHash"];
  const sameProvenance = complete && prior.complete && fingerprint.bindingMatches && prior.bindingMatches
    && provenance.every(key => identity[key] !== null && identity[key] !== undefined && prior[key] === identity[key]);
  if (sameProvenance) {
    result.drift.cacheKeyChanged = prior.cacheKeyFingerprint !== fingerprint.cacheKeyFingerprint;
    // Changed wire key is another namespace boundary. The difference can be
    // observed, but no structural reuse assertion crosses it.
    if (!result.drift.cacheKeyChanged) {
      let common = 0;
      while (common < prior.messageHashes.length && common < messageHashes.length && prior.messageHashes[common] === messageHashes[common]) common++;
      const historyChanged = common !== prior.messageHashes.length || common !== messageHashes.length;
      const systemChanged = systemHash !== prior.systemHash, toolsChanged = toolsHash !== prior.toolsHash;
      const firstChangedRegion = systemChanged ? "system" : toolsChanged ? "tools" : historyChanged ? "history" : "none";
      const stableBytes = sum(messageUtf8Bytes.slice(0, common));
      let semanticCommon = 0;
      while (semanticCommon < prior.semanticMessageHashes.length && semanticCommon < semanticMessageHashes.length
        && prior.semanticMessageHashes[semanticCommon] === semanticMessageHashes[semanticCommon]) semanticCommon++;
      result.drift = { comparable: true, firstChangedRegion,
        firstChangedMessageIndex: firstChangedRegion === "history" ? common : null,
        stableHistoryUtf8Bytes: stableBytes, previousTailUtf8Bytes: prior.segmentLengths.historyUtf8Bytes - stableBytes,
        currentTailUtf8Bytes: segmentLengths.historyUtf8Bytes - stableBytes, previousMessageCount: prior.messageHashes.length,
        semanticCommonPrefixMessages: semanticCommon, stableSemanticHistoryUtf8Bytes: sum(semanticMessageUtf8Bytes.slice(0, semanticCommon)),
        cacheCheckpointsChanged: fingerprint.cacheCheckpointsHash !== prior.cacheCheckpointsHash,
        cacheControlOnly: firstChangedRegion !== "none" && normalizedHash !== null && normalizedHash === prior.normalizedHash,
        cacheKeyChanged: false };
    }
  }
  const binding = ["sourceId", "revision", "api", "model", "ownerSessionId", "nativeSessionIdHash"];
  if (binding.some(key => prior[key] !== identity[key])) {
    result.change = "binding_changed"; result.observedChanges.push("binding_changed"); return { result, fingerprint };
  }
  if (!identity.ownerSessionId || !identity.nativeSessionIdHash || !complete || !prior.complete) return { result, fingerprint };
  if (systemHash !== prior.systemHash) result.observedChanges.push("system_changed");
  if (toolsHash !== prior.toolsHash) result.observedChanges.push("tools_changed");
  let common = 0;
  while (common < prior.messageHashes.length && common < messageHashes.length && prior.messageHashes[common] === messageHashes[common]) common++;
  result.commonPrefixMessages = common;
  result.change = common < Math.min(prior.messageHashes.length, messageHashes.length) ? "history_rewritten"
    : messageHashes.length > prior.messageHashes.length ? "history_appended"
      : messageHashes.length < prior.messageHashes.length ? "history_shortened" : "unchanged";
  if (result.change !== "unchanged") result.observedChanges.push(result.change);
  return { result, fingerprint };
}

function requestLatency(now, enteredAt, purpose) {
  let started = null, revision = 0, finished = false;
  const fields = { reasoning: "firstReasoningMs", text: "firstOutputTextMs", tool_call: "firstToolCallMs" };
  const value = { version: 1, basis: "actual_fetch", purpose: ["model_turn", "compaction"].includes(purpose) ? purpose : "unknown",
    requestPreparationMs: null, responseHeadersMs: null, firstByteMs: null, firstModelEventMs: null, firstModelEventKind: null,
    firstReasoningMs: null, firstToolCallMs: null, firstOutputTextMs: null, totalMs: null };
  const duration = (end, begin) => {
    const ms = Number.isFinite(end) && Number.isFinite(begin) && end >= begin ? Math.round((end - begin) * 1000) / 1000 : null;
    return Number.isFinite(ms) ? ms : null;
  };
  const elapsed = () => started === null ? null : duration(now(), started);
  const mark = name => { if (value[name] === null) { const ms = elapsed(); if (ms !== null) { value[name] = ms; revision++; } } };
  return {
    start() { started = now(); value.requestPreparationMs = duration(started, enteredAt); },
    headers() { mark("responseHeadersMs"); },
    bytes(chunk) { if (!finished && chunk?.byteLength > 0) mark("firstByteMs"); },
    content(kinds) {
      if (finished || !kinds.length || value.firstModelEventMs !== null && kinds.every(kind => value[fields[kind]] !== null)) return;
      const ms = elapsed(); if (ms === null) return;
      if (value.firstModelEventMs === null) { value.firstModelEventMs = ms; value.firstModelEventKind = kinds.length === 1 ? kinds[0] : null; revision++; }
      for (const kind of kinds) if (value[fields[kind]] === null) { value[fields[kind]] = ms; revision++; }
    },
    end() { if (!finished) { mark("totalMs"); finished = true; } },
    snapshot: () => ({ ...value }), get revision() { return revision; },
  };
}

// Raw provider usage must remain distinct from the SDK's zero-filled usage.
// An absent field is null, never an invented cache miss or a known zero.
function usageTracker(api, latency, onContent = () => {}) {
  let contentObserved = false, reasoningTokens = null;
  const values = Object.fromEntries(COUNTS.map(key => [key, null]));
  const presence = new Set(); let reported = false, finalUsage = false, terminal = false, failed = false, normalStopReason = false, counterConflict = false;
  const put = (key, value, field) => { if (value !== undefined && value !== null) { presence.add(field); values[key] = number(value); } };
  const rawUsage = (usage, final = false) => {
    if (!usage || typeof usage !== "object") return;
    reported = true; if (final) finalUsage = true;
    // OpenAI usage objects replace previous snapshots. Only Anthropic defines
    // complementary input-at-start/output-at-final-delta usage. Do not merge
    // stale OpenAI counters into a later partial usage object.
    if (api === "openai-completions" || api === "openai-responses") {
      for (const key of COUNTS) values[key] = null;
      reasoningTokens = null;
      finalUsage = final;
    }
    if (api === "openai-completions") {
      put("prompt", usage.prompt_tokens, "prompt_tokens"); put("output", usage.completion_tokens, "completion_tokens");
      if (usage.completion_tokens_details?.reasoning_tokens !== undefined && usage.completion_tokens_details?.reasoning_tokens !== null) {
        reasoningTokens = number(usage.completion_tokens_details.reasoning_tokens);
      }
      const aliases = [[usage.prompt_tokens_details?.cached_tokens, "prompt_tokens_details.cached_tokens"],
        [usage.prompt_cache_hit_tokens, "prompt_cache_hit_tokens"], [usage.cached_tokens, "cached_tokens"]]
        .filter(([value]) => value !== undefined && value !== null);
      for (const [, field] of aliases) presence.add(field);
      if (aliases.length) put("read", aliases[0][0], aliases[0][1]);
      if (new Set(aliases.map(([value]) => number(value))).size > 1) counterConflict = true;
      put("write", usage.prompt_tokens_details?.cache_write_tokens, "prompt_tokens_details.cache_write_tokens");
    } else if (api === "openai-responses") {
      put("prompt", usage.input_tokens, "input_tokens"); put("output", usage.output_tokens, "output_tokens");
      if (usage.output_tokens_details?.reasoning_tokens !== undefined && usage.output_tokens_details?.reasoning_tokens !== null) {
        reasoningTokens = number(usage.output_tokens_details.reasoning_tokens);
      }
      put("read", usage.input_tokens_details?.cached_tokens, "input_tokens_details.cached_tokens");
      put("write", usage.input_tokens_details?.cache_write_tokens, "input_tokens_details.cache_write_tokens");
    } else if (api === "anthropic-messages") {
      put("fresh", usage.input_tokens, "input_tokens"); put("output", usage.output_tokens, "output_tokens");
      put("read", usage.cache_read_input_tokens, "cache_read_input_tokens"); put("write", usage.cache_creation_input_tokens, "cache_creation_input_tokens");
    }
  };
  function frame(text) {
    const data = text.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
    if (!data) return;
    if (data === "[DONE]") { if (api === "openai-completions") terminal = normalStopReason; return; }
    let event;
    try { event = JSON.parse(data); } catch { return; }
    let textDelta = false, reasoningDelta = false, toolDelta = false;
    if (api === "openai-completions") {
      const choices = Array.isArray(event.choices) ? event.choices : [];
      rawUsage(event.usage, normalStopReason || choices.some(choice => Boolean(choice?.finish_reason)));
      for (const choice of choices) {
        if (["stop", "tool_calls", "function_call"].includes(choice.finish_reason)) { normalStopReason = true; terminal = true; }
        else if (choice.finish_reason) failed = true;
        if (typeof choice.delta?.content === "string" && choice.delta.content) textDelta = true;
        if (["reasoning_content", "reasoning", "reasoning_text"].some(key => typeof choice.delta?.[key] === "string" && choice.delta[key])
          || Array.isArray(choice.delta?.reasoning_details) && choice.delta.reasoning_details.some(detail =>
            detail?.type === "reasoning.text" && typeof detail.text === "string" && detail.text
            || detail?.type === "reasoning.summary" && typeof detail.summary === "string" && detail.summary)) reasoningDelta = true;
        if (Array.isArray(choice.delta?.tool_calls) && choice.delta.tool_calls.some(call =>
          typeof call?.function?.name === "string" && call.function.name || typeof call?.function?.arguments === "string" && call.function.arguments)) toolDelta = true;
      }
      if (event.error) failed = true;
    } else if (api === "openai-responses") {
      if (["response.completed", "response.failed", "response.incomplete"].includes(event.type)) {
        rawUsage(event.response?.usage, true); terminal = event.type === "response.completed" && event.response?.status === "completed";
        if (!terminal) failed = true;
      }
      if (["error", "response.error"].includes(event.type)) failed = true;
      textDelta = event.type === "response.output_text.delta" && typeof event.delta === "string" && Boolean(event.delta);
      reasoningDelta = ["response.reasoning_summary_text.delta", "response.reasoning_text.delta"].includes(event.type) && typeof event.delta === "string" && Boolean(event.delta);
      toolDelta = event.type === "response.function_call_arguments.delta" && typeof event.delta === "string" && Boolean(event.delta)
        || event.type === "response.output_item.added" && event.item?.type === "function_call" && typeof event.item.name === "string" && Boolean(event.item.name);
      if (event.type === "response.output_item.done") {
        const item = event.item, hasText = parts => Array.isArray(parts) && parts.some(part => typeof part?.text === "string" && part.text);
        // The pinned SDK accepts a completed text item even without deltas.
        // Encrypted reasoning/signatures are not public model-content evidence.
        textDelta ||= item?.type === "message" && Array.isArray(item.content) && item.content.some(part =>
          part?.type === "output_text" && typeof part.text === "string" && part.text || part?.type === "refusal" && typeof part.refusal === "string" && part.refusal);
        reasoningDelta ||= item?.type === "reasoning" && (hasText(item.summary) || hasText(item.content));
        toolDelta ||= item?.type === "function_call" && typeof item.name === "string" && Boolean(item.name);
      }
    } else if (api === "anthropic-messages") {
      if (event.type === "message_start") rawUsage(event.message?.usage);
      if (event.type === "message_delta") {
        rawUsage(event.usage, own(event.usage, "output_tokens") && ["end_turn", "tool_use", "stop_sequence"].includes(event.delta?.stop_reason));
        if (["end_turn", "tool_use", "stop_sequence"].includes(event.delta?.stop_reason)) normalStopReason = true;
        else if (event.delta?.stop_reason) failed = true;
      }
      if (event.type === "message_stop") terminal = normalStopReason;
      if (event.type === "error") failed = true;
      textDelta = event.type === "content_block_delta" && event.delta?.type === "text_delta" && typeof event.delta.text === "string" && Boolean(event.delta.text);
      reasoningDelta = event.type === "content_block_delta" && event.delta?.type === "thinking_delta" && typeof event.delta.thinking === "string" && Boolean(event.delta.thinking);
      if (event.type === "content_block_start") {
        textDelta ||= event.content_block?.type === "text" && typeof event.content_block.text === "string" && Boolean(event.content_block.text);
        reasoningDelta ||= event.content_block?.type === "thinking" && typeof event.content_block.thinking === "string" && Boolean(event.content_block.thinking);
      }
      toolDelta = event.type === "content_block_delta" && event.delta?.type === "input_json_delta" && typeof event.delta.partial_json === "string" && Boolean(event.delta.partial_json)
        || event.type === "content_block_start" && event.content_block?.type === "tool_use" && typeof event.content_block.name === "string" && Boolean(event.content_block.name);
    }
    const kinds = [...(reasoningDelta ? ["reasoning"] : []), ...(toolDelta ? ["tool_call"] : []), ...(textDelta ? ["text"] : [])];
    latency.content(kinds);
    if (kinds.length && !contentObserved) { contentObserved = true; onContent(); }
  }
  let pending = "", discarded = false, decode = new TextDecoder();
  return {
    push(chunk) {
      pending += decode.decode(chunk, { stream: true });
      let boundary;
      while ((boundary = /\r?\n\r?\n/.exec(pending))) {
        if (!discarded && boundary.index <= 2_000_000) frame(pending.slice(0, boundary.index));
        pending = pending.slice(boundary.index + boundary[0].length); discarded = false;
      }
      if (pending.length > 2_000_000) { pending = pending.slice(-2048); discarded = true; }
    },
    end() { if (!discarded) frame(pending + decode.decode()); pending = ""; },
    snapshot(bodyState) {
      const out = { ...values };
      if (api === "anthropic-messages") out.prompt = sum([out.fresh, out.read, out.write]);
      else if (out.prompt !== null && out.read !== null && out.write !== null && out.read + out.write <= out.prompt) out.fresh = out.prompt - out.read - out.write;
      const conflicting = counterConflict || out.prompt !== null && (out.read !== null && out.read > out.prompt
        || out.read !== null && out.write !== null && out.read + out.write > out.prompt);
      const ended = ["ended", "sdk_closed_after_terminal"].includes(bodyState);
      const complete = ended && terminal && !failed && finalUsage && !conflicting
        && out.prompt !== null && out.read !== null && out.output !== null;
      return { reported, complete, finalUsageReported: finalUsage, state: complete ? "reported_complete" : reported ? "reported_partial" : "not_reported",
        inputSemantics: api === "anthropic-messages" ? "fresh_excludes_cache_read_and_write" : APIS.has(api) ? "prompt_includes_cache_read_and_write" : "unknown",
        counts: out, ...(reasoningTokens !== null ? { reasoningTokens } : {}), rawFieldPresence: [...presence].sort(), breakdownComplete: complete && COUNTS.every(key => out[key] !== null),
        conflicting, protocolTerminal: terminal && !failed, cacheHitRatio: complete && out.prompt > 0 ? out.read / out.prompt : null,
        cacheHitEvidence: complete ? out.read > 0 ? "provider_reported_hit" : "provider_reported_zero_read" : "unknown",
        ttft: { clientFirstTextMs: latency.snapshot().firstOutputTextMs, cacheEffect: "unknown" }, billing: { state: "unknown", reason: "provider_billing_not_observed" } };
    },
    get terminal() { return terminal && !failed; },
  };
}

/** Observe actual fetch calls, including retries; never initiate a request. */
function createPiCacheObservation({ identity = {}, getContext = () => ({}), onObservation = () => {},
  now = () => performance.now(), cacheWarming = "off", maxMessageHashes = 2048, maxRecords = 1024 } = {}) {
  const secret = randomBytes(32), hash = value => createHmac("sha256", secret).update(canonical(value)).digest("hex");
  const fixed = { sourceId: safeId(identity.sourceId), revision: number(identity.revision ?? identity.sourceRevision),
    api: APIS.has(identity.api) ? identity.api : null, provider: safeId(identity.provider), model: safeId(identity.model, true), ownerSessionId: safeId(identity.ownerSessionId) };
  maxMessageHashes = Number.isSafeInteger(maxMessageHashes) && maxMessageHashes > 0 ? Math.min(maxMessageHashes, 4096) : 2048;
  maxRecords = Number.isSafeInteger(maxRecords) && maxRecords > 0 ? Math.min(maxRecords, 2048) : 1024;
  let sequence = 0, previous = null, closed = false; const records = [], attempts = new Map(), wrapped = new WeakSet(), wrappers = new WeakMap();
  const emit = record => { try { onObservation(clone(record)); } catch { /* Diagnostics cannot change model execution. */ } };
  const store = record => { records.push(record); if (records.length > maxRecords) records.shift(); emit(record); };
  function wrapFetch(fetchImpl) {
    if (typeof fetchImpl !== "function") throw new TypeError("fetch implementation required");
    if (wrapped.has(fetchImpl)) return fetchImpl;
    if (wrappers.has(fetchImpl)) return wrappers.get(fetchImpl);
    const observedFetch = async function observedFetch(input, init = {}) {
      if (closed) return fetchImpl(input, init);
      const enteredAt = now();
      let context = {};
      try { context = getContext() || {}; } catch { /* Missing provenance remains unknown. */ }
      // Native Pi IDs also act as prompt-cache keys in this SDK. Keep only
      // their HMAC here; MH owner/turn identifiers retain host correlation.
      const nativeId = safeId(context.nativeSessionId);
      const namespace = typeof context.cacheNamespace === "string" && context.cacheNamespace.length > 0 && context.cacheNamespace.length <= 4096
        ? context.cacheNamespace : null;
      const id = { ...fixed, nativeSessionIdHash: nativeId ? hash(nativeId) : null,
        cacheNamespaceHash: namespace ? hash(namespace) : null, turnId: safeId(context.turnId) };
      const turnKey = id.turnId || "unknown", attempt = (attempts.get(turnKey) || 0) + 1; attempts.set(turnKey, attempt);
      if (attempts.size > maxRecords) attempts.delete(attempts.keys().next().value);
      const notifyContent = init[PI_MODEL_CONTENT];
      const transportInit = { ...init }; delete transportInit[PI_MODEL_CONTENT];
      const latency = requestLatency(now, enteredAt, context.purpose), tracker = usageTracker(id.api, latency,
        () => { if (typeof notifyContent === "function") notifyContent(); });
      const record = { version: 1, requestId: randomUUID(), sequence: ++sequence, attempt, startedAt: new Date().toISOString(), identity: id,
        httpStatus: null, bodyState: "not_started", payloadObserved: false, bindingMatches: null,
        contextCoverage: coverageOf(context.coverage), declaredChangeReasons: [...new Set((Array.isArray(context.changeReasons) ? context.changeReasons : []).filter(reason => REASONS.has(reason)))],
        prefix: { change: "unknown", rootCause: "unknown", segmentLengths: unknownLengths(), drift: unknownDrift() },
        policy: { providerCaching: "unknown" }, usage: tracker.snapshot("not_started"), latency: latency.snapshot() };
      try {
        // The installed SDK serializes a string body. Do not clone/tee an
        // arbitrary Request or touch its headers to obtain diagnostic input.
        if (typeof init.body === "string" && Buffer.byteLength(init.body) <= 8_000_000) {
          const payload = JSON.parse(init.body);
          if (payload && typeof payload === "object" && !Array.isArray(payload)) {
            record.payloadObserved = true; record.bindingMatches = id.model ? payload.model === id.model : null;
            record.policy = wirePolicy(payload, id.api, hash, cacheWarming);
            const fingerprint = prefixEvidence(payload, id.api, hash, previous, id, maxMessageHashes);
            record.prefix = fingerprint.result; previous = { requestId: record.requestId, fingerprint: fingerprint.fingerprint };
          }
        }
      } catch { record.observationIssue = "payload_observation_unavailable"; previous = null; }
      if (!record.payloadObserved) previous = null;
      store(record);
      let response;
      // Payload hashing and diagnostic delivery precede this boundary. The
      // request's first-text latency starts when the actual fetch is invoked.
      latency.start(); record.latency = latency.snapshot();
      try { response = await fetchImpl(input, transportInit); }
      catch (error) { latency.end(); record.latency = latency.snapshot(); record.bodyState = "transport_failed"; record.usage = tracker.snapshot(record.bodyState); emit(record); throw error; }
      latency.headers(); record.latency = latency.snapshot(); record.httpStatus = response.status; emit(record);
      if (!response.ok || !response.body) {
        latency.end(); record.latency = latency.snapshot(); record.bodyState = response.ok ? "ended" : "discarded_error"; record.usage = tracker.snapshot(record.bodyState); emit(record); return response;
      }
      let reader;
      try { reader = response.body.getReader(); } catch { record.observationIssue = "response_observation_unavailable"; emit(record); return response; }
      let cancelled = false, released = false;
      const release = () => { if (!released) { released = true; reader.releaseLock(); } };
      const update = state => { latency.end(); record.latency = latency.snapshot(); record.bodyState = state; record.usage = tracker.snapshot(state); emit(record); };
      const body = new ReadableStream({
        async pull(controller) {
          try {
            const chunk = await reader.read(); if (cancelled) return;
            if (chunk.done) {
              try { tracker.end(); } catch { record.observationIssue = "stream_observation_unavailable"; }
              update("ended"); controller.close(); release();
            } else {
              const revision = latency.revision;
              latency.bytes(chunk.value);
              try { tracker.push(chunk.value); } catch { record.observationIssue = "stream_observation_unavailable"; }
              record.bodyState = "reading"; record.usage = tracker.snapshot("reading"); record.latency = latency.snapshot();
              if (latency.revision !== revision) emit(record);
              controller.enqueue(chunk.value);
            }
          } catch (error) { if (cancelled) return; update("interrupted"); controller.error(error); release(); }
        },
        async cancel(reason) {
          cancelled = true; update(tracker.terminal ? "sdk_closed_after_terminal" : "cancelled");
          try { await reader.cancel(reason); } finally { release(); }
        },
      }, { highWaterMark: 0 });
      const observed = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
      for (const key of ["url", "redirected", "type"]) Object.defineProperty(observed, key, { value: response[key] });
      return observed;
    };
    wrapped.add(observedFetch); wrappers.set(fetchImpl, observedFetch); return observedFetch;
  }
  return { wrapFetch, snapshot: () => clone(records), close() { closed = true; previous = null; attempts.clear(); secret.fill(0); } };
}

module.exports = { createPiCacheObservation, PI_MODEL_CONTENT };
