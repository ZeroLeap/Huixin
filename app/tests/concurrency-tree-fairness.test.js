"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRelay } = require("../lib/relay");
const { tmpDir, waitUntil } = require("./helpers");

const deferred = () => {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
};

function createFixture(t, settingsPatch = {}) {
  const root = tmpDir("concurrency-tree");
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  const source = {
    id: "source",
    revision: 1,
    api: "openai-completions",
    baseUrl: "https://synthetic.invalid/v1",
    models: [{ id: "model-a", input: ["text"], contextWindow: 128000 }],
  };
  const adapters = [];
  const startedOrder = [];
  const relay = createRelay({
    dataDir: root,
    resolveEngines: () => [],
    skillRoots: [],
    mcpSources: [],
    integrationEnv: {},
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
    nativeHistory: { home: path.join(root, "empty-home"), roots: { codex: [], grok: [], claude: [], kimi: [], pi: [] } },
    modelSources: {
      get: id => (id === source.id ? source : null),
      listMetadata: () => [source],
      resolve: async () => ({ ...source, apiKey: "synthetic" }),
      getModels: async () => source.models,
      list: async () => [],
    },
    harnessScanner: { subscribe: () => () => {}, peek: () => [], status: () => ({ scanning: false }), async close() {} },
    createPi(opts) {
      const held = deferred();
      const adapter = {
        opts,
        currentModel: opts.model,
        model: { id: opts.model, input: ["text"] },
        capabilities: { image: true },
        nativeId: `pi-conc-${adapters.length}`,
        turnId: `turn-conc-${adapters.length}`,
        inFlightRequests: 0,
        setExecutionMode({ executionMode }) { return { executionMode }; },
        async start() {},
        async initialize() {},
        async sessionNew() { return { sessionId: adapter.nativeId }; },
        async sessionLoad() { return { sessionId: adapter.nativeId }; },
        async sessionPrompt() {
          adapter.started = true;
          adapter.inFlightRequests = 1;
          startedOrder.push(opts.mhSessionId);
          opts.onEvent({
            type: "notification",
            method: "pi/event",
            params: { sessionId: adapter.nativeId, turnId: adapter.turnId, normalized: { kind: "turn_started", status: "running" } },
          });
          try {
            return await held.promise;
          } finally {
            adapter.inFlightRequests = 0;
          }
        },
        async sessionCancel() {
          adapter.cancelled = true;
          held.resolve({ status: "interrupted", interrupted: true, text: "", executionEnded: true, turnId: adapter.turnId });
        },
        async close() { await adapter.sessionCancel(); },
        finish(text = `done-${opts.mhSessionId}`) {
          held.resolve({ status: "completed", text, executionEnded: true, turnId: adapter.turnId });
        },
      };
      adapters.push(adapter);
      return adapter;
    },
  });
  relay.patchSettings({ autoCollectArtifacts: false, ...settingsPatch });
  t.after(async () => {
    for (const a of adapters) a.finish();
    await relay.close();
    const abs = path.resolve(root);
    assert.equal(path.dirname(abs), path.resolve(os.tmpdir()));
    fs.rmSync(abs, { recursive: true, force: true });
  });
  const makeSession = (title, mode = "read-only") => relay.createSession({
    title,
    engine: "pi",
    project,
    model: "model-a",
    sourceConnectionId: "source",
    sourceConnectionRevision: 1,
    executionMode: mode,
  });
  return { relay, project, adapters, startedOrder, makeSession };
}

test("serial limit=1 executes spawn+wait without deadlock and exposes waiting_children while retaining resident accounting", async t => {
  const f = createFixture(t, { maxConcurrentTasks: 1, maxConcurrentPerEngine: 1 });
  const parent = f.makeSession("Serial Parent", "project");
  const parentTask = f.relay.enqueueTask({ sessionId: parent.id, text: "serial spawn+wait", engine: "pi" });
  await waitUntil(() => f.adapters[0]?.started, 3000);
  const parentAdapter = f.adapters[0];
  const ctx = id => ({ nativeSessionId: parentAdapter.nativeId, turnId: parentAdapter.turnId, toolCallId: id });

  // 1) Spawn child while parent is still doing local work -> child stays queued under limit=1
  const spawned = await parentAdapter.opts.managedTools.spawnAgent(ctx("spawn-1"), {
    title: "Serial Child",
    instruction: "inspect read-only",
  });
  assert.equal(f.relay.getTask(spawned.taskId).status, "queued");
  assert.equal(f.relay.getTask(spawned.taskId).queueReason?.code, "global-limit");

  // 2) Parent calls waitAgents -> enters waiting_children, yields runnable slot to child!
  parentAdapter.inFlightRequests = 0;
  const waitPromise = parentAdapter.opts.managedTools.waitAgents(ctx("wait-1"), { sessionIds: [spawned.sessionId] });
  await waitUntil(() => f.adapters[1]?.started, 3000);

  const rtStatus = f.relay.runtimeStatus();
  const parentRt = rtStatus.runtimes.find(r => r.sessionId === parent.id);
  const childRt = rtStatus.runtimes.find(r => r.sessionId === spawned.sessionId);
  assert.equal(parentRt.state, "waiting_children");
  assert.equal(parentRt.slotYielded, true);
  assert.equal(childRt.state, "running");
  assert.deepEqual(rtStatus.concurrency.waitingChildrenSessions, [parent.id]);
  assert.equal(rtStatus.concurrency.runnableSlots.active, 1);
  assert.equal(rtStatus.concurrency.residentMemoryAndProcesses.waitingChildrenResidentCount, 1);
  assert.equal(f.relay.getTask(parentTask.id).waitingState, "waiting_children");

  // 3) Child finishes -> wakes same parent execution and clears waiting_children!
  f.adapters[1].finish("serial child output");
  const waited = await waitPromise;
  assert.equal(waited.children[0].status, "completed");
  assert.equal(waited.children[0].text, "serial child output");
  assert.equal(f.relay.runtimeStatus().runtimes.find(r => r.sessionId === parent.id).state, "running");
  assert.equal(f.relay.getTask(parentTask.id).waitingState, undefined);

  parentAdapter.finish("parent completed");
  await waitUntil(() => f.relay.getTask(parentTask.id).status === "completed", 3000);
});

test("true parallel child execution when slots >= 2 and subagentMaxConcurrency subdivides total budget", async t => {
  const f = createFixture(t, { maxConcurrentTasks: 3, maxConcurrentPerEngine: 3 });
  const parent = f.makeSession("Parallel Parent");
  const parentTask = f.relay.enqueueTask({ sessionId: parent.id, text: "parallel delegate", engine: "pi" });
  await waitUntil(() => f.adapters[0]?.started, 3000);
  const a0 = f.adapters[0];
  const ctx = id => ({ nativeSessionId: a0.nativeId, turnId: a0.turnId, toolCallId: id });

  const delegating = a0.opts.managedTools.delegateTasks(ctx("parallel-batch"), {
    tasks: [
      { title: "Parallel A", instruction: "part A" },
      { title: "Parallel B", instruction: "part B" },
    ],
  });
  // Both children start simultaneously before either finishes!
  await waitUntil(() => f.adapters.length === 3 && f.adapters[1].started && f.adapters[2].started, 3000);
  assert.equal(f.relay.runtimeStatus().concurrency.runnableSlots.active, 2);

  f.adapters[1].finish("out A");
  f.adapters[2].finish("out B");
  const res = await delegating;
  assert.deepEqual(res.children.map(c => c.text), ["out A", "out B"]);
  a0.finish("turn 1 done");
  await waitUntil(() => f.relay.getTask(parentTask.id).status === "completed", 3000);

  // Now set subagentMaxConcurrency = 1 on a fresh parent session: second child must queue with subagent-limit even though global limit is 3!
  f.relay.patchSettings({ subagentMaxConcurrency: 1 });
  const parent2 = f.makeSession("Capped Parent");
  const parentTask2 = f.relay.enqueueTask({ sessionId: parent2.id, text: "capped delegate", engine: "pi" });
  await waitUntil(() => f.adapters[3]?.started, 3000);
  const a3 = f.adapters[3];
  const ctx2 = id => ({ nativeSessionId: a3.nativeId, turnId: a3.turnId, toolCallId: id });
  const subCapped = a3.opts.managedTools.delegateTasks(ctx2("capped-batch"), {
    tasks: [
      { title: "Capped 1", instruction: "part 1" },
      { title: "Capped 2", instruction: "part 2" },
    ],
  });
  await waitUntil(() => f.adapters.length >= 5 && f.adapters[4].started, 3000);
  const queuedChildTask = Object.values(f.relay.store.state.tasks).find(tk => tk.status === "queued");
  assert.ok(queuedChildTask);
  assert.equal(queuedChildTask.queueReason?.code, "subagent-limit");
  f.adapters[4].finish("out 1");
  await waitUntil(() => f.adapters[5]?.started, 3000);
  f.adapters[5].finish("out 2");
  await subCapped;

  a3.finish("all done");
  await waitUntil(() => f.relay.getTask(parentTask2.id).status === "completed", 3000);
});

test("root-session tree fairness prevents a delegating tree from starving a peer root session and avoids double-counting yielded parents", async t => {
  const f = createFixture(t, { maxConcurrentTasks: 2, maxConcurrentPerEngine: 2 });
  const root1 = f.makeSession("Root 1");
  const blocker = f.makeSession("Slot 2 Blocker");
  const root2 = f.makeSession("Root 2");

  // 1) Root 1 occupies slot #1, Blocker occupies slot #2
  const t1 = f.relay.enqueueTask({ sessionId: root1.id, text: "root 1 work", engine: "pi" });
  const tb = f.relay.enqueueTask({ sessionId: blocker.id, text: "blocker work", engine: "pi" });
  await waitUntil(() => f.adapters.length === 2 && f.adapters.every(x => x.started), 3000);

  const aRoot1 = f.adapters.find(x => x.opts.mhSessionId === root1.id);
  const aBlocker = f.adapters.find(x => x.opts.mhSessionId === blocker.id);
  const ctx = id => ({ nativeSessionId: aRoot1.nativeId, turnId: aRoot1.turnId, toolCallId: id });

  // 2) Root 1 delegates 2 children: Child 1 takes Root 1's yielded slot #1, Child 2 queues!
  const delegating = aRoot1.opts.managedTools.delegateTasks(ctx("fair-batch"), {
    tasks: [
      { title: "R1 Child 1", instruction: "c1" },
      { title: "R1 Child 2", instruction: "c2" },
    ],
  });
  await waitUntil(() => f.adapters.length === 3 && f.adapters[2].started, 3000);

  // 3) Root 2 submits a task while Child 2 is ALSO queued!
  const t2 = f.relay.enqueueTask({ sessionId: root2.id, text: "root 2 independent work", engine: "pi" });
  assert.equal(f.relay.getTask(t2.id).status, "queued");

  // 4) Blocker finishes freeing slot #2 -> Root 2 (treeSeq=0) MUST beat R1 Child 2 (Root 1 already dispatched)!
  aBlocker.finish("blocker done");
  await waitUntil(() => f.relay.getTask(tb.id).status === "completed", 3000);
  await waitUntil(() => {
    const r2Adapter = f.adapters.find(x => x.opts.mhSessionId === root2.id);
    return Boolean(r2Adapter?.started);
  }, 3000);
  assert.equal(f.relay.getTask(t2.id).status, "running");

  // Finish remaining children & roots cleanly
  for (const ad of f.adapters) {
    if (ad !== aRoot1 && ad.started) ad.finish("ok");
  }
  await waitUntil(() => f.adapters.length === 5 && f.adapters[4].started, 3000);
  f.adapters[4].finish("ok");
  await delegating;
  aRoot1.finish("root1 done");
  await waitUntil(() => f.relay.getTask(t1.id).status === "completed" && f.relay.getTask(t2.id).status === "completed", 3000);
});

test("queue timeout expires unstarted queued tasks cleanly without conflating with run timeout", async t => {
  const f = createFixture(t, { maxConcurrentTasks: 1, maxConcurrentPerEngine: 1 });
  const s1 = f.makeSession("Busy Root");
  const s2 = f.makeSession("Queued Timeout Root");

  const running = f.relay.enqueueTask({ sessionId: s1.id, text: "occupy slot", engine: "pi" });
  await waitUntil(() => f.adapters[0]?.started, 3000);

  const expiring = f.relay.enqueueTask({ sessionId: s2.id, text: "will expire in queue", engine: "pi", queueTimeoutMs: 40 });
  assert.equal(expiring.status, "queued");
  assert.ok(expiring.queueDeadlineAt);

  await waitUntil(() => f.relay.getTask(expiring.id).status === "failed", 3000);
  const failedTask = f.relay.getTask(expiring.id);
  assert.equal(failedTask.errorCode, "TASK_QUEUE_TIMEOUT");
  assert.equal(failedTask.failureKind, "queue_timeout");
  assert.equal(failedTask.executionEnded, true);
  assert.equal(f.relay.getTask(running.id).status, "running");

  f.adapters[0].finish("done");
  await waitUntil(() => f.relay.getTask(running.id).status === "completed", 3000);
});
