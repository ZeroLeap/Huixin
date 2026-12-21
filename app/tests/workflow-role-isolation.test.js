"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const childProcess = require("node:child_process");
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  childProcess[name] = () => { throw Error("WORKFLOW_ROLE_FIXTURE_NO_REAL_PROCESS:" + name); };
}
globalThis.fetch = () => { throw Error("WORKFLOW_ROLE_FIXTURE_NO_EXTERNAL_FETCH"); };
const { createRelay } = require("../lib/relay");
const { createMemoryVault } = require("../lib/model-sources");
const { tmpDir, waitUntil } = require("./helpers");

// Scheduling and binding regression only: no native CLI, credentials or models.
function setup(t, options = {}) {
  const dir = tmpDir("wf-role-isolation");
  const turns = [];
  let nextId = 0;
  let revision = 1;
  // 合成来源须带协议 api：Pi 请求输出策略按协议冻结，缺失会在接受工作流时以 PI_OUTPUT_POLICY_INVALID 拒绝。
  const source = { id: "fixture-source", api: "openai-completions", baseUrl: "https://fixture-source.invalid/v1", models: [{ id: "fixture-model" }] };
  function adapter(kind) {
    const nativeId = `${kind}-${++nextId}`;
    return {
      async start() {}, async initialize() {}, async close() {},
      async threadStart() { return { thread: { id: nativeId } }; },
      async threadResume() {}, async sessionNew() { return { sessionId: nativeId }; },
      async sessionLoad(p) { return { sessionId: p.sessionId }; },
      async runTurn(input) {
        turns.push({ kind, nativeId, text: input.text });
        return { status: "completed", text: options.resultText || `ACTUAL_RESULT_${nativeId}`, completed: { status: "completed" } };
      },
      async sessionPrompt(input) {
        turns.push({ kind, nativeId, text: input.text });
        if (options.failFirstPi && turns.filter(turn => turn.kind === "pi").length === 1) {
          return { status: "failed", text: "fixture execution failed", completed: { status: "failed" } };
        }
        return { status: "completed", text: `ACTUAL_RESULT_${nativeId}` };
      },
    };
  }
  const home = path.join(dir, "empty-home"), vault = createMemoryVault();
  vault.get = async () => { throw Error("WORKFLOW_ROLE_FIXTURE_NO_CREDENTIAL_READ"); };
  const relay = createRelay({ dataDir: dir, artifactTimer: false, skillRoots: [], mcpSources: [],
    schedules: { timer: false }, projectMenu: { timer: false }, resolveEngines: () => [],
    integrationEnv: {}, libraryHome: home, modelSourceVault: vault,
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    managedBrowserOptions: { profileRoot: path.join(dir, "browser-profile") },
    git: { run: async () => ({ ok: false, stderr: "synthetic" }) },
    harnessScanner: { peek: () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {},
      readLocalAuthAsync: async () => ({ status: "unknown" }),
      status: () => ({ scanning: false }), async close() {} },
    modelSources: { get: id => id === source.id ? { ...source, revision } : null,
      async resolve(id) { assert.equal(id, source.id); return { ...source, revision, apiKey: "synthetic-only" }; } },
    createCodex: () => adapter("codex"), createPi: () => adapter("pi"),
  });
  relay.patchSettings({ autoCollectArtifacts: false, maxConcurrentTasks: 4, maxConcurrentPerEngine: 4 });
  t.after(async () => {
    await relay.close();
    const relative = path.relative(path.resolve(os.tmpdir()), path.resolve(dir));
    assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
    assert.match(path.basename(dir), /^agent-relay-app-wf-role-isolation-/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { relay, dir, turns, setRevision(value) { revision = value; } };
}

test("ordinary sequential roles of one engine use independent sessions and carry the exact previous result", async t => {
  const h = setup(t);
  const parent = h.relay.createSession({ project: h.dir, engine: "codex" });
  const parentEvents = [];
  h.relay.subscribe(parent.id, { write(event) { parentEvents.push(event); } });
  const historyFile = h.relay.files.add({ sessionId: parent.id, name: "history.txt", mime: "text/plain", data: Buffer.from("synthetic historical file") });
  parent.messages.push({ id: "prior-user", role: "user", status: "completed", text: "PARENT_CONTEXT_MARKER", attachments: [historyFile] });
  const created = h.relay.createWorkflow({ sessionId: parent.id, autoStart: true, goal: "Inspect synthetic work",
    steps: [{ engine: "codex", role: "implement", text: "implement", executionMode: "read-only" },
      { engine: "codex", role: "review", text: "review", executionMode: "read-only" }] });
  await waitUntil(() => h.relay.getWorkflow(created.id).status === "completed", 3000);
  const wf = h.relay.getWorkflow(created.id);
  const tasks = wf.steps.map(step => h.relay.getTask(step.taskId));
  assert.notEqual(tasks[0].sessionId, tasks[1].sessionId);
  assert.notEqual(tasks[0].nativeId, tasks[1].nativeId);
  assert.notEqual(tasks[0].sessionId, parent.id);
  assert.notEqual(tasks[1].sessionId, parent.id);
  assert.match(h.turns[0].text, /PARENT_CONTEXT_MARKER/);
  assert.ok(h.turns[1].text.includes(`ACTUAL_RESULT_${tasks[0].nativeId}`));
  assert.ok(h.turns[1].text.includes(tasks[0].id));
  assert.ok(h.turns[1].text.includes(tasks[0].responseMessageId));
  for (const task of tasks) {
    const copied = h.relay.store.state.tasks[task.id].input.attachments;
    assert.equal(copied.length, 1);
    assert.notEqual(copied[0], historyFile.id);
    assert.equal(h.relay.files.get(copied[0]).sessionId, task.sessionId);
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(parentEvents.some(event => event.includes("event: workflow")
    && event.includes(tasks[0].sessionId) && event.includes(tasks[1].sessionId)));
});

test("ordinary Pi to native relay carries the completed child result back to the next engine", async t => {
  const h = setup(t);
  const parent = h.relay.createSession({ project: h.dir, engine: "codex" });
  const created = h.relay.createWorkflow({ sessionId: parent.id, autoStart: true,
    steps: [{ engine: "pi", role: "implement", text: "work", executionMode: "read-only",
      sourceConnectionId: "fixture-source", sourceConnectionRevision: 1, model: "fixture-model" },
    { engine: "codex", role: "inspect", text: "inspect", executionMode: "read-only" }] });
  await waitUntil(() => h.relay.getWorkflow(created.id).status === "completed", 3000);
  const wf = h.relay.getWorkflow(created.id);
  const piTask = h.relay.getTask(wf.steps[0].taskId);
  const nativeTask = h.relay.getTask(wf.steps[1].taskId);
  assert.notEqual(piTask.sessionId, nativeTask.sessionId);
  const nativePrompt = h.turns.find(turn => turn.kind === "codex").text;
  assert.ok(nativePrompt.includes(`ACTUAL_RESULT_${piTask.nativeId}`));
  assert.ok(nativePrompt.includes(piTask.id));
  assert.ok(nativePrompt.includes(piTask.responseMessageId));
  assert.match(nativePrompt, /"artifactIds":\[\]/);
});

test("different space members on the same engine with empty roles keep distinct native contexts", async t => {
  const h = setup(t);
  const members = ["author", "editor"].map(name => ({
    id: "m_" + name, name, engine: "codex", brief: name + "_PRIVATE_BRIEF", executionMode: "read-only",
  }));
  const { space } = h.relay.createSpace({ name: "team", folders: [h.dir], members });
  const parent = h.relay.createSession({ project: h.dir, engine: "codex", spaceId: space.id });
  const wf = h.relay.createWorkflow({ sessionId: parent.id, autoStart: true,
    steps: members.map(member => ({ engine: "codex", memberId: member.id, text: member.name + "_TASK" })) });
  await waitUntil(() => h.relay.getWorkflow(wf.id).status === "completed", 3000);
  const [a, b] = h.relay.getWorkflow(wf.id).steps.map(step => h.relay.getTask(step.taskId));
  assert.notEqual(a.nativeId, b.nativeId);
  assert.notEqual(a.sessionId, b.sessionId);
  assert.match(h.turns[0].text, /author_PRIVATE_BRIEF/);
  assert.match(h.turns[1].text, /editor_PRIVATE_BRIEF/);
  assert.doesNotMatch(h.turns[1].text, /author_PRIVATE_BRIEF/);
  assert.ok(h.turns[1].text.includes(`ACTUAL_RESULT_${a.nativeId}`));
});

test("sequential handoff bounds long results including evidence and marks truncation", async t => {
  const h = setup(t, { resultText: "LARGE_RESULT_".repeat(500) });
  h.relay.patchSettings({ contextMaxChars: 1024 });
  const parent = h.relay.createSession({ project: h.dir, engine: "codex" });
  parent.messages.push({ id: "long-history", role: "user", status: "completed", text: "parent context ".repeat(500) });
  const created = h.relay.createWorkflow({ sessionId: parent.id, autoStart: true,
    steps: [{ engine: "codex", role: "implement", text: "implement", executionMode: "read-only" },
      { engine: "codex", role: "review", text: "PRESERVE_REVIEW_INSTRUCTION", executionMode: "read-only" }] });
  await waitUntil(() => h.relay.getWorkflow(created.id).status === "completed", 3000);
  assert.ok(h.turns[1].text.length <= 1024, `handoff length ${h.turns[1].text.length}`);
  assert.match(h.turns[1].text, /PRESERVE_REVIEW_INSTRUCTION/);
  assert.match(h.turns[1].text, /源回复（已截断/);
  assert.match(h.turns[1].text, /LARGE_RESULT_/);
  assert.ok(h.turns[1].text.includes(h.relay.getWorkflow(created.id).steps[0].taskId));
});

test("a parent step hands its answer to an isolated member exactly once", async t => {
  const h = setup(t);
  const parent = h.relay.createSession({ project: h.dir, engine: "codex" });
  const wf = h.relay.createWorkflow({ sessionId: parent.id, autoStart: true, steps: [
    { engine: "codex", text: "prepare", executionMode: "read-only" },
    { engine: "pi", text: "inspect", executionMode: "read-only", model: "fixture-model",
      sourceConnectionId: "fixture-source", sourceConnectionRevision: 1 },
  ] });
  await waitUntil(() => h.relay.getWorkflow(wf.id).status === "completed", 3000);
  const first = h.relay.getTask(h.relay.getWorkflow(wf.id).steps[0].taskId);
  const prompt = h.turns[1].text;
  assert.equal(prompt.split(`ACTUAL_RESULT_${first.nativeId}`).length - 1, 1);
  assert.ok(prompt.includes(first.responseMessageId));
});

test("review-loop handoff budgets the source reply while preserving review instructions and its source identity", async t => {
  const h = setup(t, { resultText: "LARGE_REVIEW_SOURCE_".repeat(500) });
  h.relay.patchSettings({ contextMaxChars: 1024 });
  const parent = h.relay.createSession({ project: h.dir, engine: "codex" });
  const wf = h.relay.createWorkflow({ sessionId: parent.id, autoStart: true, reviewLoop: {}, goal: "verify",
    steps: [{ engine: "codex", role: "write", text: "implement", executionMode: "read-only" },
      { engine: "codex", role: "read", text: "REVIEW_INSTRUCTION", executionMode: "read-only" }] });
  await waitUntil(() => h.relay.getWorkflow(wf.id).status === "paused", 3000);
  const source = h.relay.getTask(h.relay.getWorkflow(wf.id).steps[0].taskId);
  const prompt = h.turns[1].text;
  assert.ok(prompt.length <= 1024);
  for (const expected of ["REVIEW_INSTRUCTION", "LARGE_REVIEW_SOURCE_", "源回复（已截断", "mh_review", source.responseMessageId]) {
    assert.ok(prompt.includes(expected), expected);
  }
});

test("all members of a new parallel group receive the preceding isolated member's bound answer", async t => {
  const h = setup(t);
  const parent = h.relay.createSession({ project: h.dir, engine: "codex" });
  const wf = h.relay.createWorkflow({ sessionId: parent.id, autoStart: true, steps: [
    { engine: "pi", text: "prepare", executionMode: "read-only", model: "fixture-model",
      sourceConnectionId: "fixture-source", sourceConnectionRevision: 1 },
    ...["inspect A", "inspect B"].map(text => ({ engine: "codex", text, group: "inspect", executionMode: "read-only" })),
  ] });
  await waitUntil(() => h.relay.getWorkflow(wf.id).status === "completed", 3000);
  const first = h.relay.getTask(h.relay.getWorkflow(wf.id).steps[0].taskId);
  const recipients = h.turns.filter(turn => turn.kind === "codex");
  assert.equal(recipients.length, 2);
  for (const { text } of recipients) {
    assert.equal(text.split(`ACTUAL_RESULT_${first.nativeId}`).length - 1, 1);
    assert.ok(text.includes(first.responseMessageId));
  }
});

for (const parallel of [true, false]) test(`editing a started Pi ${parallel ? "parallel" : "sequential"} step detaches its old bound session and retries the new revision`, async t => {
  const h = setup(t, { failFirstPi: true });
  const parent = h.relay.createSession({ project: h.dir, engine: "codex" });
  const attachment = h.relay.files.add({ sessionId: parent.id, name: "synthetic.txt", mime: "text/plain", data: Buffer.from("synthetic attachment") });
  const created = h.relay.createWorkflow({ sessionId: parent.id, autoStart: true, attachments: [attachment.id],
    steps: [{ engine: "pi", role: "implement", group: parallel ? "work" : null, text: "work", executionMode: "read-only",
      sourceConnectionId: "fixture-source", sourceConnectionRevision: 1, model: "fixture-model" },
    ...(parallel ? [{ engine: "codex", role: "inspect", group: "work", text: "inspect", executionMode: "read-only" }] : [])] });
  await waitUntil(() => {
    const wf = h.relay.getWorkflow(created.id);
    return wf.status === "paused" && wf.steps[0].status === "failed" && (!parallel || wf.steps[1].status === "completed");
  }, 3000);
  const oldStep = h.relay.getWorkflow(created.id).steps[0];
  const oldSession = h.relay.getSession(oldStep.sessionId);
  assert.equal(oldSession.piBinding.sourceConnectionRevision, 1);
  const oldNativeId = oldSession.nativeId;
  const oldAttachment = h.relay.store.state.tasks[oldStep.taskId].input.attachments[0];
  assert.equal(h.relay.files.get(oldAttachment).sessionId, oldStep.sessionId);
  h.setRevision(2);
  const edited = h.relay.patchWorkflowStep(created.id, 0, { sourceConnectionRevision: 2 });
  assert.equal(edited.steps[0].taskId, null);
  assert.equal(edited.steps[0].sessionId, null);
  h.relay.resumeWorkflow(created.id);
  await waitUntil(() => h.relay.getWorkflow(created.id).status === "completed", 3000);
  const next = h.relay.getWorkflow(created.id).steps[0];
  assert.notEqual(next.sessionId, oldStep.sessionId);
  assert.notEqual(next.taskId, oldStep.taskId);
  const nextTask = h.relay.getTask(next.taskId);
  assert.notEqual(nextTask.nativeId, oldNativeId);
  assert.equal(h.relay.store.state.tasks[next.taskId].input.sourceConnectionRevision, 2);
  assert.equal(h.relay.getSession(next.sessionId).piBinding.sourceConnectionRevision, 2);
  assert.equal(h.relay.getSession(oldStep.sessionId).nativeId, oldNativeId);
  assert.equal(h.relay.getSession(oldStep.sessionId).piBinding.sourceConnectionRevision, 1);
  assert.equal(h.relay.getTask(oldStep.taskId).status, "failed");
  const newAttachment = h.relay.store.state.tasks[next.taskId].input.attachments[0];
  assert.notEqual(newAttachment, oldAttachment);
  assert.equal(h.relay.files.get(newAttachment).sessionId, next.sessionId);
  assert.equal(h.relay.files.get(oldAttachment).sessionId, oldStep.sessionId);
});
