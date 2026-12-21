"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { attachAntigravityPrewarm } = require("../lib/antigravity-prewarm");
const { attachRuntimeResources } = require("../lib/runtime-resources");
const { createModelsCache } = require("../lib/models-cache");
const { waitUntil } = require("./helpers");

function pool(t, options = {}) {
  const settings = { idleRuntimeTtlMs: 1800000, maxIdleRuntimes: 6 };
  const sessions = {};
  const adapters = [];
  const project = name => path.resolve(os.tmpdir(), "synthetic-warm-" + name);
  const relay = {
    now: () => new Date().toISOString(), runtimes: new Map(), jobs: new Map(),
    getJob: id => relay.jobs.get(id), emitGlobal() {}, store: { state: { settings, sessions } },
    _resolveProxyFingerprint: () => "proxy", assertNativeExecutionBinding: () => "binding",
    _createAdapter(engine, opts) {
      assert.equal(engine, "antigravity");
      assert.equal(opts.executionMode, "full");
      const adapter = {
        cwd: opts.cwd, antigravityTransport: "native-acp", client: { closed: false },
        async start() { this.started = true; }, async initialize() {}, supportsSessionList: () => true,
        async sessionList() { this.lists = (this.lists || 0) + 1; return { sessions: [] }; },
        async close() { this.client.closed = true; },
      };
      adapters.push(adapter);
      return adapter;
    },
  };
  attachRuntimeResources(relay, { runtimeSweepMs: 60000 });
  attachAntigravityPrewarm(relay, { prewarmFreeMemory: () => 8 * 1024 ** 3, prewarmRefillDelayMs: 20, ...options });
  t.after(async () => {
    relay.closing = true;
    await relay.closeStandbyRuntimes();
    await relay.closeRuntimeResources();
    for (const adapter of adapters) await adapter.close();
  });
  const warm = (name, id = name) => {
    sessions[id] ??= { id, project: project(name), engine: "antigravity", executionMode: "full" };
    return relay.prewarmRuntime({ sessionId: id, executionMode: "full" });
  };
  const claim = (name, id = name, extra = {}) => relay._claimStandbyAntigravity({
    sessionId: id, cwd: project(name), executionMode: "full", nativeBindingHash: "binding", proxyFingerprint: "proxy", ...extra,
  });
  return { relay, warm, claim, settings, adapters, project, sessions };
}

test("two recent directories coalesce by exact binding, evict LRU and transfer only once", async t => {
  const { relay, warm, claim, adapters, project } = pool(t);
  await Promise.all([warm("a"), warm("a"), warm("b")]);
  await waitUntil(() => adapters.length === 2 && adapters.every(adapter => adapter.lists === 1));
  const repeated = await warm("a");
  assert.equal(repeated.status, "ready");
  assert.match(repeated.key, /^[a-f0-9]{64}$/);
  await warm("c");
  await waitUntil(() => adapters.length === 3);
  assert.equal(adapters[1].client.closed, true);
  assert.equal(claim("b"), null);
  assert.equal(claim("a", "a", { antigravityStorageRoot: project("other") }), null);
  assert.equal(await relay._peekStandbyForImages({ project: project("a"), nativeBindingHash: "binding" }), adapters[0]);
  assert.equal(claim("a").adapter, adapters[0]);
  assert.equal(claim("a"), null);
  await relay.closeStandbyRuntimes();
  assert.equal(adapters[2].client.closed, true);
  assert.equal(adapters[0].client.closed, false);
});

test("standbys give way to existing sessions and obey disabled, low-memory and unsupported cases", async t => {
  let free = 4 * 1024 ** 3;
  const { relay, settings, warm, adapters } = pool(t, { prewarmFreeMemory: () => free });
  settings.maxIdleRuntimes = 2;
  await warm("a"); await warm("b");
  relay.runtimes.set("used", { sessionId: "used", lastUsedAt: Date.now() });
  await relay.reapIdleRuntimes();
  assert.equal(adapters.filter(a => !a.client.closed).length, 1);
  assert.equal(relay.runtimes.has("used"), true);
  free = 64 * 1024 ** 2;
  await relay.reapIdleRuntimes();
  assert.equal(adapters.every(a => a.client.closed), true);
  assert.equal((await warm("c")).status, "skipped");
  free = 4 * 1024 ** 3;
  settings.idleRuntimeTtlMs = 0;
  assert.equal((await warm("d")).reason, "idle_disabled");
  assert.equal((await relay.prewarmRuntime({ engine: "codex" })).status, "unsupported");
  assert.equal(adapters.length, 2);
});

test("a claim refills only for a second recent request, not for the active conversation", async t => {
  const { relay, warm, claim, adapters } = pool(t);
  await warm("a", "owner");
  await warm("a", "next");
  const entry = claim("a", "owner");
  assert.equal(await entry.initializedPromise, true);
  relay.runtimes.set("owner", { ...entry, sessionId: "owner" });
  await waitUntil(() => adapters.length === 2);
  const next = claim("a", "next");
  assert.equal(await next.initializedPromise, true);
  relay.runtimes.set("next", { ...next, sessionId: "next" });
  await new Promise(resolve => setTimeout(resolve, 75));
  assert.equal(adapters.length, 2);
});

test("pending refill and async lookup cannot resurrect a closed pool", async t => {
  const { relay, warm, claim, adapters } = pool(t);
  await warm("a", "owner"); await warm("a", "next");
  assert.equal(await claim("a", "owner").initializedPromise, true);
  let release;
  relay._resolveProxyFingerprint = () => new Promise(resolve => { release = resolve; });
  const request = warm("b");
  await waitUntil(() => release);
  await relay.closeStandbyRuntimes();
  release("proxy");
  assert.equal((await request).status, "skipped");
  await new Promise(resolve => setTimeout(resolve, 75));
  assert.equal(adapters.length, 1);
});

test("turning off idle retention while the factory is pending prevents even a late start", async t => {
  const { relay, settings, warm, adapters } = pool(t);
  const create = relay._createAdapter;
  let finish;
  relay._createAdapter = (...args) => new Promise(resolve => { finish = () => resolve(create(...args)); });
  await warm("a");
  settings.maxIdleRuntimes = 0;
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(adapters[0].started, undefined);
  assert.equal(adapters[0].client.closed, true);
  assert.equal(relay.standbyRuntimeStatus(), null);
});

test("an unconfirmed release reserves its slot until cleanup is retried", async t => {
  const { relay, settings, warm, adapters } = pool(t);
  settings.maxIdleRuntimes = 1;
  await warm("a");
  await waitUntil(() => adapters[0]?.lists);
  let retries = 0;
  adapters[0].close = async function () {
    if (++retries === 1) throw Error("synthetic failed close");
    this.client.closed = true;
  };
  assert.equal((await warm("b")).reason, "capacity");
  assert.equal(adapters.length, 1);
  await relay.closeStandbyRuntimes();
  assert.equal(retries, 2);
  assert.equal(adapters[0].client.closed, true);
});

test("a pending foreground launch reserves capacity before its adapter is published", async t => {
  const { relay, settings, warm, adapters } = pool(t);
  settings.maxIdleRuntimes = 1;
  relay.jobs.set("foreground", { engine: "codex" });
  assert.equal((await warm("b")).reason, "capacity");
  assert.equal(adapters.length, 0);
});

test("session/resume metadata is projected, survives reload, and never crosses a binding change", async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-resume-models-"));
  const project = path.join(dataDir, "project");
  const caches = [];
  t.after(async () => {
    for (const cache of caches) await cache.close();
    assert.equal(path.dirname(dataDir), path.resolve(os.tmpdir()));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  let binding = "binding-a";
  const open = () => {
    const cache = createModelsCache({ dataDir, getBindingVersion: () => binding,
      readModels: async () => { throw Error("unexpected model probe"); } });
    caches.push(cache);
    return cache;
  };
  const first = open();
  const context = { source: "session/resume", project, nativeId: "native-a", bindingVersion: binding };
  const data = { currentModel: "chosen", currentEffort: "high", raw: "fixture-private",
    models: [{ id: "chosen", efforts: ["high"], token: "fixture-private" }, { id: "second" }, { id: "hidden", hidden: true }] };
  const previous = Array.from({ length: 999 }, (_, n) => ({ id: "prior-" + n }));
  await first.observeNative("antigravity", { models: [{ id: "hidden" }, ...previous] }, { ...context, source: "session/new" });
  await first.observeNative("antigravity", data, context);
  await first.close();
  const file = fs.readFileSync(path.join(dataDir, "cache", "models.json"), "utf8");
  assert.doesNotMatch(file, /fixture-private|hidden/);
  const restored = open();
  const result = await restored.get("antigravity", { project });
  assert.equal(result.nativeMetadata.source, "session/resume");
  assert.equal(result.models.length, 1000);
  assert.ok(result.models.some(model => model.id === "chosen"));
  assert.equal(result.currentEffort, "high");
  binding = "binding-b";
  await assert.rejects(restored.observeNative("antigravity", data, context), { statusCode: 409 });
  assert.deepEqual((await restored.publicSnapshot()).catalogs, []);
});
