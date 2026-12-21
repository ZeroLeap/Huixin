"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { applyAdapterEvent, executionFromEvents, summarizeExecution } = require("../lib/turn-view");

function note(method, params) {
  return { type: "notification", method, params };
}

test("codex reasoning uses public summary snapshot not raw or stacked deltas", () => {
  const events = [];
  applyAdapterEvent(events, { type: "rpc_in", message: { method: "item/reasoning/summaryTextDelta", params: { itemId: "r1", summaryIndex: 0, delta: "X", threadId: "t", turnId: "u" } } });
  applyAdapterEvent(events, note("item/reasoning/textDelta", { itemId: "r1", delta: "SECRET", threadId: "t", turnId: "u" }));
  applyAdapterEvent(events, note("item/reasoning/summaryTextDelta", { itemId: "r1", summaryIndex: 0, delta: "想", threadId: "t", turnId: "u" }));
  applyAdapterEvent(events, note("item/reasoning/summaryTextDelta", { itemId: "r1", summaryIndex: 0, delta: "一下", threadId: "t", turnId: "u" }));
  applyAdapterEvent(events, note("item/completed", {
    threadId: "t",
    turnId: "u",
    item: { id: "r1", type: "reasoning", summary: ["想一下"] },
  }));
  const exec = executionFromEvents("codex", events, { threadId: "t", turnId: "u" });
  assert.equal(exec.thoughts.length, 1);
  assert.equal(exec.thoughts[0].text, "想一下");
  assert.equal(JSON.stringify(exec).includes("SECRET"), false);
});

test("completion snapshot replaces deltas even when different or empty", () => {
  const events = [
    note("item/reasoning/summaryTextDelta", { itemId: "r1", summaryIndex: 0, delta: "AA", threadId: "t", turnId: "u" }),
    note("item/completed", { threadId: "t", turnId: "u", item: { id: "r1", type: "reasoning", summary: ["BB"] } }),
  ];
  assert.equal(executionFromEvents("codex", events, { threadId: "t", turnId: "u" }).thoughts[0].text, "BB");
  const emptySnap = [
    note("item/reasoning/summaryTextDelta", { itemId: "r1", summaryIndex: 0, delta: "AA", threadId: "t", turnId: "u" }),
    note("item/completed", { threadId: "t", turnId: "u", item: { id: "r1", type: "reasoning", summary: [""] } }),
  ];
  assert.equal(executionFromEvents("codex", emptySnap, { threadId: "t", turnId: "u" }).thoughts.length, 0);
  const noSnap = [note("item/reasoning/summaryTextDelta", { itemId: "r1", summaryIndex: 0, delta: "AA", threadId: "t", turnId: "u" })];
  assert.equal(executionFromEvents("codex", noSnap, { threadId: "t", turnId: "u" }).thoughts[0].text, "AA");
  const out = [
    note("item/commandExecution/outputDelta", { itemId: "c1", delta: "old", threadId: "t", turnId: "u" }),
    note("item/completed", { threadId: "t", turnId: "u", item: { id: "c1", type: "commandExecution", command: "ls", aggregatedOutput: "", status: "completed" } }),
  ];
  assert.equal(executionFromEvents("codex", out, { threadId: "t", turnId: "u" }).items[0].output, "");
});

test("failed file edits stay in timeline but do not count as reads or successful changes", () => {
  const events = [
    note("session/update", {
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc1",
        title: "edit",
        kind: "edit",
        status: "failed",
        locations: [{ path: "a.txt", line: 2 }],
        content: [{ type: "diff", path: "a.txt", oldText: "x", newText: "y" }],
      },
    }),
  ];
  const exec = executionFromEvents("grok", events, { sessionId: "s1" });
  assert.equal(exec.items[0].status, "failed");
  assert.equal(exec.counts.files, 0);
  assert.equal(exec.counts.reads, 0);
  assert.equal(summarizeExecution(exec, "failed").includes("读取"), false);
  assert.equal(summarizeExecution(exec, "failed").includes("文件改动"), false);
});

test("grok content arrays replace prior texts and diffs, including empty", () => {
  const events = [
    note("session/update", {
      sessionId: "s1",
      update: { sessionUpdate: "tool_call", toolCallId: "tc1", content: [{ type: "text", text: "A" }] },
    }),
    note("session/update", {
      sessionId: "s1",
      update: { sessionUpdate: "tool_call_update", toolCallId: "tc1", content: [{ type: "text", text: "A" }, { type: "text", text: "B" }] },
    }),
  ];
  let exec = executionFromEvents("grok", events, { sessionId: "s1" });
  assert.deepEqual(exec.items[0].texts, ["A", "B"]);
  events.push(note("session/update", {
    sessionId: "s1",
    update: { sessionUpdate: "tool_call_update", toolCallId: "tc1", content: [] },
  }));
  exec = executionFromEvents("grok", events, { sessionId: "s1" });
  assert.deepEqual(exec.items[0].texts, []);
  events.push(note("session/update", {
    sessionId: "s1",
    update: { sessionUpdate: "tool_call_update", toolCallId: "tc1", status: "inProgress" },
  }));
  exec = executionFromEvents("grok", events, { sessionId: "s1" });
  assert.deepEqual(exec.items[0].texts, []);
});

test("fileChange patch updates same item and failed status is kept", () => {
  const events = [];
  applyAdapterEvent(events, note("item/started", {
    threadId: "t",
    turnId: "u",
    item: { id: "f1", type: "fileChange", changes: [{ path: "A.txt", diff: "+a", kind: { type: "update" } }] },
  }));
  applyAdapterEvent(events, note("item/fileChange/patchUpdated", {
    threadId: "t",
    turnId: "u",
    itemId: "f1",
    changes: [{ path: "A.txt", diff: "+ab", kind: { type: "update" } }],
  }));
  applyAdapterEvent(events, note("item/completed", {
    threadId: "t",
    turnId: "u",
    item: { id: "f1", type: "fileChange", status: "failed", changes: [{ path: "A.txt", diff: "+ab", kind: { type: "update" } }] },
  }));
  const exec = executionFromEvents("codex", events, { threadId: "t", turnId: "u" });
  assert.equal(exec.items.length, 1);
  assert.equal(exec.items[0].files.length, 1);
  assert.equal(exec.items[0].files[0].diff, "+ab");
  assert.equal(exec.items[0].status, "failed");
  assert.match(summarizeExecution(exec, "failed"), /失败/);
  assert.equal(summarizeExecution(exec, "failed").includes("已完成"), false);
});

test("command read actions are listed; missing path does not invent a file", () => {
  const events = [
    note("item/started", {
      threadId: "t",
      turnId: "u",
      item: {
        id: "c1",
        type: "commandExecution",
        command: "cat SOURCE.txt",
        commandActions: [{ type: "read", path: "D:\\proj\\SOURCE.txt", name: "SOURCE.txt" }],
      },
    }),
    note("item/started", {
      threadId: "t",
      turnId: "u",
      item: { id: "c2", type: "commandExecution", command: "head unknown" },
    }),
  ];
  const exec = executionFromEvents("codex", events, { threadId: "t", turnId: "u" });
  const c1 = exec.items.find((i) => i.id === "c1");
  const c2 = exec.items.find((i) => i.id === "c2");
  assert.equal(c1.reads[0].path.includes("SOURCE.txt"), true);
  assert.equal(c2.reads.length, 0);
  assert.equal(c2.command, "head unknown");
});

test("started aggregatedOutput null does not wipe later outputDelta", () => {
  const events = [
    note("item/started", {
      threadId: "t",
      turnId: "u",
      item: { id: "c1", type: "commandExecution", command: "ls", aggregatedOutput: null },
    }),
    note("item/commandExecution/outputDelta", { itemId: "c1", delta: "hello", threadId: "t", turnId: "u" }),
    note("item/completed", {
      threadId: "t",
      turnId: "u",
      item: { id: "c1", type: "commandExecution", command: "ls", status: "completed" },
    }),
  ];
  assert.equal(executionFromEvents("codex", events, { threadId: "t", turnId: "u" }).items[0].output, "hello");
});

test("grok completed read locations count as reads; edit/search and failed reads do not", () => {
  const readOk = executionFromEvents("grok", [
    note("session/update", {
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "r1",
        kind: "read",
        status: "completed",
        locations: [{ path: "SOURCE.txt" }],
      },
    }),
  ], { sessionId: "s1" });
  assert.equal(readOk.counts.reads, 1);
  const edit = executionFromEvents("grok", [
    note("session/update", {
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "e1",
        kind: "edit",
        status: "completed",
        locations: [{ path: "a.txt", line: 2 }],
        content: [{ type: "diff", path: "a.txt", oldText: "x", newText: "y" }],
      },
    }),
  ], { sessionId: "s1" });
  assert.equal(edit.counts.reads, 0);
  const search = executionFromEvents("grok", [
    note("session/update", {
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "s1",
        kind: "search",
        status: "completed",
        locations: [{ path: "b.txt" }],
      },
    }),
  ], { sessionId: "s1" });
  assert.equal(search.counts.reads, 0);
  const failed = executionFromEvents("grok", [
    note("session/update", {
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "r2",
        kind: "read",
        status: "failed",
        locations: [{ path: "SOURCE.txt" }],
      },
    }),
  ], { sessionId: "s1" });
  assert.equal(failed.counts.reads, 0);
});

test("reasoning completed summary array replaces prior parts including empty", () => {
  const cleared = [
    note("item/reasoning/summaryTextDelta", { itemId: "r1", summaryIndex: 0, delta: "AA", threadId: "t", turnId: "u" }),
    note("item/completed", { threadId: "t", turnId: "u", item: { id: "r1", type: "reasoning", summary: [] } }),
  ];
  assert.equal(executionFromEvents("codex", cleared, { threadId: "t", turnId: "u" }).thoughts.length, 0);
  const keep = [
    note("item/reasoning/summaryTextDelta", { itemId: "r1", summaryIndex: 0, delta: "AA", threadId: "t", turnId: "u" }),
    note("item/completed", { threadId: "t", turnId: "u", item: { id: "r1", type: "reasoning" } }),
  ];
  assert.equal(executionFromEvents("codex", keep, { threadId: "t", turnId: "u" }).thoughts[0].text, "AA");
});

test("grok keeps locations and content diffs together", () => {
  const events = [
    note("session/update", {
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc1",
        title: "edit",
        kind: "edit",
        status: "completed",
        locations: [{ path: "a.txt", line: 2 }],
        content: [{ type: "diff", path: "a.txt", oldText: "x", newText: "y" }],
      },
    }),
  ];
  const exec = executionFromEvents("grok", events, { sessionId: "s1" });
  assert.equal(exec.items[0].locations[0].path, "a.txt");
  assert.equal(exec.items[0].diffs[0].newText, "y");
});
