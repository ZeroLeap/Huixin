"use strict";

// Entirely synthetic: no real CLI, credentials, filesystem data or model calls.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRelay } = require("../lib/relay");
const { emptyState, migrateState, SETTINGS_DEFAULTS } = require("../lib/store");
const { GrokAcpAdapter } = require("../../probes/adapters/grok-acp");
const { OwnedProcessRegistry } = require("../../probes/lib/owned-process-tree");
const { JsonRpcStdioClient } = require("../../probes/lib/jsonrpc-stdio");

const FAKE_BIN = path.resolve("synthetic-native/agy.exe");

function makeRelayFixture(t, createGrok, extraOpts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-agy-speed-"));
  const projDir = path.join(dir, "proj");
  fs.mkdirSync(projDir, { recursive: true });
  const relay = createRelay({
    dataDir: dir,
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
    skillRoots: [],
    mcpSources: [],
    libraryHome: path.join(dir, "empty-home"),
    integrationEnv: {},
    nativeHistory: { home: path.join(dir, "empty-home"), roots: { codex: [], grok: [], claude: [], kimi: [], pi: [], kimi2: [], dsh: [] } },
    git: { run: async () => ({ ok: false, stderr: "synthetic" }) },
    resolveEngines: () => [],
    createGrok,
    ...extraOpts,
  });
  relay.store.state.settings.autoCollectArtifacts = false;
  relay.store.state.connections.antigravity = {
    id: "antigravity",
    protocol: "acp",
    command: FAKE_BIN,
    args: ["acp"],
    enabled: true,
  };
  t.after(async () => {
    await relay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { relay, dir, projDir };
}

test("Antigravity standby prewarm boots via read-only session/list and Turn 1 claims the hot adapter", async (t) => {
  let creates = 0, starts = 0, inits = 0, lists = 0, news = 0, closes = 0;
  let lastAdapter = null;
  const { relay, projDir } = makeRelayFixture(t, (opts) => {
    creates += 1;
    const adapter = {
      protocol: "acp",
      antigravityTransport: "native-acp",
      client: { closed: false, transportError: null },
      events: [],
      onEvent: opts.onEvent,
      onPermission: opts.onPermission,
      onModelMetadata: opts.onModelMetadata,
      preferredModel: opts.model || null,
      preferredEffort: opts.effort || null,
      initializeResult: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, list: {} } } },
      supportsSessionList() { return true; },
      async start() { starts += 1; },
      async initialize() { inits += 1; return this.initializeResult; },
      async sessionList(params) {
        lists += 1;
        this.events.push({ type: "rpc_in", method: "session/list", cwd: params.cwd });
        return { sessions: [] };
      },
      async sessionNew() {
        news += 1;
        this.sessionId = "agy-hot-1";
        return { sessionId: "agy-hot-1", models: { currentModelId: "gemini-4-neon-xhigh", availableModels: [{ modelId: "gemini-4-neon-xhigh" }] } };
      },
      isModelActive(m) { return m === "gemini-4-neon-xhigh"; },
      async setModel() {},
      async sessionPrompt() {
        this.onEvent({ type: "notification", method: "session/update", params: { sessionId: "agy-hot-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hot reply" } } } });
        return { stopReason: "end_turn", executionEnded: true, text: "hot reply" };
      },
      async close() { closes += 1; this.client.closed = true; return { exited: true, processExitConfirmed: true, cleanupVerified: true }; },
    };
    lastAdapter = adapter;
    return adapter;
  });

  const session = relay.createSession({ engine: "antigravity", project: projDir, executionMode: "full", model: "gemini-4-neon-xhigh" });
  const prewarm = await relay.prewarmRuntime({ engine: "antigravity", sessionId: session.id, cwd: projDir, executionMode: "full" });
  assert.equal(prewarm.status, "warming");
  // Wait for background prewarm to reach ready
  for (let i = 0; i < 50 && relay.standbyRuntimeStatus()?.state !== "ready"; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(relay.standbyRuntimeStatus()?.state, "ready");
  assert.equal(lists, 1);
  assert.equal(news, 0, "prewarm must be read-only and never create an orphan conversation");

  await relay.send(session.id, "hello hot antigravity", { executionMode: "full", model: "gemini-4-neon-xhigh" });
  assert.equal(session.messages.at(-1).text, "hot reply");
  assert.equal(creates, 1, "Turn 1 must reuse the prewarmed adapter without spawning a second process");
  assert.equal(starts, 1);
  assert.equal(inits, 1);
  assert.equal(lists, 1);
  assert.equal(news, 1);
  assert.equal(closes, 0);
  assert.equal(lastAdapter.events.some((e) => e.method === "session/list"), false, "prewarm events must be cleared on claim");
});

test("in-flight standby prewarm lets Turn 1 send session/new without waiting for session/list scan, and failed standby init falls back cleanly", async (t) => {
  // Part A: session/list is STILL running (never resolved yet), yet Turn 1 proceeds immediately after initialize
  let releaseList;
  let createsA = 0, sessionNewWhileListPending = false, listDone = false;
  const fxA = makeRelayFixture(t, (opts) => {
    createsA += 1;
    return {
      protocol: "acp",
      antigravityTransport: "native-acp",
      client: { closed: false, transportError: null },
      events: [],
      onEvent: opts.onEvent,
      initializeResult: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {} } } },
      supportsSessionList() { return true; },
      async start() {},
      async initialize() { return this.initializeResult; },
      async sessionList() { await new Promise((r) => { releaseList = r; }); listDone = true; return { sessions: [] }; },
      async sessionNew() {
        sessionNewWhileListPending = !listDone;
        this.sessionId = "agy-inflight-1";
        return { sessionId: "agy-inflight-1" };
      },
      async sessionPrompt() { return { stopReason: "end_turn", executionEnded: true, text: "joined inflight" }; },
      async close() { this.client.closed = true; return { exited: true, processExitConfirmed: true, cleanupVerified: true }; },
    };
  });
  const sA = fxA.relay.createSession({ engine: "antigravity", project: fxA.projDir, executionMode: "full" });
  await fxA.relay.prewarmRuntime({ engine: "antigravity", sessionId: sA.id, cwd: fxA.projDir, executionMode: "full" });
  for (let i = 0; i < 50 && !releaseList; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(releaseList, "session/list must be in flight");
  // Notice we do NOT resolve releaseList before awaiting relay.send!
  await fxA.relay.send(sA.id, "sent while session/list still scanning", { executionMode: "full" });
  assert.equal(createsA, 1, "Turn 1 must reuse the initialized standby instead of spawning another process");
  assert.equal(sessionNewWhileListPending, true, "session/new must NOT block waiting for slow session/list history scan");
  assert.equal(sA.messages.at(-1).text, "joined inflight");
  releaseList();

  // Part B: failed standby initialize falls back cleanly to cold boot
  let createsB = 0, closedFirst = false;
  let failFirstInit;
  const fxB = makeRelayFixture(t, (opts) => {
    createsB += 1;
    const idx = createsB;
    return {
      protocol: "acp",
      antigravityTransport: "native-acp",
      client: { closed: false, transportError: null },
      events: [],
      onEvent: opts.onEvent,
      initializeResult: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {} } } },
      supportsSessionList() { return true; },
      async start() {},
      async initialize() {
        if (idx === 1) {
          await new Promise((_, reject) => { failFirstInit = () => reject(new Error("transient init failure")); });
        }
        return this.initializeResult;
      },
      async sessionList() { return { sessions: [] }; },
      async sessionNew() { this.sessionId = "agy-fallback-" + idx; return { sessionId: this.sessionId }; },
      async sessionPrompt() { return { stopReason: "end_turn", executionEnded: true, text: "fallback ok " + idx }; },
      async close() { if (idx === 1) closedFirst = true; this.client.closed = true; return { exited: true, processExitConfirmed: true, cleanupVerified: true }; },
    };
  });
  const sB = fxB.relay.createSession({ engine: "antigravity", project: fxB.projDir, executionMode: "full" });
  await fxB.relay.prewarmRuntime({ engine: "antigravity", sessionId: sB.id, cwd: fxB.projDir, executionMode: "full" });
  for (let i = 0; i < 50 && !failFirstInit; i++) await new Promise((r) => setTimeout(r, 5));
  const sendB = fxB.relay.send(sB.id, "fallback turn", { executionMode: "full" });
  await new Promise((r) => setTimeout(r, 15));
  failFirstInit();
  await sendB;
  assert.equal(closedFirst, true, "failed standby must be closed before fallback");
  assert.equal(createsB, 2, "must fall back cleanly to a fresh adapter");
  assert.equal(sB.messages.at(-1).text, "fallback ok 2");
});

test("relay.stop during hung session/new aborts immediately and dispatches queued follow-up without sticking", async (t) => {
  let creates = 0, hungEntered;
  const enteredHung = new Promise((r) => { hungEntered = r; });
  const { relay, projDir } = makeRelayFixture(t, (opts) => {
    creates += 1;
    const idx = creates;
    const adapter = new GrokAcpAdapter({
      command: FAKE_BIN,
      args: ["acp"],
      cwd: opts.cwd,
      executionMode: opts.executionMode,
      model: opts.model,
      authPreference: "generic",
      fake: true,
      onEvent: opts.onEvent,
    });
    adapter.antigravityTransport = "native-acp";
    adapter.initialize = async () => {
      adapter.initializeResult = { protocolVersion: 1, agentCapabilities: { loadSession: true } };
      return adapter.initializeResult;
    };
    const origStart = adapter.start.bind(adapter);
    adapter.start = async () => {
      await origStart();
      if (idx === 1) {
        // First attempt hangs indefinitely on session/new until transport is closed by stop()
        const realReq = adapter.client.request.bind(adapter.client);
        adapter.client.request = (method, params, timeoutMs, reqOpts) => {
          if (method === "session/new") hungEntered();
          return realReq(method, params, timeoutMs, reqOpts);
        };
      } else {
        // Second attempt (queued task) succeeds promptly
        adapter.sessionNew = async () => { adapter.sessionId = "agy-after-stop-2"; return { sessionId: "agy-after-stop-2" }; };
        adapter.sessionPrompt = async () => ({ stopReason: "end_turn", executionEnded: true, text: "queued turn succeeded" });
      }
    };
    return adapter;
  });

  const session = relay.createSession({ engine: "antigravity", project: projDir, executionMode: "full" });
  const task1 = relay.enqueueTask({ sessionId: session.id, text: "first hung ?", engine: "antigravity", executionMode: "full" });
  await enteredHung;
  // User sends a second message while first is hung in 连接引擎中 -> enters 排队发送队列
  const task2 = relay.enqueueTask({ sessionId: session.id, text: "second queued ?", engine: "antigravity", executionMode: "full" });
  assert.equal(relay.getTask(task2.id).status, "queued");

  // User clicks Stop (or 插队) -> must abort hung session/new immediately instead of sticking for 15-90s
  const tStop = Date.now();
  const stopReceipt = await relay.stop(session.id);
  assert.equal(stopReceipt.confirmed, true);
  assert.equal(stopReceipt.phase, "initializing");

  for (let i = 0; i < 100; i++) {
    const t2 = relay.getTask(task2.id);
    if (t2 && ["completed", "failed", "interrupted"].includes(t2.status)) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(Date.now() - tStop < 2000, "stopping a hung handshake and running the queued turn must finish promptly");
  assert.equal(relay.getTask(task1.id).status, "interrupted");
  assert.equal(relay.getTask(task2.id).status, "completed");
  assert.equal(session.stopState, null);
  assert.equal(session.messages.at(-1).text, "queued turn succeeded");
});

test("warm ACP runtime switches model in-place without closing/restarting and skips redundant session/resume when confirmed inline", async (t) => {
  let creates = 0, closes = 0, setModels = [], sessionResumes = 0;
  const { relay, projDir } = makeRelayFixture(t, (opts) => {
    creates += 1;
    const adapter = new GrokAcpAdapter({
      command: FAKE_BIN,
      args: ["acp"],
      cwd: opts.cwd,
      executionMode: opts.executionMode,
      model: opts.model,
      effort: opts.effort,
      authPreference: "generic",
      fake: true,
      onEvent: opts.onEvent,
      onModelMetadata: opts.onModelMetadata,
    });
    adapter.antigravityTransport = "native-acp";
    const origClose = adapter.close.bind(adapter);
    adapter.close = async () => { closes += 1; return origClose(); };
    adapter.initialize = async () => {
      adapter.initializeResult = {
        protocolVersion: 1,
        agentInfo: { name: "Antigravity ACP Server", version: "1.5.22" },
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, list: {} } },
      };
      return adapter.initializeResult;
    };
    const origRequest = () => {
      const realRequest = adapter.client.request.bind(adapter.client);
      adapter.client.request = async (method, params, timeoutMs, reqOpts) => {
        if (method === "session/new") {
          return {
            sessionId: "agy-inplace-1",
            models: {
              currentModelId: "gemini-4-neon-high",
              availableModels: [
                { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
                { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
              ],
            },
            configOptions: [
              { id: "model", category: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] },
              { id: "thought_level", category: "thought_level", type: "select", currentValue: "high", options: [{ value: "high", name: "High" }, { value: "xhigh", name: "XHigh" }] },
            ],
          };
        }
        if (method === "session/set_model") {
          setModels.push(params.modelId);
          const thought = params.modelId.endsWith("-xhigh") ? "xhigh" : "high";
          const emitUpdate = () => adapter._onNotification("session/update", {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "config_option_update",
              configOptions: [
                { id: "model", category: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] },
                { id: "thought_level", category: "thought_level", type: "select", currentValue: thought, options: [{ value: "high", name: "High" }, { value: "xhigh", name: "XHigh" }] },
              ],
            },
          });
          // Simulate agy acp emitting config_option_update on the next stdout line right after `{}` reply
          if (setModels.length === 1) emitUpdate();
          else setTimeout(emitUpdate, 5);
          return {};
        }
        if (method === "session/resume" || method === "session/load") {
          sessionResumes += 1;
          return { sessionId: params.sessionId };
        }
        if (method === "session/prompt") {
          return { stopReason: "end_turn" };
        }
        return realRequest(method, params, timeoutMs, reqOpts);
      };
    };
    const origStart = adapter.start.bind(adapter);
    adapter.start = async () => { await origStart(); origRequest(); };
    return adapter;
  });

  const session = relay.createSession({ engine: "antigravity", project: projDir, executionMode: "full", model: "gemini-4-neon-high" });
  await relay.send(session.id, "turn 1 high", { executionMode: "full", model: "gemini-4-neon-high" });
  assert.equal(creates, 1);
  assert.equal(closes, 0);
  assert.deepEqual(setModels, [], "default active model should not issue redundant set_model");
  assert.equal(sessionResumes, 0);

  // Switch model to xhigh on the same warm runtime
  await relay.send(session.id, "turn 2 xhigh", { executionMode: "full", model: "gemini-4-neon-xhigh" });
  assert.equal(creates, 1, "model switch on warm ACP runtime must NOT kill and cold-boot agy acp");
  assert.equal(closes, 0);
  assert.deepEqual(setModels, ["gemini-4-neon-xhigh"]);
  assert.equal(sessionResumes, 0, "inline config_option_update confirmation must skip redundant session/resume readback");
  assert.equal(relay.runtimes.get(session.id).model, "gemini-4-neon-xhigh");
  assert.equal(relay.runtimes.get(session.id).adapter.isModelActive("gemini-4-neon-xhigh"), true);
  assert.equal(relay.runtimes.get(session.id).adapter.isModelActive("gemini-4-neon-high"), false);

  // Switch back to high in-place
  await relay.send(session.id, "turn 3 back to high", { executionMode: "full", model: "gemini-4-neon-high" });
  assert.equal(creates, 1);
  assert.equal(closes, 0);
  assert.deepEqual(setModels, ["gemini-4-neon-xhigh", "gemini-4-neon-high"]);
  assert.equal(sessionResumes, 0);
});

test("idle runtime policy defaults to 1800s/6, migrates legacy (60s,2) once, and respects explicit user choices", async (t) => {
  assert.equal(SETTINGS_DEFAULTS.idleRuntimeTtlMs, 1800000);
  assert.equal(SETTINGS_DEFAULTS.maxIdleRuntimes, 6);
  assert.equal(emptyState().settings.idleRuntimeTtlMs, 1800000);
  assert.equal(emptyState().settings.maxIdleRuntimes, 6);

  const migrated = migrateState({ version: 1, settings: { idleRuntimeTtlMs: 60000, maxIdleRuntimes: 2 } });
  assert.equal(migrated.settings.idleRuntimeTtlMs, 600000);
  assert.equal(migrated.settings.maxIdleRuntimes, 4);
  assert.equal(migrated.migrations.idleRuntimeDefaultV2, true);

  const userChosenOld = migrateState({ version: 1, migrations: { idleRuntimeDefaultV2: true }, settings: { idleRuntimeTtlMs: 60000, maxIdleRuntimes: 2 } });
  assert.equal(userChosenOld.settings.idleRuntimeTtlMs, 60000);
  assert.equal(userChosenOld.settings.maxIdleRuntimes, 2);

  const previous = migrateState({ version: 1, settings: { idleRuntimeTtlMs: 600000, maxIdleRuntimes: 4 } });
  assert.equal(previous.settings.idleRuntimeTtlMs, 600000);
  assert.equal(previous.settings.maxIdleRuntimes, 4);

  const disabled = migrateState({ version: 1, settings: { idleRuntimeTtlMs: 0, maxIdleRuntimes: 0 } });
  assert.equal(disabled.settings.idleRuntimeTtlMs, 0);
  assert.equal(disabled.settings.maxIdleRuntimes, 0);

  // Standby prewarm must respect idleRuntimeTtlMs=0 / maxIdleRuntimes=0 and close on config change or relay.close
  let creates = 0, closes = 0;
  const { relay, projDir } = makeRelayFixture(t, () => {
    creates += 1;
    return {
      protocol: "acp",
      antigravityTransport: "native-acp",
      client: { closed: false, transportError: null },
      events: [],
      initializeResult: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {} } } },
      supportsSessionList() { return true; },
      async start() {},
      async initialize() { return this.initializeResult; },
      async sessionList() { return { sessions: [] }; },
      async close() { closes += 1; this.client.closed = true; return { exited: true, processExitConfirmed: true, cleanupVerified: true }; },
    };
  });
  relay.patchSettings({ maxIdleRuntimes: 0 });
  const skipped = await relay.prewarmRuntime({ engine: "antigravity", cwd: projDir, executionMode: "full" });
  assert.equal(skipped.status, "skipped");
  assert.equal(creates, 0);

  relay.patchSettings({ maxIdleRuntimes: 4 });
  await relay.prewarmRuntime({ engine: "antigravity", cwd: projDir, executionMode: "full" });
  for (let i = 0; i < 50 && relay.standbyRuntimeStatus()?.state !== "ready"; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(creates, 1);
  relay.putConnection("antigravity", { name: "Antigravity", args: ["acp", "--disable-telemetry"] });
  for (let i = 0; i < 50 && closes === 0; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(closes, 1, "changing antigravity connection must invalidate and close standby adapter");
});

test("HTTP POST /api/runtimes/prewarm validates body, enforces same-origin, and starts standby prewarm", async (t) => {
  const http = require("node:http");
  const { createAppServer } = require("../lib/http");
  let lists = 0;
  const { relay, projDir } = makeRelayFixture(t, () => ({
    protocol: "acp",
    antigravityTransport: "native-acp",
    client: { closed: false, transportError: null },
    events: [],
    initializeResult: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {} } } },
    supportsSessionList() { return true; },
    async start() {},
    async initialize() { return this.initializeResult; },
    async sessionList() { lists += 1; return { sessions: [] }; },
    async close() { this.client.closed = true; return { exited: true, processExitConfirmed: true, cleanupVerified: true }; },
  }));
  const srv = createAppServer({ relay, publicDir: path.resolve(__dirname, "../../v05"), port: 0 });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => srv.close(resolve)));
  const port = srv.address().port;
  const post = (body, headers = {}) => new Promise((resolve, reject) => {
    const raw = Buffer.from(JSON.stringify(body));
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: "/api/runtimes/prewarm",
      method: "POST",
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: `http://127.0.0.1:${port}`,
        "Content-Type": "application/json",
        "Content-Length": raw.length,
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed = text;
        try { parsed = JSON.parse(text); } catch (_) {}
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on("error", reject);
    req.end(raw);
  });

  const crossOrigin = await post({ engine: "antigravity", cwd: projDir }, { Origin: "http://evil.example" });
  assert.equal(crossOrigin.status, 403);

  const badBody = await post({ engine: "antigravity", unknownField: 1 });
  assert.equal(badBody.status, 400);

  const ok = await post({ engine: "antigravity", cwd: projDir, executionMode: "full" });
  assert.equal(ok.status, 200);
  assert.ok(["warming", "ready"].includes(ok.body.status));
  for (let i = 0; i < 50 && lists === 0; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(lists, 1);
});

test("Windows teardown kills same-depth siblings in parallel and skips redundant snapshot when root already exited", async () => {
  const born = Date.now() - 100;
  let rows = [
    { pid: 100, ppid: 1, creationMs: born, rssBytes: 10, cpuMs: 1, name: "agy.exe" },
    { pid: 101, ppid: 100, creationMs: born + 1, rssBytes: 10, cpuMs: 1, name: "node.exe" },
    { pid: 102, ppid: 100, creationMs: born + 2, rssBytes: 10, cpuMs: 1, name: "helper.exe" },
    { pid: 103, ppid: 101, creationMs: born + 3, rssBytes: 10, cpuMs: 1, name: "grandchild.exe" },
  ];
  let inFlight = 0, maxInFlight = 0;
  const order = [];
  const registry = new OwnedProcessRegistry({
    supported: true,
    sampleProcesses: async () => rows,
    killIdentity: async (item) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      order.push(item.pid);
      await new Promise((r) => setTimeout(r, 20));
      rows = rows.filter((p) => p.pid !== item.pid);
      inFlight -= 1;
      return { status: "kill_requested" };
    },
  });
  const proc = { pid: 100, exitCode: null, signalCode: null };
  const tree = registry.track(proc, { startedAt: born });
  await tree.snapshot();
  proc.exitCode = 0;
  rows = rows.filter((p) => p.pid !== 100);
  const res = await tree.cleanup();
  assert.equal(res.observedReleased, true);
  assert.equal(order[0], 103, "deepest descendant must still be killed before its parent");
  assert.equal(maxInFlight, 2, "siblings at the same depth must be killed concurrently");

  // Already-exited root skips redundant pre-kill snapshot in JsonRpcStdioClient.close()
  let snapshots = 0, cleanups = 0;
  const client = new JsonRpcStdioClient({ command: "fake", fake: true });
  client.start();
  client.exitCode = 0;
  client.ownedProcessTree = {
    snapshot: async () => { snapshots += 1; return {}; },
    cleanup: async () => { cleanups += 1; return { supported: true, observedReleased: true }; },
  };
  await client.close();
  assert.equal(snapshots, 0, "already-exited root must skip redundant pre-kill snapshot");
  assert.equal(cleanups, 1);
});

test("proxy fingerprint change evicts stale standby and idle Antigravity runtimes", async (t) => {
  let proxyFp = "direct";
  let creates = 0, closes = 0;
  const { relay, projDir } = makeRelayFixture(t, (opts) => {
    creates += 1;
    const idx = creates;
    return {
      protocol: "acp",
      antigravityTransport: "native-acp",
      client: { closed: false, transportError: null },
      events: [],
      onEvent: opts.onEvent,
      initializeResult: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, list: {} } } },
      supportsSessionList() { return true; },
      async start() {},
      async initialize() { return this.initializeResult; },
      async sessionList() { return { sessions: [] }; },
      async sessionNew() { this.sessionId = "agy-proxy-1"; return { sessionId: this.sessionId, models: { currentModelId: "gemini-4-neon-high" } }; },
      async sessionLoad(p) { this.sessionId = p.sessionId; return { sessionId: p.sessionId, models: { currentModelId: "gemini-4-neon-high" } }; },
      async sessionPrompt() { return { stopReason: "end_turn", executionEnded: true, text: "reply-" + idx }; },
      async close() { closes += 1; this.client.closed = true; return { exited: true, processExitConfirmed: true, cleanupVerified: true }; },
    };
  }, { resolveProxyFingerprint: async () => proxyFp });

  const session = relay.createSession({ engine: "antigravity", project: projDir, executionMode: "full" });
  await relay.prewarmRuntime({ engine: "antigravity", sessionId: session.id, cwd: projDir, executionMode: "full" });
  for (let i = 0; i < 50 && relay.standbyRuntimeStatus()?.state !== "ready"; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(creates, 1);

  // User turns system proxy ON after prewarm ran without proxy -> standby must be evicted
  proxyFp = '["http://127.0.0.1:7890","http://127.0.0.1:7890","","localhost,127.0.0.1,::1"]';
  await relay.send(session.id, "turn 1 after proxy enabled", { executionMode: "full" });
  assert.equal(creates, 2, "must not reuse standby spawned before proxy changed");
  assert.equal(session.messages.at(-1).text, "reply-2");

  // Same proxy -> reuses warm runtime
  await relay.send(session.id, "turn 2 same proxy", { executionMode: "full" });
  assert.equal(creates, 2, "must reuse warm runtime when proxy is unchanged");

  // Proxy port changes -> idle runtime must be replaced
  proxyFp = '["http://127.0.0.1:7891","http://127.0.0.1:7891","","localhost,127.0.0.1,::1"]';
  await relay.send(session.id, "turn 3 after proxy port change", { executionMode: "full" });
  assert.equal(creates, 3, "must not reuse idle runtime after proxy changed");
  assert.equal(session.messages.at(-1).text, "reply-3");
  assert.ok(closes >= 2);
});

test("Antigravity silent executor failure (MODEL_PLACEHOLDER_*) becomes retryable failed turn and evicts broken runtime", async (t) => {
  let creates = 0, closes = 0;
  const { relay, projDir } = makeRelayFixture(t, (opts) => {
    creates += 1;
    const idx = creates;
    return {
      protocol: "acp",
      antigravityTransport: "native-acp",
      client: { closed: false, transportError: null },
      events: [],
      onEvent: opts.onEvent,
      initializeResult: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } },
      async start() {},
      async initialize() { return this.initializeResult; },
      async sessionNew() {
        this.sessionId = "agy-exec-1";
        return idx === 1
          ? { sessionId: this.sessionId }
          : { sessionId: this.sessionId, models: { currentModelId: "gemini-4-neon-high" } };
      },
      async sessionLoad(p) {
        this.sessionId = p.sessionId;
        return { sessionId: p.sessionId, models: { currentModelId: "gemini-4-neon-high" } };
      },
      async sessionPrompt() {
        if (idx === 1) {
          const text = "\n⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found\n";
          this.onEvent({ type: "notification", method: "session/update", params: { sessionId: this.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
          return { stopReason: "end_turn", executionEnded: true, text };
        }
        const text = "recovered after fresh boot";
        this.onEvent({ type: "notification", method: "session/update", params: { sessionId: this.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
        return { stopReason: "end_turn", executionEnded: true, text };
      },
      async close() { closes += 1; this.client.closed = true; return { exited: true, processExitConfirmed: true, cleanupVerified: true }; },
    };
  });

  const session = relay.createSession({ engine: "antigravity", project: projDir, executionMode: "full" });
  await relay.send(session.id, "why did it timeout", { executionMode: "full" });
  const failedMsg = session.messages.at(-1);
  assert.equal(failedMsg.status, "failed");
  assert.match(failedMsg.error, /MODEL_PLACEHOLDER_M535/);
  assert.equal(failedMsg.errorInfo?.retryable, true);
  assert.equal(failedMsg.executionEnded, true);
  assert.equal(closes, 1, "broken model-less Antigravity runtime must be evicted immediately");
  assert.equal(relay.runtimes.has(session.id), false);

  // Subsequent turn boots a fresh runtime and succeeds cleanly
  await relay.send(session.id, "继续", { executionMode: "full" });
  assert.equal(creates, 2);
  assert.equal(session.messages.at(-1).status, "completed");
  assert.equal(session.messages.at(-1).text, "recovered after fresh boot");
});

async function exerciseAgyHandshake(t, ...attempts) {
  const calls = [], budgets = [];
  const now = performance.now.bind(performance);
  let elapsed = 0;
  t.mock.method(performance, "now", () => now() + elapsed);
  const { relay, projDir } = makeRelayFixture(t, (opts) => {
    calls.push("create");
    const outcome = attempts.shift();
    if (!outcome) throw new Error("unexpected additional adapter");
    const adapter = new GrokAcpAdapter({
      command: FAKE_BIN, args: ["acp"], cwd: opts.cwd, authPreference: "generic", fake: true, onEvent: opts.onEvent,
    });
    adapter.antigravityTransport = outcome === "external" ? "external-acp" : "native-acp";
    const initialize = adapter.initialize.bind(adapter);
    adapter.initialize = async (ms) => {
      budgets.push(ms);
      if (outcome === "standby") {
        // Hold the standby until send has claimed it, independent of scheduler timing.
        await t.waitFor(() => assert.equal(relay.standbyRuntimeStatus(), null));
      }
      if (outcome === "unsupported") throw Object.assign(new Error("unsupported"), { code: "ACP_VERSION_UNSUPPORTED" });
      if (outcome !== "ready" && outcome !== "prompt-timeout") {
        // Consume the first budget on a virtual clock, but use the real JSON-RPC timeout path.
        if (budgets.length === 1) elapsed += 35_000;
        return initialize(5);
      }
      adapter.initializeResult = { protocolVersion: 1, agentCapabilities: {} };
      return adapter.initializeResult;
    };
    const close = adapter.close.bind(adapter);
    let unconfirmed = outcome === "unconfirmed";
    adapter.close = async () => {
      const receipt = await close();
      calls.push("close");
      if (!unconfirmed) return receipt;
      unconfirmed = false; // Allow fixture teardown to verify exit.
      return { closeRequested: true, exited: false, processExitConfirmed: false };
    };
    adapter.sessionNew = async () => {
      calls.push("new");
      adapter.sessionId = "synthetic-boot";
      return { sessionId: adapter.sessionId };
    };
    adapter.sessionPrompt = async () => {
      calls.push("prompt");
      if (outcome === "prompt-timeout") return adapter.client.request("session/prompt", {}, 5);
      return { stopReason: "end_turn", executionEnded: true, text: "ok" };
    };
    return adapter;
  });
  const session = relay.createSession({ engine: "antigravity", project: projDir, executionMode: "full" });
  if (attempts[0] === "standby") {
    const warm = await relay.prewarmRuntime({ engine: "antigravity", sessionId: session.id, executionMode: "full" });
    assert.equal(warm.status, "warming");
  }
  await relay.send(session.id, "继续", { executionMode: "full" });
  return { calls, budgets, message: session.messages.at(-1) };
}

test("Antigravity initialize timeout closes the old adapter before one reconnect and one prompt", async (t) => {
  const { calls, budgets, message } = await exerciseAgyHandshake(t, "timeout", "ready");
  assert.deepEqual(calls, ["create", "close", "create", "new", "prompt"]);
  assert.equal(budgets[0], 30_000);
  assert.ok(budgets[1] > 0 && budgets[1] <= 30_000);
  assert.equal(message.status, "completed");
});

for (const first of ["timeout", "standby"]) {
  test(`Antigravity initialize timeout from ${first === "standby" ? "claimed standby" : "cold start"} exhausts two attempts without delivery`, async (t) => {
    const { calls, budgets, message } = await exerciseAgyHandshake(t, first, "timeout");
    assert.deepEqual(calls, ["create", "close", "create", "close"]);
    assert.equal(budgets[0], 30_000);
    assert.ok(budgets[1] > 0 && budgets[1] <= 30_000);
    assert.equal(message.status, "failed");
    assert.equal(message.errorInfo.category, "timeout");
    assert.equal(message.deliveryState, "not_delivered");
    assert.equal(message.executionEnded, true);
  });
}

for (const outcome of ["external", "unsupported", "unconfirmed", "prompt-timeout"]) {
  test(`Antigravity initialize recovery never reconnects on ${outcome}`, async (t) => {
    const { calls, message } = await exerciseAgyHandshake(t, outcome, "ready");
    assert.deepEqual(calls.filter(name => name !== "close"), outcome === "prompt-timeout" ? ["create", "new", "prompt"] : ["create"]);
    assert.equal(message.status, "failed");
    assert.equal(message.deliveryState, outcome === "prompt-timeout" ? "unknown" : "not_delivered");
  });
}

test("Antigravity stop during reconnect never starts the late replacement", async t => {
  const creating = Promise.withResolvers(), release = Promise.withResolvers();
  const calls = [];
  let count = 0;
  const { relay, projDir } = makeRelayFixture(t, async () => {
    const id = ++count;
    if (id === 2) { creating.resolve(); await release.promise; }
    return {
      protocol: "acp", antigravityTransport: "native-acp",
      async start() { calls.push("start-" + id); },
      async initialize() { throw Object.assign(Error("initialize timed out"), { code: "REQUEST_TIMEOUT" }); },
      async close() { calls.push("close-" + id); return { exited: true, processExitConfirmed: true }; },
    };
  });
  const session = relay.createSession({ project: projDir, engine: "antigravity", executionMode: "full" });
  const turn = relay.send(session.id, "继续", { executionMode: "full" });
  await creating.promise;
  try { await relay.stop(session.id); } finally { release.resolve(); }
  await turn;
  assert.deepEqual(calls, ["start-1", "close-1", "close-2"]);
  assert.equal(session.messages.at(-1).status, "interrupted");
  assert.equal(relay.runtimes.has(session.id), false);
});

test("a claimed external Antigravity prewarm candidate cannot skip cold initialization", async t => {
  const release = Promise.withResolvers();
  const calls = [];
  let count = 0;
  const { relay, projDir } = makeRelayFixture(t, async () => {
    const id = ++count;
    if (id === 1) await release.promise;
    return {
      protocol: "acp", antigravityTransport: "external-acp",
      async start() { calls.push("start-" + id); },
      async initialize() { calls.push("init-" + id); },
      async sessionNew() { return { sessionId: "synthetic" }; },
      async sessionPrompt() { calls.push("prompt-" + id); return { stopReason: "end_turn", text: "ok", executionEnded: true }; },
      async close() { calls.push("close-" + id); return { exited: true, processExitConfirmed: true }; },
    };
  });
  const session = relay.createSession({ project: projDir, engine: "antigravity", executionMode: "full" });
  await relay.prewarmRuntime({ sessionId: session.id, executionMode: "full" });
  const turn = relay.send(session.id, "继续", { executionMode: "full" });
  try { await t.waitFor(() => assert.equal(relay.standbyRuntimeStatus(), null)); } finally { release.resolve(); }
  await turn;
  assert.deepEqual(calls, ["close-1", "start-2", "init-2", "prompt-2"]);
});
