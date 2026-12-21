"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createModelSources, createMemoryVault } = require("../lib/model-sources");
const { migrateState } = require("../lib/store");
const { DshAcpAdapter } = require("../../probes/adapters/dsh-acp");
const { tmpDir, waitUntil } = require("./helpers");

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
  "base64",
);

function makeIsolatedRelayOpts(dir, overrides = {}) {
  const home = path.join(dir, "empty-home");
  fs.mkdirSync(home, { recursive: true });
  return {
    dataDir: path.join(dir, "data"),
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
    libraryHome: home,
    skillRoots: [],
    mcpSources: [],
    integrationEnv: {},
    resolveEngines: () => [
      { id: "codex", name: "Codex", found: true },
      { id: "grok", name: "Grok", found: true },
      { id: "dsh", name: "DSH", found: true },
    ],
    harnessScanner: {
      peek: () => [],
      scanHarnessesAsync: async () => [],
      subscribe: () => () => {},
      status: () => ({ scanning: false }),
      readLocalAuthAsync: async () => ({ status: "unknown" }),
      async close() {},
    },
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    managedBrowserOptions: { profileRoot: path.join(dir, "browser-profile") },
    git: { run: async () => ({ ok: false, stderr: "synthetic" }) },
    ...overrides,
  };
}

test("Audit #1 & #5: Cross-conversation quota cycle (limits=2) gives one parent an explicit exit path so the remaining parent and 3rd conversation finish; subagent on Source B is not blocked by parent Source A limit=1", async (t) => {
  const dir = tmpDir("audit-quota-cycle");
  const project = path.join(dir, "proj");
  fs.mkdirSync(project, { recursive: true });

  const sources = createModelSources({ dataDir: path.join(dir, "sources"), vault: createMemoryVault() });
  const sourceA = await sources.upsert({
    name: "Source A",
    kind: "openai-compatible",
    executionTopology: "unknown",
    api: "openai-completions",
    baseUrl: "https://source-a.invalid/v1",
    credential: "sk-a",
    models: [{ id: "pi-main", name: "Pi Main", input: ["text"], reasoning: { mode: "disabled" } }],
  });
  const sourceB = await sources.upsert({
    name: "Source B",
    kind: "openai-compatible",
    executionTopology: "unknown",
    api: "openai-completions",
    baseUrl: "https://source-b.invalid/v1",
    credential: "sk-b",
    models: [{ id: "pi-fast", name: "Pi Fast", input: ["text"], reasoning: { mode: "disabled" } }],
  });

  let seq = 0;
  let bothParentsStarted = null;
  let startedParents = 0;
  const bothReady = new Promise((resolve) => { bothParentsStarted = resolve; });

  const relay = createRelay(makeIsolatedRelayOpts(dir, {
    modelSources: sources,
    createPi: (opts) => {
      const myNativeId = opts.nativeId || `pi_nat_${++seq}`;
      const adapter = {
        capabilities: { image: false, contextEvidenceRead: true },
        model: { id: opts.model },
        currentModel: opts.model,
        currentEffort: null,
        async start() {},
        async initialize() {},
        async sessionNew() { return { sessionId: myNativeId }; },
        async sessionLoad(p) { return { sessionId: p.sessionId }; },
        async setEffort() {},
        setExecutionMode() {},
        async close() {},
        async sessionPrompt(input) {
          const turnId = `turn_${++seq}`;
          opts.onEvent({
            type: "notification",
            method: "pi/event",
            params: { sessionId: myNativeId, turnId, normalized: { kind: "turn_started" } },
          });
          const ownText = String(input.text).split(/\n\n/).at(-1).trim();
          if (ownText.includes("DELEGATE_SAME_SOURCE")) {
            startedParents += 1;
            if (startedParents >= 2) bothParentsStarted();
            await bothReady;
            try {
              const res = await opts.managedTools.delegateTasks(
                { nativeSessionId: myNativeId, turnId, toolCallId: `tc_${turnId}` },
                { tasks: [{ title: "child-work", instruction: "CHILD_TASK_RUN" }] },
              );
              return { status: "completed", text: `delegated:${res.children[0]?.text || "ok"}` };
            } catch (err) {
              if (err?.code === "MANAGED_RESOURCE_DEADLOCK") {
                return { status: "completed", text: `fallback_self:${err.code}` };
              }
              throw err;
            }
          }
          if (ownText.includes("DELEGATE_CROSS_SOURCE_ROLE")) {
            const res = await opts.managedTools.delegateTasks(
              { nativeSessionId: myNativeId, turnId, toolCallId: `tc_cross_${turnId}` },
              { tasks: [{ title: "explore-b", instruction: "CHILD_ON_SOURCE_B", role: "explore" }] },
            );
            return { status: "completed", text: `cross_source:${res.children[0]?.model}:${res.children[0]?.text}` };
          }
          return { status: "completed", text: `done:${opts.model}:${ownText.slice(0, 24)}` };
        },
      };
      return adapter;
    },
  }));
  t.after(async () => {
    await relay.close().catch(() => {});
    await sources.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Set global=2, engine=2, sourceA=2
  relay.patchSettings({
    autoCollectArtifacts: false,
    maxConcurrentTasks: 2,
    maxConcurrentPerEngine: 2,
    engineConcurrencyLimits: { pi: 2 },
    sourceConcurrencyLimits: { [sourceA.id]: 2 },
  });

  const p1 = relay.createSession({ project, engine: "pi", sourceConnectionId: sourceA.id, sourceConnectionRevision: sourceA.revision, model: "pi-main", executionMode: "project" });
  const p2 = relay.createSession({ project, engine: "pi", sourceConnectionId: sourceA.id, sourceConnectionRevision: sourceA.revision, model: "pi-main", executionMode: "project" });
  const r3 = relay.createSession({ project, engine: "pi", sourceConnectionId: sourceA.id, sourceConnectionRevision: sourceA.revision, model: "pi-main", executionMode: "project" });

  const t1 = relay.enqueueTask({ sessionId: p1.id, engine: "pi", sourceConnectionId: sourceA.id, sourceConnectionRevision: sourceA.revision, model: "pi-main", executionMode: "project", text: "DELEGATE_SAME_SOURCE_1" });
  const t2 = relay.enqueueTask({ sessionId: p2.id, engine: "pi", sourceConnectionId: sourceA.id, sourceConnectionRevision: sourceA.revision, model: "pi-main", executionMode: "project", text: "DELEGATE_SAME_SOURCE_2" });
  const t3 = relay.enqueueTask({ sessionId: r3.id, engine: "pi", sourceConnectionId: sourceA.id, sourceConnectionRevision: sourceA.revision, model: "pi-main", executionMode: "project", text: "ORDINARY_PEER_3" });

  await waitUntil(() => (
    relay.getTask(t1.id).status === "completed"
    && relay.getTask(t2.id).status === "completed"
    && relay.getTask(t3.id).status === "completed"
  ), 5000);

  const replies = [
    relay.getSession(p1.id).messages.at(-1).text,
    relay.getSession(p2.id).messages.at(-1).text,
  ];
  assert.equal(replies.some(r => r.startsWith("fallback_self:MANAGED_RESOURCE_DEADLOCK")), true, "one deadlocked parent took explicit deadlock exit");
  assert.equal(replies.some(r => r.startsWith("delegated:done:pi-main:")), true, "remaining parent completed its delegated child once slot freed");
  assert.match(relay.getSession(r3.id).messages.at(-1).text, /^done:pi-main:ORDINARY_PEER_3/);

  // #5: Parent on Source A with sourceLimit=1 delegates role='explore' configured on Source B -> succeeds without false deadlock!
  relay.patchSettings({
    maxConcurrentTasks: 2,
    maxConcurrentPerEngine: 2,
    sourceConcurrencyLimits: { [sourceA.id]: 1, [sourceB.id]: 1 },
    agentDefaults: {
      pi: {
        subagentRoles: {
          explore: {
            sourceConnectionId: sourceB.id,
            sourceConnectionRevision: sourceB.revision,
            model: "pi-fast",
          },
        },
      },
    },
  });
  const pCross = relay.createSession({ project, engine: "pi", sourceConnectionId: sourceA.id, sourceConnectionRevision: sourceA.revision, model: "pi-main", executionMode: "read-only" });
  const tCross = relay.enqueueTask({ sessionId: pCross.id, engine: "pi", sourceConnectionId: sourceA.id, sourceConnectionRevision: sourceA.revision, model: "pi-main", executionMode: "read-only", text: "DELEGATE_CROSS_SOURCE_ROLE" });
  await waitUntil(() => relay.getTask(tCross.id).status === "completed", 4000);
  assert.match(relay.getSession(pCross.id).messages.at(-1).text, /^cross_source:pi-fast:done:pi-fast:/);
});

test("Audit #2, #3 & #4: DSH disconnected confirmExecutionEnded releases single slot; stuck unrelated idle reap does not block new session startup; failed send preparation wakes queued task", async (t) => {
  const dir = tmpDir("audit-dsh-reap-prep");
  const project = path.join(dir, "proj");
  fs.mkdirSync(project, { recursive: true });

  let dshAdapter = null;
  let hangIdleClose = false;
  let releaseIdleClose = null;
  let failCodexInitOnce = false;
  let releaseCodexInitFailure = null;
  let codexCount = 0;

  const relay = createRelay(makeIsolatedRelayOpts(dir, {
    runtimeSweepMs: 60000,
    createGrok: (opts) => {
      const a = new DshAcpAdapter({ fake: true, cwd: opts.cwd, onEvent: opts.onEvent });
      dshAdapter = a;
      a.initialize = async () => {
        a.initializeResult = { protocolVersion: 1, authMethods: [], agentCapabilities: { sessionCapabilities: { resume: {}, list: {}, close: {} } } };
        return a.initializeResult;
      };
      a.sessionNew = async () => {
        a.sessionId = "dsh-live-1";
        a.activeSessions.add("dsh-live-1");
        return { sessionId: "dsh-live-1", configOptions: [] };
      };
      a.sessionPrompt = async () => {
        // Simulate process crash mid-turn: return unknown executionEnded (like ACP disconnect)
        a.client.closed = true;
        a.client.exitSignal = "SIGKILL";
        return {
          failed: true,
          waitError: "DSH transport disconnected",
          executionEnded: null,
          errorInfo: { category: "transport", executionEnded: null },
        };
      };
      const origClose = a.close.bind(a);
      a.close = () => {
        if (hangIdleClose) {
          return new Promise((resolve) => {
            releaseIdleClose = async () => resolve(await origClose());
          });
        }
        return origClose();
      };
      return a;
    },
    createCodex: (opts) => ({
      async start() {
        if (failCodexInitOnce) {
          failCodexInitOnce = false;
          await new Promise((resolve) => { releaseCodexInitFailure = resolve; });
          throw new Error("synthetic preparation failure");
        }
      },
      async initialize() {},
      async close() { return { closeRequested: true, exited: true, processExitConfirmed: true }; },
      async threadStart() { return { thread: { id: `codex_t_${++codexCount}` } }; },
      async threadResume(p) { return { thread: { id: p.threadId } }; },
      async runTurn(p) {
        const turnId = `turn_${++codexCount}`;
        opts.onEvent({ type: "notification", method: "turn/started", params: { threadId: p.threadId, turn: { id: turnId, status: "inProgress" } } });
        opts.onEvent({ type: "notification", method: "turn/completed", params: { threadId: p.threadId, turn: { id: turnId, status: "completed" } } });
        return { status: "completed", completed: { id: turnId, status: "completed" }, text: `codex_ok:${p.text}`, turnId, executionEnded: true };
      },
    }),
  }));
  t.after(async () => {
    hangIdleClose = false;
    releaseIdleClose?.();
    releaseCodexInitFailure?.();
    await relay.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  });

  relay.store.state.connections.dsh = { id: "dsh", name: "DSH", protocol: "acp", enabled: true };
  relay.patchSettings({ autoCollectArtifacts: false, maxConcurrentTasks: 1, maxConcurrentPerEngine: 1, idleRuntimeTtlMs: 0, maxIdleRuntimes: 0 });

  // #2: DSH disconnects after session/new -> session is unconfirmed -> confirmExecutionEnded releases single slot!
  const sDsh = relay.createSession({ project, engine: "dsh", executionMode: "native" });
  await relay.send(sDsh.id, "run dsh");
  assert.equal(relay.getSession(sDsh.id).stopState, "unconfirmed");
  assert.ok(dshAdapter);

  const sPeer = relay.createSession({ project, engine: "codex", executionMode: "read-only" });
  const peerTask = relay.enqueueTask({ sessionId: sPeer.id, engine: "codex", executionMode: "read-only", text: "after_dsh_release" });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(relay.getTask(peerTask.id).status, "queued", "blocked by unconfirmed DSH under limit=1");

  const conf = await relay.confirmExecutionEnded(sDsh.id);
  assert.equal(conf.confirmed, true);
  assert.equal(relay.getSession(sDsh.id).stopState, null);
  await waitUntil(() => relay.getTask(peerTask.id).status === "completed", 2000);

  // #3: Unrelated idle runtime stuck in close does NOT block starting a brand-new session!
  relay.patchSettings({ maxConcurrentTasks: 4, maxConcurrentPerEngine: 4, idleRuntimeTtlMs: 0, maxIdleRuntimes: 0 });
  const sIdleStuck = relay.createSession({ project, engine: "dsh", executionMode: "native" });
  relay.runtimes.set(sIdleStuck.id, {
    sessionId: sIdleStuck.id,
    engine: "dsh",
    nativeId: "dsh-idle-stuck",
    lastUsedAt: 0,
    adapter: {
      close: () => new Promise((resolve) => {
        releaseIdleClose = () => resolve({ exited: true, rootProcessExitConfirmed: true, processExitConfirmed: true, nativeSessionsClosed: true });
      }),
    },
  });
  // Start background reap which hangs on sIdleStuck
  const reapPromise = relay.reapIdleRuntimes();
  const sFast = relay.createSession({ project, engine: "codex", executionMode: "read-only" });
  const t0 = performance.now();
  await relay.send(sFast.id, "must_not_wait_for_unrelated_reap");
  assert.ok(performance.now() - t0 < 500, "new session started without waiting on unrelated stuck idle cleanup");
  releaseIdleClose?.();
  await reapPromise;

  // #4: Sync send fails during preparation while queued task is waiting -> scheduler wakes automatically with zero extra events!
  const sPrep = relay.createSession({ project, engine: "codex", executionMode: "read-only" });
  failCodexInitOnce = true;
  const syncSend = relay.send(sPrep.id, "failing_prep").catch(() => null);
  await waitUntil(() => typeof releaseCodexInitFailure === "function", 1000);
  const queuedDuringPrep = relay.enqueueTask({ sessionId: sPrep.id, engine: "codex", executionMode: "read-only", text: "queued_behind_failed_prep" });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(relay.getTask(queuedDuringPrep.id).status, "queued");

  // Release the failing preparation and emit NO further external events
  releaseCodexInitFailure();
  await syncSend;
  await waitUntil(() => relay.getTask(queuedDuringPrep.id).status === "completed", 2000);
  assert.match(relay.getSession(sPrep.id).messages.at(-1).text, /^codex_ok:[\s\S]*queued_behind_failed_prep/);
});

test("Audit #7: Switching from Grok after 5+4 images to Codex allows consecutive plain-text turns within the 8-image cap and records omittedImages", async (t) => {
  const dir = tmpDir("audit-history-images");
  const project = path.join(dir, "proj");
  fs.mkdirSync(project, { recursive: true });

  const codexInputs = [];
  const relay = createRelay(makeIsolatedRelayOpts(dir, {
    createGrok: () => ({
      initializeResult: { agentCapabilities: { promptCapabilities: { image: true } } },
      agentCapabilities() { return this.initializeResult.agentCapabilities; },
      supportsMcpStdio() { return false; },
      async start() {},
      async initialize() { return this.initializeResult; },
      async close() { return { closeRequested: true, exited: true, rootProcessExitConfirmed: true, processExitConfirmed: true, cleanupVerified: true }; },
      async sessionNew() { return { sessionId: "grok_s_1" }; },
      async sessionLoad(p) { return { sessionId: p.sessionId }; },
      async sessionPrompt() { return { stopReason: "end_turn", status: "completed", text: "grok saw images", executionEnded: true }; },
    }),
    createCodex: (opts) => ({
      async start() {},
      async initialize() {},
      async close() { return { exited: true, processExitConfirmed: true }; },
      async threadStart() { return { thread: { id: "codex_s_1" } }; },
      async threadResume(p) { return { thread: { id: p.threadId } }; },
      async runTurn(p) {
        codexInputs.push(p);
        const turnId = `ct_${codexInputs.length}`;
        opts.onEvent({ type: "notification", method: "turn/started", params: { threadId: p.threadId, turn: { id: turnId, status: "inProgress" } } });
        opts.onEvent({ type: "notification", method: "turn/completed", params: { threadId: p.threadId, turn: { id: turnId, status: "completed" } } });
        return { status: "completed", completed: { id: turnId, status: "completed" }, text: `codex_reply_${codexInputs.length}`, turnId, executionEnded: true };
      },
    }),
  }));
  t.after(async () => {
    await relay.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  });
  relay.patchSettings({ autoCollectArtifacts: false });

  const session = relay.createSession({ project, engine: "grok", executionMode: "read-only" });
  const batch1 = Array.from({ length: 5 }, (_, i) => relay.addAttachment(session.id, { name: `g1_${i + 1}.png`, mime: "image/png", data: PNG_1X1.toString("base64") }).id);
  await relay.send(session.id, "first five images", { engine: "grok", attachments: batch1 });

  const batch2 = Array.from({ length: 4 }, (_, i) => relay.addAttachment(session.id, { name: `g2_${i + 1}.png`, mime: "image/png", data: PNG_1X1.toString("base64") }).id);
  await relay.send(session.id, "next four images", { engine: "grok", attachments: batch2 });

  // Switch to Codex and send TWO consecutive plain-text messages
  await relay.send(session.id, "plain text one on codex", { engine: "codex" });
  await relay.send(session.id, "plain text two on codex", { engine: "codex" });

  assert.equal(codexInputs.length, 2, "both plain-text turns reached Codex");
  const firstTurnImages = codexInputs[0].input.filter(item => item.type === "localImage");
  assert.equal(firstTurnImages.length, 8, "first cross-engine turn carried most recent 8 images within limit");
  assert.match(codexInputs[0].text, /g1_1\.png/, "omitted 9th oldest image is surfaced in transfer prompt");
  const firstCodexReply = relay.getSession(session.id).messages.find(m => m.role === "agent" && m.engine === "codex");
  assert.deepEqual(firstCodexReply.contextTransfer?.omittedImages?.map(x => x.name), ["g1_1.png"]);
  assert.equal(relay.getSession(session.id).busy, false);
});

test("Audit #9, #10, #11 & #12: switchExecutionBinding migrates personal read-only to project (preserving team read-only/full), evicts failed hot-switch runtime, prevents stale concurrent B or paused send from overwriting C, and exposes HTTP status/cancel", async (t) => {
  const dir = tmpDir("audit-switch-binding");
  const project = path.join(dir, "proj");
  fs.mkdirSync(project, { recursive: true });

  const sources = createModelSources({ dataDir: path.join(dir, "sources"), vault: createMemoryVault() });
  const source = await sources.upsert({
    name: "Pi Source",
    kind: "openai-compatible",
    executionTopology: "unknown",
    api: "openai-completions",
    baseUrl: "https://pi.invalid/v1",
    credential: "sk-1",
    models: [
      { id: "model-a", name: "Model A", input: ["text"], reasoning: { mode: "disabled" } },
      { id: "model-b-small", name: "Model B Small", input: ["text"], reasoning: { mode: "disabled" } },
      { id: "model-c", name: "Model C", input: ["text"], reasoning: { mode: "disabled" } },
    ],
  });

  let releaseSlowSwitchB = null;
  let rejectSwitchToB = false;
  let honorSwitchAbort = false;

  const relay = createRelay(makeIsolatedRelayOpts(dir, {
    modelSources: sources,
    createPi: (opts) => ({
      capabilities: { image: false },
      currentModel: opts.model,
      currentEffort: null,
      async start() {},
      async initialize() {},
      async close() {},
      async sessionNew() { return { sessionId: opts.nativeId || "pi_s_1" }; },
      async sessionLoad(p) { return { sessionId: p.sessionId }; },
      async setEffort() {},
      setExecutionMode() {},
      async sessionPrompt() { return { status: "completed", text: `ok:${this.currentModel}` }; },
      async switchModel(params) {
        if (params.model === "model-b-small" && rejectSwitchToB) {
          this.configurationInvalidated = true;
          throw new Error("SDK rejected setModel(model-b-small)");
        }
        if (params.model === "model-b-small") {
          await new Promise((resolve, reject) => {
            releaseSlowSwitchB = resolve;
            if (honorSwitchAbort) {
              params.signal?.addEventListener("abort", () => {
                reject(Object.assign(new Error("模型切换已取消"), { code: "SWITCH_CANCELLED", cancelled: true }));
              }, { once: true });
            }
          });
        }
        this.currentModel = params.model;
        return { sessionId: "pi_s_1", currentModel: params.model, currentEffort: null, capabilities: this.capabilities, preCompaction: { attempted: true, status: "completed" } };
      },
    }),
  }));
  const server = createAppServer({ relay, port: 0 });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const localJson = (method, urlPath, payload) => new Promise((resolve, reject) => {
    const raw = payload === undefined ? "" : JSON.stringify(payload);
    const req = http.request({
      host: "127.0.0.1",
      port,
      method,
      path: urlPath,
      agent: false,
      headers: {
        host: `127.0.0.1:${port}`,
        origin: `http://127.0.0.1:${port}`,
        ...(payload !== undefined ? { "content-type": "application/json", "content-length": Buffer.byteLength(raw) } : {}),
      },
    }, (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { buf += chunk; });
      res.on("end", () => {
        try { resolve({ status: res.statusCode, json: buf ? JSON.parse(buf) : null }); }
        catch (err) { reject(err); }
      });
    });
    req.on("error", reject);
    if (raw) req.write(raw);
    req.end();
  });

  t.after(async () => {
    releaseSlowSwitchB?.();
    await new Promise((resolve) => server.close(resolve));
    await relay.close().catch(() => {});
    await sources.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  relay.patchSettings({ autoCollectArtifacts: false });

  // #12: 2026-11-01 Personal read-only migration contract:
  // - Personal read-only Codex draft -> switchExecutionBinding to Pi omitting executionMode migrates to 'project' (NEVER 'full'!)
  // - Team space read-only session -> switchExecutionBinding omitting executionMode preserves 'read-only'!
  // - Explicit 'full' is preserved; omitting executionMode when switching non-native -> dsh fails with 400.
  const roDraft = relay.createSession({ project, engine: "codex", executionMode: "read-only" });
  const swDraft = await relay.switchExecutionBinding(roDraft.id, {
    engine: "pi",
    sourceConnectionId: source.id,
    sourceConnectionRevision: source.revision,
    model: "model-a",
  });
  assert.equal(swDraft.mode, "draft_configure");
  assert.equal(relay.getSession(roDraft.id).executionMode, "project", "personal legacy read-only migrates to project (never full)");

  const teamSpace = relay.createSpace({
    name: "Audit Team",
    folders: [project],
    members: [{ id: "m_ro", name: "RO Reviewer", engine: "codex", executionMode: "read-only" }],
  }).space;
  const teamRoDraft = relay.createSession({ project, engine: "codex", spaceId: teamSpace.id, memberId: teamSpace.members[0].id, executionMode: "read-only" });
  await relay.switchExecutionBinding(teamRoDraft.id, {
    engine: "pi",
    sourceConnectionId: source.id,
    sourceConnectionRevision: source.revision,
    model: "model-a",
  });
  assert.equal(relay.getSession(teamRoDraft.id).executionMode, "read-only", "team space read-only stays frozen");

  const fullDraft = relay.createSession({ project, engine: "codex", executionMode: "full" });
  await relay.switchExecutionBinding(fullDraft.id, {
    engine: "pi",
    sourceConnectionId: source.id,
    sourceConnectionRevision: source.revision,
    model: "model-a",
  });
  assert.equal(relay.getSession(fullDraft.id).executionMode, "full", "explicit full is preserved");

  // Omitting executionMode when switching non-native -> dsh (which only supports native) fails explicitly with 400
  await assert.rejects(
    relay.switchExecutionBinding(roDraft.id, { engine: "dsh" }),
    /不支持保留当前会话权限/,
  );

  // #11: Old send paused in preparation cannot overwrite a confirmed Pi C binding (and vice-versa)!
  let releasePrepGate = null;
  const origHeal = relay.healLegacyNativeHistoryBinding;
  relay.healLegacyNativeHistoryBinding = async (sid) => {
    if (sid === fullDraft.id) await new Promise((resolve) => { releasePrepGate = resolve; });
    return origHeal ? origHeal(sid) : undefined;
  };
  const pausedSend = relay.send(fullDraft.id, "stale send during prep").then(() => ({ ok: true }), (error) => ({ ok: false, error }));
  await waitUntil(() => typeof releasePrepGate === "function", 1000);
  // While send preparation holds the session lock, switchExecutionBinding rejects with WRITE_LOCK_ACTIVE!
  await assert.rejects(
    relay.switchExecutionBinding(fullDraft.id, {
      engine: "pi",
      sourceConnectionId: source.id,
      sourceConnectionRevision: source.revision,
      model: "model-c",
    }),
    { code: "WRITE_LOCK_ACTIVE" },
  );
  // Even if bindingSwitchSeq advances before preparation finishes (e.g. HTTP preflight race), releasing stale send rejects cleanly without clobbering!
  relay.getSession(fullDraft.id).bindingSwitchSeq = (relay.getSession(fullDraft.id).bindingSwitchSeq || 0) + 1;
  relay.getSession(fullDraft.id).model = "model-c";
  relay.healLegacyNativeHistoryBinding = origHeal;
  releasePrepGate();
  const staleRes = await pausedSend;
  assert.equal(staleRes.ok, false);
  assert.equal(staleRes.error.code, "BINDING_SWITCHED_DURING_PREPARATION");
  assert.equal(relay.getSession(fullDraft.id).model, "model-c", "stale send must never overwrite switched binding");

  // Establish live Pi session on model-a
  const sLive = relay.createSession({
    project,
    engine: "pi",
    sourceConnectionId: source.id,
    sourceConnectionRevision: source.revision,
    model: "model-a",
    executionMode: "project",
  });
  await relay.send(sLive.id, "hello on A");
  assert.equal(relay.runtimes.has(sLive.id), true);

  // #10: Failed hot-switch evicts invalidated runtime and keeps session on model-a
  rejectSwitchToB = true;
  await assert.rejects(
    relay.switchExecutionBinding(sLive.id, {
      engine: "pi",
      sourceConnectionId: source.id,
      sourceConnectionRevision: source.revision,
      model: "model-b-small",
      allowCapsuleFallback: false,
    }),
    /SDK rejected setModel/,
  );
  rejectSwitchToB = false;
  assert.equal(relay.getSession(sLive.id).model, "model-a");
  assert.equal(relay.runtimes.has(sLive.id), false, "tainted runtime evicted after failed switch");

  // Warm runtime on model-a again
  await relay.send(sLive.id, "re-warm A");
  assert.equal(relay.runtimes.get(sLive.id)?.model, "model-a");

  // #11 & #9: Client 1 starts slow switch A -> B (which finishes AFTER C returns 200 OK); releasing B must NOT overwrite C!
  honorSwitchAbort = false;
  const pendingBOutcome = relay.switchExecutionBinding(sLive.id, {
    engine: "pi",
    sourceConnectionId: source.id,
    sourceConnectionRevision: source.revision,
    model: "model-b-small",
  }).then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
  await waitUntil(() => typeof releaseSlowSwitchB === "function", 1000);

  // Query switch status over HTTP while B is running
  const statusRes = await localJson("GET", `/api/sessions/${encodeURIComponent(sLive.id)}/switch-execution`);
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.json.operation?.status, "running");

  // Client 2 switches to C via HTTP and gets immediate 200 OK
  const resC = await localJson("POST", `/api/sessions/${encodeURIComponent(sLive.id)}/switch-execution`, {
    engine: "pi",
    sourceConnectionId: source.id,
    sourceConnectionRevision: source.revision,
    model: "model-c",
  });
  assert.equal(resC.status, 200, JSON.stringify(resC.json));
  assert.equal(resC.json.session.model, "model-c");

  // Now release slow B AFTER C already succeeded -> B must reject with SWITCH_SUPERSEDED and session must remain on model-c!
  releaseSlowSwitchB();
  const outcomeB = await pendingBOutcome;
  assert.equal(outcomeB.ok, false);
  assert.equal(outcomeB.error.code, "SWITCH_SUPERSEDED");
  assert.equal(relay.getSession(sLive.id).model, "model-c");
  assert.equal(relay.getSession(sLive.id).piBinding.model, "model-c");

  // #9: Explicit HTTP cancel endpoint aborts hung switch and leaves session on model-c
  await relay.send(sLive.id, "re-warm C");
  releaseSlowSwitchB = null;
  honorSwitchAbort = true;
  const pendingCancelOutcome = relay.switchExecutionBinding(sLive.id, {
    engine: "pi",
    sourceConnectionId: source.id,
    sourceConnectionRevision: source.revision,
    model: "model-b-small",
    allowCapsuleFallback: false,
  }).then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
  await waitUntil(() => typeof releaseSlowSwitchB === "function", 1000);
  // Empty cancel without operation identity must NOT cancel an active switch
  const emptyCancelRes = await localJson("POST", `/api/sessions/${encodeURIComponent(sLive.id)}/switch-execution/cancel`, {});
  assert.equal(emptyCancelRes.status, 200);
  assert.equal(emptyCancelRes.json.cancelled, false);
  assert.equal(emptyCancelRes.json.reason, "operation_identity_required");
  // Cancelling with the identified operationId aborts the hung switch cleanly
  const activeOpId = emptyCancelRes.json.operation.id;
  const cancelRes = await localJson("POST", `/api/sessions/${encodeURIComponent(sLive.id)}/switch-execution/cancel`, { operationId: activeOpId });
  assert.equal(cancelRes.status, 200);
  assert.equal(cancelRes.json.cancelled, true);
  const cancelOutcome = await pendingCancelOutcome;
  assert.equal(cancelOutcome.ok, false);
  assert.equal(cancelOutcome.error.code, "SWITCH_CANCELLED");
  assert.equal(relay.getSession(sLive.id).model, "model-c");
});

test("Audit #16 & #17: Steer in-flight during queue expiry settles once without contradictory TASK_QUEUE_TIMEOUT; concurrent handoff retries produce a single handoff message", async (t) => {
  const dir = tmpDir("audit-steer-handoff");
  const project = path.join(dir, "proj");
  fs.mkdirSync(project, { recursive: true });

  let nowMs = Date.parse("2026-11-30T02:00:00.000Z");
  let releaseTurn = null;
  let releaseSteerAck = null;
  let releaseMetadata = null;
  const settledEvents = [];

  const relay = createRelay(makeIsolatedRelayOpts(dir, {
    now: () => new Date(nowMs).toISOString(),
    createCodex: (opts) => ({
      canSteer: true,
      async start() {},
      async initialize() {},
      async close() { return { exited: true, processExitConfirmed: true }; },
      async threadStart() { return { thread: { id: "codex_live" } }; },
      async threadResume(p) { return { thread: { id: p.threadId } }; },
      async turnSteer(p) {
        await new Promise((resolve) => { releaseSteerAck = resolve; });
        return { turnId: p.expectedTurnId || "live_turn_1" };
      },
      async runTurn(p) {
        opts.onEvent({ type: "notification", method: "turn/started", params: { threadId: p.threadId, turn: { id: "live_turn_1", status: "inProgress" } } });
        await new Promise((resolve) => { releaseTurn = resolve; });
        opts.onEvent({ type: "notification", method: "turn/completed", params: { threadId: p.threadId, turn: { id: "live_turn_1", status: "completed" } } });
        return { status: "completed", completed: { id: "live_turn_1", status: "completed" }, text: "completed initial turn", turnId: "live_turn_1", executionEnded: true };
      },
    }),
    createGrok: () => ({
      async start() {},
      async initialize() { return {}; },
      async close() { return { exited: true, processExitConfirmed: true }; },
      async sessionNew() { return { sessionId: "grok_1" }; },
      async sessionPrompt() { return { stopReason: "end_turn", status: "completed", text: "handoff done" }; },
    }),
  }));
  t.after(async () => {
    releaseSteerAck?.();
    releaseTurn?.();
    releaseMetadata?.();
    await relay.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  });
  relay.subscribeTaskSettled((task) => {
    settledEvents.push({ id: task.id, status: task.status, errorCode: task.errorCode || null, steerState: task.steerDelivery?.state || null });
  });
  relay.patchSettings({ autoCollectArtifacts: false, queueTimeoutMs: 5000 });

  // #16: Start live turn, enqueue a second task with 5s queueTimeoutMs, start steerQueued, advance clock past deadline BEFORE steer ACK arrives
  const session = relay.createSession({ project, engine: "codex", executionMode: "read-only" });
  const run1 = relay.send(session.id, "turn one");
  await waitUntil(() => typeof releaseTurn === "function", 1000);

  const queued = relay.enqueueTask({ sessionId: session.id, engine: "codex", executionMode: "read-only", text: "steer me in" });
  const steerPromise = relay._backendServices.scheduler.steerQueued(queued.id, {
    expectedTurnId: "live_turn_1",
    clientRequestId: "steer_req_1",
  });
  await waitUntil(() => typeof releaseSteerAck === "function", 1000);

  // Advance clock beyond queueDeadlineAt while steer is "submitting"
  nowMs += 10000;
  relay._backendServices.scheduler.sweepExpiredQueue();
  assert.equal(relay.getTask(queued.id).status, "queued", "submitting steer must not prematurely fail with TASK_QUEUE_TIMEOUT");
  assert.equal(settledEvents.filter(e => e.id === queued.id).length, 0);

  // Now deliver steer ACK -> settles ONCE as cancelled/accepted with zero leftover error!
  releaseSteerAck();
  const steerRes = await steerPromise;
  assert.equal(steerRes.task.status, "cancelled");
  assert.equal(steerRes.task.steerDelivery.state, "accepted");
  assert.equal(steerRes.task.failureKind || null, "cancelled");
  assert.equal(relay._backendServices.scheduler.getRaw(queued.id).errorCode || null, null);
  assert.equal(settledEvents.filter(e => e.id === queued.id).length, 1, "settled notification emitted exactly once");

  releaseTurn();
  await run1;

  // #17: Two concurrent handoff calls with identical clientRequestId create 1 task and 1 handoffMessage
  const origPrepMeta = relay.preparePiModelMetadata;
  relay.preparePiModelMetadata = async (_sid, input) => {
    await new Promise((resolve) => {
      const prev = releaseMetadata;
      releaseMetadata = () => { prev?.(); resolve(); };
    });
    return origPrepMeta ? origPrepMeta(_sid, input) : input;
  };
  const completedAgentMsg = relay.getSession(session.id).messages.find(m => m.role === "agent" && m.status === "completed");
  const h1 = relay.handoff(session.id, { sourceMessageId: completedAgentMsg.id, toEngine: "grok", clientRequestId: "handoff_same_1" });
  const h2 = relay.handoff(session.id, { sourceMessageId: completedAgentMsg.id, toEngine: "grok", clientRequestId: "handoff_same_1" });
  await waitUntil(() => typeof releaseMetadata === "function", 1000);
  releaseMetadata();
  const [res1, res2] = await Promise.all([h1, h2]);

  assert.equal(res1.task.id, res2.task.id);
  assert.equal(res1.handoffMessage.id, res2.handoffMessage.id);
  const handoffMsgs = relay.getSession(session.id).messages.filter(m => m.role === "handoff");
  assert.equal(handoffMsgs.length, 1, "persisted session has exactly 1 handoff message");

  // #17 follow-up: Retrying AFTER completion with same clientRequestId but DIFFERENT text must reject 409!
  await assert.rejects(
    relay.handoff(session.id, { sourceMessageId: completedAgentMsg.id, toEngine: "grok", text: "DIFFERENT HANDOFF TEXT", clientRequestId: "handoff_same_1" }),
    { statusCode: 409 },
  );
});

test("Audit #6, #16-extra, #20-dsh-stale & #21-isolation: Queued image rejection restores draft; Pi compact steer rejects cleanly; post-ACK save failure stays accepted with 1 native call; online DSH force-close & stale turn guard; restart recovery does not clear peer sessions", async (t) => {
  const dir = tmpDir("audit-reaccept-gaps");
  const project = path.join(dir, "proj");
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, "a.txt"), "hello-v1\n", "utf8");

  const sources = createModelSources({ dataDir: path.join(dir, "sources"), vault: createMemoryVault() });
  const piSrc = await sources.upsert({
    name: "Pi Unknown Image Source",
    kind: "openai-compatible",
    executionTopology: "unknown",
    api: "openai-completions",
    baseUrl: "https://pi.invalid/v1",
    credential: "sk-1",
    models: [{ id: "new-no-vision", name: "New No Vision", reasoning: { mode: "disabled" } }],
  });

  let nativeSteerCalls = 0;
  let releaseCodexTurn = null;
  let releaseOldTurnAfterForce = null;
  let releaseNewTurn = null;
  let failSaveOnce = false;
  let dshForceClosed = false;
  let codexTurnSeq = 0;

  const relay = createRelay(makeIsolatedRelayOpts(dir, {
    modelSources: sources,
    stopForceCloseGraceMs: 25,
    stopReceiptTimeoutMs: 15,
    createPi: () => ({
      canSteer: true,
      capabilities: { image: true },
      currentModel: "new-no-vision",
      async start() {},
      async initialize() {},
      async close() {},
      async sessionNew() { return { sessionId: "pi_img_1" }; },
      async sessionLoad(p) { return { sessionId: p.sessionId }; },
      async setEffort() {},
      setExecutionMode() {},
      async turnSteer() {
        throw Object.assign(new Error("原生压缩期间不能直接插话，请排入队列"), {
          code: "COMMAND_STEER_UNSUPPORTED",
          fallback: "queue",
          steerRejected: true,
          delivered: false,
        });
      },
      async sessionPrompt(p) {
        if (p.images && p.images.length) {
          return {
            status: "failed",
            failed: true,
            executionEnded: true,
            errorCode: "PI_IMAGE_UNSUPPORTED",
            error: "Model does not support image input",
            errorInfo: { category: "unsupported_image", retryable: false, executionEnded: true },
          };
        }
        return { status: "completed", text: "pi ok", executionEnded: true };
      },
    }),
    createGrok: (opts) => {
      const a = new DshAcpAdapter({ fake: true, cwd: opts.cwd, onEvent: opts.onEvent });
      a.initialize = async () => {
        a.initializeResult = { protocolVersion: 1, authMethods: [], agentCapabilities: { sessionCapabilities: { resume: {}, list: {}, close: {} } } };
        return a.initializeResult;
      };
      a.sessionNew = async () => {
        a.sessionId = "dsh_hung_1";
        a.activeSessions.add("dsh_hung_1");
        return { sessionId: "dsh_hung_1", configOptions: [] };
      };
      a.sessionClose = () => new Promise(() => {}); // Hung online session/close RPC!
      const origSuperClose = Object.getPrototypeOf(DshAcpAdapter.prototype).close;
      a.close = (closeOpts) => {
        if (closeOpts && closeOpts.force) dshForceClosed = true;
        return DshAcpAdapter.prototype.close.call(a, closeOpts);
      };
      a.sessionPrompt = async () => new Promise((resolve) => {
        releaseOldTurnAfterForce = () => resolve({ stopReason: "end_turn", status: "completed", text: "stale dsh", executionEnded: true });
      });
      return a;
    },
    createCodex: (opts) => ({
      canSteer: true,
      async start() {},
      async initialize() {},
      async close() { return { exited: true, rootProcessExitConfirmed: true, processExitConfirmed: true }; },
      async threadStart() { return { thread: { id: `codex_t_${++codexTurnSeq}` } }; },
      async threadResume(p) { return { thread: { id: p.threadId } }; },
      async turnInterrupt() {},
      async turnSteer(p) {
        nativeSteerCalls += 1;
        return { turnId: p.expectedTurnId };
      },
      async runTurn(p) {
        const turnId = `turn_${++codexTurnSeq}`;
        opts.onEvent({ type: "notification", method: "turn/started", params: { threadId: p.threadId, turn: { id: turnId, status: "inProgress" } } });
        if (p.text.includes("NEW_ACTIVE_TURN")) {
          await new Promise((resolve) => { releaseNewTurn = resolve; });
        } else if (p.text.includes("HOLD_FOR_STEER")) {
          await new Promise((resolve) => { releaseCodexTurn = resolve; });
        } else if (p.text.includes("OLD_STALE_TURN")) {
          await new Promise((resolve) => { releaseOldTurnAfterForce = resolve; });
          return { status: "interrupted", executionEnded: true, text: "late old turn" };
        }
        opts.onEvent({ type: "notification", method: "turn/completed", params: { threadId: p.threadId, turn: { id: turnId, status: "completed" } } });
        return { status: "completed", completed: { id: turnId, status: "completed" }, text: `codex:${p.text}`, turnId, executionEnded: true };
      },
    }),
  }));
  t.after(async () => {
    releaseCodexTurn?.();
    releaseOldTurnAfterForce?.();
    releaseNewTurn?.();
    await relay.close().catch(() => {});
    await sources.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  relay.store.state.connections.dsh = { id: "dsh", name: "DSH", protocol: "acp", enabled: true };
  relay.patchSettings({ autoCollectArtifacts: false, maxConcurrentTasks: 4, maxConcurrentPerEngine: 4 });

  // 1. Audit #6: Queued Pi image task clears draft at enqueue, then model rejects image -> editable draft + image attachment restored!
  const sImg = relay.createSession({ project, engine: "pi", sourceConnectionId: piSrc.id, sourceConnectionRevision: piSrc.revision, model: "new-no-vision", executionMode: "project" });
  const imgAtt = relay.addAttachment(sImg.id, { name: "chart.png", mime: "image/png", data: PNG_1X1.toString("base64") });
  const preparedImg = await relay.prepareImageInput(sImg.id, { text: "Please read this chart", engine: "pi", sourceConnectionId: piSrc.id, sourceConnectionRevision: piSrc.revision, model: "new-no-vision", attachments: [imgAtt.id] });
  const imgTask = relay.enqueueTask({ ...preparedImg, sessionId: sImg.id, clearDraft: true });
  await waitUntil(() => relay.getTask(imgTask.id).status === "failed", 2000);
  const afterImgFail = relay.getSession(sImg.id);
  assert.equal(afterImgFail.draft, "Please read this chart", "failed image task restores editable draft text");
  assert.equal(afterImgFail.draftAttachments.length, 1, "failed image task restores editable draft image attachment");
  assert.equal(afterImgFail.draftAttachments[0].id, imgAtt.id);
  assert.equal(afterImgFail.messages.at(-1).recoverableDraft?.reason, "image_rejected");

  // 2. Audit #16 Extra #1: Pi compaction explicitly rejects steer -> state is 'rejected' (NOT 'unknown'), subsequent input allowed!
  const sPiCompact = relay.createSession({ project, engine: "pi", sourceConnectionId: piSrc.id, sourceConnectionRevision: piSrc.revision, model: "new-no-vision", executionMode: "project" });
  await relay.send(sPiCompact.id, "warm pi");
  const livePi = relay.runtimes.get(sPiCompact.id).adapter;
  sPiCompact.busy = true;
  relay.jobs.set(sPiCompact.id, {
    sessionId: sPiCompact.id, engine: "pi", protocol: "pi-sdk", nativeId: "pi_img_1", turnId: "pi_t_1",
    adapter: livePi, consumeEvents: true, pendingApprovals: new Map(), executionMode: "project", model: "new-no-vision",
    sourceConnectionId: piSrc.id, sourceConnectionRevision: piSrc.revision,
  });
  await assert.rejects(
    relay.steer(sPiCompact.id, { text: "steer during compact", expectedTurnId: "pi_t_1", clientRequestId: "pi_steer_compact_1" }),
    (err) => {
      assert.equal(err.deliveryState, "rejected");
      assert.equal(err.fallback, "queue");
      return true;
    },
  );
  assert.equal(relay.getSession(sPiCompact.id).steerDelivery.state, "rejected", "compaction steer rejection must NOT mark session unknown");
  relay.jobs.delete(sPiCompact.id);
  sPiCompact.busy = false;
  await relay.send(sPiCompact.id, "next input after compaction steer rejection");
  assert.equal(relay.getSession(sPiCompact.id).messages.at(-1).status, "completed");

  // 3. Audit #16 Extra #2: Native steer ACK succeeds, post-ACK saveNow() fails ONCE -> session & task BOTH accepted, retry/resolve persists with nativeSteerCalls === 1!
  const sSteerSave = relay.createSession({ project, engine: "codex", executionMode: "project" });
  const liveRun = relay.send(sSteerSave.id, "HOLD_FOR_STEER");
  await waitUntil(() => typeof releaseCodexTurn === "function", 1000);
  const liveTurnId = relay.getJob(sSteerSave.id).turnId;
  const qSteer = relay.enqueueTask({ sessionId: sSteerSave.id, engine: "codex", executionMode: "project", text: "steer once" });
  const origSaveNow = relay.saveNow;
  relay.saveNow = () => {
    if (failSaveOnce) {
      failSaveOnce = false;
      throw Object.assign(new Error("simulated ENOSPC on ACK save"), { code: "STORE_DURABILITY_FAILED", statusCode: 503 });
    }
    return origSaveNow();
  };
  // Arm failSaveOnce right when adapter.turnSteer finishes (after submitting save already ran)
  const liveCodex = relay.getJob(sSteerSave.id).adapter;
  const origTurnSteer = liveCodex.turnSteer.bind(liveCodex);
  liveCodex.turnSteer = async (p) => {
    const ack = await origTurnSteer(p);
    failSaveOnce = true;
    return ack;
  };
  await assert.rejects(
    relay._backendServices.scheduler.steerQueued(qSteer.id, { expectedTurnId: liveTurnId, clientRequestId: "steer_save_fail_1" }),
    { code: "STORE_DURABILITY_FAILED" },
  );
  assert.equal(nativeSteerCalls, 1, "native turnSteer called once");
  assert.equal(relay.getSession(sSteerSave.id).steerDeliveries.steer_save_fail_1.state, "accepted");
  assert.equal(relay.getTask(qSteer.id).steerDelivery.state, "accepted", "task must NOT contradict session with unknown");
  // Storage recovers -> retry same clientRequestId OR resolveQueuedSteer succeeds with 0 extra native calls!
  const reconciled = await relay._backendServices.scheduler.steerQueued(qSteer.id, { expectedTurnId: liveTurnId, clientRequestId: "steer_save_fail_1" });
  assert.equal(reconciled.task.steerDelivery.state, "accepted");
  assert.equal(nativeSteerCalls, 1, "reconciling post-ACK persistence failure must never re-send native steer");
  relay.saveNow = origSaveNow;
  releaseCodexTurn();
  await liveRun;

  // 4. Audit #20 Online hung DSH force-close releases slot + stale old turn resolving AFTER new turn starts does NOT clobber busy!
  relay.patchSettings({ maxConcurrentTasks: 1, maxConcurrentPerEngine: 1 });
  const sDshHung = relay.createSession({ project, engine: "dsh", executionMode: "native" });
  const dshRun = relay.send(sDshHung.id, "hung dsh");
  await waitUntil(() => typeof releaseOldTurnAfterForce === "function", 1000).catch((e) => { throw new Error("wait DSH prompt: " + e.message + " lastErr=" + JSON.stringify(relay.getSession(sDshHung.id).messages.at(-1)?.error)); });
  await relay.stop(sDshHung.id);
  await waitUntil(() => relay.getSession(sDshHung.id).stopState === "unconfirmed", 500).catch((e) => { throw new Error("wait DSH unconfirmed: " + e.message + " state=" + relay.getSession(sDshHung.id).stopState); });
  const dshConf = await relay.confirmExecutionEnded(sDshHung.id);
  assert.equal(dshConf.confirmed, true);
  assert.equal(dshForceClosed, true, "online hung DSH closed via force after stop grace");
  releaseOldTurnAfterForce();
  await dshRun;
  releaseOldTurnAfterForce = null;

  // Stale old turn finally resolving AFTER confirmExecutionEnded + new turn #2 started on SAME session must NOT set session.busy=false!
  const sStale = relay.createSession({ project, engine: "codex", executionMode: "project" });
  const oldRun = relay.send(sStale.id, "OLD_STALE_TURN");
  await waitUntil(() => typeof releaseOldTurnAfterForce === "function", 1000).catch((e) => { throw new Error("wait OLD_STALE_TURN: " + e.message); });
  await relay.stop(sStale.id);
  await waitUntil(() => relay.getSession(sStale.id).stopState === "unconfirmed", 500).catch((e) => { throw new Error("wait sStale unconfirmed: " + e.message); });
  const staleConf = await relay.confirmExecutionEnded(sStale.id);
  assert.equal(staleConf.confirmed, true);
  // Start turn #2 BEFORE oldRun's promise settles!
  const newRun = relay.send(sStale.id, "NEW_ACTIVE_TURN");
  await waitUntil(() => typeof releaseNewTurn === "function", 1000).catch((e) => { throw new Error("wait NEW_ACTIVE_TURN: " + e.message + " err=" + JSON.stringify(relay.getSession(sStale.id).messages.at(-1)?.error)); });
  assert.equal(relay.getSession(sStale.id).busy, true);
  const activeJob2 = relay.getJob(sStale.id);
  // Now resolve the stale old turn promise!
  releaseOldTurnAfterForce();
  await oldRun;
  assert.equal(relay.getSession(sStale.id).busy, true, "late old turn finally must NOT clobber active turn #2 busy=true");
  assert.equal(relay.getJob(sStale.id), activeJob2, "late old turn finally must NOT delete turn #2 job");
  releaseNewTurn();
  await newRun;
  assert.equal(relay.getSession(sStale.id).busy, false);

  // 5. Audit #21: Same project with 3 distinct nativeIds; session 3 greeting must NOT clear session 1 or 2's unverifiedRestartRecovery!
  const s1 = relay.createSession({ project, engine: "codex", executionMode: "project", nativeId: "nat_1" });
  const s2 = relay.createSession({ project, engine: "codex", executionMode: "project", nativeId: "nat_2" });
  const s3 = relay.createSession({ project, engine: "codex", executionMode: "project" });
  s1.unverifiedRestartRecovery = { state: "unverified_after_restart", verified: false, engine: "codex", nativeId: "nat_1", project, messageId: "m1" };
  s2.unverifiedRestartRecovery = { state: "unverified_after_restart", verified: false, engine: "codex", nativeId: "nat_2", project, messageId: "m2" };
  await relay.send(s3.id, "just a greeting");
  assert.ok(relay.getSession(s1.id).unverifiedRestartRecovery, "peer session 1 unverified flag must remain intact");
  assert.ok(relay.getSession(s2.id).unverifiedRestartRecovery, "peer session 2 unverified flag must remain intact");
  assert.equal(relay.getSession(s3.id).messages.at(-1).restartContinuityReconciled, undefined, "unrelated session 3 does not claim peer reconciliation");
});

test("Audit #20 & #21: Online native engine unresponsive after stop gets bounded force-close confirmation path freeing slot; cold-start recovery records unverified nativeExecutionEvidence and reconciles workspace on continuation", async (t) => {
  const dir = tmpDir("audit-stop-restart");
  const project = path.join(dir, "proj");
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, "app.js"), "console.log('v1');\n", "utf8");

  let adapterClosed = false;
  let unblockHungTurn = null;
  let turnCount = 0;
  const codexPrompts = [];

  const relay = createRelay(makeIsolatedRelayOpts(dir, {
    stopForceCloseGraceMs: 40,
    stopReceiptTimeoutMs: 20,
    createCodex: (opts) => ({
      async start() {},
      async initialize() {},
      async close() {
        adapterClosed = true;
        unblockHungTurn?.(Object.assign(new Error("transport closed"), { errorInfo: { category: "transport", executionEnded: null } }));
        return { closeRequested: true, exited: true, rootProcessExitConfirmed: true, processExitConfirmed: true };
      },
      async threadStart() { return { thread: { id: `codex_stop_${++turnCount}` } }; },
      async threadResume(p) { return { thread: { id: p.threadId } }; },
      async turnInterrupt() {
        // Engine accepts or ignores interrupt RPC, but runTurn NEVER returns on its own!
      },
      async runTurn(p) {
        codexPrompts.push(p.text);
        const turnId = `t_${turnCount}`;
        opts.onEvent({ type: "notification", method: "turn/started", params: { threadId: p.threadId, turn: { id: turnId, status: "inProgress" } } });
        if (p.text === "HANG_FOREVER") {
          return new Promise((_, reject) => { unblockHungTurn = reject; });
        }
        opts.onEvent({ type: "notification", method: "turn/completed", params: { threadId: p.threadId, turn: { id: turnId, status: "completed" } } });
        return { status: "completed", completed: { id: turnId, status: "completed" }, text: `done:${p.text}`, turnId, executionEnded: true };
      },
    }),
  }));
  t.after(async () => {
    unblockHungTurn?.(new Error("cleanup"));
    await relay.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  });
  relay.patchSettings({ autoCollectArtifacts: false, maxConcurrentTasks: 1, maxConcurrentPerEngine: 1 });

  // #20: Hung native turn -> user requests stop -> after stopForceCloseGraceMs, confirmExecutionEnded closes runtime & unblocks peer session!
  const sHung = relay.createSession({ project, engine: "codex", executionMode: "read-only" });
  const sendHung = relay.send(sHung.id, "HANG_FOREVER");
  await waitUntil(() => relay.getSession(sHung.id).messages.at(-1)?.turnId, 1000);

  const sWaitingPeer = relay.createSession({ project, engine: "codex", executionMode: "read-only" });
  const peerTask = relay.enqueueTask({ sessionId: sWaitingPeer.id, engine: "codex", executionMode: "read-only", text: "PEER_AFTER_FORCE_STOP" });

  await relay.stop(sHung.id);
  await waitUntil(() => relay.getSession(sHung.id).stopState === "unconfirmed", 500);

  const confirmed = await relay.confirmExecutionEnded(sHung.id);
  assert.equal(confirmed.confirmed, true);
  assert.equal(confirmed.by, "runtime_closed");
  assert.equal(adapterClosed, true);
  await sendHung;
  assert.equal(relay.getSession(sHung.id).stopState, null);
  assert.equal(relay.getSession(sHung.id).busy, false);

  await waitUntil(() => relay.getTask(peerTask.id).status === "completed", 2000);
  assert.match(relay.getSession(sWaitingPeer.id).messages.at(-1).text, /^done:PEER_AFTER_FORCE_STOP/);

  // #21: Cold-start recovery records separate unverified nativeExecutionEvidence and reconciles workspace on continuation
  const migrated = migrateState({
    sessions: {
      crashed: {
        id: "crashed",
        busy: true,
        engine: "codex",
        project,
        nativeId: "codex_crashed_1",
        nativeIds: { codex: "codex_crashed_1" },
        executionMode: "project",
        updatedAt: "2026-11-30T01:00:00.000Z",
        messages: [{
          id: "m_prev_done",
          role: "agent",
          engine: "codex",
          status: "completed",
          workspaceBasis: { files: { "app.js": { exists: true, bytes: 1, sha256: "oldhash000000" } } },
        }, {
          id: "m_crash",
          role: "agent",
          engine: "codex",
          status: "streaming",
          turnId: "turn_crash",
          startedAt: "2026-11-30T00:59:00.000Z",
          nativeRun: { engine: "codex", protocol: "codex", nativeId: "codex_crashed_1", turnId: "turn_crash", project },
        }],
      },
    },
    tasks: {
      tk_crash: {
        id: "tk_crash",
        sessionId: "crashed",
        engine: "codex",
        nativeId: "codex_crashed_1",
        status: "running",
        startedAt: "2026-11-30T00:59:00.000Z",
        responseMessageId: "m_crash",
      },
    },
  }, { now: () => "2026-11-30T02:00:00.000Z" });

  const recoveredSession = migrated.sessions.crashed;
  assert.equal(recoveredSession.stopState, null, "unrelated sessions are not blocked");
  const crashedMsg = recoveredSession.messages.find(m => m.id === "m_crash");
  assert.equal(crashedMsg.executionEnded, true);
  assert.equal(crashedMsg.nativeExecutionEvidence?.state, "unverified_after_restart");
  assert.equal(crashedMsg.nativeExecutionEvidence?.verified, false);
  assert.equal(crashedMsg.nativeExecutionEvidence?.processTreeChecked, false);
  assert.equal(crashedMsg.executionEndConfirmation?.verified, false);
  assert.equal(migrated.tasks.tk_crash.nativeExecutionEvidence?.verified, false);
  assert.ok(recoveredSession.unverifiedRestartRecovery);

  // Inject recovered session into relay and verify continuation in same native session reconciles workspace against baseline
  relay.store.state.sessions.crashed = recoveredSession;
  await relay.send("crashed", "CONTINUE_AFTER_CRASH");
  const contReply = relay.getSession("crashed").messages.at(-1);
  assert.equal(contReply.status, "completed");
  assert.equal(contReply.restartContinuityReconciled?.sameNativeSession, true);
  assert.equal(contReply.restartContinuityReconciled?.workspaceChecked, true);
  assert.deepEqual(contReply.restartContinuityReconciled?.changedPaths, ["app.js"]);
  assert.match(codexPrompts.at(-1), /重启后续办核对/);
  assert.match(codexPrompts.at(-1), /app\.js/);
  assert.equal(relay.getSession("crashed").unverifiedRestartRecovery, undefined);
});

function localHttpJson(port, method, route, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), "utf8");
    const req = http.request({
      host: "127.0.0.1",
      port,
      method,
      path: route,
      agent: false,
      headers: {
        ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}),
        origin: `http://127.0.0.1:${port}`,
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test("Audit #12 (Round 2): Direct send, HTTP enqueue and resume match explicit session project even when agentDefaults is full; explicit full still works; legacy personal read-only migrates while deleted-team & completed legacy tasks stay frozen", async (t) => {
  const dir = tmpDir("audit-r2-p12");
  const project = path.join(dir, "proj");
  fs.mkdirSync(project, { recursive: true });
  const dispatched = [];
  let seq = 0;

  const relay = createRelay(makeIsolatedRelayOpts(dir, {
    createCodex: (opts) => {
      let threadId = `thr_p12_${++seq}`;
      let sandbox = null;
      return {
        async start() {},
        async initialize() {},
        async close() { return { exited: true, processExitConfirmed: true, cleanupVerified: true }; },
        async threadStart(p) { sandbox = p.sandbox; return { thread: { id: threadId } }; },
        async threadResume(p) { threadId = p.threadId; sandbox = p.sandbox; return { thread: { id: threadId } }; },
        async runTurn(p) {
          dispatched.push({ threadId, sandbox, mode: opts.executionMode, text: p.text });
          return { status: "completed", completed: { status: "completed" }, text: `ok:${p.text}`, turnId: `turn_${seq}`, executionEnded: true };
        },
      };
    },
  }));
  const server = createAppServer({ relay, publicDir: dir, port: 0, noModelCalls: false });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  t.after(async () => {
    await server.closeRemoteControl?.();
    server.closeAllConnections();
    if (server.listening) await new Promise((r) => server.close(r));
    await relay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  relay.patchSettings({ autoCollectArtifacts: false });

  // 1. Two personal Codex sessions explicitly pick project; then global agentDefaults.codex becomes full
  const sDirect = relay.createSession({ project, engine: "codex", executionMode: "project" });
  const sQueue = relay.createSession({ project, engine: "codex", executionMode: "project" });
  const sFull = relay.createSession({ project, engine: "codex", executionMode: "full" });
  relay.patchSettings({ agentDefaults: { codex: { executionMode: "full" } } });

  // Direct send omitting executionMode -> workspace-write (project)
  await relay.send(sDirect.id, "DIRECT_PROJECT");
  // HTTP enqueue omitting executionMode -> workspace-write (project), NOT danger-full-access!
  const qRes = await localHttpJson(port, "POST", `/api/sessions/${sQueue.id}/tasks`, { text: "QUEUED_PROJECT", attachments: [] });
  assert.equal(qRes.status, 202);
  assert.equal(qRes.json.task.input.executionMode, "project");
  await waitUntil(() => relay.getTask(qRes.json.task.id).status === "completed", 3000);
  // Explicit full control still uses danger-full-access
  const fRes = await localHttpJson(port, "POST", `/api/sessions/${sFull.id}/tasks`, { text: "QUEUED_FULL", attachments: [] });
  assert.equal(fRes.status, 202);
  assert.equal(fRes.json.task.input.executionMode, "full");
  await waitUntil(() => relay.getTask(fRes.json.task.id).status === "completed", 3000);

  assert.equal(dispatched.find((d) => d.text === "DIRECT_PROJECT").sandbox, "workspace-write");
  assert.equal(dispatched.find((d) => d.text === "QUEUED_PROJECT").sandbox, "workspace-write");
  assert.equal(dispatched.find((d) => d.text === "QUEUED_FULL").sandbox, "danger-full-access");

  // 2. Legacy client explicitly passing executionMode: "read-only" on personal createSession migrates to project
  relay.patchSettings({ agentDefaults: { codex: {} } });
  const sLegacyPersonal = relay.createSession({ project, engine: "codex", executionMode: "read-only" });
  assert.equal(sLegacyPersonal.executionMode, "project");
  await relay.send(sLegacyPersonal.id, "LEGACY_PERSONAL_RO");
  assert.equal(dispatched.find((d) => d.text === "LEGACY_PERSONAL_RO").sandbox, "workspace-write");

  // Team space read-only stays read-only
  const space = relay.createSpace({ name: "RO Team", folders: [project], members: [{ name: "Reviewer", engine: "codex", executionMode: "read-only" }] }).space;
  const sTeam = relay.createSession({ project, engine: "codex", spaceId: space.id, memberId: space.members[0].id, executionMode: "read-only" });
  assert.equal(sTeam.executionMode, "read-only");
  await relay.send(sTeam.id, "TEAM_RO");
  assert.equal(dispatched.find((d) => d.text === "TEAM_RO").sandbox, "read-only");

  // 3. Cold-start migrateState must NOT mutate deleted-team tasks or completed legacy tasks lacking startedAt
  const cold = migrateState({
    spaces: {}, // deleted team space!
    sessions: {
      s_deleted_team: { id: "s_deleted_team", project, engine: "codex", spaceId: "sp_gone", memberId: "m_gone", executionMode: "read-only", messages: [] },
      s_personal: { id: "s_personal", project, engine: "codex", executionMode: "read-only", messages: [] },
    },
    tasks: {
      t_deleted_team: {
        id: "t_deleted_team",
        sessionId: "s_deleted_team",
        status: "paused",
        startedAt: null,
        input: { engine: "codex", executionMode: "read-only", spaceId: "sp_gone", memberSnapshot: { name: "RO" } },
      },
      t_completed_no_startedAt: {
        id: "t_completed_no_startedAt",
        sessionId: "s_personal",
        status: "completed",
        startedAt: null,
        nativeId: "native_done_1",
        responseMessageId: "msg_done_1",
        input: { engine: "codex", executionMode: "read-only" },
      },
      t_unstarted_personal: {
        id: "t_unstarted_personal",
        sessionId: "s_personal",
        status: "queued",
        startedAt: null,
        nativeId: "native_existing_1",
        input: { engine: "codex", executionMode: "read-only" },
      },
    },
  });
  assert.equal(cold.tasks.t_deleted_team.input.executionMode, "read-only", "deleted-team task keeps frozen read-only");
  assert.equal(cold.tasks.t_completed_no_startedAt.input.executionMode, "read-only", "completed legacy task without startedAt is not mutated");
  assert.equal(cold.tasks.t_unstarted_personal.input.executionMode, "project", "truly unstarted pending personal task migrates to project");
});

test("Audit #11, #9 & #13b (Round 2): Switch-in-progress rejects old queued task (while peer session sends), conditional cancel protects newer switch C, and concurrent switch + rebind never produce contradictory snapshot", async (t) => {
  const dir = tmpDir("audit-r2-switch-serial");
  const project = path.join(dir, "proj");
  fs.mkdirSync(project, { recursive: true });
  const sources = createModelSources({ dataDir: path.join(dir, "sources"), vault: createMemoryVault() });
  const src = await sources.upsert({
    name: "PiSrc",
    kind: "openai-compatible",
    api: "openai-completions",
    executionTopology: "direct",
    baseUrl: "https://example.invalid/v1",
    credential: "sk-synth",
    models: [
      { id: "model-a", name: "A", input: ["text", "image"] },
      { id: "model-b", name: "B", input: ["text", "image"] },
      { id: "model-c", name: "C", input: ["text", "image"] },
    ],
  });

  let closeGate = null;
  let closeEntered = false;
  let codexTurns = 0;
  let piTurns = 0;
  const relay = createRelay(makeIsolatedRelayOpts(dir, {
    modelSources: sources,
    createCodex: () => ({
      async start() {},
      async initialize() {},
      async threadStart() { return { thread: { id: "codex-a" } }; },
      async threadResume(p) { return { thread: { id: p.threadId } }; },
      async runTurn(p) { codexTurns += 1; return { status: "completed", completed: { status: "completed" }, text: `codex:${p.text}`, turnId: `ct_${codexTurns}`, executionEnded: true }; },
      async close() {
        closeEntered = true;
        if (closeGate) await closeGate.promise;
        return { exited: true, processExitConfirmed: true, cleanupVerified: true };
      },
    }),
    createPi: (opts) => ({
      model: { id: opts.model, input: ["text", "image"] },
      capabilities: { image: true },
      async start() {},
      async initialize() {},
      async sessionNew() { return { sessionId: "pi-sess-1" }; },
      async sessionLoad(p) { return { sessionId: p.sessionId }; },
      async sessionPrompt(p) { piTurns += 1; return { status: "completed", text: `pi:${p.text}` }; },
      async switchModel(p) {
        closeEntered = true;
        if (closeGate) await closeGate.promise;
        return { model: p.model };
      },
      async close() {
        closeEntered = true;
        if (closeGate) await closeGate.promise;
        return { exited: true, processExitConfirmed: true, cleanupVerified: true };
      },
    }),
  }));
  const server = createAppServer({ relay, publicDir: dir, port: 0, noModelCalls: false });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  t.after(async () => {
    closeGate?.resolve();
    await server.closeRemoteControl?.();
    server.closeAllConnections();
    if (server.listening) await new Promise((r) => server.close(r));
    await relay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  relay.patchSettings({ autoCollectArtifacts: false });

  // 1. #11: Codex A starts switching to Pi (paused closing old adapter). Another client posts old Codex task -> 409!
  //    Meanwhile an independent peer session sends cleanly without being blocked.
  const s1 = relay.createSession({ project, engine: "codex", executionMode: "project" });
  const sPeer = relay.createSession({ project, engine: "codex", executionMode: "project" });
  await relay.send(s1.id, "seed codex");
  const codexBefore = codexTurns;

  let releaseClose;
  closeGate = { promise: new Promise((r) => { releaseClose = r; }), resolve: () => releaseClose?.() };
  const switchReq = localHttpJson(port, "POST", `/api/sessions/${s1.id}/switch-execution`, {
    engine: "pi",
    sourceConnectionId: src.id,
    sourceConnectionRevision: src.revision,
    model: "model-a",
    executionMode: "project",
    clientRequestId: "sw-1",
  });
  await waitUntil(() => relay.isSwitchExecutionActive(s1.id), 1000);

  // Concurrent old-binding task on s1 is rejected with 409 SWITCH_IN_PROGRESS
  const staleTaskRes = await localHttpJson(port, "POST", `/api/sessions/${s1.id}/tasks`, {
    engine: "codex",
    text: "STALE_CODEX_DURING_SWITCH",
    attachments: [],
  });
  assert.equal(staleTaskRes.status, 409);

  // Independent peer session sPeer STILL sends cleanly while s1 is switching!
  const peerRes = await localHttpJson(port, "POST", `/api/sessions/${sPeer.id}/tasks`, {
    engine: "codex",
    text: "PEER_PARALLEL_OK",
    attachments: [],
  });
  assert.equal(peerRes.status, 202);
  await waitUntil(() => relay.getTask(peerRes.json.task.id).status === "completed", 3000);

  // Release s1 switch -> confirmed Pi, s1 NEVER reverts to Codex
  closeGate.resolve();
  closeGate = null;
  const swDone = await switchReq;
  assert.equal(swDone.status, 200);
  assert.equal(relay.getSession(s1.id).engine, "pi");
  assert.equal(relay.getSession(s1.id).model, "model-a");
  assert.equal(codexTurns, codexBefore + 1, "only peer session ran Codex; stale s1 Codex task never ran");

  // 2. #9: Window B starts switch, Window C supersedes it; stale B conditional cancel MUST NOT cancel C!
  await relay.send(s1.id, "seed pi warm");
  let releaseGate2;
  closeGate = { promise: new Promise((r) => { releaseGate2 = r; }), resolve: () => releaseGate2?.() };
  const swB = localHttpJson(port, "POST", `/api/sessions/${s1.id}/switch-execution`, {
    engine: "pi", sourceConnectionId: src.id, sourceConnectionRevision: src.revision, model: "model-b", executionMode: "project", clientRequestId: "sw-B",
  });
  await waitUntil(() => relay.getSwitchExecutionStatus(s1.id).operation?.clientRequestId === "sw-B", 1000);
  const swC = localHttpJson(port, "POST", `/api/sessions/${s1.id}/switch-execution`, {
    engine: "pi", sourceConnectionId: src.id, sourceConnectionRevision: src.revision, model: "model-c", executionMode: "project", clientRequestId: "sw-C",
  });
  await waitUntil(() => relay.getSwitchExecutionStatus(s1.id).operation?.clientRequestId === "sw-C", 1000);

  // Stale window B tries to cancel with its own clientRequestId -> rejected as stale, C stays running!
  const staleCancel = await localHttpJson(port, "POST", `/api/sessions/${s1.id}/switch-execution/cancel`, { clientRequestId: "sw-B" });
  assert.equal(staleCancel.status, 200);
  assert.equal(staleCancel.json.cancelled, false);
  assert.equal(staleCancel.json.stale, true);
  assert.equal(staleCancel.json.operation.clientRequestId, "sw-C");
  assert.equal(staleCancel.json.operation.status, "running");

  closeGate.resolve();
  closeGate = null;
  const [resB, resC] = await Promise.all([swB, swC]);
  assert.equal(resB.status, 409);
  assert.equal(resC.status, 200);
  assert.equal(relay.getSession(s1.id).model, "model-c");

  // 3. #13b: Concurrent switchExecutionBinding (C->A) + rebindPiSource (rev 1->2) while runtime is warm & waiting on _closeRuntime never produce contradictory snapshot
  // Warm up Pi runtime first so _closeRuntime actually blocks on closeGate!
  await relay.send(s1.id, "warm pi before race");
  const updatedSrc = await sources.upsert({
    id: src.id,
    name: "PiSrc v2",
    kind: "openai-compatible",
    api: "openai-completions",
    executionTopology: "direct",
    baseUrl: "https://example.invalid/v1",
    expectedRevision: src.revision,
    models: [
      { id: "model-a", name: "A", input: ["text", "image"] },
      { id: "model-b", name: "B", input: ["text", "image"] },
      { id: "model-c", name: "C", input: ["text", "image"] },
    ],
  });
  assert.equal(updatedSrc.revision, 2);
  let releaseRace;
  closeEntered = false;
  closeGate = { promise: new Promise((r) => { releaseRace = r; }), resolve: () => releaseRace?.() };
  const raceRebind = localHttpJson(port, "POST", `/api/sessions/${s1.id}/pi-source/rebind`, {});
  await waitUntil(() => closeEntered, 2000);
  const raceSwitch = localHttpJson(port, "POST", `/api/sessions/${s1.id}/switch-execution`, {
    engine: "pi", sourceConnectionId: src.id, sourceConnectionRevision: updatedSrc.revision, model: "model-a", executionMode: "project",
  });
  const rSwitch = await raceSwitch;
  closeGate.resolve();
  closeGate = null;
  const rRebind = await raceRebind;
  assert.equal([rRebind.status, rSwitch.status].filter((c) => c === 200).length, 1, "exactly one of concurrent rebind/switch may succeed");
  assert.equal([rRebind.status, rSwitch.status].filter((c) => c === 409).length, 1, "the losing concurrent mutation must return 409");
  const finalSession = relay.getSession(s1.id);
  assert.equal(finalSession.piContextSnapshot?.binding?.model, finalSession.model, "session.model and piContextSnapshot.binding.model must match");

  // Also test the reverse order: switch starts first (paused in _closeRuntime) and rebind arrives concurrently!
  await relay.send(s1.id, "warm pi before reverse race");
  const updatedSrc3 = await sources.upsert({
    id: src.id,
    name: "PiSrc v3",
    kind: "openai-compatible",
    api: "openai-completions",
    executionTopology: "direct",
    baseUrl: "https://example.invalid/v1",
    expectedRevision: updatedSrc.revision,
    models: [
      { id: "model-a", name: "A", input: ["text", "image"] },
      { id: "model-b", name: "B", input: ["text", "image"] },
      { id: "model-c", name: "C", input: ["text", "image"] },
    ],
  });
  let releaseRace2;
  closeGate = { promise: new Promise((r) => { releaseRace2 = r; }), resolve: () => releaseRace2?.() };
  const revSwitch = localHttpJson(port, "POST", `/api/sessions/${s1.id}/switch-execution`, {
    engine: "pi", sourceConnectionId: src.id, sourceConnectionRevision: updatedSrc3.revision, model: "model-a", executionMode: "project",
  });
  await waitUntil(() => relay.isSwitchExecutionActive(s1.id), 1000);
  const revRebind = localHttpJson(port, "POST", `/api/sessions/${s1.id}/pi-source/rebind`, {});
  await new Promise((r) => setTimeout(r, 20));
  closeGate.resolve();
  closeGate = null;
  const [rrSwitch, rrRebind] = await Promise.all([revSwitch, revRebind]);
  assert.equal(rrSwitch.status, 200);
  assert.equal(rrRebind.status, 409);
  const finalSession2 = relay.getSession(s1.id);
  assert.equal(finalSession2.model, "model-a");
  assert.equal(finalSession2.piContextSnapshot?.binding?.model, "model-a");
});

test("Audit #16 (Round 2): Pre-dispatch task/session ENOSPC and post-rejection ENOSPC never lock session queue; post-ACK HTTP 503 returns structured accepted receipt with string error", async (t) => {
  const dir = tmpDir("audit-r2-steer-durability");
  const project = path.join(dir, "proj");
  fs.mkdirSync(project, { recursive: true });
  let turnGate = null;
  let steerCalls = 0;
  let steerMode = "accept";
  const ranTexts = [];

  const relay = createRelay(makeIsolatedRelayOpts(dir, {
    createCodex: (opts) => ({
      canSteer: true,
      async start() {},
      async initialize() {},
      async threadStart() { return { thread: { id: "codex-steer-r2" } }; },
      async threadResume(p) { return { thread: { id: p.threadId } }; },
      async runTurn(p) {
        ranTexts.push(p.text);
        const turnId = `turn_${ranTexts.length}`;
        opts.onEvent({ type: "notification", method: "turn/started", params: { threadId: "codex-steer-r2", turn: { id: turnId, status: "inProgress" } } });
        if (p.text.startsWith("HOLD_")) {
          await turnGate.promise;
        }
        return { status: "completed", completed: { status: "completed" }, text: `done:${p.text}`, turnId, executionEnded: true };
      },
      async turnSteer(params) {
        if (steerMode === "reject_queue") {
          throw Object.assign(new Error("compacting"), { code: "COMMAND_STEER_UNSUPPORTED", fallback: "queue", steerRejected: true, delivered: false });
        }
        steerCalls += 1;
        return { turnId: params.expectedTurnId };
      },
      async close() { return { exited: true, processExitConfirmed: true, cleanupVerified: true }; },
    }),
  }));
  const server = createAppServer({ relay, publicDir: dir, port: 0, noModelCalls: false });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  t.after(async () => {
    turnGate?.resolve();
    await server.closeRemoteControl?.();
    server.closeAllConnections();
    if (server.listening) await new Promise((r) => server.close(r));
    await relay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  relay.patchSettings({ autoCollectArtifacts: false });

  const makeGate = () => { let r; return { promise: new Promise((res) => { r = res; }), resolve: () => r?.() }; };
  const s = relay.createSession({ project, engine: "codex", executionMode: "project" });

  // Case A: Pre-dispatch task persist() fails with ENOSPC (0 native calls)
  turnGate = makeGate();
  const run1 = relay.send(s.id, "HOLD_1");
  await waitUntil(() => relay.getJob(s.id)?.turnId === "turn_1", 1000);
  const q1 = relay.enqueueTask({ sessionId: s.id, text: "FOLLOW_1" });
  const qNext1 = relay.enqueueTask({ sessionId: s.id, text: "NEXT_1" });

  const origStoreSave = relay.store.save.bind(relay.store);
  let failSaveCount = 1;
  relay.store.save = () => {
    if (failSaveCount > 0) { failSaveCount -= 1; throw Object.assign(new Error("ENOSPC"), { code: "STORE_DURABILITY_FAILED", statusCode: 503 }); }
    return origStoreSave();
  };
  await assert.rejects(relay.steerQueuedTask(q1.id, { expectedTurnId: "turn_1", clientRequestId: "req-pre-task" }), { code: "STORE_DURABILITY_FAILED" });
  assert.equal(steerCalls, 0, "native steer not called on pre-dispatch task persist failure");
  assert.equal(relay.getTask(q1.id).steerDelivery, undefined, "task submitting state rolled back cleanly");
  relay.store.save = origStoreSave;

  // Case B: Pre-dispatch session saveNow() fails with ENOSPC (0 native calls)
  // Save #1 is task submitting persist(), Save #2 is session submitting saveNow() before adapter.turnSteer
  let failRelaySave = 2;
  const origSaveNow = relay.saveNow.bind(relay);
  relay.saveNow = () => {
    failRelaySave -= 1;
    if (failRelaySave === 0) throw Object.assign(new Error("ENOSPC"), { code: "STORE_DURABILITY_FAILED", statusCode: 503 });
    return origSaveNow();
  };
  await assert.rejects(relay.steerQueuedTask(q1.id, { expectedTurnId: "turn_1", clientRequestId: "req-pre-sess" }), { code: "STORE_DURABILITY_FAILED" });
  assert.equal(steerCalls, 0, "native steer not called on pre-dispatch session save failure");
  assert.equal(relay.getTask(q1.id).steerDelivery, undefined, "task submitting state rolled back after session pre-dispatch failure");
  assert.equal(relay.getSession(s.id).steerDeliveries?.["req-pre-sess"], undefined);
  relay.saveNow = origSaveNow;

  // Case C: Explicit rejection (fallback='queue', 0 native calls) followed by saveNow() ENOSPC -> BOTH task & session mark rejected; queue runs freely!
  // Save #1 = task submitting, Save #2 = session submitting, Save #3 = post-rejection save!
  steerMode = "reject_queue";
  let failSaveOnReject = 3;
  relay.saveNow = () => {
    failSaveOnReject -= 1;
    if (failSaveOnReject === 0) throw Object.assign(new Error("ENOSPC"), { code: "STORE_DURABILITY_FAILED", statusCode: 503 });
    return origSaveNow();
  };
  await assert.rejects(relay.steerQueuedTask(q1.id, { expectedTurnId: "turn_1", clientRequestId: "req-post-reject" }), (err) => err.deliveryState === "rejected");
  relay.saveNow = origSaveNow;
  assert.equal(steerCalls, 0);
  assert.equal(relay.getTask(q1.id).steerDelivery?.state, "rejected");
  assert.equal(relay.getSession(s.id).steerDeliveries["req-post-reject"]?.state, "rejected");

  // Release original turn -> jobs=0 -> q1 AND qNext1 MUST execute cleanly without steer-unconfirmed deadlock!
  turnGate.resolve();
  await run1;
  await waitUntil(() => relay.getTask(qNext1.id).status === "completed", 3000);
  assert.equal(relay.getTask(q1.id).status, "completed");
  assert.ok(ranTexts.includes("FOLLOW_1") && ranTexts.includes("NEXT_1"));

  // Case D: Post-ACK saveNow() failure over real HTTP returns 503 with string error + deliveryState='accepted' + nativeAccepted=true; retry after recovery persists with 1 total native call
  steerMode = "accept";
  turnGate = makeGate();
  const run2 = relay.send(s.id, "HOLD_2");
  await waitUntil(() => relay.getJob(s.id)?.turnId === "turn_4", 1000);
  let saveIdx = 0;
  relay.saveNow = () => {
    saveIdx += 1;
    if (saveIdx === 2) throw Object.assign(new Error("ENOSPC post-ACK"), { code: "STORE_DURABILITY_FAILED", statusCode: 503 });
    return origSaveNow();
  };
  const httpFail = await localHttpJson(port, "POST", `/api/sessions/${s.id}/steer`, {
    text: "STEER_AFTER_ACK_FAIL",
    expectedTurnId: "turn_4",
    clientRequestId: "req-http-503",
  });
  relay.saveNow = origSaveNow;
  assert.equal(httpFail.status, 503);
  assert.equal(typeof httpFail.json.error, "string", "HTTP 503 error field must be a string, NEVER a Message object");
  assert.equal(httpFail.json.deliveryState, "accepted");
  assert.equal(httpFail.json.nativeAccepted, true);
  assert.equal(httpFail.json.delivery?.state, "accepted");
  assert.equal(steerCalls, 1);

  const httpRetry = await localHttpJson(port, "POST", `/api/sessions/${s.id}/steer`, {
    text: "STEER_AFTER_ACK_FAIL",
    expectedTurnId: "turn_4",
    clientRequestId: "req-http-503",
  });
  assert.equal(httpRetry.status, 200);
  assert.equal(steerCalls, 1, "retrying same requestId after recovery must not invoke native steer a second time");
  turnGate.resolve();
  await run2;
});

test("Audit #21, #20, #17 & #6 (Round 2): Active native restart turn blocks dispatch; >2MB same-length rewrite stays unverified; late force-closed old turn never regresses cursor; handoff fingerprint checks extraText/images/mode; short-text PI_IMAGE_UNSUPPORTED restores draft", async (t) => {
  const dir = tmpDir("audit-r2-evidence");
  const project = path.join(dir, "proj");
  fs.mkdirSync(project, { recursive: true });
  const bigPath = path.join(project, "big.bin");
  const shortPath = path.join(project, "short.txt");
  const BIG_SIZE = 2 * 1024 * 1024 + 1; // 2,097,153 bytes (> 2 MB digest cap)
  fs.writeFileSync(bigPath, Buffer.alloc(BIG_SIZE, 0x41));
  fs.writeFileSync(shortPath, "v1", "utf8");

  const sources = createModelSources({ dataDir: path.join(dir, "sources"), vault: createMemoryVault() });
  const piSrc = await sources.upsert({
    name: "PiShortErr",
    kind: "openai-compatible",
    api: "openai-completions",
    executionTopology: "direct",
    baseUrl: "https://example.invalid/v1",
    credential: "sk-synth",
    models: [{ id: "pi-short-err", name: "Pi Short Err" }],
  });

  let resumeBehavior = "normal";
  let codexRunCount = 0;
  let hangResolveA = null;
  const relay = createRelay(makeIsolatedRelayOpts(dir, {
    modelSources: sources,
    stopForceCloseGraceMs: 10,
    createCodex: (opts) => ({
      async start() {},
      async initialize() {},
      async threadStart() { return { thread: { id: "codex-ev-1" } }; },
      async threadResume(p) {
        if (resumeBehavior === "inProgress") {
          return { thread: { id: p.threadId, turns: [{ id: "turn_still_running", status: "inProgress" }] } };
        }
        return { thread: { id: p.threadId } };
      },
      async turnInterrupt() {},
      async runTurn(p) {
        codexRunCount += 1;
        const turnId = `turn_ev_${codexRunCount}`;
        opts.onEvent({ type: "notification", method: "turn/started", params: { threadId: p.threadId, turn: { id: turnId, status: "inProgress" } } });
        if (p.text === "HANG_OLD_A") {
          return new Promise((resolve) => {
            hangResolveA = () => resolve({ status: "completed", completed: { id: turnId, status: "completed" }, text: "LATE_A", turnId, executionEnded: true });
          });
        }
        return { status: "completed", completed: { id: turnId, status: "completed" }, text: `ok:${p.text} big.bin short.txt`, turnId, executionEnded: true };
      },
      async close() { return { exited: true, processExitConfirmed: true, cleanupVerified: true }; },
    }),
    createGrok: () => ({
      initializeResult: { agentCapabilities: { promptCapabilities: { image: true } } },
      async start() {},
      async initialize() {},
      async sessionNew() { return { sessionId: "grok-ho-1" }; },
      async sessionLoad(p) { return { sessionId: p.sessionId }; },
      async sessionPrompt(p) { return { stopReason: "end_turn", text: `grok:${p.text}` }; },
      async close() { return { exited: true, processExitConfirmed: true, cleanupVerified: true }; },
    }),
    createPi: () => ({
      model: { id: "pi-short-err" },
      capabilities: { image: true },
      async start() {},
      async initialize() {},
      async sessionNew() { return { sessionId: "pi-short-1" }; },
      async sessionLoad(p) { return { sessionId: p.sessionId }; },
      async sessionPrompt() {
        throw Object.assign(new Error("bad request"), { code: "PI_IMAGE_UNSUPPORTED", statusCode: 400 });
      },
      async close() { return { exited: true, processExitConfirmed: true, cleanupVerified: true }; },
    }),
  }));
  t.after(async () => {
    hangResolveA?.();
    await relay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  relay.patchSettings({ autoCollectArtifacts: false, maxConcurrentTasks: 4, maxConcurrentPerEngine: 4 });

  // 1. #21a: Native resume reporting prior turnId is STILL inProgress -> refuses overlapping dispatch!
  const sActive = relay.createSession({ project, engine: "codex", executionMode: "project" });
  sActive.nativeId = "codex-active-1";
  sActive.nativeIds = { codex: "codex-active-1" };
  sActive.unverifiedRestartRecovery = { engine: "codex", nativeId: "codex-active-1", turnId: "turn_still_running", at: relay.now() };
  resumeBehavior = "inProgress";
  const runsBeforeActive = codexRunCount;
  await relay.send(sActive.id, "SHOULD_BLOCK_ACTIVE");
  assert.equal(codexRunCount, runsBeforeActive, "must NOT call runTurn when native resume reports prior turnId inProgress");
  assert.equal(relay.getSession(sActive.id).messages.at(-1).status, "failed");
  assert.ok(relay.getSession(sActive.id).unverifiedRestartRecovery, "unverifiedRestartRecovery must stay intact");

  // 2. #21a-2: A cleanly completed turn with no live overlapping native turn clears unverifiedRestartRecovery
  // (preventing permanent poisoning on Antigravity ACP / Claude / Pi / unreported Codex turns).
  resumeBehavior = "normal";
  const sNoBasis = relay.createSession({ project, engine: "codex", executionMode: "project" });
  sNoBasis.nativeId = "codex-nobasis-1";
  sNoBasis.nativeIds = { codex: "codex-nobasis-1" };
  sNoBasis.unverifiedRestartRecovery = { engine: "codex", nativeId: "codex-nobasis-1", turnId: "turn_unknown_1", at: relay.now() };
  await relay.send(sNoBasis.id, "NO_BASIS_CONT");
  const nbMsg = relay.getSession(sNoBasis.id).messages.at(-1);
  assert.equal(nbMsg.status, "completed");
  assert.equal(nbMsg.restartContinuityReconciled.sameNativeSession, true);
  assert.equal(relay.getSession(sNoBasis.id).unverifiedRestartRecovery, undefined, "cleanly completed turn with no active prior turn must clear marker");

  // 3. #21b: Normal turn captures workspaceBasis with mtimeMs for >2MB big.bin + short.txt;
  // same-length rewrite with updated mtimeMs is detected in changedPaths without permanent unverifiedPaths poisoning.
  const sBig = relay.createSession({ project, engine: "codex", executionMode: "project" });
  relay.store.state.artifacts["art_big"] = { id: "art_big", sessionId: sBig.id, relPath: "big.bin" };
  relay.store.state.artifacts["art_short"] = { id: "art_short", sessionId: sBig.id, relPath: "short.txt" };
  await relay.send(sBig.id, "SEED_BASIS");
  const bigBasis = sBig.messages.at(-1).workspaceBasis.files["big.bin"];
  assert.equal(bigBasis.bytes, BIG_SIZE);
  assert.equal(bigBasis.sha256, null);
  assert.ok(Number.isFinite(bigBasis.mtimeMs), "workspaceBasis must record mtimeMs for >2MB files");
  // Rewrite big.bin with SAME byte length (0x42 instead of 0x41) + bumped mtimeMs and modify short.txt
  fs.writeFileSync(bigPath, Buffer.alloc(BIG_SIZE, 0x42));
  const bumpedMtime = new Date(bigBasis.mtimeMs + 5000);
  fs.utimesSync(bigPath, bumpedMtime, bumpedMtime);
  fs.writeFileSync(shortPath, "v2-modified", "utf8");
  sBig.unverifiedRestartRecovery = { engine: "codex", nativeId: sBig.nativeId, turnId: "turn_big_crash", at: relay.now() };
  await relay.send(sBig.id, "AFTER_BIG_REWRITE");
  const bigRec = relay.getSession(sBig.id).messages.at(-1).restartContinuityReconciled;
  assert.deepEqual(bigRec.changedPaths.slice().sort(), ["big.bin", "short.txt"]);
  assert.equal(bigRec.unverifiedPaths, undefined);
  assert.equal(bigRec.workspaceChecked, true, "mtimeMs+bytes comparison on >2MB file must mark workspaceChecked=true");
  assert.equal(relay.getSession(sBig.id).unverifiedRestartRecovery, undefined, "cleanly completed turn must clear restart recovery marker");

  // 4. #20: Force-close hung A -> run & complete B -> resolve late A -> Codex context cursor stays at B (NEVER regresses to A!)
  const sCur = relay.createSession({ project, engine: "codex", executionMode: "project" });
  const sendA = relay.send(sCur.id, "HANG_OLD_A");
  await waitUntil(() => typeof hangResolveA === "function", 1000);
  await relay.stop(sCur.id);
  await waitUntil(() => relay.getSession(sCur.id).stopState === "unconfirmed", 500);
  await relay.confirmExecutionEnded(sCur.id);
  await relay.send(sCur.id, "TURN_B_OWNER");
  const msgB = relay.getSession(sCur.id).messages.at(-1);
  assert.equal(relay.getSession(sCur.id).contextCursors.codex.messageId, msgB.id);
  // Now late A resolves AFTER B completed!
  hangResolveA();
  await sendA;
  assert.equal(relay.getSession(sCur.id).contextCursors.codex.messageId, msgB.id, "late A must NEVER regress cursor from B back to A");
  assert.equal(relay.getSession(sCur.id).busy, false);

  // 5. #17: Handoff idempotency fingerprint checks extraText, imageAttachmentIds, executionMode across completed & legacy records
  // Use two distinct valid 1x1 PNGs (different pixel colors -> distinct SHA-256) so planHandoffImages keeps both!
  const PNG_1X1_B = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK9sAAAAASUVORK5CYII=",
    "base64",
  );
  const sHo = relay.createSession({ project, engine: "codex", executionMode: "project" });
  const img1 = relay.addAttachment(sHo.id, { name: "h1.png", mime: "image/png", data: PNG_1X1.toString("base64") });
  const img2 = relay.addAttachment(sHo.id, { name: "h2.png", mime: "image/png", data: PNG_1X1_B.toString("base64") });
  await relay.send(sHo.id, "WITH_TWO_IMAGES", { attachments: [img1.id, img2.id] });
  const srcMsg = sHo.messages.at(-1);
  const hoBase = {
    sourceMessageId: srcMsg.id,
    toEngine: "grok",
    extraText: "note-1",
    imageAttachmentIds: [img1.id, img2.id],
    executionMode: "project",
    clientRequestId: "ho-fp-1",
  };
  const ho1 = await relay.handoff(sHo.id, hoBase);
  await waitUntil(() => relay.getTask(ho1.task.id).status === "completed", 3000);
  // Identical retry reuses original task
  const hoSame = await relay.handoff(sHo.id, hoBase);
  assert.equal(hoSame.task.id, ho1.task.id);
  // Changing extraText, imageAttachmentIds (2 -> 1), or executionMode MUST return 409!
  await assert.rejects(relay.handoff(sHo.id, { ...hoBase, extraText: "note-2" }), { statusCode: 409 });
  await assert.rejects(relay.handoff(sHo.id, { ...hoBase, imageAttachmentIds: [img1.id] }), { statusCode: 409 });
  await assert.rejects(relay.handoff(sHo.id, { ...hoBase, executionMode: "full" }), { statusCode: 409 });
  // Legacy persisted task without stored fingerprint still rejects changed extraText/images/mode and accepts exact match!
  delete relay.store.state.tasks[ho1.task.id].handoff.fingerprint;
  const hoLegacySame = await relay.handoff(sHo.id, hoBase);
  assert.equal(hoLegacySame.task.id, ho1.task.id);
  await assert.rejects(relay.handoff(sHo.id, { ...hoBase, extraText: "note-changed-legacy" }), { statusCode: 409 });
  await assert.rejects(relay.handoff(sHo.id, { ...hoBase, imageAttachmentIds: [img1.id] }), { statusCode: 409 });
  await assert.rejects(relay.handoff(sHo.id, { ...hoBase, executionMode: "full" }), { statusCode: 409 });

  // 6. #6: Adapter returning PI_IMAGE_UNSUPPORTED with short text "bad request" preserves error code & restores editable draft + PNG!
  const sPiImg = relay.createSession({
    project,
    engine: "pi",
    sourceConnectionId: piSrc.id,
    sourceConnectionRevision: piSrc.revision,
    model: "pi-short-err",
    executionMode: "project",
  });
  const piImg = relay.addAttachment(sPiImg.id, { name: "short-err.png", mime: "image/png", data: PNG_1X1.toString("base64") });
  const piTask = relay.enqueueTask({
    sessionId: sPiImg.id,
    text: "INSPECT_SHORT_ERR_PNG",
    attachments: [piImg.id],
    clearDraft: true,
  });
  await waitUntil(() => relay.getTask(piTask.id).status === "failed", 3000);
  const piReply = relay.getSession(sPiImg.id).messages.at(-1);
  assert.equal(piReply.errorCode, "PI_IMAGE_UNSUPPORTED", "must preserve explicit PI_IMAGE_UNSUPPORTED over generic BAD_REQUEST");
  assert.equal(piReply.recoverableDraft?.text, "INSPECT_SHORT_ERR_PNG");
  assert.equal(piReply.recoverableDraft?.attachments?.[0]?.id, piImg.id);
  assert.equal(relay.getSession(sPiImg.id).draft, "INSPECT_SHORT_ERR_PNG");
  assert.equal(relay.getSession(sPiImg.id).draftAttachments?.[0]?.id, piImg.id);
});

test("Audit #12, #11, #9, #13 & #16 (Round 4): Deleted-team resume stays blocked (0 dispatches); slow-body old send after switch returns 409; switch replay is idempotent & empty cancel cannot abort C; rebind checks targetRevision; 2nd write fail on steer retry preserves accepted & 1 native call", async (t) => {
  const dir = tmpDir("audit-r4-core");
  const project = path.join(dir, "proj");
  fs.mkdirSync(project, { recursive: true });
  let activeServer = null;
  let activeRelay = null;
  const openReqs = [];
  t.after(async () => {
    for (const r of openReqs) { try { r.destroy(); } catch (_) {} }
    if (activeServer) {
      activeServer.closeAllConnections();
      await new Promise((r) => activeServer.close(r));
      activeServer = null;
    }
    if (activeRelay) {
      try { await activeRelay.close(); } catch (_) {}
      activeRelay = null;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const vault = createMemoryVault();
  let sources = createModelSources({ dataDir: path.join(dir, "data"), vault });
  const src = await sources.upsert({
    name: "PiR4",
    kind: "openai-compatible",
    api: "openai-completions",
    executionTopology: "direct",
    baseUrl: "https://example.invalid/v1",
    credential: "sk-r4-test",
    models: [
      { id: "m-a", name: "A", input: ["text", "image"] },
      { id: "m-b", name: "B", input: ["text", "image"] },
      { id: "m-c", name: "C", input: ["text", "image"] },
    ],
  });

  let codexSandboxes = [];
  let codexTurns = 0;
  let piSteerCalls = 0;
  let failSavesRemaining = 0;
  let armFailOnSteer = 0;
  let piTurnGate = null;
  let closeGate = null;
  let closeEntered = false;
  const makeRelayOpts = () => makeIsolatedRelayOpts(dir, {
    modelSources: sources,
    createCodex: () => ({
      async start() {},
      async initialize() {},
      async threadStart(p) { codexSandboxes.push(p.sandbox); return { thread: { id: "thr_codex_r4" } }; },
      async threadResume(p) { codexSandboxes.push(p.sandbox); return { thread: { id: p.threadId } }; },
      async runTurn(p) { codexTurns += 1; return { status: "completed", completed: { status: "completed" }, text: `codex:${p.text}`, turnId: `ct_${codexTurns}`, executionEnded: true }; },
      async close() {
        closeEntered = true;
        if (closeGate) await closeGate.promise;
        return { exited: true, processExitConfirmed: true, cleanupVerified: true };
      },
    }),
    createPi: (opts) => ({
      canSteer: true,
      model: { id: opts.model, input: ["text", "image"] },
      capabilities: { image: true },
      async start() {},
      async initialize() {},
      async sessionNew() { return { sessionId: "pi_r4_1" }; },
      async sessionLoad(p) { return { sessionId: p.sessionId }; },
      async sessionPrompt(p) {
        opts.onEvent?.({ type: "notification", method: "pi/event", params: { sessionId: "pi_r4_1", turnId: "pi_turn_r4_1", normalized: { kind: "turn_started", status: "running", sequence: 1 } } });
        if (piTurnGate) await piTurnGate.promise;
        return { status: "completed", text: `pi:${p.text}`, executionEnded: true };
      },
      async turnSteer(p) {
        piSteerCalls += 1;
        if (armFailOnSteer > 0) {
          failSavesRemaining = armFailOnSteer;
          armFailOnSteer = 0;
        }
        return { turnId: p.expectedTurnId };
      },
      async switchModel(p) {
        closeEntered = true;
        if (closeGate) await closeGate.promise;
        return { model: p.model };
      },
      async close() {
        closeEntered = true;
        if (closeGate) await closeGate.promise;
        return { exited: true, processExitConfirmed: true, cleanupVerified: true };
      },
    }),
  });

  // 1. #12: Frozen paused read-only team task survives team deletion & restart; resume MUST throw 409 TEAM_SPACE_DELETED with 0 dispatches!
  // Meanwhile a true personal legacy read-only task still migrates and resumes cleanly!
  let relay = createRelay(makeRelayOpts());
  activeRelay = relay;
  const createdSpace = relay.createSpace({ name: "DelTeam", folders: [project] });
  const team = createdSpace.space || createdSpace;
  const sTeam = relay.createSession({ project, engine: "codex", spaceId: team.id, executionMode: "read-only" });
  const sPers = relay.createSession({ project, engine: "codex", executionMode: "project" });
  relay.store.state.tasks.t_team_frozen = {
    id: "t_team_frozen", sessionId: sTeam.id, status: "paused", pausedReason: "restart",
    createdAt: "2026-11-30T00:00:00Z", updatedAt: "2026-11-30T00:00:00Z",
    input: { engine: "codex", text: "TEAM_FROZEN_RO", executionMode: "read-only", spaceId: team.id, memberSnapshot: { id: "mem_1", name: "Reviewer" } },
  };
  relay.store.state.tasks.t_pers_legacy = {
    id: "t_pers_legacy", sessionId: sPers.id, status: "paused", pausedReason: "restart",
    createdAt: "2026-11-30T00:00:01Z", updatedAt: "2026-11-30T00:00:01Z",
    input: { engine: "codex", text: "PERSONAL_LEGACY_RO", executionMode: "read-only" },
  };
  relay.store.save();
  relay.deleteSpace(team.id);
  await relay.close();
  activeRelay = null;

  sources = createModelSources({ dataDir: path.join(dir, "data"), vault });
  relay = createRelay(makeRelayOpts());
  activeRelay = relay;
  const server = createAppServer({ relay, publicDir: dir, port: 0, noModelCalls: false });
  activeServer = server;
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;

  assert.equal(relay.getTask("t_team_frozen").input.executionMode, "read-only");
  assert.throws(
    () => relay.resumeTask("t_team_frozen"),
    (err) => err.statusCode === 409 && err.code === "TEAM_SPACE_DELETED"
  );
  assert.equal(codexTurns, 0, "deleted-team task resume must never dispatch to Codex");
  assert.equal(relay.getTask("t_team_frozen").status, "paused");
  assert.equal(relay.getTask("t_team_frozen").input.executionMode, "read-only");

  // True personal legacy read-only task migrated to project and resumes cleanly with workspace-write!
  assert.equal(relay.getTask("t_pers_legacy").input.executionMode, "project");
  const resumedPers = relay.resumeTask("t_pers_legacy");
  await waitUntil(() => relay.getTask(resumedPers.id).status === "completed", 3000);
  assert.equal(codexTurns, 1);
  assert.equal(codexSandboxes.at(-1), "workspace-write");

  // 2. #11: Slow-body HTTP POST arrives while session is Codex (seq 0); Window B switches to Pi (seq 1);
  // slow Codex body finishes arriving -> MUST return 409 BINDING_SWITCHED_DURING_PREPARATION, 0 Codex runs, session stays Pi!
  const s11 = relay.createSession({ project, engine: "codex", executionMode: "project" });
  const sPeer = relay.createSession({ project, engine: "codex", executionMode: "project" });
  const slowPayload = JSON.stringify({ engine: "codex", text: "SLOW_OLD_CODEX", attachments: [] });
  const splitAt = Math.floor(slowPayload.length / 2);
  let slowResResolve;
  const slowResPromise = new Promise((res, rej) => { slowResResolve = { res, rej }; });
  slowResPromise.catch(() => {});
  const slowReq = http.request({
    host: "127.0.0.1",
    port,
    method: "POST",
    path: `/api/sessions/${s11.id}/tasks`,
    agent: false,
    headers: {
      Host: `127.0.0.1:${port}`,
      Origin: `http://127.0.0.1:${port}`,
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(slowPayload),
    },
  }, (res) => {
    const chunks = [];
    res.on("data", (c) => chunks.push(c));
    res.on("end", () => {
      const txt = Buffer.concat(chunks).toString("utf8");
      let json = null; try { json = JSON.parse(txt); } catch (_) {}
      slowResResolve.res({ status: res.statusCode, json, text: txt });
    });
  });
  openReqs.push(slowReq);
  slowReq.on("error", (e) => slowResResolve.rej(e));
  slowReq.write(slowPayload.slice(0, splitAt));
  await new Promise((r) => setTimeout(r, 40));

  // Window B switches s11 to Pi m-a while slow Codex request is still streaming its body!
  const swPi = await localHttpJson(port, "POST", `/api/sessions/${s11.id}/switch-execution`, {
    engine: "pi", sourceConnectionId: src.id, sourceConnectionRevision: src.revision, model: "m-a", executionMode: "project", clientRequestId: "sw-11-pi",
  });
  assert.equal(swPi.status, 200, `swPi failed: ${JSON.stringify(swPi.json)}`);
  assert.equal(relay.getSession(s11.id).engine, "pi");

  // Now finish sending the slow Codex request body!
  const codexBefore11 = codexTurns;
  slowReq.end(slowPayload.slice(splitAt));
  const slowRes = await slowResPromise;
  assert.equal(slowRes.status, 409, "slow-body old send after switch must return 409");
  assert.equal(slowRes.json?.code, "BINDING_SWITCHED_DURING_PREPARATION");
  assert.equal(codexTurns, codexBefore11, "old Codex send must never run after Pi switch");
  assert.equal(relay.getSession(s11.id).engine, "pi", "session must remain Pi");

  // Peer session remains unaffected
  const peerRes = await localHttpJson(port, "POST", `/api/sessions/${sPeer.id}/tasks`, { engine: "codex", text: "PEER_OK", attachments: [] });
  assert.equal(peerRes.status, 202);
  await waitUntil(() => relay.getTask(peerRes.json.task.id).status === "completed", 3000);

  // 3. #9: Switch B -> Switch C -> Replay B (same clientRequestId + body) returns replayed=true without overwriting C or bumping bindingSwitchSeq!
  // Also empty cancel {} while a switch is running returns stale reason='operation_identity_required' without aborting C!
  const swB = await localHttpJson(port, "POST", `/api/sessions/${s11.id}/switch-execution`, {
    engine: "pi", sourceConnectionId: src.id, sourceConnectionRevision: src.revision, model: "m-b", executionMode: "project", clientRequestId: "sw-replay-B",
  });
  assert.equal(swB.status, 200);
  const swC = await localHttpJson(port, "POST", `/api/sessions/${s11.id}/switch-execution`, {
    engine: "pi", sourceConnectionId: src.id, sourceConnectionRevision: src.revision, model: "m-c", executionMode: "project", clientRequestId: "sw-replay-C",
  });
  assert.equal(swC.status, 200);
  const seqAfterC = relay.getSession(s11.id).bindingSwitchSeq;
  const replayB = await localHttpJson(port, "POST", `/api/sessions/${s11.id}/switch-execution`, {
    engine: "pi", sourceConnectionId: src.id, sourceConnectionRevision: src.revision, model: "m-b", executionMode: "project", clientRequestId: "sw-replay-B",
  });
  assert.equal(replayB.status, 200);
  assert.equal(replayB.json.replayed, true);
  assert.equal(replayB.json.switched, false);
  assert.equal(replayB.json.operationId, swB.json.operationId);
  assert.equal(relay.getSession(s11.id).model, "m-c", "replaying old B must NEVER overwrite confirmed C");
  assert.equal(relay.getSession(s11.id).bindingSwitchSeq, seqAfterC, "replaying old B must NOT bump bindingSwitchSeq");

  // Warm Pi runtime and test empty cancel {} while switch to m-a is running
  await relay.send(s11.id, "warm pi for cancel");
  let releaseCancelGate;
  closeEntered = false;
  closeGate = { promise: new Promise((r) => { releaseCancelGate = r; }), resolve: () => releaseCancelGate?.() };
  const runningSw = localHttpJson(port, "POST", `/api/sessions/${s11.id}/switch-execution`, {
    engine: "pi", sourceConnectionId: src.id, sourceConnectionRevision: src.revision, model: "m-a", executionMode: "project", clientRequestId: "sw-active-A",
  });
  await waitUntil(() => closeEntered && relay.getSwitchExecutionStatus(s11.id).operation?.clientRequestId === "sw-active-A", 2000);
  const emptyCancel = await localHttpJson(port, "POST", `/api/sessions/${s11.id}/switch-execution/cancel`, {});
  assert.equal(emptyCancel.status, 200);
  assert.equal(emptyCancel.json.cancelled, false);
  assert.equal(emptyCancel.json.stale, true);
  assert.equal(emptyCancel.json.reason, "operation_identity_required");
  assert.equal(relay.getSwitchExecutionStatus(s11.id).operation?.status, "running", "empty cancel must NOT abort active switch");
  closeGate.resolve();
  closeGate = null;
  const doneActive = await runningSw;
  assert.equal(doneActive.status, 200);
  assert.equal(relay.getSession(s11.id).model, "m-a");

  // 4. #13: Rebind with stale targetRevision=2 when source is already at rev 3 returns 409 REBIND_VERSION_CONFLICT; rev 3 succeeds!
  const v2 = await sources.upsert({
    id: src.id, name: "PiR4 v2", kind: "openai-compatible", api: "openai-completions", executionTopology: "direct",
    baseUrl: "https://example.invalid/v1", expectedRevision: src.revision,
    models: [{ id: "m-a", name: "A", input: ["text", "image"] }, { id: "m-b", name: "B", input: ["text", "image"] }, { id: "m-c", name: "C", input: ["text", "image"] }],
  });
  const v3 = await sources.upsert({
    id: src.id, name: "PiR4 v3", kind: "openai-compatible", api: "openai-completions", executionTopology: "direct",
    baseUrl: "https://example.invalid/v1", expectedRevision: v2.revision,
    models: [{ id: "m-a", name: "A", input: ["text", "image"] }, { id: "m-b", name: "B", input: ["text", "image"] }, { id: "m-c", name: "C", input: ["text", "image"] }],
  });
  assert.equal(v3.revision, 3);
  const staleRebind = await localHttpJson(port, "POST", `/api/sessions/${s11.id}/pi-source/rebind`, { targetRevision: 2 });
  assert.equal(staleRebind.status, 409);
  assert.equal(staleRebind.json?.code, "REBIND_VERSION_CONFLICT");
  assert.equal(staleRebind.json?.currentRevision, 3);
  assert.equal(staleRebind.json?.targetRevision, 2);
  assert.equal(relay.getSession(s11.id).sourceConnectionRevision, 1, "stale rebind must leave session revision untouched");
  const okRebind = await localHttpJson(port, "POST", `/api/sessions/${s11.id}/pi-source/rebind`, { targetRevision: 3 });
  assert.equal(okRebind.status, 200);
  assert.equal(okRebind.json.toRevision, 3);
  assert.equal(relay.getSession(s11.id).sourceConnectionRevision, 3);

  // 5. #16: Second write failure during same-id steer retry STILL returns 503 with deliveryState='accepted' & nativeAccepted=true and 1 total native call!
  let releaseLivePi;
  piTurnGate = { promise: new Promise((r) => { releaseLivePi = r; }), resolve: () => releaseLivePi?.() };
  const liveTask = relay.enqueueTask({ sessionId: s11.id, text: "LIVE_PI_TURN" });
  await waitUntil(() => Boolean(relay.getJob(s11.id)?.turnId), 2000);
  const liveTurnId = relay.getJob(s11.id).turnId;
  const queuedSteerTask = relay.enqueueTask({ sessionId: s11.id, text: "STEER_DOUBLE_FAIL" });

  // Inject save failure AFTER native turnSteer accepts (first post-accept save fail + catch-best-effort + second retry save fail)
  const origSave = relay.store.save;
  let failMode = false;
  relay.store.save = function patchedSave(...args) {
    if (failMode || failSavesRemaining > 0) {
      if (failSavesRemaining > 0) failSavesRemaining -= 1;
      throw Object.assign(new Error("ENOSPC synthetic double failure"), { code: "STORE_DURABILITY_FAILED", statusCode: 503 });
    }
    return origSave.apply(this, args);
  };
  try {
    armFailOnSteer = 10; // fail post-accept save in relay + catch save in tasks
    const first503 = await localHttpJson(port, "POST", `/api/tasks/${queuedSteerTask.id}/steer`, {
      expectedTurnId: liveTurnId,
      clientRequestId: "steer-double-503",
    });
    assert.equal(first503.status, 503);
    assert.equal(first503.json.deliveryState, "accepted");
    assert.equal(first503.json.nativeAccepted, true);
    assert.equal(piSteerCalls, 1);

    // Same-id retry while disk STILL fails -> 2nd 503 MUST ALSO carry deliveryState='accepted' & nativeAccepted=true, 0 extra native calls!
    failSavesRemaining = 0;
    failMode = true;
    const second503 = await localHttpJson(port, "POST", `/api/tasks/${queuedSteerTask.id}/steer`, {
      expectedTurnId: liveTurnId,
      clientRequestId: "steer-double-503",
    });
    assert.equal(second503.status, 503);
    assert.equal(second503.json.deliveryState, "accepted", "2nd 503 on same-id retry must still carry deliveryState=accepted");
    assert.equal(second503.json.nativeAccepted, true, "2nd 503 on same-id retry must still carry nativeAccepted=true");
    assert.equal(piSteerCalls, 1, "must never call native turnSteer a second time");

    // Storage recovers -> 3rd retry succeeds 200 with total native calls STILL === 1!
    failMode = false;
    const okRetry = await localHttpJson(port, "POST", `/api/tasks/${queuedSteerTask.id}/steer`, {
      expectedTurnId: liveTurnId,
      clientRequestId: "steer-double-503",
    });
    assert.equal(okRetry.status, 200);
    assert.equal(okRetry.json.task.steerDelivery.state, "accepted");
    assert.equal(piSteerCalls, 1);
  } finally {
    failMode = false;
    failSavesRemaining = 0;
    armFailOnSteer = 0;
    relay.store.save = origSave;
    piTurnGate.resolve();
    piTurnGate = null;
    await waitUntil(() => relay.getTask(liveTask.id).status === "completed", 3000);
  }
});

test("Audit #6 (Round 4): Real bundled Pi SDK + real PiSdkAdapter + HTTP 400 PI_IMAGE_UNSUPPORTED/bad-request preserves errorCode, recoverableDraft, empty-draft auto-restore and newer-draft protection", async (t) => {
  const { PiSdkAdapter, detectPiRuntime } = require("../../probes/adapters/pi-sdk");
  const runtimePath = path.resolve(__dirname, "../../runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
  assert.equal(detectPiRuntime(runtimePath).compatible, true, "pinned Pi SDK must be present");

  const dir = tmpDir("audit-r4-pi-sdk-img");
  const project = path.join(dir, "proj");
  fs.mkdirSync(project, { recursive: true });
  let relayRef = null;
  t.after(async () => {
    if (relayRef) { try { await relayRef.close(); } catch (_) {} relayRef = null; }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const vault = createMemoryVault();
  let sources = createModelSources({ dataDir: path.join(dir, "data"), vault });
  const src = await sources.upsert({
    name: "RealPiImgSrc",
    kind: "openai-compatible",
    api: "openai-completions",
    executionTopology: "direct",
    baseUrl: "https://synthetic.invalid/v1",
    credential: "sk-synthetic-only",
    models: [{ id: "unknown-cap-model", name: "Unknown Cap Model" }], // NO input declared!
  });

  const providerRequests = [];
  const fakeFetch = async (_url, init) => {
    const parsed = JSON.parse(String(init?.body || "{}"));
    providerRequests.push(parsed);
    return new Response(
      JSON.stringify({ error: { code: "PI_IMAGE_UNSUPPORTED", message: "bad request" } }),
      { status: 400, headers: { "content-type": "application/json" } },
    );
  };

  const relay = createRelay(makeIsolatedRelayOpts(dir, {
    modelSources: sources,
    piRuntimePath: runtimePath,
    createPi: (opts) => new PiSdkAdapter({ ...opts, recoveryTransport: { fetch: fakeFetch } }),
  }));
  relayRef = relay;

  // Case 1: Empty draft -> auto-restores original text + PNG attachment + recoverableDraft
  const s1 = relay.createSession({
    project, engine: "pi", sourceConnectionId: src.id, sourceConnectionRevision: src.revision,
    model: "unknown-cap-model", executionMode: "project",
  });
  const img1 = relay.addAttachment(s1.id, { name: "real-sdk.png", mime: "image/png", data: PNG_1X1.toString("base64") });
  const t1 = relay.enqueueTask({ sessionId: s1.id, text: "REAL_SDK_IMAGE_CHECK", attachments: [img1.id], clearDraft: true });
  await waitUntil(() => relay.getTask(t1.id).status === "failed", 30000);

  assert.equal(providerRequests.length, 1, "provider must be called exactly once");
  assert.ok(JSON.stringify(providerRequests[0]).includes(PNG_1X1.toString("base64")), "provider must receive exact PNG base64 bytes");
  const reply1 = relay.getSession(s1.id).messages.at(-1);
  assert.equal(reply1.errorCode, "PI_IMAGE_UNSUPPORTED", "real Pi SDK HTTP 400 PI_IMAGE_UNSUPPORTED + bad request must NOT decay to UNKNOWN");
  assert.equal(reply1.errorInfo?.category, "unsupported_image");
  assert.equal(reply1.recoverableDraft?.text, "REAL_SDK_IMAGE_CHECK");
  assert.equal(reply1.recoverableDraft?.attachments?.[0]?.id, img1.id);
  assert.equal(relay.getSession(s1.id).draft, "REAL_SDK_IMAGE_CHECK");
  assert.equal(relay.getSession(s1.id).draftAttachments?.[0]?.id, img1.id);
  assert.deepEqual(relay.files.readBuffer(img1.id), PNG_1X1);

  // Case 2: User already typed a newer draft -> preserve newer draft while still providing recoverableDraft!
  const s2 = relay.createSession({
    project, engine: "pi", sourceConnectionId: src.id, sourceConnectionRevision: src.revision,
    model: "unknown-cap-model", executionMode: "project",
  });
  const img2 = relay.addAttachment(s2.id, { name: "real-sdk-2.png", mime: "image/png", data: PNG_1X1.toString("base64") });
  const t2 = relay.enqueueTask({ sessionId: s2.id, text: "OLD_IMG_PROMPT", attachments: [img2.id], clearDraft: true });
  relay.getSession(s2.id).draft = "USER_NEW_DRAFT_KEEP";
  await waitUntil(() => relay.getTask(t2.id).status === "failed", 30000);
  const reply2 = relay.getSession(s2.id).messages.at(-1);
  assert.equal(reply2.errorCode, "PI_IMAGE_UNSUPPORTED");
  assert.equal(reply2.recoverableDraft?.text, "OLD_IMG_PROMPT");
  assert.equal(relay.getSession(s2.id).draft, "USER_NEW_DRAFT_KEEP", "newer user draft must not be clobbered");
});

test("Audit #17, #21, #8, #23, #30 & #32 (Round 4): Handoff 6-field/no-fp/13-field upgrade & digest validation; restart mixed-thread guard & warm re-query; legacy source keeps inputSource; attachment index & backup durability; per-project revert journal isolation", async (t) => {
  const { createStore, emptyState, fileOf, lastGoodOf, loadState } = require("../lib/store");
  const { createAttachmentStore } = require("../lib/attachments");
  const { createRevertService } = require("../lib/revert");
  const { createRevertJournal } = require("../lib/revert-journal");

  const dir = tmpDir("audit-r4-durability");
  const projectA = path.join(dir, "proj-a");
  const projectB = path.join(dir, "proj-b");
  fs.mkdirSync(projectA, { recursive: true });
  fs.mkdirSync(projectB, { recursive: true });
  const relaysToClose = [];
  t.after(async () => {
    for (const r of relaysToClose) { try { await r.close(); } catch (_) {} }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1. #17: Upgrade compatibility across 6-field fingerprint, no fingerprint, and 13-field fingerprint + digest mismatch check after real persist & reopen!
  const hoDir = path.join(dir, "ho");
  fs.mkdirSync(hoDir, { recursive: true });
  const makeHoOpts = () => makeIsolatedRelayOpts(hoDir, {
    createCodex: () => ({
      async start() {}, async initialize() {},
      async threadStart() { return { thread: { id: "ho-codex-1" } }; },
      async threadResume(p) { return { thread: { id: p.threadId } }; },
      async runTurn(p) { return { status: "completed", completed: { status: "completed" }, text: `codex:${p.text}`, turnId: "t_ho", executionEnded: true }; },
      async close() { return { exited: true, processExitConfirmed: true, cleanupVerified: true }; },
    }),
    createGrok: () => ({
      initializeResult: { agentCapabilities: { promptCapabilities: { image: true } } },
      async start() {}, async initialize() {},
      async sessionNew() { return { sessionId: "ho-grok-1" }; },
      async sessionLoad(p) { return { sessionId: p.sessionId }; },
      async sessionPrompt(p) { return { stopReason: "end_turn", text: `grok:${p.text}` }; },
      async close() { return { exited: true, processExitConfirmed: true, cleanupVerified: true }; },
    }),
  });
  let rHo = createRelay(makeHoOpts());
  rHo.registry.imageCapabilities = async () => ({ image: true });
  // Two distinct valid 1x1 PNGs (different pixel bytes -> different SHA-256 so planHandoffImages does not dedupe them)
  const PNG_1X1_B = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const sHo = rHo.createSession({ project: projectA, engine: "codex", executionMode: "project" });
  const a1 = rHo.addAttachment(sHo.id, { name: "ho1.png", mime: "image/png", data: PNG_1X1.toString("base64") });
  const a2 = rHo.addAttachment(sHo.id, { name: "ho2.png", mime: "image/png", data: PNG_1X1_B.toString("base64") });
  await rHo.send(sHo.id, "seed ho", { attachments: [a1.id, a2.id] });
  const srcMsg = rHo.getSession(sHo.id).messages.filter(m => m.role === "agent").at(-1);
  const preview = rHo.previewHandoff(sHo.id, { sourceMessageId: srcMsg.id, toEngine: "grok", extraText: "orig-note", imageAttachmentIds: [a1.id, a2.id] });
  const reqBase = {
    sourceMessageId: srcMsg.id, toEngine: "grok", extraText: "orig-note",
    imageAttachmentIds: [a1.id, a2.id], imageSelectionDigest: preview.imageSelectionDigest,
    executionMode: "project", clientRequestId: "ho-upgrade-17",
  };
  const hoNew = await rHo.handoff(sHo.id, reqBase);
  await waitUntil(() => rHo.getTask(hoNew.task.id).status === "completed", 3000);
  // Write legacy 6-field fingerprint, persist, close, and reopen Relay!
  const legacyFp6 = JSON.stringify([srcMsg.id, "grok", null, null, null, null]);
  rHo.store.state.tasks[hoNew.task.id].handoff.fingerprint = legacyFp6;
  rHo.store.save();
  await rHo.close();

  rHo = createRelay(makeHoOpts());
  rHo.registry.imageCapabilities = async () => ({ image: true });
  relaysToClose.push(rHo);
  // Legacy 6-field: identical request succeeds & returns original task!
  const retry6 = await rHo.handoff(sHo.id, reqBase);
  assert.equal(retry6.task.id, hoNew.task.id, "identical retry on persisted 6-field fingerprint must return original task");
  // Legacy 6-field: mismatched imageSelectionDigest, extraText, images, or mode MUST be rejected (400/409)!
  await assert.rejects(rHo.handoff(sHo.id, { ...reqBase, imageSelectionDigest: "bad-digest" }), (e) => [400, 409].includes(e.statusCode));
  await assert.rejects(rHo.handoff(sHo.id, { ...reqBase, extraText: "other-note" }), { statusCode: 409 });
  await assert.rejects(rHo.handoff(sHo.id, { ...reqBase, imageAttachmentIds: [a1.id], imageSelectionDigest: rHo.previewHandoff(sHo.id, { sourceMessageId: srcMsg.id, toEngine: "grok", imageAttachmentIds: [a1.id] }).imageSelectionDigest }), { statusCode: 409 });
  await assert.rejects(rHo.handoff(sHo.id, { ...reqBase, executionMode: "full" }), { statusCode: 409 });

  // No-fingerprint legacy record: identical succeeds, mismatched imageSelectionDigest MUST be rejected (never 200)!
  delete rHo.store.state.tasks[hoNew.task.id].handoff.fingerprint;
  const retryNoFp = await rHo.handoff(sHo.id, reqBase);
  assert.equal(retryNoFp.task.id, hoNew.task.id);
  await assert.rejects(rHo.handoff(sHo.id, { ...reqBase, imageSelectionDigest: "bad-digest-no-fp" }), (e) => [400, 409].includes(e.statusCode));

  // 2. #21: (a) Mixed native thread status (priorTurn interrupted + another turn inProgress) blocks dispatch with 409;
  // (b) Warm runtime re-queries native thread status on subsequent send when recovery is still unverified!
  const r21Dir = path.join(dir, "r21");
  fs.mkdirSync(r21Dir, { recursive: true });
  let resumeMode = "mixed_active";
  let resumeCalls = 0;
  let dispatched21 = 0;
  const r21 = createRelay(makeIsolatedRelayOpts(r21Dir, {
    createCodex: () => ({
      async start() {}, async initialize() {},
      async threadStart() { return { thread: { id: "thr_21" } }; },
      async threadResume(p) {
        resumeCalls += 1;
        if (resumeMode === "mixed_active") {
          return { thread: { id: p.threadId, turns: [{ id: "turn_prior", status: "interrupted" }, { id: "turn_other_live", status: "inProgress" }] } };
        }
        if (resumeMode === "unreported") {
          return { thread: { id: p.threadId } };
        }
        return { thread: { id: p.threadId, turns: [{ id: "turn_prior", status: "interrupted" }] } };
      },
      async runTurn(p) { dispatched21 += 1; return { status: "completed", completed: { status: "completed" }, text: `ok:${p.text}`, turnId: `t_${dispatched21}`, executionEnded: true }; },
      async close() { return { exited: true, processExitConfirmed: true, cleanupVerified: true }; },
    }),
  }));
  relaysToClose.push(r21);
  const s21 = r21.createSession({ project: projectA, engine: "codex", executionMode: "project" });
  s21.nativeId = "thr_21";
  s21.nativeIds = { codex: "thr_21", grok: null };
  s21.unverifiedRestartRecovery = { engine: "codex", nativeId: "thr_21", turnId: "turn_prior", reason: "service_restarted" };

  // (a) Mixed active turn on same thread -> blocks dispatch!
  await r21.send(s21.id, "try during mixed active");
  assert.equal(dispatched21, 0, "must not dispatch when another turn on same thread is still active");
  assert.ok(r21.getSession(s21.id).unverifiedRestartRecovery, "recovery marker must remain set");

  // (b) 1st recovery after mixed_active with unreported (no active turns) completes and clears unverifiedRestartRecovery;
  // if unverifiedRestartRecovery is later present on a warm runtime, it re-queries threadResume before dispatching!
  resumeMode = "unreported";
  resumeCalls = 0;
  await r21.send(s21.id, "first unreported send");
  assert.equal(resumeCalls, 1);
  assert.equal(dispatched21, 1);
  assert.equal(r21.getSession(s21.id).unverifiedRestartRecovery, undefined, "cleanly completed turn with no active prior turn must clear recovery marker");

  // Re-attach an unverified marker on the still-warm runtime: warm runtime must re-query threadResume!
  s21.unverifiedRestartRecovery = { engine: "codex", nativeId: "thr_21", turnId: "turn_prior", reason: "service_restarted" };
  resumeMode = "terminal";
  await r21.send(s21.id, "second send re-queries warm runtime");
  assert.equal(resumeCalls, 2, "warm runtime must re-query native thread status while unverifiedRestartRecovery is still present");
  assert.equal(dispatched21, 2);
  assert.equal(r21.getSession(s21.id).unverifiedRestartRecovery, undefined, "verified terminal status on re-query must clear recovery marker");

  // 3. #8: Legacy client editing source name while preserving unchanged input array without inputSource keeps inputSource='endpoint' across reopen!
  const msDir = path.join(dir, "ms");
  fs.mkdirSync(msDir, { recursive: true });
  const msVault = createMemoryVault();
  const ms1 = createModelSources({ dataDir: msDir, vault: msVault });
  const createdMs = await ms1.upsert({
    name: "OrigName", kind: "openai-compatible", api: "openai-completions", executionTopology: "direct",
    baseUrl: "https://example.invalid/v1",
    models: [{ id: "m-end", name: "M End", input: ["text", "image"], inputSource: "endpoint" }],
  });
  await ms1.upsert({
    id: createdMs.id, name: "RenamedByLegacyClient", kind: "openai-compatible", api: "openai-completions", executionTopology: "direct",
    baseUrl: "https://example.invalid/v1", expectedRevision: createdMs.revision,
    models: [{ id: "m-end", name: "M End", input: ["text", "image"] }], // NO inputSource!
  });
  const ms2 = createModelSources({ dataDir: msDir, vault: msVault });
  assert.equal(ms2.get(createdMs.id).models[0].inputSource, "endpoint", "legacy client echoing unchanged input must preserve inputSource=endpoint");

  // 4. #23: Transient EACCES on attachments.json recovers cleanly without losing first attachment ID or upload receipt; persistent EACCES fails closed (503)!
  const attDir = path.join(dir, "att23");
  fs.mkdirSync(attDir, { recursive: true });
  const idxPath = path.join(attDir, "attachments.json");
  const up = (key) => ({ name: "img.png", mime: "image/png", data: PNG_1X1.toString("base64"), sessionId: "owner_23", currentIds: [], clientRequestId: key });
  const firstAtt = createAttachmentStore(attDir).add(up("k-first"));
  const origRead = fs.readFileSync.bind(fs);
  let injected = 0;
  let persistentBlock = false;
  const readStub = t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (file === idxPath && (persistentBlock || injected === 0)) {
      injected += 1;
      throw Object.assign(new Error("synthetic EACCES"), { code: "EACCES" });
    }
    return origRead(file, ...args);
  });
  let reopenedAtt;
  try {
    reopenedAtt = createAttachmentStore(attDir);
    // While still blocked, add() MUST fail closed with 503 ATTACHMENT_INDEX_UNAVAILABLE without clobbering attachments.json!
    persistentBlock = true;
    assert.throws(() => reopenedAtt.add(up("k-blocked")), (err) => err.statusCode === 503 && err.code === "ATTACHMENT_INDEX_UNAVAILABLE");
  } finally {
    persistentBlock = false;
    readStub.mock.restore();
  }
  const secondAtt = reopenedAtt.add(up("k-second"));
  const finalAtt = createAttachmentStore(attDir);
  assert.ok(finalAtt.get(firstAtt.id), "first attachment ID must survive transient index read failure");
  assert.equal(finalAtt.uploadReceipt("owner_23", "k-first")?.id, firstAtt.id, "first upload receipt must survive transient index read failure");
  assert.ok(finalAtt.get(secondAtt.id), "second attachment must also be indexed");

  // 5. #30: Corrupt '[]' state.json + valid .last-good -> recover -> ENOSPC on final rename preserves .last-good!
  const stDir = path.join(dir, "st30");
  fs.mkdirSync(stDir, { recursive: true });
  const mainFile = fileOf(stDir);
  const bakFile = lastGoodOf(stDir);
  const snap = emptyState();
  snap.sessions.s_keep = { id: "s_keep", title: "keep-me", messages: [] };
  fs.writeFileSync(bakFile, JSON.stringify(snap));
  fs.writeFileSync(mainFile, "[]");
  let renameFail = 0;
  const io30 = {
    ...fs,
    renameSync(from, to) {
      if (to === mainFile && renameFail === 0) {
        renameFail += 1;
        throw Object.assign(new Error("synthetic ENOSPC"), { code: "ENOSPC" });
      }
      return fs.renameSync(from, to);
    },
  };
  const store30 = createStore(stDir, { persistenceFs: io30 });
  try {
    assert.equal(store30.state.sessions.s_keep.title, "keep-me");
    assert.throws(() => store30.save(), { code: "STORE_DURABILITY_FAILED" });
  } finally {
    store30.close();
  }
  assert.equal(renameFail, 1);
  assert.equal(loadState(stDir).sessions.s_keep.title, "keep-me", "valid .last-good backup must survive failed save after recovery");

  // 6. #32: Corrupt project-tagged revert journal blocks Project A (503) while Project B remains available, and includeCorrupt lists diagnostics;
  // legacy untagged corrupt file fails closed for both projects (never silently skipped)!
  const rvDir = path.join(dir, "rv32");
  fs.mkdirSync(rvDir, { recursive: true });
  const rvRelay = { store: { dataDir: rvDir, state: {} } };
  createRevertService(rvRelay, {});
  const jDir = path.join(rvDir, "revert-journal");
  fs.mkdirSync(jDir, { recursive: true });
  const journal = createRevertJournal(rvDir);
  const taggedA = journal.newId(projectA);
  fs.writeFileSync(path.join(jDir, `${taggedA}.json`), "{");
  assert.throws(() => rvRelay.assertRevertProjectAvailable(projectA), { code: "REVERT_JOURNAL_UNAVAILABLE", statusCode: 503 });
  assert.doesNotThrow(() => rvRelay.assertRevertProjectAvailable(projectB), "unrelated Project B must not be blocked by Project A corrupt journal");
  const diag = rvRelay.getRevertRecoveries({ includeCorrupt: true });
  assert.equal(diag.corrupt.length, 1);
  assert.equal(diag.corrupt[0].recoveryId, taggedA);
  assert.equal(diag.corrupt[0].ownerScope, "project_tagged");

  // Legacy untagged corrupt file -> fails closed for BOTH projects!
  const untagged = journal.newId();
  fs.writeFileSync(path.join(jDir, `${untagged}.json`), "{");
  assert.throws(() => rvRelay.assertRevertProjectAvailable(projectB), { code: "REVERT_JOURNAL_UNAVAILABLE", statusCode: 503 });
});

test("Review Fixes (Round 5): Attachment index survives transient existsSync=false/EACCES; >16MiB Project-A corrupt journal never blocks Project-B; legacy handoff checks explicit-text extraText & multi-line notes; model source input:null clears manual override", async (t) => {
  const { createAttachmentStore } = require("../lib/attachments");
  const { createRevertService } = require("../lib/revert");
  const { createRevertJournal } = require("../lib/revert-journal");
  const { createModelSources, createMemoryVault } = require("../lib/model-sources");

  const dir = tmpDir("audit-r5-review-fixes");
  const projectA = path.join(dir, "proj-a");
  const projectB = path.join(dir, "proj-b");
  fs.mkdirSync(projectA, { recursive: true });
  fs.mkdirSync(projectB, { recursive: true });
  const relaysToClose = [];
  t.after(async () => {
    for (const r of relaysToClose) { try { await r.close(); } catch (_) {} }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1. P1-2: Attachment index is NOT wiped when startup existsSync returns false / transient non-ENOENT occurs
  const attDir = path.join(dir, "att-r5");
  fs.mkdirSync(attDir, { recursive: true });
  const att1 = createAttachmentStore(attDir);
  const savedRec = att1.add({
    sessionId: "s_att",
    name: "keep.txt",
    mime: "text/plain",
    data: Buffer.from("important-content").toString("base64"),
    clientRequestId: "req-keep-1",
  });
  const indexPath = path.join(attDir, "attachments.json");
  let injectFault = true;
  const origExists = fs.existsSync;
  const origRead = fs.readFileSync;
  t.mock.method(fs, "existsSync", function (p, ...rest) {
    if (injectFault && String(p) === indexPath) return false;
    return origExists.call(this, p, ...rest);
  });
  t.mock.method(fs, "readFileSync", function (p, ...rest) {
    if (injectFault && String(p) === indexPath) {
      throw Object.assign(new Error("synthetic transient EACCES"), { code: "EACCES" });
    }
    return origRead.call(this, p, ...rest);
  });
  const att2 = createAttachmentStore(attDir);
  // While fault persists, upload MUST fail closed (503) instead of overwriting attachments.json with {}!
  assert.throws(
    () => att2.add({ sessionId: "s_att", name: "new.txt", mime: "text/plain", data: Buffer.from("new").toString("base64") }),
    (err) => err.statusCode === 503 && err.code === "ATTACHMENT_INDEX_UNAVAILABLE",
  );
  // Once transient fault clears, old attachment ID and upload receipt remain intact!
  injectFault = false;
  assert.equal(att2.get(savedRec.id)?.id, savedRec.id);
  assert.equal(att2.uploadReceipt("s_att", "req-keep-1")?.id, savedRec.id);

  // 2. #32: >16 MiB corrupt manifest tagged for Project A must NOT cause 503 for Project B
  const rvDir = path.join(dir, "rv-big");
  fs.mkdirSync(rvDir, { recursive: true });
  const rvRelay = { store: { dataDir: rvDir, state: {} } };
  createRevertService(rvRelay, {});
  const jDir = path.join(rvDir, "revert-journal");
  fs.mkdirSync(jDir, { recursive: true });
  const journal = createRevertJournal(rvDir);
  const bigCorruptA = journal.newId(projectA);
  fs.writeFileSync(path.join(jDir, `${bigCorruptA}.json`), Buffer.alloc(17 * 1024 * 1024, 0x7b));
  assert.doesNotThrow(() => rvRelay.assertRevertProjectAvailable(projectB), "Project B must ignore >16 MiB corrupt manifest owned by Project A");
  assert.throws(() => rvRelay.assertRevertProjectAvailable(projectA), { statusCode: 503, code: "REVERT_JOURNAL_UNAVAILABLE" });
  const diag = rvRelay.getRevertRecoveries({ includeCorrupt: true });
  assert.equal(diag.corrupt.length, 1);
  assert.equal(diag.corrupt[0].recoveryId, bigCorruptA);

  // 3. #17: Legacy handoff replay (no fingerprint & 6-field fingerprint, without stored handoff.extraText)
  // rejects changed extraText with explicit text AND accepts identical multi-line extraText!
  const hoDir = path.join(dir, "ho-r5");
  fs.mkdirSync(hoDir, { recursive: true });
  const rHo = createRelay(makeIsolatedRelayOpts(hoDir, {
    createCodex: () => ({
      async start() {}, async initialize() {},
      async threadStart() { return { thread: { id: "ho-r5-c" } }; },
      async threadResume(p) { return { thread: { id: p.threadId } }; },
      async runTurn(p) { return { status: "completed", completed: { status: "completed" }, text: `codex:${p.text}`, turnId: "t_r5", executionEnded: true }; },
      async close() { return { exited: true, processExitConfirmed: true, cleanupVerified: true }; },
    }),
    createGrok: () => ({
      initializeResult: { agentCapabilities: { promptCapabilities: { image: true } } },
      async start() {}, async initialize() {},
      async sessionNew() { return { sessionId: "ho-r5-g" }; },
      async sessionLoad(p) { return { sessionId: p.sessionId }; },
      async sessionPrompt(p) { return { stopReason: "end_turn", text: `grok:${p.text}` }; },
      async close() { return { exited: true, processExitConfirmed: true, cleanupVerified: true }; },
    }),
  }));
  relaysToClose.push(rHo);
  const sHo = rHo.createSession({ project: projectA, engine: "codex", executionMode: "project" });
  await rHo.send(sHo.id, "seed r5");
  const srcMsg = rHo.getSession(sHo.id).messages.filter((m) => m.role === "agent").at(-1);

  // 3a. Multi-line extraText on legacy record (no fingerprint, no stored extraText)
  const multiNote = "第一行补充\n第二行补充";
  const multiReq = { sourceMessageId: srcMsg.id, toEngine: "grok", extraText: multiNote, executionMode: "project", clientRequestId: "ho-multiline-1" };
  const hoMulti = await rHo.handoff(sHo.id, multiReq);
  await waitUntil(() => rHo.getTask(hoMulti.task.id).status === "completed", 3000);
  delete rHo.store.state.tasks[hoMulti.task.id].handoff.fingerprint;
  delete rHo.store.state.tasks[hoMulti.task.id].handoff.extraText;
  const multiRetry = await rHo.handoff(sHo.id, multiReq);
  assert.equal(multiRetry.task.id, hoMulti.task.id, "identical multi-line extraText retry on legacy record must match");
  await assert.rejects(rHo.handoff(sHo.id, { ...multiReq, extraText: "第二行补充" }), { statusCode: 409 });
  await assert.rejects(rHo.handoff(sHo.id, { ...multiReq, extraText: "第一行补充\n改了第二行" }), { statusCode: 409 });

  // 3b. Explicit text + changed extraText on legacy record (6-field & no-fingerprint, without stored extraText)
  const expReq = { sourceMessageId: srcMsg.id, toEngine: "grok", text: "自定义显式正文", extraText: "显式附注A", executionMode: "project", clientRequestId: "ho-explicit-1" };
  const hoExp = await rHo.handoff(sHo.id, expReq);
  await waitUntil(() => rHo.getTask(hoExp.task.id).status === "completed", 3000);
  rHo.store.state.tasks[hoExp.task.id].handoff.fingerprint = JSON.stringify([srcMsg.id, "grok", "自定义显式正文", null, null, null]);
  delete rHo.store.state.tasks[hoExp.task.id].handoff.extraText;
  const expRetry = await rHo.handoff(sHo.id, expReq);
  assert.equal(expRetry.task.id, hoExp.task.id, "identical explicit text + extraText retry on 6-field legacy record must match");
  await assert.rejects(rHo.handoff(sHo.id, { ...expReq, extraText: "显式附注B" }), { statusCode: 409 });
  await assert.rejects(rHo.handoff(sHo.id, { sourceMessageId: srcMsg.id, toEngine: "grok", text: "自定义显式正文", executionMode: "project", clientRequestId: "ho-explicit-1" }), { statusCode: 409 });
  delete rHo.store.state.tasks[hoExp.task.id].handoff.fingerprint;
  await assert.rejects(rHo.handoff(sHo.id, { ...expReq, extraText: "显式附注B" }), { statusCode: 409 });

  // 4. #8: Model source input:null explicitly clears manual override, while omitting input still preserves it for legacy clients
  const msDir = path.join(dir, "ms-r5");
  fs.mkdirSync(msDir, { recursive: true });
  const msStore = createModelSources({ dataDir: msDir, vault: createMemoryVault() });
  t.after(() => msStore.close());
  const created = await msStore.upsert({
    name: "UndeclaredEndpoint",
    kind: "openai-compatible",
    executionTopology: "direct",
    baseUrl: "https://example.invalid/v1",
    api: "openai-completions",
    models: [{ id: "m1", name: "M1", input: ["text", "image"], inputSource: "user" }],
  });
  assert.deepEqual(created.models[0].input, ["text", "image"]);
  assert.equal(created.models[0].inputSource, "user");

  // Legacy client omitting `input` preserves existing override
  const preserved = await msStore.upsert({
    id: created.id,
    name: "UndeclaredEndpoint",
    kind: "openai-compatible",
    executionTopology: "direct",
    baseUrl: "https://example.invalid/v1",
    api: "openai-completions",
    models: [{ id: "m1", name: "M1" }],
  });
  assert.deepEqual(preserved.models[0].input, ["text", "image"]);
  assert.equal(preserved.models[0].inputSource, "user");

  // Explicit `input: null` clears override cleanly and persists without input/inputSource
  const cleared = await msStore.upsert({
    id: created.id,
    name: "UndeclaredEndpoint",
    kind: "openai-compatible",
    executionTopology: "direct",
    baseUrl: "https://example.invalid/v1",
    api: "openai-completions",
    models: [{ id: "m1", name: "M1", input: null }],
  });
  assert.equal(cleared.models[0].input, undefined);
  assert.equal(cleared.models[0].inputSource, undefined);
  assert.ok(cleared.revision > created.revision);
});

test("Review Fixes (Round 6): Revert journal write() & 33-record precheck isolate across projects; legacy handoff never borrows sibling task notes and accepts exact empty-note retries", async (t) => {
  const { createRevertService } = require("../lib/revert");
  const { createRevertJournal } = require("../lib/revert-journal");
  const dir = tmpDir("audit-r6-isolation");
  const projectA = path.join(dir, "proj-a");
  const projectB = path.join(dir, "proj-b");
  fs.mkdirSync(projectA, { recursive: true });
  fs.mkdirSync(projectB, { recursive: true });
  const relaysToClose = [];
  t.after(async () => {
    for (const r of relaysToClose) { try { await r.close(); } catch (_) {} }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1. P2-B: Project A has 16 MiB + 1 byte corrupt tagged manifest AND 33 small tagged manifests ->
  // Project B can BOTH precheck (listForProject) AND write its own valid recovery manifest!
  const rvDir = path.join(dir, "rv-r6");
  fs.mkdirSync(rvDir, { recursive: true });
  const rvRelay = { store: { dataDir: rvDir, state: {} } };
  createRevertService(rvRelay, {});
  const jDir = path.join(rvDir, "revert-journal");
  fs.mkdirSync(jDir, { recursive: true });
  const journal = createRevertJournal(rvDir);
  const bigA = journal.newId(projectA);
  fs.writeFileSync(path.join(jDir, `${bigA}.json`), Buffer.alloc(16 * 1024 * 1024 + 1, 0x7b));
  for (let i = 0; i < 33; i += 1) {
    const smallA = journal.newId(projectA);
    fs.writeFileSync(path.join(jDir, `${smallA}.json`), "{}");
  }
  assert.throws(() => rvRelay.assertRevertProjectAvailable(projectA), { statusCode: 503, code: "REVERT_JOURNAL_UNAVAILABLE" });
  assert.doesNotThrow(() => rvRelay.assertRevertProjectAvailable(projectB), "Project B precheck must not be blocked by 33 manifests in Project A");
  const idB = journal.newId(projectB);
  const createdAt = "2026-12-02T00:00:00.000Z";
  const writtenB = journal.write({
    version: 1,
    recoveryId: idB,
    phase: "prepared",
    taskId: "t_b",
    sessionId: "s_b",
    project: projectB,
    createdAt,
    oldMeta: {
      task: { revertedAt: { exists: false } },
      session: { rev: { exists: true, value: 1 }, updatedAt: { exists: true, value: createdAt }, lastActivityAt: { exists: false } },
    },
    message: { id: "m_b", role: "system", kind: "revert", taskId: "t_b", files: [{ relPath: "a.txt", action: "added", reverted: true }], createdAt, text: "已撤销这一轮的 1 个文件改动。" },
    entries: [{ relPath: "a.txt", action: "added", beforeSha256: null, afterSha256: "a".repeat(64) }],
  });
  assert.equal(writtenB.record.recoveryId, idB);
  assert.equal(journal.listForProject(projectB).length, 1);

  // 2. P2-D: Legacy handoff replay attribution without task-level handoff.extraText
  const hoDir = path.join(dir, "ho-r6");
  fs.mkdirSync(hoDir, { recursive: true });
  const rHo = createRelay(makeIsolatedRelayOpts(hoDir, {
    createCodex: () => ({
      async start() {}, async initialize() {},
      async threadStart() { return { thread: { id: "ho-r6-c" } }; },
      async threadResume(p) { return { thread: { id: p.threadId } }; },
      async runTurn(p) { return { status: "completed", completed: { status: "completed" }, text: `codex:${p.text}`, turnId: "t_r6", executionEnded: true }; },
      async close() { return { exited: true, processExitConfirmed: true, cleanupVerified: true }; },
    }),
    createGrok: () => ({
      initializeResult: { agentCapabilities: { promptCapabilities: { image: true } } },
      async start() {}, async initialize() {},
      async sessionNew() { return { sessionId: "ho-r6-g" }; },
      async sessionLoad(p) { return { sessionId: p.sessionId }; },
      async sessionPrompt(p) { return { stopReason: "end_turn", text: `grok:${p.text}` }; },
      async close() { return { exited: true, processExitConfirmed: true, cleanupVerified: true }; },
    }),
  }));
  relaysToClose.push(rHo);

  // 2a. Two legacy explicit-text handoffs with notes A and B:
  // Retrying T1 with note B MUST return 409 (never borrow T2's note)!
  const sExp = rHo.createSession({ project: projectA, engine: "codex", executionMode: "project" });
  await rHo.send(sExp.id, "seed exp");
  const srcExp = rHo.getSession(sExp.id).messages.filter((m) => m.role === "agent").at(-1);
  const req1 = { sourceMessageId: srcExp.id, toEngine: "grok", text: "正文1", extraText: "附注A", executionMode: "project", clientRequestId: "exp-r6-1" };
  const req2 = { sourceMessageId: srcExp.id, toEngine: "grok", text: "正文2", extraText: "附注B", executionMode: "project", clientRequestId: "exp-r6-2" };
  const ho1 = await rHo.handoff(sExp.id, req1);
  await waitUntil(() => rHo.getTask(ho1.task.id).status === "completed", 3000);
  const ho2 = await rHo.handoff(sExp.id, req2);
  await waitUntil(() => rHo.getTask(ho2.task.id).status === "completed", 3000);
  for (const tid of [ho1.task.id, ho2.task.id]) {
    delete rHo.store.state.tasks[tid].handoff.fingerprint;
    delete rHo.store.state.tasks[tid].handoff.extraText;
  }
  assert.equal((await rHo.handoff(sExp.id, req1)).task.id, ho1.task.id);
  assert.equal((await rHo.handoff(sExp.id, req2)).task.id, ho2.task.id);
  await assert.rejects(rHo.handoff(sExp.id, { ...req1, extraText: "附注B" }), { statusCode: 409 });
  await assert.rejects(rHo.handoff(sExp.id, { ...req2, extraText: "附注A" }), { statusCode: 409 });

  // 2b. Legacy auto-text handoffs: H1 (note A) -> H2 (EMPTY note) -> H3 (note B):
  // Exact retry of empty-note H2 MUST return H2 (NOT 409), while adding note A onto H2 MUST return 409!
  const sAuto = rHo.createSession({ project: projectA, engine: "codex", executionMode: "project" });
  await rHo.send(sAuto.id, "seed auto");
  const srcAuto = rHo.getSession(sAuto.id).messages.filter((m) => m.role === "agent").at(-1);
  const a1 = await rHo.handoff(sAuto.id, { sourceMessageId: srcAuto.id, toEngine: "grok", extraText: "首条附注A", executionMode: "project", clientRequestId: "auto-r6-1" });
  await waitUntil(() => rHo.getTask(a1.task.id).status === "completed", 3000);
  const a2Req = { sourceMessageId: srcAuto.id, toEngine: "grok", executionMode: "project", clientRequestId: "auto-r6-2" };
  const a2 = await rHo.handoff(sAuto.id, a2Req);
  await waitUntil(() => rHo.getTask(a2.task.id).status === "completed", 3000);
  const a3 = await rHo.handoff(sAuto.id, { sourceMessageId: srcAuto.id, toEngine: "grok", extraText: "后续附注B", executionMode: "project", clientRequestId: "auto-r6-3" });
  await waitUntil(() => rHo.getTask(a3.task.id).status === "completed", 3000);
  for (const tid of [a1.task.id, a2.task.id, a3.task.id]) {
    delete rHo.store.state.tasks[tid].handoff.fingerprint;
    delete rHo.store.state.tasks[tid].handoff.extraText;
  }
  const a2Retry = await rHo.handoff(sAuto.id, a2Req);
  assert.equal(a2Retry.task.id, a2.task.id, "exact retry of empty-note legacy handoff must succeed even after later handoffs added notes");
  await assert.rejects(rHo.handoff(sAuto.id, { ...a2Req, extraText: "首条附注A" }), { statusCode: 409 });
});
