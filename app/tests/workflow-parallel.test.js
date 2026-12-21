"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const childProcess = require("node:child_process");
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  childProcess[name] = () => { throw Error("WORKFLOW_PARALLEL_FIXTURE_NO_REAL_PROCESS:" + name); };
}
globalThis.fetch = () => { throw Error("WORKFLOW_PARALLEL_FIXTURE_NO_EXTERNAL_FETCH"); };
const { tmpDir, waitUntil } = require("./helpers");
const { createRelay } = require("../lib/relay");
const { createMemoryVault } = require("../lib/model-sources");
const { fileOf } = require("../lib/store");
const fixtureOwners = new WeakMap();

async function flush(h) {
  for (let i = 0; i < 90; i += 1) await Promise.resolve();
  // Context-tool integration performs real local I/O before the fake adapter
  // exists. Wait for an actual live turn, or for settlement to remove its job.
  const ready = () => [...h.relay.jobs.values()].every(job => job.adapter?.current && !job.adapter.current.settled);
  await waitUntil(ready, 3000);
  for (let i = 0; i < 90; i += 1) await Promise.resolve();
  await waitUntil(ready, 3000);
}

function setup(t, extra) {
  const opts = extra || {};
  const adapters = [];
  const turns = [];
  let time = Date.parse("2026-10-13T01:00:00.000Z");
  let timerId = 0;
  const timers = new Map();
  let createFakeAdapter;
  function setFakeTimer(fn) { const id = ++timerId; timers.set(id, fn); return id; }
  function clearFakeTimer(id) { timers.delete(id); }
  const dataDir = opts.dataDir || tmpDir("wf-parallel");
  const home = path.join(dataDir, "empty-home"), vault = createMemoryVault();
  vault.get = async () => { throw Error("WORKFLOW_PARALLEL_FIXTURE_NO_CREDENTIAL_READ"); };
  const relay = createRelay({
    dataDir, now: () => time, artifactTimer: false,
    setTimeout: setFakeTimer, clearTimeout: clearFakeTimer,
    setInterval: setFakeTimer, clearInterval: clearFakeTimer,
    schedules: { timer: false }, projectMenu: { timer: false }, resolveEngines: () => [],
    libraryHome: home, skillRoots: [], mcpSources: [], integrationEnv: {}, modelSourceVault: vault,
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    managedBrowserOptions: { profileRoot: path.join(dataDir, "browser-profile") },
    git: { run: async () => ({ ok: false, stderr: "synthetic" }) },
    harnessScanner: {
      subscribe: () => () => {}, peek: () => null,
      scanHarnessesAsync: async () => [], readLocalAuthAsync: async () => ({ status: "unknown" }),
      status: () => ({ scanning: false, scannedAt: null }), async close() {},
    },
    createCodex: createFakeAdapter = function fakeAdapter(factory) {
      const adapter = {
        nativeId: `native-${adapters.length + 1}`, turns: [], interrupts: [],
        async start() {}, async initialize() {},
        async threadStart() { return { thread: { id: this.nativeId } }; },
        async threadResume(p) { this.nativeId = p.threadId; },
        async runTurn(p) {
          let resolve;
          const promise = new Promise((done) => { resolve = done; });
          const turn = { p, id: `${this.nativeId}-turn-${this.turns.length + 1}`, resolve, settled: false };
          this.turns.push(turn); turns.push({ adapter: this, turn }); this.current = turn;
          factory.onEvent({ type: "notification", method: "turn/started", params: {
            threadId: this.nativeId, turn: { id: turn.id, status: "inProgress" },
          } });
          return promise;
        },
        finish(text, status) {
          if (!this.current || this.current.settled) return;
          this.current.settled = true;
          const resultStatus = status || "completed";
          this.current.resolve({
            text: text || "done", status: resultStatus, turnId: this.current.id,
            completed: { status: resultStatus, ...(resultStatus === "failed" ? { error: { message: "步骤失败" } } : {}) },
          });
        },
        async turnInterrupt(p) { this.interrupts.push(p); this.finish("stopped", "interrupted"); },
        async close() { this.finish("closed", "interrupted"); },
      };
      adapters.push(adapter);
      return adapter;
    },
    createGrok(factory) {
      const adapter = createFakeAdapter(factory);
      adapter.sessionNew = async function sessionNew() { return { sessionId: this.nativeId }; };
      adapter.sessionLoad = async function sessionLoad(p) { this.nativeId = p.sessionId; };
      adapter.sessionPrompt = async function sessionPrompt(p) {
        const result = await this.runTurn(p);
        return { ...result, stopReason: result.status === "completed" ? "end_turn" : "cancelled" };
      };
      adapter.sessionCancel = function sessionCancel() { this.finish("stopped", "interrupted"); };
      return adapter;
    },
  });
  relay.saveSoon = () => relay.saveNow();
  relay.patchSettings({ maxConcurrentTasks: opts.limit || 2, maxConcurrentPerEngine: opts.limit || 2, autoCollectArtifacts: false, contextMaxChars: opts.maxChars || 64000 });
  let parent;
  if (opts.parentId) parent = relay.getSession(opts.parentId);
  else {
    const project = path.join(dataDir, "project");
    fs.mkdirSync(project, { recursive: true });
    parent = relay.createSession({ project, engine: "codex", title: "父会话" });
  }
  let owner = fixtureOwners.get(t);
  if (!owner) {
    owner = { relays: [], directories: new Set() }; fixtureOwners.set(t, owner);
    t.after(async () => {
      for (const instance of owner.relays.slice().reverse()) await instance.close();
      for (const dir of owner.directories) {
        const absolute = path.resolve(dir);
        assert.equal(path.dirname(absolute), path.resolve(os.tmpdir()));
        assert.match(path.basename(absolute), /^agent-relay-app-wf-parallel-/);
        fs.rmSync(absolute, { recursive: true, force: true });
      }
    });
  }
  owner.relays.push(relay); owner.directories.add(dataDir);
  function create(steps) {
    return relay.createWorkflow({ sessionId: parent.id, name: "并行研究", steps, autoStart: true });
  }
  function adapterFor(wfId, index) {
    const step = relay.getWorkflow(wfId).steps[index];
    const job = relay.getJob(step.sessionId || parent.id);
    assert.ok(job && job.adapter, `第 ${index + 1} 步应已开始`);
    return job.adapter;
  }
  function finish(wfId, index, text, status) { adapterFor(wfId, index).finish(text, status); }
  return { relay, parent, adapters, turns, create, adapterFor, finish, dataDir, advance(ms) { time += ms; } };
}

function steps() {
  return [
    { engine: "codex", role: "方案甲", group: "research", text: "调研甲", executionMode: "read-only" },
    { engine: "codex", role: "方案乙", group: "research", text: "调研乙", executionMode: "read-only" },
    { engine: "codex", role: "汇总", text: "比较两个方案", executionMode: "read-only" },
  ];
}

function fanouts(h) { return h.parent.messages.filter((msg) => msg.role === "fanout"); }

test("parallel readonly steps create isolated children, update fanout SSE and wait at the barrier", async (t) => {
  const h = setup(t);
  const events = [];
  h.relay.subscribe(h.parent.id, { write(text) { events.push(text); } });
  const wf = h.create(steps()); await flush(h);
  const running = h.relay.getWorkflow(wf.id);
  assert.equal(h.relay.jobs.size, 2);
  assert.equal(running.steps[0].status, "running");
  assert.equal(running.steps[1].status, "running");
  assert.equal(running.steps[2].taskId, null);
  for (let i = 0; i < 2; i += 1) {
    const child = h.relay.getSession(running.steps[i].sessionId);
    assert.equal(child.parentSessionId, h.parent.id);
    assert.equal(child.workflowId, wf.id);
    assert.equal(child.stepIndex, i);
    assert.equal(child.project, h.parent.project);
    assert.equal(child.title, `并行研究 · ${steps()[i].role}`);
  }
  assert.deepEqual(fanouts(h)[0].children.map((child) => child.status), ["running", "running"]);
  assert.equal(fanouts(h)[0].createdAt, "2026-10-13T01:00:00.000Z");
  assert.ok(events.some((event) => event.includes('"role":"fanout"') && event.includes('"status":"running"')));
  const rev = h.parent.rev;
  h.advance(1000); h.finish(wf.id, 0, "甲结果"); await flush(h);
  assert.equal(h.relay.getWorkflow(wf.id).status, "running");
  assert.equal(h.relay.getWorkflow(wf.id).steps[2].taskId, null);
  assert.deepEqual(fanouts(h)[0].children.map((child) => child.status), ["completed", "running"]);
  assert.ok(h.parent.rev > rev);
  assert.equal(h.parent.lastActivityAt, "2026-10-13T01:00:01.000Z");
  h.finish(wf.id, 1, "乙结果"); await flush(h);
  assert.equal(h.relay.getWorkflow(wf.id).steps[2].status, "running");
  const summaryTurn = h.adapterFor(wf.id, 2).current.p.text;
  assert.match(summaryTurn, /并行步骤的结果/);
  assert.match(summaryTurn, /第 1 步 · 方案甲 · codex/);
  assert.match(summaryTurn, /甲结果/); assert.match(summaryTurn, /乙结果/);
  h.finish(wf.id, 2, "综合结论"); await flush(h);
  assert.equal(h.relay.getWorkflow(wf.id).status, "completed");
});

test("child context is frozen at group start, includes same-engine parent replies and excludes drafts", async (t) => {
  const h = setup(t);
  h.parent.messages.push({ id: "parent-user", role: "user", text: "原始任务标记" }, { id: "parent-agent", role: "agent", engine: "codex", status: "completed", text: "父回复标记" });
  h.parent.draft = "草稿不该进入子会话";
  const wf = h.create(steps());
  h.parent.messages.push({ id: "later", role: "user", text: "小组开始后的补充" });
  await flush(h);
  for (let i = 0; i < 2; i += 1) {
    const prompt = h.adapterFor(wf.id, i).current.p.text;
    assert.match(prompt, /原始任务标记/); assert.match(prompt, /父回复标记/);
    assert.match(prompt, new RegExp(steps()[i].text));
    assert.equal(prompt.includes("草稿不该进入子会话"), false);
    assert.equal(prompt.includes("小组开始后的补充"), false);
  }
  h.relay.cancelWorkflow(wf.id); await flush(h);
});

test("child context uses the configured truncation budget while retaining the current instruction", async (t) => {
  const h = setup(t, { maxChars: 1024 });
  h.parent.messages.push({ id: "long", role: "agent", engine: "codex", status: "completed", text: "父".repeat(4000) });
  const wf = h.create(steps()); await flush(h);
  for (let i = 0; i < 2; i += 1) {
    const prompt = h.adapterFor(wf.id, i).current.p.text;
    assert.ok(prompt.length <= 1024, `上下文长度 ${prompt.length}`);
    assert.match(prompt, new RegExp(steps()[i].text));
  }
  h.relay.cancelWorkflow(wf.id); await flush(h);
});

test("one failed child does not stop siblings; retry runs only failed members before advancing", async (t) => {
  const h = setup(t); const wf = h.create(steps()); await flush(h);
  h.finish(wf.id, 0, "失败残留", "failed"); await flush(h);
  assert.equal(h.relay.getWorkflow(wf.id).status, "running");
  assert.throws(() => h.relay.skipWorkflowStep(wf.id, 0), (err) => err.statusCode === 409);
  h.finish(wf.id, 1, "乙成功"); await flush(h);
  assert.equal(h.relay.getWorkflow(wf.id).status, "paused");
  assert.match(h.relay.getWorkflow(wf.id).error, /第 1 步/);
  assert.equal(h.relay.getWorkflow(wf.id).steps[2].taskId, null);
  const successfulTaskId = h.relay.getWorkflow(wf.id).steps[1].taskId;
  h.relay.resumeWorkflow(wf.id); await flush(h);
  assert.equal(h.relay.jobs.size, 1);
  assert.equal(h.relay.getWorkflow(wf.id).steps[1].taskId, successfulTaskId);
  assert.match(h.adapterFor(wf.id, 0).current.p.text, /中断处继续/);
  h.finish(wf.id, 0, "甲重试成功"); await flush(h);
  const summary = h.adapterFor(wf.id, 2).current.p.text;
  assert.match(summary, /甲重试成功/); assert.match(summary, /乙成功/);
  assert.equal(summary.includes("失败残留"), false);
  h.finish(wf.id, 2, "final"); await flush(h);
  assert.equal(h.relay.getWorkflow(wf.id).status, "completed");
  assert.equal(fanouts(h).length, 1);
});

test("skipping the failed member updates fanout and lets the next step consume successful results", async (t) => {
  const h = setup(t); const wf = h.create(steps()); await flush(h);
  h.finish(wf.id, 0, "bad", "failed"); h.finish(wf.id, 1, "乙已完成"); await flush(h);
  h.relay.skipWorkflowStep(wf.id, 0);
  assert.equal(fanouts(h)[0].children[0].status, "skipped");
  h.relay.resumeWorkflow(wf.id); await flush(h);
  assert.match(h.adapterFor(wf.id, 2).current.p.text, /乙已完成/);
  h.finish(wf.id, 2, "final"); await flush(h);
  assert.equal(h.relay.getWorkflow(wf.id).status, "completed");
});

test("same-project writers within a parallel group run concurrently when limits allow", async (t) => {
  const h = setup(t);
  const plan = steps(); plan[0].executionMode = "project"; plan[1].executionMode = "full";
  const wf = h.create(plan); await flush(h);
  assert.equal(h.relay.jobs.size, 2);
  assert.deepEqual(fanouts(h)[0].children.map((child) => child.status), ["running", "running"]);
  assert.equal(h.relay.getWorkflow(wf.id).steps[2].taskId, null);
  h.finish(wf.id, 0, "changed A"); await flush(h);
  assert.equal(h.relay.jobs.size, 1);
  assert.equal(h.relay.getWorkflow(wf.id).steps[2].taskId, null);
  h.finish(wf.id, 1, "changed B"); await flush(h);
  h.finish(wf.id, 2, "final"); await flush(h);
});

test("nonadjacent occurrences of the same group create separate fanouts and fresh child sessions", async (t) => {
  const h = setup(t);
  const plan = [...steps(), ...steps().slice(0, 2)];
  const wf = h.create(plan); await flush(h);
  const firstChildren = h.relay.getWorkflow(wf.id).steps.slice(0, 2).map((step) => step.sessionId);
  h.finish(wf.id, 0, "first A"); h.finish(wf.id, 1, "first B"); await flush(h);
  h.finish(wf.id, 2, "middle"); await flush(h);
  assert.equal(fanouts(h).length, 2);
  const secondChildren = h.relay.getWorkflow(wf.id).steps.slice(3, 5).map((step) => step.sessionId);
  assert.ok(secondChildren.every((id) => !firstChildren.includes(id)));
  assert.equal(h.relay.jobs.size, 2);
  h.finish(wf.id, 3, "second A"); h.finish(wf.id, 4, "second B"); await flush(h);
  assert.equal(h.relay.getWorkflow(wf.id).status, "completed");
});

test("cancelling a workflow stops every running child and never dispatches the summary step", async (t) => {
  const h = setup(t); const wf = h.create(steps()); await flush(h);
  const active = [h.adapterFor(wf.id, 0), h.adapterFor(wf.id, 1)];
  h.relay.cancelWorkflow(wf.id); await flush(h);
  assert.equal(h.relay.jobs.size, 0);
  assert.equal(h.relay.getWorkflow(wf.id).status, "cancelled");
  assert.equal(h.relay.getWorkflow(wf.id).steps[2].taskId, null);
  assert.ok(active.every((adapter) => adapter.interrupts.length === 1));
  assert.deepEqual(fanouts(h)[0].children.map((child) => child.status), ["interrupted", "interrupted"]);
});

test("default global limit 1 still executes grouped children serially", async (t) => {
  const h = setup(t, { limit: 1 }); const wf = h.create(steps()); await flush(h);
  assert.equal(h.relay.jobs.size, 1);
  assert.equal(h.relay.getWorkflow(wf.id).steps[1].status, "queued");
  h.finish(wf.id, 0, "A"); await flush(h);
  assert.equal(h.relay.getWorkflow(wf.id).steps[1].status, "running");
  h.finish(wf.id, 1, "B"); await flush(h);
  h.finish(wf.id, 2, "final"); await flush(h);
});

test("parallel summaries clip every result proportionally and retain segment attribution", async (t) => {
  const h = setup(t, { maxChars: 1024 }); const wf = h.create(steps()); await flush(h);
  h.finish(wf.id, 0, "甲".repeat(6000)); h.finish(wf.id, 1, "乙".repeat(3000)); await flush(h);
  const task = h.relay.getTask(h.relay.getWorkflow(wf.id).steps[2].taskId);
  const summary = task.input.text.split("并行步骤的结果：\n")[1];
  assert.ok(summary.length <= 1024);
  assert.match(summary, /第 1 步 · 方案甲 · codex（已截断）/);
  assert.match(summary, /第 2 步 · 方案乙 · codex（已截断）/);
  const a = (summary.match(/甲/g) || []).length;
  const b = (summary.match(/乙/g) || []).length;
  assert.ok(a / b > 1.9 && a / b < 2.1, `比例 ${a}/${b}`);
  h.finish(wf.id, 2, "final"); await flush(h);
});

test("a short parallel conclusion survives a much longer sibling within the receiving step's budget", async t => {
  const h = setup(t, { maxChars: 1024 });
  const plan = steps();
  plan[2].text = "MERGE_INSTRUCTION_" + "m".repeat(220);
  const wf = h.create(plan); await flush(h);
  h.finish(wf.id, 0, "A".repeat(20000)); h.finish(wf.id, 1, "B_DECISION"); await flush(h);
  const input = h.relay.getTask(h.relay.getWorkflow(wf.id).steps[2].taskId).input.text;
  assert.ok(input.includes(plan[2].text));
  assert.ok(input.length <= 1024);
  assert.match(input, /B_DECISION/);
  h.finish(wf.id, 2, "final"); await flush(h);
});

test("disabling background sharing preserves the explicit prior step for other engines and parallel children", async t => {
  for (const parallel of [false, true]) {
    const h = setup(t);
    h.relay.patchSettings({ shareContext: false });
    h.parent.messages.push({ id: "unrelated-reply", role: "agent", engine: "codex", status: "completed", text: "PRIVATE_BACKGROUND" });
    const next = parallel ? ["audit", "inspect"] : ["audit"];
    const wf = h.create([{ engine: "codex", text: "write", role: "writer" }, ...next.map(role => (
      { engine: "grok", role, text: role, ...(parallel ? { group: "review" } : {}) }
    ))]);
    await flush(h); h.finish(wf.id, 0, "SOURCE_DECISION"); await flush(h);
    for (let i = 1; i < next.length + 1; i++) {
      const input = h.adapterFor(wf.id, i).current.p.text;
      assert.equal(input.split("SOURCE_DECISION").length - 1, 1);
      assert.doesNotMatch(input, /PRIVATE_BACKGROUND/);
      h.finish(wf.id, i, "done");
    }
    await flush(h);
  }
});

test("a cross-engine step holds when its predecessor's completed reply no longer matches the task", async t => {
  const h = setup(t);
  const wf = h.create([{ engine: "codex", text: "write" }, { engine: "grok", text: "review" }]);
  await flush(h);
  h.relay.pauseWorkflow(wf.id); h.finish(wf.id, 0, "ORIGINAL_REPLY"); await flush(h);
  const task = h.relay.getTask(h.relay.getWorkflow(wf.id).steps[0].taskId);
  h.parent.messages.find(message => message.id === task.responseMessageId).taskId = "different-task";
  assert.throws(() => h.relay.resumeWorkflow(wf.id), e => e.statusCode === 409 && /已完成回复/.test(e.message));
  assert.equal(h.relay.getWorkflow(wf.id).steps[1].taskId, null);
  assert.equal(h.relay.jobs.size, 0);
});

test("team templates retain group and children stay out of the default session list", async (t) => {
  const h = setup(t);
  h.relay.patchSettings({ teams: [{ id: "team", name: "团队", steps: steps().slice(0, 2).map((step) => ({ ...step, instruction: step.text })) }] });
  const wf = h.relay.createWorkflow({ sessionId: h.parent.id, teamId: "team", goal: "团队目标", autoStart: true }); await flush(h);
  assert.deepEqual(wf.steps.map((step) => step.group), ["research", "research"]);
  assert.deepEqual(h.relay.getSettings().teams[0].steps.map((step) => step.group), ["research", "research"]);
  assert.equal(h.relay.listSessions().sessions.length, 1);
  assert.equal(h.relay.listSessions({ includeChildren: "1" }).sessions.length, 3);
  assert.throws(() => h.relay.createWorkflow({ sessionId: h.parent.id, steps: [{ engine: "codex", text: "x", group: 42 }] }), (err) => err.statusCode === 400);
  h.relay.cancelWorkflow(wf.id); await flush(h);
});

test("editing future groups keeps the active barrier, while extending active membership is rejected", async (t) => {
  const h = setup(t);
  const wf = h.create([...steps(), { engine: "codex", text: "later", group: "future" }]); await flush(h);
  h.relay.patchWorkflowStep(wf.id, 3, { group: "changed-future" });
  assert.throws(() => h.relay.patchWorkflowStep(wf.id, 2, { group: "research" }), (err) => err.statusCode === 409);
  assert.throws(() => h.relay.insertWorkflowStep(wf.id, { index: 1, step: { engine: "codex", text: "inside" } }), (err) => err.statusCode === 409);
  assert.throws(() => h.relay.insertWorkflowStep(wf.id, { index: 2, step: { engine: "codex", text: "extend", group: "research" } }), (err) => err.statusCode === 409);
  h.finish(wf.id, 0, "A"); await flush(h);
  assert.equal(h.relay.getWorkflow(wf.id).steps[2].taskId, null);
  h.finish(wf.id, 1, "B"); await flush(h);
  assert.equal(h.relay.getWorkflow(wf.id).steps[2].status, "running");
  h.relay.cancelWorkflow(wf.id); await flush(h);
});

test("deleting a parent with running children is rejected and idle deletion removes child records", async (t) => {
  const h = setup(t); const wf = h.create(steps()); await flush(h);
  assert.throws(() => h.relay.deleteSession(h.parent.id), (err) => err.statusCode === 409);
  const childIds = h.relay.getWorkflow(wf.id).steps.slice(0, 2).map((step) => step.sessionId);
  h.relay.cancelWorkflow(wf.id); await flush(h);
  h.relay.deleteSession(h.parent.id);
  assert.ok(childIds.every((id) => !h.relay.store.state.sessions[id]));
  assert.equal(h.relay.store.state.workflows[wf.id], undefined);
});

// Recovery contract: children that were
// running when the service stopped have no proof that their native execution ended.
// Resuming the group must not start overlapping runs; the workflow stays paused and
// says why. This test used to expect both children to run again.
test("restart pauses fanout children and resuming the group never starts an overlapping run", async (t) => {
  const h = setup(t); const wf = h.create(steps()); await flush(h);
  const persisted = JSON.parse(JSON.stringify(h.relay.store.state));
  const dir = tmpDir("wf-parallel-restart");
  fs.writeFileSync(fileOf(dir), JSON.stringify(persisted));
  const resumed = setup(t, { dataDir: dir, parentId: h.parent.id });
  assert.equal(resumed.relay.getWorkflow(wf.id).status, "paused");
  assert.deepEqual(fanouts(resumed)[0].children.map((child) => child.status), ["paused", "paused"]);
  const members0 = resumed.relay.getWorkflow(wf.id).steps.slice(0, 2);
  for (const step of members0) assert.equal(resumed.relay.getSession(step.sessionId).stopState, "unconfirmed");
  resumed.relay.resumeWorkflow(wf.id); await flush(resumed);
  assert.equal(resumed.relay.getWorkflow(wf.id).status, "paused");
  assert.match(resumed.relay.getWorkflow(wf.id).error, /尚未确认/);
  assert.equal(resumed.relay.jobs.size, 0);
  assert.equal(resumed.turns.length, 0);
  assert.equal(fanouts(resumed).length, 1);
  const other = resumed.relay.createSession({ project: h.parent.project, engine: "codex" });
  const unrelated = resumed.relay.enqueueTask({ sessionId: other.id, text: "unrelated session" });
  await flush(resumed);
  assert.equal(resumed.relay.getTask(unrelated.id).status, "running");
  resumed.relay.getJob(other.id).adapter.finish("other done"); await flush(resumed);
  resumed.relay.cancelWorkflow(wf.id); await flush(resumed);
  h.relay.cancelWorkflow(wf.id); await flush(h);
});

test("after confirming interrupted members, resuming continues each one in its own native session and finishes", async (t) => {
  const h = setup(t); const wf = h.create(steps()); await flush(h);
  const nativeIds = h.relay.getWorkflow(wf.id).steps.slice(0, 2).map((step) => h.relay.getJob(step.sessionId).nativeId);
  const dir = tmpDir("wf-parallel-confirm");
  fs.writeFileSync(fileOf(dir), JSON.stringify(h.relay.store.state));
  const resumed = setup(t, { dataDir: dir, parentId: h.parent.id });
  const members = resumed.relay.getWorkflow(wf.id).steps.slice(0, 2);
  for (const step of members) {
    assert.equal(resumed.relay.getSession(step.sessionId).stopState, "unconfirmed");
    const confirmed = await resumed.relay.confirmExecutionEnded(step.sessionId);
    assert.equal(confirmed.by, "user");
    assert.equal(resumed.relay.getSession(step.sessionId).stopState, null);
    if (step === members[0]) {
      resumed.relay.resumeWorkflow(wf.id); await flush(resumed);
      assert.equal(resumed.relay.getWorkflow(wf.id).status, "paused");
      assert.equal(resumed.turns.length, 0);
    }
  }

  resumed.relay.resumeWorkflow(wf.id); await flush(resumed);
  const running = resumed.relay.getWorkflow(wf.id);
  assert.equal(running.status, "running");
  assert.equal(resumed.relay.jobs.size, 2);
  assert.deepEqual(running.steps.slice(0, 2).map((step) => resumed.relay.getJob(step.sessionId).nativeId), nativeIds);
  assert.deepEqual(running.steps.slice(0, 2).map((step) => step.sessionId), members.map((step) => step.sessionId), "no new member conversations");
  for (const { turn } of resumed.turns) assert.doesNotMatch(JSON.stringify(turn.p), /调研甲|调研乙/, "the original instruction is not replayed");
  resumed.finish(wf.id, 0, "A"); await flush(resumed);
  assert.equal(resumed.relay.getWorkflow(wf.id).steps[2].taskId, null, "the summary waits for the whole group");
  resumed.finish(wf.id, 1, "B"); await flush(resumed);
  assert.equal(resumed.relay.getWorkflow(wf.id).steps[2].status, "running");
  resumed.finish(wf.id, 2, "summary"); await flush(resumed);
  assert.equal(resumed.relay.getWorkflow(wf.id).status, "completed");
  assert.equal(fanouts(resumed).length, 1);
  h.relay.cancelWorkflow(wf.id); await flush(h);
});

test("children receive child-owned snapshots of sent parent attachments and exclude draft files", async (t) => {
  const h = setup(t);
  const sent = h.relay.addAttachment(h.parent.id, { name: "sent.txt", mime: "text/plain", data: Buffer.from("SENT_FILE_CONTEXT_MARKER").toString("base64") });
  const draft = h.relay.addAttachment(h.parent.id, { name: "draft.txt", mime: "text/plain", data: Buffer.from("DRAFT_FILE_NOT_SENT").toString("base64") });
  h.parent.messages.push({ id: "sent-message", role: "user", text: "请分析已发送附件", attachments: [sent] });
  h.parent.draftAttachments = [draft];
  const wf = h.create(steps()); await flush(h);
  for (let i = 0; i < 2; i += 1) {
    const step = h.relay.getWorkflow(wf.id).steps[i];
    const task = h.relay.getTask(step.taskId);
    assert.equal(task.input.attachments.length, 1);
    assert.notEqual(task.input.attachments[0], sent.id);
    assert.equal(h.relay.files.get(task.input.attachments[0]).sessionId, step.sessionId);
    const payload = JSON.stringify(h.adapterFor(wf.id, i).current.p.input);
    assert.match(payload, /SENT_FILE_CONTEXT_MARKER/);
    assert.equal(payload.includes("DRAFT_FILE_NOT_SENT"), false);
  }
  h.relay.cancelWorkflow(wf.id); await flush(h);
});

test("children receive historical text files and explain why unselected historical images are not forwarded", async (t) => {
  const h = setup(t);
  const text = h.relay.addAttachment(h.parent.id, { name: "notes.txt", mime: "text/plain", data: Buffer.from("ACP_TEXT_CONTEXT_MARKER").toString("base64") });
  const image = h.relay.addAttachment(h.parent.id, { name: "diagram.png", mime: "image/png", data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64") });
  h.parent.messages.push({ id: "parent-files", role: "user", text: "分析文件", attachments: [text, image] });
  h.parent.draftAttachments = [];
  const plan = steps(); plan[0].engine = "grok";
  const wf = h.create(plan); await flush(h);
  const acp = h.adapterFor(wf.id, 0).current.p;
  assert.match(acp.text, /历史图片未明确选择.*diagram\.png/);
  assert.match(JSON.stringify(acp.prompt), /ACP_TEXT_CONTEXT_MARKER/);
  assert.equal(acp.prompt.some((item) => item.resource && item.resource.mimeType === "image/png"), false);
  const codex = h.adapterFor(wf.id, 1).current.p;
  assert.equal(codex.input.some((item) => item.type === "localImage"), false);
  assert.match(codex.input.find((item) => item.type === "text").text, /历史图片未明确选择.*diagram\.png/);
  h.relay.cancelWorkflow(wf.id); await flush(h);
});

test("files attached to omitted parent history are not copied into child turns", async (t) => {
  const h = setup(t, { maxChars: 1024 });
  const old = h.relay.addAttachment(h.parent.id, { name: "omitted.txt", mime: "text/plain", data: Buffer.from("OMITTED_ATTACHMENT_MARKER").toString("base64") });
  h.parent.messages.push(
    { id: "old", role: "user", text: "旧消息", attachments: [old] },
    { id: "new", role: "agent", engine: "codex", status: "completed", text: "最新上下文".repeat(1000) },
  );
  h.parent.draftAttachments = [];
  const wf = h.create(steps()); await flush(h);
  for (let i = 0; i < 2; i += 1) {
    const task = h.relay.getTask(h.relay.getWorkflow(wf.id).steps[i].taskId);
    assert.equal(task.input.attachments.length, 0);
    assert.equal(JSON.stringify(h.adapterFor(wf.id, i).current.p.input).includes("OMITTED_ATTACHMENT_MARKER"), false);
  }
  h.relay.cancelWorkflow(wf.id); await flush(h);
});

test("historical attachment copying respects the per-turn count limit without failing the group", async (t) => {
  const h = setup(t);
  for (let i = 0; i < 13; i += 1) {
    h.parent.draftAttachments = [];
    const file = h.relay.addAttachment(h.parent.id, { name: `file-${i}.txt`, mime: "text/plain", data: Buffer.from(`CONTENT_${i}`).toString("base64") });
    h.parent.messages.push({ id: `message-${i}`, role: "user", text: `文件 ${i}`, attachments: [file] });
  }
  h.parent.draftAttachments = [];
  const wf = h.create(steps()); await flush(h);
  for (let i = 0; i < 2; i += 1) {
    const task = h.relay.getTask(h.relay.getWorkflow(wf.id).steps[i].taskId);
    assert.equal(task.input.attachments.length, 12);
    assert.match(task.input.text, /附件未转发.*file-12\.txt/);
    assert.equal(task.status, "running");
    assert.equal(JSON.stringify(h.adapterFor(wf.id, i).current.p.input).includes("CONTENT_12"), false);
  }
  h.relay.cancelWorkflow(wf.id); await flush(h);
});
