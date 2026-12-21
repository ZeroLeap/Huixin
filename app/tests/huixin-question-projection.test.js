"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { applyAdapterEvent, executionFromEvents, toolsFromEvents, textFromEvents } = require("../lib/turn-view");
const { seedBaseline, sessionFrames } = require("../lib/session-patch");

const scope = { threadId: "thread", turnId: "turn" };
const notify = (method, params) => ({ type: "notification", method, params: { ...scope, ...params } });
const identify = { server: "mh_context_evidence", tool: "huixin_ask_user" };
const call = (fields, method = "item/started") => notify(method, {
  item: { id: "q", type: "mcpToolCall", ...fields },
});
const answer = { content: [{ type: "text", text: "PRIVATE_ANSWER" }], structuredContent: { answers: ["PRIVATE_OPTION"] } };
function project(events) {
  return { execution: executionFromEvents("codex", events, scope, "codex"),
    tools: toolsFromEvents("codex", events, "codex", scope), text: textFromEvents("codex", events, scope, "codex") };
}
function check(events, status) {
  const result = project(events);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|rawInput|structuredContent|arguments|askQuestions/);
  assert.equal(result.text, "");
  assert.equal(result.execution.items.length, 1);
  assert.equal(result.tools.length, 1);
  const [row] = result.execution.items;
  const [tool] = result.tools;
  assert.equal(row.id, "q");
  assert.equal(tool.id, row.id);
  assert.equal(row.title, "向用户提问");
  assert.equal(tool.summary, row.title);
  assert.equal(row.status, status);
  assert.equal(tool.status, status === "completed" ? "done" : status);
  return row;
}

test("Codex questions stay private across running, progress, native blocking card and sparse completion", () => {
  const events = [];
  const start = call({ ...identify, title: "PRIVATE_TITLE", command: "PRIVATE_COMMAND", arguments: { questions: ["PRIVATE_QUESTION"] } });
  applyAdapterEvent(events, start);
  check(events, "running");
  applyAdapterEvent(events, { type: "server_request", method: "item/tool/requestUserInput", id: 19,
    params: { ...scope, itemId: "q", questions: ["PRIVATE_CARD"] } });
  applyAdapterEvent(events, notify("item/mcpToolCall/progress", { itemId: "q", message: "PRIVATE_PROGRESS" }));
  check(events, "running");
  applyAdapterEvent(events, call({ result: answer, title: "PRIVATE_TITLE" }, "item/completed"));
  check(events, "completed");
  assert.equal(start.params.item.arguments.questions[0], "PRIVATE_QUESTION");
  assert.equal(answer.content[0].text, "PRIVATE_ANSWER");
});

test("qualified and completion-only receipts hide provider errors and preserve transport failure evidence", () => {
  for (const identity of [identify, { tool: "mcp__mh_context_evidence__huixin_ask_user" },
    { ...identify, tool: "mcp__mh_context_evidence__huixin_ask_user" }]) {
    const receipt = call({ ...identity, status: "completed", title: "PRIVATE_TITLE", result: { ...answer, isError: true },
      error: { message: "PRIVATE_ERROR", code: "PRIVATE_CODE", data: "PRIVATE_DATA" } }, "item/completed");
    const row = check([receipt], "failed");
    assert.equal(row.transportStatus, "completed");
  }
  check([call({ ...identify, status: "failed", result: answer }, "item/completed")], "failed");
});

test("turn snapshots and duplicate receipts preserve one row without exposing answers", () => {
  const question = { ...identify, id: "q", type: "mcpToolCall", status: "completed", result: answer };
  const sibling = { ...question, id: "sibling-call", threadId: "sibling" };
  const terminal = notify("turn/completed", { turn: { id: "turn", threadId: "thread", items: [question, sibling] } });
  check([terminal], "completed");
  check([call(identify), terminal, terminal], "completed");
  check([notify("item/mcpToolCall/progress", { itemId: "q", message: "PRIVATE_PROGRESS" }), terminal], "completed");
  check([call(identify), notify("item/completed", { item: { id: "q", result: { ...answer, isError: true } } }), terminal], "failed");
  const early = notify("item/mcpToolCall/progress", { ...identify, itemId: "q", message: "PRIVATE_PROGRESS" });
  assert.doesNotMatch(JSON.stringify(project([early])), /PRIVATE/);
});

test("session and child deltas keep the existing native question card without publishing the response", () => {
  const card = { id: "card", itemId: "q", status: "pending", questions: [{ question: "Public prompt" }] };
  const events = [call(identify)];
  const message = { id: "msg", role: "agent", status: "streaming", userInputs: [card], ...project(events) };
  const session = { id: "s", rev: 1, messages: [message] };
  const before = seedBaseline(session, true);
  events.push(call({ status: "failed", result: answer, error: { message: "PRIVATE_ANSWER" } }, "item/completed"));
  card.status = "answered";
  Object.assign(message, project(events));
  session.rev++;
  const frames = sessionFrames(session, 1, before, { ids: new Set(["msg"]) });
  for (const child of [false, true]) {
    const wire = frames.frame(child, true, true, true);
    assert.doesNotMatch(wire, /PRIVATE|askQuestions|structuredContent/);
    const [delta] = JSON.parse(wire.split("\ndata: ")[1]).deltas;
    assert.deepEqual(delta.fields.userInputs, [card]);
    assert.equal(delta.executionPatch.itemsPatch.set[0].status, "failed");
    assert.equal(delta.toolsPatch.set[0].status, "failed");
  }
});

test("unrelated MCP tools and ACP, even with matching names, keep their diagnostics and scope", () => {
  for (const identity of [{ ...identify, server: "other" }, { tool: "huixin_ask_user" },
    { server: "other", tool: "mcp__mh_context_evidence__huixin_ask_user" },
    { ...identify, tool: "huixin_ask_user_extra" }, { ...identify, tool: "mh_read_resource" }]) {
    const events = [call({ ...identity, title: "Ordinary" }), call({ status: "failed",
      result: { isError: true, content: [{ type: "text", text: "diagnostic" }] } }, "item/completed")];
    assert.equal(project(events).execution.items[0].detail, "diagnostic");
  }
  const foreign = call(identify);
  foreign.params.threadId = "sibling";
  assert.equal(project([foreign]).execution.items.length, 0);
  assert.equal(project([foreign]).tools.length, 0);
  const acp = notify("session/update", { update: { sessionUpdate: "tool_call", title: "huixin_ask_user",
    kind: "other", toolCallId: "q", rawInput: { field: "ordinary" } } });
  assert.match(toolsFromEvents("claude", [acp], "acp")[0].detail, /ordinary/);
});
