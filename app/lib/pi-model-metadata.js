"use strict";
// Source-catalog declarations only. No provider SDK, auth or policy imports.
const LIMIT = 16777216;
const APIS = new Set(["openai-completions", "openai-responses", "anthropic-messages"]);
const plain = value => value && typeof value === "object" && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const number = value => Number.isSafeInteger(value) && value > 0 && value <= LIMIT;
const text = value => typeof value === "string" && value.trim() && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value);
const fail = code => Object.assign(new Error(code), {statusCode: 502});
function validMetadataTimestamp(value) { const time = typeof value === "string" ? Date.parse(value) : NaN; return Number.isFinite(time) && new Date(time).toISOString() === value; }
function exactLimit(row, fields, nestedFields) {
  const values = [], invalid = [];
  for (const field of fields) if (Object.hasOwn(row, field)) (number(row[field]) ? values : invalid).push(row[field]);
  for (const container of ["limit", "limits"]) {
    if (!plain(row[container])) continue;
    for (const field of nestedFields) if (Object.hasOwn(row[container], field)) (number(row[container][field]) ? values : invalid).push(row[container][field]);
  }
  return invalid.length || new Set(values).size !== 1 ? null : values[0];
}
function parseModelCatalog(catalog, {credential} = {}) {
  if (!plain(catalog) || !Array.isArray(catalog.data) && !Array.isArray(catalog.models)) throw fail("model_discovery_invalid_response");
  const groups = [catalog.data, catalog.models].filter(Array.isArray);
  if (groups.reduce((sum, rows) => sum + rows.length, 0) > 1000) throw fail("model_discovery_too_large");
  const merged = new Map();
  for (const group of ["data", "models"]) for (const row of Array.isArray(catalog[group]) ? catalog[group] : []) {
    if (!plain(row)) continue;
    for (const field of ["id", "slug", "name", "display_name"]) if (credential && typeof row[field] === "string" && row[field].includes(credential)) throw fail("model_discovery_invalid_response");
    const rawId = group === "models" ? row.slug ?? row.id : row.id ?? row.slug;
    if (!text(rawId)) continue;
    const id = rawId.trim(), candidateName = row.display_name ?? row.name ?? id;
    const name = text(candidateName) ? candidateName.trim() : id;
    const contextWindow = exactLimit(row, ["context_window", "context_length", "max_context_window"], ["context", "context_window", "context_length", "max_context_window"]);
    const maxOutputTokens = exactLimit(row, ["max_output_tokens", "max_completion_tokens", "max_tokens"], ["output", "max_output_tokens", "max_completion_tokens", "max_tokens"]);
    const rawInput = row.input ?? row.input_modalities ?? row.architecture?.input_modalities;
    const input = Array.isArray(rawInput) && rawInput.length && rawInput.every(kind => typeof kind === "string")
      && rawInput.includes("text") ? (rawInput.includes("image") ? ["text", "image"] : ["text"]) : null;
    const found = merged.get(id);
    if (!found) merged.set(id, {id, name, ...(input ? {input} : {}), ...(contextWindow == null ? {} : {contextWindow}), ...(maxOutputTokens == null ? {} : {maxOutputTokens})});
    else {
      // Conflicting or incomplete duplicate modality declarations remain unknown.
      if (JSON.stringify(found.input || null) !== JSON.stringify(input)) delete found.input;
      // Duplicate/alternative catalogs cannot silently override an earlier limit.
      if ((found.contextWindow ?? null) !== contextWindow) found.contextWindow = null;
      if ((found.maxOutputTokens ?? null) !== maxOutputTokens) found.maxOutputTokens = null;
    }
  }
  return {models: [...merged.values()], catalogOnly: true};
}
function modelMetadataBinding(source, modelId) {
  return {sourceConnectionId: source.id, sourceConnectionRevision: source.revision, api: source.api, baseUrl: source.baseUrl, modelId};
}
function validateModelMetadata(value, source, modelId) {
  const bad = () => { throw Object.assign(new Error("PI_MODEL_METADATA_INVALID"), {code: "PI_MODEL_METADATA_INVALID", statusCode: 400}); };
  if (!plain(value) || Object.keys(value).some(key => !["binding", "contextWindow", "maxOutputTokens", "provenance", "catalogOnly", "providerValidated", "fetchedAt", "expiresAt"].includes(key))
    || !plain(value.binding) || Object.keys(value.binding).some(key => !["sourceConnectionId", "sourceConnectionRevision", "api", "baseUrl", "modelId"].includes(key))
    || value.provenance !== "configured-source-catalog" || value.catalogOnly !== true || value.providerValidated !== false
    || value.contextWindow !== null && !number(value.contextWindow) || value.maxOutputTokens !== null && !number(value.maxOutputTokens)
    || !text(value.binding.modelId) || typeof value.binding.sourceConnectionId !== "string" || !/^[A-Za-z0-9_-]{1,120}$/.test(value.binding.sourceConnectionId)
    || !Number.isSafeInteger(value.binding.sourceConnectionRevision) || value.binding.sourceConnectionRevision < 1 || !APIS.has(value.binding.api)
    || typeof value.binding.baseUrl !== "string" || value.binding.baseUrl.length > 2048
    || !validMetadataTimestamp(value.fetchedAt) || !validMetadataTimestamp(value.expiresAt) || Date.parse(value.expiresAt) <= Date.parse(value.fetchedAt)) bad();
  const binding = value.binding;
  if (source && (binding.sourceConnectionId !== source.id || binding.sourceConnectionRevision !== source.revision || binding.api !== source.api || binding.baseUrl !== source.baseUrl) || modelId !== undefined && binding.modelId !== modelId) bad();
  // Deliberately no wall-clock check: an already accepted task retains its proof.
  return JSON.parse(JSON.stringify(value));
}
function catalogEndpoint(baseUrl, kind) {
  const url = new URL(baseUrl);
  let prefix = url.pathname.replace(/\/$/, "");
  if (kind === "cpa" && !prefix.endsWith("/v1")) prefix += "/v1";
  url.pathname = prefix + "/models";
  if (kind === "cpa") url.searchParams.set("client_version", "pi");
  return url.href;
}
module.exports = {parseModelCatalog, modelMetadataBinding, validateModelMetadata, catalogEndpoint, validMetadataTimestamp};
