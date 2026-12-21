"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { applyAdapterEvent, executionFromEvents, toolsFromEvents } = require("../lib/turn-view");
const { seedBaseline, sessionFrames } = require("../lib/session-patch");

const scope = { threadId: "thread", turnId: "turn" };
const notify = (method, params) => ({ type: "notification", method, params: { ...scope, ...params } });
const identity = { server: "cua_repl", tool: "js" };
const call = (fields, method = "item/started") => notify(method, {
  item: { id: "c", type: "mcpToolCall", ...fields },
});
const browser = "The browser access host is unavailable";
const desktop = "Computer Use native pipe is unavailable: failed to connect native pipe: 系统找不到指定的文件。 (os error 2)";
const result = (text, isError) => ({ content: [{ type: "text", text }, { type: "image", data: "PRIVATE_IMAGE" }], isError });
function project(events) {
  return { execution: executionFromEvents("codex", events, scope, "codex"), tools: toolsFromEvents("codex", events, "codex", scope) };
}
function check(events, status, computerUse) {
  const view = project(events);
  assert.equal(view.tools.length, 1);
  assert.equal(view.execution.items.length, 1);
  const [tool] = view.tools;
  const [item] = view.execution.items;
  assert.equal(tool.status, status === "completed" ? "done" : status);
  assert.equal(item.status, status);
  assert.equal(item.title, computerUse.op === "js_reset" ? "重置 Computer Use" : "Computer Use");
  assert.equal(tool.summary, item.title);
  for (const row of [item, tool]) assert.deepEqual(row.computerUse, computerUse);
  assert.doesNotMatch(JSON.stringify(view), /PRIVATE|browserAction|browser access host|native pipe|arguments|structuredContent/);
  return item;
}

test("Codex Computer Use reports the same failure in both lists and drops code, title, progress and raw results", () => {
  const events = [];
  const start = call({ ...identity, title: "PRIVATE_TITLE", command: "PRIVATE_COMMAND", arguments: { code: "PRIVATE_CODE" } });
  applyAdapterEvent(events, start);
  check(events, "running", { op: "js" });
  applyAdapterEvent(events, notify("item/mcpToolCall/progress", { itemId: "c", message: "PRIVATE_PROGRESS" }));
  check(events, "running", { op: "js" });
  applyAdapterEvent(events, notify("item/completed", { item: { id: "c", status: "completed", result: result(browser + "\nPRIVATE", true) } }));
  const row = check(events, "failed", { op: "js", issue: "browser_unavailable" });
  assert.equal(row.transportStatus, "completed");
  assert.equal(start.params.item.arguments.code, "PRIVATE_CODE");
});

test("full names, completion-only events and sparse turn snapshots recognize only fixed failure prefixes", () => {
  for (const op of ["js", "js_reset"]) {
    for (const name of [{ server: "cua_repl", tool: op }, { tool: "mcp__cua_repl__" + op },
      { server: "cua_repl", tool: "mcp__cua_repl__" + op }]) {
      const failure = call({ ...name, status: "completed", error: { message: desktop, code: "PRIVATE_CODE" } }, "item/completed");
      check([failure], "failed", { op, issue: "desktop_unavailable" });
      const completed = fields => call({ ...name, ...fields }, "item/completed");
      check([completed({ status: "failed", result: result(browser, false) })], "failed", { op, issue: "browser_unavailable" });
      check([completed({ error: "PRIVATE " + browser })], "failed", { op });
      check([completed({ result: result(desktop, false) })], "completed", { op });
      check([completed({ status: "failed", result: result("PRIVATE " + desktop, true) })], "failed", { op });
    }
  }
  const item = { id: "c", type: "mcpToolCall", ...identity, status: "completed", title: "PRIVATE_TITLE" };
  const snapshot = notify("turn/completed", { turn: { id: "turn", items: [item, { ...item, id: "other", threadId: "other" }] } });
  const progress = notify("item/mcpToolCall/progress", { itemId: "c", message: "PRIVATE_PROGRESS" });
  check([progress, snapshot, snapshot], "completed", { op: "js" });
  check([call(identity), call({ status: "failed", error: desktop }, "item/completed"), snapshot, progress],
    "failed", { op: "js", issue: "desktop_unavailable" });
});

test("progress and patches stay scoped to a Codex Computer Use receipt", () => {
  const events = [call(identity)];
  const message = { id: "m", role: "agent", status: "streaming", ...project(events) };
  const session = { id: "s", rev: 1, messages: [message] };
  const before = seedBaseline(session, true);
  events.push(call({ error: desktop, title: "PRIVATE_TITLE" }, "item/completed"));
  Object.assign(message, project(events));
  session.rev++;
  const frames = sessionFrames(session, 1, before, { ids: new Set(["m"]) });
  for (const child of [false, true]) {
    const wire = frames.frame(child, true, true, true);
    assert.doesNotMatch(wire, /PRIVATE|native pipe|browserAction/);
    const [delta] = JSON.parse(wire.split("\ndata: ")[1]).deltas;
    for (const row of [delta.executionPatch.itemsPatch.set[0], delta.toolsPatch.set[0]]) {
      assert.equal(row.status, "failed");
      assert.deepEqual(row.computerUse, { op: "js", issue: "desktop_unavailable" });
    }
  }
  const early = notify("item/mcpToolCall/progress", { ...identity, itemId: "c", message: "PRIVATE_PROGRESS" });
  assert.doesNotMatch(JSON.stringify(project([early])), /PRIVATE/);
});

test("node_repl, lookalike names, sibling turns and ACP remain independent", () => {
  for (const name of [{ server: "node_repl", tool: "js" }, { tool: "js" }, { tool: "mcp__cua_repl__js_extra" },
    { server: "other", tool: "mcp__cua_repl__js" }, { server: "cua_repl", tool: "js_bad" }]) {
    const view = project([call(name), call({ status: "failed", result: result("ordinary", true) }, "item/completed")]);
    assert.equal(view.execution.items[0].detail, "ordinary");
    assert.doesNotMatch(JSON.stringify(view), /computerUse/);
  }
  const other = call(identity);
  other.params.turnId = "sibling";
  assert.equal(project([other]).execution.items.length, 0);
  assert.equal(project([other]).tools.length, 0);
  const acp = notify("session/update", { update: { sessionUpdate: "tool_call", ...identity, title: "ordinary", toolCallId: "c" } });
  assert.equal(toolsFromEvents("antigravity", [acp], "acp")[0].summary, "ordinary");
});

test("sparse native receipts use the scoped call even if only the progress notification identified it", () => {
  const progress = notify("item/mcpToolCall/progress", { ...identity, itemId: "c", message: "PRIVATE_PROGRESS" });
  const receipt = call({ error: desktop }, "item/completed");
  check([progress, receipt], "failed", { op: "js", issue: "desktop_unavailable" });
  const sparse = notify("turn/completed", { turn: { id: "turn", items: [{ id: "c", status: "failed", error: browser }] } });
  check([call(identity), sparse], "failed", { op: "js", issue: "browser_unavailable" });
  for (const foreign of [{ threadId: "other" }, { turnId: "other" }]) {
    check([call(identity), call({ ...foreign, error: desktop }, "item/completed")], "running", { op: "js" });
    const mismatch = call({ ...identity, ...foreign }, "item/completed");
    assert.equal(project([mismatch]).execution.items.length, 0);
    assert.equal(project([mismatch]).tools.length, 0);
  }
});
