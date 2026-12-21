"use strict";

const PI_CACHE_POLICY = Symbol("trusted-pi-cache-policy");
const DEFAULT_PI_CACHE_POLICY = Object.freeze({ version: 1, retention: "short", toolResultProjection: "stable-v1" });
const LEGACY_PI_CACHE_POLICY = Object.freeze({ version: 1, retention: "short", toolResultProjection: "legacy-v1" });
const own = (value, key) => Boolean(value && Object.prototype.hasOwnProperty.call(value, key));
const invalid = () => Object.assign(new Error("Pi 缓存策略无效：retention 仅允许 none/short/long，工具结果投影仅允许 stable-v1/legacy-v1"), { statusCode: 400, code: "PI_CACHE_POLICY_INVALID" });

function normalizePiCachePolicy(value, options = {}) {
  const defaults = options.legacy === true ? LEGACY_PI_CACHE_POLICY : DEFAULT_PI_CACHE_POLICY;
  if (value === undefined) return { ...defaults };
  if (!value || typeof value !== "object" || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    || Object.keys(value).some(key => !own(DEFAULT_PI_CACHE_POLICY, key))) throw invalid();
  const policy = { ...defaults, ...value };
  if (policy.version !== 1 || !["none", "short", "long"].includes(policy.retention)
    || !["stable-v1", "legacy-v1"].includes(policy.toolResultProjection)) throw invalid();
  return policy;
}

// Plain JSON request fields never select a task's effective cache policy.
function resolvePiCachePolicy(input, settings) {
  return normalizePiCachePolicy(own(input, PI_CACHE_POLICY) ? input[PI_CACHE_POLICY] : settings?.piCachePolicy);
}

// Accepted tasks predating this field used the original projection. A changed
// global default cannot rewrite their historical request contract on resume.
function taskPiCachePolicy(input) {
  return normalizePiCachePolicy(input?.piCachePolicy, { legacy: true });
}

module.exports = { PI_CACHE_POLICY, DEFAULT_PI_CACHE_POLICY, LEGACY_PI_CACHE_POLICY,
  normalizePiCachePolicy, resolvePiCachePolicy, taskPiCachePolicy };
