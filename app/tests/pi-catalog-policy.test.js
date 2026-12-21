"use strict";
// Frozen synthetic catalog proofs only. No network, clocks, auth, SDK or services.
const {test} = require("node:test"), assert = require("node:assert/strict");
const {resolvePiContext, validatePiContextSnapshot, legacyPiContext} = require("../lib/pi-context-policy");
const {resolvePiOutputPolicy, applyPiOutputPolicy, requestPolicyFromSnapshot, validatePiOutputPolicy} = require("../lib/pi-output-policy");
const source = {id: "source_catalog_fixture", revision: 8, api: "anthropic-messages", baseUrl: "https://catalog-fixture.invalid/v1"};
const id = "exact-fixture-model";
function proof(provider = source, changes = {}) {
  return {binding: {sourceConnectionId: provider.id, sourceConnectionRevision: provider.revision, api: provider.api, baseUrl: provider.baseUrl, modelId: id},
    contextWindow: 200000, maxOutputTokens: 64000, provenance: "configured-source-catalog", catalogOnly: true, providerValidated: false,
    fetchedAt: "2026-10-31T01:00:00.000Z", expiresAt: "2026-10-31T02:00:00.000Z", ...changes};
}
function model(provider = source, changes = {}) {return {id, providerMetadata: proof(provider), ...changes};}
test("exact source catalog supplies context/reference and automatic Anthropic output with complete provenance", () => {
  const snapshot = resolvePiContext(model(), source.api, undefined, source);
  assert.equal(snapshot.effective.contextWindow, 200000); assert.equal(snapshot.effective.capacitySource, "provider_catalog");
  assert.equal(snapshot.effective.maxTokens, 64000); assert.equal(snapshot.effective.providerValidated, false);
  assert.equal(snapshot.recommendation.catalogSource, "configured-source-catalog");
  assert.equal(snapshot.version, 3); assert.equal(snapshot.requestOutputPolicy.version, 2); assert.equal(snapshot.requestOutputPolicy.mode, "auto");
  assert.deepEqual(snapshot.outputContinuation, {version: 1, maxAttempts: 3});
  assert.equal(snapshot.requestOutputPolicy.basis, "source-catalog"); assert.equal(snapshot.requestOutputPolicy.maxTokens, 64000);
  assert.deepEqual(snapshot.requestOutputPolicy.capacityMetadata.binding, proof().binding);
  assert.deepEqual(validatePiContextSnapshot(snapshot), snapshot);
  assert.deepEqual(requestPolicyFromSnapshot(snapshot), snapshot.requestOutputPolicy);
  assert.equal(applyPiOutputPolicy({max_tokens: 4096}, snapshot.requestOutputPolicy).max_tokens, 64000);
});
test("manual window and explicit output remain independent and take precedence", () => {
  const selected = model(source, {outputBudget: {mode: "explicit", maxTokens: 12345}});
  const snapshot = resolvePiContext(selected, source.api, {contextWindow: 65536, autoCompactTokens: 40000}, source);
  assert.equal(snapshot.effective.contextWindow, 65536); assert.equal(snapshot.effective.capacitySource, "user_override");
  assert.equal(snapshot.effective.compaction.triggerTokens, 40000); assert.equal(snapshot.effective.maxTokens, 64000);
  assert.equal(snapshot.requestOutputPolicy.mode, "explicit"); assert.equal(snapshot.requestOutputPolicy.maxTokens, 12345);
  assert.deepEqual(validatePiContextSnapshot(snapshot), snapshot);
  assert.deepEqual(resolvePiOutputPolicy(selected, source.api, source), resolvePiContext(selected, source.api, {contextWindow: 2048, autoCompactEnabled: false}, source).requestOutputPolicy);
});
test("small source catalog windows derive a safe default threshold without requiring advanced controls", () => {
  for (const contextWindow of [2048, 8192, 16000]) {
    const snapshot = resolvePiContext(model(source, {providerMetadata: proof(source, {contextWindow})}), source.api, undefined, source);
    assert.equal(snapshot.effective.compaction.reserveTokens, Math.floor(contextWindow / 2));
    assert.equal(snapshot.effective.compaction.triggerTokens, contextWindow - Math.floor(contextWindow / 2));
    assert.equal(snapshot.requestOutputPolicy.maxTokens, 64000);
    assert.deepEqual(validatePiContextSnapshot(snapshot), snapshot);
  }
  assert.throws(() => resolvePiContext(model(source, {providerMetadata: proof(source, {contextWindow: 1024})}), source.api, undefined, source), /2048/);
  const manual = resolvePiContext(model(source, {providerMetadata: proof(source, {contextWindow: 1024})}), source.api, {contextWindow: 32768}, source);
  assert.equal(manual.effective.contextWindow, 32768); assert.equal(manual.effective.capacitySource, "user_override");
  assert.equal(manual.capacityMetadata.contextWindow, 1024); assert.deepEqual(validatePiContextSnapshot(manual), manual);
  assert.throws(() => resolvePiContext(model(), source.api, {contextWindow: 8192, autoCompactTokens: 8191}, source), /1024/);
});
for (const api of ["openai-completions", "openai-responses"]) test(`${api} automatic exact catalog maximum is sent independently of compaction references`, () => {
  const provider = {...source, api}, snapshot = resolvePiContext(model(provider), api, undefined, provider);
  assert.equal(snapshot.effective.maxTokens, 64000); assert.equal(snapshot.requestOutputPolicy.mode, "auto");
  const payload = api === "openai-completions" ? {max_tokens: 4096, max_completion_tokens: 8192, temperature: 0.2} : {max_output_tokens: 4096, temperature: 0.2};
  assert.deepEqual(applyPiOutputPolicy(payload, snapshot.requestOutputPolicy), {...(api === "openai-completions" ? {max_completion_tokens: 64000} : {max_output_tokens: 64000}), temperature: 0.2});
});
test("partial catalog does not guess absent Anthropic output from context or a proxy nickname", () => {
  const selected = model(source, {providerMetadata: proof(source, {maxOutputTokens: null})});
  assert.throws(() => resolvePiOutputPolicy(selected, source.api, source), {code: "PI_OUTPUT_LIMIT_REQUIRED"});
  assert.throws(() => resolvePiOutputPolicy({id: "proxy-claude-opus-5-5", name: "claude-opus-5-5"}, source.api, source), {code: "PI_OUTPUT_LIMIT_REQUIRED"});
  const outputOnly = resolvePiContext(model(source, {providerMetadata: proof(source, {contextWindow: null})}), source.api, undefined, source);
  assert.equal(outputOnly.effective.contextWindow, 32768); assert.equal(outputOnly.effective.capacitySource, "mh_fallback");
  assert.equal(outputOnly.requestOutputPolicy.maxTokens, 64000);
});
test("source catalog binding and frozen references reject changed source revision/API/endpoint/model", () => {
  for (const change of [{id: "other_source"}, {revision: 9}, {baseUrl: "https://other-fixture.invalid/v1"}, {api: "openai-responses"}]) {
    const changed = {...source, ...change}; assert.throws(() => resolvePiContext(model(), changed.api, undefined, changed));
  }
  assert.throws(() => resolvePiContext(model(source, {id: "different-model"}), source.api, undefined, source));
  const original = resolvePiContext(model(), source.api, undefined, source);
  for (const [key, value] of [["sourceConnectionId", "other_source"], ["sourceConnectionRevision", 9], ["baseUrl", "https://other-fixture.invalid/v1"], ["model", "other-model"]]) {
    const changed = structuredClone(original); changed.binding[key] = value; assert.throws(() => validatePiContextSnapshot(changed));
  }
  const changed = structuredClone(original); changed.requestOutputPolicy.maxTokens = 10000;
  assert.throws(() => validatePiContextSnapshot(changed));
  const conflicting = structuredClone(original); conflicting.capacityMetadata.maxOutputTokens = 80000; conflicting.effective.maxTokens = 80000;
  assert.throws(() => validatePiContextSnapshot(conflicting), /目录证据不一致/);
  assert.throws(() => validatePiOutputPolicy({...original.requestOutputPolicy, basis: "official-exact-model"}));
});
test("accepted expired catalog proof stays frozen; existing v1/v2 snapshots never adopt newer catalog values", () => {
  const previous = resolvePiContext(model(), source.api, undefined, source), frozen = structuredClone(previous);
  previous.capacityMetadata.expiresAt = "2026-10-31T01:00:01.000Z";
  previous.requestOutputPolicy.capacityMetadata.expiresAt = "2026-10-31T01:00:01.000Z";
  assert.deepEqual(validatePiContextSnapshot(previous), previous);
  const changed = model(source, {providerMetadata: proof(source, {contextWindow: 300000, maxOutputTokens: 80000})});
  assert.equal(resolvePiContext(changed, source.api, undefined, source).effective.contextWindow, 300000);
  assert.equal(frozen.effective.contextWindow, 200000); assert.equal(frozen.requestOutputPolicy.maxTokens, 64000);
  const oldModel = {id: "legacy-unknown"}, provider = {...source, api: "openai-completions"};
  const oldV2 = resolvePiContext(oldModel, provider.api, undefined, provider), oldV1 = legacyPiContext(oldModel, provider.api, provider);
  oldV2.version = 2; delete oldV2.outputContinuation;
  oldV2.requestOutputPolicy = {version: 1, api: provider.api, modelId: oldModel.id, mode: "upstream", maxTokens: null, basis: "upstream-default"};
  assert.equal(Object.hasOwn(oldV2, "capacityMetadata"), false); assert.deepEqual(validatePiContextSnapshot(oldV2), oldV2);
  assert.equal(requestPolicyFromSnapshot(oldV1).basis, "legacy-frozen"); assert.deepEqual(validatePiContextSnapshot(oldV1), oldV1);
});

for (const api of ["openai-completions", "openai-responses"]) test(`${api} explicitly selected upstream omits a trustworthy catalog cap`, () => {
  const provider = {...source, api};
  const snapshot = resolvePiContext(model(provider, {outputBudget: {mode: "upstream"}}), api, undefined, provider);
  assert.equal(snapshot.requestOutputPolicy.selection, "upstream"); assert.equal(snapshot.requestOutputPolicy.maxTokens, null);
  const payload = api === "openai-completions" ? {max_tokens: 4096} : {max_output_tokens: 4096};
  assert.deepEqual(applyPiOutputPolicy(payload, snapshot.requestOutputPolicy), {});
});
test("automatic output takes the exact 128000 catalog maximum rather than a guessed SDK default", () => {
  for (const api of ["openai-completions", "openai-responses", "anthropic-messages"]) {
    const provider = {...source, api};
    const selected = model(provider, {providerMetadata: proof(provider, {contextWindow: 1000000, maxOutputTokens: 128000})});
    const snapshot = resolvePiContext(selected, api, {autoCompactTokens: 990000}, provider);
    assert.equal(snapshot.requestOutputPolicy.maxTokens, 128000); assert.equal(snapshot.requestOutputPolicy.selection, "auto");
    assert.equal(snapshot.effective.compaction.reserveTokens, 10000);
    const payload = api === "openai-completions" ? {max_tokens: 4096} : api === "openai-responses" ? {max_output_tokens: 32768} : {max_tokens: 4096};
    assert.deepEqual(applyPiOutputPolicy(payload, snapshot.requestOutputPolicy), {[api === "openai-responses" ? "max_output_tokens" : "max_tokens"]: 128000});
  }
});
test("automatic unknown and approximate OpenAI models use a labelled upstream fallback without invented caps", () => {
  for (const api of ["openai-completions", "openai-responses"]) for (const modelId of ["synthetic-unknown", "proxy-gpt-5", "gpt-5-high-alias"]) {
    const provider = {...source, api, baseUrl: "https://api.openai.com/v1"};
    const policy = resolvePiOutputPolicy({id: modelId}, api, provider);
    assert.equal(policy.mode, "auto"); assert.equal(policy.maxTokens, null); assert.equal(policy.basis, "auto-upstream-fallback");
    assert.deepEqual(applyPiOutputPolicy(api === "openai-responses" ? {max_output_tokens: 32768} : {max_tokens: 4096}, policy), {});
  }
  const official = resolvePiOutputPolicy({id: "gpt-5"}, "openai-responses", {baseUrl: "https://api.openai.com/v1"});
  assert.equal(official.mode, "auto"); assert.equal(official.maxTokens, 128000); assert.equal(official.basis, "official-exact-model");
  const wrongProtocol = resolvePiOutputPolicy({id: "gpt-5"}, "openai-completions", {baseUrl: "https://api.openai.com/v1"});
  assert.equal(wrongProtocol.maxTokens, null);
});
test("Anthropic upstream selection still honors protocol required exact maximum or fails", () => {
  const selected = model(source, {outputBudget: {mode: "upstream"}});
  const policy = resolvePiOutputPolicy(selected, source.api, source);
  assert.equal(policy.mode, "required"); assert.equal(policy.selection, "upstream"); assert.equal(policy.maxTokens, 64000);
  assert.deepEqual(applyPiOutputPolicy({max_tokens: 4096}, policy), {max_tokens: 64000});
  assert.throws(() => resolvePiOutputPolicy({id: "unknown", outputBudget: {mode: "upstream"}}, source.api, source), {code: "PI_OUTPUT_LIMIT_REQUIRED"});
});
test("new continuation strategy is frozen and cannot be grafted onto a legacy snapshot", () => {
  const snapshot = resolvePiContext(model(), source.api, undefined, source);
  for (const value of [undefined, {version: 1, maxAttempts: 4}, {version: 1, maxAttempts: -1}, {version: 1, maxAttempts: 3, hidden: true}, {version: 2, maxAttempts: 3}]) {
    assert.throws(() => validatePiContextSnapshot({...snapshot, outputContinuation: value}));
  }
  const old = legacyPiContext({id: "legacy-unknown"}, "openai-completions", {...source, api: "openai-completions"});
  assert.throws(() => validatePiContextSnapshot({...old, outputContinuation: snapshot.outputContinuation}));
  const v2 = {...snapshot, version: 2, requestOutputPolicy: {version: 1, api: source.api, modelId: id, mode: "required", maxTokens: 64000, basis: "source-catalog", capacityMetadata: proof()}};
  delete v2.outputContinuation;
  assert.deepEqual(validatePiContextSnapshot(v2), v2); assert.equal(requestPolicyFromSnapshot(v2).maxTokens, 64000);
  assert.throws(() => validatePiContextSnapshot({...v2, requestOutputPolicy: snapshot.requestOutputPolicy}));
});
