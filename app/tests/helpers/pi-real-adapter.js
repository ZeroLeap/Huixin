"use strict";

// Real Relay + real model sources + the real PiSdkAdapter. Only the Pi SDK
// itself is replaced, by an in-process stand-in that records what it was asked
// to do. No network, no credentials, no model call.
//
// Most Pi tests swap the whole adapter for an object literal, which accepts
// anything. This fixture exists for the cases where the answer depends on what
// the real adapter does with a request: reasoning effort, images, usage,
// compaction.
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { randomUUID } = require("node:crypto");
const { createModelSources, createMemoryVault } = require("../../lib/model-sources");
const { createRelay } = require("../../lib/relay");
const { PiSdkAdapter } = require("../../../probes/adapters/pi-sdk");

function standInSdk() {
  const state = { calls: [], sessions: [], persisted: new Map(), script: null, usage: null };
  const manager = (cwd, dir, id = randomUUID(), file = path.join(dir, `${id}.jsonl`)) =>
    ({ getSessionId: () => id, getSessionFile: () => file, getCwd: () => cwd });
  const sdk = {
    ModelRuntime: { async create(options) {
      const config = JSON.parse(fs.readFileSync(options.modelsPath, "utf8"));
      state.modelsConfig = config;
      return { async setRuntimeApiKey() {}, getModel: (provider, id) => config.providers[provider].models.find(model => model.id === id) };
    } },
    SettingsManager: { inMemory: options => ({ ...options, getImageAutoResize: () => false }) },
    createExtensionRuntime: () => ({}),
    SessionManager: {
      create: (cwd, dir) => manager(cwd, dir),
      open(file, dir) { const saved = state.persisted.get(file); return manager(saved.cwd, dir, saved.id, file); },
    },
    async createAgentSession(options) {
      const m = options.sessionManager;
      fs.writeFileSync(m.getSessionFile(), JSON.stringify({ id: m.getSessionId(), cwd: m.getCwd() }));
      state.persisted.set(m.getSessionFile(), { id: m.getSessionId(), cwd: m.getCwd() });
      const session = {
        options, thinkingLevel: options.thinkingLevel, listener: () => {},
        setThinkingLevel(level) { session.thinkingLevel = level; },
        async prompt(text, extra) {
          state.calls.push({ model: options.model && options.model.id, text: String(text), images: (extra && extra.images || []).length, thinkingLevel: session.thinkingLevel });
          if (state.script) return state.script(session, text, extra);
          session.listener({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "done" } });
          session.listener({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop",
            usage: state.usage || { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120 } } });
        },
        // Context size and compaction, as the SDK exposes them. `state.context`
        // is what the SDK would estimate; `state.compact` replaces the default.
        autoCompactionEnabled: true,
        setAutoCompactionEnabled(value) { session.autoCompactionEnabled = value; },
        getContextUsage() { return state.context ? { ...state.context } : undefined; },
        abortCompaction() { state.compactionAborts = (state.compactionAborts || 0) + 1; session.rejectCompaction?.(Object.assign(new Error("compaction aborted"), { name: "AbortError" })); },
        async compact() {
          state.compactions = (state.compactions || 0) + 1;
          session.listener({ type: "compaction_start", reason: "manual" });
          try {
            const result = state.compact
              ? await Promise.race([state.compact(session), new Promise((_resolve, reject) => { session.rejectCompaction = reject; })])
              : { summary: "synthetic summary", tokensBefore: state.context ? state.context.tokens : 0, usage: { input: 900, output: 60, cacheRead: 0, cacheWrite: 0, totalTokens: 960 } };
            if (state.context && !state.compact) state.context = { ...state.context, tokens: Math.floor(state.context.tokens / 4) };
            session.listener({ type: "compaction_end", reason: "manual", result, aborted: false, willRetry: false });
            return result;
          } catch (err) {
            const aborted = err && err.name === "AbortError";
            session.listener({ type: "compaction_end", reason: "manual", result: undefined, aborted, willRetry: false, ...(aborted ? {} : { errorMessage: String(err.message || err) }) });
            throw err;
          }
        },
        subscribe(fn) { session.listener = fn; return () => { session.listener = () => {}; }; },
        clearQueue() {}, async abort() { session.aborted = true; }, async steer(text) { session.steered = text; }, dispose() { session.disposed = true; },
      };
      state.sessions.push(session);
      return { session };
    },
    AgentSessionRuntime: class { constructor(session) { this.session = session; } async dispose() { this.session.dispose(); } },
  };
  return { sdk, state };
}

/** Thinking levels a model accepts, written the way the settings page saves them. */
const levels = (list, defaultEffort, api = "openai-completions") => ({ mode: "manual", api, levels: list, defaultEffort,
  protocol: api === "openai-completions" ? { thinkingFormat: "openai", supportsReasoningEffort: true } : {} });

async function piFixture(t, models, { source: sourceExtra = {}, relay: relayExtra = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-pi-real-adapter-"));
  const sources = createModelSources({ dataDir: path.join(dir, "sources"), vault: createMemoryVault(),
    fetchImpl: async () => new Response(JSON.stringify({ data: [] }), { headers: { "content-type": "application/json" } }) });
  const body = { name: "Synthetic source", kind: "openai-compatible", executionTopology: "unknown", api: "openai-completions", baseUrl: "https://synthetic.invalid/v1", ...sourceExtra };
  const source = await sources.upsert({ ...body, models, credential: "synthetic-only-key" });
  const { sdk, state } = standInSdk();
  const adapters = [];
  const scanner = { peek: () => [], scan: async () => [], scanHarnessesAsync: async () => [], commandFor: async () => "synthetic-no-spawn",
    subscribe: () => () => {}, status: () => ({ scanning: false }), close: async () => {} };
  const relay = createRelay({ dataDir: path.join(dir, "data"), modelSources: sources, resolveEngines: () => [], harnessScanner: scanner, engineScanner: scanner,
    schedules: { timer: false }, artifactTimer: false, projectMenu: { timer: false }, integrationEnv: {}, skillRoots: [], mcpSources: [], libraryHome: path.join(dir, "home"),
    createCodex: () => { throw new Error("NO_NATIVE_PROCESS"); }, createGrok: () => { throw new Error("NO_NATIVE_PROCESS"); },
    createPi: (options) => { const adapter = new PiSdkAdapter({ ...options, sdkLoader: async () => sdk }); adapters.push(adapter); return adapter; },
    ...relayExtra });
  relay.patchSettings({ autoCollectArtifacts: false });
  t.after(async () => { await relay.close().catch(() => {}); await sources.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const project = path.join(dir, "project");
  fs.mkdirSync(project);
  const revision = () => sources.get(source.id).revision;
  return {
    dir, project, relay, sources, source, sdk: state, adapters, revision,
    create: (model, extra = {}) => relay.createSession({ project, engine: "pi", model, sourceConnectionId: source.id, ...extra }),
    edit: (nextModels, extra = {}) => sources.upsert({ ...body, ...extra, id: source.id, expectedRevision: revision(), models: nextModels }),
    /** What reached the model, in order. */
    prompts: () => state.calls.slice(),
    async settled(taskId) {
      const done = () => ["completed", "failed", "cancelled", "interrupted"].includes(relay.store.state.tasks[taskId].status);
      for (let i = 0; i < 500 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 5));
      return relay.store.state.tasks[taskId];
    },
  };
}

module.exports = { piFixture, standInSdk, levels };
