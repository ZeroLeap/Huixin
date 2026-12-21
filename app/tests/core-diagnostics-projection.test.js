"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { executionFromEvents, textFromEvents } = require("../lib/turn-view");
const { engineCapabilities } = require("../lib/engine-capabilities");
const pi = normalized => ({ type: "notification", method: "pi/event", params: { sessionId: "s", turnId: "t", normalized } });
const projectPi = events => executionFromEvents("pi", events, { sessionId: "s", turnId: "t" }, "pi-sdk");

test("Pi authoritative text snapshots fill missing deltas and replace only their own message", () => {
  const text = events => textFromEvents("pi", events.map(pi), { sessionId: "s", turnId: "t" }, "pi-sdk");
  assert.equal(text([{ kind: "message_snapshot", messageIndex: 1, text: "complete", authoritative: true }]), "complete");
  const events = [{ kind: "message_delta", messageIndex: 1, text: "tool commentary" },
    { kind: "message_snapshot", messageIndex: 1, text: "tool commentary", authoritative: true },
    { kind: "message_delta", messageIndex: 2, text: "short" },
    { kind: "message_snapshot", messageIndex: 2, text: "correct final", authoritative: true }];
  assert.equal(text(events), "tool commentarycorrect final");
  assert.equal(text(events.concat(events[3])), "tool commentarycorrect final");
  assert.equal(text(events.concat({ kind: "message_snapshot", messageIndex: 2, text: "", authoritative: true })), "tool commentary");
  assert.equal(text([{ kind: "message_delta", text: "legacy" }, { kind: "message_delta", text: " compatible" }]), "legacy compatible");
  assert.equal(text([{ kind: "message_delta", messageIndex: 1, text: "received" },
    { kind: "message_snapshot", messageIndex: 1, text: "untrusted" }]), "received");
});

test("Pi final thinking snapshot replaces partial deltas at original content indexes", () => {
  const events = [pi({ kind: "thinking_delta", messageIndex: 1, contentIndex: 1, text: "partial-" }),
    pi({ kind: "thinking_delta", messageIndex: 1, contentIndex: 3, text: "second-" }),
    pi({ kind: "thinking_message", messageIndex: 1, thoughts: ["partial-FULL", "second-FULL"],
      blocks: [{ contentIndex: 1, text: "partial-FULL" }, { contentIndex: 3, text: "second-FULL" }] })];
  assert.deepEqual(projectPi(events).thoughts, [{ id: "thought_1_1", text: "partial-FULL" }, { id: "thought_1_3", text: "second-FULL" }]);
  assert.deepEqual(projectPi(events.concat(events[2])).thoughts, projectPi(events).thoughts);
});

test("Pi legacy final snapshot corrects an unfinished delta and keeps separate messages", () => {
  const events = [pi({ kind: "thinking_delta", messageIndex: 1, contentIndex: 0, text: "short" }),
    pi({ kind: "thinking_message", messageIndex: 1, thoughts: ["complete failure summary"] }),
    pi({ kind: "thinking_message", messageIndex: 2, thoughts: ["next summary"] })];
  assert.deepEqual(projectPi(events).thoughts.map(t => t.text), ["complete failure summary", "next summary"]);
  assert.equal(projectPi(events.slice(0, 1)).thoughts[0].text, "short");
});

test("Codex MCP failures preserve bounded safe diagnostics and correlation without raw result payloads", () => {
  const event = { type: "notification", method: "item/completed", params: { threadId: "thread", turnId: "turn",
    item: { id: "tool-1", type: "mcpToolCall", server: "browser", tool: "navigate", status: "failed",
      error: { message: "navigation denied token=synthetic-secret", code: "NAV_DENIED", httpStatus: 403, input: "PRIVATE_INPUT" },
      result: { isError: true, content: [{ type: "text", text: "Permission denied" }], structuredContent: { input: "PRIVATE_INPUT" }, headers: { authorization: "PRIVATE_HEADER" } } } } };
  const exec = executionFromEvents("codex", [event], { threadId: "thread", turnId: "turn" });
  const item = exec.items[0];
  assert.equal(item.server, "browser"); assert.equal(item.tool, "navigate");
  assert.equal(item.error.code, "NAV_DENIED"); assert.equal(item.error.httpStatus, 403);
  assert.match(item.error.message, /navigation denied/); assert.match(item.error.message, /REDACTED/);
  assert.match(item.detail, /Permission denied/);
  assert.equal(item.threadId, "thread"); assert.equal(item.turnId, "turn");
  assert.doesNotMatch(JSON.stringify(exec), /synthetic-secret|PRIVATE_INPUT|PRIVATE_HEADER/);
});

test("a completed MCP response with isError retains the tool failure separately from transport status", () => {
  const events = [{ type: "notification", method: "item/completed", params: { threadId: "thread", turnId: "turn",
    item: { id: "tool", type: "mcpToolCall", status: "completed", result: { isError: true, content: [{ type: "text", text: "selector not found" }] } } } }];
  const item = executionFromEvents("codex", events, { threadId: "thread", turnId: "turn" }).items[0];
  assert.equal(item.status, "failed"); assert.equal(item.transportStatus, "completed");
  assert.match(item.detail, /selector not found/);
});

test("Pi write intent remains inspectable but failed results cannot become confirmed changes", () => {
  const start = pi({ kind: "tool_start", toolCallId: "write", name: "mh_write_file", detail: { path: "output.txt" } });
  const pending = projectPi([start]);
  assert.equal(pending.items[0].files[0].changeState, "attempted"); assert.equal(pending.counts.files, 0);
  for (const result of [{ status: "failed", result: "denied" }, { status: "completed", result: { isError: true } }]) {
    const failed = projectPi([start, pi({ kind: "tool_result", toolCallId: "write", name: "mh_write_file", ...result })]);
    assert.equal(failed.items[0].files[0].path, "output.txt");
    assert.equal(failed.items[0].files[0].changeState, "failed"); assert.equal(failed.counts.files, 0);
  }
  const completed = projectPi([start, pi({ kind: "tool_result", toolCallId: "write", name: "mh_write_file", status: "completed", result: "Wrote output.txt" })]);
  assert.equal(completed.items[0].files[0].changeState, "confirmed"); assert.equal(completed.counts.files, 1);
});

test("multiple successful write tools for one path count one file, while a pathless item invents none", () => {
  const events = ["one", "two"].flatMap(toolCallId => [
    pi({ kind: "tool_start", toolCallId, name: "mh_write_file", detail: { path: "same.txt" } }),
    pi({ kind: "tool_result", toolCallId, name: "mh_write_file", status: "completed", result: "Wrote same.txt" })]);
  assert.equal(projectPi(events).counts.files, 1);
  const native = executionFromEvents("codex", [{ type: "notification", method: "item/completed", params: {
    item: { id: "no-file", type: "fileChange", status: "completed", changes: [] } } }]);
  assert.equal(native.counts.files, 0);
});

test("Pi plan is projected only from structured host-tool events, including replacement and empty clear", () => {
  const events = [pi({ kind: "message_delta", text: "I completed my plan" })];
  assert.equal(projectPi(events).plan, null);
  events.push(pi({ kind: "plan_updated", plan: { revision: 1, steps: [{ step: "Alpha", status: "in_progress" }] } }));
  assert.equal(projectPi(events).plan.steps[0].step, "Alpha");
  events.push(pi({ kind: "plan_updated", plan: { revision: 2, steps: [{ step: "Bravo", status: "in_progress" }] } }));
  assert.equal(projectPi(events).plan.steps[0].step, "Bravo");
  events.push(pi({ kind: "plan_updated", plan: { revision: 3, steps: [] } }));
  assert.deepEqual(projectPi(events).plan, { source: "mh-plan-tool", revision: 3, explanation: "", steps: [] });
});

test("native observation order tracks child state updates rather than tool completion order", () => {
  const event = (method, item) => ({ type: "notification", method, params: { threadId: "parent", turnId: "turn", item } });
  const events = [event("item/started", { id: "spawn", type: "collabAgentToolCall", receiverThreadIds: ["child"], agentsStates: { child: { status: "running" } } }),
    event("item/completed", { id: "wait", type: "collabAgentToolCall", status: "completed", receiverThreadIds: ["child"], agentsStates: { child: { status: "completed", message: "result" } } }),
    event("item/completed", { id: "spawn", type: "collabAgentToolCall", status: "completed" })];
  const items = executionFromEvents("codex", events, { threadId: "parent", turnId: "turn" }).items;
  assert.ok(items[0].collaboration.observedOrder < items[1].collaboration.observedOrder);
  assert.equal(items[0].collaboration.agentsStates.child.status, "running");
  assert.equal(items[1].collaboration.agentsStates.child.status, "completed");
});

test("Pi managed tool availability comes from registered runtime capabilities without claiming native subagents", () => {
  const absent = engineCapabilities("pi-sdk"); assert.equal(absent.managedPlan, false); assert.equal(absent.managedSubagents, false);
  const active = engineCapabilities("pi-sdk", { capabilities: { managedPlan: true, managedSubagents: true } });
  assert.equal(active.managedPlan, true); assert.equal(active.managedSubagents, true); assert.equal(active.nativeSubAgents, false);
  assert.equal(engineCapabilities("codex").managedSubagents, false);
});
