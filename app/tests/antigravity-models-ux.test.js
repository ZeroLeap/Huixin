"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");
const { createModelsCache } = require("../lib/models-cache");
const { createEngineRegistry, isInteractiveAuthMethod } = require("../lib/engines");
const { createRelay } = require("../lib/relay");
const { usageFromNative } = require("../lib/turn-view");
const { GrokAcpAdapter } = require("../../probes/adapters/grok-acp");
const { spawn } = require("child_process");

test("account-scoped ACP engines (antigravity/claude/grok) return catalogScope=engine and share cache across projects without re-spawning", async (t) => {
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mh-agy-share-"));
  const projA = path.join(dataDir, "proj-a");
  const projB = path.join(dataDir, "proj-b");
  await fs.promises.mkdir(projA, { recursive: true });
  await fs.promises.mkdir(projB, { recursive: true });

  let spawns = 0;
  let binding = "bind-v1";
  const registry = createEngineRegistry({
    resolveEngines: () => [],
    getConnections: () => ({
      antigravity: { id: "antigravity", protocol: "acp", command: "synthetic-agy", args: ["acp"], enabled: true },
    }),
    harnessScanner: { peek: () => [{ id: "antigravity", found: true, command: "synthetic-agy", args: ["acp"] }] },
    createGrok() {
      spawns += 1;
      return {
        async start() {},
        async initialize() {},
        async sessionNew() {
          return {
            sessionId: "s-meta",
            models: {
              currentModelId: "gemini-4-neon",
              availableModels: [
                { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
                { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
                { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
                { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
              ],
            },
          };
        },
        async close() { return { exited: true, processExitConfirmed: true }; },
      };
    },
  });

  const cache = createModelsCache({
    dataDir,
    getBindingVersion: () => binding,
    getDiscoveryState: (id) => registry.modelDiscoveryState(id),
    readModels: (id, opts) => registry.models(id, opts),
  });
  t.after(async () => {
    await cache.close();
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  });

  // First project triggers live discovery once (4 variants + currentModelId base stub = 5 raw models)
  const first = await cache.discover("antigravity", { project: projA });
  assert.equal(spawns, 1);
  assert.equal(first.catalogScope, "engine");
  assert.equal(first.models.length, 5);

  // Second project reuses the verified cross-project cache immediately with ZERO new spawns
  const second = await cache.discover("antigravity", { project: projB });
  assert.equal(spawns, 1, "switching projects must not cold-spawn agy acp again");
  assert.equal(second.cached, true);
  assert.equal(second.models.length, 5);

  // Passive get on third project also hits immediately
  const third = await cache.get("antigravity", { project: path.join(dataDir, "proj-c") });
  assert.equal(spawns, 1);
  assert.equal(third.cached, true);
  assert.equal(third.models.length, 5);

  // Changing connection binding safely invalidates the shared cache
  binding = "bind-v2";
  const afterBindChange = await cache.discover("antigravity", { project: projB });
  assert.equal(spawns, 2, "binding change invalidates old ACP cache");
  assert.equal(afterBindChange.models.length, 5);
});

test("v05 groupModelVariants folds flat Antigravity effort variants in canonical order while preserving raw modelIds", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "..", "v05", "js", "model.js"), "utf8");
  const win = { MH: { api: {}, on: () => {}, emit: () => {}, state: {} }, addEventListener: () => {} };
  const doc = { addEventListener: () => {}, hidden: false };
  const ctx = vm.createContext({
    window: win, document: doc, MH: win.MH, localStorage: { getItem: () => null, setItem: () => {} },
    location: { hash: "" }, console, setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Map, Set, Array, Object, String, Number, Boolean, RegExp, JSON, Math, Promise,
    URLSearchParams, encodeURIComponent, decodeURIComponent, isFinite,
  });
  vm.runInContext(src, ctx);
  const { groupModelVariants, findModelVariantGroup, effortLabel } = win.MH;

  const flat = [
    { id: "opaque-neon-high", name: "Gemini 4 Neon (High)" },
    { id: "opaque-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
    { id: "opaque-neon-medium", name: "Gemini 4 Neon (Medium)" },
    { id: "opaque-neon-low", name: "Gemini 4 Neon (Low)" },
    { id: "gemini-4-neon", name: "gemini-4-neon" }, // currentModelId stub auto-added by ACP state
    { id: "opaque-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
    { id: "opaque-carbon-high", name: "Gemini 4 Carbon (High)" },
    { id: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
    { id: "codex-5.3", name: "GPT-5.3 Codex", supportedEfforts: [{ id: "low" }, { id: "high" }], efforts: ["low", "high"] },
  ];

  const grouped = groupModelVariants(flat);
  assert.equal(grouped.length, 4, "2 multi-variant families + 2 single items");
  assert.equal(grouped[0].isGroup, true);
  assert.equal(grouped[0].baseName, "Gemini 4 Neon");
  assert.deepEqual(
    JSON.parse(JSON.stringify(grouped[0].variants.map((v) => [v.effortKey, v.effortEn, v.model.id]))),
    [
      ["low", "Low", "opaque-neon-low"],
      ["medium", "Medium", "opaque-neon-medium"],
      ["high", "High", "opaque-neon-high"],
      ["xhigh", "Extra High", "opaque-neon-xhigh"],
    ],
    "sorted Low -> Medium -> High -> Extra High with exact raw native modelIds"
  );
  assert.equal(grouped[1].isGroup, true);
  assert.equal(grouped[1].baseName, "Gemini 4 Carbon");
  assert.equal(grouped[2].isGroup, false, "single variant GPT-OSS 120B (Medium) stays flat");
  assert.equal(grouped[2].model.id, "gpt-oss-120b-medium");
  assert.equal(grouped[3].isGroup, false, "models with native supportedEfforts stay untouched");

  const hitExact = findModelVariantGroup(flat, "opaque-neon-xhigh");
  assert.equal(hitExact.baseName, "Gemini 4 Neon");
  assert.equal(hitExact.effortKey, "xhigh");
  assert.equal(effortLabel(hitExact.effortKey), "极高");

  const hitDefaultSlug = findModelVariantGroup(flat, "gemini-4-neon");
  assert.equal(hitDefaultSlug.baseName, "Gemini 4 Neon");
  assert.equal(hitDefaultSlug.variant, null);
  assert.equal(hitDefaultSlug.group.variants.length, 4);
});

test("isInteractiveAuthMethod recognizes oauth-personal / oauth-business and relay skips interactive authenticate", async (t) => {
  assert.equal(isInteractiveAuthMethod("oauth-personal"), true);
  assert.equal(isInteractiveAuthMethod("oauth-business"), true);
  assert.equal(isInteractiveAuthMethod("oauth_device"), true);
  assert.equal(isInteractiveAuthMethod("cached_token"), false);

  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mh-agy-auth-"));
  const proj = path.join(dataDir, "proj");
  await fs.promises.mkdir(proj, { recursive: true });
  let authCalls = 0;
  let setModelCalls = 0;
  let sawRunningBeforePromptFinish = false;

  const relay = createRelay({
    dataDir,
    resolveEngines: () => [],
    createGrok(opts) {
      const adapter = new GrokAcpAdapter({
        command: "synthetic-agy",
        args: ["acp"],
        cwd: opts.cwd,
        executionMode: opts.executionMode,
        model: opts.model,
        effort: opts.effort,
        authPreference: "generic",
        fake: true,
        onEvent: opts.onEvent,
      });
      adapter.antigravityTransport = "native-acp";
      adapter.initialize = async () => {
        adapter.initializeResult = {
          protocolVersion: 1,
          agentInfo: { name: "Antigravity ACP Server", version: "1.5.14" },
          agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
          authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
        };
        return adapter.initializeResult;
      };
      adapter.authenticate = async () => {
        authCalls += 1;
        throw new Error("should not call interactive oauth-personal authenticate");
      };
      adapter.sessionNew = async () => {
        adapter.sessionId = "native-s1";
        adapter._captureSessionModelState({
          sessionId: "native-s1",
          models: {
            currentModelId: "gemini-4-neon-xhigh",
            availableModels: [
              { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
              { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
            ],
          },
          configOptions: [
            { id: "model", category: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] },
            { id: "thought_level", category: "thought_level", type: "select", currentValue: "xhigh", options: [{ value: "high", name: "High" }, { value: "xhigh", name: "XHigh" }] },
          ],
        }, "session/new");
        return { sessionId: "native-s1" };
      };
      const origSetModel = adapter.setModel.bind(adapter);
      adapter.setModel = async (p) => {
        setModelCalls += 1;
        return origSetModel(p);
      };
      adapter.sessionPrompt = async () => {
        // Verify UI emission happened BEFORE prompt finished (phase flipped from preparing -> running)
        const s = relay.getSession(session.id);
        const agent = s.messages.find((m) => m.role === "agent");
        const task = agent && agent.taskId ? relay.getTask(agent.taskId) : null;
        if (agent && agent.nativeRun && task && task.executionPhase === "running") {
          sawRunningBeforePromptFinish = true;
        }
        if (relay._testPromptStarted) relay._testPromptStarted();
        return { stopReason: "end_turn", executionEnded: true, text: "你好", streamed: true, events: [], permissions: [], failed: false };
      };
      return adapter;
    },
  });
  t.after(async () => {
    await relay.close();
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  });
  let releasePrompt;
  const promptStarted = new Promise((resolve) => {
    relay._testPromptStarted = resolve;
  });
  relay.store.state.connections.antigravity = { id: "antigravity", name: "反重力", protocol: "acp", command: "synthetic-agy", args: ["acp"], enabled: true };
  const session = relay.createSession({ project: proj, engine: "antigravity", executionMode: "full", model: "gemini-4-neon-xhigh" });
  const events = [];
  const fakeRes = {
    writableEnded: false,
    writableLength: 0,
    write(chunk) {
      const s = String(chunk || "");
      if (s.includes('"nativeRun"') && s.includes('"streaming"')) events.push("running_emitted");
      return true;
    },
    on() {},
  };
  const off = relay.subscribe(session.id, fakeRes);
  t.after(off);

  const task = relay.enqueueTask({
    sessionId: session.id,
    text: "你好",
    engine: "antigravity",
    model: "gemini-4-neon-xhigh",
    executionMode: "full",
  });
  await promptStarted;
  // Wait for task settlement
  for (let i = 0; i < 100; i++) {
    const cur = relay.getTask(task.id);
    if (cur && ["completed", "failed", "interrupted"].includes(cur.status)) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(authCalls, 0, "interactive oauth-personal must not trigger hanging authenticate RPC");
  assert.equal(setModelCalls, 0, "already-active model from session/new must not send redundant setModel RPC");
  assert.equal(sawRunningBeforePromptFinish, true, "task executionPhase must flip to running before sessionPrompt finishes");
  assert.ok(events.includes("running_emitted"), "session event with nativeRun must be emitted before sessionPrompt completes");
  assert.equal(relay.getTask(task.id).status, "completed");
});

test("legacy agy-acp-shim supports session/set_model and reflects requested model in session/new", async (t) => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mh-agy-shim-"));
  const fakeBin = path.join(tmp, process.platform === "win32" ? "fake-agy.cmd" : "fake-agy.sh");
  const script = process.platform === "win32"
    ? "@echo off\r\necho gemini-4-neon-high\tGemini 4 Neon (High)\r\necho gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\r\n"
    : "#!/bin/sh\nprintf 'gemini-4-neon-high\\tGemini 4 Neon (High)\\ngemini-4-neon-xhigh\\tGemini 4 Neon (XHigh)\\n'\n";
  await fs.promises.writeFile(fakeBin, script, "utf8");
  if (process.platform !== "win32") await fs.promises.chmod(fakeBin, 0o755);

  const shimPath = path.join(__dirname, "..", "lib", "agy-acp-shim.js");
  const child = spawn(process.execPath, [shimPath], {
    env: { ...process.env, AGY_BIN: fakeBin },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  t.after(async () => {
    try { child.kill(); } catch (_) {}
    await fs.promises.rm(tmp, { recursive: true, force: true });
  });

  const pending = new Map();
  let buf = "";
  child.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const wait = pending.get(msg.id);
      if (wait) { pending.delete(msg.id); wait(msg); }
    }
  });
  let rpcId = 0;
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = ++rpcId;
    const timer = setTimeout(() => reject(new Error("timeout waiting for " + method)), 8000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });

  const init = await call("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } } });
  assert.equal(init.result.protocolVersion, 1);

  const created = await call("session/new", { cwd: tmp, model: "gemini-4-neon-xhigh" });
  assert.ok(created.result.sessionId);
  assert.equal(created.result.models.currentModelId, "gemini-4-neon-xhigh");

  const switched = await call("session/set_model", { sessionId: created.result.sessionId, modelId: "gemini-4-neon-high" });
  assert.equal(switched.error, undefined, "session/set_model must not return Method not found");
  assert.equal(switched.result.models.currentModelId, "gemini-4-neon-high");

  const bad = await call("session/set_model", { sessionId: created.result.sessionId, modelId: "nonexistent-model" });
  assert.equal(bad.error.code, -32602);
});

test("legacy agy-acp-shim skips slow models CLI on real session/new and forwards usage + thoughts", async (t) => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mh-agy-shim-fast-"));
  const modelsFlag = path.join(tmp, "models-called.txt");
  const fakeJs = path.join(tmp, "fake-agy.js");
  await fs.promises.writeFile(fakeJs, `
const fs = require("fs");
if (process.argv[2] === "models") {
  fs.writeFileSync(${JSON.stringify(modelsFlag)}, "called");
  console.log("gemini-4-neon-high\\tGemini 4 Neon (High)");
  process.exit(0);
}
console.log(JSON.stringify({ event: "step_update", conversation_id: "conv_1", step_update: { step_type: "agent_thought", text_delta: "思考一下" } }));
console.log(JSON.stringify({ event: "step_update", conversation_id: "conv_1", step_update: { step_type: "agent_response", text_delta: "你好！" } }));
console.log(JSON.stringify({ event: "result", conversation_id: "conv_1", result: { status: "SUCCESS", response: "你好！", usage: { inputTokens: 120, outputTokens: 35, totalTokens: 155, cachedReadTokens: 40, thoughtTokens: 20 } } }));
`, "utf8");
  const fakeBin = path.join(tmp, process.platform === "win32" ? "fake-agy-prompt.cmd" : "fake-agy-prompt.sh");
  const script = process.platform === "win32"
    ? `@echo off\r\n"${process.execPath}" "${fakeJs}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${fakeJs}" "$@"\n`;
  await fs.promises.writeFile(fakeBin, script, "utf8");
  if (process.platform !== "win32") await fs.promises.chmod(fakeBin, 0o755);

  const shimPath = path.join(__dirname, "..", "lib", "agy-acp-shim.js");
  const child = spawn(process.execPath, [shimPath], {
    env: { ...process.env, AGY_BIN: fakeBin },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  t.after(async () => {
    try { child.kill(); } catch (_) {}
    await fs.promises.rm(tmp, { recursive: true, force: true });
  });

  const pending = new Map();
  const notifications = [];
  let buf = "";
  child.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id != null && pending.has(msg.id)) {
        const wait = pending.get(msg.id);
        pending.delete(msg.id);
        wait(msg);
      } else {
        notifications.push(msg);
      }
    }
  });
  let rpcId = 0;
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = ++rpcId;
    const timer = setTimeout(() => reject(new Error("timeout waiting for " + method)), 8000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });

  await call("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } } });
  const created = await call("session/new", { cwd: tmp, model: "gemini-4-neon-xhigh" });
  assert.equal(fs.existsSync(modelsFlag), false, "real session/new with explicit model must not block running agy models");
  assert.equal(created.result.models.currentModelId, "gemini-4-neon-xhigh");

  const prompt = await call("session/prompt", { sessionId: created.result.sessionId, prompt: [{ type: "text", text: "你好" }] });
  assert.equal(prompt.result.stopReason, "end_turn");
  assert.equal(prompt.result.usage.totalTokens, 155);
  assert.ok(notifications.some((n) => n.params && n.params.update && n.params.update.sessionUpdate === "agent_thought_chunk"));

  const extracted = usageFromNative({ result: prompt.result }, [], { engine: "antigravity", protocol: "acp", nativeId: created.result.sessionId });
  assert.equal(extracted.inputTokens, 120);
  assert.equal(extracted.outputTokens, 35);
  assert.equal(extracted.totalTokens, 155);
  assert.equal(extracted.cachedInputTokens, 40);
  assert.equal(extracted.reasoningOutputTokens, 20);
});

test("usageFromNative extracts Antigravity ACP PromptResponse and _meta usage and agent-view renders am-info visibly", () => {
  const scope = { engine: "antigravity", protocol: "acp", nativeId: "s-agy-1" };
  const fromResult = usageFromNative({
    result: { stopReason: "end_turn", usage: { inputTokens: 800, outputTokens: 200, totalTokens: 1000, cachedReadTokens: 300, thoughtTokens: 120 } },
  }, [], scope);
  assert.equal(fromResult.totalTokens, 1000);
  assert.equal(fromResult.cachedInputTokens, 300);
  assert.equal(fromResult.reasoningOutputTokens, 120);

  const fromMeta = usageFromNative({
    result: { stopReason: "end_turn", _meta: { usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 150, totalTokenCount: 650, thoughtsTokenCount: 80 } } },
  }, [], scope);
  assert.equal(fromMeta.inputTokens, 500);
  assert.equal(fromMeta.outputTokens, 150);
  assert.equal(fromMeta.totalTokens, 650);
  assert.equal(fromMeta.reasoningOutputTokens, 80);

  const agentViewSrc = fs.readFileSync(path.join(__dirname, "..", "..", "v05", "js", "agent-view.js"), "utf8");
  assert.equal(agentViewSrc.includes('class="am-info sr-only"'), false, "message footer metadata and token count must not be hidden via sr-only");
  assert.equal(agentViewSrc.includes('class="am-info"'), true);
});

test("models-cache promotes legacy bound Antigravity disk cache entries to catalogScope=engine on load", async (t) => {
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mh-agy-legacy-cache-"));
  const projA = path.join(dataDir, "proj-a");
  const projB = path.join(dataDir, "proj-b");
  await fs.promises.mkdir(path.join(dataDir, "cache"), { recursive: true });
  await fs.promises.mkdir(projA, { recursive: true });
  await fs.promises.mkdir(projB, { recursive: true });
  await fs.promises.writeFile(path.join(dataDir, "cache", "models.json"), JSON.stringify({
    version: 1,
    entries: [{
      engineId: "antigravity",
      project: projA,
      fetchedAt: new Date().toISOString(),
      bindingVersion: "agy-bind-1",
      data: {
        engineId: "antigravity",
        id: "antigravity",
        protocol: "acp",
        models: [{ id: "gemini-4-neon-high", model: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }],
        currentModel: "gemini-4-neon-high",
        catalogSource: "acp-session-model-state",
        catalogScope: "project",
        catalogOnly: true,
        authValidated: false,
      },
    }],
  }), "utf8");

  let liveReads = 0;
  const cache = createModelsCache({
    dataDir,
    getBindingVersion: () => "agy-bind-1",
    readModels: async () => { liveReads += 1; return { engineId: "antigravity", models: [], error: null }; },
  });
  t.after(async () => {
    await cache.close();
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  });

  const hit = await cache.get("antigravity", { project: projB });
  assert.equal(liveReads, 0, "legacy bound disk entry should immediately serve other projects without re-fetching");
  assert.equal(hit.cached, true);
  assert.equal(hit.models.length, 1);
  assert.equal(hit.models[0].id, "gemini-4-neon-high");
});
