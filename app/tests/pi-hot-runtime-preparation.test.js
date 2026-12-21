"use strict";
// Actual Relay and source manager; synthetic memory vault and adapter only.
// Never read a real account, protected record, CLI, provider or user history.
const { test } = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const child = require("node:child_process");
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) child[name] = () => { throw Error("HOT_RUNTIME_NO_PROCESS"); };
globalThis.fetch = async () => { throw Error("HOT_RUNTIME_NO_NETWORK"); };
const { createRelay } = require("../lib/relay");
const { createModelSources, createMemoryVault } = require("../lib/model-sources");
async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-hot-runtime-prep-")), home = path.join(root, "empty-home");
  let relay, manager;
  t.after(async () => { if (relay) await relay.close(); else await manager?.close();
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^mh-hot-runtime-prep-/); fs.rmSync(root, { recursive: true, force: true }); });
  const vault = createMemoryVault(), originalGet = vault.get.bind(vault);
  let reads = 0, resolutions = 0, fault = false, prompts = 0, factories = 0;
  vault.get = async id => { reads++; if (fault) throw Error("SYNTHETIC_UNREADABLE_VAULT"); return originalGet(id); };
  manager = createModelSources({ dataDir: path.join(root, "sources"), vault, fetchImpl: async () => { throw Error("HOT_RUNTIME_NO_CATALOG"); } });
  const source = await manager.upsert({ name: "Synthetic runtime source", kind: "openai-compatible", executionTopology: "unknown", baseUrl: "https://synthetic.invalid/v1", api: "openai-completions",
    models: [{ id: "synthetic-hot-model", input: ["text"], reasoning: { mode: "disabled" }, outputBudget: { mode: "explicit", maxTokens: 1024 } }], credential: "SYNTHETIC_ONLY_KEY" });
  const originalResolve = manager.resolve.bind(manager);
  manager.resolve = async id => { resolutions++; return originalResolve(id); };
  const scanner = { peek: () => [], scan: async () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), close: async () => {} };
  relay = createRelay({ dataDir: path.join(root, "data"), modelSources: manager, modelSourceVault: vault,
    harnessScanner: scanner, engineScanner: scanner, resolveEngines: () => [], skillRoots: [], mcpSources: [], integrationEnv: {}, libraryHome: home,
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false }, createPi() {
      factories++; const id = "11111111-1111-4111-8111-111111111111";
      return { capabilities: {}, async start() {}, async initialize() {}, async sessionNew() { return { sessionId: id }; },
        async sessionLoad(input) { return { sessionId: input.sessionId }; }, async sessionPrompt() { prompts++; return { status: "completed", text: "Synthetic completion", executionEnded: true }; },
        async close() { return { cleanupVerified: true }; } };
    } });
  relay.patchSettings({ autoCollectArtifacts: false, piContextPolicy: { contextWindow: 32768 } });
  const session = relay.createSession({ engine: "pi", project: root, model: "synthetic-hot-model", sourceConnectionId: source.id, sourceConnectionRevision: source.revision, executionMode: "read-only" });
  reads = 0; resolutions = 0;
  return { relay, session, source, failVault: () => { fault = true; }, stats: () => ({ reads, resolutions, prompts, factories }) };
}
test("an already cancelled Pi preparation must not resolve credentials or construct an adapter", async t => {
  const f = await fixture(t);
  const result = await f.relay._ensureAdapter(f.session, { engine: "pi", protocol: "pi-sdk", stopRequested: true,
    model: "synthetic-hot-model", executionMode: "read-only", sourceConnectionId: f.source.id, sourceConnectionRevision: f.source.revision });
  assert.equal(result, null);
  assert.deepEqual(f.stats(), { reads: 0, resolutions: 0, prompts: 0, factories: 0 });
});
test("cancellation during asynchronous history preparation is rechecked before reading credentials", async t => {
  const f = await fixture(t); let release;
  const historyReady = new Promise(resolve => { release = resolve; });
  f.relay.refreshNativeHistoryReference = () => historyReady;
  const job = { engine: "pi", protocol: "pi-sdk", stopRequested: false,
    model: "synthetic-hot-model", executionMode: "read-only", sourceConnectionId: f.source.id, sourceConnectionRevision: f.source.revision };
  const pending = f.relay._ensureAdapter(f.session, job);
  job.stopRequested = true; release(null);
  assert.equal(await pending, null);
  assert.deepEqual(f.stats(), { reads: 0, resolutions: 0, prompts: 0, factories: 0 });
});
test("a matching hot runtime still blocks a new turn when the existing credential-read contract fails", async t => {
  const f = await fixture(t);
  await f.relay.send(f.session.id, "Synthetic initial turn");
  assert.equal(f.session.messages.at(-1).status, "completed");
  assert.deepEqual(f.stats(), { reads: 1, resolutions: 1, prompts: 1, factories: 1 });
  const nativeId = f.session.nativeIds.pi;
  f.failVault(); await f.relay.send(f.session.id, "Synthetic later turn");
  assert.equal(f.session.messages.at(-1).status, "failed");
  assert.deepEqual(f.stats(), { reads: 2, resolutions: 2, prompts: 1, factories: 1 });
  assert.equal(f.session.nativeIds.pi, nativeId);
});
