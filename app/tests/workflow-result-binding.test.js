"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRelay } = require("../lib/relay");
const { tmpDir, waitUntil } = require("./helpers");

// Exercise the workflow scheduler's actual outgoing summary, without a CLI,
// account discovery, model call, or production data directory.
async function summary(t, mutate) {
  const dataDir = tmpDir("wf-result-binding");
  const prompts = [];
  const relay = createRelay({
    dataDir, artifactTimer: false, schedules: { timer: false }, resolveEngines: () => [],
    harnessScanner: {
      peek: () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {},
      status: () => ({ scanning: false }), async close() {},
    },
    createCodex() {
      return {
        async start() {}, async initialize() {},
        async threadStart() { return { thread: { id: "isolated-summary" } }; },
        async runTurn(input) {
          prompts.push(input.text);
          return { text: "summary complete", status: "completed", completed: { status: "completed" } };
        },
        async close() {},
      };
    },
    createGrok() { throw new Error("No Grok process is allowed in this fixture"); },
  });
  t.after(async () => {
    await relay.close();
    const relative = path.relative(path.resolve(os.tmpdir()), path.resolve(dataDir));
    assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
    assert.match(path.basename(dataDir), /^agent-relay-app-wf-result-binding-/);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  relay.patchSettings({ autoCollectArtifacts: false, contextMaxChars: 64000 });
  const parent = relay.createSession({ project: dataDir, engine: "codex" });
  const created = relay.createWorkflow({
    sessionId: parent.id, name: "Bound results", autoStart: false,
    steps: [
      { engine: "codex", text: "Research A", group: "research", executionMode: "read-only" },
      { engine: "codex", text: "Research B", group: "research", executionMode: "read-only" },
      { engine: "codex", text: "Summarize results", executionMode: "read-only" },
    ],
  });
  const wf = relay.store.state.workflows[created.id];
  const children = [];
  const tasks = [];
  for (let index = 0; index < 2; index += 1) {
    const child = relay.createSession({ project: dataDir, engine: "codex", parentSessionId: parent.id });
    const task = { id: `bound-task-${index}`, sessionId: child.id, workflowId: wf.id,
      engine: "codex", status: "completed", responseMessageId: `bound-message-${index}` };
    child.messages.push({ id: task.responseMessageId, taskId: task.id, role: "agent",
      status: "completed", text: `BOUND_RESULT_${index}` });
    relay.store.state.tasks[task.id] = task;
    Object.assign(wf.steps[index], { sessionId: child.id, taskId: task.id, status: "completed" });
    children.push(child); tasks.push(task);
  }
  wf.parallelRuns = [{ id: "bound-run", group: "research", stepIds: wf.steps.slice(0, 2).map(step => step.id) }];
  wf.pendingParallelResult = "bound-run";
  mutate({ relay, wf, children, tasks });
  relay.startWorkflow(wf.id);
  await waitUntil(() => relay.getWorkflow(wf.id).status === "completed", 3000);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /BOUND_RESULT_1/);
  return prompts[0];
}

test("parallel summary uses the bound response instead of a later child chat reply", async t => {
  const text = await summary(t, ({ children }) => {
    children[0].messages.push({ id: "unrelated", taskId: "other-task", role: "agent",
      status: "completed", text: "UNRELATED_LATEST_RESULT" });
  });
  assert.match(text, /BOUND_RESULT_0/);
  assert.doesNotMatch(text, /UNRELATED_LATEST_RESULT/);
});

test("a missing responseMessageId may resolve exactly one message with the same taskId", async t => {
  const text = await summary(t, ({ tasks }) => { delete tasks[0].responseMessageId; });
  assert.match(text, /BOUND_RESULT_0/);
});

const invalidBindings = {
  "missing step task binding": ({ wf }) => { wf.steps[0].taskId = null; },
  "missing task record": ({ relay, tasks }) => { delete relay.store.state.tasks[tasks[0].id]; },
  "wrong task session": ({ tasks, children }) => { tasks[0].sessionId = children[1].id; },
  "wrong task workflow": ({ tasks }) => { tasks[0].workflowId = "other-workflow"; },
  "noncompleted attempt": ({ tasks }) => { tasks[0].status = "failed"; },
  "missing referenced response": ({ tasks }) => { tasks[0].responseMessageId = "deleted-response"; },
  "response belongs to another task": ({ children }) => { children[0].messages[0].taskId = "older-attempt"; },
  "response has not completed": ({ children }) => { children[0].messages[0].status = "failed"; },
  "ambiguous task messages without a response ID": ({ children, tasks }) => {
    delete tasks[0].responseMessageId;
    children[0].messages.push({ ...children[0].messages[0], id: "duplicate", text: "AMBIGUOUS_RESULT" });
  },
};
for (const [name, mutate] of Object.entries(invalidBindings)) {
  test(`parallel summary does not guess a result for ${name}`, async t => {
    const text = await summary(t, mutate);
    assert.doesNotMatch(text, /BOUND_RESULT_0|AMBIGUOUS_RESULT/);
    assert.match(text, /没有与本步骤任务对应的已完成成果/);
  });
}

test("retry summary uses the current task and excludes a late reply from the old attempt", async t => {
  const text = await summary(t, ({ wf, children, tasks, relay }) => {
    const retry = { ...tasks[0], id: "retry-task", responseMessageId: "retry-response", resumedFrom: tasks[0].id };
    tasks[0].resumedBy = retry.id;
    relay.store.state.tasks[retry.id] = retry;
    wf.steps[0].taskId = retry.id;
    children[0].messages.unshift({ id: retry.responseMessageId, taskId: retry.id, role: "agent",
      status: "completed", text: "RETRY_RESULT" });
  });
  assert.match(text, /RETRY_RESULT/);
  assert.doesNotMatch(text, /BOUND_RESULT_0/);
});
