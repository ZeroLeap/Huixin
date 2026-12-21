"use strict";
// Actual Relay/intake/scheduler with a held synthetic catalog; no engines,
// sockets, provider requests, ambient credentials or existing data are used.
const { test } = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const child = require("node:child_process");
for (const key of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) child[key] = () => { throw Error("CACHE_METADATA_NO_PROCESS"); };
globalThis.fetch = async () => { throw Error("CACHE_METADATA_NO_NETWORK"); };
const { createRelay } = require("../lib/relay");
const { createMemoryVault } = require("../lib/model-sources");
const { PI_CACHE_POLICY } = require("../lib/pi-cache-policy");
const ORIGINAL = { version: 1, retention: "short", toolResultProjection: "stable-v1" };
const LATER = { version: 1, retention: "long", toolResultProjection: "legacy-v1" };
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-cache-metadata-freeze-")), home = path.join(root, "empty-home");
  const source = { id: "synthetic-source", revision: 1, api: "openai-completions", baseUrl: "https://synthetic.invalid/v1", models: [{ id: "synthetic-model", input: ["text"] }] };
  let release, catalogCalls = 0;
  const catalog = new Promise(resolve => { release = resolve; });
  const scanner = { peek: () => [], scan: async () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), close: async () => {} };
  const vault = createMemoryVault(); vault.get = async () => { throw Error("CACHE_METADATA_NO_AUTH"); };
  const relay = createRelay({ dataDir: path.join(root, "data"), modelSourceVault: vault,
    modelSources: { get: id => id === source.id ? source : null, listMetadata: () => [source], list: async () => [], getModels: async () => source.models,
      resolve: async () => { throw Error("CACHE_METADATA_NO_RESOLVE"); }, ensureModelMetadata: async () => { catalogCalls++; await catalog; } },
    harnessScanner: scanner, engineScanner: scanner, resolveEngines: () => [], skillRoots: [], mcpSources: [], integrationEnv: {},
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } }, libraryHome: home,
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false }, createPi: () => { throw Error("CACHE_METADATA_NO_ADAPTER"); } });
  relay.canRunTask = () => false;
  const session = relay.createSession({ project: root, engine: "pi", model: "synthetic-model", sourceConnectionId: source.id, sourceConnectionRevision: 1, executionMode: "read-only" });
  t.after(async () => { release(); await relay.close(); assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^mh-cache-metadata-freeze-/); fs.rmSync(root, { recursive: true, force: true }); });
  return { relay, session, release, calls: () => catalogCalls, step: () => ({ engine: "pi", model: "synthetic-model", sourceConnectionId: source.id, sourceConnectionRevision: 1, executionMode: "read-only", text: "synthetic held metadata" }) };
}
test("ordinary Pi metadata wait retains the original trusted cache pin through admission", async t => {
  const f = fixture(t), pending = f.relay.preparePiModelMetadata(f.session.id, { text: "synthetic ordinary intake" });
  assert.equal(f.calls(), 1); f.relay.patchSettings({ piCachePolicy: LATER }); f.release();
  const prepared = await pending; assert.deepEqual(prepared[PI_CACHE_POLICY], ORIGINAL);
  const task = f.relay.enqueueTask({ sessionId: f.session.id, ...prepared });
  assert.deepEqual(task.input.piCachePolicy, ORIGINAL); assert.deepEqual(f.relay.getSettings().piCachePolicy, LATER);
});
test("new workflow catalog wait cannot replace its original cache policy before create and dispatch", async t => {
  const f = fixture(t), pending = f.relay.prepareWorkflowPiMetadata({ sessionId: f.session.id, autoStart: true, steps: [f.step()] }, { action: "create" });
  assert.equal(f.calls(), 1); f.relay.patchSettings({ piCachePolicy: LATER }); f.release();
  const prepared = await pending;
  const workflow = f.relay.createWorkflow(prepared), saved = f.relay.store.state.workflows[workflow.id];
  assert.deepEqual(saved.steps[0].piCachePolicy, ORIGINAL);
  assert.ok(saved.steps[0].taskId, "auto-start reaches real task admission without constructing an adapter");
  assert.deepEqual(f.relay.getTask(saved.steps[0].taskId).input.piCachePolicy, ORIGINAL);
  assert.deepEqual(f.relay.getSettings().piCachePolicy, LATER);
});
