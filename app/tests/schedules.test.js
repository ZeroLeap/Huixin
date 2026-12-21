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
const { createStore } = require("../lib/store");
const { composeTeamStepText } = require("../lib/teams");
const {
  computeNextRun,
  nextAfterDue,
  normalizeScheduleSpec,
  TICK_MS,
  MAX_RUNS,
} = require("../lib/schedules");

/* 所有时间都用本地时区构造，测试与机器时区无关 */
const MIN = 60_000;
const at = (y, mo, d, h, mi, s) => new Date(y, mo - 1, d, h, mi, s || 0).getTime();
const iso = (ms) => new Date(ms).toISOString();
const MONDAY_8AM = at(2026, 10, 12, 8, 0);

function mockCodex() {
  return {
    turns: [],
    plan: [],
    release: null,
    async start() {},
    async initialize() {},
    async close() {},
    async threadStart() { return { thread: { id: "thr_sched" } }; },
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

function setup(options) {
  const o = options || {};
  const dataDir = o.dataDir || tmpDir("sched");
  const adapter = o.adapter || mockCodex();
  const clock = o.clock || { now: MONDAY_8AM };
  const relay = createRelay({
    dataDir,
    noModelCalls: Boolean(o.noModelCalls),
    createCodex: () => adapter,
    createGrok: () => adapter,
    resolveEngines: () => [
      { id: "codex", name: "Codex", found: true, versionText: "test" },
      { id: "grok", name: "Grok", found: true, versionText: "test" },
    ],
    schedules: { now: () => clock.now, timer: false, ...(o.schedules || {}) },
    ...(o.relayOptions || {}),
  });
  createdRelays.push(relay);
  const project = path.join(dataDir, "proj");
  fs.mkdirSync(project, { recursive: true });
  return { dataDir, adapter, relay, project, clock };
}

function agentSchedule(project, extra) {
  return {
    name: "日报",
    project,
    target: { type: "agent", engine: "codex", model: "m-1", effort: "high", executionMode: "project" },
    prompt: "总结今天的提交",
    schedule: { kind: "daily", time: "09:00" },
    ...(extra || {}),
  };
}

function badRequest(fn, pattern) {
  assert.throws(fn, (err) => err.statusCode === 400 && (!pattern || pattern.test(err.message)));
}

test("test calendar sanity: 2026-10-12 is a Monday in local time", () => {
  assert.equal(new Date(MONDAY_8AM).getDay(), 1);
});

test("computeNextRun handles daily, weekdays, weekly and interval in local time", () => {
  const daily = normalizeScheduleSpec({ kind: "daily", time: "9:00" });
  assert.equal(daily.time, "09:00");
  assert.equal(computeNextRun(daily, MONDAY_8AM), at(2026, 10, 12, 9, 0));
  assert.equal(computeNextRun(daily, at(2026, 10, 12, 9, 0)), at(2026, 10, 13, 9, 0), "strictly later than now");
  assert.equal(computeNextRun(daily, at(2026, 10, 12, 23, 59)), at(2026, 10, 13, 9, 0));

  const weekdays = normalizeScheduleSpec({ kind: "weekdays", time: "09:00", days: [0, 6] });
  assert.deepEqual(weekdays.days, [1, 2, 3, 4, 5], "weekdays ignores custom days");
  const friday10 = at(2026, 10, 16, 10, 0);
  assert.equal(new Date(friday10).getDay(), 5);
  assert.equal(computeNextRun(weekdays, friday10), at(2026, 10, 19, 9, 0), "skips Saturday and Sunday");

  const weekly = normalizeScheduleSpec({ kind: "weekly", time: "07:30", days: [3, "0", 3] });
  assert.deepEqual(weekly.days, [0, 3]);
  assert.equal(computeNextRun(weekly, MONDAY_8AM), at(2026, 10, 14, 7, 30), "Wednesday");
  assert.equal(computeNextRun(weekly, at(2026, 10, 14, 8, 0)), at(2026, 10, 18, 7, 30), "then Sunday");

  const interval = normalizeScheduleSpec({ kind: "interval", everyMinutes: "15", time: "ignored" });
  assert.deepEqual(interval, { kind: "interval", time: null, days: [], everyMinutes: 15 });
  assert.equal(computeNextRun(interval, MONDAY_8AM), MONDAY_8AM + 15 * MIN);
  assert.equal(nextAfterDue(interval, MONDAY_8AM, MONDAY_8AM + 40 * MIN), MONDAY_8AM + 45 * MIN, "interval keeps its phase");
  assert.equal(nextAfterDue(daily, at(2026, 10, 12, 9, 0), at(2026, 10, 12, 9, 0, 30)), at(2026, 10, 13, 9, 0));
});

test("schedule spec validation rejects bad kinds, times, days and short intervals", () => {
  badRequest(() => normalizeScheduleSpec({ kind: "cron", time: "09:00" }), /kind/);
  badRequest(() => normalizeScheduleSpec({ kind: "interval", everyMinutes: 9 }), /10/);
  badRequest(() => normalizeScheduleSpec({ kind: "interval", everyMinutes: 10.5 }));
  badRequest(() => normalizeScheduleSpec({ kind: "interval" }));
  badRequest(() => normalizeScheduleSpec({ kind: "daily", time: "24:00" }), /HH:MM/);
  badRequest(() => normalizeScheduleSpec({ kind: "daily", time: "9:5" }));
  badRequest(() => normalizeScheduleSpec({ kind: "daily" }));
  badRequest(() => normalizeScheduleSpec({ kind: "weekly", time: "09:00", days: [] }), /days/);
  badRequest(() => normalizeScheduleSpec({ kind: "weekly", time: "09:00", days: [7] }), /days/);
  badRequest(() => normalizeScheduleSpec(null));
  assert.equal(normalizeScheduleSpec({ kind: "interval", everyMinutes: 10 }).everyMinutes, 10);
});

test("create validates input and computes nextRunAt from the injected clock", () => {
  const { relay, project, dataDir } = setup();
  badRequest(() => relay.createSchedule(agentSchedule("relative/dir")), /绝对路径/);
  badRequest(() => relay.createSchedule(agentSchedule(path.join(dataDir, "missing"))), /不存在/);
  badRequest(() => relay.createSchedule(agentSchedule(project, { prompt: "   " })), /prompt/);
  badRequest(() => relay.createSchedule(agentSchedule(project, { target: { type: "robot" } })), /target.type/);
  badRequest(() => relay.createSchedule(agentSchedule(project, { target: { type: "agent" } })), /engine/);
  badRequest(() => relay.createSchedule(agentSchedule(project, { target: { type: "agent", engine: "no-such-agent" } })), /不可用/);
  badRequest(() => relay.createSchedule(agentSchedule(project, { target: { type: "agent", engine: "codex", executionMode: "yolo" } })), /executionMode/);
  badRequest(() => relay.createSchedule(agentSchedule(project, { target: { type: "team", teamId: "ghost" } })), /团队不存在/);
  badRequest(() => relay.createSchedule(agentSchedule(project, { sessionMode: "fork" })), /sessionMode/);
  badRequest(() => relay.createSchedule(agentSchedule(project, { sessionId: "s_missing", sessionMode: "reuse" })), /会话不存在/);
  badRequest(() => relay.createSchedule(agentSchedule(project, { enabled: "yes" })), /enabled/);
  badRequest(() => relay.createSchedule(agentSchedule(project, { schedule: { kind: "interval", everyMinutes: 5 } })), /10/);
  badRequest(() => relay.createSchedule(null));
  assert.deepEqual(relay.listSchedules().schedules, []);

  const created = relay.createSchedule(agentSchedule(project, { name: "  " }));
  assert.match(created.id, /^sch_/);
  assert.equal(created.name, "定时任务");
  assert.equal(created.project, project);
  assert.deepEqual(created.target, { type: "agent", engine: "codex", model: "m-1", effort: "high", executionMode: "project" });
  assert.deepEqual(created.schedule, { kind: "daily", time: "09:00", days: [], everyMinutes: null });
  assert.equal(created.sessionMode, "new");
  assert.equal(created.sessionId, null);
  assert.equal(created.enabled, true);
  assert.equal(created.nextRunAt, iso(at(2026, 10, 12, 9, 0)));
  assert.equal(created.lastRun, null);
  assert.deepEqual(created.runs, []);
  assert.equal(created.createdAt, iso(MONDAY_8AM));
  const disabled = relay.createSchedule(agentSchedule(project, { enabled: false }));
  assert.equal(disabled.nextRunAt, null);
});

test("patch merges partial target/schedule, recomputes nextRunAt, and delete removes", () => {
  const { relay, project, clock } = setup();
  const s = relay.createSchedule(agentSchedule(project));
  clock.now = at(2026, 10, 12, 8, 30);
  const promptOnly = relay.patchSchedule(s.id, { prompt: "换个说法" });
  assert.equal(promptOnly.nextRunAt, s.nextRunAt, "unrelated edits keep nextRunAt");
  const modelOnly = relay.patchSchedule(s.id, { target: { model: "m-2" } });
  assert.equal(modelOnly.target.engine, "codex");
  assert.equal(modelOnly.target.model, "m-2");
  assert.equal(modelOnly.target.effort, "high");
  const timeOnly = relay.patchSchedule(s.id, { schedule: { time: "08:45" } });
  assert.equal(timeOnly.schedule.kind, "daily");
  assert.equal(timeOnly.nextRunAt, iso(at(2026, 10, 12, 8, 45)));
  const off = relay.patchSchedule(s.id, { enabled: false });
  assert.equal(off.enabled, false);
  assert.equal(off.nextRunAt, null);
  clock.now = at(2026, 10, 12, 9, 0);
  const on = relay.patchSchedule(s.id, { enabled: true, schedule: { kind: "interval", everyMinutes: 30 } });
  assert.equal(on.nextRunAt, iso(at(2026, 10, 12, 9, 30)));
  assert.deepEqual(on.schedule, { kind: "interval", time: null, days: [], everyMinutes: 30 });
  const reuse = relay.patchSchedule(s.id, { sessionMode: "reuse" });
  assert.equal(reuse.sessionMode, "reuse");
  badRequest(() => relay.patchSchedule(s.id, { schedule: { kind: "weekly" } }), /time/);
  badRequest(() => relay.patchSchedule(s.id, { schedule: { kind: "weekly", time: "09:00" } }), /days/);
  badRequest(() => relay.patchSchedule(s.id, { target: { type: "team" } }), /teamId/);
  assert.equal(relay.getSchedule(s.id).schedule.kind, "interval", "failed patch leaves record untouched");
  assert.throws(() => relay.patchSchedule("sch_missing", { prompt: "x" }), (err) => err.statusCode === 404);
  assert.throws(() => relay.getSchedule("__proto__"), (err) => err.statusCode === 404);
  assert.deepEqual(relay.deleteSchedule(s.id), { ok: true });
  assert.throws(() => relay.getSchedule(s.id), (err) => err.statusCode === 404);
  assert.throws(() => relay.deleteSchedule(s.id), (err) => err.statusCode === 404);
});

test("due agent schedule opens a dated session, enqueues the task, and tracks completion", async () => {
  const { relay, project, clock, adapter } = setup();
  const s = relay.createSchedule(agentSchedule(project));
  assert.deepEqual(relay.runDueSchedules(), [], "not due yet");
  clock.now = at(2026, 10, 12, 9, 0, 20);
  const fired = relay.runDueSchedules();
  assert.equal(fired.length, 1);
  const run = fired[0];
  assert.equal(run.trigger, "schedule");
  assert.equal(run.status, "running");
  assert.equal(run.at, iso(clock.now));
  assert.ok(run.taskId);
  assert.equal(run.workflowId, null);
  const session = relay.getSession(run.sessionId);
  assert.equal(session.title, "日报 2026-10-12 09:00");
  assert.equal(session.project, project);
  const task = relay.getTask(run.taskId);
  assert.equal(task.input.text, "总结今天的提交");
  assert.equal(task.input.engine, "codex");
  assert.equal(task.input.model, "m-1");
  assert.equal(task.input.effort, "high");
  assert.equal(task.input.executionMode, "project");
  assert.deepEqual(relay.runDueSchedules(), [], "fires once per due time");
  await waitUntil(() => relay.getSchedule(s.id).lastRun.status === "completed");
  const after = relay.getSchedule(s.id);
  assert.equal(after.nextRunAt, iso(at(2026, 10, 13, 9, 0)));
  assert.equal(after.runs.length, 1);
  assert.ok(after.lastRun.finishedAt);
  assert.equal(after.lastRun.error, "");
  assert.equal(adapter.turns.length, 1);

  clock.now = at(2026, 10, 13, 9, 0, 5);
  const [second] = relay.runDueSchedules();
  assert.notEqual(second.sessionId, run.sessionId, "sessionMode new opens a fresh session each time");
  assert.equal(relay.getSession(second.sessionId).title, "日报 2026-10-13 09:00");
  await waitUntil(() => relay.getSchedule(s.id).runs[0].status === "completed");
  assert.equal(relay.getSchedule(s.id).runs.length, 2);
});

test("sessionMode reuse keeps using one session for the same project", async () => {
  const { relay, project, clock } = setup();
  const s = relay.createSchedule(agentSchedule(project, { sessionMode: "reuse", schedule: { kind: "interval", everyMinutes: 10 } }));
  clock.now += 10 * MIN;
  const [first] = relay.runDueSchedules();
  assert.equal(relay.getSchedule(s.id).sessionId, first.sessionId);
  await waitUntil(() => relay.getSchedule(s.id).lastRun.status === "completed");
  clock.now += 10 * MIN;
  const [second] = relay.runDueSchedules();
  assert.equal(second.sessionId, first.sessionId);
  await waitUntil(() => relay.getSchedule(s.id).lastRun.status === "completed");
  const existing = relay.createSession({ project, engine: "codex" });
  const pinned = relay.patchSchedule(s.id, { sessionId: existing.id });
  assert.equal(pinned.sessionId, existing.id);
  const other = path.join(path.dirname(project), "other-proj");
  fs.mkdirSync(other, { recursive: true });
  badRequest(() => relay.patchSchedule(s.id, { project: other, sessionId: existing.id }), /项目/);
  const moved = relay.patchSchedule(s.id, { project: other });
  assert.equal(moved.sessionId, null, "changing project drops a session from another project");
});

test("team schedule expands settings.teams into an auto-started workflow", async () => {
  const { relay, project, clock, adapter } = setup();
  relay.patchSettings({
    teams: [{
      id: "review-team",
      name: "审查小组",
      steps: [
        { engine: "codex", role: "实现", instruction: "先实现。" },
        { engine: "codex", role: "审查", instruction: "再审查。", executionMode: "read-only" },
      ],
    }],
  });
  const s = relay.createSchedule({
    name: "夜间审查",
    project,
    target: { type: "team", teamId: "review-team" },
    prompt: "检查 TODO",
    schedule: { kind: "weekdays", time: "22:30" },
  });
  assert.deepEqual(s.target, { type: "team", teamId: "review-team" });
  assert.equal(s.nextRunAt, iso(at(2026, 10, 12, 22, 30)));
  clock.now = at(2026, 10, 12, 22, 30, 1);
  const [run] = relay.runDueSchedules();
  assert.ok(run.workflowId);
  assert.equal(run.taskId, null);
  const wf = relay.getWorkflow(run.workflowId);
  assert.equal(wf.teamId, "review-team");
  assert.equal(wf.goal, "检查 TODO");
  assert.equal(wf.name, "审查小组");
  assert.equal(wf.sessionId, run.sessionId);
  assert.equal(wf.steps[0].text, composeTeamStepText("先实现。", "检查 TODO"));
  assert.equal(wf.steps[0].text, "先实现。\n\n用户任务：\n检查 TODO");
  assert.equal(wf.steps[1].role, "审查");
  await waitUntil(() => relay.getSchedule(s.id).lastRun.status === "completed");
  assert.equal(relay.getWorkflow(run.workflowId).status, "completed");
  assert.equal(adapter.turns.length, 2);
  assert.equal(relay.getSchedule(s.id).nextRunAt, iso(at(2026, 10, 13, 22, 30)));
  relay.patchSettings({ teams: [] });
  clock.now = at(2026, 10, 13, 22, 30, 1);
  const [broken] = relay.runDueSchedules();
  assert.equal(broken.status, "failed");
  assert.match(broken.error, /团队不存在/);
});

test("scheduled team prepares a cold project Skill once and never dispatches after shutdown", async () => {
  const dataDir = tmpDir("sched-capability"), home = path.join(dataDir, "home");
  fs.mkdirSync(home);
  const { relay, project, adapter } = setup({ dataDir, relayOptions: {
    libraryHome: home, libraryEnv: {}, integrationEnv: {}, mcpSources: [], artifactTimer: false,
    harnessScanner: { peek: () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {}, status: () => ({}), async close() {} },
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
  } });
  relay.createProject({ path: project });
  const dir = path.join(project, ".mh", "skills", "sched-proof");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: sched-proof\ndescription: scheduled fixture\n---\nUse fixture rule.");
  const { skills } = await relay.prepareCapabilityCatalog({ project, engine: "codex" });
  const token = skills.find(skill => skill.displayName === "sched-proof")?.name;
  assert.match(token, /^mhcap_/);
  relay.invalidateCapabilityCatalog();
  relay.patchSettings({ autoCollectArtifacts: false, teams: [{ id: "cold", steps: [
    { engine: "codex", requirements: { skillNames: [token] }, instruction: "Write" }
  ] }] });
  const schedule = relay.createSchedule(agentSchedule(project, { target: { type: "team", teamId: "cold" } }));
  const prepare = relay.prepareWorkflowCapabilities.bind(relay);
  let release, calls = 0;
  const heldPrepare = async (...args) => {
    calls++;
    await new Promise(resolve => { release = resolve; });
    return prepare(...args);
  };
  relay.prepareWorkflowCapabilities = heldPrepare;
  const first = relay.runSchedule(schedule.id, { trigger: "schedule" }).run;
  assert.equal(first.status, "running");
  assert.equal(first.workflowId, null);
  assert.equal(relay.runSchedule(schedule.id, { trigger: "schedule" }).run.status, "skipped");
  assert.equal(calls, 1);
  release();
  const recorded = () => relay.getSchedule(schedule.id).runs.find(run => run.id === first.id);
  await waitUntil(() => recorded().status !== "running", 5000);
  assert.equal(recorded().status, "completed", recorded().error);
  const wf = relay.store.state.workflows[recorded().workflowId];
  assert.equal(wf.clientRequestId, first.id);
  assert.deepEqual(wf.steps[0].requirements.skillNames, [token]);
  assert.equal(adapter.turns.length, 1);

  relay.prepareWorkflowCapabilities = async () => { throw new Error("fixture catalog unavailable"); };
  const failed = relay.runSchedule(schedule.id).run;
  await waitUntil(() => relay.getSchedule(schedule.id).lastRun.status === "failed");
  assert.equal(relay.getSchedule(schedule.id).lastRun.id, failed.id);
  assert.equal(relay.getSchedule(schedule.id).lastRun.error, "fixture catalog unavailable");
  assert.equal(adapter.turns.length, 1);
  relay.prepareWorkflowCapabilities = heldPrepare;
  const pending = relay.runSchedule(schedule.id).run;
  // Simulate the crash window after createWorkflow persisted but before the
  // scheduler persisted its returned workflow ID. Reopen must bind the receipt.
  const receipt = relay.store.state.schedules[schedule.id].runs.find(run => run.id === first.id);
  Object.assign(receipt, { workflowId: null, status: "running", finishedAt: null });
  relay.saveNow();
  const closing = relay.close();
  release();
  await closing;
  const reopened = setup({ dataDir }).relay;
  const runs = reopened.getSchedule(schedule.id).runs;
  assert.equal(runs.find(run => run.id === pending.id).status, "interrupted");
  assert.equal(runs.find(run => run.id === first.id).workflowId, wf.id);
  assert.equal(runs.find(run => run.id === first.id).status, "completed");
  assert.equal(Object.keys(reopened.store.state.workflows).length, 1);
});

test("noModelCalls records a skipped run instead of dispatching", () => {
  const { relay, project, clock } = setup({ noModelCalls: true });
  const s = relay.createSchedule(agentSchedule(project, { schedule: { kind: "interval", everyMinutes: 30 } }));
  assert.equal(s.nextRunAt, iso(MONDAY_8AM + 30 * MIN));
  clock.now = MONDAY_8AM + 30 * MIN;
  const [run] = relay.runDueSchedules();
  assert.equal(run.status, "skipped");
  assert.match(run.error, /no-model-calls/);
  assert.ok(run.finishedAt);
  assert.equal(run.sessionId, null);
  assert.equal(relay.listTasks({}).tasks.length, 0);
  assert.equal(Object.keys(relay.store.state.sessions).length, 0);
  assert.equal(relay.getSchedule(s.id).nextRunAt, iso(MONDAY_8AM + 60 * MIN));
  const manual = relay.runSchedule(s.id);
  assert.equal(manual.run.status, "skipped");
  assert.equal(manual.run.trigger, "manual");
  assert.equal(manual.schedule.lastRun.id, manual.run.id);
  assert.equal(manual.schedule.nextRunAt, iso(MONDAY_8AM + 60 * MIN), "manual run does not move nextRunAt");
  for (let i = 0; i < MAX_RUNS + 5; i += 1) relay.runSchedule(s.id);
  const capped = relay.getSchedule(s.id);
  assert.equal(capped.runs.length, MAX_RUNS);
  assert.deepEqual(capped.lastRun, capped.runs[0]);
});

test("runs missed while the service was stopped are not replayed after restart", async () => {
  const first = setup();
  const s = first.relay.createSchedule(agentSchedule(first.project));
  const interval = first.relay.createSchedule(agentSchedule(first.project, { name: "轮询", schedule: { kind: "interval", everyMinutes: 20 } }));
  await first.relay.close();
  const clock = { now: at(2026, 10, 12, 12, 10) };
  const second = setup({ dataDir: first.dataDir, clock });
  const rec = second.relay.getSchedule(s.id);
  assert.equal(rec.name, "日报");
  assert.equal(rec.prompt, "总结今天的提交");
  assert.equal(rec.nextRunAt, iso(at(2026, 10, 13, 9, 0)));
  assert.deepEqual(rec.runs, []);
  assert.equal(second.relay.getSchedule(interval.id).nextRunAt, iso(at(2026, 10, 12, 12, 20)), "interval keeps its phase");
  assert.deepEqual(second.relay.runDueSchedules(), []);
  assert.equal(second.relay.listTasks({}).tasks.length, 0);
  await second.relay.close();
});

test("a tick that arrives far past the due time (sleep) does not fire late", () => {
  const { relay, project, clock } = setup();
  const s = relay.createSchedule(agentSchedule(project));
  clock.now = at(2026, 10, 12, 9, 11);
  assert.deepEqual(relay.runDueSchedules(), []);
  const rec = relay.getSchedule(s.id);
  assert.equal(rec.runs.length, 0);
  assert.equal(rec.nextRunAt, iso(at(2026, 10, 13, 9, 0)));
});

test("an unfinished previous run makes the next scheduled run skip; interval keeps its phase", async () => {
  const { relay, project, clock, adapter } = setup();
  adapter.plan = ["hold"];
  const s = relay.createSchedule(agentSchedule(project, { schedule: { kind: "interval", everyMinutes: 10 } }));
  clock.now = MONDAY_8AM + 10 * MIN + 5000;
  const [first] = relay.runDueSchedules();
  assert.equal(first.status, "running");
  await waitUntil(() => typeof adapter.release === "function");
  clock.now = MONDAY_8AM + 20 * MIN + 5000;
  const [second] = relay.runDueSchedules();
  assert.equal(second.status, "skipped");
  assert.match(second.error, /尚未结束/);
  assert.equal(relay.getSchedule(s.id).nextRunAt, iso(MONDAY_8AM + 30 * MIN));
  adapter.release();
  await waitUntil(() => relay.getSchedule(s.id).runs[1].status === "completed");
  assert.equal(relay.getSchedule(s.id).lastRun.status, "skipped");
  assert.equal(adapter.turns.length, 1);
});

test("dispatch failures are recorded and failed tasks resumed later turn the run completed", async () => {
  const { relay, project, clock, adapter } = setup();
  adapter.plan = ["fail"];
  const s = relay.createSchedule(agentSchedule(project, { schedule: { kind: "interval", everyMinutes: 10 } }));
  clock.now += 10 * MIN;
  const [run] = relay.runDueSchedules();
  await waitUntil(() => relay.getSchedule(s.id).lastRun.status === "failed");
  assert.match(relay.getSchedule(s.id).lastRun.error, /boom|失败/);
  relay.resumeTask(run.taskId);
  await waitUntil(() => relay.getSchedule(s.id).lastRun.status === "completed");
  assert.equal(relay.getSchedule(s.id).lastRun.error, "");

  fs.rmSync(project, { recursive: true, force: true });
  clock.now += 10 * MIN;
  const [missing] = relay.runDueSchedules();
  assert.equal(missing.status, "failed");
  assert.match(missing.error, /项目路径不存在/);
  assert.ok(relay.getSchedule(s.id).nextRunAt, "still scheduled");
});

test("restart marks a run whose task was running as interrupted", () => {
  const dir = tmpDir("sched-restart");
  const project = path.join(dir, "proj");
  fs.mkdirSync(project, { recursive: true });
  const store = createStore(dir);
  store.state.sessions.s1 = { id: "s1", title: "t", project, engine: "codex", messages: [], busy: true, draftAttachments: [] };
  store.state.order = ["s1"];
  store.state.tasks.t1 = {
    id: "t1", sessionId: "s1", status: "running", startedAt: "2026-10-12T01:00:00.000Z",
    input: { text: "x" }, createdAt: "2026-10-12T01:00:00.000Z",
  };
  store.state.schedules = {
    sch_1: {
      id: "sch_1",
      name: "日报",
      project,
      target: { type: "agent", engine: "codex" },
      prompt: "总结",
      schedule: { kind: "daily", time: "09:00" },
      sessionMode: "new",
      enabled: true,
      nextRunAt: iso(at(2026, 10, 12, 9, 0)),
      runs: [{ id: "run_1", at: "2026-10-12T01:00:00.000Z", trigger: "schedule", status: "running", taskId: "t1", sessionId: "s1" }],
    },
    broken: { id: "broken", name: "坏记录", schedule: { kind: "cron" }, target: { type: "agent", engine: "codex" }, project, prompt: "x", enabled: true },
  };
  store.save();
  store.close();
  const clock = { now: at(2026, 10, 12, 8, 0) };
  const { relay } = setup({ dataDir: dir, clock });
  const rec = relay.getSchedule("sch_1");
  assert.equal(rec.lastRun.status, "interrupted");
  assert.match(rec.lastRun.error, /重启/);
  assert.equal(rec.nextRunAt, iso(at(2026, 10, 12, 9, 0)), "future nextRunAt is kept");
  const broken = relay.getSchedule("broken");
  assert.equal(broken.enabled, false, "invalid stored records are kept but disabled");
  assert.equal(broken.nextRunAt, null);
  assert.ok(relay.snapshot().schedules.sch_1, "state snapshot keeps schedules");
});

test("the 30s timer starts with the relay, ticks due schedules, and is cleared by relay.close()", async () => {
  const calls = { set: [], clear: [] };
  const handle = { unrefed: false, unref() { this.unrefed = true; } };
  const { relay, project, clock } = setup({
    noModelCalls: true,
    schedules: {
      timer: true,
      setInterval: (fn, ms) => { calls.set.push({ fn, ms }); return handle; },
      clearInterval: (h) => { calls.clear.push(h); },
    },
  });
  assert.equal(TICK_MS, 30_000);
  assert.equal(calls.set.length, 1);
  assert.equal(calls.set[0].ms, 30_000);
  assert.equal(handle.unrefed, true, "timer never keeps the process alive");
  const s = relay.createSchedule(agentSchedule(project, { schedule: { kind: "interval", everyMinutes: 10 } }));
  clock.now += 10 * MIN;
  calls.set[0].fn();
  assert.equal(relay.getSchedule(s.id).runs.length, 1);
  await relay.close();
  assert.deepEqual(calls.clear, [handle]);
  clock.now += 10 * MIN;
  calls.set[0].fn();
  assert.equal(relay.getSchedule(s.id).runs.length, 1, "no runs after close");
  await relay.close();
  assert.equal(calls.clear.length, 1, "close is idempotent");
});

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
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch (_) {}
        resolve({ status: res.statusCode, json });
      });
    });
    req.on("error", reject);
    if (payload) req.end(payload);
    else req.end();
  });
}

test("HTTP schedule CRUD and run use the documented status codes", async () => {
  const { relay, project } = setup({ noModelCalls: true });
  const server = createAppServer({ relay, publicDir: path.join(__dirname, "..", "public"), port: 0 });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const empty = await request(port, "GET", "/api/schedules");
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.json, { schedules: [] });
    const invalid = await request(port, "POST", "/api/schedules", { ...agentSchedule(project), schedule: { kind: "interval", everyMinutes: 1 } });
    assert.equal(invalid.status, 400);
    assert.ok(invalid.json.error);
    const created = await request(port, "POST", "/api/schedules", agentSchedule(project));
    assert.equal(created.status, 201);
    const id = created.json.id;
    assert.equal((await request(port, "GET", `/api/schedules/${id}`)).json.id, id);
    const listed = await request(port, "GET", "/api/schedules");
    assert.equal(listed.json.schedules.length, 1);
    const patched = await request(port, "PATCH", `/api/schedules/${id}`, { enabled: false });
    assert.equal(patched.status, 200);
    assert.equal(patched.json.nextRunAt, null);
    const run = await request(port, "POST", `/api/schedules/${id}/run`);
    assert.equal(run.status, 202);
    assert.equal(run.json.run.status, "skipped");
    assert.equal(run.json.run.trigger, "manual");
    assert.equal(run.json.schedule.lastRun.id, run.json.run.id);
    const state = await request(port, "GET", "/api/state");
    assert.ok(state.json.schedules[id]);
    assert.equal((await request(port, "DELETE", `/api/schedules/${id}`)).json.ok, true);
    assert.equal((await request(port, "GET", `/api/schedules/${id}`)).status, 404);
    assert.equal((await request(port, "PATCH", `/api/schedules/${id}`, { enabled: true })).status, 404);
    assert.equal((await request(port, "POST", `/api/schedules/${id}/run`, {})).status, 404);
    assert.equal((await request(port, "DELETE", `/api/schedules/${id}`)).status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await relay.close();
  }
});
