"use strict";

// Isolated, query-only provider calls. Source discovery and credential storage
// stay in the injected trusted resolver; this module never scans configurations.
const { publicBinding, bindingKey, endpointHash, domains } = require("./web-capabilities");
const { normalizeNativeSearch } = require("./web-native-protocol");
const object = value => value && typeof value === "object" && !Array.isArray(value);
const fault = code => Object.assign(new Error(code), { code });
const copy = value => JSON.parse(JSON.stringify(value));
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const sum = values => values.every(value => value !== null) ? values.reduce((a, b) => a + b, 0) : null;
const AUTH = { "openai-responses": "bearer", "anthropic-messages": "anthropic-api-key", "google-generative-ai": "google-api-key" };
function resolveNativeSearchCapability(input, declaration) {
  let key;
  try { key = bindingKey(publicBinding(input)); } catch { return { status: "unsupported", adapterStatus: "unsupported", reason: "binding_invalid" }; }
  const base = { bindingKey: key, kind: "provider_native_search", status: "unknown", adapterStatus: "unsupported", protocol: null, authType: null, reference: null };
  if (!object(declaration) || declaration.status !== "supported") return { ...base, status: declaration?.status === "unsupported" ? "unsupported" : "unknown" };
  const protocol = declaration.protocol, authType = declaration.authType;
  const route = protocol === input.api || ["openai-responses", "google-generative-ai"].includes(protocol) && input.api === "openai-completions";
  if (!AUTH[protocol] || !route || authType !== AUTH[protocol]
    || typeof declaration.reference !== "string" || !declaration.reference || declaration.reference.length > 2000
    || /[\x00-\x1f\x7f]/.test(declaration.reference)
    || protocol === "anthropic-messages" && declaration.toolType && declaration.toolType !== "web_search_20250305"
    || protocol !== "anthropic-messages" && declaration.toolType && declaration.toolType !== (protocol === "google-generative-ai" ? "googleSearch" : "web_search")) return { ...base, status: "unsupported", reason: "protocol_or_auth_unsupported" };
  return { ...base, status: "supported", adapterStatus: "supported", protocol, authType, reference: declaration.reference,
    toolType: protocol === "anthropic-messages" ? "web_search_20250305" : protocol === "google-generative-ai" ? "googleSearch" : "web_search" };
}
function sanitize(value, secret) {
  if (typeof value === "string") {
    if (secret) for (const needle of new Set([secret, encodeURIComponent(secret)])) value = value.split(needle).join("[REDACTED]");
    return value;
  }
  if (Array.isArray(value)) return value.map(item => sanitize(item, secret));
  return object(value) ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitize(item, secret)])) : value;
}
function check(signal) { if (signal.aborted) throw fault("ABORT_ERR"); }
function raceAbort(promise, signal, late) {
  check(signal);
  return new Promise((resolve, reject) => {
    let settled = false;
    const abort = () => { if (!settled) { settled = true; signal.removeEventListener("abort", abort); reject(fault("ABORT_ERR")); } };
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(promise).then(value => {
      signal.removeEventListener("abort", abort);
      if (settled) { try { late?.(value); } catch {} return; }
      settled = true; resolve(value);
    }, error => { signal.removeEventListener("abort", abort); if (!settled) { settled = true; reject(error); } });
  });
}
async function readJson(response, signal, maxBytes) {
  let reader;
  try {
    if (Number(response.headers?.get("content-length")) > maxBytes) throw fault("WEB_NATIVE_RESPONSE_TOO_LARGE");
    if (!(response.headers?.get("content-type") || "").toLowerCase().split(";")[0].trim().match(/^application\/(?:json|[a-z0-9.+-]+\+json)$/)) throw fault("WEB_NATIVE_CONTENT_TYPE_UNSUPPORTED");
    if (!response.body) throw fault("WEB_NATIVE_TRANSPORT_UNCONFIRMED");
    reader = response.body.getReader(); const chunks = []; let bytes = 0;
    while (true) {
      const part = await raceAbort(reader.read(), signal); check(signal);
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > maxBytes) throw fault("WEB_NATIVE_RESPONSE_TOO_LARGE");
      chunks.push(Buffer.from(part.value));
    }
    let payload;
    try { payload = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw fault("WEB_NATIVE_RESPONSE_INVALID"); }
    if (!object(payload)) throw fault("WEB_NATIVE_RESPONSE_INVALID");
    return payload;
  } finally { if (reader) { reader.cancel().catch(() => {}); try { reader.releaseLock(); } catch {} } else response.body?.cancel().catch(() => {}); }
}
function requestUsage(api, payload, attempt, terminal) {
  const usage = api === "google-generative-ai" ? payload?.usageMetadata : payload?.usage;
  let promptTokens = null, outputTokens = null, cacheReadTokens = null, cacheWriteTokens = null, totalTokens = null, searchRequests = null, reasoningTokens = null;
  if (object(usage)) {
    if (api === "openai-responses") {
      promptTokens = count(usage.input_tokens); outputTokens = count(usage.output_tokens); totalTokens = count(usage.total_tokens);
      cacheReadTokens = count(usage.input_tokens_details?.cached_tokens); cacheWriteTokens = count(usage.input_tokens_details?.cache_write_tokens);
      reasoningTokens = count(usage.output_tokens_details?.reasoning_tokens);
    } else if (api === "anthropic-messages") {
      cacheReadTokens = count(usage.cache_read_input_tokens); cacheWriteTokens = count(usage.cache_creation_input_tokens);
      promptTokens = sum([count(usage.input_tokens), cacheReadTokens, cacheWriteTokens]); outputTokens = count(usage.output_tokens);
      totalTokens = sum([promptTokens, outputTokens]); searchRequests = count(usage.server_tool_use?.web_search_requests);
    } else {
      promptTokens = count(usage.promptTokenCount); cacheReadTokens = count(usage.cachedContentTokenCount);
      reasoningTokens = count(usage.thoughtsTokenCount);
      // Google reports candidate and thought counts separately. Do not silently
      // claim an inclusive output count when one component was not reported.
      outputTokens = sum([count(usage.candidatesTokenCount), reasoningTokens]); totalTokens = count(usage.totalTokenCount);
    }
  }
  return { attempt, api, terminal, basis: "provider_raw", promptTokens, outputTokens, totalTokens, cacheReadTokens, cacheWriteTokens,
    reasoningTokens, searchRequests, reported: object(usage) };
}
function usageResult(requests) {
  return { version: 1, requestCount: requests.length, requests: copy(requests), complete: requests.length > 0 && requests.every(row => row.terminal && row.promptTokens !== null && row.outputTokens !== null),
    promptTokens: sum(requests.map(row => row.promptTokens)), outputTokens: sum(requests.map(row => row.outputTokens)), totalTokens: sum(requests.map(row => row.totalTokens)),
    cacheReadTokens: sum(requests.map(row => row.cacheReadTokens)), cacheWriteTokens: sum(requests.map(row => row.cacheWriteTokens)) };
}
function terminal(api, payload) {
  if (api === "openai-responses") return payload.status === "completed" && Array.isArray(payload.output);
  if (api === "anthropic-messages") return payload.type === "message" && Array.isArray(payload.content) && ["end_turn", "pause_turn"].includes(payload.stop_reason);
  return Array.isArray(payload.candidates) && payload.candidates.length === 1 && payload.candidates[0]?.finishReason === "STOP";
}
function answerText(api, payload) {
  const blocks = api === "openai-responses" ? (payload.output || []).filter(row => row?.type === "message").flatMap(row => row.content || [])
    : api === "anthropic-messages" ? payload.content || [] : payload.candidates?.[0]?.content?.parts || [];
  return blocks.filter(row => object(row) && typeof row.text === "string" && (api === "google-generative-ai" ? row.thought !== true : ["text", "output_text"].includes(row.type))).map(row => row.text).join("\n");
}
function safeSource(row, allowed) {
  if (!row || typeof row.url !== "string" || row.url.includes("[REDACTED]")) return false;
  try {
    // Lazy require avoids host -> executor -> parser -> host initialization cycles.
    const { safeUrl, isPublicAddress } = require("./web-tools-host");
    const net = require("node:net"), url = safeUrl(row.url), host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    return !(host === "localhost" || /\.(?:local|internal|localhost)$/.test(host))
      && (!net.isIP(host) || isPublicAddress(host)) && (!allowed.length || allowed.some(domain => host === domain || host.endsWith("." + domain)));
  } catch { return false; }
}
function endpoint(baseUrl, api, model, source) {
  const url = new URL(baseUrl);
  if (url.username || url.password || url.search || url.hash || !(url.protocol === "https:" || url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) throw fault("WEB_NATIVE_BINDING_CHANGED");
  if (api === "google-generative-ai") {
    if (source.kind === "cpa" || url.hostname !== "generativelanguage.googleapis.com" || url.protocol !== "https:" || url.port
      || !/^\/v1(?:beta)?(?:\/openai)?\/?$/.test(url.pathname)) throw fault("WEB_NATIVE_CAPABILITY_UNAVAILABLE");
    url.pathname = url.pathname.replace(/\/$/, "").replace(/\/openai$/, "");
  }
  const tail = api === "openai-responses" ? "/responses" : api === "anthropic-messages" ? "/messages" : "/models/" + encodeURIComponent(model) + ":generateContent";
  url.pathname = url.pathname.replace(/\/$/, "") + (url.pathname.endsWith(tail) ? "" : tail);
  return url.href;
}
function validateSource(binding, source) {
  if (!object(source) || source.id !== binding.sourceId || source.revision !== binding.revision || source.api !== binding.api
    || endpointHash(source.baseUrl) !== binding.endpointHash || !Array.isArray(source.models) || !source.models.some(row => row.id === binding.model)) throw fault("WEB_NATIVE_BINDING_CHANGED");
}
function createWebNativeExecutor(options = {}) {
  if (typeof options.resolveConnection !== "function") throw new TypeError("resolveConnection is required");
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const number = (name, fallback, min, max) => { const value = options[name] ?? fallback; if (!Number.isSafeInteger(value) || value < min || value > max) throw new TypeError("Invalid native executor limit"); return value; };
  const timeoutMs = number("timeoutMs", 20000, 1, 120000), maxBytes = number("maxResponseBytes", 1024 * 1024, 1024, 4 * 1024 * 1024);
  const maxText = number("maxTextChars", 12000, 64, 32000), maxRequests = number("maxRequests", 2, 1, 3), maxContinuations = number("maxContinuations", 1, 0, 2);
  let closed = false; const active = new Set();
  async function execute(input, args, signal) {
    const controller = new AbortController(), requests = []; let timedOut = false, attempts = 0, source = null, protocol = null;
    const abort = () => controller.abort(); signal?.addEventListener("abort", abort, { once: true }); if (signal?.aborted || closed) abort();
    active.add(controller); const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    const base = () => ({ version: 1, executionSource: "provider_native", api: protocol, attempts, usage: usageResult(requests), automaticProviderFallback: false });
    try {
      check(controller.signal);
      const binding = publicBinding(input);
      if (!object(args) || Object.keys(args).some(key => !["query", "limit", "allowedDomains", "timeRange", "language"].includes(key))
        || typeof args.query !== "string" || !args.query.trim() || args.query.length > 2000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(args.query)
        || args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > 10)) throw fault("WEB_NATIVE_INPUT_INVALID");
      if (args.timeRange || args.language) throw fault("WEB_NATIVE_FILTER_UNSUPPORTED");
      const allowed = domains(args.allowedDomains), limit = args.limit ?? 5, query = args.query.trim();
      source = await raceAbort(Promise.resolve().then(() => { check(controller.signal); return options.resolveConnection(binding, { signal: controller.signal }); }), controller.signal);
      check(controller.signal); validateSource(binding, source);
      const cap = resolveNativeSearchCapability(binding, source.searchCapability || source.nativeSearch);
      if (cap.status !== "supported") throw fault("WEB_NATIVE_CAPABILITY_UNAVAILABLE");
      protocol = cap.protocol;
      if (protocol === "google-generative-ai" && allowed.length) throw fault("WEB_NATIVE_FILTER_UNSUPPORTED");
      if (typeof source.apiKey !== "string" || !source.apiKey || source.apiKey.length > 16384 || /[\x00-\x1f\x7f]/.test(source.apiKey)) throw fault("WEB_NATIVE_AUTH_UNAVAILABLE");
      const target = endpoint(source.baseUrl, protocol, binding.model, source), headers = { "content-type": "application/json", accept: "application/json" };
      if (cap.authType === "bearer") headers.authorization = "Bearer " + source.apiKey;
      else if (cap.authType === "anthropic-api-key") { headers["x-api-key"] = source.apiKey; headers["anthropic-version"] = "2023-06-01"; }
      else headers["x-goog-api-key"] = source.apiKey;
      const messages = [{ role: "user", content: query }], texts = [], results = new Map(), citations = [], calls = new Map(); let partial = false;
      for (let continuation = 0; ; continuation++) {
        check(controller.signal); if (closed) throw fault("ABORT_ERR");
        if (attempts >= maxRequests) throw fault("WEB_NATIVE_CONTINUATION_LIMIT");
        let body;
        if (protocol === "openai-responses") body = { model: binding.model, input: query, tools: [{ type: "web_search", ...(allowed.length ? { filters: { allowed_domains: allowed } } : {}) }], tool_choice: "required", include: ["web_search_call.action.sources"], stream: false, store: false };
        else if (protocol === "anthropic-messages") body = { model: binding.model, system: "Search the web for the user's query using the web_search tool. Cite the actual sources returned.", max_tokens: 2048, tools: [{ type: cap.toolType, name: "web_search", max_uses: 3, ...(allowed.length ? { allowed_domains: allowed } : {}) }], messages, stream: false };
        else body = { systemInstruction: { parts: [{ text: "Use Google Search for the user's query. Cite the actual sources returned." }] }, contents: [{ role: "user", parts: [{ text: query }] }], tools: [{ googleSearch: {} }], generationConfig: { maxOutputTokens: 2048 } };
        if (options.beforeRequest) {
          try { await raceAbort(Promise.resolve().then(() => { check(controller.signal); return options.beforeRequest({ binding, attempt: attempts + 1, protocol }, controller.signal); }), controller.signal); }
          catch (error) { if (controller.signal.aborted) throw error; throw fault("WEB_NATIVE_BUDGET_REJECTED"); }
        }
        check(controller.signal); if (closed) throw fault("ABORT_ERR");
        const response = await raceAbort(Promise.resolve().then(() => {
          check(controller.signal); if (closed) throw fault("ABORT_ERR"); validateSource(binding, source);
          if (options.assertBinding) {
            // This last metadata assertion must be synchronous: awaiting here
            // would reopen a source-edit window after credential resolution.
            let valid;
            try { valid = options.assertBinding(binding, { signal: controller.signal }); }
            catch { throw fault("WEB_NATIVE_BINDING_CHANGED"); }
            if (valid && typeof valid.then === "function") { Promise.resolve(valid).catch(() => {}); throw fault("WEB_NATIVE_BINDING_CHANGED"); }
            if (valid === false) throw fault("WEB_NATIVE_BINDING_CHANGED");
          }
          check(controller.signal); if (closed) throw fault("ABORT_ERR");
          attempts++; requests.push(requestUsage(protocol, null, attempts, false));
          return fetchImpl(target, { method: "POST", headers, body: JSON.stringify(body), redirect: "error", signal: controller.signal });
        }), controller.signal,
          response => response?.body?.cancel().catch(() => {}));
        if (controller.signal.aborted) { response?.body?.cancel().catch(() => {}); check(controller.signal); }
        const payload = await readJson(response, controller.signal, maxBytes); check(controller.signal);
        if (!response.ok) {
          const code = payload.error?.code;
          const unsupported = response.status === 400 && ["unsupported_tool", "tool_not_supported"].includes(code) && ["tools", "tools[0]", "tools[0].type"].includes(payload.error?.param);
          throw fault(unsupported ? "WEB_NATIVE_UNSUPPORTED" : response.status === 401 || response.status === 403 ? "WEB_NATIVE_AUTH_FAILED" : response.status === 429 ? "WEB_NATIVE_RATE_LIMITED" : "WEB_NATIVE_UPSTREAM_FAILED");
        }
        const complete = terminal(protocol, payload); requests[requests.length - 1] = requestUsage(protocol, payload, attempts, complete);
        if (!complete) throw fault("WEB_NATIVE_TERMINAL_UNCONFIRMED");
        const clean = sanitize(payload, source.apiKey), normalized = normalizeNativeSearch(protocol, clean).publicResult;
        for (const row of normalized.results) if (safeSource(row, allowed)) results.set(row.id, row); else partial = true;
        for (const row of normalized.citations) if (safeSource(row, allowed) && citations.length < 100) citations.push(row);
        for (const row of normalized.calls) if (calls.size < 100 || calls.has(row.callId)) calls.set(row.callId || "attempt:" + attempts + ":" + calls.size, row);
        const text = answerText(protocol, clean); if (text) texts.push(text);
        partial ||= normalized.coverage.partial;
        if (normalized.status === "failed") throw fault("WEB_NATIVE_SEARCH_FAILED");
        if (protocol === "anthropic-messages" && payload.stop_reason === "pause_turn") {
          if (continuation >= maxContinuations || attempts >= maxRequests) throw fault("WEB_NATIVE_CONTINUATION_LIMIT");
          messages.push({ role: "assistant", content: payload.content }); continue;
        }
        const observed = [...calls.values()].some(row => row.name === "web_search" && row.status === "completed"
          && (protocol !== "google-generative-ai" || row.queries.length > 0));
        if (!observed) throw fault("WEB_NATIVE_SEARCH_NOT_INVOKED");
        let textOut = texts.join("\n"); partial ||= textOut.length > maxText || results.size > limit || normalized.status === "unconfirmed";
        textOut = textOut.slice(0, maxText); const selected = [...results.values()].slice(0, limit), ids = new Set(selected.map(row => row.id));
        const finalCitations = citations.filter(row => ids.has(row.sourceId)).map(row => {
          // Multiple turns/truncation alter the public text layout; preserve URLs
          // but never claim opaque provider offsets index the shortened answer.
          if (attempts > 1 || texts.join("\n").length > maxText) { const { startIndex, endIndex, ...rest } = row; return { ...rest, position: { state: "unknown" } }; }
          return row;
        });
        return { ...base(), status: normalized.status === "unconfirmed" ? "unconfirmed" : "completed", text: textOut, results: selected, citations: finalCitations,
          calls: [...calls.values()], retrievedAt: new Date().toISOString(), coverage: { partial, hasOpaqueNativeMetadata: normalized.coverage.hasOpaqueNativeMetadata } };
      }
    } catch (error) {
      const code = controller.signal.aborted ? timedOut ? "WEB_NATIVE_TIMEOUT" : "ABORT_ERR" : /^WEB_NATIVE_[A-Z_]+$/.test(error?.code || "") ? error.code : "WEB_NATIVE_OPERATION_FAILED";
      const unconfirmed = ["WEB_NATIVE_TIMEOUT", "WEB_NATIVE_TRANSPORT_UNCONFIRMED", "WEB_NATIVE_TERMINAL_UNCONFIRMED", "WEB_NATIVE_RESPONSE_INVALID", "WEB_NATIVE_CONTINUATION_LIMIT"].includes(code)
        || code === "WEB_NATIVE_OPERATION_FAILED" && attempts > 0;
      return { ...base(), status: code === "ABORT_ERR" ? "cancelled" : unconfirmed ? "unconfirmed" : "failed", text: "", results: [], citations: [], calls: [],
        ...(code === "WEB_NATIVE_UNSUPPORTED" ? { unsupported: true } : {}), error: { code, retryable: false, remoteExecution: attempts ? "unknown" : "not_started" }, coverage: { partial: true } };
    } finally { source = null; clearTimeout(timer); signal?.removeEventListener("abort", abort); active.delete(controller); }
  }
  return { execute, close() { closed = true; for (const controller of active) controller.abort(); } };
}
module.exports = { createWebNativeExecutor, resolveNativeSearchCapability };
