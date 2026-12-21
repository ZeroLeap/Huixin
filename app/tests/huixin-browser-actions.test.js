"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { applyAdapterEvent, executionFromEvents, toolsFromEvents } = require("../lib/turn-view");
const { seedBaseline, sessionFrames } = require("../lib/session-patch");

function codex(item, method = "item/started", threadId = "thread") {
  return { type: "notification", method, params: { threadId, turnId: "turn", item: { type: "mcpToolCall", id: "call", ...item } } };
}
function acp(update, sessionId = "session") {
  return { type: "notification", method: "session/update", params: { sessionId,
    update: { toolCallId: "call", sessionUpdate: "tool_call", kind: "other", ...update } } };
}
function projections(events, protocol) {
  const engine = protocol === "acp" ? "antigravity" : "codex";
  return [executionFromEvents(engine, events, null, protocol).items, toolsFromEvents(engine, events, protocol)];
}
function assertAction(events, protocol, op) {
  for (const rows of projections(events, protocol)) {
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].browserAction, op ? { op } : undefined);
    assert.doesNotMatch(JSON.stringify(rows), /PRIVATE|https?:\/\/|12345/);
  }
}

test("Codex browser activity projects only the operation during streaming and sparse completion", () => {
  const input = { op: "type", selector: "#PRIVATE", text: "PRIVATE_INPUT" };
  const events = [];
  applyAdapterEvent(events, codex({ server: "mh_context_evidence", tool: "mh_browse", arguments: input, title: "PRIVATE_TITLE" }));
  assertAction(events, null, "type");
  applyAdapterEvent(events, { type: "notification", method: "item/mcpToolCall/progress", params: { itemId: "call", message: "PRIVATE_PROGRESS" } });
  assertAction(events, null, "type");
  applyAdapterEvent(events, codex({ result: { content: [{ type: "image", data: "PRIVATE_IMAGE" }] } }, "item/completed"));
  assertAction(events, null, "type");
  assert.equal(events[0].params.item.arguments.text, "PRIVATE_INPUT");
  assert.equal(executionFromEvents("codex", events).items[0].status, "completed");
});

test("qualified tools and dedicated MCP names use the tool's canonical browser operation", () => {
  assertAction([codex({ tool: "mcp__mh_context_evidence__mh_browse", arguments: { op: "navigate", url: "https://example.invalid" } })], null, "navigate");
  assertAction([codex({ server: "mh_browser", tool: "browser_click_at", arguments: { x: 12345, y: 2, op: "type" } })], null, "clickAt");
  assertAction([acp({ title: "MCP Tool mcp__mh_browser__browser_switch_tab", rawInput: { tabId: "PRIVATE_ID" } })], "acp", "switchTab");
  assertAction([acp({ server: "mh_browser", tool: "browser_close" })], "acp", "close");
});

test("ACP browser calls merge late input and do not expose responses in either activity list", () => {
  const events = [acp({ title: "MCP Tool mcp__mh_context_evidence__mh_browse" }),
    acp({ sessionUpdate: "tool_call_update", rawInput: { op: "dragAt", x: 12345, y: 1 } }),
    acp({ sessionUpdate: "tool_call_update", status: "completed", locations: [{ path: "PRIVATE_PATH" }],
      content: [{ type: "text", text: "PRIVATE_PAGE" }, { type: "image", data: "PRIVATE_IMAGE" }] })];
  assertAction(events, "acp", "dragAt");
  for (const [row] of projections(events, "acp")) assert.equal(row.status, "completed");
  assertAction([acp({ title: "mh_context_evidence / mh_browse", rawInput: { op: "screenshot" } })], "acp", "screenshot");
  assertAction([acp({ title: "MCP Tool mh_browse", rawInput: { op: "type", text: "PRIVATE_INPUT" } })], "acp", null);
});

test("a late operation reaches both session patch lists without serializing the ACP input", () => {
  const events = [acp({ title: "MCP Tool mcp__mh_context_evidence__mh_browse" })];
  const message = { id: "m", role: "agent", status: "streaming", execution: { items: [] } };
  const session = { id: "s", rev: 1, messages: [message] };
  [message.execution.items, message.tools] = projections(events, "acp");
  const baseline = seedBaseline(session, true);
  events.push(acp({ sessionUpdate: "tool_call_update", rawInput: { op: "navigate", url: "https://example.invalid/PRIVATE" } }));
  [message.execution.items, message.tools] = projections(events, "acp");
  session.rev++;
  const frames = sessionFrames(session, 1, baseline, { ids: new Set(["m"]) });
  for (const child of [false, true]) {
    const wire = frames.frame(child, true, true, true);
    assert.doesNotMatch(wire, /PRIVATE|example\.invalid|rawInput/);
    const [delta] = JSON.parse(wire.split("\ndata: ")[1]).deltas;
    assert.deepEqual(delta.executionPatch.itemsPatch.set[0].browserAction, { op: "navigate" });
    assert.deepEqual(delta.toolsPatch.set[0].browserAction, { op: "navigate" });
  }
});

test("unknown operations, unrelated servers and partial matches never imply browser activity", () => {
  for (const op of ["close", "__proto__", "stopAI", "type PRIVATE", ["type"], null]) {
    assertAction([codex({ server: "mh_context_evidence", tool: "mh_browse", arguments: { op } })], null, null);
  }
  for (const [server, tool] of [["other", "mh_browse"], ["other", "mcp__mh_context_evidence__mh_browse"],
    ["other", "browser_click"], ["mh_browser", "browser_open"], ["mh_context_evidence", "mh_browse_extra"],
    [undefined, "mh_browse"], [undefined, "browser_type"], [undefined, "mcp__other__mh_browse"]]) {
    assertAction([codex({ server, tool, arguments: { op: "type" } })], null, null);
    assertAction([acp({ server, title: "MCP Tool " + tool, rawInput: { op: "type" } })], "acp", null);
  }
  const ordinary = [acp({ title: "Other mcp__mh_context_evidence__mh_browse", rawInput: { op: "type", text: "ordinary" } })];
  assertAction(ordinary, "acp", null);
  assert.match(toolsFromEvents("antigravity", ordinary, "acp")[0].detail, /ordinary/);
  assertAction([acp({ title: "Run mcp__mh_browser__browser_snapshot", kind: "execute" })], "acp", null);
  assertAction([codex({ server: "mh_context_evidence", tool: "mh_browse", arguments: Object.create({ op: "type" }) })], null, null);
});

test("browser activity respects native scope and preserves MCP failure status", () => {
  const events = [codex({ server: "mh_browser", tool: "browser_click" }, "item/started", "other"),
    codex({ server: "mh_browser", tool: "browser_hover_at" }),
    codex({ result: { isError: true, content: [{ type: "text", text: "PRIVATE_PAGE" }] },
      error: { message: "PRIVATE_URL", code: 17 } }, "item/completed")];
  const scope = { threadId: "thread", turnId: "turn" };
  const [row] = executionFromEvents("codex", events, scope).items;
  assert.deepEqual(row.browserAction, { op: "hoverAt" });
  assert.equal(row.status, "failed");
  assert.equal(row.transportStatus, "completed");
  assert.equal(row.error.code, 17);
  assert.doesNotMatch(JSON.stringify(row), /PRIVATE/);
  const [tool] = toolsFromEvents("codex", events, null, scope);
  assert.deepEqual(tool.browserAction, { op: "hoverAt" });
  assert.equal(tool.status, "failed");
  assert.equal(toolsFromEvents("codex", events, null, { turnId: "other" }).length, 0);
  const foreign = [acp({ title: "mh_browser / browser_type" }, "other")];
  assert.equal(executionFromEvents("antigravity", foreign, { sessionId: "session" }, "acp").items.length, 0);
  assert.equal(toolsFromEvents("antigravity", foreign, "acp", { sessionId: "session" }).length, 0);
});

test("the optional scope keeps same-ID sibling tools out of fallback rows for all protocols", () => {
  const rows = [acp({ title: "mh_browser / browser_click" }),
    acp({ sessionUpdate: "tool_call_update", status: "failed" }, "sibling")];
  const [current] = toolsFromEvents("antigravity", rows, "acp", { sessionId: "session" });
  assert.equal(current.status, "running");
  assert.deepEqual(current.browserAction, { op: "click" });
  const pi = sessionId => ({ type: "notification", method: "pi/event", params: { sessionId, turnId: "turn",
    normalized: { kind: "tool_start", toolCallId: "tool", name: "mh_read_file", title: sessionId } } });
  const scope = { sessionId: "session", turnId: "turn" };
  assert.deepEqual(toolsFromEvents("pi", [pi("sibling"), pi("session")], "pi-sdk", scope),
    toolsFromEvents("pi", [pi("session")], "pi-sdk"));
});
