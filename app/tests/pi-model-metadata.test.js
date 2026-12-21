"use strict";
// Mock fetch, memory credentials, private temporary directories and virtual time.
const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises"), path = require("node:path"), os = require("node:os");
const {createModelSources, createMemoryVault} = require("../lib/model-sources");
const {parseModelCatalog, validateModelMetadata, catalogEndpoint} = require("../lib/pi-model-metadata");
const flush = async () => {for (let i = 0; i < 16; i++) await Promise.resolve();};
const sourceBody = {name: "Synthetic catalog", kind: "cpa", executionTopology: "unknown", api: "openai-completions", baseUrl: "https://synthetic.invalid/v1", models: [{id: "m1"}, {id: "m2"}]};
const catalog = () => Response.json({models: [{slug: "m1", limit: {context: 200000, output: 40000}}, {slug: "m2", context_window: 100000, max_tokens: 10000}, {slug: "not-configured", context_window: 999999, max_tokens: 99999}]});
async function fixture(t, options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mh-model-metadata-"));
  const vault = options.vault || createMemoryVault();
  let reads = 0; const get = vault.get.bind(vault); vault.get = async id => {reads++; return get(id);};
  const manager = createModelSources({dataDir: dir, vault, fetchImpl: async () => catalog(), ...options});
  const source = await manager.upsert({...sourceBody, credential: "synthetic-catalog-secret"});
  t.after(async () => {await manager.close(); assert.equal(path.dirname(dir), path.resolve(os.tmpdir())); assert.ok(path.basename(dir).startsWith("mh-model-metadata-")); await fs.rm(dir, {recursive: true, force: true});});
  return {dir, vault, manager, source, reads: () => reads};
}
test("catalog accepts exact data IDs and model slugs with whitelisted numeric limits", () => {
  const out = parseModelCatalog({data: [{id: "a", context_window: 200000, max_output_tokens: 40000, input: ["image"], headers: {secret: "ignored"}}], models: [{slug: "b", id: 42, limit: {context: 300000, output: 50000}}]});
  assert.deepEqual(out.models, [{id: "a", name: "a", contextWindow: 200000, maxOutputTokens: 40000}, {id: "b", name: "b", contextWindow: 300000, maxOutputTokens: 50000}]);
  assert.equal(JSON.stringify(out).includes("image"), false); assert.equal(JSON.stringify(out).includes("headers"), false);
});
test("conflicting aliases, duplicate IDs and malformed numbers never select a guessed limit", () => {
  const out = parseModelCatalog({data: [{id: "a", context_window: 200000, context_length: 100000, max_tokens: 40000}, {id: "b", context_window: "200000", max_tokens: -1}, {id: "c", context_window: 100000, max_tokens: 40000}, {id: "c", context_window: 200000, max_tokens: 40000}, {id: "d", max_tokens: 16777217}]});
  assert.equal(out.models.find(row => row.id === "a").contextWindow ?? null, null);
  assert.equal(out.models.find(row => row.id === "a").maxOutputTokens, 40000);
  assert.equal(out.models.find(row => row.id === "b").contextWindow ?? null, null);
  assert.equal(out.models.find(row => row.id === "c").contextWindow, null);
  assert.equal(out.models.find(row => row.id === "d").maxOutputTokens ?? null, null);
});
test("catalog rejects credential echoes, excessive rows and unrecognized outer shapes safely", () => {
  for (const row of [{id: "synthetic-secret-model"}, {slug: "ok", name: "synthetic-secret"}]) assert.throws(() => parseModelCatalog({models: [row]}, {credential: "synthetic-secret"}), error => error.message === "model_discovery_invalid_response" && !error.stack.includes("synthetic-secret"));
  assert.throws(() => parseModelCatalog({data: Array.from({length: 1001}, () => ({id: "a"}))}), /too_large/);
  assert.throws(() => parseModelCatalog([]), /invalid_response/);
});
test("CPA endpoint appends one v1 and the bounded pi catalog query", () => {
  assert.equal(catalogEndpoint("https://synthetic.invalid", "cpa"), "https://synthetic.invalid/v1/models?client_version=pi");
  assert.equal(catalogEndpoint("https://synthetic.invalid/v1/", "cpa"), "https://synthetic.invalid/v1/models?client_version=pi");
  assert.equal(catalogEndpoint("https://synthetic.invalid/v1", "official"), "https://synthetic.invalid/v1/models");
});
test("passive reads stay offline and ensure caches exact configured models without source edits", async t => {
  let calls = 0, seenUrl;
  const f = await fixture(t, {fetchImpl: async url => {calls++; seenUrl = url; return catalog();}});
  const before = await fs.readFile(path.join(f.dir, "sources.json"), "utf8");
  f.manager.get(f.source.id); f.manager.listMetadata(); await f.manager.getModels(); await f.manager.list();
  assert.equal(f.manager.getModelMetadata(f.source.id, "m1"), null); assert.equal(f.manager.getMetadataStatus(f.source.id).status, "unknown");
  assert.equal(f.reads(), 0); assert.equal(calls, 0);
  const result = await f.manager.ensureModelMetadata(f.source.id, {expectedRevision: 1});
  assert.equal(result.status, "ready"); assert.equal(result.models.length, 2); assert.equal(calls, 1); assert.equal(f.reads(), 1);
  assert.equal(seenUrl, "https://synthetic.invalid/v1/models?client_version=pi");
  const proof = f.manager.getModelMetadata(f.source.id, "m1"); assert.equal(proof.contextWindow, 200000); assert.equal(proof.maxOutputTokens, 40000); assert.equal(proof.providerValidated, false);
  assert.deepEqual(validateModelMetadata(proof, f.manager.get(f.source.id), "m1"), proof);
  assert.equal(f.manager.getModelMetadata(f.source.id, "not-configured"), null);
  await f.manager.ensureModelMetadata(f.source.id, {expectedRevision: 1}); assert.equal(calls, 1); assert.equal(f.reads(), 1);
  assert.equal(await fs.readFile(path.join(f.dir, "sources.json"), "utf8"), before);
  const persisted = await fs.readFile(path.join(f.dir, "model-metadata.json"), "utf8"); assert.equal(persisted.includes("synthetic-catalog-secret"), false); assert.equal(persisted.includes("not-configured"), false);
});
test("wrong revision rejects before any credential read or request", async t => {
  let calls = 0; const f = await fixture(t, {fetchImpl: async () => {calls++; return catalog();}});
  await assert.rejects(f.manager.ensureModelMetadata(f.source.id, {expectedRevision: 2}), error => error.statusCode === 409);
  assert.equal(calls, 0); assert.equal(f.reads(), 0);
});
test("source-wide coalescing isolates a cancelled caller from the other selected model", async t => {
  let calls = 0, release, entered; const started = new Promise(resolve => {entered = resolve;});
  const f = await fixture(t, {fetchImpl: async () => {calls++; entered(); return new Promise(resolve => {release = resolve;});}});
  const abort = new AbortController();
  const first = f.manager.ensureModelMetadata(f.source.id, {expectedRevision: 1, signal: abort.signal}); const rejected = assert.rejects(first, /model_metadata_cancelled/);
  const second = f.manager.ensureModelMetadata(f.source.id, {expectedRevision: 1}); await started; abort.abort(); await rejected;
  release(catalog()); assert.equal((await second).status, "ready"); assert.equal(calls, 1); assert.equal(f.reads(), 1);
  assert.equal(f.manager.getModelMetadata(f.source.id, "m2").maxOutputTokens, 10000);
});
test("mutation aborts shared metadata and a late catalog cannot populate the next revision", async t => {
  let release, entered; const started = new Promise(resolve => {entered = resolve;});
  const f = await fixture(t, {fetchImpl: async () => {entered(); return new Promise(resolve => {release = resolve;});}});
  const pending = f.manager.ensureModelMetadata(f.source.id, {expectedRevision: 1}); const rejected = assert.rejects(pending, error => error.statusCode === 409);
  await started; await f.manager.upsert({...sourceBody, id: f.source.id, name: "changed", expectedRevision: 1}); await rejected;
  release(catalog()); await flush(); assert.equal(f.manager.getMetadataStatus(f.source.id).status, "unknown"); assert.equal(f.manager.getModelMetadata(f.source.id, "m1"), null); assert.equal(f.manager.get(f.source.id).revision, 2);
});
test("last caller cancellation releases promptly even when mock fetch ignores abort", async t => {
  let calls = 0; const f = await fixture(t, {fetchImpl: async () => {calls++; return new Promise(() => {});}});
  const abort = new AbortController(); const pending = f.manager.ensureModelMetadata(f.source.id, {signal: abort.signal}); const rejected = assert.rejects(pending, /cancelled/);
  await flush(); abort.abort(); await rejected; await flush(); assert.equal(calls, 1); assert.equal(f.manager.getMetadataStatus(f.source.id).status, "unknown");
});
test("overall timeout covers an unresponsive fetch and produces finite negative cache", async t => {
  const f = await fixture(t, {metadataTimeoutMs: 100, fetchImpl: async () => new Promise(() => {})});
  t.mock.timers.enable({apis: ["setTimeout", "Date"], now: Date.UTC(2026, 9, 31)});
  const pending = f.manager.ensureModelMetadata(f.source.id); await flush(); t.mock.timers.tick(100); const result = await pending;
  assert.equal(result.status, "error"); assert.equal(result.errorCode, "model_metadata_timeout"); assert.equal(f.manager.getMetadataStatus(f.source.id).status, "error");
  assert.equal(f.manager.getModelMetadata(f.source.id, "m1"), null);
});
test("overall timeout also covers a never-settling private vault read without blocking close", async t => {
  const vault = createMemoryVault(); let calls = 0;
  const f = await fixture(t, {vault, metadataTimeoutMs: 100, fetchImpl: async () => {calls++; return catalog();}}); vault.get = async () => new Promise(() => {});
  t.mock.timers.enable({apis: ["setTimeout", "Date"], now: Date.UTC(2026, 9, 31)});
  const pending = f.manager.ensureModelMetadata(f.source.id); await flush(); t.mock.timers.tick(100); const result = await pending;
  assert.equal(result.errorCode, "model_metadata_timeout"); assert.equal(calls, 0); await f.manager.close();
});
test("negative cache expires and cache-only reads never trigger another fetch", async t => {
  let now = Date.UTC(2026, 9, 31), calls = 0;
  const f = await fixture(t, {now: () => now, fetchImpl: async () => {if (++calls === 1) throw Error("private arbitrary failure"); return catalog();}});
  const result = await f.manager.ensureModelMetadata(f.source.id); assert.equal(result.status, "error"); assert.equal(result.errorCode, "model_discovery_unavailable");
  await f.manager.ensureModelMetadata(f.source.id); assert.equal(calls, 1); now += 30001;
  assert.equal(f.manager.getMetadataStatus(f.source.id).status, "stale"); assert.equal(f.manager.getModelMetadata(f.source.id, "m1"), null); assert.equal(calls, 1);
  assert.equal((await f.manager.ensureModelMetadata(f.source.id)).status, "ready"); assert.equal(calls, 2);
  assert.equal((await fs.readFile(path.join(f.dir, "model-metadata.json"), "utf8")).includes("private arbitrary failure"), false);
});
test("positive expiry prevents new proof adoption while accepted proof remains valid", async t => {
  let now = Date.UTC(2026, 9, 31), calls = 0;
  const f = await fixture(t, {now: () => now, fetchImpl: async () => {calls++; return catalog();}});
  await f.manager.ensureModelMetadata(f.source.id); const proof = f.manager.getModelMetadata(f.source.id, "m1"); now += 900001;
  assert.equal(f.manager.getModelMetadata(f.source.id, "m1"), null); assert.equal(f.manager.getMetadataStatus(f.source.id).status, "stale"); assert.equal(calls, 1);
  assert.deepEqual(validateModelMetadata(proof, f.manager.get(f.source.id), "m1"), proof);
  assert.throws(() => validateModelMetadata(proof, {...f.manager.get(f.source.id), revision: 2}, "m1"), /INVALID/);
  assert.throws(() => validateModelMetadata(proof, f.manager.get(f.source.id), "alias-m1"), /INVALID/);
});
test("restart loads only cache bound to the exact saved source without private reads", async t => {
  const f = await fixture(t); await f.manager.ensureModelMetadata(f.source.id);
  let reads = 0, calls = 0; const vault = createMemoryVault(); vault.get = async () => {reads++; throw Error("NO_READ");};
  const manager = createModelSources({dataDir: f.dir, vault, fetchImpl: async () => {calls++; throw Error("NO_FETCH");}}); t.after(() => manager.close());
  assert.equal(manager.getModelMetadata(f.source.id, "m1").maxOutputTokens, 40000);
  assert.equal((await manager.ensureModelMetadata(f.source.id)).status, "ready"); assert.equal(reads, 0); assert.equal(calls, 0);
});
test("malformed optional cache cannot corrupt sources or authorize metadata", async t => {
  const f = await fixture(t); await fs.writeFile(path.join(f.dir, "model-metadata.json"), JSON.stringify({version: 1, entries: [{binding: {sourceConnectionId: f.source.id}, status: "ready", models: [{id: "m1", maxOutputTokens: "40000"}]}]}));
  const manager = createModelSources({dataDir: f.dir, vault: createMemoryVault(), fetchImpl: async () => {throw Error("NO_FETCH");}}); t.after(() => manager.close());
  assert.equal(manager.get(f.source.id).revision, 1); assert.equal(manager.getModelMetadata(f.source.id, "m1"), null); assert.equal(manager.getMetadataStatus(f.source.id).status, "unknown");
});

test("active discovery preserves safe slug limits and accepts an empty models catalog", async t => {
  const f = await fixture(t, {fetchImpl: async () => catalog()});
  const result = await f.manager.discover({baseUrl: sourceBody.baseUrl, api: sourceBody.api});
  assert.equal(result.models.find(model => model.id === "m1").contextWindow, 200000);
  const manager = createModelSources({dataDir: path.join(f.dir, "empty-catalog"), vault: createMemoryVault(), fetchImpl: async () => Response.json({models: []})}); t.after(() => manager.close());
  assert.deepEqual(await manager.discover({baseUrl: sourceBody.baseUrl, api: sourceBody.api}), {models: [], catalogOnly: true});
});

test("zero-row cache cannot expose arbitrary binding fields or coerced timestamp types", async t => {
  const f = await fixture(t);
  const binding = {sourceConnectionId: f.source.id, sourceConnectionRevision: 1, api: sourceBody.api, baseUrl: sourceBody.baseUrl};
  const fetchedAt = new Date().toISOString(), expiresAt = new Date(Date.now() + 30000).toISOString();
  for (const entry of [
    {binding: {...binding, headers: {private: "synthetic-private-field"}}, status: "ready", fetchedAt, expiresAt, errorCode: null, models: []},
    {binding: {...binding, credential: "synthetic-private-field"}, status: "error", fetchedAt, expiresAt, errorCode: "model_discovery_unavailable", models: []},
    {binding, status: "ready", fetchedAt: 1, expiresAt, errorCode: null, models: []},
    {binding, status: "ready", fetchedAt: new Date().toUTCString(), expiresAt, errorCode: null, models: []},
  ]) {
    await fs.writeFile(path.join(f.dir, "model-metadata.json"), JSON.stringify({version: 1, entries: [entry]}));
    let calls = 0;
    const manager = createModelSources({dataDir: f.dir, vault: createMemoryVault(), fetchImpl: async () => {calls++; return catalog();}});
    assert.equal(manager.getMetadataStatus(f.source.id).status, "unknown");
    const result = await manager.ensureModelMetadata(f.source.id);
    assert.equal(calls, 1); assert.equal(JSON.stringify(result).includes("synthetic-private-field"), false); assert.equal(Object.hasOwn(result, "headers"), false); assert.equal(Object.hasOwn(result, "credential"), false);
    await manager.close();
  }
});

test('model catalogs retain explicit image modalities but conflicting metadata remains unknown',()=>{
  const {parseModelCatalog}=require('../lib/pi-model-metadata');
  const rows=parseModelCatalog({data:[{id:'vision',input:['text','image']},{id:'plain',input:['text']},{id:'unknown'},
    {id:'alternate',architecture:{input_modalities:['text','image']}},{id:'conflict',input:['text']},{id:'conflict',input:['text','image']}]}).models;
  assert.deepEqual(rows.find(r=>r.id==='vision').input,['text','image']);assert.deepEqual(rows.find(r=>r.id==='plain').input,['text']);
  assert.deepEqual(rows.find(r=>r.id==='alternate').input,['text','image']);assert.equal(Object.hasOwn(rows.find(r=>r.id==='unknown'),'input'),false);
  assert.equal(Object.hasOwn(rows.find(r=>r.id==='conflict'),'input'),false);
});
