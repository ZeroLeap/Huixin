"use strict";
// Pure submission preflight, eight synthetic attachment records, no I/O.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { emptyState } = require("../lib/store");
const { attachPiMetadataIntake } = require("../lib/pi-metadata-intake");
const { createModelSources, createMemoryVault } = require("../lib/model-sources");
const fs = require("node:fs/promises"), os = require("node:os"), path = require("node:path");
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
function fixture(ensureModelMetadata) {
  const state = emptyState();
  const source = { id: "synthetic-source", revision: 1, api: "openai-completions", baseUrl: "https://synthetic.invalid/v1", models: [{ id: "synthetic-model" }] };
  const session = { id: "synthetic-session", project: "D:/synthetic-preflight", engine: "pi", model: "synthetic-model",
    sourceConnectionId: source.id, sourceConnectionRevision: 1, messages: [], draftAttachments: [] };
  state.sessions[session.id] = session;
  const ids = Array.from({ length: 8 }, (_, index) => `image-${index}`);
  const files = new Map(ids.map(id => [id, { id, sessionId: session.id, kind: "image", bytes: 1 }]));
  const relay = { store: { state }, getSession: () => session, files: { get: id => files.get(id) },
    modelSources: { get: () => structuredClone(source), ensureModelMetadata } };
  attachPiMetadataIntake(relay);
  return { relay, session, state, ids };
}

test("cancelled eight-image metadata preflight rejects even when the metadata transport ignores abort", async () => {
  let release, receivedSignal;
  const waiting = new Promise(resolve => { release = resolve; });
  const f = fixture((_id, options) => { receivedSignal = options.signal; return waiting; });
  const controller = new AbortController(); let outcome = "pending";
  const operation = f.relay.preparePiModelMetadata(f.session.id, { text: "synthetic request", attachments: f.ids }, { signal: controller.signal });
  operation.then(() => { outcome = "accepted"; }, error => { outcome = error.message; });
  try {
    await flush(); assert.equal(receivedSignal, controller.signal);
    controller.abort(); await flush();
    assert.equal(outcome, "model_metadata_cancelled");
    assert.equal(Object.keys(f.state.tasks).length, 0);
  } finally { release({ status: "ready" }); await operation.catch(() => {}); }
});

test("normal catalog completion preserves eight-image input and frozen sessions skip later queries", async () => {
  let calls = 0;
  const f = fixture(async () => { calls++; return { status: "ready" }; });
  const input = await f.relay.preparePiModelMetadata(f.session.id, { text: "synthetic request", attachments: f.ids });
  assert.deepEqual(input.attachments, f.ids); assert.equal(calls, 1);
  f.session.nativeIds = { pi: "synthetic-native" };
  await f.relay.preparePiModelMetadata(f.session.id, { text: "next synthetic request", attachments: f.ids });
  assert.equal(calls, 1);
});

async function sourceFixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-metadata-deadline-"));
  let calls = 0;
  const manager = createModelSources({ dataDir: root, vault: createMemoryVault(), fetchImpl: async () => { calls++; return new Promise(() => {}); } });
  t.after(async () => { await manager.close(); assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); assert.match(path.basename(root), /^mh-metadata-deadline-/); await fs.rm(root, { recursive: true, force: true }); });
  const source = await manager.upsert({ name: "Synthetic source", kind: "openai-compatible", executionTopology: "unknown", baseUrl: "https://synthetic.invalid/v1",
    api: "openai-completions", models: [{ id: "synthetic-model" }], credential: "synthetic-key-only" });
  return { manager, source, calls: () => calls };
}

test("the actual source manager has a 15s deadline even when the network never honors abort", async t => {
  const f = await sourceFixture(t); t.mock.timers.enable({ apis: ["setTimeout"] });
  let settled = false;
  const pending = f.manager.ensureModelMetadata(f.source.id).then(value => { settled = true; return value; });
  await flush(); assert.equal(f.calls(), 1);
  t.mock.timers.tick(14999); await flush(); assert.equal(settled, false);
  t.mock.timers.tick(1); const result = await pending;
  assert.equal(result.status, "error"); assert.equal(result.errorCode, "model_metadata_timeout");
});

test("actual manager cancellation rejects its consumer without waiting for the 15s deadline", async t => {
  const f = await sourceFixture(t), controller = new AbortController();
  const pending = f.manager.ensureModelMetadata(f.source.id, { signal: controller.signal });
  const rejected = assert.rejects(pending, error => error.statusCode === 409 && error.message === "model_metadata_cancelled");
  await flush(); assert.equal(f.calls(), 1); controller.abort(); await rejected;
});
