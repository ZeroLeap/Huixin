"use strict";

// No native commands or network. Metadata probes use the injected ACP adapter.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createEngineRegistry, imageWireKind } = require("../lib/engines");
const { attachAntigravityPrewarm } = require("../lib/antigravity-prewarm");

const project = path.resolve("synthetic-image-project");
const input = { project, sessionId: "synthetic-session" };
const closed = { exited: true, processExitConfirmed: true, cleanupVerified: true };
function adapter(image = true) {
  return {
    command: "agy.exe", argv: () => ["acp"], antigravityTransport: "native-acp",
    client: { closed: false }, initializeResult: { agentCapabilities: { promptCapabilities: { image } } },
    async start() {}, async initialize() {}, async close() { this.client.closed = true; return closed; },
  };
}

function fixture(t) {
  const state = {
    adapters: [], runtimes: [], binding: "A", clock: 100,
    conn: { command: "agy.exe", protocol: "acp", enabled: true },
  };
  const registry = createEngineRegistry({
    getConnections: () => ({ antigravity: state.conn }),
    getAcpPreviewBinding: () => state.binding,
    getImageRuntimes: () => state.runtimes,
    getImageStandby: options => state.prewarm?._peekStandbyForImages(options),
    now: () => state.clock,
    createGrok(options) {
      assert.equal(options.metadataOnly, true);
      const instance = state.factory?.(options) || adapter();
      state.adapters.push(instance);
      return instance;
    },
  });
  state.probe = options => registry.imageCapabilities("antigravity", { ...input, ...options });
  state.registry = registry;
  t.after(async () => {
    await state.prewarm?.closeStandbyRuntimes();
    await registry.closeTemporaryAdapters();
    await registry.closeEngineDiscovery();
  });
  return state;
}

test("a verified image handshake is shared, bounded by session, wire, project, binding and freshness", async t => {
  const f = fixture(t);
  const [first, second] = await Promise.all([f.probe(), f.probe()]);
  assert.equal(first.image, true);
  first.executionModes.push("bogus");
  assert.deepEqual(second.executionModes, ["full"]);
  assert.deepEqual((await f.probe()).executionModes, ["full"]);
  assert.equal(f.adapters.length, 1);
  await f.probe({ sessionId: "second" });
  await f.probe({ project: project + "-other" });
  await f.probe({ nativeId: "agy-123" });
  assert.equal(imageWireKind("antigravity", "agy-123"), "legacy-shim");
  assert.equal(f.adapters.length, 4);
  f.binding = "B";
  await f.probe();
  f.conn.enabled = false;
  await assert.rejects(f.probe(), { code: "ENGINE_UNAVAILABLE" });
  f.conn.enabled = true;
  await f.probe();
  assert.equal(f.adapters.length, 6, "disabled entries cannot restore their previous positive cache");
  f.clock += 600_000;
  await f.probe();
  assert.equal(f.adapters.length, 7);
  f.factory = () => adapter(false);
  assert.equal((await f.probe({ force: true })).image, false);
  f.factory = null;
  assert.equal((await f.probe()).image, true);
  assert.equal(f.adapters.length, 9);
});

test("a forced resume does not use a concurrent standby result or let it refill a stale cache", async t => {
  const f = fixture(t);
  const ready = Promise.withResolvers();
  f.prewarm = { _peekStandbyForImages: () => ready.promise, closeStandbyRuntimes() {} };
  f.factory = () => adapter(false);
  const normal = f.probe(), resume = f.probe({ force: true });
  ready.resolve(adapter());
  assert.equal((await normal).image, true);
  assert.equal((await resume).image, false);
  f.prewarm = null;
  assert.equal((await f.probe()).image, false);
  assert.equal(f.adapters.length, 2);
});

test("only an initialized, matching live adapter can override the previous image result", async t => {
  const f = fixture(t);
  const target = { nativeId: "native" };
  await f.probe(target);
  const live = { ...input, ...target, engine: "antigravity", nativeBindingHash: "A", adapter: adapter(false) };
  f.runtimes.push(live);
  assert.equal((await f.probe(target)).image, false);
  assert.equal(f.adapters.length, 1);
  for (const stale of [{ releasing: true }, { configurationInvalidated: true }, { initializing: true },
    { project: project + "2" }, { sessionId: "another" }, { nativeId: "another" }, { nativeBindingHash: "old" },
    { adapter: { ...adapter(false), client: { closed: true } } },
    { adapter: { ...adapter(false), antigravityTransport: "legacy-shim" } }]) {
    f.runtimes[0] = { ...live, ...stale };
    assert.equal((await f.probe(target)).image, true);
  }
  assert.equal(live.adapter.client.closed, false);
});

test("an unclaimed prewarm shares initialize without waiting on session/list or stealing the standby", { timeout: 3000 }, async t => {
  const f = fixture(t);
  const ready = Promise.withResolvers(), list = Promise.withResolvers();
  const instance = { ...adapter(), initialize: () => ready.promise, supportsSessionList: () => true, sessionList: () => list.promise };
  const relay = f.prewarm = { store: { state: {} }, _createAdapter: () => instance, assertNativeExecutionBinding: () => f.binding };
  attachAntigravityPrewarm(relay);
  t.after(() => list.resolve());
  await relay.prewarmRuntime({ cwd: project });
  const result = f.probe();
  ready.resolve();
  assert.equal((await result).image, true);
  assert.equal(f.adapters.length, 0);
  await f.probe({ nativeId: "agy-42" });
  assert.equal(f.adapters.length, 1, "legacy shim cannot use a native prewarm");
  assert.equal(instance.client.closed, false);
  const claimed = relay._claimStandbyAntigravity({ cwd: project, nativeBindingHash: "A" });
  assert.equal(claimed.adapter, instance);
  list.resolve();
  await claimed.readyPromise;
  await instance.close();
});

test("cancelling one subscriber leaves a shared probe alive; cancelling all closes the temporary adapter", async t => {
  const f = fixture(t);
  let started = Promise.withResolvers(), finish = Promise.withResolvers();
  f.factory = () => ({ ...adapter(), initialize() { started.resolve(); return finish.promise; } });
  const abort = new AbortController();
  const a = f.probe({ signal: abort.signal }), b = f.probe();
  await started.promise;
  abort.abort();
  await assert.rejects(a, { code: "MODELS_ABORTED" });
  assert.equal(f.adapters[0].client.closed, false);
  finish.resolve();
  assert.equal((await b).image, true);
  assert.equal(f.adapters.length, 1);
  assert.equal(f.adapters[0].client.closed, true);

  started = Promise.withResolvers(); finish = Promise.withResolvers();
  const last = new AbortController();
  const c = f.probe({ sessionId: "cancelled", signal: last.signal });
  await started.promise;
  last.abort();
  await assert.rejects(c, { code: "MODELS_ABORTED" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.adapters[1].client.closed, true);
  finish.resolve();
  await f.probe({ sessionId: "cancelled" });
  assert.equal(f.adapters.length, 3);
});

test("late stale or failed handshakes and unverified cleanup cannot seed the image cache", async t => {
  const f = fixture(t);
  f.factory = () => ({ ...adapter(), async initialize() { f.binding = "reconfigured"; } });
  await assert.rejects(f.probe(), { code: "NATIVE_BINDING_CHANGED" });
  f.factory = () => ({ ...adapter(), async initialize() { throw new Error("fixture init"); } });
  await assert.rejects(f.probe(), /fixture init/);
  f.factory = () => ({ ...adapter(), async close() { throw Object.assign(new Error("gone"), { code: "ESRCH" }); } });
  await f.probe();
  f.factory = null;
  await f.probe();
  assert.equal(f.adapters.length, 4);
  await f.registry.closeTemporaryAdapters();
  await assert.rejects(f.probe(), { code: "ENGINE_CLOSED" });
});

test("on cache miss, Antigravity imageCapabilities reuses read-only metadata from a healthy same-project live native-acp runtime without spawning a temp process", async t => {
  const f = fixture(t);
  const peer = {
    sessionId: "sibling-session", project, nativeId: "native-peer", engine: "antigravity",
    nativeBindingHash: "A", adapter: adapter(true),
  };
  f.runtimes.push(peer);
  const res = await f.probe({ sessionId: "group-chat-parent" });
  assert.equal(res.image, true);
  assert.equal(f.adapters.length, 0, "must not spawn a cold temporary agy.exe when a matching live native-acp runtime is healthy");
  // Different project or legacy-shim target must still probe independently.
  await f.probe({ sessionId: "other-proj-session", project: project + "-other" });
  assert.equal(f.adapters.length, 1);
  await f.probe({ sessionId: "legacy-session", nativeId: "agy-99" });
  assert.equal(f.adapters.length, 2);
});
