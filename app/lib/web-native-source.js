"use strict";
const { endpointHash } = require("./web-capabilities");
const fault = code => Object.assign(new Error(code), { code, statusCode: 409 });
const PROTOCOLS = new Set(["auto", "openai-responses", "anthropic-messages", "google-generative-ai"]);

function normalizeNativeSearch(value) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)
      || Object.keys(value).some(key => !["enabled", "protocol"].includes(key))
      || value.enabled !== undefined && typeof value.enabled !== "boolean"
      || value.protocol !== undefined && !PROTOCOLS.has(value.protocol)) throw fault("WEB_NATIVE_CONFIGURATION_INVALID");
  return { enabled: value.enabled !== false, protocol: value.protocol || "auto" };
}

// A channel adapter chooses the wire protocol. Model aliases never authorize
// another endpoint, another credential, or another provider pool.
function nativeSearchProfile(source) {
  const configured = normalizeNativeSearch(source.nativeSearch);
  if (configured?.enabled === false) return { status: "unsupported", reference: "source-native-disabled" };
  let protocol = configured?.protocol !== "auto" ? configured?.protocol : null;
  let reference = protocol ? "source-native-declared" : "source-api-adapter";
  const url = new URL(source.baseUrl);
  if (!protocol) {
    if (["openai-responses", "anthropic-messages"].includes(source.api)) protocol = source.api;
    else if (source.api === "openai-completions" && source.kind === "cpa") {
      protocol = "openai-responses"; reference = "cliproxyapi-responses-adapter";
    } else if (source.api === "openai-completions" && url.origin === "https://api.openai.com") {
      protocol = "openai-responses"; reference = "openai-responses-adapter";
    } else if (source.api === "openai-completions" && url.origin === "https://generativelanguage.googleapis.com"
        && /^\/v1(?:beta)?\/openai\/?$/.test(url.pathname)) {
      protocol = "google-generative-ai"; reference = "google-openai-compat-grounding-adapter";
    }
  }
  if (!protocol) return { status: "unknown", reference: "native-channel-unrecognized" };
  // Proxy bearer credentials must never be reinterpreted as a Google key.
  if (protocol === "google-generative-ai" && (source.kind === "cpa" || url.origin !== "https://generativelanguage.googleapis.com"
      || !/^\/v1(?:beta)?(?:\/openai)?\/?$/.test(url.pathname))) throw fault("WEB_NATIVE_CONFIGURATION_INVALID");
  if (protocol === "anthropic-messages" && source.api !== "anthropic-messages") throw fault("WEB_NATIVE_CONFIGURATION_INVALID");
  if (protocol === "openai-responses" && !["openai-completions", "openai-responses"].includes(source.api)) throw fault("WEB_NATIVE_CONFIGURATION_INVALID");
  const authType = protocol === "anthropic-messages" ? "anthropic-api-key" : protocol === "google-generative-ai" ? "google-api-key" : "bearer";
  return { status: "supported", protocol, authType, reference, providerVerified: false };
}

function createNativeSourceResolver(modelSources) {
  function current(binding) {
    const source = modelSources.get(binding.sourceId);
    if (source.id !== binding.sourceId || source.revision !== binding.revision || source.api !== binding.api
        || endpointHash(source.baseUrl) !== binding.endpointHash || !source.models?.some(row => row.id === binding.model)) throw fault("WEB_BINDING_CHANGED");
    return source;
  }
  const checkAbort = signal => { if (signal?.aborted) throw fault("ABORT_ERR"); };
  return {
    capability(binding) { return nativeSearchProfile(current(binding)); },
    assertBinding(binding, { signal } = {}) { checkAbort(signal); current(binding); },
    async resolveConnection(binding, { signal } = {}) {
      checkAbort(signal);
      const profile = nativeSearchProfile(current(binding));
      if (profile.status !== "supported") throw fault("WEB_NATIVE_UNSUPPORTED");
      const resolved = await modelSources.resolve(binding.sourceId);
      checkAbort(signal); current(binding);
      if (resolved.id !== binding.sourceId || resolved.revision !== binding.revision || resolved.api !== binding.api
          || endpointHash(resolved.baseUrl) !== binding.endpointHash || !resolved.models?.some(row => row.id === binding.model)
          || JSON.stringify(nativeSearchProfile(resolved)) !== JSON.stringify(profile)) throw fault("WEB_BINDING_CHANGED");
      return { ...resolved, model: binding.model, searchCapability: profile };
    },
  };
}

module.exports = { normalizeNativeSearch, nativeSearchProfile, createNativeSourceResolver };
