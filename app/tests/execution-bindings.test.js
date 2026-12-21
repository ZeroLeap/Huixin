"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { normalizeSettings, loadState } = require("../lib/store");
const { snapshotInput, queueReason, createTaskScheduler } = require("../lib/tasks");
const { expandTeamSteps } = require("../lib/teams");
const { createRelay } = require("../lib/relay");
const { tmpDir, waitUntil: rawWaitUntil } = require("./helpers");
const waitUntil = (fn, ms = 5000) => rawWaitUntil(fn, ms);

function fixture(t) {
  const dir = tmpDir("execution-bindings");
  const turns = [], resumes = [];
  let serial = 0;
  const relay = createRelay({ dataDir: dir, artifactTimer: false, skillRoots: [], mcpSources: [],
    schedules: { timer: false }, resolveEngines: () => [],
    harnessScanner: { peek: () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {},
      status: () => ({ scanning: false }), async close() {} },
    createCodex(opts) {
      const adapter = { id: `native-${++serial}`, pending: null, async start() {}, async initialize() {},
        async threadStart() { return { thread: { id: adapter.id } }; },
        async threadResume(params) { adapter.id = params.threadId; resumes.push(adapter.id); },
        runTurn(input) { return new Promise(resolve => {
          adapter.pending = resolve;
          turns.push({ adapter, input });
          adapter.turnId = `turn-${turns.length}`;
          opts.onEvent({ type: "notification", method: "turn/started", params: { threadId: input.threadId, turn: { id: adapter.turnId } } });
        }); },
        finish(text, status = "completed") { if (!adapter.pending) return; const resolve = adapter.pending; adapter.pending = null;
          resolve({ text, status, completed: { status }, turnId: adapter.turnId }); },
        async turnInterrupt(target) {
          assert.deepEqual(target, { threadId: adapter.id, turnId: adapter.turnId });
          adapter.finish("cancelled", "interrupted");
        },
        async close() { adapter.finish("closed", "interrupted"); },
      }; return adapter;
    },
  });
  relay.patchSettings({ autoCollectArtifacts: false });
  t.after(async () => {
    await relay.close();
    const rel = path.relative(path.resolve(os.tmpdir()), path.resolve(dir));
    assert.ok(rel && !rel.startsWith("..") && !path.isAbsolute(rel));
    assert.match(path.basename(dir), /^agent-relay-app-execution-bindings-/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { relay, dir, turns, resumes };
}

test("settings retain binding references and scoped limits without copying credentials", () => {
  const settings = normalizeSettings({ engineConcurrencyLimits: { pi: 4 }, sourceConcurrencyLimits: { shared: 2 }, accountConcurrencyLimits: { "local-native": 1 },
    idleRuntimeTtlMs: 0, maxIdleRuntimes: 0,
    agentDefaults: { pi: { model: "model-a", sourceConnectionId: "source-a", apiKey: "SECRET" } },
    teams: [{ id: "mix", steps: [{ engine: "pi", role: "build", sourceConnectionId: "source-a", password: "SECRET" }] }],
  });
  assert.equal(settings.agentDefaults.pi.sourceConnectionId, "source-a");
  assert.equal(settings.idleRuntimeTtlMs, 0); assert.equal(settings.maxIdleRuntimes, 0);
  assert.deepEqual(settings.engineConcurrencyLimits, { pi: 4 });
  assert.equal(expandTeamSteps(settings.teams[0], "task")[0].sourceConnectionId, "source-a");
  assert.equal(JSON.stringify(settings).includes("SECRET"), false);
});

test("snapshot chooses explicit or session source binding and rejects unsupported native account aliases", () => {
  const session = { engine: "pi", sourceConnectionId: "session-source" };
  const settings = normalizeSettings({ agentDefaults: { pi: { sourceConnectionId: "default-source" } } });
  assert.equal(snapshotInput({ text: "go" }, session, settings, {}).sourceConnectionId, "session-source");
  assert.equal(snapshotInput({ text: "go", sourceConnectionId: "explicit" }, session, settings, {}).sourceConnectionId, "explicit");
  assert.equal(snapshotInput({ text: "go", engine: "codex" }, session, settings, {}).accountConnectionId, "local-native");
  assert.throws(() => snapshotInput({ text: "go", engine: "codex", accountConnectionId: "second-login" }, session, settings, {}), error => error.statusCode === 400);
  assert.throws(() => snapshotInput({ sourceConnectionId: { apiKey: "x" } }, session, settings, {}), error => error.statusCode === 400);
  assert.throws(() => snapshotInput({ engine: "codex", sourceConnectionId: "source-a" }, session, settings, {}), error => error.statusCode === 400);
  assert.throws(() => snapshotInput({ sourceConnectionRevision: "2" }, session, settings, {}), error => error.statusCode === 400);
  assert.throws(() => snapshotInput({ accountConnectionId: "pretend-second-account" }, session, settings, {}), error => error.statusCode === 400);
});

test("queue checks global, per-engine, shared-source and shared-account limits including reservations", () => {
  const settings = normalizeSettings({ maxConcurrentTasks: 8, maxConcurrentPerEngine: 1, engineConcurrencyLimits: { pi: 3, codex: 2 }, sourceConcurrencyLimits: { shared: 1 }, accountConcurrencyLimits: { "local-native": 1 } });
  const reservation = { sessionId: "s1", engine: "pi", sourceConnectionId: "shared" };
  assert.deepEqual(queueReason({ engine: "pi", sourceConnectionId: "shared" }, "s2", settings, [reservation], {}), { code: "source-limit", sourceConnectionId: "shared", limit: 1 });
  assert.equal(queueReason({ engine: "pi", sourceConnectionId: "other" }, "s2", settings, [reservation], {}), null);
  assert.equal(queueReason({ engine: "grok" }, "s2", settings, [{ sessionId: "s1", engine: "codex", accountConnectionId: "local-native" }], {}).code, "account-limit");
  assert.equal(queueReason({ engine: "grok" }, "s2", { ...settings, accountConcurrencyLimits: {} }, [{ sessionId: "s1", engine: "grok" }], {}).code, "engine-limit");
});

test("settings patch validates limits and idle retention atomically", t => {
  const { relay } = fixture(t);
  for (const patch of [{ engineConcurrencyLimits: { pi: 0 } }, { sourceConcurrencyLimits: [] }, { accountConcurrencyLimits: { a: 1.2 } }, { idleRuntimeTtlMs: -1 }, { maxIdleRuntimes: 33 }]) {
    assert.throws(() => relay.patchSettings(patch), error => error.statusCode === 400);
  }
  const result = relay.patchSettings({ maxConcurrentTasks: 4, engineConcurrencyLimits: { pi: 2 }, idleRuntimeTtlMs: 0, maxIdleRuntimes: 0 });
  assert.deepEqual(result.engineConcurrencyLimits, { pi: 2 }); assert.equal(result.idleRuntimeTtlMs, 0);
});

test("queued tasks freeze metadata revision without reading credentials", async t => {
  const state = { settings: normalizeSettings({ maxConcurrentTasks: 1 }), sessions: { s: { id: "s", engine: "pi", sourceConnectionId: "source-a", busy: true } }, tasks: {}, projects: {} };
  let revision = 2, sent = null;
  const relay = { store: { state, save() {} }, jobs: new Map(), getSession: id => state.sessions[id],
    // 入队时会按来源协议与精确模型冻结 Pi 请求输出策略（pi-output-policy.js），合成来源须像真实来源一样带 api 与 models。
    modelSources: { get: () => ({ id: "source-a", revision, api: "openai-completions", models: [{ id: "model-a" }] }), resolve: () => { throw Error("must not read credentials"); } },
    async send(id, text, extra) { sent = extra; throw Object.assign(Error("source changed"), { statusCode: 409 }); },
  };
  const scheduler = createTaskScheduler(relay, {}); t.after(() => scheduler.close());
  const task = scheduler.enqueue({ sessionId: "s", text: "go", clientRequestId: "request-one" });
  assert.equal(task.input.sourceConnectionRevision, 2);
  revision = 3; state.sessions.s.busy = false; scheduler.kick();
  assert.equal(scheduler.enqueue({ sessionId: "s", text: "go", clientRequestId: "request-one" }).id, task.id);
  await waitUntil(() => sent !== null);
  assert.equal(sent.sourceConnectionRevision, 2); assert.equal(sent.sourceConnectionId, "source-a");
  assert.throws(() => scheduler.enqueue({ sessionId: "s", text: "go", sourceConnectionRevision: 2 }), error => error.statusCode === 409);
});

test("same-engine review loop isolates both roles and resumes each role's own exact native session", async t => {
  const { relay, dir, turns, resumes } = fixture(t);
  const parent = relay.createSession({ project: dir, engine: "codex" });
  const wf = relay.createWorkflow({ sessionId: parent.id, reviewLoop: {}, autoStart: true, steps: [
    { engine: "codex", role: "implement", text: "implement", executionMode: "read-only" },
    { engine: "codex", role: "review", text: "review", executionMode: "read-only" },
  ] });
  await waitUntil(() => turns.length === 1);
  turns[0].adapter.finish("draft"); await waitUntil(() => turns.length === 2);
  turns[1].adapter.finish(JSON.stringify({ mh_review: { verdict: "changes_requested", summary: "needs fix", issues: ["trim input"] } }));
  await waitUntil(() => turns.length === 3);
  turns[2].adapter.finish("fixed"); await waitUntil(() => turns.length === 4);
  turns[3].adapter.finish(JSON.stringify({ mh_review: { verdict: "pass", summary: "checked", issues: [] } }));
  await waitUntil(() => relay.getWorkflow(wf.id).status === "completed");
  const done = relay.getWorkflow(wf.id), ids = done.steps.map(s => s.sessionId);
  assert.equal(done.reviewLoop.isolatedSessions, true);
  assert.notEqual(ids[0], ids[1]); assert.notEqual(ids[0], parent.id);
  assert.equal(ids[0], ids[2]); assert.equal(ids[1], ids[3]);
  assert.notEqual(done.reviewLoop.history[0].nativeId, done.reviewLoop.history[1].nativeId);
  assert.equal(done.reviewLoop.history[0].nativeId, done.reviewLoop.history[2].nativeId);
  assert.equal(done.reviewLoop.history[1].nativeId, done.reviewLoop.history[3].nativeId);
  // A retained idle adapter may continue directly; either way every turn must target its exact role ID.
  for (let i = 0; i < turns.length; i++) assert.equal(turns[i].input.threadId, done.reviewLoop.history[i].nativeId);
  for (const step of done.steps) assert.equal(relay.getTask(step.taskId).sessionId, step.sessionId);
});

test("Pi reviewer requires declared tool restriction and workflow freezes connection revision", t => {
  const { relay, dir } = fixture(t);
  relay.modelSources = { get: id => ({ id, revision: 4 }) };
  relay.engineCapabilities = () => ({ restrictionGuarantee: "none" });
  const parent = relay.createSession({ project: dir, engine: "codex" });
  const input = { sessionId: parent.id, reviewLoop: {}, steps: [
    { engine: "codex", text: "implement" }, { engine: "pi", sourceConnectionId: "source-a", text: "review" },
  ] };
  assert.throws(() => relay.createWorkflow(input), error => error.statusCode === 409);
  relay.engineCapabilities = () => ({ restrictionGuarantee: "controlled_tools" });
  const wf = relay.createWorkflow(input);
  assert.equal(wf.steps[1].sourceConnectionRevision, 4);
  assert.equal(wf.steps[1].executionMode, "read-only");
  assert.equal(wf.reviewLoop.isolatedSessions, true);
});

test("same-engine cancellation stops only the active child and never starts its reviewer", async t => {
  const { relay, dir, turns } = fixture(t);
  const parent = relay.createSession({ project: dir, engine: "codex" });
  const wf = relay.createWorkflow({ sessionId: parent.id, reviewLoop: {}, autoStart: true,
    steps: [{ engine: "codex", text: "build" }, { engine: "codex", text: "review" }] });
  await waitUntil(() => turns.length === 1);
  const childId = relay.getWorkflow(wf.id).steps[0].sessionId;
  assert.notEqual(childId, parent.id);
  await relay.cancelWorkflow(wf.id);
  await waitUntil(() => !relay.getSession(childId).busy);
  assert.equal(relay.getWorkflow(wf.id).status, "cancelled");
  assert.equal(turns.length, 1);
});

test("explicit retry of interrupted same-engine role keeps its child and exact native ID", async t => {
  const { relay, dir, turns } = fixture(t);
  const parent = relay.createSession({ project: dir, engine: "codex" });
  const wf = relay.createWorkflow({ sessionId: parent.id, reviewLoop: {}, autoStart: true,
    steps: [{ engine: "codex", text: "build" }, { engine: "codex", text: "review" }] });
  await waitUntil(() => turns.length === 1);
  const original = relay.getWorkflow(wf.id).steps[0], native = turns[0].input.threadId;
  turns[0].adapter.finish("interrupted", "interrupted");
  await waitUntil(() => relay.getWorkflow(wf.id).status === "paused");
  relay.resumeWorkflow(wf.id);
  await waitUntil(() => turns.length === 2);
  const retry = relay.getWorkflow(wf.id).steps[0];
  assert.equal(retry.sessionId, original.sessionId); assert.notEqual(retry.taskId, original.taskId);
  assert.equal(turns[1].input.threadId, native);
  await relay.cancelWorkflow(wf.id);
});

test("Pi connection remains embedded and rejects command or protocol substitution", t => {
  const { relay } = fixture(t);
  const connection = relay.putConnection("pi", { name: "Pi embedded", protocol: "pi-sdk", enabled: true });
  assert.equal(connection.protocol, "pi-sdk"); assert.equal(connection.command, null);
  assert.throws(() => relay.putConnection("pi", { command: "evil.exe" }), error => error.statusCode === 400);
  assert.throws(() => relay.putConnection("pi", { protocol: "codex" }), error => error.statusCode === 400);
  assert.throws(() => relay.putConnection("other", { protocol: "pi-sdk" }), error => error.statusCode === 400);
});

test("settings patch/get/disk reload preserve team and default source revisions through workflow expansion", t => {
  const { relay, dir } = fixture(t);
  const revision = 7;
  relay.modelSources = { get: id => ({ id, revision }) };
  const settings = relay.patchSettings({ agentDefaults: { pi: { sourceConnectionId: "source-a", sourceConnectionRevision: revision, model: "model-a" } },
    teams: [{ id: "source-team", name: "Bound source team", steps: [
      { engine: "pi", role: "build", model: "model-a", sourceConnectionId: "source-a", sourceConnectionRevision: revision, executionMode: "read-only", instruction: "Build" },
    ] }] });
  assert.equal(settings.agentDefaults.pi.sourceConnectionRevision, revision);
  assert.equal(settings.teams[0].steps[0].sourceConnectionRevision, revision);
  assert.equal(relay.getSettings().teams[0].steps[0].sourceConnectionRevision, revision);
  relay.store.save();
  const restored = loadState(dir).settings;
  assert.equal(restored.agentDefaults.pi.sourceConnectionRevision, revision);
  assert.equal(restored.teams[0].steps[0].sourceConnectionRevision, revision);
  assert.equal(expandTeamSteps(restored.teams[0], "task")[0].sourceConnectionRevision, revision);
  assert.equal(snapshotInput({ text: "go", engine: "pi" }, { engine: "codex" }, restored, {}).sourceConnectionRevision, revision);
  const parent = relay.createSession({ project: dir, engine: "codex" });
  const workflow = relay.createWorkflow({ sessionId: parent.id, teamId: "source-team", goal: "task" });
  assert.equal(workflow.steps[0].sourceConnectionRevision, revision);
  relay.modelSources = { get: id => ({ id, revision: revision + 1 }) };
  assert.throws(() => relay.createWorkflow({ sessionId: parent.id, teamId: "source-team", goal: "task" }), error => error.statusCode === 409);
});

test("workflow insert and edit honor submitted source revision instead of silently accepting current metadata", t => {
  const { relay, dir } = fixture(t);
  relay.modelSources = { get: id => ({ id, revision: 5 }) };
  const parent = relay.createSession({ project: dir, engine: "codex" });
  const wf = relay.createWorkflow({ sessionId: parent.id, steps: [{ engine: "codex", text: "first" }] });
  const step = { engine: "pi", sourceConnectionId: "source-a", sourceConnectionRevision: 4, text: "next" };
  assert.throws(() => relay.insertWorkflowStep(wf.id, { step }), error => error.statusCode === 409);
  assert.equal(relay.getWorkflow(wf.id).steps.length, 1);
  const inserted = relay.insertWorkflowStep(wf.id, { step: { ...step, sourceConnectionRevision: 5 } });
  assert.equal(inserted.steps[1].sourceConnectionRevision, 5);
  assert.throws(() => relay.patchWorkflowStep(wf.id, 1, { sourceConnectionId: "source-a", sourceConnectionRevision: 4 }), error => error.statusCode === 409);
  assert.equal(relay.getWorkflow(wf.id).steps[1].sourceConnectionRevision, 5);
  assert.throws(() => relay.patchWorkflowStep(wf.id, 1, { sourceConnectionRevision: "5" }), error => error.statusCode === 400);
  assert.equal(relay.patchWorkflowStep(wf.id, 1, { sourceConnectionId: "source-a", sourceConnectionRevision: 5 }).steps[1].sourceConnectionRevision, 5);
});

test("revision-only edit detaches a paused never-started attempt and resumes a new task with the new revision", async t => {
  const { relay, dir, turns } = fixture(t);
  let revision = 5;
  // autoStart 的工作流会在接受时冻结 Pi 步骤的模型与输出策略，合成来源须带 api 与已配置模型。
  relay.modelSources = { get: id => ({ id, revision, api: "openai-completions", models: [{ id: "model-a" }] }) };
  const parent = relay.createSession({ project: dir, engine: "codex" });
  // Hold scheduling without starting an adapter, then pause via the real workflow API.
  parent.busy = true;
  const wf = relay.createWorkflow({ sessionId: parent.id, autoStart: true, steps: [
    { engine: "pi", sourceConnectionId: "source-a", sourceConnectionRevision: revision, text: "planned task" },
  ] });
  const previousTaskId = wf.steps[0].taskId;
  assert.equal(relay.getTask(previousTaskId).status, "queued");
  relay.pauseWorkflow(wf.id);
  assert.equal(relay.getWorkflow(wf.id).status, "paused");
  assert.equal(relay.getTask(previousTaskId).status, "cancelled");
  assert.equal(relay.getTask(previousTaskId).startedAt, null);
  revision = 6;
  const edited = relay.patchWorkflowStep(wf.id, 0, { sourceConnectionRevision: revision });
  assert.equal(edited.steps[0].taskId, null);
  assert.equal(edited.steps[0].status, "pending");
  assert.equal(edited.steps[0].sourceConnectionRevision, 6);
  const resumed = relay.resumeWorkflow(wf.id);
  const nextTaskId = resumed.steps[0].taskId;
  assert.notEqual(nextTaskId, previousTaskId);
  assert.equal(relay.getTask(nextTaskId).input.sourceConnectionRevision, 6);
  assert.equal(relay.getTask(nextTaskId).resumedFrom, null);
  assert.equal(relay.getTask(previousTaskId).input.sourceConnectionRevision, 5);
  assert.equal(relay.getTask(previousTaskId).status, "cancelled");
  assert.equal(turns.length, 0);
  await relay.cancelWorkflow(wf.id);
  parent.busy = false;
});
