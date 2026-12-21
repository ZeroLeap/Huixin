"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { executionFromEvents } = require("../lib/turn-view");

function observe(tool, text, action) {
  function event(update) {
    return {type: "notification", method: "session/update", params: {sessionId: "owner", update}};
  }
  return executionFromEvents("antigravity", [
    event({sessionUpdate: "tool_call", toolCallId: "call", title: "Run " + tool, rawInput: {Action: action}}),
    event({sessionUpdate: "tool_call_update", toolCallId: "call", status: "completed",
      content: [{type: "content", content: {type: "text", text}}]}),
  ], {sessionId: "owner"}, "acp").items[0].collaboration;
}

test("agy list text projects typed worker states and stateDetail while excluding transcript locations", () => {
  const states = ["running", "idle", "waiting_for_input", "waiting_for_dependents", "waiting_for_message", "canceling", "errored", "unspecified"];
  const rows = states.map((state, i) => ({role: "review", type: "research", conversationId: "worker-" + i,
    transcript: "file:///private-test-marker", state, stateDetail: "progress " + i}));
  const result = observe("manage_subagents", "You have 8 active subagent(s):\n\n" + JSON.stringify(rows, null, 2), "list");
  assert.equal(result.threadId, "owner");
  assert.deepEqual(result.receiverThreadIds, rows.map(row => row.conversationId));
  assert.deepEqual(Object.values(result.agentsStates).map(entry => entry.status),
    ["running", "idle", "waiting", "waiting", "waiting", "stopping", "failed", "unknown"]);
  assert.deepEqual(result.agentsStates["worker-1"], {status: "idle", message: "progress 1", title: "review"});
  assert.doesNotMatch(JSON.stringify(result), /private-test-marker/);
  assert.equal(observe("manage_subagents", "You have 8 active peer subagent(s) (parent owner):\n" + JSON.stringify(rows), "list_peers"), undefined);
});

test("agy invoke text yields only confirmed conversation IDs from its multiline protojson receipt", () => {
  const receipt = [
    "Created the following subagents:",
    JSON.stringify({conversationId: "alpha", logAbsoluteUri: "file:///synthetic-log"}, null, 2),
    JSON.stringify({conversationId: "beta"}),
    "The subagents will send you a message when they have completed their task or require guidance. There is no need to poll for their responses.",
  ].join("\r\n");
  const result = observe("invoke_subagent", receipt);
  assert.deepEqual(result.agentsStates, {alpha: {status: "unknown"}, beta: {status: "unknown"}});
  assert.doesNotMatch(JSON.stringify(result), /synthetic-log/);
  assert.equal(observe("invoke_subagent", receipt.split("\r\nThe subagents")[0]), undefined);
  assert.equal(observe("read_file", receipt), undefined);
});
