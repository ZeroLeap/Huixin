"use strict";
// Request policy is independent from SDK capacity references and compaction.
const profiles = require("./pi-model-reasoning-profiles.json").profiles;
const {validateModelMetadata} = require("./pi-model-metadata");
const APIS = new Set(["openai-completions", "openai-responses", "anthropic-messages"]);
const MAX_OUTPUT_BUDGET = 16777216;
const plain = value => value && typeof value === "object" && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
function fail(code, message = code) { return Object.assign(new Error(message), { code, statusCode: 400 }); }
function integer(value) { return Number.isSafeInteger(value) && value > 0 && value <= MAX_OUTPUT_BUDGET; }
function normalizeOutputBudget(value) {
  if (value === undefined) return { mode: "auto" };
  if (!plain(value) || !["auto", "upstream", "explicit"].includes(value.mode)
    || Object.keys(value).some(key => !["mode", ...(value.mode === "explicit" ? ["maxTokens"] : [])].includes(key))
    || value.mode === "explicit" && !integer(value.maxTokens)) throw fail("PI_OUTPUT_BUDGET_INVALID", "Pi 输出预算必须为 auto、upstream 或显式正整数 maxTokens");
  return value.mode === "explicit" ? { mode: "explicit", maxTokens: value.maxTokens } : { mode: value.mode };
}
function officialOutputReference(model, api, baseUrl) {
  let vendor;
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash || !["/", "/v1", "/v1/"].includes(url.pathname)) return null;
    vendor = ({"api.anthropic.com": "anthropic", "api.openai.com": "openai"})[url.hostname];
  } catch { return null; }
  if (!vendor) return null;
  const rows = profiles.filter(row => row.vendor === vendor && row.api === api && row.modelId === model.id && integer(row.maxTokens));
  return rows.length && new Set(rows.map(row => row.maxTokens)).size === 1 ? rows[0].maxTokens : null;
}
function resolvePiOutputPolicy(model, api, source = {}) {
  if (!APIS.has(api) || typeof model?.id !== "string" || !model.id) throw fail("PI_OUTPUT_POLICY_INVALID");
  const budget = normalizeOutputBudget(model.outputBudget);
  const base = { version: 2, api, modelId: model.id, selection: budget.mode };
  if (budget.mode === "explicit") return { ...base, mode: "explicit", maxTokens: budget.maxTokens, basis: "source-model-explicit" };
  if (budget.mode === "upstream" && api !== "anthropic-messages") return { ...base, mode: "upstream", maxTokens: null, basis: "source-model-upstream" };
  const mode = budget.mode === "upstream" ? "required" : "auto";
  if (model.providerMetadata) {
    const metadata = validateModelMetadata(model.providerMetadata, {...source, api}, model.id);
    if (integer(metadata.maxOutputTokens)) return {...base, mode, maxTokens: metadata.maxOutputTokens, basis: "source-catalog", capacityMetadata: metadata};
  }
  // Only the exact model, exact protocol and an official endpoint can supply
  // an internal reference. Approximate names and generic SDK defaults cannot.
  const official = officialOutputReference(model, api, source.baseUrl);
  if (official !== null) return { ...base, mode, maxTokens: official, basis: "official-exact-model" };
  if (api !== "anthropic-messages") return { ...base, mode: "auto", maxTokens: null, basis: "auto-upstream-fallback" };
  throw fail("PI_OUTPUT_LIMIT_REQUIRED", "当前来源目录未提供可信的精确模型输出上限；Anthropic max_tokens 必填，请确认来源资料或显式设置 outputBudget.maxTokens");
}
function validatePiOutputPolicy(value, api, modelId, binding) {
  if (value?.version === 2) return validateCurrentOutputPolicy(value, api, modelId, binding);
  if (!plain(value) || Object.keys(value).some(key => !["version", "api", "modelId", "mode", "maxTokens", "basis", "capacityMetadata"].includes(key))
    || value.version !== 1 || !APIS.has(value.api) || typeof value.modelId !== "string" || !value.modelId
    || api !== undefined && value.api !== api || modelId !== undefined && value.modelId !== modelId
    || !["upstream", "explicit", "required"].includes(value.mode)
    || value.mode === "upstream" && (value.api === "anthropic-messages" || value.maxTokens !== null || value.basis !== "upstream-default")
    || value.mode === "explicit" && (!integer(value.maxTokens) || !["source-model-explicit", "legacy-frozen"].includes(value.basis))
    || value.mode === "required" && (value.api !== "anthropic-messages" || !integer(value.maxTokens) || !["official-exact-model", "source-catalog"].includes(value.basis))
    || value.basis !== "source-catalog" && Object.hasOwn(value, "capacityMetadata")) throw fail("PI_OUTPUT_POLICY_INVALID", "Pi 请求输出策略快照无效");
  if (value.basis === "source-catalog") {
    const proofBinding = value.capacityMetadata?.binding;
    const metadata = validateModelMetadata(value.capacityMetadata, {
      id: binding ? binding.sourceConnectionId : proofBinding?.sourceConnectionId,
      revision: binding ? binding.sourceConnectionRevision : proofBinding?.sourceConnectionRevision,
      api: value.api, baseUrl: binding ? binding.baseUrl : proofBinding?.baseUrl,
    }, value.modelId);
    if (metadata.maxOutputTokens !== value.maxTokens) throw fail("PI_OUTPUT_POLICY_INVALID", "Pi 来源目录输出上限与冻结策略不一致");
    return {...value, capacityMetadata: metadata};
  }
  return { ...value };
}
function validateCurrentOutputPolicy(value, api, modelId, binding) {
  if (!plain(value) || Object.keys(value).some(key => !["version", "api", "modelId", "selection", "mode", "maxTokens", "basis", "capacityMetadata"].includes(key))
    || value.version !== 2 || !APIS.has(value.api) || typeof value.modelId !== "string" || !value.modelId
    || api !== undefined && value.api !== api || modelId !== undefined && value.modelId !== modelId
    || !["auto", "upstream", "explicit", "required"].includes(value.mode)
    || value.mode === "auto" && (value.selection !== "auto" || (value.maxTokens === null ? value.api === "anthropic-messages" || value.basis !== "auto-upstream-fallback" : !integer(value.maxTokens) || !["source-catalog", "official-exact-model"].includes(value.basis)))
    || value.mode === "upstream" && (value.selection !== "upstream" || value.api === "anthropic-messages" || value.maxTokens !== null || value.basis !== "source-model-upstream")
    || value.mode === "explicit" && (value.selection !== "explicit" || !integer(value.maxTokens) || value.basis !== "source-model-explicit")
    || value.mode === "required" && (value.selection !== "upstream" || value.api !== "anthropic-messages" || !integer(value.maxTokens) || !["source-catalog", "official-exact-model"].includes(value.basis))
    || value.basis !== "source-catalog" && Object.hasOwn(value, "capacityMetadata")) throw fail("PI_OUTPUT_POLICY_INVALID", "Pi 请求输出策略快照无效");
  if (value.basis === "source-catalog") {
    const proofBinding = value.capacityMetadata?.binding;
    const metadata = validateModelMetadata(value.capacityMetadata, {id: binding ? binding.sourceConnectionId : proofBinding?.sourceConnectionId,
      revision: binding ? binding.sourceConnectionRevision : proofBinding?.sourceConnectionRevision, api: value.api, baseUrl: binding ? binding.baseUrl : proofBinding?.baseUrl}, value.modelId);
    if (metadata.maxOutputTokens !== value.maxTokens) throw fail("PI_OUTPUT_POLICY_INVALID", "Pi 来源目录输出上限与冻结策略不一致");
    return {...value, capacityMetadata: metadata};
  }
  return {...value};
}
function validatePiOutputContinuation(value) {
  if (!plain(value) || Object.keys(value).some(key => !["version", "maxAttempts"].includes(key)) || value.version !== 1 || value.maxAttempts !== 3) throw fail("PI_OUTPUT_CONTINUATION_INVALID", "Pi 输出续接策略快照无效");
  return {version: 1, maxAttempts: 3};
}
function requestPolicyFromSnapshot(snapshot) {
  if (!plain(snapshot) || !plain(snapshot.binding) || snapshot.binding.engine !== "pi") throw fail("PI_OUTPUT_POLICY_INVALID");
  if ([2, 3].includes(snapshot.version)) {
    if (snapshot.version === 2 && snapshot.requestOutputPolicy?.version !== 1 || snapshot.version === 3 && snapshot.requestOutputPolicy?.version !== 2) throw fail("PI_OUTPUT_POLICY_INVALID");
    if (snapshot.version === 3) validatePiOutputContinuation(snapshot.outputContinuation);
    return validatePiOutputPolicy(snapshot.requestOutputPolicy, snapshot.binding?.api, snapshot.binding?.model, snapshot.binding);
  }
  if (snapshot?.version !== 1 || !integer(snapshot.effective?.maxTokens) || !APIS.has(snapshot.binding?.api) || typeof snapshot.binding?.model !== "string") throw fail("PI_OUTPUT_POLICY_INVALID");
  return { version: 1, api: snapshot.binding.api, modelId: snapshot.binding.model, mode: "explicit", maxTokens: snapshot.effective.maxTokens, basis: "legacy-frozen" };
}
function applyPiOutputPolicy(payload, value, {completionKey: sdkCompletionKey} = {}) {
  const policy = validatePiOutputPolicy(value);
  if (!plain(payload)) throw fail("PI_OUTPUT_PAYLOAD_INVALID");
  if (policy.basis === "legacy-frozen") return { ...payload };
  const out = { ...payload };
  const outputKeys = policy.api === "openai-completions" ? ["max_tokens", "max_completion_tokens"]
    : policy.api === "openai-responses" ? ["max_output_tokens"] : ["max_tokens"];
  if (["max_tokens", "max_completion_tokens", "max_output_tokens"].some(key => Object.hasOwn(out, key) && !outputKeys.includes(key))) {
    throw fail("PI_OUTPUT_PAYLOAD_INVALID", "请求包含其他协议的输出限额字段，已阻止发送");
  }
  const completionKey = ["max_tokens", "max_completion_tokens"].includes(sdkCompletionKey) ? sdkCompletionKey : Object.hasOwn(out, "max_completion_tokens") ? "max_completion_tokens" : "max_tokens";
  for (const key of outputKeys) delete out[key];
  if (policy.maxTokens !== null) {
    if (policy.api === "anthropic-messages" && out.thinking?.type === "enabled" && (!Number.isSafeInteger(out.thinking.budget_tokens) || out.thinking.budget_tokens >= policy.maxTokens)) {
      throw fail("PI_OUTPUT_THINKING_CONFLICT", "显式输出预算不足以容纳当前手动思考强度；请明确调整预算或思考强度");
    }
    out[policy.api === "openai-responses" ? "max_output_tokens" : policy.api === "anthropic-messages" ? "max_tokens" : completionKey] = policy.maxTokens;
  }
  return out;
}
module.exports = { MAX_OUTPUT_BUDGET, normalizeOutputBudget, resolvePiOutputPolicy, validatePiOutputPolicy, requestPolicyFromSnapshot, applyPiOutputPolicy, validatePiOutputContinuation };
