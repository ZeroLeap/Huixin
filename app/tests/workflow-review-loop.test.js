"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createRelay } = require("../lib/relay");
const { fileOf } = require("../lib/store");
const { tmpDir, waitUntil } = require("./helpers");

const pass = JSON.stringify({ mh_review: { verdict: "pass", summary: "Checked actual changes", issues: [] } });
const changes = JSON.stringify({ mh_review: { verdict: "changes_requested", summary: "One missing case", issues: ["Handle empty input"] } });

function setup(t, saved) {
  const dir = tmpDir("review-loop");
  if (saved) fs.writeFileSync(fileOf(dir), JSON.stringify(saved));
  const turns = [], restores = [], adapters = [];
  let serial = 0;
  function adapter(engine) {
    const item = { nativeId: `${engine}-native-${++serial}`, pending: null,
      async start() {}, async initialize() {},
      async close() { item.finish("closed", "interrupted"); },
      finish(text, status = "completed") {
        if (!item.pending) return;
        const resolve = item.pending; item.pending = null;
        resolve({ text, status, completed: { status, ...(status === "failed" ? { error: { message: "synthetic failure" } } : {}) },
          turnId: `turn-${turns.length}`, stopReason: status === "completed" ? "end_turn" : "cancelled" });
      },
    };
    function run(input) {
      return new Promise(resolve => { item.pending = resolve; turns.push({ engine, input, adapter: item }); });
    }
    if (engine === "codex") Object.assign(item, {
      async threadStart() { return { thread: { id: item.nativeId } }; },
      async threadResume(params) { item.nativeId = params.threadId; restores.push({ engine, id: item.nativeId }); },
      runTurn: run, async turnInterrupt() { item.finish("interrupted", "interrupted"); },
    });
    else Object.assign(item, {
      async sessionNew() { return { sessionId: item.nativeId }; },
      async sessionLoad(params) { item.nativeId = params.sessionId; restores.push({ engine, id: item.nativeId }); },
      sessionPrompt: run, sessionCancel() { item.finish("interrupted", "interrupted"); },
    });
    adapters.push(item); return item;
  }
  const relay = createRelay({ dataDir: dir, artifactTimer: false, skillRoots: [], mcpSources: [],
    schedules: { timer: false }, resolveEngines: () => [],
    harnessScanner: { peek: () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {},
      status: () => ({ scanning: false }), async close() {} },
    createCodex: () => adapter("codex"), createGrok: () => adapter("grok"),
  });
  relay.patchSettings({ autoCollectArtifacts: false, maxConcurrentTasks: 1, maxConcurrentPerEngine: 1 });
  const session = saved ? relay.getSession(Object.keys(saved.sessions)[0])
    : relay.createSession({ project: dir, engine: "grok", executionMode: "read-only" });
  t.after(async () => {
    await relay.close();
    const relative = path.relative(path.resolve(os.tmpdir()), path.resolve(dir));
    assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
    assert.match(path.basename(dir), /^agent-relay-app-review-loop-/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const input = (extra = {}) => ({ sessionId: session.id, name: "Implement and review", goal: "Search empty input",
    steps: [{ engine: "grok", role: "实现", text: "Implement search", executionMode: "read-only" },
      { engine: "codex", role: "审查", text: "Review search", executionMode: "read-only" }], reviewLoop: {}, ...extra });
  const create = (extra) => relay.createWorkflow(input({ autoStart: true, ...extra }));
  const waitTurns = count => waitUntil(() => turns.length >= count, 3000);
  const finish = (index, text, status) => turns[index].adapter.finish(text, status);
  const waitStatus = (wf, status) => waitUntil(() => relay.getWorkflow(wf.id).status === status, 3000);
  return { relay, session, turns, restores, input, create, waitTurns, finish, waitStatus };
}

async function initialReview(h, extra) {
  const wf = h.create(extra); await h.waitTurns(1);
  h.finish(0, "IMPLEMENTED_RESULT"); await h.waitTurns(2);
  return wf;
}

test("automatic changes -> fix -> pass preserves every step/task and resumes native implementer/reviewer sessions", async t => {
  const h = setup(t); const wf = await initialReview(h);
  const first = h.relay.getWorkflow(wf.id);
  assert.equal(first.reviewLoop.maxRounds, 2);
  assert.match(h.turns[1].input.text, /IMPLEMENTED_RESULT/);
  assert.match(h.turns[1].input.text, /mh_review/);
  assert.match(h.turns[1].input.text, new RegExp(first.steps[0].taskId));
  assert.equal(h.relay.getTask(first.steps[1].taskId).handoff.sourceMessageId, first.reviewLoop.history[0].responseMessageId);
  const nativeGrok = first.reviewLoop.history[0].nativeId;
  h.finish(1, changes); await h.waitTurns(3);
  assert.match(h.turns[2].input.text, /Handle empty input/);
  assert.ok(h.restores.some(item => item.engine === "grok" && item.id === nativeGrok));
  h.finish(2, "FIXED_RESULT"); await h.waitTurns(4);
  assert.match(h.turns[3].input.text, /FIXED_RESULT/);
  h.finish(3, pass); await h.waitStatus(wf, "completed");
  const completed = h.relay.getWorkflow(wf.id);
  assert.equal(completed.steps.length, 4); assert.equal(completed.reviewLoop.history.length, 4);
  assert.equal(new Set(completed.steps.map(step => step.id)).size, 4);
  assert.equal(new Set(completed.reviewLoop.history.map(item => item.taskId)).size, 4);
  assert.equal(completed.reviewLoop.lastVerdict, "pass"); assert.equal(completed.reviewLoop.lastDecisionSource, "native");
  assert.deepEqual(completed.reviewLoop.history.map(item => item.role), ["implement", "review", "implement", "review"]);
  assert.equal(completed.reviewLoop.history[0].nativeId, completed.reviewLoop.history[2].nativeId);
  assert.equal(completed.reviewLoop.history[1].nativeId, completed.reviewLoop.history[3].nativeId);
  assert.throws(() => h.relay.resumeWorkflow(wf.id), error => error.statusCode === 409);
});

test("first review pass ends after two calls without an extra implementation", async t => {
  const h = setup(t); const wf = await initialReview(h);
  h.finish(1, pass); await h.waitStatus(wf, "completed");
  assert.equal(h.turns.length, 2); assert.equal(h.relay.getWorkflow(wf.id).steps.length, 2);
});

for (const reply of ['Review pass: all good', '```json\n' + pass + '\n```', '{"mh_review":{"verdict":"pass","summary":"ok","issues":["still broken"]}}',
  '{"mh_review":{"verdict":"changes_requested","summary":"x","issues":[]}}', '{"mh_review":{"verdict":"pass","summary":"ok","issues":[],"extra":true}}']) {
  test(`invalid structured review pauses instead of substring success: ${reply.slice(0, 42)}`, async t => {
    const h = setup(t); const wf = await initialReview(h);
    h.finish(1, reply); await h.waitStatus(wf, "paused");
    assert.equal(h.relay.getWorkflow(wf.id).reviewLoop.pauseReason, "invalid_review");
    assert.equal(h.turns.length, 2);
    assert.throws(() => h.relay.startWorkflow(wf.id), error => error.statusCode === 409);
    assert.throws(() => h.relay.resumeWorkflow(wf.id), error => error.statusCode === 400);
    assert.equal(h.turns.length, 2);
  });
}

test("manual verdict is separately attributed and cannot silently overwrite native review evidence", async t => {
  const h = setup(t); const wf = await initialReview(h);
  h.finish(1, "I think pass"); await h.waitStatus(wf, "paused");
  h.relay.resumeWorkflow(wf.id, { reviewDecision: { verdict: "pass", summary: "User inspected the actual files", issues: [] } });
  const result = h.relay.getWorkflow(wf.id);
  assert.equal(result.status, "completed"); assert.equal(result.reviewLoop.lastDecisionSource, "user");
  assert.equal(result.reviewLoop.history[1].verdict, null);
  assert.equal(result.reviewLoop.history[1].manualDecision.verdict, "pass");
  assert.equal(h.turns.length, 2);
  result.reviewLoop.history[1].manualDecision.summary = "mutated public copy";
  assert.notEqual(h.relay.getWorkflow(wf.id).reviewLoop.history[1].manualDecision.summary, "mutated public copy");
});

test("round limit pauses and requires explicit bounded increase, preserving the previous round", async t => {
  const h = setup(t); const wf = await initialReview(h, { reviewLoop: { maxRounds: 1 } });
  h.finish(1, changes); await h.waitStatus(wf, "paused");
  assert.equal(h.relay.getWorkflow(wf.id).reviewLoop.pauseReason, "round_limit");
  assert.throws(() => h.relay.resumeWorkflow(wf.id), error => error.statusCode === 409);
  assert.throws(() => h.relay.resumeWorkflow(wf.id, { maxReviewRounds: 6 }), error => error.statusCode === 400);
  assert.throws(() => h.relay.resumeWorkflow(wf.id, { reviewDecision: { verdict: "pass", summary: "bypass", issues: [] } }), error => error.statusCode === 409);
  assert.equal(h.turns.length, 2);
  h.relay.resumeWorkflow(wf.id, { maxReviewRounds: 2 }); await h.waitTurns(3);
  assert.equal(h.relay.getWorkflow(wf.id).reviewLoop.history.length, 2);
  h.finish(2, "fixed"); await h.waitTurns(4); h.finish(3, pass); await h.waitStatus(wf, "completed");
});

test("pause while implementing never dispatches review until explicit resume", async t => {
  const h = setup(t); const wf = h.create(); await h.waitTurns(1);
  h.relay.pauseWorkflow(wf.id);
  assert.throws(() => h.relay.resumeWorkflow(wf.id), error => error.statusCode === 409);
  h.finish(0, "done"); await waitUntil(() => h.relay.getWorkflow(wf.id).reviewLoop.history.length === 1);
  assert.equal(h.turns.length, 1); assert.equal(h.relay.getWorkflow(wf.id).status, "paused");
  h.relay.resumeWorkflow(wf.id); await h.waitTurns(2); h.finish(1, pass); await h.waitStatus(wf, "completed");
});

test("pause while reviewing records changes and prepares but does not execute a repair", async t => {
  const h = setup(t); const wf = await initialReview(h);
  h.relay.pauseWorkflow(wf.id); h.finish(1, changes);
  await waitUntil(() => h.relay.getWorkflow(wf.id).steps.length === 4);
  assert.equal(h.turns.length, 2); assert.equal(h.relay.getWorkflow(wf.id).status, "paused");
  h.relay.resumeWorkflow(wf.id); await h.waitTurns(3);
});

test("cancel wins over a completing reviewer and never schedules repair", async t => {
  const h = setup(t); const wf = await initialReview(h);
  h.finish(1, changes); h.relay.cancelWorkflow(wf.id);
  await waitUntil(() => h.relay.getWorkflow(wf.id).reviewLoop.history.length === 2);
  assert.equal(h.relay.getWorkflow(wf.id).status, "cancelled"); assert.equal(h.turns.length, 2);
  assert.equal(h.relay.getWorkflow(wf.id).steps.length, 2);
});

test("failed attempt is retained when explicit retry creates a distinct task", async t => {
  const h = setup(t); const wf = h.create(); await h.waitTurns(1);
  h.finish(0, "partial output", "failed"); await h.waitStatus(wf, "paused");
  const old = h.relay.getWorkflow(wf.id).steps[0].taskId;
  h.relay.resumeWorkflow(wf.id); await h.waitTurns(2);
  const next = h.relay.getWorkflow(wf.id).steps[0].taskId;
  assert.notEqual(next, old);
  assert.equal(h.relay.getWorkflow(wf.id).reviewLoop.history[0].taskId, old);
  h.finish(1, "recovered"); await h.waitTurns(3); h.finish(2, pass); await h.waitStatus(wf, "completed");
  assert.equal(h.relay.getWorkflow(wf.id).reviewLoop.history.length, 3);
});

test("paused never-started task receives a new retry ID and completion is not swallowed by deduplication", async t => {
  const h = setup(t);
  const blocker = h.relay.createSession({ project: h.session.project, engine: "grok", executionMode: "read-only" });
  h.relay.enqueueTask({ sessionId: blocker.id, engine: "grok", text: "Block the global slot", executionMode: "read-only" });
  await h.waitTurns(1);
  const wf = h.create();
  const old = h.relay.getWorkflow(wf.id).steps[0].taskId;
  assert.equal(h.relay.getTask(old).status, "queued");
  h.relay.pauseWorkflow(wf.id);
  h.relay.resumeWorkflow(wf.id);
  assert.notEqual(h.relay.getWorkflow(wf.id).steps[0].taskId, old);
  h.finish(0, "blocker done"); await h.waitTurns(2);
  h.finish(1, "implemented"); await h.waitTurns(3);
  h.finish(2, pass); await h.waitStatus(wf, "completed");
  assert.equal(h.relay.getWorkflow(wf.id).reviewLoop.history.length, 3);
});

test("restart after task completion but before workflow callback consumes saved result without rerunning it", async t => {
  const h = setup(t); const wf = h.create(); await h.waitTurns(1);
  const saved = JSON.parse(JSON.stringify(h.relay.store.state));
  const step = saved.workflows[wf.id].steps[0];
  const task = saved.tasks[step.taskId];
  const message = saved.sessions[h.session.id].messages.find(item => item.taskId === task.id && item.role === "agent");
  message.text = "PERSISTED_COMPLETION"; message.status = "completed";
  task.status = "completed"; task.responseMessageId = message.id;
  task.finishedAt = new Date().toISOString();
  const resumed = setup(t, saved);
  assert.equal(resumed.turns.length, 0);
  resumed.relay.resumeWorkflow(wf.id); await resumed.waitTurns(1);
  assert.equal(resumed.turns[0].engine, "codex", "Only the next review is called");
  assert.match(resumed.turns[0].input.text, /PERSISTED_COMPLETION/);
  assert.equal(resumed.relay.getWorkflow(wf.id).steps[0].taskId, task.id);
  resumed.finish(0, pass); await resumed.waitStatus(wf, "completed");
  h.relay.cancelWorkflow(wf.id);
});

// Recovery contract: an attempt that was
// running when the service stopped has no proof that the native execution ended, so
// it stays "to be checked" and an explicit retry is refused instead of starting a
// second, possibly overlapping run. This test used to expect the retry to start.
test("restart pauses a running attempt without automatic replay; explicit retry is refused and keeps interrupted evidence", async t => {
  const h = setup(t); const wf = h.create(); await h.waitTurns(1);
  const saved = JSON.parse(JSON.stringify(h.relay.store.state));
  const resumed = setup(t, saved);
  assert.equal(resumed.relay.getWorkflow(wf.id).status, "paused"); assert.equal(resumed.turns.length, 0);
  const old = resumed.relay.getWorkflow(wf.id).steps[0].taskId;
  assert.throws(() => resumed.relay.resumeWorkflow(wf.id),
    error => error.statusCode === 409 && error.errorInfo.executionEnded === null && error.errorInfo.retryable === false);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(resumed.turns.length, 0, "nothing may be sent to an engine");
  const after = resumed.relay.getWorkflow(wf.id);
  assert.equal(after.status, "paused");
  assert.equal(after.steps[0].taskId, old);
  assert.equal(Object.keys(resumed.relay.store.state.tasks).length, 1);
  assert.equal(resumed.relay.getTask(old).status, "interrupted");
  assert.equal(after.reviewLoop.history[0].taskId, old);
  h.relay.cancelWorkflow(wf.id);
});

test("orphan execution record after a crash fails closed instead of replaying the pending step", async t => {
  const h = setup(t); const wf = h.create({ autoStart: false });
  const raw = h.relay.store.state.workflows[wf.id]; raw.status = "paused";
  h.relay.store.state.tasks.orphan = { id: "orphan", workflowId: wf.id, sessionId: h.session.id, status: "interrupted" };
  assert.throws(() => h.relay.resumeWorkflow(wf.id), error => error.statusCode === 409);
  assert.equal(h.relay.getWorkflow(wf.id).reviewLoop.pauseReason, "missing_result"); assert.equal(h.turns.length, 0);
});

test("loop configuration and structural edits cannot undermine the bounded two-role flow", t => {
  const h = setup(t);
  for (const value of [0, 6, 1.5, "2"]) assert.throws(() => h.create({ reviewLoop: { maxRounds: value } }), error => error.statusCode === 400);
  assert.throws(() => h.create({ steps: [{ engine: "grok", text: "x" }] }), error => error.statusCode === 400);
  const same = h.input().steps; same[1].engine = "grok";
  const isolated = h.create({ steps: same, autoStart: false });
  assert.equal(isolated.reviewLoop.isolatedSessions, true);
  assert.deepEqual(isolated.steps.map(step => step.loopRole), ["implement", "review"]);
  const writeReviewer = h.input().steps; writeReviewer[1].executionMode = "project";
  assert.throws(() => h.create({ steps: writeReviewer }), error => error.statusCode === 400);
  const grouped = h.input().steps; grouped[0].group = "g";
  assert.throws(() => h.create({ steps: grouped }), error => error.statusCode === 400);
  const wf = h.create({ autoStart: false });
  for (const change of [() => h.relay.patchWorkflowStep(wf.id, 0, { text: "replace" }),
    () => h.relay.skipWorkflowStep(wf.id, 0), () => h.relay.deleteWorkflowStep(wf.id, 0),
    () => h.relay.insertWorkflowStep(wf.id, { step: { engine: "codex", text: "extra" } })]) {
    assert.throws(change, error => error.statusCode === 409);
  }
});

test("creation retries preserve one loop and changed round budget conflicts", t => {
  const h = setup(t); const request = h.input({ clientRequestId: "same-request", autoStart: false });
  const first = h.relay.createWorkflow(request), second = h.relay.createWorkflow(request);
  assert.equal(first.id, second.id);
  assert.throws(() => h.relay.createWorkflow({ ...request, reviewLoop: { maxRounds: 3 } }), error => error.statusCode === 409);
  assert.equal(Object.keys(h.relay.store.state.workflows).length, 1); assert.equal(h.turns.length, 0);
});

test("all steps marked completed without an explicit review pass cannot complete the loop on resume", t => {
  const h = setup(t); const wf = h.create({ autoStart: false });
  const raw = h.relay.store.state.workflows[wf.id];
  raw.status = "paused"; raw.currentStep = 1; raw.steps.forEach(step => { step.status = "completed"; });
  const result = h.relay.resumeWorkflow(wf.id);
  assert.equal(result.status, "paused"); assert.equal(result.reviewLoop.pauseReason, "missing_result");
  assert.equal(h.turns.length, 0);
});

test("five total review rounds fit within the step cap and stop after exactly ten calls", async t => {
  const h = setup(t); const wf = h.create({ reviewLoop: { maxRounds: 5 } });
  for (let round = 0; round < 5; round += 1) {
    await h.waitTurns(round * 2 + 1); h.finish(round * 2, `implementation ${round}`);
    await h.waitTurns(round * 2 + 2); h.finish(round * 2 + 1, changes);
  }
  await h.waitStatus(wf, "paused");
  const result = h.relay.getWorkflow(wf.id);
  assert.equal(result.reviewLoop.pauseReason, "round_limit");
  assert.equal(result.steps.length, 10); assert.equal(result.reviewLoop.history.length, 10);
  assert.equal(h.turns.length, 10);
});
