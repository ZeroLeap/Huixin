"use strict";
// Actual adapter event normalization, synthetic public SDK events only.
// No SDK import, file access, command execution, credentials or network.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { PiSdkAdapter } = require("../adapters/pi-sdk");
const { textFromEvents, executionFromEvents } = require("../../app/lib/turn-view");
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 };
function fixture() {
  const received = [], adapter = new PiSdkAdapter({ onEvent: event => received.push(event) });
  adapter.sessionId = "synthetic-native"; adapter.turnId = "synthetic-turn"; adapter._activeTools = new Set();
  return { adapter, received, emit: event => adapter._sdkEvent(event), normalized: () => received.map(event => event.params.normalized) };
}
const start = { type: "message_start", message: { role: "assistant", content: [] } };
const delta = (type, contentIndex, text) => ({ type: "message_update", assistantMessageEvent: { type, contentIndex, delta: text } });
const end = (content, stopReason = "stop") => ({ type: "message_end", message: { role: "assistant", content, stopReason, usage } });

test("intermediate public text and provided thinking arrive before tools without waiting for the final answer", () => {
  const f = fixture(); f.emit(start);
  f.emit(delta("thinking_delta", 0, "Provided public summary one."));
  f.emit(delta("text_delta", 1, "Checking the project."));
  assert.equal(f.normalized().find(event => event.kind === "thinking_delta").text, "Provided public summary one.");
  assert.equal(textFromEvents("pi", f.received, { sessionId: f.adapter.sessionId, turnId: f.adapter.turnId }, "pi-sdk"), "Checking the project.");
  f.emit(end([{ type: "thinking", thinking: "Provided public summary one." }, { type: "text", text: "Checking the project." }, { type: "toolCall", id: "read", name: "mh_read_file", arguments: { path: "synthetic.txt" } }], "toolUse"));
  f.emit({ type: "tool_execution_start", toolCallId: "read", toolName: "mh_read_file", args: { path: "synthetic.txt" } });
  f.emit({ type: "tool_execution_end", toolCallId: "read", toolName: "mh_read_file", result: { content: [{ type: "text", text: "synthetic file" }] }, isError: false });
  f.emit(start); f.emit(delta("text_delta", 0, "The file is present; checking the next step."));
  assert.match(textFromEvents("pi", f.received, { sessionId: f.adapter.sessionId, turnId: f.adapter.turnId }, "pi-sdk"), /Checking the project\..*The file is present/);
  f.emit(end([]));
  assert.equal(f.adapter._text, "", "an empty final cannot become an earlier commentary answer");
  assert.equal(textFromEvents("pi", f.received, { sessionId: f.adapter.sessionId, turnId: f.adapter.turnId }, "pi-sdk"), "Checking the project.");
});

test("indexed text snapshots preserve original interleaved block positions and monotonic arrival order", () => {
  const f = fixture(); f.emit(start); f.emit(delta("text_delta", 1, "First public update."));
  f.emit(delta("thinking_delta", 2, "Provided summary.")); f.emit(delta("text_delta", 3, "Second public update."));
  f.emit(end([{ type: "toolCall", id: "declared-tool" }, { type: "text", text: "First corrected update." },
    { type: "thinking", thinking: "Provided final summary." }, { type: "text", text: "Second public update." }]));
  const events = f.normalized(), textDeltas = events.filter(event => event.kind === "message_delta"), snapshot = events.find(event => event.kind === "message_snapshot");
  assert.deepEqual(textDeltas.map(event => event.contentIndex), [1, 3]);
  assert.deepEqual(snapshot.blocks, [{ contentIndex: 1, text: "First corrected update." }, { contentIndex: 3, text: "Second public update." }]);
  assert.equal(snapshot.text, "First corrected update.Second public update.");
  assert.ok(events.every((event, index) => Number.isSafeInteger(event.sequence) && event.sequence > (events[index - 1]?.sequence || 0)));
});

test("a final thinking snapshot explicitly enumerates removed blocks, including a wholly empty message", () => {
  const f = fixture(); f.emit(start); f.emit(delta("thinking_delta", 0, "Superseded provided summary."));
  f.emit(delta("thinking_delta", 2, "Another superseded summary."));
  f.emit(end([{ type: "text", text: "Public answer." }, { type: "thinking", thinking: "Only this provided summary survives." }]));
  f.emit(start); f.emit(delta("thinking_delta", 0, "Removed by this message's final snapshot.")); f.emit(end([]));
  const snapshots = f.normalized().filter(event => event.kind === "thinking_message");
  assert.equal(snapshots.length, 2); assert.equal(snapshots[1].authoritative, true);
  assert.deepEqual(snapshots[1].blocks, []); assert.deepEqual(snapshots[1].thoughts, []);
  assert.deepEqual(snapshots[0].blocks, [{ contentIndex: 1, text: "Only this provided summary survives." }]);
});

test("real SDK tool partials become bounded running snapshots without args, private details or false completion", () => {
  const f = fixture(); f.adapter.source = { apiKey: "SYNTHETIC_PRIVATE_KEY" };
  f.emit({ type: "tool_execution_start", toolCallId: "command", toolName: "mh_run_command", args: { command: "synthetic" } });
  f.emit({ type: "tool_execution_update", toolCallId: "command", toolName: "mh_run_command", args: { private: "DO_NOT_COPY_ARGS" }, partialResult: {
    content: [{ type: "text", text: "SYNTHETIC_PRIVATE_KEY\n" + "Actual emitted output\n".repeat(3000) }, { type: "image", data: "DO_NOT_COPY_IMAGE" }],
    details: { authorization: "DO_NOT_COPY_HEADER", private: "DO_NOT_COPY_DETAILS", executionEnded: true, exitCode: 0 } } });
  const update = f.normalized().find(event => event.kind === "tool_progress");
  assert.ok(update); assert.equal(update.status, "running"); assert.equal(update.executionEnded, false); assert.equal(update.outputMode, "snapshot");
  assert.equal(update.toolCallId, "command"); assert.ok(update.output.length <= 32768); assert.equal(update.outputTruncated, true);
  assert.match(update.output, /Actual emitted output/); assert.doesNotMatch(JSON.stringify(update), /SYNTHETIC_PRIVATE_KEY|DO_NOT_COPY|exitCode|authorization/);
  assert.equal(f.adapter._activeTools.has("command"), true);
  f.emit({ type: "tool_execution_end", toolCallId: "command", toolName: "mh_run_command", result: { content: [{ type: "text", text: "FINAL_REAL_RESULT" }] }, isError: true });
  assert.equal(f.normalized().at(-1).kind, "tool_result"); assert.equal(f.normalized().at(-1).status, "failed");
  f.emit({ type: "tool_execution_update", toolCallId: "command", toolName: "mh_run_command", partialResult: { content: [{ type: "text", text: "LATE_PARTIAL_MUST_NOT_REOPEN" }] } });
  assert.equal(f.normalized().filter(event => event.kind === "tool_progress").length, 1);
});

test("long authoritative text block snapshots keep the exact public output under the existing secret redaction", () => {
  const f = fixture(), text = "SYNTHETIC_LONG_PUBLIC_TEXT".repeat(4000); f.emit(start); f.emit(end([{ type: "text", text }]));
  const snapshot = f.normalized().find(event => event.kind === "message_snapshot");
  assert.equal(snapshot.text, text); assert.deepEqual(snapshot.blocks, [{ contentIndex: 0, text }]);
});

test("terminal answer selection excludes opening commentary and marks empty, cancelled and unconfirmed results honestly", () => {
  const f = fixture(); f.emit(start); f.emit(end([{ type: "text", text: "Opening intention only." }], "toolUse"));
  f.emit(start); f.emit(end([{ type: "text", text: "Actual final answer." }]));
  f.adapter._emitAnswerSnapshot("completed", true, "stop");
  const selected = f.normalized().at(-1); assert.equal(selected.text, "Actual final answer."); assert.deepEqual(selected.messageIndices, [2]); assert.equal(selected.phase, "final");
  f.adapter._emitAnswerSnapshot("completed", false, "stop"); assert.equal(f.normalized().at(-1).phase, "partial");
  f.adapter._emitAnswerSnapshot("interrupted", true, "aborted"); assert.equal(f.normalized().at(-1).phase, "partial");
  f.emit(start); f.emit(end([])); f.adapter._emitAnswerSnapshot("completed", true, "stop");
  assert.equal(f.normalized().at(-1).text, ""); assert.deepEqual(f.normalized().at(-1).messageIndices, []);
});

test("snapshot-only adapter output retains original mixed thought/text order through the actual activity projection", () => {
  const f = fixture(); f.emit(start); f.emit(end([
    { type: "thinking", thinking: "Provided first summary." }, { type: "text", text: "First public paragraph." },
    { type: "thinking", thinking: "Provided second summary." }, { type: "text", text: "Second public paragraph." },
    { type: "image", data: "PRIVATE_IMAGE_MUST_NOT_ENTER_EVENT" },
    { type: "toolCall", id: "private-call", arguments: { private: "PRIVATE_TOOL_ARGS_MUST_NOT_ENTER_EVENT" } },
  ]));
  const snapshot = f.normalized().find(event => event.kind === "message_snapshot");
  assert.deepEqual(snapshot.contentBlocks, [
    { type: "thought", contentIndex: 0, text: "Provided first summary." }, { type: "text", contentIndex: 1, text: "First public paragraph." },
    { type: "thought", contentIndex: 2, text: "Provided second summary." }, { type: "text", contentIndex: 3, text: "Second public paragraph." },
  ]);
  const execution = executionFromEvents("pi", f.received, { sessionId: f.adapter.sessionId, turnId: f.adapter.turnId }, "pi-sdk");
  assert.ok(Array.isArray(execution.activity));
  assert.deepEqual(execution.activity.map(row => [row.type, row.contentIndex]), [["thought", 0], ["text", 1], ["thought", 2], ["text", 3]]);
  assert.doesNotMatch(JSON.stringify(f.normalized()), /PRIVATE_IMAGE_MUST_NOT_ENTER_EVENT|PRIVATE_TOOL_ARGS_MUST_NOT_ENTER_EVENT/);
});

test("snapshot-only typed public text stays complete beyond 64KiB while thoughts keep their existing bound and all exact keys stay redacted", () => {
  const f = fixture(), key = "SYNTHETIC_TYPED_PRIVATE_KEY";
  f.adapter.source = { apiKey: key };
  const text = "PUBLIC_TYPED_BODY_".repeat(5000) + key + "_PUBLIC_END";
  const expected = text.replace(key, "[redacted]");
  f.emit(start); f.emit(end([{ type: "thinking", thinking: "T".repeat(70000), signature: "PRIVATE_SIGNATURE" }, { type: "text", text }]));
  const snapshot = f.normalized().find(event => event.kind === "message_snapshot");
  assert.ok(Array.isArray(snapshot.contentBlocks)); assert.equal(snapshot.contentBlocks[1].text.length, expected.length);
  assert.equal(snapshot.contentBlocks[1].text, expected); assert.equal(snapshot.blocks[0].text, expected); assert.equal(snapshot.text, expected);
  assert.equal(snapshot.contentBlocks[0].text.length, 65536);
  const execution = executionFromEvents("pi", f.received, { sessionId: f.adapter.sessionId, turnId: f.adapter.turnId }, "pi-sdk");
  assert.equal(execution.activity.find(row => row.type === "text").text, expected);
  assert.doesNotMatch(JSON.stringify(f.normalized()), /SYNTHETIC_TYPED_PRIVATE_KEY|PRIVATE_SIGNATURE/);
});
