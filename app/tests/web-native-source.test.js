"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { endpointHash } = require("../lib/web-capabilities");
const { nativeSearchProfile, createNativeSourceResolver } = require("../lib/web-native-source");
const { createModelSources, createMemoryVault } = require("../lib/model-sources");
const fs = require("node:fs/promises"), os = require("node:os"), path = require("node:path");
const source = extra => ({ id: "fixture-source", revision: 1, kind: "cpa", api: "openai-completions", baseUrl: "http://127.0.0.1:43210/v1", models: [{ id: "gemini-fixture" }], ...extra });
const binding = row => ({ sourceId: row.id, revision: row.revision, api: row.api, model: row.models[0].id, provider: "unknown", adapterVersion: "fixture-v1", endpointHash: endpointHash(row.baseUrl) });

test("CPA uses its own Responses adapter for every family without guessing a Google endpoint", () => {
  for (const model of ["gemini-fixture", "claude-fixture", "gpt-fixture", "custom-alias"]) {
    const profile = nativeSearchProfile(source({ models: [{ id: model }] }));
    assert.equal(profile.status, "supported"); assert.equal(profile.protocol, "openai-responses"); assert.equal(profile.authType, "bearer");
  }
});
test("native APIs match by wire protocol and arbitrary Chat aliases remain unknown", () => {
  assert.equal(nativeSearchProfile(source({ kind: "openai-compatible", api: "anthropic-messages" })).protocol, "anthropic-messages");
  assert.equal(nativeSearchProfile(source({ kind: "openai-compatible", api: "openai-responses" })).protocol, "openai-responses");
  assert.equal(nativeSearchProfile(source({ kind: "openai-compatible", baseUrl: "https://unknown.invalid/v1" })).status, "unknown");
  assert.equal(nativeSearchProfile(source({ kind: "official", baseUrl: "https://api.openai.com/v1" })).protocol, "openai-responses");
  assert.equal(nativeSearchProfile(source({ kind: "official", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/" })).protocol, "google-generative-ai");
});
test("explicit source native protocol overrides inference and can disable native search", () => {
  assert.equal(nativeSearchProfile(source({ kind: "official", baseUrl: "https://generativelanguage.googleapis.com/v1beta", nativeSearch: { protocol: "google-generative-ai" } })).authType, "google-api-key");
  assert.throws(() => nativeSearchProfile(source({ nativeSearch: { protocol: "google-generative-ai" } })), /WEB_NATIVE_CONFIGURATION_INVALID/);
  assert.equal(nativeSearchProfile(source({ nativeSearch: { enabled: false } })).status, "unsupported");
  assert.throws(() => nativeSearchProfile(source({ nativeSearch: { protocol: "invented" } })), /WEB_NATIVE_CONFIGURATION_INVALID/);
});
test("capability reads are credential-free and execution resolves only the exact saved source", async () => {
  const row = source(); let calls = 0;
  const resolver = createNativeSourceResolver({ get: id => { assert.equal(id, row.id); return row; }, resolve: async id => { assert.equal(id, row.id); calls++; return { ...row, apiKey: "SYNTHETIC_NATIVE_KEY" }; } });
  assert.equal(resolver.capability(binding(row)).protocol, "openai-responses"); assert.equal(calls, 0);
  const resolved = await resolver.resolveConnection(binding(row)); assert.equal(calls, 1); assert.equal(resolved.apiKey, "SYNTHETIC_NATIVE_KEY"); assert.equal(resolved.searchCapability.protocol, "openai-responses");
  assert.equal(JSON.stringify(resolver.capability(binding(row))).includes("SYNTHETIC_NATIVE_KEY"), false);
});
test("stale revision, endpoint, model and protocol fail before credentials are read", async () => {
  const row = source(); let calls = 0;
  const resolver = createNativeSourceResolver({ get: () => row, resolve: async () => { calls++; return row; } });
  for (const patch of [{ revision: 2 }, { model: "missing" }, { api: "anthropic-messages" }, { endpointHash: "a".repeat(64) }]) {
    await assert.rejects(resolver.resolveConnection({ ...binding(row), ...patch }), /WEB_BINDING_CHANGED/);
  }
  assert.equal(calls, 0);
});
test("source edits during asynchronous credential resolution never authorize a request", async () => {
  let row = source(); const frozen = binding(row);
  const resolver = createNativeSourceResolver({ get: () => row, resolve: async () => { const previous = row; row = { ...row, revision: 2 }; return { ...previous, apiKey: "SYNTHETIC_STALE" }; } });
  await assert.rejects(resolver.resolveConnection(frozen), /WEB_BINDING_CHANGED/);
});
test("cancelled lookup never reads credentials", async () => {
  const row = source(); let calls = 0;
  const resolver = createNativeSourceResolver({ get: () => row, resolve: async () => { calls++; return row; } });
  await assert.rejects(resolver.resolveConnection(binding(row), { signal: AbortSignal.abort() }), /ABORT_ERR/); assert.equal(calls, 0);
});

test("native source declaration survives metadata-only editors and restart without credential data", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mh-native-source-"));
  const vault = createMemoryVault(); let manager = createModelSources({ dataDir: dir, vault });
  t.after(async () => { await manager.close(); assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir())); assert.match(path.basename(dir), /^mh-native-source-/); await fs.rm(dir, { recursive: true, force: true }); });
  const body = { name: "Synthetic source", kind: "openai-compatible", executionTopology: "unknown", baseUrl: "https://synthetic.invalid/v1", api: "openai-completions", models: [{ id: "custom-alias" }], nativeSearch: { protocol: "openai-responses" } };
  const first = await manager.upsert({ ...body, credential: "SYNTHETIC_DECLARED_ONLY" });
  assert.equal(nativeSearchProfile(manager.get(first.id)).protocol, "openai-responses");
  const { nativeSearch, ...editor } = body;
  const unchanged = await manager.upsert({ ...editor, id: first.id });
  assert.equal(unchanged.revision, first.revision); assert.deepEqual(unchanged.nativeSearch, { enabled: true, protocol: "openai-responses" });
  const disabled = await manager.upsert({ ...body, id: first.id, nativeSearch: { enabled: false } });
  assert.equal(disabled.revision, first.revision + 1); assert.equal(nativeSearchProfile(disabled).status, "unsupported");
  const changed = await manager.upsert({ ...editor, id: first.id, baseUrl: "https://changed.invalid/v1", credential: "SYNTHETIC_NEW_HOST" });
  assert.equal(nativeSearchProfile(changed).status, "unsupported");
  await manager.close(); manager = createModelSources({ dataDir: dir, vault: createMemoryVault() });
  assert.equal(nativeSearchProfile(manager.get(first.id)).status, "unsupported");
  const persisted = await fs.readFile(path.join(dir, "sources.json"), "utf8"); assert.equal(persisted.includes("SYNTHETIC_DECLARED_ONLY"), false);
});
