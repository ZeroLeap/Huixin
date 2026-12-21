"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createManagedTools } = require("../adapters/pi-managed-tools");

function fixture(extra = {}) {
  const calls = [], events = [];
  const host = { allowDelegate: true,
    readPlan: async (...args) => { calls.push(["read", ...args]); return { steps: [], revision: 0 }; },
    writePlan: async (...args) => { calls.push(["write", ...args]); return { ...args[1], revision: 1 }; },
    spawnAgent: async (...args) => { calls.push(["spawn", ...args]); return { sessionId: "child", taskId: "task", status: "queued" }; },
    waitAgents: async (...args) => { calls.push(["wait", ...args]); return { children: [{ sessionId: "child", status: "completed", text: "actual result" }] }; },
    delegateTasks: async (...args) => { calls.push(["batch", ...args]); return { children: [
      { sessionId: "good", taskId: "task-good", status: "completed", text: "real child output", executionEnded: true },
      { sessionId: "bad", taskId: "task-bad", status: "failed", error: "controlled failure", executionEnded: true },
    ] }; }, ...extra };
  const tools = createManagedTools({ host, getContext: toolCallId => ({ nativeSessionId: "native", turnId: "turn", toolCallId }),
    onPlan: plan => events.push(plan) });
  return { calls, events, tools, tool: name => tools.find(tool => tool.name === name) };
}

test("host absence exposes no managed schema; managed children expose plan only", () => {
  assert.deepEqual(createManagedTools(), []);
  assert.deepEqual(fixture({ allowDelegate: false }).tools.map(tool => tool.name), ["mh_plan_read", "mh_plan_write"]);
});

test("plan tools call trusted host and support authoritative replace and clear with CAS", async () => {
  const f = fixture(), signal = new AbortController().signal;
  const plan = { steps: [{ step: "Alpha", status: "in_progress" }], explanation: "Current plan", expectedRevision: 0 };
  await f.tool("mh_plan_write").execute("write-1", plan, signal);
  await f.tool("mh_plan_write").execute("write-clear", { steps: [], expectedRevision: 1 }, signal);
  await f.tool("mh_plan_read").execute("read-1", {}, signal);
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.calls[0][1], { nativeSessionId: "native", turnId: "turn", toolCallId: "write-1" });
  assert.deepEqual(f.calls[1][2].steps, []);
  assert.deepEqual(f.events[1].steps, []);
});

test("batch delegates up to 32 tasks and returns real child status and content to the model", async () => {
  const f = fixture(), signal = new AbortController().signal;
  const result = await f.tool("mh_delegate_tasks").execute("batch-1", { tasks: [
    { title: "A", instruction: "Read A" }, { title: "B", instruction: "Read B" },
  ] }, signal);
  const modelResult = JSON.parse(result.content[0].text);
  assert.equal(modelResult.children[0].text, "real child output");
  assert.equal(modelResult.children[1].status, "failed");
  assert.equal(modelResult.children[1].error, "controlled failure");
  assert.equal(f.calls[0][3], signal);
  await assert.rejects(f.tool("mh_delegate_tasks").execute("too-many", { tasks: Array.from({ length: 33 }, () => ({ title: "A", instruction: "Read" })) }, signal), { code: "PI_MANAGED_INPUT_INVALID" });
  assert.equal(f.calls.length, 1);
});

test("model parameters cannot override owner, engine, source or permissions", async () => {
  const f = fixture();
  for (const field of ["sessionId", "engine", "sourceConnectionId", "executionMode", "project", "parentSessionId"]) {
    await assert.rejects(f.tool("mh_spawn_agent").execute("malformed", { title: "A", instruction: "Read", [field]: "foreign" }), { code: "PI_MANAGED_INPUT_INVALID" });
  }
  assert.equal(f.calls.length, 0);
});

test("pre-cancelled calls cannot create agents or mutate plans", async () => {
  const f = fixture(), abort = new AbortController(); abort.abort();
  await assert.rejects(f.tool("mh_spawn_agent").execute("cancelled", { title: "A", instruction: "Read" }, abort.signal), { code: "ABORT_ERR" });
  await assert.rejects(f.tool("mh_plan_write").execute("cancelled", { steps: [] }, abort.signal), { code: "ABORT_ERR" });
  assert.equal(f.calls.length, 0);
});

test("invalid plan statuses and foreign wait identities are rejected before host work", async () => {
  const f = fixture();
  await assert.rejects(f.tool("mh_plan_write").execute("bad", { steps: [{ step: "A", status: "done" }] }), { code: "PI_MANAGED_INPUT_INVALID" });
  await assert.rejects(f.tool("mh_wait_agents").execute("bad", { sessionIds: ["", "child"] }), { code: "PI_MANAGED_INPUT_INVALID" });
  assert.equal(f.calls.length, 0);
});
