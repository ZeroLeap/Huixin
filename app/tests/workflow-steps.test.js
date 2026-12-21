"use strict";

const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { tmpDir, waitUntil: rawWaitUntil } = require("./helpers");
const waitUntil = (fn, ms = 5000) => rawWaitUntil(fn, ms);
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createStore, loadState } = require("../lib/store");
const { composeTeamStepText } = require("../lib/teams");

/* 假 Codex：plan 里逐轮指定 ok / fail / hold（hold 等 release 后完成）；不调用任何真实 CLI */
function mockCodex() {
  return {
    turns: [],
    plan: [],
    release: null,
    async start() {},
    async initialize() {},
    async close() {},
    async threadStart() { return { thread: { id: "thr_wf" } }; },
    async threadResume() {},
    async runTurn(p) {
      this.turns.push(p);
      const mode = this.plan.length ? this.plan.shift() : "ok";
      if (mode === "hold") await new Promise((resolve) => { this.release = resolve; });
      const n = this.turns.length;
      if (mode === "fail") {
        return { status: "failed", completed: { status: "failed", error: { message: "boom" } }, text: "", turnId: `u${n}` };
      }
      return { status: "completed", completed: { status: "completed" }, text: `ok-${n}`, turnId: `u${n}` };
    },
    async turnInterrupt() {},
  };
}

const createdRelays = [];
after(async () => {
  while (createdRelays.length) {
    const r = createdRelays.pop();
    try { await r.close(); } catch (_) {}
  }
});

function setup(extra) {
  const dataDir = tmpDir("wf-steps");
  const adapter = mockCodex();
  const relay = createRelay({
    dataDir,
    artifactTimer: false,
    projectMenu: { timer: false },
    createCodex: () => adapter,
    createGrok: () => adapter,
    resolveEngines: () => [
      { id: "codex", name: "Codex", found: true, versionText: "test" },
      { id: "grok", name: "Grok", found: true, versionText: "test" },
    ],
    schedules: { timer: false },
    ...(extra || {}),
  });
  createdRelays.push(relay);
  const project = path.join(dataDir, "proj");
  fs.mkdirSync(project, { recursive: true });
  const session = relay.createSession({ project, engine: "codex" });
  return { dataDir, adapter, relay, project, session };
}

function turnText(turn) {
  return String((turn && turn.text) || "");
}

function request(port, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = { Host: `127.0.0.1:${port}` };
    if (payload) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = payload.length;
    }
    const req = http.request({ hostname: "127.0.0.1", port, path: urlPath, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString("utf8")); } catch (_) {}
        resolve({ status: res.statusCode, json, text: buf.toString("utf8") });
      });
    });
    req.on("error", reject);
    if (payload) req.end(payload);
    else req.end();
  });
}

async function listen(relay) {
  const server = createAppServer({ relay, publicDir: path.join(__dirname, "..", "public"), port: 0 });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: server.address().port };
}

function wfSteps(relay, id) {
  return relay.getWorkflow(id).steps;
}

test("createWorkflow accepts role/title/goal/teamId, clips lengths and returns step ids", () => {
  const { relay, session } = setup();
  const wf = relay.createWorkflow({
    sessionId: session.id,
    name: "分工",
    goal: `  ${"目".repeat(4100)}  `,
    teamId: "t".repeat(60),
    steps: [
      { engine: "codex", text: "实现", role: "实现", title: "写代码" },
      { engine: "codex", text: "审查", role: "审".repeat(30), title: "题".repeat(90) },
      { engine: "codex", text: "补测试" },
    ],
  });
  assert.equal(wf.goal.length, 4000);
  assert.equal(wf.teamId.length, 48);
  assert.equal(wf.steps[0].role, "实现");
  assert.equal(wf.steps[0].title, "写代码");
  assert.equal(wf.steps[1].role.length, 24);
  assert.equal(wf.steps[1].title.length, 80);
  assert.equal(wf.steps[2].role, "");
  assert.equal(wf.steps[2].title, "");
  assert.ok(wf.steps.every((s) => typeof s.id === "string" && s.id));
  assert.equal(new Set(wf.steps.map((s) => s.id)).size, 3);
  const plain = relay.createWorkflow({ sessionId: session.id, steps: [{ engine: "codex", text: "x" }] });
  assert.equal(plain.goal, "");
  assert.equal(plain.teamId, null);
  assert.equal(plain.name, "工作流");
});

test("createWorkflow with teamId + goal and no steps expands settings.teams", () => {
  const { relay, session } = setup();
  relay.patchSettings({
    teams: [{
      id: "dev-team",
      name: "开发小组",
      steps: [
        { engine: "codex", role: "实现", instruction: "按需求实现功能。", executionMode: "project", model: "m1" },
        { engine: "codex", role: "审查", instruction: "" },
      ],
    }],
  });
  const wf = relay.createWorkflow({ sessionId: session.id, teamId: "dev-team", goal: "给登录页加记住我" });
  assert.equal(wf.name, "开发小组");
  assert.equal(wf.teamId, "dev-team");
  assert.equal(wf.goal, "给登录页加记住我");
  assert.equal(wf.steps.length, 2);
  assert.equal(wf.steps[0].text, "按需求实现功能。\n\n用户任务：\n给登录页加记住我");
  assert.equal(wf.steps[0].text, composeTeamStepText("按需求实现功能。", "给登录页加记住我"));
  assert.equal(wf.steps[0].role, "实现");
  assert.equal(wf.steps[0].executionMode, "project");
  assert.equal(wf.steps[0].model, "m1");
  assert.equal(wf.steps[1].text, "给登录页加记住我");
  assert.throws(() => relay.createWorkflow({ sessionId: session.id, teamId: "nope", goal: "x" }), (err) => err.statusCode === 400 && /团队不存在/.test(err.message));
  assert.throws(() => relay.createWorkflow({ sessionId: session.id, teamId: "dev-team" }), (err) => err.statusCode === 400 && /goal/.test(err.message));
  assert.throws(() => relay.createWorkflow({ sessionId: session.id }), /请提供工作流步骤/);
});

test("step status becomes running when its task starts and running/queued steps reject edits", async () => {
  const { relay, adapter, session } = setup();
  adapter.plan = ["hold"];
  const wf = relay.createWorkflow({
    sessionId: session.id,
    autoStart: true,
    steps: [{ engine: "codex", text: "A" }, { engine: "codex", text: "B" }],
  });
  await waitUntil(() => wfSteps(relay, wf.id)[0].status === "running" && typeof adapter.release === "function");
  assert.throws(() => relay.patchWorkflowStep(wf.id, 0, { text: "x" }), (err) => err.statusCode === 409);
  assert.throws(() => relay.skipWorkflowStep(wf.id, 0), (err) => err.statusCode === 409);
  assert.throws(() => relay.deleteWorkflowStep(wf.id, 0), (err) => err.statusCode === 409);
  adapter.release();
  await waitUntil(() => relay.getWorkflow(wf.id).status === "completed");
  assert.throws(() => relay.patchWorkflowStep(wf.id, 1, { text: "x" }), (err) => err.statusCode === 409);
  assert.throws(() => relay.skipWorkflowStep(wf.id, 1), (err) => err.statusCode === 409);
});

test("PATCH validates fields and index; pending edits keep status", () => {
  const { relay, session } = setup();
  const wf = relay.createWorkflow({
    sessionId: session.id,
    steps: [{ engine: "codex", text: "A" }, { engine: "codex", text: "B" }],
  });
  const patched = relay.patchWorkflowStep(wf.id, "1", {
    engine: "grok",
    model: "grok-x",
    effort: "high",
    executionMode: "project",
    text: "  新的说明  ",
    role: "审查",
    title: "第二步",
    unknownField: "ignored",
  });
  const step = patched.steps[1];
  assert.equal(step.engine, "grok");
  assert.equal(step.model, "grok-x");
  assert.equal(step.effort, "high");
  assert.equal(step.executionMode, "project");
  assert.equal(step.text, "新的说明");
  assert.equal(step.role, "审查");
  assert.equal(step.title, "第二步");
  assert.equal(step.status, "pending");
  assert.equal(Object.prototype.hasOwnProperty.call(step, "unknownField"), false);
  const cleared = relay.patchWorkflowStep(wf.id, 1, { model: null, effort: "", executionMode: null });
  assert.equal(cleared.steps[1].model, null);
  assert.equal(cleared.steps[1].effort, null);
  assert.equal(cleared.steps[1].executionMode, null);
  assert.throws(() => relay.patchWorkflowStep(wf.id, 1, { executionMode: "yolo" }), (err) => err.statusCode === 400);
  assert.throws(() => relay.patchWorkflowStep(wf.id, 1, { text: "   " }), (err) => err.statusCode === 400);
  assert.throws(() => relay.patchWorkflowStep(wf.id, 1, { engine: "" }), (err) => err.statusCode === 400);
  assert.throws(() => relay.patchWorkflowStep(wf.id, 1, { model: 5 }), (err) => err.statusCode === 400);
  assert.throws(() => relay.patchWorkflowStep(wf.id, 9, { text: "x" }), (err) => err.statusCode === 404);
  assert.throws(() => relay.patchWorkflowStep(wf.id, "1.5", { text: "x" }), (err) => err.statusCode === 400);
  assert.throws(() => relay.patchWorkflowStep(wf.id, "-1", { text: "x" }), (err) => err.statusCode === 400);
  assert.throws(() => relay.patchWorkflowStep("missing", 0, { text: "x" }), (err) => err.statusCode === 404);
  assert.throws(() => relay.patchWorkflowStep("__proto__", 0, { text: "x" }), (err) => err.statusCode === 404);
  assert.equal(Object.prototype.steps, undefined);
  relay.cancelWorkflow(wf.id);
  assert.throws(() => relay.patchWorkflowStep(wf.id, 1, { text: "x" }), (err) => err.statusCode === 409);
  assert.throws(() => relay.insertWorkflowStep(wf.id, { step: { engine: "codex", text: "x" } }), (err) => err.statusCode === 409);
});

test("editing a failed step resets it to pending and resume runs the new text fresh", async () => {
  const { relay, adapter, session } = setup();
  adapter.plan = ["ok", "fail"];
  const wf = relay.createWorkflow({
    sessionId: session.id,
    autoStart: true,
    steps: [{ engine: "codex", text: "STEP_A" }, { engine: "codex", text: "STEP_B" }],
  });
  await waitUntil(() => relay.getWorkflow(wf.id).status === "paused");
  const failedTaskId = wfSteps(relay, wf.id)[1].taskId;
  assert.equal(wfSteps(relay, wf.id)[1].status, "failed");
  const roleOnly = relay.patchWorkflowStep(wf.id, 1, { role: "测试" });
  assert.equal(roleOnly.steps[1].status, "failed", "cosmetic edits keep the failed attempt");
  assert.equal(roleOnly.steps[1].taskId, failedTaskId);
  const edited = relay.patchWorkflowStep(wf.id, 1, { text: "STEP_B_FIXED" });
  assert.equal(edited.status, "paused");
  assert.equal(edited.error, "已暂停");
  assert.equal(edited.steps[1].status, "pending");
  assert.equal(edited.steps[1].taskId, null);
  assert.equal(relay.getTask(failedTaskId).stepIndex, 1, "old attempt stays listed for history");
  relay.resumeWorkflow(wf.id);
  await waitUntil(() => relay.getWorkflow(wf.id).status === "completed");
  assert.equal(adapter.turns.length, 3);
  assert.match(turnText(adapter.turns[2]), /STEP_B_FIXED/);
  assert.doesNotMatch(turnText(adapter.turns[2]), /请从中断处继续/);
  const done = relay.getWorkflow(wf.id);
  assert.notEqual(done.steps[1].taskId, failedTaskId);
  assert.equal(done.steps[1].status, "completed");
});

test("a detached old task resumed directly does not overwrite the edited step", async () => {
  const { relay, adapter, session } = setup();
  adapter.plan = ["ok", "fail"];
  const wf = relay.createWorkflow({
    sessionId: session.id,
    autoStart: true,
    steps: [{ engine: "codex", text: "A" }, { engine: "codex", text: "B" }],
  });
  await waitUntil(() => relay.getWorkflow(wf.id).status === "paused");
  const oldTaskId = wfSteps(relay, wf.id)[1].taskId;
  relay.patchWorkflowStep(wf.id, 1, { text: "B2" });
  const resumed = relay.resumeTask(oldTaskId);
  await waitUntil(() => relay.getTask(resumed.id).status === "completed");
  await new Promise((resolve) => setImmediate(resolve));
  const after = relay.getWorkflow(wf.id);
  assert.equal(after.steps[1].status, "pending");
  assert.equal(after.steps[1].taskId, null);
  assert.equal(after.status, "paused");
});

test("skipping the failed current step keeps paused, moves currentStep, and resume finishes", async () => {
  const { relay, adapter, session } = setup();
  adapter.plan = ["ok", "fail"];
  const wf = relay.createWorkflow({
    sessionId: session.id,
    autoStart: true,
    steps: [{ engine: "codex", text: "A" }, { engine: "codex", text: "B" }, { engine: "codex", text: "C" }],
  });
  await waitUntil(() => relay.getWorkflow(wf.id).status === "paused");
  const skipped = relay.skipWorkflowStep(wf.id, 1);
  assert.equal(skipped.status, "paused");
  assert.equal(skipped.currentStep, 2);
  assert.equal(skipped.steps[1].status, "skipped");
  assert.equal(skipped.error, "已暂停");
  assert.equal(adapter.turns.length, 2, "skip does not dispatch");
  assert.throws(() => relay.skipWorkflowStep(wf.id, 1), (err) => err.statusCode === 409);
  relay.resumeWorkflow(wf.id);
  await waitUntil(() => relay.getWorkflow(wf.id).status === "completed");
  assert.equal(adapter.turns.length, 3);
  assert.match(turnText(adapter.turns[2]), /C/);
  assert.equal(relay.getWorkflow(wf.id).steps[1].status, "skipped");
});

test("a pending step skipped while running is passed over by auto-advance", async () => {
  const { relay, adapter, session } = setup();
  adapter.plan = ["hold"];
  const wf = relay.createWorkflow({
    sessionId: session.id,
    autoStart: true,
    steps: [{ engine: "codex", text: "ONE" }, { engine: "codex", text: "TWO" }, { engine: "codex", text: "THREE" }],
  });
  await waitUntil(() => typeof adapter.release === "function");
  const res = relay.skipWorkflowStep(wf.id, 1);
  assert.equal(res.status, "running");
  assert.equal(res.currentStep, 0);
  adapter.release();
  await waitUntil(() => relay.getWorkflow(wf.id).status === "completed");
  assert.equal(adapter.turns.length, 2);
  assert.match(turnText(adapter.turns[1]), /THREE/);
  assert.equal(relay.getWorkflow(wf.id).steps[1].status, "skipped");
});

test("skipping every remaining step completes the workflow; startWorkflow ignores skipped steps", async () => {
  const { relay, adapter, session } = setup();
  const wf = relay.createWorkflow({
    sessionId: session.id,
    steps: [{ engine: "codex", text: "S0" }, { engine: "codex", text: "S1" }, { engine: "codex", text: "S2" }],
  });
  const first = relay.skipWorkflowStep(wf.id, 0);
  assert.equal(first.status, "idle");
  assert.equal(first.currentStep, 1);
  relay.startWorkflow(wf.id);
  await waitUntil(() => relay.getWorkflow(wf.id).status === "completed");
  assert.equal(adapter.turns.length, 2);
  assert.match(turnText(adapter.turns[0]), /S1/);
  const other = relay.createWorkflow({
    sessionId: session.id,
    steps: [{ engine: "codex", text: "X" }, { engine: "codex", text: "Y" }],
  });
  relay.skipWorkflowStep(other.id, 1);
  const done = relay.skipWorkflowStep(other.id, 0);
  assert.equal(done.status, "completed");
  assert.throws(() => relay.startWorkflow(other.id), (err) => err.statusCode === 409);
});

test("insert respects position rules, max steps, and runs inserted steps in order", async () => {
  const { relay, adapter, session } = setup();
  const idle = relay.createWorkflow({
    sessionId: session.id,
    steps: [{ engine: "codex", text: "A" }, { engine: "codex", text: "B" }],
  });
  const front = relay.insertWorkflowStep(idle.id, { index: 0, step: { engine: "codex", text: "Z", role: "规划", title: "先规划" } });
  assert.deepEqual(front.steps.map((s) => s.text), ["Z", "A", "B"]);
  assert.equal(front.steps[0].role, "规划");
  assert.equal(front.steps[0].status, "pending");
  assert.equal(front.currentStep, 0);
  const appended = relay.insertWorkflowStep(idle.id, { step: { engine: "codex", text: "END" } });
  assert.equal(appended.steps[3].text, "END");
  assert.throws(() => relay.insertWorkflowStep(idle.id, { index: 9, step: { engine: "codex", text: "x" } }), (err) => err.statusCode === 400);
  assert.throws(() => relay.insertWorkflowStep(idle.id, { index: "1", step: { engine: "codex", text: "x" } }), (err) => err.statusCode === 400);
  assert.throws(() => relay.insertWorkflowStep(idle.id, { step: { engine: "codex" } }), (err) => err.statusCode === 400);
  assert.throws(() => relay.insertWorkflowStep(idle.id, { step: { engine: "codex", text: "x", executionMode: "yolo" } }), (err) => err.statusCode === 400);
  assert.throws(() => relay.insertWorkflowStep(idle.id, {}), (err) => err.statusCode === 400);
  for (let i = 0; i < 8; i += 1) relay.insertWorkflowStep(idle.id, { step: { engine: "codex", text: `fill-${i}` } });
  assert.equal(relay.getWorkflow(idle.id).steps.length, 12);
  assert.throws(() => relay.insertWorkflowStep(idle.id, { step: { engine: "codex", text: "13th" } }), (err) => err.statusCode === 400 && /12/.test(err.message));

  adapter.plan = ["hold"];
  const live = relay.createWorkflow({
    sessionId: session.id,
    autoStart: true,
    steps: [{ engine: "codex", text: "FIRST" }, { engine: "codex", text: "LAST" }],
  });
  await waitUntil(() => typeof adapter.release === "function");
  assert.throws(() => relay.insertWorkflowStep(live.id, { index: 0, step: { engine: "codex", text: "NOPE" } }), (err) => err.statusCode === 409);
  const firstTask = wfSteps(relay, live.id)[0].taskId;
  const mid = relay.insertWorkflowStep(live.id, { index: 1, step: { engine: "codex", text: "MIDDLE" } });
  assert.deepEqual(mid.steps.map((s) => s.text), ["FIRST", "MIDDLE", "LAST"]);
  assert.equal(relay.getTask(firstTask).stepIndex, 0);
  adapter.release();
  await waitUntil(() => relay.getWorkflow(live.id).status === "completed");
  assert.deepEqual(adapter.turns.map((t) => (turnText(t).match(/FIRST|MIDDLE|LAST/) || [""])[0]), ["FIRST", "MIDDLE", "LAST"]);
  const tasks = relay.listTasks({ workflowId: live.id }).tasks;
  assert.deepEqual(tasks.map((t) => t.stepIndex), [0, 1, 2]);
});

test("inserting into a completed workflow reopens it as paused and resume runs the new step", async () => {
  const { relay, adapter, session } = setup();
  const wf = relay.createWorkflow({ sessionId: session.id, autoStart: true, steps: [{ engine: "codex", text: "ONLY" }] });
  await waitUntil(() => relay.getWorkflow(wf.id).status === "completed");
  assert.throws(() => relay.insertWorkflowStep(wf.id, { index: 0, step: { engine: "codex", text: "x" } }), (err) => err.statusCode === 409);
  const reopened = relay.insertWorkflowStep(wf.id, { step: { engine: "codex", text: "EXTRA", role: "复查" } });
  assert.equal(reopened.status, "paused");
  relay.resumeWorkflow(wf.id);
  await waitUntil(() => relay.getWorkflow(wf.id).status === "completed");
  assert.equal(adapter.turns.length, 2);
  assert.match(turnText(adapter.turns[1]), /EXTRA/);
});

test("delete only removes pending steps, keeps one step, and detaches old attempts", async () => {
  const { relay, adapter, session } = setup();
  adapter.plan = ["ok", "fail"];
  const wf = relay.createWorkflow({
    sessionId: session.id,
    autoStart: true,
    steps: [{ engine: "codex", text: "A" }, { engine: "codex", text: "B" }, { engine: "codex", text: "C" }],
  });
  await waitUntil(() => relay.getWorkflow(wf.id).status === "paused");
  assert.throws(() => relay.deleteWorkflowStep(wf.id, 0), (err) => err.statusCode === 409);
  assert.throws(() => relay.deleteWorkflowStep(wf.id, 1), (err) => err.statusCode === 409);
  const oldB = wfSteps(relay, wf.id)[1].taskId;
  relay.patchWorkflowStep(wf.id, 1, { text: "B-new" });
  const removed = relay.deleteWorkflowStep(wf.id, 1);
  assert.deepEqual(removed.steps.map((s) => s.text), ["A", "C"]);
  assert.equal(removed.currentStep, 1);
  assert.equal(removed.status, "paused");
  assert.equal(relay.getTask(oldB).stepIndex, null);
  relay.resumeWorkflow(wf.id);
  await waitUntil(() => relay.getWorkflow(wf.id).status === "completed");
  assert.match(turnText(adapter.turns[adapter.turns.length - 1]), /C/);
  const single = relay.createWorkflow({ sessionId: session.id, steps: [{ engine: "codex", text: "solo" }] });
  assert.throws(() => relay.deleteWorkflowStep(single.id, 0), (err) => err.statusCode === 409 && /至少保留/.test(err.message));
  const pair = relay.createWorkflow({ sessionId: session.id, steps: [{ engine: "codex", text: "p0" }, { engine: "codex", text: "p1" }] });
  relay.skipWorkflowStep(pair.id, 0);
  const finished = relay.deleteWorkflowStep(pair.id, 1);
  assert.equal(finished.status, "completed");
});

test("restart turns stale queued/running steps into paused so they can be skipped or edited", (t) => {
  const dir = tmpDir("wf-restart");
  const store = createStore(dir);
  store.state.sessions.s1 = { id: "s1", title: "t", project: dir, engine: "codex", messages: [], busy: false, draftAttachments: [] };
  store.state.order = ["s1"];
  store.state.tasks = {
    t1: { id: "t1", sessionId: "s1", status: "running", startedAt: "2026-01-01T00:00:00.000Z", input: { text: "a" }, workflowId: "w1", stepIndex: 0, createdAt: "2026-01-01T00:00:00.000Z" },
    t2: { id: "t2", sessionId: "s1", status: "queued", input: { text: "b" }, workflowId: "w2", stepIndex: 0, createdAt: "2026-01-01T00:00:01.000Z" },
  };
  store.state.workflows = {
    w1: { id: "w1", sessionId: "s1", status: "running", currentStep: 0, steps: [{ engine: "codex", text: "a", status: "running", taskId: "t1" }, { engine: "codex", text: "a2", status: "pending", taskId: null }], createdAt: "2026-01-01T00:00:00.000Z" },
    w2: { id: "w2", sessionId: "s1", status: "running", currentStep: 0, steps: [{ engine: "codex", text: "b", status: "queued", taskId: "t2" }, { engine: "codex", text: "b2", status: "pending", taskId: null }], createdAt: "2026-01-01T00:00:01.000Z" },
  };
  store.save();
  store.close();
  const loaded = loadState(dir);
  assert.equal(loaded.workflows.w1.status, "paused");
  assert.equal(loaded.workflows.w1.steps[0].status, "paused");
  assert.equal(loaded.workflows.w2.steps[0].status, "paused");
  assert.equal(loaded.tasks.t2.status, "paused");

  const adapter = mockCodex();
  const relay = createRelay({ dataDir: dir, createCodex: () => adapter, schedules: { timer: false } });
  t.after(() => relay.close());
  assert.ok(relay.getWorkflow("w1").steps.every((s) => s.id), "legacy steps receive ids");
  const skipped = relay.skipWorkflowStep("w2", 0);
  assert.equal(skipped.steps[0].status, "skipped");
  assert.equal(skipped.currentStep, 1);
  assert.equal(relay.getTask("t2").status, "cancelled", "never-started paused task is retired");
  assert.equal(relay.getWorkflow("w2").steps[0].status, "skipped");
  const edited = relay.patchWorkflowStep("w1", 0, { text: "a-again" });
  assert.equal(edited.steps[0].status, "pending");
  assert.equal(relay.getTask("t1").status, "interrupted", "started tasks are left as history");
});

test("noModelCalls still allows step edits but blocks dispatch", () => {
  const { relay, session } = setup({ noModelCalls: true });
  const wf = relay.createWorkflow({ sessionId: session.id, steps: [{ engine: "codex", text: "A" }, { engine: "codex", text: "B" }] });
  relay.insertWorkflowStep(wf.id, { step: { engine: "codex", text: "C" } });
  relay.patchWorkflowStep(wf.id, 0, { role: "实现" });
  relay.skipWorkflowStep(wf.id, 1);
  relay.deleteWorkflowStep(wf.id, 2);
  assert.throws(() => relay.startWorkflow(wf.id), (err) => err.statusCode === 403);
});

function openSse(port, sessionId) {
  const state = { raw: "", req: null };
  state.ready = new Promise((resolve, reject) => {
    state.req = http.request({
      hostname: "127.0.0.1",
      port,
      path: `/api/sessions/${sessionId}/events`,
      method: "GET",
      headers: { Host: `127.0.0.1:${port}` },
    }, (res) => {
      res.on("data", (c) => {
        state.raw += c.toString("utf8");
        if (state.raw.includes("event: session")) resolve();
      });
      res.on("error", () => {});
    });
    state.req.on("error", (err) => {
      if (err && err.code === "ECONNRESET") return;
      reject(err);
    });
    state.req.end();
  });
  return state;
}

function workflowEvents(raw) {
  return raw.split("\n\n")
    .filter((block) => block.startsWith("event: workflow"))
    .map((block) => JSON.parse(block.slice(block.indexOf("data: ") + 6)));
}

test("HTTP step routes wrap {workflow}, session workflows list, and SSE pushes workflow events", async () => {
  const { relay, adapter, session } = setup();
  const { server, port } = await listen(relay);
  const sse = openSse(port, session.id);
  try {
    await sse.ready;
    const created = await request(port, "POST", "/api/workflows", {
      sessionId: session.id,
      name: "http-steps",
      goal: "整体目标",
      teamId: "team-a",
      steps: [{ engine: "codex", text: "A", role: "实现" }, { engine: "codex", text: "B" }],
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.goal, "整体目标");
    assert.equal(created.json.teamId, "team-a");
    assert.equal(created.json.steps[0].role, "实现");
    const id = created.json.id;

    const patched = await request(port, "PATCH", `/api/workflows/${id}/steps/1`, { role: "审查", title: "复核" });
    assert.equal(patched.status, 200);
    assert.equal(patched.json.workflow.steps[1].role, "审查");
    const inserted = await request(port, "POST", `/api/workflows/${id}/steps`, { index: 1, step: { engine: "codex", text: "MID", role: "测试" } });
    assert.equal(inserted.status, 200);
    assert.equal(inserted.json.workflow.steps.length, 3);
    const skipped = await request(port, "POST", `/api/workflows/${id}/steps/2/skip`);
    assert.equal(skipped.status, 200);
    assert.equal(skipped.json.workflow.steps[2].status, "skipped");
    const deleted = await request(port, "DELETE", `/api/workflows/${id}/steps/1`);
    assert.equal(deleted.status, 200);
    assert.equal(deleted.json.workflow.steps.length, 2);

    assert.equal((await request(port, "POST", `/api/workflows/${id}/steps/7/skip`, {})).status, 404);
    assert.equal((await request(port, "PATCH", `/api/workflows/${id}/steps/abc`, { text: "x" })).status, 400);
    assert.equal((await request(port, "PATCH", "/api/workflows/missing/steps/0", { text: "x" })).status, 404);
    assert.equal((await request(port, "POST", `/api/workflows/${id}/steps`, { step: { engine: "codex", text: "x", executionMode: "bad" } })).status, 400);

    const listed = await request(port, "GET", `/api/sessions/${session.id}/workflows`);
    assert.equal(listed.status, 200);
    assert.ok(Array.isArray(listed.json.workflows));
    assert.equal(listed.json.workflows.length, 1);
    assert.equal(listed.json.workflows[0].id, id);
    assert.equal((await request(port, "GET", "/api/sessions/nope/workflows")).status, 404);

    adapter.plan = ["hold"];
    const started = await request(port, "POST", `/api/workflows/${id}/start`, {});
    assert.equal(started.status, 200);
    await waitUntil(() => workflowEvents(sse.raw).some((e) => e.workflow.id === id && e.workflow.steps[0].status === "running"));
    await waitUntil(() => typeof adapter.release === "function");
    adapter.release();
    await waitUntil(() => relay.getWorkflow(id).status === "completed");
    await waitUntil(() => workflowEvents(sse.raw).some((e) => e.workflow.id === id && e.workflow.status === "completed"));
    const events = workflowEvents(sse.raw);
    assert.ok(events.every((e) => e.type === "workflow" && e.workflow.sessionId === session.id));
    assert.ok(events.some((e) => e.workflow.steps.some((s) => s.role === "审查")));
    assert.ok(events.some((e) => e.workflow.steps.some((s) => s.status === "running")), "step start is pushed");
    assert.ok(events.some((e) => e.workflow.steps.some((s) => s.status === "skipped")));
    assert.equal(adapter.turns.length, 1);
  } finally {
    if (sse.req) sse.req.destroy();
    await new Promise((resolve) => server.close(resolve));
    await relay.close();
  }
});

test("queued steps and steps whose resumed task is still queued reject edits with 409", async (t) => {
  const { relay, adapter, session, project } = setup();
  t.after(() => relay.close());
  relay.patchSettings({ maxConcurrentTasks: 1 });
  const other = relay.createSession({ project, engine: "codex" });
  adapter.plan = ["hold"];
  relay.enqueueTask({ sessionId: other.id, text: "BLOCKER" });
  await waitUntil(() => typeof adapter.release === "function");
  const wf = relay.createWorkflow({
    sessionId: session.id,
    autoStart: true,
    steps: [{ engine: "codex", text: "Q0" }, { engine: "codex", text: "Q1" }],
  });
  assert.equal(wfSteps(relay, wf.id)[0].status, "queued");
  const is409 = (err) => err.statusCode === 409;
  assert.throws(() => relay.patchWorkflowStep(wf.id, 0, { text: "x" }), is409);
  assert.throws(() => relay.skipWorkflowStep(wf.id, 0), is409);
  assert.throws(() => relay.deleteWorkflowStep(wf.id, 0), is409);
  const { server, port } = await listen(relay);
  try {
    const res = await request(port, "PATCH", `/api/workflows/${wf.id}/steps/0`, { role: "实现" });
    assert.equal(res.status, 409);
    assert.match(res.json.error, /queued/);
    assert.equal((await request(port, "POST", `/api/workflows/${wf.id}/steps/0/skip`, {})).status, 409);
    assert.equal((await request(port, "DELETE", `/api/workflows/${wf.id}/steps/0`)).status, 409);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  const pending = relay.patchWorkflowStep(wf.id, 1, { text: "Q1-edited" });
  assert.equal(pending.steps[1].text, "Q1-edited", "later pending steps stay editable while running");
  adapter.release();
  await waitUntil(() => relay.getWorkflow(wf.id).status === "completed");
  assert.match(turnText(adapter.turns[adapter.turns.length - 1]), /Q1-edited/);

  adapter.plan = ["fail"];
  const failing = relay.createWorkflow({
    sessionId: session.id,
    autoStart: true,
    steps: [{ engine: "codex", text: "F0" }, { engine: "codex", text: "F1" }],
  });
  await waitUntil(() => relay.getWorkflow(failing.id).status === "paused");
  const failedTask = wfSteps(relay, failing.id)[0].taskId;
  adapter.plan = ["hold"];
  relay.enqueueTask({ sessionId: other.id, text: "BLOCKER-2" });
  await waitUntil(() => adapter.turns.some((t) => /BLOCKER-2/.test(turnText(t))));
  const resumed = relay.resumeTask(failedTask);
  assert.equal(relay.getTask(resumed.id).status, "queued");
  assert.equal(wfSteps(relay, failing.id)[0].status, "failed", "step still shows the old attempt");
  assert.throws(() => relay.patchWorkflowStep(failing.id, 0, { text: "x" }), (err) => is409(err) && /排队或执行中/.test(err.message));
  assert.throws(() => relay.skipWorkflowStep(failing.id, 0), (err) => is409(err) && /排队或执行中/.test(err.message));
  adapter.release();
  await waitUntil(() => relay.getTask(resumed.id).status === "completed");
  await waitUntil(() => wfSteps(relay, failing.id)[0].status === "completed");
  assert.equal(wfSteps(relay, failing.id)[0].taskId, resumed.id);
});

test("cancelling a workflow while its step runs is not undone by later stopping events", async () => {
  const { relay, adapter, session } = setup();
  adapter.plan = ["hold"];
  const wf = relay.createWorkflow({
    sessionId: session.id,
    autoStart: true,
    steps: [{ engine: "codex", text: "LONG" }, { engine: "codex", text: "NEXT" }],
  });
  await waitUntil(() => wfSteps(relay, wf.id)[0].status === "running" && typeof adapter.release === "function");
  const taskId = wfSteps(relay, wf.id)[0].taskId;
  const cancelled = relay.cancelWorkflow(wf.id);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.steps[0].status, "cancelled");
  assert.equal(cancelled.steps[1].status, "cancelled");
  await waitUntil(() => relay.getTask(taskId).status === "stopping");
  relay.emitSession(relay.getSession(session.id));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(wfSteps(relay, wf.id)[0].status, "cancelled", "a stopping task event does not flip the step back to running");
  assert.throws(() => relay.skipWorkflowStep(wf.id, 1), (err) => err.statusCode === 409);
  adapter.release();
  await waitUntil(() => !["running", "stopping", "queued"].includes(relay.getTask(taskId).status));
  await new Promise((resolve) => setImmediate(resolve));
  const after = relay.getWorkflow(wf.id);
  assert.equal(after.status, "cancelled");
  assert.equal(after.steps[1].status, "cancelled");
  assert.equal(adapter.turns.length, 1, "no further steps are dispatched");
});
