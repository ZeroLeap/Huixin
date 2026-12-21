"use strict";
// Public, offline capability snapshot. Never import a provider runtime or auth store.
const snapshot = require("./pi-model-reasoning-profiles.json");
const {createHash} = require("node:crypto");
const LEVELS = Object.freeze(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const FORMATS = Object.freeze(["openai", "openrouter", "deepseek", "together", "zai", "qwen", "qwen-chat-template", "string-thinking"]);
const APIS = ["openai-completions", "openai-responses", "anthropic-messages"];
const AUTO_REASONING_VERSION = 1;
const INFERENCE_BASES = ["model-id-exact", "display-name-exact", "model-id-approximate"];
const clone = value => JSON.parse(JSON.stringify(value));
const record = value => value && typeof value === "object" && !Array.isArray(value);
const fail = code => Object.assign(new Error(code), {statusCode: 400});
function keys(value, allowed) {
  if (!record(value) || Object.keys(value).some(key => !allowed.includes(key))) throw fail("invalid_model_reasoning_fields");
}
function profile(id) { return snapshot.profiles.find(row => row.id === id); }
function validateReasoning(value, api, {strictProfiles = true} = {}) {
  keys(value, ["mode", "profileId", "api", "levels", "defaultEffort", "protocol"]);
  if (!["auto", "manual", "disabled"].includes(value.mode)) throw fail("invalid_model_reasoning_mode");
  if (value.mode === "disabled") { keys(value, ["mode"]); return {mode: "disabled"}; }
  const out = {mode: value.mode};
  if (value.profileId != null) {
    if (typeof value.profileId !== "string" || value.profileId.length > 512 || (strictProfiles && !profile(value.profileId))) throw fail("unknown_model_reasoning_profile");
    out.profileId = value.profileId;
  }
  if (value.mode === "auto") {
    keys(value, ["mode", "profileId"]);
    if (strictProfiles && out.profileId && profile(out.profileId).api !== api) throw fail("model_reasoning_profile_api_mismatch");
    if (strictProfiles && out.profileId && !profile(out.profileId).adapterSupported) throw fail("model_reasoning_profile_unsupported");
    return out;
  }
  if (value.api !== api || !APIS.includes(value.api)) throw fail("model_reasoning_api_mismatch");
  out.api = api;
  if (!Array.isArray(value.levels) || !value.levels.length || value.levels.some(l => !LEVELS.includes(l)) || new Set(value.levels).size !== value.levels.length) throw fail("invalid_model_reasoning_levels");
  out.levels = LEVELS.filter(level => value.levels.includes(level));
  if (!out.levels.includes(value.defaultEffort)) throw fail("invalid_model_reasoning_default");
  out.defaultEffort = value.defaultEffort;
  const allowed = api === "anthropic-messages" ? ["forceAdaptiveThinking"] : api === "openai-completions" ? ["thinkingFormat", "supportsReasoningEffort"] : [];
  keys(value.protocol, allowed);
  out.protocol = {};
  for (const key of allowed) {
    if (key === "thinkingFormat") {
      if (!FORMATS.includes(value.protocol[key])) throw fail("invalid_model_reasoning_protocol");
    } else if (typeof value.protocol[key] !== "boolean") throw fail("invalid_model_reasoning_protocol");
    out.protocol[key] = value.protocol[key];
  }
  // Toggle-only formats cannot represent different non-off effort values.
  if (api === "openai-completions" && !out.protocol.supportsReasoningEffort && out.levels.some(l => !["off", "high"].includes(l))) throw fail("model_reasoning_levels_unrepresentable");
  if (api === "openai-completions" && out.protocol.thinkingFormat === "openai" && !out.protocol.supportsReasoningEffort && out.levels.some(l => l !== "off")) throw fail("model_reasoning_levels_unrepresentable");
  if (api === "openai-completions" && out.protocol.thinkingFormat === "qwen-chat-template" && out.levels.some(l => !["off", "high"].includes(l))) throw fail("model_reasoning_levels_unrepresentable");
  if (api === "anthropic-messages" && !out.protocol.forceAdaptiveThinking && out.levels.some(l => ["xhigh", "max"].includes(l))) throw fail("model_reasoning_levels_unrepresentable");
  return out;
}
function fingerprint(model, api) { return createHash("sha256").update(JSON.stringify({id: model.id, api, reasoning: model.reasoning || {mode: "auto"}})).digest("hex"); }
function validateSnapshot(value) {
  keys(value, ["version", "fingerprint", "capability"]);
  if (value.version !== 1 || !/^[a-f0-9]{64}$/.test(value.fingerprint)) throw fail("invalid_model_reasoning_snapshot");
  const c = value.capability;
  keys(c, ["mode", "match", "profileId", "candidates", "levels", "defaultEffort", "effortSupportKnown", "protocol", "thinkingLevelMap", "contextWindow", "maxTokens", "authValidated", "inference"]);
  if (!["auto", "manual", "disabled"].includes(c.mode) || !["exact", "selected", "manual", "disabled", "unknown", "inferred"].includes(c.match)
    || !Array.isArray(c.levels) || c.levels.some(l => !LEVELS.includes(l)) || new Set(c.levels).size !== c.levels.length
    || (c.defaultEffort !== null && !c.levels.includes(c.defaultEffort)) || typeof c.effortSupportKnown !== "boolean" || c.authValidated !== false
    || !Number.isSafeInteger(c.contextWindow) || c.contextWindow < 1 || !Number.isSafeInteger(c.maxTokens) || c.maxTokens < 1
    || (c.profileId !== null && (typeof c.profileId !== "string" || c.profileId.length > 512)) || !Array.isArray(c.candidates)
    || c.candidates.length > 12 || c.candidates.some(id => typeof id !== "string" || id.length > 512)) throw fail("invalid_model_reasoning_snapshot");
  keys(c.protocol, ["thinkingFormat", "supportsReasoningEffort", "forceAdaptiveThinking"]);
  if (Object.hasOwn(c.protocol, "thinkingFormat") && !FORMATS.includes(c.protocol.thinkingFormat)) throw fail("invalid_model_reasoning_snapshot");
  for (const key of ["supportsReasoningEffort", "forceAdaptiveThinking"]) if (Object.hasOwn(c.protocol, key) && typeof c.protocol[key] !== "boolean") throw fail("invalid_model_reasoning_snapshot");
  keys(c.thinkingLevelMap, LEVELS);
  for (const mapped of Object.values(c.thinkingLevelMap)) if (mapped !== null && !(typeof mapped === "string" && /^[A-Za-z0-9_-]{1,24}$/.test(mapped)) && !(Number.isSafeInteger(mapped) && mapped >= 0 && mapped <= 1000000)) throw fail("invalid_model_reasoning_snapshot");
  if (c.match === "inferred") {
    keys(c.inference, ["version", "basis", "profileApi", "requestApi", "protocolBasis", "providerValidated"]);
    if (c.mode !== "auto" || !c.profileId || !c.levels.length || !c.levels.includes(c.defaultEffort) || !c.effortSupportKnown
      || c.inference.version !== AUTO_REASONING_VERSION || !INFERENCE_BASES.includes(c.inference.basis)
      || typeof c.inference.profileApi !== "string" || !/^[a-z][a-z0-9-]{0,79}$/.test(c.inference.profileApi)
      || !APIS.includes(c.inference.requestApi) || c.inference.protocolBasis !== "source-api-standard" || c.inference.providerValidated !== false) throw fail("invalid_model_reasoning_snapshot");
    try { validateReasoning({mode: "manual", api: c.inference.requestApi, levels: c.levels, defaultEffort: c.defaultEffort, protocol: c.protocol}, c.inference.requestApi); }
    catch (_) { throw fail("invalid_model_reasoning_snapshot"); }
    if (LEVELS.some(level => !Object.hasOwn(c.thinkingLevelMap, level) || c.thinkingLevelMap[level] !== (c.levels.includes(level) ? (level === "off" && c.inference.requestApi !== "anthropic-messages" ? "none" : level) : null))) throw fail("invalid_model_reasoning_snapshot");
  } else if (c.inference !== undefined) throw fail("invalid_model_reasoning_snapshot");
  return clone(value);
}
function endpointVendor(baseUrl) {
  let host; try { host = new URL(baseUrl).hostname; } catch { return null; }
  return ({"api.anthropic.com": "anthropic", "api.openai.com": "openai", "generativelanguage.googleapis.com": "google",
    "api.deepseek.com": "deepseek", "api.x.ai": "xai", "dashscope.aliyuncs.com": "qwen-token-plan",
    "dashscope-intl.aliyuncs.com": "qwen-token-plan", "api.moonshot.ai": "moonshotai", "api.moonshot.cn": "moonshotai",
    "api.z.ai": "zai"})[host] || null;
}
function matchingProfiles(model) {
  const modelId = String(model.id || "").toLowerCase();
  let rows = snapshot.profiles.filter(row => row.modelId.toLowerCase() === modelId);
  if (rows.length) return {rows, basis: "model-id-exact"};
  const compact = value => String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  rows = snapshot.profiles.filter(row => compact(row.name) === compact(model.name || model.id));
  if (rows.length) return {rows, basis: "display-name-exact"};
  const normalized = modelId.replace(/[._]/g, "-");
  rows = snapshot.profiles.filter(row => {
    const reference = row.modelId.toLowerCase().replace(/[._]/g, "-");
    for (let start = normalized.indexOf(reference); start >= 0; start = normalized.indexOf(reference, start + 1)) {
      const before = normalized[start - 1] || "", remainder = normalized.slice(start + reference.length);
      if (/[a-z0-9]/.test(before) || /^[a-z0-9]/.test(remainder)) continue;
      // 4.70 is not 4.7, and 5-5-1 is not a high/fast alias of 5-5.
      if (/\d$/.test(reference) && /^-\d/.test(remainder)) continue;
      return true;
    }
    return false;
  });
  // A longer known model ID is more specific than its old family prefix.
  // Equally specific variants remain ambiguous; source API does not prove vendor identity.
  const longest = Math.max(0, ...rows.map(row => row.modelId.length));
  return {rows: rows.filter(row => row.modelId.length === longest), basis: "model-id-approximate"};
}
function inferredConfiguration(row, api) {
  if (!APIS.includes(api)) return null;
  const protocol = api === "openai-completions" ? {thinkingFormat: "openai", supportsReasoningEffort: true}
    : api === "anthropic-messages" ? {forceAdaptiveThinking: row.api === api && row.protocol?.forceAdaptiveThinking === true} : {};
  try {
    // Recommendations borrow only levels/default. The selected source API owns
    // request fields; cross-API native maps, context and token limits stay out.
    return validateReasoning({mode: "manual", api, levels: row.levels, defaultEffort: row.defaultEffort, protocol}, api);
  } catch (_) { return null; }
}
function resolveReasoning(model, api, {live = false, baseUrl} = {}) {
  if (model.reasoningSnapshot && !live) {
    const saved = validateSnapshot(model.reasoningSnapshot);
    if (saved.fingerprint !== fingerprint(model, api)) throw fail("model_reasoning_snapshot_changed");
    return saved.capability;
  }
  const config = model.reasoning || {mode: "auto"};
  const matching = matchingProfiles(model), candidates = matching.rows.slice(0, 12).map(row => row.id);
  let chosen = null, match = "unknown", levels = [], defaultEffort = null, protocol = {}, inference;
  if (config.mode === "disabled") { match = "disabled"; }
  else if (config.mode === "manual") {
    validateReasoning(config, api);
    chosen = config.profileId ? profile(config.profileId) : null;
    match = "manual"; levels = config.levels; defaultEffort = config.defaultEffort; protocol = config.protocol;
  } else {
    const vendor = endpointVendor(baseUrl);
    // A trusted endpoint establishes the native vendor. Other sources can use
    // explicitly labelled defaults, whose request shape follows their saved API.
    chosen = config.profileId ? profile(config.profileId) : snapshot.profiles.find(row => row.modelId === model.id && row.api === api && row.vendor === vendor && row.adapterSupported);
    if (chosen && chosen.api === api && chosen.adapterSupported) {
      match = config.profileId ? "selected" : "exact"; levels = chosen.levels; defaultEffort = chosen.defaultEffort; protocol = chosen.protocol;
    } else chosen = null;
    if (!chosen && !config.profileId && matching.rows.length === 1) {
      const recommended = inferredConfiguration(matching.rows[0], api);
      if (recommended) {
        chosen = matching.rows[0]; match = "inferred"; levels = recommended.levels; defaultEffort = recommended.defaultEffort; protocol = recommended.protocol;
        inference = {version: AUTO_REASONING_VERSION, basis: matching.basis, profileApi: chosen.api, requestApi: api,
          protocolBasis: "source-api-standard", providerValidated: false};
      }
    }
  }
  // Legacy sources have no enqueue-time capability snapshot. They retain default
  // behavior until an explicit metadata save freezes the new calibration.
  if (!live && !model.reasoningSnapshot && !model.reasoning) { chosen = null; match = "unknown"; levels = []; defaultEffort = null; protocol = {}; inference = undefined; }
  const known = match !== "unknown";
  const thinkingLevelMap = known ? Object.fromEntries(LEVELS.map(level => [level,
    levels.includes(level) ? (["manual", "inferred"].includes(match) ? (level === "off" && api !== "anthropic-messages" ? "none" : level)
      : chosen?.thinkingLevelMap?.[level] ?? (level === "off" && api !== "anthropic-messages" ? "none" : level)) : null])) : {};
  return {mode: config.mode, match, profileId: chosen?.id || null, candidates, levels: [...levels], defaultEffort,
    effortSupportKnown: known, protocol: clone(protocol), thinkingLevelMap,
    contextWindow: (match !== "inferred" && chosen?.contextWindow) || 32768,
    // SDK internal capacity/reference only. New HTTP output policy is separately frozen.
    maxTokens: (match !== "inferred" && chosen?.maxTokens) || (known && levels.some(l => l !== "off") ? 32768 : 4096),
    ...(inference ? {inference} : {}), authValidated: false};
}
function projectReasoning(model, api, baseUrl) {
  const resolved = resolveReasoning(model, api, {baseUrl});
  return {...model, supportedEfforts: resolved.levels.map(id => ({id, name: id})), defaultEffort: resolved.defaultEffort,
    effortSupportKnown: resolved.effortSupportKnown, reasoning: {mode: resolved.mode, match: resolved.match,
      profileId: resolved.profileId, candidates: resolved.candidates, active: Boolean(model.reasoningSnapshot) && resolved.mode !== "disabled",
      requiresSave: !model.reasoningSnapshot, ...(resolved.inference ? {inference: clone(resolved.inference)} : {}), authValidated: false}, catalogOnly: true, authValidated: false};
}
// Whether this model can take the requested effort, answered with the same
// resolution the Pi adapter uses, so a request is refused (or falls back) at
// intake instead of failing inside the turn. Returns null when it is fine.
function effortProblem(model, api, effort, {baseUrl} = {}) {
  if (effort == null || effort === "" || effort === "default") return null;
  let capability;
  try { capability = resolveReasoning(model, api, {baseUrl}); }
  catch (_) { return null; } // a broken saved capability is reported by the adapter itself
  if (capability.effortSupportKnown && capability.levels.includes(effort)) return null;
  return {effort: String(effort), levels: [...capability.levels],
    message: capability.levels.length
      ? `当前模型不支持思考强度「${effort}」，可选：${capability.levels.join("、")}；请重新选择或改用模型默认`
      : `当前模型没有登记可调的思考强度，不能使用「${effort}」；请改用模型默认，或到模型来源里登记该模型的思考强度`};
}
function reasoningProfiles() { return {...clone(snapshot), catalogOnly: true, authValidated: false}; }
function freezeReasoning(model, api, baseUrl) { return {version: 1, fingerprint: fingerprint(model, api), capability: resolveReasoning(model, api, {live: true, baseUrl})}; }
module.exports = {LEVELS, FORMATS, AUTO_REASONING_VERSION, validateReasoning, validateSnapshot, freezeReasoning, resolveReasoning, projectReasoning, reasoningProfiles, effortProblem,
  modelProfileMatches(model) { return clone(matchingProfiles(model)); }};
