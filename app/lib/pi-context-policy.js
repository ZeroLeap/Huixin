"use strict";

// Offline configuration recommendations. They are not provider capability probes.
const {modelProfileMatches, resolveReasoning} = require("./pi-model-reasoning");
const contextCatalog = require("./pi-context-catalog.json");
const {resolvePiOutputPolicy, validatePiOutputPolicy, validatePiOutputContinuation} = require("./pi-output-policy");
const {validateModelMetadata} = require("./pi-model-metadata");
const DEFAULT_PI_CONTEXT_POLICY = Object.freeze({contextWindow: null, autoCompactTokens: null, autoCompactRatio: null, keepRecentTokens: null, autoCompactEnabled: true});
const PI_CONTEXT_LIMITS = Object.freeze({minContextWindow: 2048, maxContextWindow: 16777216, minAutoCompactTokens: 1024, minReserveTokens: 1024,
  minKeepRecentTokens: 1024, minAutoCompactRatio: 0.10, maxAutoCompactRatio: 0.95});
const PI_CONTEXT_SNAPSHOT = Symbol("trusted-pi-context-snapshot");
const clone = value => JSON.parse(JSON.stringify(value));
function fail(message) { return Object.assign(new Error(message), {statusCode: 400}); }
function plain(value) { return value && typeof value === "object" && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value)); }
function normalizePiContextPolicy(value, options = {}) {
  if (value == null) return {...DEFAULT_PI_CONTEXT_POLICY};
  try {
    if (!plain(value) || Object.keys(value).some(key => !Object.hasOwn(DEFAULT_PI_CONTEXT_POLICY, key))) throw fail("Pi 上下文设置字段无效");
    const out = {...DEFAULT_PI_CONTEXT_POLICY, ...value};
    if (out.contextWindow !== null && (!Number.isSafeInteger(out.contextWindow) || out.contextWindow < PI_CONTEXT_LIMITS.minContextWindow || out.contextWindow > PI_CONTEXT_LIMITS.maxContextWindow)) throw fail("Pi 统一上下文上限须为 2048 至 16777216 的整数或 null");
    if (out.autoCompactTokens !== null && (!Number.isSafeInteger(out.autoCompactTokens) || out.autoCompactTokens < PI_CONTEXT_LIMITS.minAutoCompactTokens || out.autoCompactTokens >= PI_CONTEXT_LIMITS.maxContextWindow)) throw fail("Pi 自动压缩阈值须为至少 1024 的整数或 null");
    if (out.autoCompactRatio !== null && (typeof out.autoCompactRatio !== "number" || out.autoCompactRatio < PI_CONTEXT_LIMITS.minAutoCompactRatio || out.autoCompactRatio > PI_CONTEXT_LIMITS.maxAutoCompactRatio
      || Math.round(out.autoCompactRatio * 1000) / 1000 !== out.autoCompactRatio)) throw fail("Pi 自动压缩比例须为 0.10 至 0.95、最多三位小数，或 null");
    if (out.autoCompactTokens !== null && out.autoCompactRatio !== null) throw fail("压缩阈值和触发比例只能设置一个");
    if (out.keepRecentTokens !== null && (!Number.isSafeInteger(out.keepRecentTokens) || out.keepRecentTokens < PI_CONTEXT_LIMITS.minKeepRecentTokens)) throw fail("压缩后保留内容须为至少 1024 的整数或 null");
    if (typeof out.autoCompactEnabled !== "boolean") throw fail("Pi 自动压缩开关须为布尔值");
    if (out.autoCompactEnabled && out.contextWindow !== null && out.autoCompactTokens !== null && out.autoCompactTokens >= out.contextWindow) throw fail("Pi 自动压缩阈值必须小于统一上下文上限");
    return out;
  } catch (error) { if (options.strict === false) return {...DEFAULT_PI_CONTEXT_POLICY}; throw error; }
}
function contextRecommendation(model) {
  const matching = modelProfileMatches(model || {});
  const id = String(model?.id || "").toLowerCase(), normalized = id.replace(/[._]/g, "-");
  const exact = contextCatalog.models.filter(row => row.modelId.toLowerCase() === id);
  const alias = contextCatalog.models.filter(row => (row.referenceAliases || []).some(value => value.toLowerCase() === id));
  const bounded = contextCatalog.models.filter(row => {
    const reference = row.modelId.toLowerCase().replace(/[._]/g, "-");
    for (let start = normalized.indexOf(reference); start >= 0; start = normalized.indexOf(reference, start + 1)) {
      const before = normalized[start - 1] || "", after = normalized.slice(start + reference.length);
      if (/[a-z0-9]/.test(before) || /^[a-z0-9]/.test(after) || /\d$/.test(reference) && /^-\d/.test(after)) continue;
      return true;
    }
    return false;
  });
  const profileModels = new Set(matching.rows.map(row => row.modelId));
  const catalogForProfile = contextCatalog.models.filter(row => profileModels.has(row.modelId));
  let direct = exact.length ? exact : alias.length ? alias : bounded.length ? bounded : catalogForProfile;
  if (direct.length > 1) { const longest = Math.max(...direct.map(row => row.modelId.length)); direct = direct.filter(row => row.modelId.length === longest); }
  const rows = direct.length ? direct : matching.rows;
  const basis = exact.length ? "model-id-exact" : alias.length ? "reference-alias" : direct.length ? matching.basis === "display-name-exact" && catalogForProfile.length ? "display-name-exact" : "model-id-approximate" : matching.basis;
  const variants = new Map(rows.filter(row => Number.isSafeInteger(row.contextWindow) && row.contextWindow > 0 && Number.isSafeInteger(row.maxTokens) && row.maxTokens > 0)
    .map(row => [row.contextWindow + ":" + row.maxTokens, row]));
  const found = rows.length && variants.size === 1 && rows.every(row => Number.isSafeInteger(row.contextWindow) && Number.isSafeInteger(row.maxTokens));
  const row = found ? variants.values().next().value : null;
  return {match: row ? basis === "model-id-exact" ? "exact" : "alias" : rows.length ? "ambiguous" : "unknown", basis,
    contextWindow: row?.contextWindow || null, maxTokens: row?.maxTokens || null,
    modelIds: [...new Set(rows.map(item => item.modelId))], profileIds: rows.map(item => item.id).filter(Boolean),
    docs: [...new Set(rows.flatMap(item => item.docs || []))], checkedAt: rows.map(item => item.checkedAt || "").sort().at(-1) || null,
    evidence: [...new Set(rows.map(item => item.evidence).filter(Boolean))], contextWindowKind: row?.contextWindowKind || "context-window",
    outputBudgetKind: row?.outputBudgetKind || "sdk-budget", catalogSource: direct.length ? "official-context-catalog" : "bundled-pi-sdk", providerValidated: false};
}
function binding(model, api, source = {}) {
  return {engine: "pi", model: model?.id || null, api: api || null, sourceConnectionId: source.id || source.sourceConnectionId || null,
    sourceConnectionRevision: source.revision || source.sourceConnectionRevision || null};
}
function resolvePiContextReferences(model, api, value, source = {}) {
  const policy = normalizePiContextPolicy(value), bundledRecommendation = contextRecommendation(model);
  const capacityMetadata = model?.providerMetadata ? validateModelMetadata(model.providerMetadata, {...source, api}, model.id) : null;
  if (policy.contextWindow === null && capacityMetadata?.contextWindow != null && capacityMetadata.contextWindow < PI_CONTEXT_LIMITS.minContextWindow) throw fail("来源目录上下文窗口不足 2048，请确认模型容量资料");
  const recommendation = capacityMetadata?.contextWindow ? {
    match: "exact", basis: "source-model-id-exact", contextWindow: capacityMetadata.contextWindow,
    maxTokens: capacityMetadata.maxOutputTokens, modelIds: [model.id], profileIds: [], docs: [], checkedAt: capacityMetadata.fetchedAt,
    evidence: ["configured-source-catalog"], contextWindowKind: "context-window", outputBudgetKind: "sdk-reference",
    catalogSource: "configured-source-catalog", providerValidated: false,
  } : bundledRecommendation;
  const reasoning = resolveReasoning(model || {id: ""}, api, {baseUrl: source.baseUrl});
  const physicalWindow = capacityMetadata?.contextWindow ?? recommendation.contextWindow ?? null;
  const modelDeclaredWindow = Number.isSafeInteger(model?.contextWindow) && model.contextWindow >= PI_CONTEXT_LIMITS.minContextWindow ? model.contextWindow : null;
  const hardContextWindow = physicalWindow ?? modelDeclaredWindow ?? (policy.contextWindow ?? 32768);
  const hardWindowSource = capacityMetadata?.contextWindow ? "provider_catalog" : recommendation.contextWindow !== null ? "model_catalog" : "mh_fallback";
  const contextWindow = policy.contextWindow ?? physicalWindow ?? 32768;
  const capacitySource = policy.contextWindow !== null ? "user_override" : capacityMetadata?.contextWindow ? "provider_catalog" : recommendation.contextWindow !== null ? "model_catalog" : "mh_fallback";
  const defaultReserveTokens = Math.min(16384, Math.floor(contextWindow / 2));
  const triggerTokens = !policy.autoCompactEnabled ? null : policy.autoCompactTokens !== null ? policy.autoCompactTokens
    : policy.autoCompactRatio !== null ? Math.floor(contextWindow * policy.autoCompactRatio) : contextWindow - defaultReserveTokens;
  if (policy.autoCompactEnabled && (triggerTokens < PI_CONTEXT_LIMITS.minAutoCompactTokens || contextWindow - triggerTokens < PI_CONTEXT_LIMITS.minReserveTokens)) throw fail("Pi 自动压缩阈值须至少 1024，且需保留至少 1024 token；较小窗口请明确设置压缩阈值");
  const reserveTokens = policy.autoCompactEnabled ? contextWindow - triggerTokens : defaultReserveTokens;
  const workingBudgetTokens = Math.min(hardContextWindow, triggerTokens ?? contextWindow);
  const keepRecentTokens = policy.keepRecentTokens ?? Math.min(20000, Math.floor((triggerTokens ?? contextWindow) / 2));
  if (policy.autoCompactEnabled && keepRecentTokens >= triggerTokens) throw fail("压缩后保留内容须小于压缩触发点");
  const catalogMaxTokens = capacityMetadata?.maxOutputTokens ?? recommendation.maxTokens ?? reasoning.maxTokens;
  const modelMaxTokens = capacityMetadata?.maxOutputTokens ?? reasoning.maxTokens;
  // SDK maxTokens is a model capacity/reference only. A compaction reserve never
  // imposes an HTTP output cap; the separately frozen request policy owns it.
  const maxTokens = modelMaxTokens;
  return {binding: {...binding(model, api, source), ...(capacityMetadata ? {baseUrl: capacityMetadata.binding.baseUrl} : {})}, policy,
    ...(capacityMetadata ? {capacityMetadata} : {}),
    effective: {contextWindow, hardContextWindow, hardWindowSource, workingBudgetTokens, maxTokens, catalogMaxTokens, modelMaxTokens, outputLimitAdjusted: false,
      outputLimitBasis: "sdk-reference-only", capacitySource, providerValidated: false,
      compaction: {enabled: policy.autoCompactEnabled, reserveTokens, keepRecentTokens, triggerTokens,
        triggerRatio: triggerTokens === null ? null : triggerTokens / contextWindow,
        triggerBasis: policy.autoCompactTokens !== null ? "tokens" : policy.autoCompactRatio !== null ? "ratio" : "default",
        retentionLimitAdjusted: policy.keepRecentTokens === null && Math.floor((triggerTokens ?? contextWindow) / 2) < 20000,
        retentionBudgetBasis: policy.keepRecentTokens !== null ? "user-configured" : policy.autoCompactEnabled ? "trigger-half-safety-budget" : "inactive-window-budget"}}, recommendation};
}
function resolvePiContext(model, api, value, source = {}) {
  return {version: 3, ...resolvePiContextReferences(model, api, value, source), requestOutputPolicy: resolvePiOutputPolicy(model, api, source), outputContinuation: {version: 1, maxAttempts: 3}};
}
function legacyPiContext(model, api, source = {}) {
  const reasoning = resolveReasoning(model || {id: ""}, api, {baseUrl: source.baseUrl}), contextWindow = reasoning.contextWindow;
  return {version: 1, legacy: true, binding: binding(model, api, source), policy: {...DEFAULT_PI_CONTEXT_POLICY},
    effective: {contextWindow, maxTokens: reasoning.maxTokens, catalogMaxTokens: reasoning.maxTokens, outputLimitAdjusted: false, outputLimitBasis: "legacy-model-configuration",
      capacitySource: reasoning.match !== "inferred" && reasoning.match !== "unknown" && reasoning.profileId ? "source_configured" : "mh_fallback", providerValidated: false,
      compaction: {enabled: true, reserveTokens: 16384, keepRecentTokens: 20000, triggerTokens: contextWindow - 16384}}, recommendation: null};
}
function validatePiContextSnapshot(snapshot) {
  if (!plain(snapshot) || ![1, 2, 3].includes(snapshot.version) || !plain(snapshot.binding) || snapshot.binding.engine !== "pi" || !plain(snapshot.effective)) throw fail("Pi 上下文快照无效");
  if ([2, 3].includes(snapshot.version)) {
    if (snapshot.version === 2 && snapshot.requestOutputPolicy?.version !== 1 || snapshot.version === 3 && snapshot.requestOutputPolicy?.version !== 2) throw fail("Pi 上下文快照无效");
    validatePiOutputPolicy(snapshot.requestOutputPolicy, snapshot.binding.api, snapshot.binding.model, snapshot.binding);
  }
  if (snapshot.version === 3) validatePiOutputContinuation(snapshot.outputContinuation);
  else if (Object.hasOwn(snapshot, "outputContinuation")) throw fail("Pi 旧快照不允许自动采用输出续接策略");
  let capacityMetadata;
  if (snapshot.capacityMetadata) capacityMetadata = validateModelMetadata(snapshot.capacityMetadata, {id: snapshot.binding.sourceConnectionId,
    revision: snapshot.binding.sourceConnectionRevision, api: snapshot.binding.api, baseUrl: snapshot.binding.baseUrl}, snapshot.binding.model);
  if (capacityMetadata && ![2, 3].includes(snapshot.version)) throw fail("Pi 上下文快照无效");
  const outputMetadata = snapshot.requestOutputPolicy?.capacityMetadata;
  if (snapshot.requestOutputPolicy?.basis === "source-catalog" && (!capacityMetadata
    || ["contextWindow", "maxOutputTokens", "fetchedAt", "expiresAt"].some(key => capacityMetadata[key] !== outputMetadata[key]))) throw fail("Pi 容量与请求输出策略目录证据不一致");
  const policy = normalizePiContextPolicy(snapshot.policy);
  const e = snapshot.effective, c = e.compaction;
  if (!Number.isSafeInteger(e.contextWindow) || e.contextWindow < 1 || e.contextWindow > PI_CONTEXT_LIMITS.maxContextWindow || !Number.isSafeInteger(e.maxTokens) || e.maxTokens < 1
    || !["model_catalog", "provider_catalog", "user_override", "mh_fallback", "source_configured"].includes(e.capacitySource)
    || e.capacitySource === "provider_catalog" && (!capacityMetadata || capacityMetadata.contextWindow !== e.contextWindow)
    || capacityMetadata?.maxOutputTokens != null && e.maxTokens !== capacityMetadata.maxOutputTokens
    || e.providerValidated !== false || !plain(c) || typeof c.enabled !== "boolean"
    || !Number.isSafeInteger(c.reserveTokens) || c.reserveTokens < 1 || c.enabled && (!Number.isSafeInteger(c.triggerTokens) || c.triggerTokens < 1 || c.triggerTokens !== e.contextWindow - c.reserveTokens) || !c.enabled && c.triggerTokens !== null
    || c.enabled !== policy.autoCompactEnabled || policy.contextWindow !== null && policy.contextWindow !== e.contextWindow
    || c.enabled && policy.autoCompactTokens !== null && policy.autoCompactTokens !== c.triggerTokens
    || c.enabled && policy.autoCompactRatio !== null && (c.triggerTokens !== Math.floor(e.contextWindow * policy.autoCompactRatio)
      || c.triggerTokens < PI_CONTEXT_LIMITS.minAutoCompactTokens || c.reserveTokens < PI_CONTEXT_LIMITS.minReserveTokens)
    || policy.keepRecentTokens !== null && (c.keepRecentTokens !== policy.keepRecentTokens || c.enabled && c.keepRecentTokens >= c.triggerTokens)
    || !Number.isSafeInteger(c.keepRecentTokens) || c.keepRecentTokens < 1) throw fail("Pi 上下文快照无效");
  return clone(snapshot);
}
module.exports = {DEFAULT_PI_CONTEXT_POLICY, PI_CONTEXT_LIMITS, PI_CONTEXT_SNAPSHOT, normalizePiContextPolicy, contextRecommendation, resolvePiContextReferences, resolvePiContext, legacyPiContext, validatePiContextSnapshot};
