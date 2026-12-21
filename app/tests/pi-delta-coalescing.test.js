"use strict";
// Pure host projection fixtures. No SDK runtime, CLI, auth, network or user data.
const { test } = require("node:test"), assert = require("node:assert/strict");
const { performance } = require("node:perf_hooks");
const { applyAdapterEvent, textFromEvents, executionFromEvents } = require("../lib/turn-view");
const scope = { sessionId: "synthetic-native", turnId: "synthetic-turn" };
const note = (normalized, params = {}) => ({ type: "notification", method: "pi/event", params: { ...scope, ...params, normalized } });
const delta = (sequence, text, extra = {}, params = {}) => note({ kind: "message_delta", messageIndex: 1, contentIndex: 0, sequence, text, ...extra }, params);
const text = rows => textFromEvents("pi", rows, scope, "pi-sdk");
const execution = rows => executionFromEvents("pi", rows, scope, "pi-sdk");
const project = rows => ({ text: text(rows), execution: execution(rows) });
function compact(rows) { const buf = []; for (const event of rows) applyAdapterEvent(buf, event); return buf; }
function frozen(event) { Object.freeze(event.params.normalized); Object.freeze(event.params); return Object.freeze(event); }

for (const kind of ["message_delta", "thinking_delta"]) for (const count of [1000, 10000]) test(`${count} adjacent ${kind} fragments keep one buffer row, first position and exact UTF16 projection`, t => {
 const chunks = ["A", "\ud83d", "\ude42", "中", "\r", "\n", "e", "\u0301"];
 const raw = Array.from({ length: count }, (_, i) => frozen(delta(i + 1, chunks[i % chunks.length], { kind }))), buf = [];
 let work = 0; const started = performance.now();
 for (const event of raw) { applyAdapterEvent(buf, event); work += buf.length; }
 const elapsed = performance.now() - started;
 assert.equal(buf.length, 1); assert.equal(buf[0].params.normalized.sequence, 1);
 assert.equal(buf[0].params.normalized.coalescedThroughSequence, count);
 assert.equal(buf[0].params.normalized.text, raw.map(r => r.params.normalized.text).join(""));
 assert.deepEqual(project(buf), project(raw)); assert.equal(work, count);
 assert.equal(raw[0].params.normalized.text, "A"); assert.notEqual(buf[0], raw[0]);
 t.diagnostic(JSON.stringify({ kind, fragments: count, rows: buf.length, projectedEventVisits: work, uncoalescedEventVisits: count * (count + 1) / 2, bufferMs: +elapsed.toFixed(3) }));
});

test("first word is synchronously visible and combining does not mutate shared adapter events", () => {
 const raw = [frozen(delta(1, "First")), frozen(delta(2, " word"))], buf = [];
 const original = structuredClone(raw);
 assert.equal(applyAdapterEvent(buf, raw[0]), buf); assert.equal(buf[0], raw[0]); assert.equal(text(buf), "First");
 const firstExecution = execution(buf); assert.equal(firstExecution.activity[0].text, "First");
 applyAdapterEvent(buf, raw[1]); assert.equal(text(buf), "First word"); assert.equal(text(raw), "First word");
 assert.equal(buf[0].params.normalized.sequence, firstExecution.activity[0].sequence);
 assert.equal(raw[0].params.normalized.text, "First"); assert.equal(raw[1].params.normalized.text, " word");
 assert.deepEqual(raw, original);
});

test("actual SDK normalizer history remains unchanged when its shared callback records are coalesced", () => {
 const { PiSdkAdapter } = require("../../probes/adapters/pi-sdk"), buf = [];
 const adapter = new PiSdkAdapter({ onEvent: event => applyAdapterEvent(buf, event) });
 adapter.sessionId = scope.sessionId; adapter.turnId = scope.turnId;
 adapter._sdkEvent({ type: "message_start", message: { role: "assistant", content: [] } });
 for (const piece of ["First", " word", "\ud83d", "\ude42"]) adapter._sdkEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: piece } });
 assert.deepEqual(adapter.events.filter(event => event.params.normalized.kind === "message_delta").map(event => event.params.normalized.text), ["First", " word", "\ud83d", "\ude42"]);
 assert.equal(buf.length, 2); assert.equal(buf[0], adapter.events[0]); assert.deepEqual(project(buf), project(adapter.events)); assert.equal(text(buf), "First word🙂");
});

test("blocks, kinds and explicit identity mismatches always remain separate", () => {
 const cases = [delta(2, "B", { messageIndex: 2 }), delta(2, "B", { contentIndex: 1 }), delta(2, "B", { kind: "thinking_delta" }),
  ...["sessionId", "turnId", "ownerSessionId", "taskId", "attemptId", "attempt", "nativeId", "nativeSessionId", "requestId", "jobId"].map(key => delta(2, "B", {}, { [key]: "foreign" })),
  ...["sessionId", "turnId", "ownerSessionId", "taskId", "attemptId", "attempt", "nativeId", "nativeSessionId", "requestId", "jobId"].map(key => delta(2, "B", { [key]: "foreign" })),
 ];
 for (const other of cases) { const rows = [delta(1, "A"), other], buf = compact(rows); assert.equal(buf.length, 2); assert.deepEqual(project(buf), project(rows)); }
 const rows = [delta(1, "A"), delta(2, "B", { contentIndex: 1 }), delta(3, "C")];
 assert.equal(compact(rows).length, 3); assert.deepEqual(project(compact(rows)), project(rows));
});

test("snapshot, tool, usage, cache, recovery, terminal and server-request boundaries are never merged across", () => {
 const boundaries = [
  note({ kind: "message_snapshot", sequence: 2, messageIndex: 1, authoritative: true, text: "authoritative", blocks: [{ contentIndex: 0, text: "authoritative" }] }),
  note({ kind: "thinking_end", sequence: 2, messageIndex: 1, contentIndex: 0, text: "provided" }),
  ...["tool_start", "tool_progress", "tool_result", "usage", "request_observation", "cache_observation", "requestObservation", "recovery", "turn_started", "turn_completed", "answer_snapshot", "unknown_identity"].map(kind => note({ kind, sequence: 2 })),
  { type: "server_request", method: "fs/read_text_file", params: { ...scope, path: "synthetic-only" } },
 ];
 for (const boundary of boundaries) { const rows = [delta(1, "A"), boundary, delta(3, "B")], buf = compact(rows); assert.equal(buf.length, 3); assert.equal(buf[1], boundary); assert.deepEqual(project(buf), project(rows)); }
});

test("legacy missing identities, unknown block indexes and side-effect metadata are preserved verbatim", () => {
 const invalid = [delta(1, "A", { messageIndex: undefined }), delta(1, "A", { contentIndex: undefined }), delta(1, "A", { contentIndex: -1 }), delta(1, "A", { sequence: undefined }),
  delta(1, "A", {}, { sessionId: undefined }), delta(1, "A", {}, { turnId: "" }), delta(1, "A", { usage: { input: 1 } }),
  delta(1, "A", { requestObservation: { requestId: "synthetic" } }), delta(1, "A", { authoritative: true }), delta(1, "A", {}, { sideEffects: true }),
  { ...delta(1, "A"), sideEffects: true },
 ];
 for (const first of invalid) { const second = structuredClone(first); second.params.normalized.sequence = 2; const rows = [first, second], buf = compact(rows); assert.equal(buf.length, 2); assert.deepEqual(buf, rows); assert.deepEqual(project(buf), project(rows)); }
 const empty = compact([delta(1, ""), delta(2, "")]); assert.deepEqual(project(empty), project([delta(1, ""), delta(2, "")]));
});

test("sequence intervals reject malformed ends and preserve the original first position", () => {
 for (const end of [Infinity, NaN, -1, Number.MAX_SAFE_INTEGER + 1, 0]) {
  const rows = [delta(1, "A", { coalescedThroughSequence: end }), delta(2, "B")], buf = compact(rows); assert.equal(buf.length, 2); assert.equal(Object.hasOwn(execution(buf), "activity"), false);
 }
 const tool = note({ kind: "tool_start", sequence: 1, toolCallId: "boundary", name: "mh_read_file", detail: { path: "synthetic.txt" } });
 const rows = [tool, delta(2, "A"), delta(3, "B")], buf = compact(rows); assert.equal(buf[0], tool); assert.equal(buf[1].params.normalized.sequence, 2); assert.equal(buf[1].params.normalized.coalescedThroughSequence, 3); assert.deepEqual(project(buf), project(rows));
});

test("unknown nested SDK trace metadata and side effects are never consumed by coalescing", () => {
 const trace = { type: "message_update", assistantMessageEvent: { type: "text_delta" } };
 for (const extra of [
  { type: "custom", sideEffects: true },
  { ...trace, sideEffects: true },
  Object.assign(Object.create({ type: "message_update" }), { assistantMessageEvent: trace.assistantMessageEvent, sideEffects: true }),
  { type: "message_update", assistantMessageEvent: { type: "text_delta", requestObservation: { requestId: "synthetic" } } },
  null,
 ]) {
  const first = delta(1, "A", {}, { event: trace }), second = delta(2, "B", {}, { event: extra }), rows = [first, second], buf = compact(rows);
  assert.equal(buf.length, 2); assert.equal(buf[1], second); assert.deepEqual(project(buf), project(rows));
 }
});

test("only equal exact SDK trace categories coalesce, including an explicitly absent trace", () => {
 const trace = { type: "message_update", assistantMessageEvent: { type: "text_delta" } };
 for (const rows of [
  [delta(1, "A"), delta(2, "B", {}, { event: trace })],
  [delta(1, "A", {}, { event: trace }), delta(2, "B")],
  [delta(1, "A", {}, { event: trace }), delta(2, "B", {}, { event: { type: "message_update", assistantMessageEvent: { type: "thinking_delta" } } })],
 ]) { assert.equal(compact(rows).length, 2); }
 const rows = [delta(1, "A", {}, { event: trace }), delta(2, "B", {}, { event: structuredClone(trace) })], original = structuredClone(rows), buf = compact(rows);
 assert.equal(buf.length, 1); assert.equal(text(buf), "AB"); assert.deepEqual(rows, original);
});

test("late authoritative snapshots and foreign scopes project exactly like the unmodified stream", () => {
 const rows = [delta(1, "old"), delta(2, " text"), delta(3, "foreign", {}, { sessionId: "foreign-native" }), delta(4, " tail"), delta(5, "!"),
  note({ kind: "message_snapshot", sequence: 6, messageIndex: 1, authoritative: true, text: "", blocks: [] }),
  delta(7, "late"), delta(8, " ignored activity"), note({ kind: "answer_snapshot", sequence: 9, authoritative: true, text: "", messageIndices: [], phase: "final", status: "completed", executionEnded: true })];
 const raw = [], buf = []; for (const event of rows) { raw.push(event); applyAdapterEvent(buf, event); assert.deepEqual(project(buf), project(raw)); }
 assert.equal(execution(buf).finalText, ""); assert.deepEqual(execution(buf).activity, []);
});

test("duplicate or reversed sequence after a coalesced run cannot hide the original chronology fallback", () => {
 for (const sequence of [0, 1, 2, 3]) for (const boundary of [[], [delta(4, "foreign", {}, { sessionId: "foreign-native" })]]) {
  const rows = [delta(1, "A"), delta(2, "B"), delta(3, "C"), ...boundary, delta(sequence, "duplicate")], buf = compact(rows);
  assert.deepEqual(project(buf), project(rows)); assert.equal(Object.hasOwn(execution(buf), "activity"), false);
 }
 const rows = [delta(1, "A"), delta(2, "B"), delta(3, "C"), note({ kind: "thinking_delta", sequence: 2, messageIndex: 1, contentIndex: 1, text: "out of order" })];
 assert.deepEqual(project(compact(rows)), project(rows));
});

// Opt-in timing repeats the real projection on every callback. Assertions are
// deterministic; no pass/fail threshold depends on wall time or model TPS.
test("repeatable host projection microbenchmark reports time without asserting TPS", t => {
 if (process.env.MH_PI_DELTA_BENCHMARK !== "1") { t.diagnostic("Full callback benchmark: set MH_PI_DELTA_BENCHMARK=1; regular tests assert 1000/10000 deterministic event visits."); return; }
 for (const count of [1000, 10000]) {
  const raw = Array.from({ length: count }, (_, i) => delta(i + 1, "x"));
  const run = coalesce => { const rows = []; let visits = 0, result; const start = performance.now();
   for (const event of raw) { coalesce ? applyAdapterEvent(rows, event) : rows.push(event); visits += rows.length; result = project(rows); }
   return { ms: +(performance.now() - start).toFixed(3), visits, result }; };
  const before = run(false), after = run(true); assert.deepEqual(after.result, before.result);
  t.diagnostic(JSON.stringify({ fragments: count, baselineHostMs: before.ms, coalescedHostMs: after.ms, baselineEventVisits: before.visits, coalescedEventVisits: after.visits, actualModelTps: "unmeasured" }));
 }
});
