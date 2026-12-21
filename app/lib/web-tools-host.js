"use strict";

const http = require("node:http");
const https = require("node:https");
const dns = require("node:dns/promises");
const net = require("node:net");
const crypto = require("node:crypto");
const { publicBinding, bindingKey, normalizeConfiguration, resolveCapability } = require("./web-capabilities");
const { resolveNativeSearchCapability } = require("./web-native-executor");
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === "object"
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const digest = value => crypto.createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
const copy = value => JSON.parse(JSON.stringify(value));
function redactSecret(value, secret) {
  if (!secret) return value;
  if (typeof value === "string") {
    for (const needle of new Set([secret, encodeURIComponent(secret)])) value = value.split(needle).join("[REDACTED]");
    return value;
  }
  if (Array.isArray(value)) return value.map(item => redactSecret(item, secret));
  return value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactSecret(item, secret)])) : value;
}
const fault = (code, retryable = false) => Object.assign(new Error(code), { code, retryable });
const object = value => value && typeof value === "object" && !Array.isArray(value);
const nativeCount = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
function nativeUsage(value) {
  if (!object(value)) return null;
  const counts = ["promptTokens", "inputTokens", "outputTokens", "totalTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "searchRequests"];
  const out = Object.fromEntries(counts.filter(key => Object.hasOwn(value, key)).map(key => [key, nativeCount(value[key])]));
  if (value.version === 1) {
    Object.assign(out, { version: 1, requestCount: nativeCount(value.requestCount), complete: typeof value.complete === "boolean" ? value.complete : null,
      requests: (Array.isArray(value.requests) ? value.requests : []).slice(0, 3).filter(object).map(row => ({ attempt: nativeCount(row.attempt),
        api: ["openai-responses", "anthropic-messages", "google-generative-ai"].includes(row.api) ? row.api : "unknown",
        basis: row.basis === "provider_raw" ? "provider_raw" : "unknown", terminal: typeof row.terminal === "boolean" ? row.terminal : null,
        reported: typeof row.reported === "boolean" ? row.reported : null, ...Object.fromEntries(counts.map(key => [key, nativeCount(row[key])])) })) });
  }
  return out;
}
function nativeCalls(value) {
  return (Array.isArray(value) ? value : []).slice(0, 64).filter(object).map(call => ({
    ...Object.fromEntries(["id", "type", "name", "status", "query", "correlation"].filter(key => typeof call[key] === "string").map(key => [key, call[key].slice(0, key === "query" ? 2000 : 200)])),
    ...(Object.hasOwn(call, "callId") ? { callId: typeof call.callId === "string" ? call.callId.slice(0, 512) : null } : {}),
    ...(Array.isArray(call.queries) ? { queries: call.queries.filter(q => typeof q === "string").slice(0, 20).map(q => q.slice(0, 2000)) } : {}),
    ...(object(call.error) && typeof call.error.code === "string" ? { error: { code: call.error.code.slice(0, 100) } } : {}) }));
}
const checkAbort = signal => { if (signal?.aborted) throw fault("ABORT_ERR"); };
function text(value, max) {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) throw fault("WEB_INPUT_INVALID");
  return value.trim();
}
function safeUrl(input) {
  let url;
  try { url = new URL(text(input, 4096)); } catch { throw fault("WEB_URL_INVALID"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw fault("WEB_URL_FORBIDDEN");
  for (const key of url.searchParams.keys()) if (/^(?:api[_-]?key|access[_-]?token|authorization|password|secret|token)$/i.test(key)) throw fault("WEB_URL_CREDENTIALS_FORBIDDEN");
  url.hash = "";
  return url;
}
function isPublicAddress(address) {
  if (net.isIP(address) === 4) {
    const [a, b, c] = address.split(".").map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || a === 100 && b >= 64 && b <= 127
      || a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31
      || a === 192 && (b === 0 && (c === 0 || c === 2) || b === 168 || b === 88 && c === 99)
      || a === 198 && (b === 18 || b === 19 || b === 51 && c === 100) || a === 203 && b === 0 && c === 113);
  }
  if (net.isIP(address) !== 6 || address.includes("%")) return false;
  const [first, second] = address.toLowerCase().split(":").map(value => parseInt(value || "0", 16));
  // Only global unicast; mapped, local, transition and documentation ranges
  // are deliberately excluded rather than handed to an alternate DNS lookup.
  return (first & 0xe000) === 0x2000 && first !== 0x2002 && first !== 0x3fff
    && !(first === 0x2001 && (second < 0x200 || second === 0xdb8));
}
const hostnameOf = url => url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
function domainAllowed(url, allowed) {
  const hostname = hostnameOf(url);
  return !allowed.length || allowed.some(domain => hostname === domain || hostname.endsWith("." + domain));
}
function localName(hostname) { return hostname === "localhost" || /\.(?:localhost|local|internal)$/.test(hostname); }
function abortable(promise, signal) {
  checkAbort(signal);
  return new Promise((resolve, reject) => {
    const abort = () => { cleanup(); reject(fault("ABORT_ERR")); };
    const cleanup = () => signal?.removeEventListener("abort", abort);
    signal?.addEventListener("abort", abort, { once: true });
    promise.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
  });
}
async function pinnedAddress(url, lookup, allowLoopbackTest, signal) {
  const hostname = hostnameOf(url);
  if (localName(hostname) && !allowLoopbackTest) throw fault("WEB_PRIVATE_ADDRESS_FORBIDDEN");
  let rows;
  try { rows = net.isIP(hostname) ? [{ address: hostname, family: net.isIP(hostname) }]
    : await abortable(Promise.resolve().then(() => lookup(hostname, { all: true, verbatim: true })), signal); }
  catch (error) { if (error.code === "ABORT_ERR") throw error; throw fault("WEB_DNS_FAILED", true); }
  if (!Array.isArray(rows) || !rows.length || rows.length > 64) throw fault("WEB_DNS_FAILED", true);
  for (const row of rows) {
    const loopback = row.address === "127.0.0.1" || row.address === "::1";
    if (!isPublicAddress(row.address) && !(allowLoopbackTest && loopback)) throw fault("WEB_PRIVATE_ADDRESS_FORBIDDEN");
  }
  checkAbort(signal);
  return rows[0];
}
function requestOnce(url, address, { signal, maxBytes, headers }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (error, result) => { if (settled) return; settled = true; error ? reject(error) : resolve(result); };
    const req = (url.protocol === "https:" ? https : http).request(url, { method: "GET", signal, agent: false,
      family: address.family, headers, lookup(_hostname, options, callback) {
        // Pin the validated address for this actual connection. Never let the
        // HTTP stack resolve the host a second time (DNS rebinding).
        callback(null, options?.all ? [{ address: address.address, family: address.family }] : address.address,
          options?.all ? undefined : address.family);
      } }, res => {
      const declared = Number(res.headers["content-length"]);
      if (Number.isFinite(declared) && declared > maxBytes) { res.destroy(); req.destroy(); return done(fault("WEB_RESPONSE_TOO_LARGE")); }
      let bytes = 0; const chunks = [];
      res.on("data", chunk => {
        bytes += chunk.length;
        if (bytes > maxBytes) { res.destroy(); req.destroy(); done(fault("WEB_RESPONSE_TOO_LARGE")); }
        else chunks.push(chunk);
      });
      res.on("end", () => done(null, { status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks) }));
      res.on("aborted", () => done(fault("WEB_TRANSPORT_UNCONFIRMED", true)));
      res.on("error", () => done(fault("WEB_TRANSPORT_UNCONFIRMED", true)));
    });
    req.on("error", error => done(error.name === "AbortError" ? fault("ABORT_ERR") : fault("WEB_TRANSPORT_UNCONFIRMED", true)));
    req.end();
  });
}
async function resource(input, options) {
  let url = safeUrl(input);
  for (let redirects = 0; ; redirects++) {
    checkAbort(options.signal);
    if (!domainAllowed(url, options.allowedDomains)) throw fault("WEB_DOMAIN_FORBIDDEN");
    const address = await pinnedAddress(url, options.lookup, options.allowLoopbackTest, options.signal);
    options.beforeRequest();
    const response = await requestOnce(url, address, options);
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      if (options.authenticated || options.followRedirects === false || redirects >= 3 || !response.headers.location) throw fault("WEB_REDIRECT_FORBIDDEN");
      url = safeUrl(new URL(response.headers.location, url).href); continue;
    }
    if (response.status === 401) throw fault("WEB_AUTHENTICATION_FAILED");
    if (response.status === 403) throw fault("WEB_ACCESS_DENIED");
    if (response.status === 429) throw fault("WEB_RATE_LIMITED", true);
    if (response.status !== 200) throw fault(response.status === 206 ? "WEB_PARTIAL_RESPONSE" : "WEB_HTTP_ERROR", response.status >= 500);
    if (response.headers["content-encoding"] && response.headers["content-encoding"] !== "identity") throw fault("WEB_CONTENT_ENCODING_UNSUPPORTED");
    return { ...response, url: url.href };
  }
}
function htmlText(input) {
  return input.replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ").replace(/<[^>]*>/g, " ")
    .replace(/&(?:amp|lt|gt|quot|apos|nbsp);/g, value => ({ "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'", "&nbsp;": " " })[value])
    .replace(/\s+/g, " ").trim();
}
function validateArguments(kind, value) {
  const allowed = kind === "search" ? ["query", "limit", "requireFresh", "maxAgeSeconds", "timeRange"] : ["url", "requireFresh", "maxAgeSeconds"];
  if (!object(value) || Object.keys(value).some(key => !allowed.includes(key))) throw fault("WEB_INPUT_INVALID");
  const result = { ...value };
  result[kind === "search" ? "query" : "url"] = text(value[kind === "search" ? "query" : "url"], kind === "search" ? 2000 : 4096);
  if (value.requireFresh !== undefined && typeof value.requireFresh !== "boolean"
    || value.maxAgeSeconds !== undefined && (!Number.isSafeInteger(value.maxAgeSeconds) || value.maxAgeSeconds < 0 || value.maxAgeSeconds > 3600)) throw fault("WEB_INPUT_INVALID");
  if (kind === "search") {
    // SearXNG's documented bang/language syntax can replace selected engines,
    // categories, language or even redirect straight to an external service.
    // Source selection belongs to the trusted configuration, not model text.
    if (/(?:^|\s)[!:]/.test(result.query)) throw fault("WEB_QUERY_ROUTING_FORBIDDEN");
    result.limit = value.limit === undefined ? 5 : value.limit;
    if (!Number.isSafeInteger(result.limit) || result.limit < 1 || result.limit > 10
      || value.timeRange !== undefined && !["day", "month", "year"].includes(value.timeRange)) throw fault("WEB_INPUT_INVALID");
  }
  return result;
}

function createWebToolsHost(options = {}) {
  if (typeof options.resolveBinding !== "function") throw fault("WEB_BINDING_RESOLVER_REQUIRED");
  const lookup = options.lookup || dns.lookup, clock = options.clock || Date.now;
  const cache = new Map(), ledger = new Map(), nativeUnsupported = new Map();
  const timeoutMs = Number.isSafeInteger(options.timeoutMs) ? Math.min(30000, Math.max(100, options.timeoutMs)) : 10000;
  const nativeTimeoutMs = Number.isSafeInteger(options.nativeTimeoutMs ?? options.timeoutMs) ? Math.min(120000, Math.max(100, options.nativeTimeoutMs ?? options.timeoutMs)) : 30000;
  const maxBytes = 1024 * 1024, maxContentChars = 24000;
  let closed = false;
  const active = new Set();
  const configuration = binding => normalizeConfiguration(typeof options.configuration === "function" ? options.configuration(binding) : options.configuration);
  function nativeEvidence(binding) {
    const descriptor = typeof options.resolveNativeCapability === "function" ? options.resolveNativeCapability(binding) : null;
    if (!object(descriptor)) return null;
    const capability = resolveNativeSearchCapability(binding, descriptor);
    return { ...capability, adapterStatus: typeof options.nativeSearchExecutor?.execute === "function" ? capability.adapterStatus : "unsupported" };
  }
  function current(sessionId) {
    if (closed) throw fault("WEB_HOST_CLOSED");
    const binding = publicBinding(options.resolveBinding(sessionId));
    return { binding, config: configuration(binding), evidence: nativeEvidence(binding) };
  }
  function learnedUnsupported(key) {
    const row = nativeUnsupported.get(key);
    if (row && clock() < row.expires) return row;
    if (row) nativeUnsupported.delete(key);
    return null;
  }
  function capabilityFor(binding, config, evidence) {
    const learned = learnedUnsupported(bindingKey(binding));
    const result = resolveCapability(binding, config, learned ? { ...evidence, status: "unsupported", providerStatus: "unsupported", providerVerified: true,
      reference: "native-unsupported-tool-response" } : evidence);
    if (learned) { result.native.reason = "provider_reported_native_unsupported"; result.native.expiresAt = new Date(learned.expires).toISOString(); }
    return result;
  }
  function forSession(sessionId) {
    text(sessionId, 200);
    const frozen = current(sessionId), frozenKey = bindingKey(frozen.binding), configHash = digest(frozen.config), evidenceHash = digest(frozen.evidence);
    function assertCurrent() {
      const now = current(sessionId);
      if (bindingKey(now.binding) !== frozenKey || digest(now.config) !== configHash || digest(now.evidence) !== evidenceHash) throw fault("WEB_BINDING_CHANGED");
    }
    function capabilities() { assertCurrent(); return capabilityFor(frozen.binding, frozen.config, frozen.evidence); }
    async function execute(kind, context, input, signal) {
      assertCurrent(); checkAbort(signal);
      if (!object(context) || !context.nativeSessionId || !context.turnId || !context.toolCallId
        || [context.nativeSessionId, context.turnId, context.toolCallId].some(value => typeof value !== "string" || !value || value.length > 512)
        || context.taskId !== undefined && (typeof context.taskId !== "string" || !context.taskId || context.taskId.length > 512)
        || context.sessionId && context.sessionId !== sessionId) throw fault("WEB_OWNER_INVALID");
      const args = validateArguments(kind, input), cfg = frozen.config[kind];
      const native = kind === "search" && cfg.driver !== "searxng";
      // A trusted accepted-task policy can require fresh evidence. Model
      // arguments cannot relax that floor or change a configured provider.
      if (context.requireFresh === true) args.requireFresh = true;
      const identity = { sessionId, nativeSessionId: context.nativeSessionId, taskId: context.taskId || null, turnId: context.turnId, toolCallId: context.toolCallId };
      const callKey = digest(identity), requestHash = digest({ kind, args, binding: frozenKey, configuration: configHash, evidence: evidenceHash });
      const prior = ledger.get(callKey);
      if (prior) {
        if (prior.requestHash !== requestHash) throw fault("WEB_CALL_ID_CONFLICT");
        return copy(await prior.promise);
      }
      if (ledger.size >= 2048) throw fault("WEB_CALL_LEDGER_FULL");
      const entry = { requestHash, promise: null };
      // Reserve before any await, so concurrent duplicate native callbacks
      // cannot cause a second search request or reset its cancellation scope.
      entry.promise = Promise.resolve().then(async () => {
        const base = { version: 1, callId: context.toolCallId, ownerSessionId: sessionId, taskId: context.taskId || null,
          kind, executionSource: "host", driverId: native ? "provider-native" : kind === "search" ? "searxng" : "direct-http", source: frozen.binding,
          ...(native ? { nativeProtocol: frozen.evidence?.protocol || null, text: "", calls: [], usage: null, attempts: null } : {}),
          ...(kind === "search" ? { query: args.query } : { url: args.url }), retrievedAt: null,
          cache: { hit: false, expiresAt: null, revision: null }, results: [], citations: [],
          coverage: { returned: 0, notReturned: null, providerReportedTotal: null, partial: null } };
        let result;
        if (!cfg.enabled) result = { ...base, status: "failed", error: { code: kind === "search" ? "WEB_SEARCH_NOT_CONFIGURED" : "WEB_FETCH_NOT_ENABLED", retryable: false } };
        else if (native && capabilities().native.status !== "supported") result = { ...base, status: "failed",
          error: { code: learnedUnsupported(frozenKey) ? "WEB_NATIVE_UNSUPPORTED" : "WEB_NATIVE_SEARCH_UNSUPPORTED", retryable: false, remoteExecution: "not_started" } };
        else {
          const age = Math.min(cfg.maxAgeSeconds, args.maxAgeSeconds ?? cfg.maxAgeSeconds);
          const cacheKey = digest({ sessionId, binding: frozenKey, configuration: configHash, ...(native ? { capability: evidenceHash } : {}), kind, args: { ...args, requireFresh: undefined, maxAgeSeconds: undefined } });
          const cached = cache.get(cacheKey), now = clock();
          if (!args.requireFresh && age > 0 && cached && now - cached.at <= age * 1000 && now <= cached.expires) {
            result = { ...base, ...copy(cached.value), callId: context.toolCallId, taskId: context.taskId || null,
              cache: { ...cached.value.cache, hit: true } };
          } else {
            const controller = new AbortController(), abort = () => controller.abort();
            let timedOut = false, sent = false, resolvedSecret = null;
            const timer = setTimeout(() => { timedOut = true; controller.abort(); }, native ? nativeTimeoutMs : timeoutMs);
            signal?.addEventListener("abort", abort, { once: true }); active.add(controller);
            try {
              assertCurrent(); checkAbort(signal);
              if (native) {
                sent = true;
                const raw = await abortable(Promise.resolve().then(() => {
                  assertCurrent(); checkAbort(controller.signal);
                  return options.nativeSearchExecutor.execute(copy(frozen.binding), { query: args.query, limit: args.limit, allowedDomains: [...cfg.allowedDomains],
                    ...(args.timeRange ? { timeRange: args.timeRange } : {}), ...(cfg.language ? { language: cfg.language } : {}) }, controller.signal);
                }), controller.signal);
                assertCurrent(); checkAbort(signal);
                if (!object(raw) || !["completed", "failed", "cancelled", "unconfirmed", "partial"].includes(raw.status)) throw fault("WEB_RESPONSE_INVALID");
                if (raw.status === "failed" && raw.error?.code === "WEB_NATIVE_UNSUPPORTED" && Number.isSafeInteger(raw.attempts) && raw.attempts > 0
                  && raw.error.remoteExecution !== "not_started") {
                  if (nativeUnsupported.size >= 128) nativeUnsupported.delete(nativeUnsupported.keys().next().value);
                  nativeUnsupported.set(frozenKey, { expires: clock() + 300000 });
                }
                const retrievedAt = new Date(clock()).toISOString(), results = [];
                const rows = Array.isArray(raw.results) ? raw.results : [];
                for (const row of rows.slice(0, 200)) {
                  if (!object(row)) continue;
                  let url; try { url = safeUrl(row.url); } catch { continue; }
                  if (!domainAllowed(url, cfg.allowedDomains) || localName(hostnameOf(url)) || net.isIP(hostnameOf(url)) && !isPublicAddress(hostnameOf(url))) continue;
                  const id = "web_" + digest(url.href).slice(0, 20);
                  if (results.some(item => item.id === id)) continue;
                  results.push({ id, url: url.href, title: String(row.title || url.hostname).slice(0, 500), snippet: String(row.snippet || "").slice(0, 2000), retrievedAt });
                  if (results.length >= args.limit) break;
                }
                const citations = [];
                for (const row of (Array.isArray(raw.citations) ? raw.citations : []).slice(0, 100)) {
                  let url; try { url = safeUrl(row.url); } catch { continue; }
                  if (!domainAllowed(url, cfg.allowedDomains) || localName(hostnameOf(url)) || net.isIP(hostnameOf(url)) && !isPublicAddress(hostnameOf(url))) continue;
                  const source = results.find(item => item.url === url.href);
                  if (source && !citations.some(item => item.url === url.href)) citations.push({ sourceId: source.id, url: url.href, title: String(row.title || url.hostname).slice(0, 500) });
                }
                const calls = nativeCalls(raw.calls);
                const answer = typeof raw.text === "string" ? raw.text.slice(0, maxContentChars) : "";
                const revision = digest({ text: answer, results: results.map(({ retrievedAt: _at, ...item }) => item), citations, calls });
                const expiresAt = new Date(clock() + age * 1000).toISOString();
                result = { ...base, status: raw.status === "partial" ? "unconfirmed" : raw.status, text: answer, results, citations, calls, usage: nativeUsage(raw.usage),
                  attempts: Number.isSafeInteger(raw.attempts) && raw.attempts >= 0 ? raw.attempts : null,
                  retrievedAt: raw.status === "completed" || answer || results.length ? retrievedAt : null,
                  cache: { hit: false, expiresAt: raw.status === "completed" ? expiresAt : null, revision },
                  coverage: { returned: results.length, notReturned: Math.max(0, rows.length - results.length), providerReportedTotal: null,
                    partial: raw.status !== "completed" || raw.coverage?.partial === true || rows.length > results.length || raw.text?.length > maxContentChars } };
                if (raw.error) result.error = { code: /^WEB_[A-Z_]+$/.test(raw.error.code || "") ? raw.error.code : "WEB_NATIVE_OPERATION_FAILED",
                  retryable: raw.error.retryable === true, remoteExecution: ["not_started", "unknown", "completed"].includes(raw.error.remoteExecution) ? raw.error.remoteExecution : "unknown" };
                if (age > 0 && result.status === "completed" && result.coverage.partial !== true) {
                  if (cache.size >= 128) cache.delete(cache.keys().next().value);
                  cache.set(cacheKey, { at: clock(), expires: clock() + age * 1000, value: copy(result) });
                }
              } else {
              const headers = { Accept: kind === "search" ? "application/json" : "text/html, text/plain, application/json", "Accept-Encoding": "identity", "User-Agent": "Huixin-WebTools/1" };
              let target = kind === "search" ? new URL(cfg.endpoint) : safeUrl(args.url), authenticated = false;
              if (kind === "search") {
                target.searchParams.set("q", args.query); target.searchParams.set("format", "json");
                target.searchParams.set("safesearch", String(cfg.safeSearch));
                if (cfg.language) target.searchParams.set("language", cfg.language);
                if (cfg.engines?.length) target.searchParams.set("engines", cfg.engines.join(","));
                if (args.timeRange) target.searchParams.set("time_range", args.timeRange);
                if (cfg.credentialRef) {
                  if (target.protocol !== "https:" && options.allowLoopbackTest !== true) throw fault("WEB_CREDENTIAL_TRANSPORT_FORBIDDEN");
                  if (typeof options.resolveCredential !== "function") throw fault("WEB_CREDENTIAL_UNAVAILABLE");
                  let credential;
                  try { credential = await abortable(Promise.resolve().then(() => options.resolveCredential(cfg.credentialRef, frozen.binding)), controller.signal); }
                  catch (error) { if (error.code === "ABORT_ERR") throw error; throw fault("WEB_CREDENTIAL_UNAVAILABLE"); }
                  if (credential?.type !== "bearer" || typeof credential.value !== "string" || !credential.value || /[\r\n]/.test(credential.value)) throw fault("WEB_CREDENTIAL_UNAVAILABLE");
                  resolvedSecret = credential.value;
                  headers.Authorization = "Bearer " + credential.value; authenticated = true; credential = null;
                }
              }
              const response = await resource(target.href, { signal: controller.signal, maxBytes, headers, authenticated,
                followRedirects: kind === "fetch",
                allowedDomains: kind === "fetch" ? cfg.allowedDomains : [hostnameOf(target)], lookup,
                allowLoopbackTest: options.allowLoopbackTest === true,
                beforeRequest() { assertCurrent(); checkAbort(signal); sent = true; } });
              assertCurrent(); checkAbort(signal);
              const mime = String(response.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
              const body = response.bytes.toString("utf8"), retrievedAt = new Date(clock()).toISOString();
              let results, available = null, providerReportedTotal = null;
              if (kind === "search") {
                if (mime !== "application/json") throw fault("WEB_CONTENT_TYPE_UNSUPPORTED");
                let parsed;
                try { parsed = JSON.parse(body); } catch { throw fault("WEB_RESPONSE_INVALID"); }
                if (!object(parsed) || !Array.isArray(parsed.results)) throw fault("WEB_RESPONSE_INVALID");
                available = parsed.results.length;
                providerReportedTotal = Number.isSafeInteger(parsed.number_of_results) && parsed.number_of_results >= 0 ? parsed.number_of_results : null;
                results = [];
                for (const row of parsed.results.slice(0, 200)) {
                  if (!object(row)) continue;
                  let url;
                  try { url = safeUrl(row.url); } catch { continue; }
                  if (!domainAllowed(url, cfg.allowedDomains) || localName(hostnameOf(url)) || net.isIP(hostnameOf(url)) && !isPublicAddress(hostnameOf(url))) continue;
                  const id = "web_" + digest(url.href).slice(0, 20);
                  if (results.some(item => item.id === id)) continue;
                  results.push({ id, url: url.href, title: String(row.title || url.hostname).slice(0, 500),
                    snippet: htmlText(String(row.content || "")).slice(0, 2000), retrievedAt });
                  if (results.length >= args.limit) break;
                }
              } else {
                if (!["text/plain", "text/html", "application/json", "application/xhtml+xml"].includes(mime)) throw fault("WEB_CONTENT_TYPE_UNSUPPORTED");
                const title = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(body)?.[1];
                const content = mime.includes("html") ? htmlText(body) : body;
                results = [{ id: "web_" + digest(response.url).slice(0, 20), url: response.url,
                  title: title ? htmlText(title).slice(0, 500) : new URL(response.url).hostname,
                  snippet: content.slice(0, 2000), content: content.slice(0, maxContentChars), truncated: content.length > maxContentChars, retrievedAt }];
              }
              const expiresAt = new Date(clock() + age * 1000).toISOString();
              results = redactSecret(results, resolvedSecret).filter(item => {
                try { safeUrl(item.url); return !item.url.includes("[REDACTED]"); } catch { return false; }
              });
              // Version only the sanitized evidence, separately from its real
              // retrieval time. Neither a secret echo nor a timestamp is the
              // content identity exposed to a model or persisted as a result.
              const revision = digest(results.map(({ retrievedAt: _retrieved, ...item }) => item));
              result = { ...redactSecret(base, resolvedSecret), status: "completed", retrievedAt, cache: { hit: false, expiresAt, revision }, results,
                citations: results.map(item => ({ sourceId: item.id, url: item.url, title: item.title })),
                coverage: { returned: results.length, notReturned: available === null ? 0 : Math.max(0, available - results.length), providerReportedTotal,
                  partial: available === null ? results.some(item => item.truncated === true) : available > results.length } };
              if (age > 0) {
                if (cache.size >= 128) cache.delete(cache.keys().next().value);
                cache.set(cacheKey, { at: clock(), expires: clock() + age * 1000, value: copy(result) });
              }
              }
            } catch (error) {
              const code = timedOut ? "WEB_TIMEOUT" : error.code === "ABORT_ERR" ? "ABORT_ERR"
                : /^WEB_[A-Z_]+$/.test(error.code || "") ? error.code : "WEB_OPERATION_FAILED";
              result = { ...redactSecret(base, resolvedSecret), status: code === "ABORT_ERR" ? "cancelled" : ["WEB_TIMEOUT", "WEB_TRANSPORT_UNCONFIRMED"].includes(code) ? "unconfirmed" : "failed",
                error: { code, retryable: error.retryable === true, remoteExecution: sent ? "unknown" : "not_started" } };
            } finally { resolvedSecret = null; clearTimeout(timer); signal?.removeEventListener("abort", abort); active.delete(controller); }
          }
        }
        if (typeof options.onResult === "function") await options.onResult(copy(result));
        return result;
      });
      ledger.set(callKey, entry);
      return copy(await entry.promise);
    }
    return { search: (context, args, signal) => execute("search", context, args, signal),
      fetch: (context, args, signal) => execute("fetch", context, args, signal), capabilities };
  }
  return { forSession, capabilities(sessionId) { const { binding, config, evidence } = current(sessionId); return capabilityFor(binding, config, evidence); },
    close() { closed = true; for (const controller of active) controller.abort(); cache.clear(); nativeUnsupported.clear(); } };
}

module.exports = { createWebToolsHost, isPublicAddress, pinnedAddress, safeUrl, validateArguments };
