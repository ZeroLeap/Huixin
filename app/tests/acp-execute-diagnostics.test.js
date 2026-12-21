"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { executionFromEvents } = require("../lib/turn-view");
const event = update => ({ type: "notification", method: "session/update", params: { sessionId: "fixture-session", update } });
const execute = (kind, extra) => event({ sessionUpdate: kind, toolCallId: "cmd-1", kind: "execute", title: "Synthetic command", ...extra });
const project = events => executionFromEvents("grok", events, { sessionId: "fixture-session" }, "acp");
test("ACP execute text content becomes canonical output without losing failure status", () => {
  const item = project([execute("tool_call", { status: "in_progress", content: [{ type: "content", content: { type: "text", text: "starting" } }] }),
    execute("tool_call_update", { status: "failed", content: [{ type: "content", content: { type: "text", text: "SYNTHETIC_FAILURE_DETAIL code=E_ACP_731" } }] })]).items[0];
  assert.equal(item.status, "failed"); assert.equal(item.output, "SYNTHETIC_FAILURE_DETAIL code=E_ACP_731");
  assert.deepEqual(item.texts, ["SYNTHETIC_FAILURE_DETAIL code=E_ACP_731"]);
});
test("ACP output replacement and explicit clearing do not duplicate or resurrect old diagnostics", () => {
  const initial = execute("tool_call", { status: "in_progress", content: [{ type: "text", text: "old" }] });
  const replacement = execute("tool_call_update", { status: "completed", content: [{ type: "text", text: "fresh" }, { type: "text", text: "tail" }] });
  assert.equal(project([initial, replacement, replacement]).items[0].output, "fresh\ntail");
  assert.equal(project([initial, replacement, execute("tool_call_update", { content: [] })]).items[0].output, "");
  assert.equal(project([initial, execute("tool_call_update", { status: "completed" })]).items[0].output, "old");
});
test("ACP non-execute text/diff content and session scope remain intact", () => {
  const events = [event({ sessionUpdate: "tool_call", toolCallId: "read", kind: "read", status: "completed", content: [{ type: "text", text: "file content" }] }),
    event({ sessionUpdate: "tool_call", toolCallId: "edit", kind: "edit", status: "completed", content: [{ type: "diff", path: "a.md", oldText: "old", newText: "new" }] }),
    { type: "notification", method: "session/update", params: { sessionId: "another-session", update: { sessionUpdate: "tool_call", toolCallId: "foreign", kind: "execute", content: [{ type: "text", text: "FOREIGN" }] } } }];
  const items = project(events).items;
  assert.equal(items.length, 2); assert.deepEqual(items[0].texts, ["file content"]); assert.equal(items[1].diffs[0].newText, "new");
});
