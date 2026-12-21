"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const os = require("node:os");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createMemoryVault } = require("../lib/model-sources");
const { snapshotInput } = require("../lib/tasks");
const { normalizeSettings } = require("../lib/store");

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-settings-capabilities-"));
  const relay = createRelay({ dataDir: dir, noModelCalls: true, artifactTimer: false,
    skillRoots: [], mcpSources: [], modelSourceVault: createMemoryVault(),
    schedules: { timer: false }, resolveEngines: () => [],
    harnessScanner: { peek: () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {},
      status: () => ({ scanning: false }), async close() {} },
  });
  t.after(async () => {
    await relay.close();
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(dir).startsWith("mh-settings-capabilities-"));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { relay, dir };
}

async function saveSource(relay) {
  return relay.modelSources.upsert({ name: "Synthetic directory", kind: "cpa", executionTopology: "unknown",
    baseUrl: "https://example.invalid/v1", api: "openai-completions", models: [{ id: "model-a" }] });
}

function request(port, body) {
  return new Promise((resolve, reject) => {
    const bytes = Buffer.from(JSON.stringify(body));
    const req = http.request({ hostname: "127.0.0.1", port, path: "/api/settings", method: "PATCH",
      headers: { "Content-Type": "application/json", "Content-Length": bytes.length } }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
    });
    req.on("error", reject); req.end(bytes);
  });
}

test("unsupported subagent model settings reject atomically while explicit reset stays compatible", t => {
  const { relay } = fixture(t);
  const before = relay.getSettings();
  for (const engine of ["claude", "codex", "pi"]) {
    for (const subagentModel of ["model-b", 1, {}, false]) {
      assert.throws(() => relay.patchSettings({ theme: "dark", agentDefaults: { [engine]: { subagentModel } } }),
        e => e.statusCode === 400 && e.message.includes("不支持 subagentModel"));
      assert.deepEqual(relay.getSettings(), before);
    }
  }
  for (const subagentModel of [null, ""]) {
    const result = relay.patchSettings({ agentDefaults: { claude: { subagentModel, model: "main-model" } } });
    assert.equal(result.agentDefaults.claude.model, "main-model");
    assert.equal(Object.hasOwn(result.agentDefaults.claude, "subagentModel"), false);
  }
});

test("real settings HTTP returns errors instead of claiming unsupported fields or Pi modes were saved", async t => {
  const { relay } = fixture(t);
  const server = createAppServer({ relay, publicDir: path.join(__dirname, "..", "public"), port: 0 });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const before = relay.getSettings();
  for (const body of [
    { theme: "dark", agentDefaults: { claude: { subagentModel: "synthetic-child" } } },
    { theme: "dark", agentDefaults: { pi: { executionMode: "auto-approve" } } },
    { theme: "dark", agentDefaults: { " pi ": { executionMode: "auto-approve" } } },
    { theme: "dark", teams: [{ id: "invalid-pi", steps: [{ engine: "pi", executionMode: "auto-approve" }] }] },
    { theme: "dark", teams: [{ id: "invalid-pi", steps: [{ engine: " pi ", executionMode: "auto-approve" }] }] },
    { theme: "dark", defaultEngine: "pi", executionMode: "auto-approve" },
  ]) {
    const response = await request(server.address().port, body);
    assert.equal(response.status, 400); assert.equal(typeof response.body.error, "string");
    assert.deepEqual(relay.getSettings(), before);
  }
});

test("Pi templates accept implemented modes and reject unsupported modes without changing saved state", t => {
  const { relay } = fixture(t);
  for (const executionMode of ["read-only", "project", "full"]) {
    const result = relay.patchSettings({ teams: [{ id: "pi-team", steps: [{ engine: "pi", executionMode }] }] });
    assert.equal(result.teams[0].steps[0].executionMode, executionMode);
  }
  const before = relay.getSettings();
  for (const executionMode of ["auto-approve", "invented-mode"]) {
    assert.throws(() => relay.patchSettings({ teams: [{ id: "pi-team", steps: [{ engine: "pi", executionMode }] }] }),
      e => e.statusCode === 400);
    assert.deepEqual(relay.getSettings(), before);
  }
  assert.equal(relay.patchSettings({ agentDefaults: { codex: { executionMode: "full" } } }).agentDefaults.codex.executionMode, "full");
});

test("unrelated preferences retain historical Pi records rather than rewriting stored history", t => {
  const { relay } = fixture(t);
  relay.store.state.settings.teams = normalizeSettings({ teams: [{ id: "historic-pi", name: "Historical", steps: [{ engine: "pi", executionMode: "full" }] }] }).teams;
  const before = JSON.stringify(relay.store.state.settings.teams);
  relay.patchSettings({ theme: "dark" });
  assert.equal(JSON.stringify(relay.store.state.settings.teams), before);
});

test("workflow create, insertion and paused edit reject unsupported Pi modes before changing any workflow", async t => {
  const { relay, dir } = fixture(t);
  const source = await saveSource(relay);
  const session = relay.createSession({ project: dir, engine: "codex" });
  const step = { engine: "pi", text: "Synthetic task", model: "model-a", sourceConnectionId: source.id,
    sourceConnectionRevision: source.revision, executionMode: "project" };
  assert.throws(() => relay.createWorkflow({ sessionId: session.id, steps: [{ ...step, executionMode: "native" }] }), e => e.statusCode === 400);
  assert.equal(Object.keys(relay.store.state.workflows).length, 0);
  const workflow = relay.createWorkflow({ sessionId: session.id, steps: [step] });
  const stored = relay.store.state.workflows[workflow.id];
  stored.status = "paused"; stored.steps[0].status = "paused"; stored.steps[0].taskId = "old-task"; stored.steps[0].sessionId = "old-child";
  const before = JSON.stringify(stored);
  assert.throws(() => relay.patchWorkflowStep(workflow.id, 0, { executionMode: "native" }), e => e.statusCode === 400);
  assert.equal(JSON.stringify(stored), before);
  assert.throws(() => relay.insertWorkflowStep(workflow.id, { step: { ...step, executionMode: "native" } }), e => e.statusCode === 400);
  assert.equal(JSON.stringify(stored), before);
});

test("settings validation preserves explicit source revisions and enqueue snapshots", async t => {
  const { relay, dir } = fixture(t);
  const source = await saveSource(relay);
  const settings = relay.patchSettings({ agentDefaults: { pi: { model: "model-a", sourceConnectionId: source.id,
    sourceConnectionRevision: source.revision, executionMode: "project" } } });
  const session = { id: "synthetic-session", project: dir, engine: "pi" };
  const snapshot = snapshotInput({ text: "Synthetic task" }, session, settings, {});
  relay.patchSettings({ agentDefaults: { pi: { model: "model-b", sourceConnectionRevision: source.revision + 1 } } });
  assert.equal(snapshot.model, "model-a"); assert.equal(snapshot.sourceConnectionRevision, source.revision);
  assert.equal(snapshot.executionMode, "project");
  assert.throws(() => relay.patchSettings({ agentDefaults: { pi: { subagentModel: "unsupported" } } }), e => e.statusCode === 400);
  assert.equal(snapshot.model, "model-a"); assert.equal(snapshot.sourceConnectionRevision, source.revision);
});

test("application capabilities report connected local features without starting an engine", t => {
  const { relay } = fixture(t);
  relay.engineCapabilities = () => { throw Error("capability endpoint must not inspect adapters"); };
  const caps = relay.applicationCapabilities();
  assert.equal(caps.version, 1);
  assert.deepEqual(caps.session.manualUnread, { supported: true });
  assert.deepEqual(caps.session.projectMove, { supported: false, reason: "native_session_directory_binding_not_implemented" });
  assert.deepEqual(caps.agentDefaults.subagentModel, {
    supported: true,
    engines: ["pi"],
    roles: ["explore", "verify", "research"],
    defaultInheritsParent: true,
    requiresConfiguredSource: true,
  });
  assert.deepEqual(caps.engines.pi.executionModes, ["read-only", "project", "full"]);
  assert.equal(caps.engines.pi.shell, true); assert.equal(caps.engines.pi.livePermissions, true);
  assert.equal(caps.engines.pi.skills, true); assert.equal(caps.engines.pi.userInput, true);
  for (const key of ["mcp", "nativeSubAgents"]) assert.equal(caps.engines.pi[key], false);
  caps.engines.pi.executionModes.push("unsupported");
  assert.deepEqual(relay.applicationCapabilities().engines.pi.executionModes, ["read-only", "project", "full"]);
});

function completedReviewFixture(t, message, index = 1) {
  const { relay, dir } = fixture(t);
  const parent = relay.createSession({ project: dir, engine: "codex" });
  const made = relay.createWorkflow({ sessionId: parent.id, reviewLoop: {}, steps: [
    { engine: "codex", role: "implement", text: "Synthetic implementation", executionMode: "read-only" },
    { engine: "codex", role: "review", text: "Synthetic review", executionMode: "read-only" },
  ] });
  const wf = relay.store.state.workflows[made.id];
  wf.status = "paused"; wf.currentStep = index; wf.reviewLoop.pauseReason = "user_paused";
  for (let i = 0; i <= index; i++) {
    const task = { id: `saved-task-${i}`, sessionId: parent.id, workflowId: wf.id, stepIndex: i,
      engine: "codex", status: "completed", responseMessageId: `saved-message-${i}` };
    relay.store.state.tasks[task.id] = task;
    Object.assign(wf.steps[i], { taskId: task.id, status: i === index ? "paused" : "completed" });
    parent.messages.push({ id: task.responseMessageId, taskId: task.id, role: "agent", status: "completed",
      ...(i === index ? message : { text: "Legacy implementation" }) });
    if (i !== index) wf.reviewLoop.history.push({ taskId: task.id, stepId: wf.steps[i].id, role: "implement" });
  }
  const queued = [];
  // This tests consumption of already saved results, never a model. Capture the
  // next instruction at the scheduler boundary; any real CLI remains guarded.
  relay.noModelCalls = false;
  relay._backendServices.scheduler.enqueue = body => { queued.push(body); return { id: "captured-next-task" }; };
  return { relay, wf, queued };
}

const strictPass = JSON.stringify({ mh_review: { verdict: "pass", summary: "Synthetic saved evidence", issues: [] } });

test("review consumes the selected final JSON and excludes display commentary", t => {
  const { relay, wf, queued } = completedReviewFixture(t, { text: "COMMENTARY BEFORE\n" + strictPass, finalText: strictPass });
  const result = relay.resumeWorkflow(wf.id);
  assert.equal(result.status, "completed"); assert.equal(result.reviewLoop.lastVerdict, "pass");
  assert.equal(result.reviewLoop.lastDecisionSource, "native"); assert.equal(queued.length, 0);
});

test("explicit missing final cannot promote a commentary JSON to pass or dispatch another task", t => {
  const { relay, wf, queued } = completedReviewFixture(t, { text: strictPass, finalText: "" });
  const result = relay.resumeWorkflow(wf.id);
  assert.equal(result.status, "paused"); assert.equal(result.reviewLoop.pauseReason, "missing_result");
  assert.equal(result.reviewLoop.lastVerdict, null); assert.equal(queued.length, 0);
});

test("canonical final review remains strict and legacy single-text reviews remain compatible", t => {
  const invalid = completedReviewFixture(t, { text: strictPass, finalText: "Explanation\n" + strictPass });
  const result = invalid.relay.resumeWorkflow(invalid.wf.id);
  assert.equal(result.status, "paused"); assert.equal(result.reviewLoop.pauseReason, "invalid_review");
  assert.equal(result.reviewLoop.lastVerdict, null); assert.equal(invalid.queued.length, 0);
  const legacy = completedReviewFixture(t, { text: strictPass });
  assert.equal(legacy.relay.resumeWorkflow(legacy.wf.id).status, "completed");
  assert.equal(legacy.queued.length, 0);
});

test("review handoff includes only the bound final implementation and refuses an empty final", t => {
  const selected = completedReviewFixture(t, { text: "DISPLAY_COMMENTARY\nFINAL_DELIVERABLE", finalText: "FINAL_DELIVERABLE" }, 0);
  selected.relay.resumeWorkflow(selected.wf.id);
  assert.equal(selected.queued.length, 1);
  assert.match(selected.queued[0].text, /FINAL_DELIVERABLE/);
  assert.doesNotMatch(selected.queued[0].text, /DISPLAY_COMMENTARY/);
  const absent = completedReviewFixture(t, { text: "DISPLAY_COMMENTARY", finalText: "" }, 0);
  const result = absent.relay.resumeWorkflow(absent.wf.id);
  assert.equal(result.reviewLoop.pauseReason, "missing_result"); assert.equal(absent.queued.length, 0);
});

test("parallel summary never promotes commentary when a bound final is explicitly empty", t => {
  const { relay, dir } = fixture(t);
  const parent = relay.createSession({ project: dir, engine: "codex" });
  const made = relay.createWorkflow({ sessionId: parent.id, steps: [
    { engine: "codex", text: "Member A", group: "parallel" },
    { engine: "codex", text: "Member B", group: "parallel" },
    { engine: "codex", text: "Summarize" },
  ] });
  const wf = relay.store.state.workflows[made.id];
  for (let i = 0; i < 2; i++) {
    const child = relay.createSession({ project: dir, engine: "codex", parentSessionId: parent.id });
    const task = { id: `parallel-task-${i}`, sessionId: child.id, workflowId: wf.id,
      engine: "codex", status: "completed", responseMessageId: `parallel-message-${i}` };
    relay.store.state.tasks[task.id] = task;
    child.messages.push({ id: task.responseMessageId, taskId: task.id, role: "agent", status: "completed",
      text: "DISPLAY_ONLY_" + i, finalText: i ? "MEMBER_FINAL" : "" });
    Object.assign(wf.steps[i], { taskId: task.id, sessionId: child.id, status: "completed" });
  }
  wf.parallelRuns = [{ id: "parallel-run", group: "parallel", stepIds: wf.steps.slice(0, 2).map(step => step.id) }];
  wf.pendingParallelResult = "parallel-run";
  let queued;
  relay.noModelCalls = false;
  relay._backendServices.scheduler.enqueue = body => { queued = body; return { id: "captured-summary" }; };
  relay.startWorkflow(wf.id);
  assert.ok(queued); assert.match(queued.text, /MEMBER_FINAL/);
  assert.doesNotMatch(queued.text, /DISPLAY_ONLY_/);
  assert.match(queued.text, /没有与本步骤任务对应的已完成成果/);
});

test("Pi task deadline defaults to unlimited, persists, and invalid mixed PATCH is atomic", async t => {
  const {relay, dir} = fixture(t);
  assert.equal(relay.getSettings().piTurnTimeoutMs, 0);
  assert.equal(normalizeSettings({}).piTurnTimeoutMs, 0);
  for (const value of [0, 180000, 3600000, 86400000]) {
    assert.equal(relay.patchSettings({piTurnTimeoutMs: value}).piTurnTimeoutMs, value);
  }
  const before = relay.getSettings();
  for (const value of [-1, 0.5, '60000', null, true, 86400001, NaN, Infinity]) {
    assert.throws(() => relay.patchSettings({theme: 'dark', piTurnTimeoutMs: value}), e => e.statusCode === 400);
    assert.deepEqual(relay.getSettings(), before);
  }
  const disk = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.equal(disk.settings.piTurnTimeoutMs, 86400000);
  assert.equal(normalizeSettings(disk.settings).piTurnTimeoutMs, 86400000);
  assert.equal(relay.patchSettings({piTurnTimeoutMs: 0}).piTurnTimeoutMs, 0);
});
test("settings HTTP accepts Pi unlimited mode and rejects invalid timeout without a false success", async t => {
  const {relay} = fixture(t);
  const server = createAppServer({relay, publicDir: path.join(__dirname, '..', 'public'), port: 0});
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  for (const value of [600000, 0]) {
    const result = await request(server.address().port, {piTurnTimeoutMs: value});
    assert.equal(result.status, 200); assert.equal(relay.getSettings().piTurnTimeoutMs, value);
  }
  assert.equal((await request(server.address().port, {piTurnTimeoutMs: '0'})).status, 400);
  assert.equal(relay.getSettings().piTurnTimeoutMs, 0);
});

test("Pi subagentModel and role profiles accept configured sources and reject unconfigured channels or native engines", async t => {
  const { relay } = fixture(t);
  const source = await relay.modelSources.upsert({
    name: "Configured Pi Source",
    kind: "cpa",
    executionTopology: "unknown",
    baseUrl: "https://example.invalid/v1",
    api: "openai-completions",
    models: [
      { id: "parent-model", reasoning: { mode: "manual", api: "openai-completions", levels: ["low", "medium", "high"], defaultEffort: "high", protocol: { thinkingFormat: "openai", supportsReasoningEffort: true } } },
      { id: "explore-model", reasoning: { mode: "manual", api: "openai-completions", levels: ["low", "medium"], defaultEffort: "medium", protocol: { thinkingFormat: "openai", supportsReasoningEffort: true } } },
      { id: "verify-model", reasoning: { mode: "manual", api: "openai-completions", levels: ["medium", "high"], defaultEffort: "high", protocol: { thinkingFormat: "openai", supportsReasoningEffort: true } } },
    ],
  });
  const saved = relay.patchSettings({
    agentDefaults: {
      pi: {
        model: "parent-model",
        sourceConnectionId: source.id,
        sourceConnectionRevision: source.revision,
        subagentModel: "explore-model",
        subagentEffort: "medium",
        subagentRoles: {
          explore: { model: "explore-model", effort: "low" },
          verify: { model: "verify-model", effort: "high" },
        },
      },
    },
  });
  assert.equal(saved.agentDefaults.pi.subagentModel, "explore-model");
  assert.equal(saved.agentDefaults.pi.subagentEffort, "medium");
  assert.equal(saved.agentDefaults.pi.subagentSourceConnectionId, source.id);
  assert.equal(saved.agentDefaults.pi.subagentSourceConnectionRevision, source.revision);
  assert.equal(saved.agentDefaults.pi.subagentRoles.explore.model, "explore-model");
  assert.equal(saved.agentDefaults.pi.subagentRoles.explore.effort, "low");
  assert.equal(saved.agentDefaults.pi.subagentRoles.verify.model, "verify-model");
  assert.equal(saved.agentDefaults.pi.subagentRoles.verify.effort, "high");

  assert.throws(() => relay.patchSettings({ agentDefaults: { pi: { subagentModel: "unconfigured-model" } } }), e => e.statusCode === 400);
  assert.throws(() => relay.patchSettings({ agentDefaults: { pi: { subagentEffort: "high" } } }), e => e.statusCode === 400);
  assert.throws(() => relay.patchSettings({ agentDefaults: { codex: { subagentModel: "explore-model" } } }), e => e.statusCode === 400);

  const cleared = relay.patchSettings({ agentDefaults: { pi: { subagentModel: null, subagentEffort: null, subagentRoles: null } } });
  assert.equal(Object.hasOwn(cleared.agentDefaults.pi, "subagentModel"), false);
  assert.equal(Object.hasOwn(cleared.agentDefaults.pi, "subagentRoles"), false);
});

test("confirmExternalFileOpen defaults to false and persists via PATCH /api/settings", async t => {
  const { relay, dir } = fixture(t);
  assert.equal(normalizeSettings({}).confirmExternalFileOpen, false);
  assert.equal(relay.getSettings().confirmExternalFileOpen, false);

  const server = createAppServer({ relay, publicDir: path.join(__dirname, "..", "public"), port: 0 });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise(r => server.close(r)));

  const enableRes = await request(server.address().port, { confirmExternalFileOpen: true });
  assert.equal(enableRes.status, 200);
  assert.equal(relay.getSettings().confirmExternalFileOpen, true);

  const diskOn = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
  assert.equal(diskOn.settings.confirmExternalFileOpen, true);
  assert.equal(normalizeSettings(diskOn.settings).confirmExternalFileOpen, true);

  // Non-boolean input must be rejected atomically without flipping persisted state
  const badRes = await request(server.address().port, { confirmExternalFileOpen: "false" });
  assert.equal(badRes.status, 400);
  assert.equal(relay.getSettings().confirmExternalFileOpen, true);
  assert.equal(normalizeSettings({ confirmExternalFileOpen: "true" }).confirmExternalFileOpen, false);

  const disableRes = await request(server.address().port, { confirmExternalFileOpen: false });
  assert.equal(disableRes.status, 200);
  assert.equal(relay.getSettings().confirmExternalFileOpen, false);
});
