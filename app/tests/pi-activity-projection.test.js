"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { executionFromEvents, applyAdapterEvent } = require("../lib/turn-view");
const scope = { sessionId: "native-activity", turnId: "turn-activity" };
const note = (normalized, more = {}) => ({ type: "notification", method: "pi/event", params: { ...scope, ...more, normalized } });
const events = rows => rows.map((row, index) => note({ sequence: index + 1, ...row }));
const project = rows => executionFromEvents("pi", events(rows), scope, "pi-sdk");

test("Pi activity preserves thought, public text, tool and final text in actual first-seen order", () => {
  const execution = project([
    { kind: "thinking_delta", messageIndex: 1, contentIndex: 0, text: "plan-" },
    { kind: "message_delta", messageIndex: 1, contentIndex: 1, text: "I will inspect" },
    { kind: "message_snapshot", messageIndex: 1, blocks: [{ contentIndex: 1, text: "I will inspect the file" }], text: "I will inspect the file", stopReason: "toolUse", authoritative: true },
    { kind: "thinking_message", messageIndex: 1, blocks: [{ contentIndex: 0, text: "plan complete" }], authoritative: true },
    { kind: "tool_start", toolCallId: "read-a", name: "mh_read_file", detail: { path: "a.txt" } },
    { kind: "tool_result", toolCallId: "read-a", name: "mh_read_file", status: "completed", result: { content: [{ type: "text", text: "file result" }] } },
    { kind: "thinking_delta", messageIndex: 2, contentIndex: 0, text: "reason after tool" },
    { kind: "message_delta", messageIndex: 2, contentIndex: 1, text: "final partial" },
    { kind: "message_snapshot", messageIndex: 2, blocks: [{ contentIndex: 1, text: "final complete" }], text: "final complete", stopReason: "stop", authoritative: true },
    { kind: "answer_snapshot", authoritative: true, text: "final complete", messageIndices: [2], status: "completed", executionEnded: true, phase: "final" },
  ]);
  assert.deepEqual(execution.activity.map(row => row.type), ["thought", "text", "tool", "thought", "text"]);
  assert.deepEqual(execution.activity.filter(row => row.type === "text").map(row => [row.text, row.phase]), [["I will inspect the file", "commentary"], ["final complete", "final"]]);
  assert.equal(execution.activity[0].text, "plan complete");
  assert.equal(execution.activity[2].itemId, "read-a"); assert.equal(Object.hasOwn(execution.activity[2], "text"), false);
  assert.equal(execution.finalText, "final complete"); assert.equal(execution.finalActivityId, execution.activity.at(-1).id);
  assert.deepEqual(execution.finalActivityIds, [execution.activity.at(-1).id]);
});

test("Pi activity keeps content blocks distinct and maps accepted continuation segments without duplicating the full answer", () => {
  const execution = project([
    { kind: "message_delta", messageIndex: 1, contentIndex: 0, text: "A" },
    { kind: "thinking_delta", messageIndex: 1, contentIndex: 1, text: "between" },
    { kind: "message_delta", messageIndex: 1, contentIndex: 2, text: "B" },
    { kind: "message_snapshot", messageIndex: 1, blocks: [{ contentIndex: 0, text: "A" }, { contentIndex: 2, text: "B" }], text: "AB", stopReason: "length", authoritative: true },
    { kind: "message_delta", messageIndex: 2, contentIndex: 0, text: "C" },
    { kind: "answer_snapshot", authoritative: true, text: "ABC", messageIndices: [1, 2], status: "completed", executionEnded: true, phase: "final" },
  ]);
  const texts = execution.activity.filter(row => row.type === "text");
  assert.deepEqual(texts.map(row => row.text), ["A", "B", "C"]);
  assert.deepEqual(execution.activity.map(row => row.type), ["text", "thought", "text", "text"]);
  assert.deepEqual(execution.finalActivityIds, texts.map(row => row.id)); assert.equal(execution.finalActivityId, texts.at(-1).id);
  assert.equal(execution.finalText, "ABC"); assert.equal(execution.activity.some(row => row.text === "ABC"), false);
});

test("authoritative empty snapshots clear only their own blocks and an explicit empty final cannot revive commentary", () => {
  const execution = project([
    { kind: "message_delta", messageIndex: 1, contentIndex: 0, text: "earlier commentary" },
    { kind: "message_snapshot", messageIndex: 1, blocks: [{ contentIndex: 0, text: "earlier commentary" }], text: "earlier commentary", stopReason: "toolUse", authoritative: true },
    { kind: "thinking_delta", messageIndex: 2, contentIndex: 0, text: "obsolete thought" },
    { kind: "message_delta", messageIndex: 2, contentIndex: 1, text: "obsolete text" },
    { kind: "thinking_message", messageIndex: 2, blocks: [], authoritative: true },
    { kind: "message_snapshot", messageIndex: 2, blocks: [], text: "", stopReason: "stop", authoritative: true },
    { kind: "answer_snapshot", authoritative: true, text: "", messageIndices: [], status: "completed", executionEnded: true, phase: "final" },
  ]);
  assert.deepEqual(execution.activity.map(row => row.text), ["earlier commentary"]);
  assert.equal(execution.finalText, ""); assert.deepEqual(execution.finalActivityIds, []);
  assert.equal(execution.thoughts.some(row => row.text === "obsolete thought"), false);
});

test("real tool progress replaces its own snapshot and never becomes completed output or a final answer", () => {
  const rows = [
    { kind: "tool_start", toolCallId: "command-a", name: "mh_run_command", detail: { command: "synthetic" } },
    { kind: "tool_progress", toolCallId: "command-a", name: "mh_run_command", status: "running", outputMode: "snapshot", executionEnded: false, output: "first output" },
    { kind: "tool_progress", toolCallId: "command-a", name: "mh_run_command", status: "running", outputMode: "snapshot", executionEnded: false, output: "latest output", outputTruncated: true, details: { input: "PRIVATE_INPUT" } },
  ];
  const running = project(rows);
  assert.equal(running.items[0].progress, "latest output"); assert.equal(running.items[0].output, "");
  assert.equal(running.items[0].status, "running"); assert.equal(running.items[0].outputTruncated, true);
  assert.deepEqual(running.activity.map(row => row.type), ["tool"]); assert.equal(Object.hasOwn(running, "finalText"), false);
  assert.doesNotMatch(JSON.stringify(running.activity), /PRIVATE_INPUT|latest output/);
  const ended = project([...rows, { kind: "tool_result", toolCallId: "command-a", name: "mh_run_command", status: "failed", result: { isError: true, content: [{ type: "text", text: "Exit code: 1\nreal final output" }] } }]);
  assert.match(ended.items[0].output, /real final output/); assert.equal(ended.items[0].status, "failed"); assert.equal(ended.activity[0].status, "failed");
});

test("failed or interrupted accepted partial text stays partial and old unsequenced events use legacy projection", () => {
  for (const status of ["failed", "interrupted"]) {
    const execution = project([{ kind: "message_delta", messageIndex: 1, contentIndex: 0, text: "received partial" },
      { kind: "answer_snapshot", authoritative: true, text: "received partial", messageIndices: [1], status, executionEnded: status === "interrupted", phase: "partial" }]);
    assert.equal(Object.hasOwn(execution, "finalText"), false); assert.equal(execution.partialText, "received partial");
    assert.equal(execution.activity[0].phase, "partial"); assert.equal(execution.activity[0].status, status);
  }
  const legacy = executionFromEvents("pi", [note({ kind: "message_delta", messageIndex: 1, text: "legacy" })], scope, "pi-sdk");
  assert.equal(Object.hasOwn(legacy, "activity"), false);
});

test("only consecutive same native turn and tool progress snapshots are compacted in the event buffer", () => {
  const progress = (sequence, output, more = {}, extra = {}) => note({ kind: "tool_progress", toolCallId: "command-a", name: "mh_run_command",
    sequence, output, outputMode: "snapshot", status: "running", executionEnded: false, ...extra }, more);
  const buffer = []; const first = progress(1, "one"), next = progress(2, "two");
  applyAdapterEvent(buffer, first); applyAdapterEvent(buffer, next);
  assert.equal(buffer.length, 1); assert.equal(buffer[0], next);
  applyAdapterEvent(buffer, note({ sequence: 3, kind: "message_delta", messageIndex: 1, contentIndex: 0, text: "real boundary" }));
  applyAdapterEvent(buffer, progress(4, "three")); assert.equal(buffer.length, 3);
  applyAdapterEvent(buffer, progress(5, "other turn", { turnId: "another-turn" })); assert.equal(buffer.length, 4);
  applyAdapterEvent(buffer, progress(6, "other attempt", { turnId: "another-turn", attemptId: "new-attempt" })); assert.equal(buffer.length, 5);
  applyAdapterEvent(buffer, progress(7, "other tool", { turnId: "another-turn", attemptId: "new-attempt" }, { toolCallId: "command-b" })); assert.equal(buffer.length, 6);
});

test("activity bounds retain newest accepted answer and disclose missing timeline and text", () => {
  const rows = Array.from({ length: 270 }, (_, i) => ({ kind: "message_delta", messageIndex: i, contentIndex: 0, text: `line-${i}` }));
  rows.push({ kind: "answer_snapshot", authoritative: true, text: "line-269", messageIndices: [269], status: "completed", executionEnded: true, phase: "final" });
  const bounded = project(rows);
  assert.equal(bounded.activity.length, 256); assert.equal(bounded.activityCoverage.omittedEntries, 14);
  assert.equal(bounded.activity.at(-1).text, "line-269"); assert.equal(bounded.finalText, "line-269");
  assert.equal(bounded.activityCoverage.complete, false);
  const full = "x".repeat(1048577);
  const oversized = project([{ kind: "message_delta", messageIndex: 1, contentIndex: 0, text: full },
    { kind: "answer_snapshot", authoritative: true, text: full, messageIndices: [1], status: "completed", executionEnded: true, phase: "final" }]);
  assert.equal(oversized.activity[0].text.length, 262144); assert.equal(oversized.activity[0].textTruncated, true);
  assert.equal(oversized.activityCoverage.truncatedTextChars, full.length - 262144);
  assert.equal(oversized.activityCoverage.answerTextOmitted, true); assert.equal(Object.hasOwn(oversized, "finalText"), false);
});

test("one batch read keeps ordered per-path statuses and counts successful files without implying all succeeded", () => {
  const files = [{ path: "a.txt", offset: 2 }, { path: "b.txt" }, { path: "c.txt" }, { path: "d.txt" }];
  const execution = project([
    { kind: "tool_start", toolCallId: "batch", name: "mh_read_files", detail: { files } },
    { kind: "tool_result", toolCallId: "batch", name: "mh_read_files", status: "failed", result: { isError: true,
      content: [{ type: "text", text: "mixed actual batch" }], details: { requested: 4, completed: 2, failed: 1, notStarted: 1,
        items: files.map((f, index) => ({ index, path: f.path, status: ["completed", "failed", "not_started", "completed"][index],
          ...(index === 0 ? { page: { totalLines: 10, nextOffset: 4 } } : {}) })) } } },
  ]);
  assert.equal(execution.items.length, 1); assert.equal(execution.items[0].type, "read");
  assert.deepEqual(execution.items[0].reads.map(r => [r.path, r.status]), [["a.txt", "completed"], ["b.txt", "failed"], ["c.txt", "not_started"], ["d.txt", "completed"]]);
  assert.deepEqual(execution.items[0].locations.map(l => l.path), files.map(f => f.path));
  assert.equal(execution.items[0].readBatch.completed, 2); assert.equal(execution.items[0].reads[0].page.nextOffset, 4);
  assert.equal(execution.counts.reads, 2); assert.equal(execution.counts.files, 0); assert.equal(execution.counts.tools, 1);
  assert.equal(execution.activity.length, 1); assert.equal(execution.activity[0].type, "tool");
});

test("unmapped authoritative answers do not relabel mismatched public text as final", () => {
  const execution = project([{ kind: "message_delta", messageIndex: 1, contentIndex: 0, text: "observed public text" },
    { kind: "answer_snapshot", authoritative: true, text: "different accepted answer", messageIndices: [1], status: "completed", executionEnded: true, phase: "final" }]);
  assert.equal(execution.finalText, "different accepted answer"); assert.deepEqual(execution.finalActivityIds, []);
  assert.equal(execution.activity[0].phase, "partial"); assert.equal(execution.activityCoverage.answerMappingComplete, false);
  assert.equal(execution.activityCoverage.complete, false);
});

test("late non-authoritative deltas cannot resurrect blocks removed by a terminal message snapshot", () => {
  const execution = project([
    { kind: "message_delta", messageIndex: 1, contentIndex: 0, text: "old text" },
    { kind: "thinking_delta", messageIndex: 1, contentIndex: 1, text: "old thought" },
    { kind: "message_snapshot", messageIndex: 1, blocks: [], text: "", authoritative: true, stopReason: "stop" },
    { kind: "thinking_message", messageIndex: 1, blocks: [], authoritative: true },
    { kind: "message_delta", messageIndex: 1, contentIndex: 0, text: "late text" },
    { kind: "thinking_delta", messageIndex: 1, contentIndex: 1, text: "late thought" },
    { kind: "answer_snapshot", authoritative: true, text: "", messageIndices: [], status: "completed", executionEnded: true, phase: "final" },
  ]);
  assert.equal(execution.finalText, ""); assert.deepEqual(execution.activity, []); assert.deepEqual(execution.thoughts, []);
});

test("a late duplicate tool start cannot reopen a terminal write or revoke its confirmed files", () => {
  const start = { kind: "tool_start", toolCallId: "write-once", name: "mh_write_file", detail: { path: "actual.txt" } };
  const execution = project([start,
    { kind: "tool_result", toolCallId: "write-once", name: "mh_write_file", status: "completed", result: { content: [{ type: "text", text: "Wrote actual.txt" }] } }, start]);
  assert.equal(execution.items[0].status, "done"); assert.equal(execution.items[0].files[0].changeState, "confirmed");
  assert.equal(execution.counts.files, 1); assert.equal(execution.activity[0].status, "done");
});

test("a snapshot-only assistant message uses its original typed content order while existing delta positions stay fixed", () => {
  const contentBlocks = [
    { type: "thought", contentIndex: 0, text: "thought zero" }, { type: "text", contentIndex: 1, text: "text one" },
    { type: "thought", contentIndex: 2, text: "thought two" }, { type: "text", contentIndex: 3, text: "text three" },
  ];
  const snapshot = { kind: "message_snapshot", messageIndex: 1, authoritative: true, text: "text onetext three", stopReason: "stop",
    blocks: contentBlocks.filter(b => b.type === "text").map(({contentIndex,text}) => ({contentIndex,text})), contentBlocks };
  const thoughts = { kind: "thinking_message", messageIndex: 1, authoritative: true,
    blocks: contentBlocks.filter(b => b.type === "thought").map(({contentIndex,text}) => ({contentIndex,text})) };
  const onlySnapshot = project([snapshot, thoughts]);
  assert.deepEqual(onlySnapshot.activity.map(r => r.text), contentBlocks.map(b => b.text));
  const hadDelta = project([{ kind: "message_delta", messageIndex: 1, contentIndex: 3, text: "text three" }, snapshot, thoughts]);
  assert.equal(hadDelta.activity[0].text, "text three");
  assert.deepEqual(hadDelta.activity.slice(1).map(r => r.text), contentBlocks.slice(0, 3).map(b => b.text));
});

test("snapshot-only old records without a unified content order retain legacy projection", () => {
  const execution = project([
    { kind: "message_snapshot", messageIndex: 1, authoritative: true, text: "old snapshot", blocks: [{ contentIndex: 1, text: "old snapshot" }] },
    { kind: "thinking_message", messageIndex: 1, authoritative: true, blocks: [{ contentIndex: 0, text: "old thought" }] },
  ]);
  assert.equal(Object.hasOwn(execution, "activity"), false);
  assert.equal(execution.thoughts[0].text, "old thought");
});
