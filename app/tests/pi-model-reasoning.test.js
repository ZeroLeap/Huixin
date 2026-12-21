"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises"), path = require("node:path"), os = require("node:os");
const {createModelSources, createMemoryVault} = require("../lib/model-sources");
const {validateReasoning, freezeReasoning, resolveReasoning, reasoningProfiles} = require("../lib/pi-model-reasoning");
const id = "anthropic:anthropic-messages:claude-opus-5-5";
const manual = (api = "openai-responses") => ({mode: "manual", api, levels: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "medium", protocol: {}});
const source = models => ({name: "Synthetic metadata", kind: "cpa", executionTopology: "unknown", baseUrl: "http://127.0.0.1:1/v1", api: "openai-responses", models});
async function directory(t) { const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-reasoning-")); t.after(() => fs.rm(root, {recursive: true, force: true})); return root; }

test("unconfigured CPA exact models get source-API automatic recommendations without claiming validation", () => {
  const model = {id: "claude-opus-5-5"};
  const result = resolveReasoning(model, "openai-completions", {live: true, baseUrl: "https://synthetic-cpa.invalid/v1"});
  assert.equal(result.match, "inferred"); assert.equal(result.profileId, id);
  assert.deepEqual(result.levels, ["low", "medium", "high", "xhigh", "max"]); assert.equal(result.defaultEffort, "medium");
  assert.deepEqual(result.protocol, {thinkingFormat: "openai", supportsReasoningEffort: true});
  assert.equal(result.thinkingLevelMap.high, "high"); assert.equal(result.authValidated, false);
  assert.deepEqual(result.inference, {version: 1, basis: "model-id-exact", profileApi: "anthropic-messages", requestApi: "openai-completions", protocolBasis: "source-api-standard", providerValidated: false});
  assert.equal(model.reasoning, undefined); assert.equal(model.id, "claude-opus-5-5");
});

test("unique approximate aliases use the longest model match while real ambiguity and unknown defaults stay unconfigured", () => {
  const alias = resolveReasoning({id: "proxy-claude-opus-5-5"}, "openai-completions", {live: true});
  assert.equal(alias.match, "inferred"); assert.equal(alias.profileId, id); assert.equal(alias.inference.basis, "model-id-approximate");
  const display = resolveReasoning({id: "synthetic-opaque-model", name: "Claude Opus 5.5"}, "openai-completions", {live: true});
  assert.equal(display.match, "inferred"); assert.equal(display.inference.basis, "display-name-exact");
  for (const model of [{id: "deepseek-v4-pro"}, {id: "synthetic-no-known-model"}, {id: "gpt-6-astra"}]) {
    const result = resolveReasoning(model, "openai-completions", {live: true});
    assert.equal(result.match, "unknown"); assert.deepEqual(result.levels, []); assert.equal(result.inference, undefined);
  }
});

test("approximate recommendations accept separated aliases but never reinterpret a different numeric model version", () => {
  for (const modelId of ["grok-4.70", "claude-opus-5-50", "claude-opus-5-5-1", "notclaude-opus-5-5"]) {
    const result = resolveReasoning({id: modelId}, "openai-completions", {live: true});
    assert.equal(result.match, "unknown", modelId); assert.deepEqual(result.levels, []);
  }
  for (const modelId of ["grok-4.7-build-fast", "gemini-3.8-flash-high", "proxy-claude-opus-5-5"]) {
    assert.equal(resolveReasoning({id: modelId}, "openai-completions", {live: true}).match, "inferred", modelId);
  }
});

test("cross-API inferred profiles copy only levels/default and rebuild the current API protocol and thinking map", () => {
  const profiles = require("../lib/pi-model-reasoning-profiles.json").profiles, p = profiles.find(row => row.id === id), before = JSON.parse(JSON.stringify(p));
  try {
    p.protocol = {forceAdaptiveThinking: true}; p.thinkingLevelMap = {low: 777, medium: 888, high: 999}; p.maxTokens = 999999; p.contextWindow = 999999;
    const result = resolveReasoning({id: "claude-opus-5-5"}, "openai-completions", {live: true});
    assert.deepEqual(result.protocol, {thinkingFormat: "openai", supportsReasoningEffort: true}); assert.equal(result.thinkingLevelMap.high, "high");
    assert.equal(result.maxTokens, 32768); assert.equal(result.contextWindow, 32768);
    const response = resolveReasoning({id: "gemini-3.8-flash-high"}, "openai-responses", {live: true});
    assert.equal(response.match, "inferred"); assert.deepEqual(response.protocol, {}); assert.deepEqual(response.levels, ["low", "medium", "high"]);
    const unsupported = resolveReasoning({id: "gpt-6.1-sol"}, "anthropic-messages", {live: true});
    assert.equal(unsupported.match, "unknown"); assert.deepEqual(unsupported.levels, []);
  } finally { Object.assign(p, before); }
});

test("inferred snapshots are strictly validated and frozen while old unknown snapshots remain unchanged until a metadata write", () => {
  const {validateSnapshot} = require("../lib/pi-model-reasoning");
  const model = {id: "claude-opus-5-5"}, inferred = freezeReasoning(model, "openai-completions");
  assert.equal(inferred.capability.match, "inferred"); assert.deepEqual(validateSnapshot(inferred), inferred);
  const forged = JSON.parse(JSON.stringify(inferred)); forged.capability.inference.providerValidated = true;
  assert.throws(() => validateSnapshot(forged), /snapshot/);
  const old = JSON.parse(JSON.stringify(inferred)); Object.assign(old.capability, {match: "unknown", profileId: null, levels: [], defaultEffort: null, protocol: {}, thinkingLevelMap: {}, effortSupportKnown: false}); delete old.capability.inference;
  const frozen = {...model, reasoningSnapshot: old};
  assert.deepEqual(resolveReasoning(frozen, "openai-completions"), old.capability);
  assert.equal(resolveReasoning(frozen, "openai-completions", {live: true}).match, "inferred");
  assert.equal(resolveReasoning(model, "openai-completions").match, "unknown", "Legacy read does not silently activate unpersisted capabilities");
});

test("automatic recommendation never overwrites manual, disabled or explicitly selected profile configuration", () => {
  for (const reasoning of [manual("openai-completions"), {mode: "disabled"}]) {
    if (reasoning.mode === "manual") reasoning.protocol = {thinkingFormat: "openai", supportsReasoningEffort: true};
    const result = resolveReasoning({id: "claude-opus-5-5", reasoning}, "openai-completions", {live: true});
    assert.equal(result.match, reasoning.mode); assert.equal(result.inference, undefined);
    if (reasoning.mode === "manual") assert.deepEqual(result.levels, reasoning.levels);
  }
  const selected = resolveReasoning({id: "alias", reasoning: {mode: "auto", profileId: id}}, "anthropic-messages", {live: true});
  assert.equal(selected.match, "selected"); assert.equal(selected.inference, undefined);
});

test("trusted native exact matches stay distinct from proxy automatic recommendations without changing model IDs", () => {
  const native = {id: "claude-opus-5-5"};
  assert.equal(resolveReasoning(native, "anthropic-messages", {live: true, baseUrl: "https://api.anthropic.com"}).match, "exact");
  const proxy = resolveReasoning(native, "anthropic-messages", {live: true, baseUrl: "https://proxy.invalid"});
  assert.equal(proxy.match, "inferred"); assert.equal(proxy.inference.providerValidated, false); assert.equal(proxy.authValidated, false);
  const bridged = resolveReasoning(native, "openai-responses", {live: true, baseUrl: "https://api.anthropic.com"});
  assert.equal(bridged.match, "inferred"); assert.deepEqual(bridged.protocol, {});
  const alias = {id: "proxy-claude-opus-5-5", name: "Claude Opus 5.5"};
  const suggested = resolveReasoning(alias, "openai-responses", {live: true});
  assert.equal(suggested.match, "inferred"); assert.ok(suggested.candidates.includes(id)); assert.equal(alias.id, "proxy-claude-opus-5-5");
  assert.throws(() => validateReasoning({mode: "auto", profileId: id}, "openai-responses"), /api_mismatch/);
  const selected = {...alias, reasoning: {mode: "auto", profileId: id}};
  assert.equal(resolveReasoning(selected, "anthropic-messages").match, "selected"); assert.equal(selected.id, alias.id);
});

test("manual schema bounds fields, API binding, defaults, and actual protocol expressiveness", () => {
  assert.throws(() => validateReasoning({...manual(), payload: {}}, "openai-responses"), /fields/);
  assert.throws(() => validateReasoning(manual(), "anthropic-messages"), /api_mismatch/);
  assert.throws(() => validateReasoning({...manual(), defaultEffort: "off"}, "openai-responses"), /default/);
  assert.throws(() => validateReasoning({...manual("openai-completions"), protocol: {thinkingFormat: "qwen-chat-template", supportsReasoningEffort: true}}, "openai-completions"), /unrepresentable/);
  assert.throws(() => validateReasoning({...manual("anthropic-messages"), protocol: {forceAdaptiveThinking: false}}, "anthropic-messages"), /unrepresentable/);
  const cross = validateReasoning({...manual(), profileId: id}, "openai-responses");
  assert.deepEqual(cross.protocol, {}); assert.equal(cross.profileId, id);
});

test("capability snapshot remains frozen across profile catalog updates and public profile copies cannot mutate it", () => {
  const model = {id: "claude-opus-5-5", reasoning: {mode: "auto", profileId: id}};
  model.reasoningSnapshot = freezeReasoning(model, "anthropic-messages");
  const data = require("../lib/pi-model-reasoning-profiles.json").profiles.find(p => p.id === id);
  const before = JSON.parse(JSON.stringify(data));
  try {
    data.levels = ["low"]; data.defaultEffort = "low"; data.protocol = {forceAdaptiveThinking: false};
    const frozen = resolveReasoning(model, "anthropic-messages");
    assert.ok(frozen.levels.includes("max")); assert.equal(frozen.defaultEffort, "medium"); assert.equal(frozen.protocol.forceAdaptiveThinking, true);
    assert.deepEqual(resolveReasoning(model, "anthropic-messages", {live: true}).levels, ["low"]);
  } finally { Object.assign(data, before); }
  const copy = reasoningProfiles(); copy.profiles.length = 0; assert.ok(reasoningProfiles().profiles.length > 0);
  assert.throws(() => resolveReasoning({...model, id: "changed-real-id"}, "anthropic-messages"), /snapshot_changed/);
});

test("metadata save freezes per-source config, retains omitted calibration, persists and rejects stale CAS or forged snapshots without reading Key", async t => {
  const dataDir = await directory(t); const vault = createMemoryVault(); let reads = 0;
  vault.get = async () => { reads++; throw Error("Must not read credentials for metadata"); };
  let manager = createModelSources({dataDir, vault});
  const first = await manager.upsert(source([{id: "same-id", reasoning: manual()}, {id: "other", reasoning: {mode: "disabled"}}]));
  const other = await manager.upsert(source([{id: "same-id"}]));
  assert.ok(first.models[0].reasoningSnapshot); assert.equal((await manager.getModels(first.id))[0].defaultEffort, "medium");
  assert.equal((await manager.getModels(other.id))[0].effortSupportKnown, false);
  const renamed = await manager.upsert({...source([{id: "same-id", name: "renamed"}, {id: "other"}]), id: first.id, expectedRevision: 1});
  assert.equal(renamed.revision, 2); assert.deepEqual(renamed.models[0].reasoning, manual()); assert.deepEqual(renamed.models[0].reasoningSnapshot, first.models[0].reasoningSnapshot);
  await assert.rejects(manager.upsert({...source([{id: "same-id"}]), id: first.id, expectedRevision: 1}), /revision_changed/);
  assert.equal(manager.get(first.id).models.length, 2);
  const forged = JSON.parse(JSON.stringify(first.models[0])); forged.reasoningSnapshot.capability.defaultEffort = "max";
  await assert.rejects(manager.upsert({...source([forged]), id: first.id}), /invalid_model_reasoning_snapshot/);
  assert.equal(reads, 0); await manager.close();
  manager = createModelSources({dataDir, vault: createMemoryVault()});
  assert.deepEqual(manager.get(first.id).models[0].reasoningSnapshot, first.models[0].reasoningSnapshot);
  assert.equal((await manager.getModels(first.id))[0].reasoning.active, true); await manager.close();
});

test("official overlays preserve vendor-specific levels and defaults instead of generic SDK fallback", () => {
  const p = reasoningProfiles().profiles;
  const get = (vendor, model) => p.find(row => row.vendor === vendor && row.modelId === model && row.adapterSupported);
  assert.deepEqual(get("anthropic", "claude-opus-5-5").levels, ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(get("qwen-token-plan", "qwen3.8-max").defaultEffort, "xhigh");
  assert.equal(get("moonshotai", "kimi-k3.1-pro").defaultEffort, "max");
  assert.deepEqual(get("xai", "grok-4.5").levels, ["low", "medium", "high"]);
  assert.equal(get("zai", "glm-5.3").defaultEffort, "max");
  assert.equal(get("openai", "gpt-6-astra").defaultEffort, null);
  assert.equal(p.find(row => row.vendor === "google").adapterSupported, false);
});

test("editing one legacy model does not activate other legacy rows, and normalized IDs retain their input row", async t => {
  const dataDir = await directory(t);
  await fs.mkdir(dataDir, {recursive: true});
  await fs.writeFile(path.join(dataDir, "sources.json"), JSON.stringify({version: 1, sources: [{...source([{id: "legacy-a", name: "A"}, {id: "legacy-b", name: "B"}]),
    id: "legacy", revision: 1, createdAt: "2026-10-30", updatedAt: "2026-10-30"}]}));
  const manager = createModelSources({dataDir, vault: createMemoryVault()});
  const saved = await manager.upsert({...source([{id: "legacy-a", reasoning: manual()}, {id: "legacy-b"}]), id: "legacy", expectedRevision: 1});
  assert.ok(saved.models[0].reasoningSnapshot); assert.equal(saved.models[1].reasoningSnapshot, undefined);
  assert.equal((await manager.getModels("legacy"))[1].reasoning.requiresSave, true);
  const trimmed = await manager.upsert(source([{id: " spaced-id ", reasoning: manual()}]));
  assert.equal(trimmed.models[0].id, "spaced-id"); assert.ok(trimmed.models[0].reasoningSnapshot);
  const reset = await manager.upsert({...source([{id: "legacy-a", reasoning: {mode: "auto"}}, {id: "legacy-b"}]), id: "legacy"});
  assert.equal(reset.models[0].reasoningSnapshot.capability.match, "unknown");
  assert.deepEqual(reset.models[0].reasoning, {mode: "auto"}); await manager.close();
});

test("claude-fable-5-2 and gemini-4-carbon official profiles resolve CPA automatic levels and context windows while protecting version boundaries", () => {
  const {contextRecommendation} = require("../lib/pi-context-policy");
  const fableCpa = resolveReasoning({id: "claude-fable-5-2"}, "openai-completions", {live: true, baseUrl: "https://synthetic-cpa.invalid/v1"});
  assert.equal(fableCpa.match, "inferred");
  assert.equal(fableCpa.profileId, "anthropic:anthropic-messages:claude-fable-5-2");
  assert.deepEqual(fableCpa.levels, ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(fableCpa.defaultEffort, "high");
  assert.deepEqual(fableCpa.protocol, {thinkingFormat: "openai", supportsReasoningEffort: true});
  const fableNative = resolveReasoning({id: "claude-fable-5-2"}, "anthropic-messages", {live: true, baseUrl: "https://api.anthropic.com"});
  assert.equal(fableNative.match, "exact");
  assert.deepEqual(fableNative.protocol, {forceAdaptiveThinking: true});
  assert.equal(resolveReasoning({id: "claude-fable-5-3"}, "openai-completions", {live: true}).match, "unknown");
  const carbonAlias = resolveReasoning({id: "gemini-4-carbon-high"}, "openai-completions", {live: true});
  assert.equal(carbonAlias.match, "inferred");
  assert.deepEqual(carbonAlias.levels, ["low", "medium", "high"]);
  assert.equal(carbonAlias.defaultEffort, "medium");
  const fableCtx = contextRecommendation({id: "claude-fable-5-2"});
  assert.equal(fableCtx.contextWindow, 1000000); assert.equal(fableCtx.maxTokens, 128000);
  const carbonCtx = contextRecommendation({id: "gemini-4-carbon-high"});
  assert.equal(carbonCtx.contextWindow, 1048576); assert.equal(carbonCtx.maxTokens, 65536);
});
