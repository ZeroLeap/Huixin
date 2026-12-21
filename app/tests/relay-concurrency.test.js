"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { tmpDir, waitUntil: rawWaitUntil } = require("./helpers");
const waitUntil = (fn, ms = 5000) => rawWaitUntil(fn, ms);
const { createRelay } = require("../lib/relay");
const APPROVAL_REASON = "需要运行 npm test";

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

function fakeCodex(opts, index) {
  const adapter = {
    nativeId: `thr_concurrent_${index}`,
    canSteer: true,
    supportsSessionApproval: true,
    closed: 0,
    turns: [],
    interrupts: [],
    onEvent: opts.onEvent,
    onApproval: opts.onApproval,
    async start() {},
    async initialize() {},
    async threadStart() { return { thread: { id: this.nativeId } }; },
    async threadResume(p) { this.nativeId = p.threadId; },
    async close() {
      this.closed += 1;
      this.finish("interrupted");
    },
    async runTurn(p) {
      const pending = deferred();
      const turn = { id: `${this.nativeId}_turn_${this.turns.length + 1}`, p, pending };
      this.turns.push(turn);
      this.currentTurn = turn;
      this.onEvent({ type: "notification", method: "turn/started", params: {
        threadId: this.nativeId, turn: { id: turn.id, status: "inProgress" },
      } });
      return pending.promise;
    },
    finish(status = "completed", text = "done") {
      const turn = this.currentTurn;
      if (!turn || turn.settled) return;
      turn.settled = true;
      turn.pending.resolve({ status, text, turnId: turn.id, completed: { status } });
    },
    async turnInterrupt(p) {
      this.interrupts.push(p);
      if (this.interruptError) throw new Error(this.interruptError);
      this.finish("interrupted");
    },
    emit(delta) {
      this.onEvent({ type: "notification", method: "item/agentMessage/delta", params: {
        threadId: this.nativeId, turnId: this.currentTurn.id, itemId: "answer", delta,
      } });
    },
    approve(id = 70) {
      return this.onApproval({ id, method: "item/commandExecution/requestApproval", params: {
        threadId: this.nativeId, turnId: this.currentTurn.id, command: "dir", itemId: "command", reason: APPROVAL_REASON,
      } });
    },
  };
  return adapter;
}

function harness(t, extra = {}) {
  const adapters = [];
  let clock = Date.parse("2026-10-13T01:00:00Z");
  const relay = createRelay({
    dataDir: tmpDir("relay-concurrency"),
    resolveEngines: () => [],
    now: () => clock++,
    harnessScanner: {
      subscribe: () => () => {},
      peek: () => null,
      status: () => ({ scanning: false, scannedAt: null }),
      async close() {},
    },
    createCodex: (opts) => {
      const adapter = fakeCodex(opts, adapters.length + 1);
      adapters.push(adapter);
      if (extra.onCreate) extra.onCreate(adapter, adapters.length);
      return adapter;
    },
  });
  relay.patchSettings({ maxConcurrentTasks: 2, maxConcurrentPerEngine: 2, autoCollectArtifacts: false });
  t.after(async () => { await relay.close(); });
  return { relay, adapters, session: (name) => relay.createSession({
    engine: "codex", project: path.join(relay.store.dataDir, name),
  }) };
}

function response(session) {
  return [...session.messages].reverse().find((m) => m.role === "agent");
}

test("concurrent Relay jobs route streaming, approvals and stop to their own sessions", async (t) => {
  const { relay, adapters, session } = harness(t);
  const a = session("a");
  const b = session("b");
  const sendA = relay.send(a.id, "alpha");
  const sendB = relay.send(b.id, "beta");
  await waitUntil(() => adapters.length === 2 && adapters.every((x) => x.currentTurn));
  const [first, second] = adapters;
  assert.equal(relay.jobs.size, 2);
  assert.equal(relay.job.sessionId, a.id);
  assert.equal(relay.snapshot().runningTasks.length, 2);
  first.emit("A");
  second.emit("B");
  assert.equal(response(a).text, "A");
  assert.equal(response(b).text, "B");
  const approvalA = first.approve();
  const approvalB = second.approve();
  const cardA = response(a).approvals[0];
  const cardB = response(b).approvals[0];
  assert.throws(() => relay.respondApproval(b.id, cardA.id, "allow_once"), /已处理或不存在/);
  relay.respondApproval(a.id, cardA.id, "allow_session");
  assert.equal(await approvalA, "acceptForSession");
  assert.equal(cardA.scope, "session");
  assert.equal(cardA.decisionReason, "user");
  assert.equal(cardA.reason, APPROVAL_REASON);
  assert.equal(cardB.status, "pending");
  await relay.stop(a.id);
  await sendA;
  assert.equal(first.interrupts.length, 1);
  assert.equal(second.interrupts.length, 0);
  assert.equal(relay.getJob(a.id), null);
  assert.ok(relay.getJob(b.id));
  assert.equal(b.busy, true);
  second.emit("2");
  assert.equal(response(b).text, "B2");
  relay.respondApproval(b.id, cardB.id, "reject");
  assert.equal(await approvalB, "decline");
  second.finish();
  await sendB;
  assert.equal(relay.jobs.size, 0);
  assert.equal(cardB.decidedBy, "user");
  assert.equal(cardB.decisionReason, "user");
  assert.equal(cardB.reason, APPROVAL_REASON);
});

test("reusing a session adapter retains streaming and approval ownership beside another running job", async (t) => {
  const { relay, adapters, session } = harness(t);
  const a = session("a");
  const b = session("b");
  const sendA = relay.send(a.id, "first");
  const sendB = relay.send(b.id, "other");
  await waitUntil(() => adapters.length === 2 && adapters.every((x) => x.currentTurn));
  adapters[0].finish();
  await sendA;
  const again = relay.send(a.id, "second");
  await waitUntil(() => adapters[0].turns.length === 2);
  assert.equal(adapters.length, 2);
  assert.equal(adapters[1].closed, 0);
  adapters[0].emit("reused");
  assert.equal(response(a).text, "reused");
  assert.equal(response(b).text, "");
  const decision = adapters[0].approve();
  relay.respondApproval(a.id, response(a).approvals[0].id, "allow_once");
  assert.equal(await decision, "accept");
  await relay.stop(a.id);
  await again;
  adapters[1].finish();
  await sendB;
});

test("starting another session closes idle runtime without closing the running one", async (t) => {
  const { relay, adapters, session } = harness(t);
  // 允许保留的空闲环境设为 0，以验证下次启动仅回收空闲环境，不影响运行中的会话。
  relay.patchSettings({ maxIdleRuntimes: 0 });
  const a = session("a");
  const b = session("b");
  const c = session("c");
  const sendA = relay.send(a.id, "finish first");
  await waitUntil(() => adapters[0] && adapters[0].currentTurn);
  adapters[0].finish();
  await sendA;
  const sendB = relay.send(b.id, "keep running");
  await waitUntil(() => adapters[1] && adapters[1].currentTurn);
  assert.equal(adapters[0].closed, 1);
  const sendC = relay.send(c.id, "run concurrently");
  await waitUntil(() => adapters[2] && adapters[2].currentTurn);
  assert.equal(adapters[1].closed, 0);
  assert.equal(relay.runtimes.size, 2);
  adapters[1].finish();
  adapters[2].finish();
  await Promise.all([sendB, sendC]);
});

test("stopping an initializing session does not disturb another session runtime", async (t) => {
  const init = deferred();
  const { relay, adapters, session } = harness(t, { onCreate: (adapter, index) => {
    if (index === 2) adapter.initialize = () => init.promise;
  } });
  const a = session("a");
  const b = session("b");
  const sendA = relay.send(a.id, "running");
  await waitUntil(() => adapters[0] && adapters[0].currentTurn);
  const sendB = relay.send(b.id, "initializing");
  await waitUntil(() => adapters.length === 2);
  await relay.stop(b.id);
  init.resolve();
  await sendB;
  assert.equal(adapters[1].turns.length, 0);
  assert.equal(adapters[1].closed, 1);
  assert.equal(adapters[0].closed, 0);
  adapters[0].emit("still live");
  assert.equal(response(a).text, "still live");
  adapters[0].finish();
  await sendA;
});

test("closing Relay settles all sessions approvals and closes each active adapter once", async (t) => {
  const { relay, adapters, session } = harness(t);
  const a = session("a");
  const b = session("b");
  const sendA = relay.send(a.id, "one");
  const sendB = relay.send(b.id, "two");
  await waitUntil(() => adapters.length === 2 && adapters.every((x) => x.currentTurn));
  const approvalA = adapters[0].approve();
  const approvalB = adapters[1].approve();
  await relay.close();
  await relay.close();
  await Promise.all([sendA, sendB]);
  assert.equal(await approvalA, "decline");
  assert.equal(await approvalB, "decline");
  for (const s of [a, b]) {
    assert.equal(response(s).approvals[0].decidedBy, "system");
    assert.equal(response(s).approvals[0].decisionReason, "restart");
    assert.equal(response(s).approvals[0].reason, APPROVAL_REASON);
    assert.equal(response(s).status, "interrupted");
    assert.equal(s.busy, false);
  }
  assert.deepEqual(adapters.map((x) => x.closed), [1, 1]);
  assert.equal(relay.jobs.size, 0);
  assert.equal(relay.runtimes.size, 0);
});

test("maxConcurrentTasks 1 retains exclusive direct-send behavior", async (t) => {
  const { relay, adapters, session } = harness(t);
  relay.patchSettings({ maxConcurrentTasks: 1 });
  const a = session("a");
  const b = session("b");
  const sendA = relay.send(a.id, "one");
  await waitUntil(() => adapters[0] && adapters[0].currentTurn);
  await assert.rejects(relay.send(b.id, "two"), (err) => err.statusCode === 409);
  assert.equal(adapters.length, 1);
  adapters[0].finish();
  await sendA;
});

test("stop during an asynchronous beforeTurn snapshot prevents starting the native turn", async (t) => {
  const baseline = deferred();
  const entered = deferred();
  const { relay, adapters, session } = harness(t);
  relay.patchSettings({ autoCollectArtifacts: true });
  relay.beforeTurn = async () => { entered.resolve(); return baseline.promise; };
  relay.afterTurn = async () => {};
  const a = session("a");
  const sendA = relay.send(a.id, "do not run after cancellation");
  await entered.promise;
  await relay.stop(a.id);
  baseline.resolve({});
  await waitUntil(() => !a.busy || adapters[0].currentTurn);
  assert.equal(adapters[0].turns.length, 0, "a stopped baseline must never dispatch a native turn");
  await sendA;
  assert.equal(response(a).status, "interrupted");
});

test("turn-start notifications from another native thread do not replace the running job turn", async (t) => {
  const { relay, adapters, session } = harness(t);
  const a = session("a");
  const sendA = relay.send(a.id, "my native turn");
  await waitUntil(() => adapters[0] && adapters[0].currentTurn);
  const adapter = adapters[0];
  const expectedTurnId = relay.getJob(a.id).turnId;
  adapter.onEvent({ type: "notification", method: "turn/started", params: {
    threadId: "thr_other_session", turn: { id: "foreign_turn", status: "inProgress" },
  } });
  assert.equal(relay.getJob(a.id).turnId, expectedTurnId);
  adapter.emit("own reply");
  assert.equal(response(a).text, "own reply");
  adapter.finish();
  await sendA;
});

test("adding a project-file reference increments rev without updating real activity", async (t) => {
  const { relay, session } = harness(t);
  const a = session("a");
  fs.mkdirSync(a.project, { recursive: true });
  fs.writeFileSync(path.join(a.project, "note.txt"), "reference contents");
  const before = a.rev;
  const activity = a.lastActivityAt;
  relay.addReference(a.id, { path: "note.txt" });
  assert.ok(a.rev > before, "changing draftAttachments must advance the session revision");
  assert.equal(a.lastActivityAt, activity);
});

test("handoff only advances context through its card and preserves later source-engine queue results", async (t) => {
  const { relay, adapters } = harness(t);
  relay.store.state.connections.other = { id: "other", enabled: true, protocol: "codex", name: "Other" };
  const a = relay.createSession({ engine: "other", project: path.join(relay.store.dataDir, "a") });
  a.messages.push({ id: "original", role: "user", text: "ORIGINAL" }, {
    id: "source", role: "agent", engine: "other", status: "completed", text: "SOURCE",
  });
  const current = relay.send(a.id, "current source work");
  await waitUntil(() => adapters[0] && adapters[0].currentTurn);
  const earlier = relay.enqueueTask({ sessionId: a.id, engine: "other", text: "QUEUED_BEFORE_HANDOFF_AFTER_CARD" });
  const handed = await relay.handoff(a.id, { sourceMessageId: "source", toEngine: "codex", text: "SOURCE_ONLY" });
  const cardIndex = a.messages.findIndex((m) => m.id === handed.handoffMessage.id);
  assert.equal(a.engine, "other");
  adapters[0].finish();
  await current;
  await waitUntil(() => adapters[0].turns.length === 2);
  adapters[0].finish("completed", "RESULT_AFTER_CARD");
  await waitUntil(() => relay.getTask(earlier.id).status === "completed" && adapters[1] && adapters[1].currentTurn);
  assert.ok(a.messages.findIndex((m) => m.taskId === earlier.id) > cardIndex);
  assert.equal(adapters[1].turns[0].p.text, "SOURCE_ONLY");
  adapters[1].finish();
  await waitUntil(() => relay.getTask(handed.task.id).status === "completed");
  const following = relay.send(a.id, "NEXT_TARGET_ROUND");
  await waitUntil(() => adapters[1].turns.length === 2);
  assert.match(adapters[1].turns[1].p.text, /QUEUED_BEFORE_HANDOFF_AFTER_CARD|RESULT_AFTER_CARD/,
    "new source work after the handoff card must remain available to later target rounds");
  assert.equal(adapters[1].turns[1].p.text.includes("[Other]\nSOURCE"), false);
  adapters[1].finish();
  await following;
});

test("an asynchronous adapter factory resolving after shutdown never starts a new process", async (t) => {
  const factory = deferred();
  const entered = deferred();
  const { relay, adapters, session } = harness(t);
  const create = relay._createAdapter;
  let starts = 0;
  relay._createAdapter = async (...args) => {
    const adapter = await create(...args);
    adapter.start = async () => { starts += 1; };
    entered.resolve();
    await factory.promise;
    return adapter;
  };
  const a = session("a");
  const sending = relay.send(a.id, "factory still pending");
  await entered.promise;
  assert.equal(relay.getJob(a.id).adapter, null);
  await relay.close();
  factory.resolve();
  await sending;
  // Shutdown already settled the send. Drain the late factory's promise chain.
  assert.equal(starts, 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(starts, 0);
  assert.equal(adapters[0].closed, 1);
  assert.equal(response(a).status, "interrupted");
  assert.equal(relay.runtimes.size, 0);
});

test("shutdown during initialization does not close the same native adapter twice", async (t) => {
  const initializing = deferred();
  const entered = deferred();
  const { relay, adapters, session } = harness(t, { onCreate: (adapter) => {
    adapter.initialize = async () => { entered.resolve(); await initializing.promise; };
  } });
  const a = session("a");
  const sending = relay.send(a.id, "initializing at shutdown");
  await entered.promise;
  await relay.close();
  initializing.resolve();
  await sending;
  assert.equal(adapters[0].closed, 1);
  assert.equal(adapters[0].turns.length, 0);
  assert.equal(response(a).status, "interrupted");
});

function parallelWorkflow(relay, parent) {
  return relay.createWorkflow({
    sessionId: parent.id, name: "review team", autoStart: true,
    steps: [
      { engine: "codex", role: "left", text: "LEFT_INSTRUCTION", group: "research", executionMode: "read-only" },
      { engine: "codex", role: "right", text: "RIGHT_INSTRUCTION", group: "research", executionMode: "read-only" },
      { engine: "codex", role: "summary", text: "SUMMARIZE_CHILDREN", executionMode: "read-only" },
    ],
  });
}

test("parallel workflow children inherit parent context, update fanout and feed a parent summary", async (t) => {
  const { relay, adapters, session } = harness(t);
  const parent = session("parent");
  parent.messages.push({ id: "history-user", role: "user", text: "PARENT_CONTEXT_MARKER" }, {
    id: "history-agent", role: "agent", engine: "codex", status: "completed", text: "PARENT_RESULT_MARKER",
  });
  const workflow = parallelWorkflow(relay, parent);
  await waitUntil(() => adapters.length === 2 && adapters.every((x) => x.currentTurn));
  const fanout = parent.messages.find((m) => m.role === "fanout");
  assert.equal(relay.jobs.size, 2);
  assert.equal(fanout.children.length, 2);
  assert.ok(fanout.children.every((child) => child.status === "running"));
  const children = fanout.children.map((child) => relay.getSession(child.sessionId));
  assert.ok(children.every((child) => child.parentSessionId === parent.id && child.workflowId === workflow.id));
  assert.deepEqual(children.map((child) => child.stepIndex), [0, 1]);
  assert.ok(adapters.every((adapter) => adapter.turns[0].p.text.includes("PARENT_CONTEXT_MARKER")));
  assert.ok(adapters.every((adapter) => adapter.turns[0].p.text.includes("PARENT_RESULT_MARKER")));
  assert.equal(relay.listSessions().sessions.length, 1);
  assert.equal(relay.listSessions({ includeChildren: 1 }).sessions.length, 3);
  const rev = parent.rev;
  adapters[0].finish("completed", "LEFT_RESULT");
  await waitUntil(() => fanout.children[0].status === "completed");
  assert.equal(fanout.children[1].status, "running");
  assert.ok(parent.rev > rev);
  adapters[1].finish("completed", "RIGHT_RESULT");
  await waitUntil(() => adapters[2] && adapters[2].currentTurn);
  assert.ok(fanout.children.every((child) => child.status === "completed"));
  assert.match(adapters[2].turns[0].p.text, /并行步骤的结果：[\s\S]*LEFT_RESULT[\s\S]*RIGHT_RESULT/);
  // 同引擎不同角色的串行步骤各自使用独立子会话。汇总应运行在第 3 步的子会话中。
  const summarySession = relay.getSession(relay.getWorkflow(workflow.id).steps[2].sessionId);
  assert.equal(relay.job.sessionId, summarySession.id);
  assert.equal(summarySession.parentSessionId, parent.id);
  assert.equal(summarySession.workflowId, workflow.id);
  assert.equal(summarySession.stepIndex, 2);
  assert.ok(!children.some((child) => child.id === summarySession.id));
  adapters[2].finish();
  await waitUntil(() => relay.getWorkflow(workflow.id).status === "completed");
});

test("cancelling a parallel workflow also cancels a freshly queued external child continuation", async (t) => {
  const { relay, adapters, session } = harness(t);
  const parent = session("parent");
  const workflow = parallelWorkflow(relay, parent);
  await waitUntil(() => adapters.length === 2 && adapters.every((x) => x.currentTurn));
  adapters[0].finish("failed", "");
  await waitUntil(() => relay.getWorkflow(workflow.id).steps[0].status === "failed");
  assert.equal(relay.getWorkflow(workflow.id).status, "running", "one failed member must not stop its sibling");
  adapters[1].finish();
  await waitUntil(() => relay.getWorkflow(workflow.id).status === "paused");
  const oldTaskId = relay.getWorkflow(workflow.id).steps[0].taskId;
  const continuation = relay.resumeTask(oldTaskId);
  relay.cancelWorkflow(workflow.id);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(relay.getTask(continuation.id).status, "cancelled");
  assert.equal(adapters[0].turns.length, 1, "cancelled workflow continuation must never start another native turn");
  assert.equal(relay.getWorkflow(workflow.id).status, "cancelled");
});

test("new fanout activity uses the same injected clock as child task messages", async (t) => {
  const { relay, adapters, session } = harness(t);
  const parent = session("parent");
  const workflow = parallelWorkflow(relay, parent);
  const fanout = parent.messages.find((m) => m.role === "fanout");
  assert.match(fanout.createdAt, /^2026-10-13T01:00:00\./);
  assert.match(parent.lastActivityAt, /^2026-10-13T01:00:00\./);
  relay.cancelWorkflow(workflow.id);
  await waitUntil(() => !adapters.some((adapter) => adapter.currentTurn && !adapter.currentTurn.settled));
});

test("a future pending step cannot join an already running parallel group", async (t) => {
  const { relay, adapters, session } = harness(t);
  const parent = session("parent");
  const workflow = parallelWorkflow(relay, parent);
  await waitUntil(() => adapters.length === 2 && adapters.every((x) => x.currentTurn));
  const raw = relay.store.state.workflows[workflow.id];
  const activeGroupId = raw.activeGroupId;
  assert.throws(() => relay.patchWorkflowStep(workflow.id, 2, { group: "research" }),
    (err) => err.statusCode === 409, "running-group membership is fixed until all its tasks settle");
  assert.equal(raw.activeGroupId, activeGroupId);
  assert.equal(raw.steps[2].group, null);
  relay.cancelWorkflow(workflow.id);
});

test("deleting a pending separator cannot merge future steps into a running parallel group", async (t) => {
  const { relay, adapters, session } = harness(t);
  const parent = session("parent");
  const workflow = relay.createWorkflow({ sessionId: parent.id, autoStart: true, steps: [
    { engine: "codex", text: "a", group: "g" },
    { engine: "codex", text: "b", group: "g" },
    { engine: "codex", text: "separator" },
    { engine: "codex", text: "future", group: "g" },
  ] });
  await waitUntil(() => adapters.length === 2 && adapters.every((x) => x.currentTurn));
  assert.throws(() => relay.deleteWorkflowStep(workflow.id, 2), (err) => err.statusCode === 409,
    "deleting a separator must not change active parallel-group membership");
  assert.equal(relay.getWorkflow(workflow.id).steps.length, 4);
  relay.cancelWorkflow(workflow.id);
});

test("cancelled workflow fanout preserves child stopping status until native interruption settles", async (t) => {
  const interrupt = deferred();
  const { relay, adapters, session } = harness(t, { onCreate: (adapter) => {
    adapter.turnInterrupt = async (p) => {
      adapter.interrupts.push(p);
      await interrupt.promise;
      adapter.finish("interrupted");
    };
  } });
  t.after(() => interrupt.resolve());
  const parent = session("parent");
  const workflow = parallelWorkflow(relay, parent);
  await waitUntil(() => adapters.length === 2 && adapters.every((x) => x.currentTurn));
  relay.cancelWorkflow(workflow.id);
  const fanout = parent.messages.find((m) => m.role === "fanout");
  const tasks = relay.listTasks({ workflowId: workflow.id }).tasks;
  assert.ok(tasks.every((task) => task.status === "stopping"));
  assert.ok(fanout.children.every((child) => child.status === "stopping"),
    "a cancel request cannot claim children have stopped while native interruption is pending");
  interrupt.resolve();
  await waitUntil(() => relay.jobs.size === 0);
  assert.equal(relay.getWorkflow(workflow.id).status, "cancelled");
});

test("parallel children receive previously sent parent text attachments with the transferred history", async (t) => {
  const { relay, adapters, session } = harness(t);
  const parent = session("parent");
  const file = relay.addAttachment(parent.id, {
    name: "data.txt", mime: "text/plain", data: Buffer.from("FILE_CONTEXT_CONTENT_MARKER").toString("base64"),
  });
  const earlier = relay.send(parent.id, "analyze the attached data", { attachments: [file.id] });
  await waitUntil(() => adapters[0] && adapters[0].currentTurn);
  assert.ok(JSON.stringify(adapters[0].turns[0].p.input).includes("FILE_CONTEXT_CONTENT_MARKER"));
  adapters[0].finish();
  await earlier;
  const workflow = parallelWorkflow(relay, parent);
  await waitUntil(() => adapters.length === 3 && adapters[1].currentTurn && adapters[2].currentTurn);
  for (const adapter of adapters.slice(1)) {
    assert.ok(JSON.stringify(adapter.turns[0].p.input).includes("FILE_CONTEXT_CONTENT_MARKER"),
      "parent history transfer must include a sent text attachment's content, not just its filename");
  }
  relay.cancelWorkflow(workflow.id);
});

test("editing a failed Codex child to ACP rechecks cached parent image attachment capability", async (t) => {
  const { relay, adapters, session } = harness(t);
  const parent = session("parent");
  const image = relay.addAttachment(parent.id, {
    name: "screen.png", mime: "image/png", data: Buffer.from("89504e470d0a1a0a", "hex").toString("base64"),
  });
  const earlier = relay.send(parent.id, "consider this image", { attachments: [image.id] });
  await waitUntil(() => adapters[0] && adapters[0].currentTurn);
  adapters[0].finish();
  await earlier;
  const workflow = parallelWorkflow(relay, parent);
  await waitUntil(() => adapters.length === 3 && adapters[1].currentTurn && adapters[2].currentTurn);
  const leftNativeId = relay.getSession(relay.getWorkflow(workflow.id).steps[0].sessionId).nativeId;
  const left = adapters.find((adapter) => adapter.nativeId === leftNativeId);
  const right = adapters.slice(1).find((adapter) => adapter !== left);
  assert.equal(left.turns[0].p.input.some((part) => part.type === "localImage"), false,
    "unselected historical parent images are never auto-forwarded to workflow children");
  assert.match(left.turns[0].p.input.find((part) => part.type === "text").text, /历史图片未明确选择.*screen\.png/);
  left.finish("failed", "");
  right.finish();
  await waitUntil(() => relay.getWorkflow(workflow.id).status === "paused");
  const originalCreate = (typeof relay.registry.createAsync === "function"
    ? relay.registry.createAsync : relay.registry.create).bind(relay.registry);
  const acpResult = deferred();
  const acpCalls = [];
  const createFake = (engine, opts) => engine !== "grok" ? originalCreate(engine, opts) : {
    canSteer: false,
    async start() {}, async initialize() {},
    async sessionNew() { return { sessionId: "acp_child_switch" }; },
    async sessionLoad() {},
    async sessionPrompt(p) { acpCalls.push(p); return acpResult.promise; },
    sessionCancel() { acpResult.resolve({ status: "interrupted", completed: { status: "interrupted" } }); },
    async close() { acpResult.resolve({ status: "interrupted", completed: { status: "interrupted" } }); },
  };
  relay.registry.create = createFake;
  relay.registry.createAsync = createFake;
  relay.patchWorkflowStep(workflow.id, 0, { engine: "grok" });
  relay.resumeWorkflow(workflow.id);
  await waitUntil(() => acpCalls.length || relay.getWorkflow(workflow.id).steps[0].status === "failed");
  assert.equal(acpCalls.length, 1, "switching to ACP must skip old copied images and still dispatch the supported text turn");
  assert.match(acpCalls[0].text, /screen\.png/);
  acpResult.resolve({ status: "completed", completed: { status: "completed" }, text: "ACP result" });
  relay.cancelWorkflow(workflow.id);
});

test("paused parallel workflow cannot resume members before their afterTurn cleanup settles", async (t) => {
  const artifacts = deferred();
  const entered = [];
  const { relay, adapters, session } = harness(t);
  relay.patchSettings({ autoCollectArtifacts: true });
  relay.beforeTurn = async () => ({});
  relay.afterTurn = async (child) => {
    relay.emitSession(child);
    entered.push(child.id);
    await artifacts.promise;
  };
  t.after(() => artifacts.resolve());
  const parent = session("parent");
  const workflow = parallelWorkflow(relay, parent);
  await waitUntil(() => adapters.length === 2 && adapters.every((x) => x.currentTurn));
  adapters[0].finish();
  adapters[1].finish();
  await waitUntil(() => entered.length === 2);
  assert.ok(relay.listTasks({ workflowId: workflow.id }).tasks.every((task) => task.status === "completed"));
  assert.ok(relay.getWorkflow(workflow.id).steps.slice(0, 2).every((step) => step.status === "running"));
  relay.pauseWorkflow(workflow.id);
  const ids = relay.getWorkflow(workflow.id).steps.map((step) => step.taskId);
  assert.throws(() => relay.resumeWorkflow(workflow.id), (err) => err.statusCode === 409,
    "terminal native tasks still own their group while artifact cleanup is pending");
  assert.deepEqual(relay.getWorkflow(workflow.id).steps.map((step) => step.taskId), ids);
  artifacts.resolve();
  await waitUntil(() => relay.jobs.size === 0);
  assert.equal(adapters.length, 2);
});

test("external queued continuation immediately updates its paused workflow fanout child", async (t) => {
  const { relay, adapters, session } = harness(t);
  const parent = session("parent");
  const workflow = parallelWorkflow(relay, parent);
  await waitUntil(() => adapters.length === 2 && adapters.every((x) => x.currentTurn));
  const step = relay.getWorkflow(workflow.id).steps[0];
  const nativeId = relay.getSession(step.sessionId).nativeId;
  const failed = adapters.find((adapter) => adapter.nativeId === nativeId);
  const sibling = adapters.find((adapter) => adapter !== failed);
  failed.finish("failed", "");
  sibling.finish();
  await waitUntil(() => relay.getWorkflow(workflow.id).status === "paused");
  relay.patchSettings({ maxConcurrentTasks: 1 });
  const busy = session("busy");
  const sending = relay.send(busy.id, "occupy the only task slot");
  await waitUntil(() => adapters[2] && adapters[2].currentTurn);
  const continuation = relay.resumeTask(step.taskId);
  assert.equal(relay.getTask(continuation.id).status, "queued");
  const fanout = parent.messages.find((message) => message.role === "fanout");
  assert.equal(fanout.children.find((child) => child.stepIndex === 0).status, "queued",
    "fanout must follow the new continuation while capacity keeps it queued");
  relay.cancelWorkflow(workflow.id);
  adapters[2].finish();
  await sending;
});
