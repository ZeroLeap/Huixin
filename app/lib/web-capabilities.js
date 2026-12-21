"use strict";

const crypto = require("node:crypto");
const record = value => value && typeof value === "object" && !Array.isArray(value);
const fail = code => Object.assign(new Error(code), { code, statusCode: 400 });
const hash = value => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
function bounded(value, max = 200) {
  if (typeof value !== "string" || !value || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw fail("WEB_BINDING_INVALID");
  return value;
}
function endpointHash(value) {
  const url = new URL(bounded(value, 2048));
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw fail("WEB_ENDPOINT_INVALID");
  return hash(url.href.replace(/\/$/, ""));
}
function publicBinding(input) {
  if (!record(input) || !Number.isSafeInteger(input.revision) || input.revision < 0) throw fail("WEB_BINDING_INVALID");
  const result = { sourceId: bounded(input.sourceId), revision: input.revision, api: bounded(input.api),
    provider: bounded(input.provider), model: bounded(input.model), adapterVersion: bounded(input.adapterVersion) };
  result.endpointHash = input.endpointHash || endpointHash(input.endpoint);
  if (!/^[a-f0-9]{64}$/.test(result.endpointHash)) throw fail("WEB_BINDING_INVALID");
  return result;
}
const bindingKey = input => hash(publicBinding(input));
function domains(input) {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > 50) throw fail("WEB_DOMAINS_INVALID");
  return [...new Set(input.map(value => {
    if (typeof value !== "string" || !value || value.length > 253 || /[\s/:@?#\\]/.test(value)) throw fail("WEB_DOMAINS_INVALID");
    const hostname = new URL("https://" + value).hostname.toLowerCase().replace(/\.$/, "");
    if (!hostname || hostname.split(".").some(label => !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) throw fail("WEB_DOMAINS_INVALID");
    return hostname;
  }))];
}
function keys(input, allowed) {
  if (!record(input) || Object.keys(input).some(key => !allowed.includes(key))) throw fail("WEB_CONFIGURATION_INVALID");
}
function normalizeConfiguration(input) {
  if (input === undefined || input === null) input = {};
  keys(input, ["version", "fetch", "search"]);
  if (input.version !== undefined && input.version !== 1) throw fail("WEB_CONFIGURATION_INVALID");
  const out = { version: 1, fetch: { enabled: false, allowedDomains: [], maxAgeSeconds: 300 },
    search: { enabled: true, driver: "native_auto", allowedDomains: [], maxAgeSeconds: 300, safeSearch: 1 } };
  for (const kind of ["fetch", "search"]) {
    if (input[kind] === undefined) continue;
    const cfg = input[kind];
    keys(cfg, kind === "fetch" ? ["enabled", "allowedDomains", "maxAgeSeconds"]
      : ["enabled", "driver", "endpoint", "credentialRef", "allowedDomains", "maxAgeSeconds", "language", "safeSearch", "engines"]);
    if (cfg.enabled !== undefined && typeof cfg.enabled !== "boolean") throw fail("WEB_CONFIGURATION_INVALID");
    if (cfg.maxAgeSeconds !== undefined && (!Number.isSafeInteger(cfg.maxAgeSeconds) || cfg.maxAgeSeconds < 0 || cfg.maxAgeSeconds > 3600)) throw fail("WEB_CONFIGURATION_INVALID");
    Object.assign(out[kind], cfg, { allowedDomains: domains(cfg.allowedDomains) });
    if (kind === "search") {
      // Existing explicit service endpoints retain their driver when the old
      // stored configuration omitted its previously implicit searxng value.
      if (cfg.driver === undefined && cfg.endpoint !== undefined) out.search.driver = "searxng";
      if (!["native_auto", "provider_native", "searxng"].includes(out.search.driver)) throw fail("WEB_SEARCH_DRIVER_UNSUPPORTED");
      if (cfg.endpoint !== undefined) { endpointHash(cfg.endpoint); out.search.endpoint = new URL(cfg.endpoint).href; }
      if (cfg.credentialRef !== undefined) bounded(cfg.credentialRef, 200);
      if (cfg.language !== undefined && !/^[a-zA-Z-]{1,20}$/.test(cfg.language)) throw fail("WEB_CONFIGURATION_INVALID");
      if (![0, 1, 2].includes(out.search.safeSearch)) throw fail("WEB_CONFIGURATION_INVALID");
      if (cfg.engines !== undefined && (!Array.isArray(cfg.engines) || cfg.engines.length > 10
        || cfg.engines.some(engine => typeof engine !== "string" || !/^[a-zA-Z0-9_ -]{1,80}$/.test(engine)))) throw fail("WEB_CONFIGURATION_INVALID");
      if (out.search.driver === "searxng" && out.search.enabled && !out.search.endpoint) throw fail("WEB_SEARCH_ENDPOINT_REQUIRED");
      if (out.search.driver !== "searxng" && (cfg.endpoint !== undefined || cfg.credentialRef !== undefined || cfg.engines?.length || cfg.language !== undefined
        || cfg.safeSearch !== undefined && cfg.safeSearch !== 1)) throw fail("WEB_NATIVE_FILTER_UNSUPPORTED");
    }
  }
  return out;
}

// The short native executor has its own exact-source protocol capability. It
// does not claim that Pi's primary generation stream supports native search.
function resolveCapability(input, configuration, evidence) {
  const binding = publicBinding(input), key = bindingKey(binding), config = normalizeConfiguration(configuration);
  const exact = record(evidence) && evidence.bindingKey === key && evidence.kind === "provider_native_search"
    && ["supported", "unsupported"].includes(evidence.status) && typeof evidence.reference === "string" && evidence.reference.length <= 2000;
  const adapter = exact && evidence.adapterStatus === "supported" && typeof evidence.protocol === "string" && evidence.protocol.length <= 100;
  const nativeSupported = Boolean(adapter && evidence.status === "supported");
  const native = { status: nativeSupported ? "supported" : "unsupported", providerStatus: exact && evidence.providerVerified === true
    && ["supported", "unsupported"].includes(evidence.providerStatus) ? evidence.providerStatus : "unknown", providerVerified: exact && evidence.providerVerified === true,
    adapterStatus: adapter ? "supported" : "unsupported", protocol: exact && typeof evidence.protocol === "string" ? evidence.protocol : null,
    reason: nativeSupported ? "exact_source_native_executor" : "native_search_capability_unavailable", evidence: exact ? evidence.reference : null };
  const service = config.search.driver === "searxng", available = config.search.enabled && (service || nativeSupported);
  return { version: 1, binding, bindingKey: key, native,
    search: { status: available ? "supported" : "unsupported", enabled: config.search.enabled, configured: available,
      mode: available ? service ? "host_function" : "provider_native" : null,
      driver: available ? service ? "searxng" : "provider_native" : null, requestedDriver: config.search.driver,
      reason: !config.search.enabled ? "search_explicitly_disabled" : available ? service ? "configured_host_implementation" : "exact_source_native_executor" : "native_search_capability_unavailable",
      providerVerified: false },
    fetch: { status: config.fetch.enabled ? "supported" : "unsupported", configured: config.fetch.enabled,
      mode: config.fetch.enabled ? "host_function" : null, driver: config.fetch.enabled ? "direct-http" : null,
      reason: config.fetch.enabled ? "configured_host_implementation" : "web_fetch_not_enabled" },
    automaticProviderFallback: false };
}

module.exports = { publicBinding, bindingKey, endpointHash, normalizeConfiguration, resolveCapability, domains };
