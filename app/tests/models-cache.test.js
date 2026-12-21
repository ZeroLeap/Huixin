"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createModelsCache, normalizeProjectPath, MODELS_TTL_MS } = require("../lib/models-cache");

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function catalog(id, model) {
  return {
    engineId: id,
    id,
    protocol: "codex",
    currentModel: model,
    models: [{ id: model, name: model, efforts: ["high"] }],
    complete: true,
    advertised: true,
    error: null,
  };
}

async function fixture(t, readModels, extra) {
  const prefix = path.join(os.tmpdir(), "agent-relay-models-cache-");
  const dataDir = await fs.promises.mkdtemp(prefix);
  const caches = [];
  const create = (options) => {
    const cache = createModelsCache({ dataDir, readModels, ...(extra || {}), ...(options || {}) });
    caches.push(cache);
    return cache;
  };
  t.after(async () => {
    await Promise.all(caches.map((cache) => cache.close()));
    assert.ok(path.resolve(dataDir).startsWith(path.resolve(prefix)), "cleanup stays in the created temporary directory");
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  });
  return { cache: create(), create, dataDir, project: path.join(dataDir, "project"), file: path.join(dataDir, "cache", "models.json") };
}

test("Codex team selection uses only complete current RPC metadata for this project and binding", async t => {
  let binding = "a", resolved = true, time = Date.now(), reads = 0;
  const row = { ...catalog("codex","listed"), catalogSource:"codex-model-list-rpc", catalogScope:"project" };
  const f = await fixture(t, async () => { reads++; return row; }, { now:() => time, ttlMs:10,
    getBindingVersion:() => binding, getBindingIdentity:() => ({configuredBindingVersion:"cli",resolvedBindingVersion:resolved ? binding : null}) });
  const listed = (p = f.project) => f.cache.currentCodexTeamModels("codex",p);
  assert.equal(listed(), null); assert.equal(reads,0);
  const fresh = await f.cache.refresh("codex",{project:f.project});
  assert.equal(Date.parse(fresh.catalogExpiresAt),time+10);
  assert.equal((await f.cache.publicSnapshot()).catalogs[0].catalogExpiresAt,fresh.catalogExpiresAt);
  assert.deepEqual(listed(),row.models);
  assert.equal(listed(path.join(f.project,"other")),null);
  time += 11; assert.equal(listed(),null);
  time -= 11; resolved = false; assert.equal(listed(),null);
  resolved = true; binding = "b"; assert.equal(listed(),null);
  row.complete = false; await f.cache.refresh("codex",{project:f.project}); assert.equal(listed(),null);
  row.complete = true; row.catalogSource = "codex-local-cache"; row.catalogScope = "engine";
  await f.cache.refresh("codex",{project:f.project}); assert.equal(listed(),null);
  assert.equal(reads,3);
});

test("models cache serves the second request without another read and preserves catalog fields", async (t) => {
  let calls = 0;
  const time = Date.parse("2026-10-13T00:00:00.000Z");
  const f = await fixture(t, async (id) => { calls += 1; return catalog(id, "model-a"); }, { now: () => time });
  const first = await f.cache.get("codex", { project: f.project });
  const second = await f.cache.get("codex", { project: f.project });
  assert.equal(calls, 1);
  assert.equal(first.cached, false);
  assert.equal(second.cached, true);
  assert.equal(second.fetchedAt, "2026-10-13T00:00:00.000Z");
  assert.deepEqual(second.models, catalog("codex", "model-a").models);
  assert.equal(second.complete, true);
  assert.equal(second.currentModel, "model-a");
});

test("models cache coalesces concurrent reads without a cache and isolates each response", async (t) => {
  const gate = deferred();
  const started = deferred();
  let calls = 0;
  const f = await fixture(t, async (id) => { calls += 1; started.resolve(); await gate.promise; return catalog(id, "model-a"); });
  const first = f.cache.get("codex", { project: f.project });
  const second = f.cache.get("codex", { project: f.project });
  await started.promise;
  assert.equal(calls, 1);
  gate.resolve();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a, b);
  a.models[0].name = "client mutation";
  assert.equal(b.models[0].name, "model-a");
  assert.equal((await f.cache.get("codex", { project: f.project })).models[0].name, "model-a");
});

test("models cache serves stale data immediately and refreshes once in the background", async (t) => {
  let calls = 0;
  let time = Date.parse("2026-10-13T00:00:00.000Z");
  const gate = deferred();
  const started = deferred();
  const updated = deferred();
  const events = [];
  const f = await fixture(t, async (id) => {
    calls += 1;
    if (calls > 1) { started.resolve(); await gate.promise; }
    return catalog(id, calls === 1 ? "old-model" : "new-model");
  }, { now: () => time, onUpdated: (event) => { events.push(event); if (event.currentModel === "new-model") updated.resolve(event); } });
  await f.cache.get("codex", { project: f.project });
  time += MODELS_TTL_MS + 1;
  const [a, b] = await Promise.all([
    f.cache.get("codex", { project: f.project }),
    f.cache.get("codex", { project: f.project }),
  ]);
  assert.equal(a.currentModel, "old-model");
  assert.equal(b.currentModel, "old-model");
  assert.equal(a.cached, true);
  await started.promise;
  assert.equal(calls, 2);
  gate.resolve();
  const event = await updated.promise;
  assert.equal(event.engineId, "codex");
  assert.equal(event.project, f.project);
  assert.equal(events.length, 2);
  const fresh = await f.cache.get("codex", { project: f.project });
  assert.equal(fresh.currentModel, "new-model");
  assert.equal(fresh.fetchedAt, new Date(time).toISOString());
});

test("models cache remains fresh exactly at six hours", async (t) => {
  let calls = 0;
  let time = 0;
  const f = await fixture(t, async (id) => { calls += 1; return catalog(id, "model-a"); }, { now: () => time });
  await f.cache.get("codex", { project: f.project });
  time = MODELS_TTL_MS;
  assert.equal((await f.cache.get("codex", { project: f.project })).cached, true);
  assert.equal(calls, 1);
});

test("models cache forces a fresh read and coalesces concurrent forced refreshes", async (t) => {
  let calls = 0;
  const gate = deferred();
  const started = deferred();
  const f = await fixture(t, async (id, options) => {
    calls += 1;
    if (calls > 1) { assert.equal(options.force, true); started.resolve(); await gate.promise; }
    return catalog(id, `model-${calls}`);
  });
  await f.cache.get("codex", { project: f.project });
  const a = f.cache.refresh("codex", { project: f.project });
  const b = f.cache.refresh("codex", { project: f.project });
  await started.promise;
  assert.equal(calls, 2);
  assert.equal((await f.cache.get("codex", { project: f.project })).currentModel, "model-1");
  gate.resolve();
  for (const response of await Promise.all([a, b])) {
    assert.equal(response.currentModel, "model-2");
    assert.equal(response.cached, false);
  }
});

test("models cache persists catalogs and uses them after a service restart", async (t) => {
  let calls = 0;
  const f = await fixture(t, async (id) => { calls += 1; return catalog(id, "persisted-model"); });
  const first = await f.cache.get("codex", { project: f.project });
  await f.cache.close();
  const second = await f.create().get("codex", { project: f.project });
  assert.equal(calls, 1);
  assert.equal(second.cached, true);
  assert.equal(second.fetchedAt, first.fetchedAt);
  assert.equal(second.currentModel, "persisted-model");
  assert.equal(JSON.parse(await fs.promises.readFile(f.file, "utf8")).entries.length, 1);
});

test("models cache normalizes project aliases and keeps engines and different projects separate", async (t) => {
  const observed = [];
  const f = await fixture(t, async (id, opts) => { observed.push({ id, project: opts.project }); return catalog(id, `${id}-${observed.length}`); });
  const alias = path.join(f.project, "child", "..");
  await f.cache.get("codex", { project: alias });
  await f.cache.get("codex", { project: f.project });
  if (process.platform === "win32") await f.cache.get("codex", { project: f.project.toUpperCase() });
  await f.cache.get("claude", { project: f.project });
  await f.cache.get("codex", { project: path.join(f.dataDir, "another-project") });
  assert.equal(observed.length, 3);
  assert.equal(observed[0].project, f.project);
  assert.equal(observed[1].id, "claude");
});

test("models cache canonicalizes the omitted project to the default directory", async (t) => {
  let calls = 0;
  const f = await fixture(t, async (id, opts) => {
    calls += 1;
    assert.equal(opts.project, path.resolve(os.homedir()));
    return catalog(id, "model-a");
  });
  await f.cache.get("codex");
  await f.cache.get("codex", { project: os.homedir() });
  assert.equal(calls, 1);
  assert.equal(normalizeProjectPath(null), path.resolve(os.homedir()));
});

test("models cache retains old data and timestamp when a reader returns an error", async (t) => {
  let failing = false;
  const f = await fixture(t, async (id) => failing
    ? { ...catalog(id, "bad-model"), error: { code: "NO_MODELS", message: "读取失败" } }
    : catalog(id, "old-model"));
  const first = await f.cache.get("codex", { project: f.project });
  const saved = await fs.promises.readFile(f.file, "utf8");
  failing = true;
  const fallback = await f.cache.refresh("codex", { project: f.project });
  assert.equal(fallback.cached, true);
  assert.equal(fallback.currentModel, "old-model");
  assert.equal(fallback.fetchedAt, first.fetchedAt);
  assert.equal(fallback.error.code, "NO_MODELS");
  assert.match(fallback.error.message, /刷新失败/);
  assert.deepEqual((await f.cache.get("codex", { project: f.project })).error, fallback.error);
  const persisted = JSON.parse(await fs.promises.readFile(f.file, "utf8"));
  assert.deepEqual(persisted.entries, JSON.parse(saved).entries);
  assert.deepEqual(persisted.runtimeEntries, JSON.parse(saved).runtimeEntries);
  assert.equal(persisted.discoveries[0].status, "empty");
  assert.equal(persisted.discoveries[0].error.code, "NO_MODELS");
  failing = false;
  assert.equal((await f.cache.refresh("codex", { project: f.project })).error, null);
});

test("models cache retains old data when a reader throws and preserves errors without a cache", async (t) => {
  const failure = new Error("CLI 未找到");
  failure.code = "ENOENT";
  let failing = false;
  const f = await fixture(t, async (id) => { if (failing) throw failure; return catalog(id, "old-model"); });
  await f.cache.get("codex", { project: f.project });
  failing = true;
  const fallback = await f.cache.refresh("codex", { project: f.project });
  assert.equal(fallback.currentModel, "old-model");
  assert.equal(fallback.error.code, "ENOENT");
  await assert.rejects(f.cache.get("claude", { project: f.project }), (err) => err === failure);
});

test("models cache preserves an uncached error result and retries rather than storing it", async (t) => {
  let calls = 0;
  const failure = { ...catalog("codex", "missing"), models: [], error: { code: "NO_MODELS", message: "未能读取模型列表" } };
  const f = await fixture(t, async () => { calls += 1; return failure; });
  for (let index = 0; index < 2; index++) {
    const response = await f.cache.get("codex", { project: f.project });
    const { discovery, ...catalog } = response;
    assert.deepEqual(catalog, failure);
    assert.deepEqual(discovery, { status: "not_started", canDiscover: true });
  }
  assert.equal(calls, 2);
  assert.equal(fs.existsSync(f.file), false);
});

test("models cache discards damaged files and malformed entries without blocking valid catalogs", async (t) => {
  let calls = 0;
  const f = await fixture(t, async (id) => { calls += 1; return catalog(id, "live-model"); });
  await f.cache.close();
  await fs.promises.mkdir(path.dirname(f.file), { recursive: true });
  const good = { engineId: "codex", project: f.project, fetchedAt: new Date().toISOString(), data: catalog("codex", "saved-model") };
  await fs.promises.writeFile(f.file, JSON.stringify({ version: 1, entries: [
    null, {}, { ...good, fetchedAt: "bad date" }, { ...good, data: { models: "bad" } },
    { ...good, project: "relative/project" }, { ...good, data: catalog("claude", "wrong-engine") }, good,
  ] }));
  const restored = f.create();
  assert.equal((await restored.get("codex", { project: f.project })).currentModel, "saved-model");
  assert.equal(calls, 0);
  await restored.close();
  await fs.promises.writeFile(f.file, "{ damaged json");
  assert.equal((await f.create().get("codex", { project: f.project })).currentModel, "live-model");
  assert.equal(calls, 1);
});

test("models cache serializes persistence for concurrent catalogs", async (t) => {
  const f = await fixture(t, async (id) => catalog(id, `${id}-model`));
  await Promise.all([
    f.cache.get("codex", { project: f.project }),
    f.cache.get("claude", { project: f.project }),
    f.cache.get("grok", { project: path.join(f.dataDir, "other") }),
  ]);
  const saved = JSON.parse(await fs.promises.readFile(f.file, "utf8"));
  assert.equal(saved.entries.length, 3);
  assert.deepEqual(saved.entries.map((row) => row.engineId).sort(), ["claude", "codex", "grok"]);
  assert.deepEqual((await fs.promises.readdir(path.dirname(f.file))).sort(), ["models.json"]);
});

test("models cache rejects malformed project arguments before calling the reader", async (t) => {
  let calls = 0;
  const f = await fixture(t, async (id) => { calls += 1; return catalog(id, "model-a"); });
  for (const project of [false, 42, {}, [], " ", "bad\0path"]) {
    await assert.rejects(f.cache.get("codex", { project }), (err) => err.statusCode === 400);
  }
  await assert.rejects(f.cache.get("", { project: f.project }), (err) => err.statusCode === 400);
  await assert.rejects(f.cache.refresh("codex", []), (err) => err.statusCode === 400);
  assert.equal(calls, 0);
});

test("models cache rejects malformed reader data without overwriting a catalog", async (t) => {
  let result;
  const f = await fixture(t, async (id) => result === undefined ? catalog(id, "old-model") : result);
  await f.cache.get("codex", { project: f.project });
  for (const malformed of [null, {}, { models: "bad" }, catalog("claude", "wrong-engine")]) {
    result = malformed;
    const fallback = await f.cache.refresh("codex", { project: f.project });
    assert.equal(fallback.currentModel, "old-model");
    assert.match(fallback.error.message, /读取结果无效/);
  }
});

test("models cache reports disk failure while retaining the successfully read catalog", async (t) => {
  const f = await fixture(t, async (id) => catalog(id, "model-a"));
  await fs.promises.writeFile(path.join(f.dataDir, "cache"), "blocks directory creation");
  const first = await f.cache.get("codex", { project: f.project });
  assert.equal(first.currentModel, "model-a");
  assert.equal(first.cached, false);
  assert.equal(first.error.code, "MODELS_CACHE_WRITE_FAILED");
  const second = await f.cache.get("codex", { project: f.project });
  assert.equal(second.cached, true);
  assert.equal(second.currentModel, "model-a");
});

test("models cache isolates event errors and closes without waiting for an unresponsive reader", async (t) => {
  const gate = deferred();
  const started = deferred();
  let receivedSignal;
  let events = 0;
  const f = await fixture(t, async (id, opts) => {
    if (id === "codex") return catalog(id, "model-a");
    receivedSignal = opts.signal;
    started.resolve();
    await gate.promise;
    return catalog(id, "late-model");
  }, { onUpdated: () => { events += 1; throw new Error("listener failure"); } });
  assert.equal((await f.cache.get("codex", { project: f.project })).currentModel, "model-a");
  const waiting = f.cache.get("claude", { project: f.project });
  const rejected = assert.rejects(waiting, (err) => err.statusCode === 503);
  await started.promise;
  await f.cache.close();
  await rejected;
  assert.equal(receivedSignal.aborted, true);
  gate.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(events, 1);
  assert.equal(JSON.parse(await fs.promises.readFile(f.file, "utf8")).entries.length, 1);
  await assert.rejects(f.cache.get("codex", { project: f.project }), (err) => err.statusCode === 503);
});
