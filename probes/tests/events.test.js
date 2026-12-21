"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { assembleAgentText, hasRealStreaming, isTurnCompleted } = require("../lib/codex-events");
const { assembleGrokText, hasRealStreaming: grokStream } = require("../lib/grok-events");

function delta(itemId, text, extra = {}) {
  return { method: "item/agentMessage/delta", params: { itemId, delta: text, threadId: extra.threadId || "t1", turnId: extra.turnId || "u1" } };
}

function completed(itemId, text, extra = {}) {
  return {
    method: "item/completed",
    params: {
      threadId: extra.threadId || "t1",
      turnId: extra.turnId || "u1",
      item: { id: itemId, type: "agentMessage", text },
    },
  };
}

test("legacy AABBABAB: deltas plus final full text are not double-appended", () => {
  const events = [delta("i1", "A"), delta("i1", "B"), completed("i1", "AB")];
  function legacy(events) {
    const parts = [];
    for (const e of events) {
      if (e.method === "item/agentMessage/delta") parts.push(e.params.delta);
      if (e.method === "item/completed") parts.push(e.params.item.text);
    }
    return parts.join("");
  }
  assert.equal(legacy(events), "ABAB");
  assert.equal(assembleAgentText(events, { threadId: "t1", turnId: "u1" }), "AB");
});

test("foreign turn/completed does not complete current turn", () => {
  const events = [
    { method: "turn/completed", params: { threadId: "other", turn: { id: "u9", status: "completed" } } },
  ];
  assert.equal(isTurnCompleted(events[0], { threadId: "t1", turnId: "u1" }), false);
  assert.equal(isTurnCompleted({ method: "turn/completed", params: { threadId: "t1", turn: { id: "u1", status: "interrupted" } } }, { threadId: "t1", turnId: "u1" }), true);
});

test("stream PASS requires real deltas, not turn/started or final-only", () => {
  const started = [{ method: "turn/started", params: { threadId: "t1", turn: { id: "u1" } } }];
  const finalOnly = [completed("i1", "hello world")];
  assert.equal(hasRealStreaming(started, { threadId: "t1", turnId: "u1" }), false);
  assert.equal(hasRealStreaming(finalOnly, { threadId: "t1", turnId: "u1" }), false);
  assert.equal(hasRealStreaming([delta("i1", "hello")], { threadId: "t1", turnId: "u1" }), true);
});

test("grok ignores other session chunks and does not keep historical permissions in window assembly", () => {
  const events = [
    { method: "session/update", params: { sessionId: "s-other", update: { sessionUpdate: "agent_message_chunk", content: { text: "LEAK" } } } },
    { method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { text: "OK" } } } },
  ];
  assert.equal(assembleGrokText(events, { sessionId: "s1" }), "OK");
  assert.equal(grokStream(events, { sessionId: "s1" }), true);
  assert.equal(grokStream([{ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "plan" } } }], { sessionId: "s1" }), false);
});
