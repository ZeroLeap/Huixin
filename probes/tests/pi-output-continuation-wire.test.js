"use strict";
// Pinned SDK, private temporary session/auth files and synthetic SSE only.
const {test} = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs/promises"), os = require("node:os"), path = require("node:path");
const {PiSdkAdapter, detectPiRuntime} = require("../adapters/pi-sdk");
const {resolvePiContext} = require("../../app/lib/pi-context-policy");
const runtimePath = path.resolve(__dirname, "../../runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
assert.equal(detectPiRuntime(runtimePath).compatible, true);
const APIS = ["openai-completions", "openai-responses", "anthropic-messages"];
function sse(api, model, text, stop = "stop", extra = {}) {
  let rows;
  if (api === "openai-completions") rows = [{id: "fixture", choices: [{index: 0, delta: {...(text ? {content: text} : {}), ...extra}, finish_reason: null}]},
    {id: "fixture", choices: [{index: 0, delta: {}, finish_reason: stop}], usage: {prompt_tokens: 2, completion_tokens: 3, total_tokens: 5}}];
  if (api === "openai-responses") {
    const item = {id: "msg", type: "message", role: "assistant", status: "completed", content: [{type: "output_text", text, annotations: []}]};
    rows = [{type: "response.created", response: {id: "r", status: "in_progress"}},
      {type: "response.output_item.added", output_index: 0, item: {...item, content: []}},
      {type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: "msg", delta: text},
      {type: "response.output_item.done", output_index: 0, item},
      {type: stop === "length" ? "response.incomplete" : "response.completed", response: {id: "r", status: stop === "length" ? "incomplete" : "completed", output: [item],
        ...(stop === "length" ? {incomplete_details: {reason: "max_output_tokens"}} : {}), usage: {input_tokens: 2, output_tokens: 3, total_tokens: 5}}}];
  }
  if (api === "anthropic-messages") rows = [{type: "message_start", message: {id: "msg", type: "message", role: "assistant", model, content: [], stop_reason: null, usage: {input_tokens: 2, output_tokens: 0}}},
    {type: "content_block_start", index: 0, content_block: {type: "text", text: ""}}, {type: "content_block_delta", index: 0, delta: {type: "text_delta", text}},
    {type: "content_block_stop", index: 0}, {type: "message_delta", delta: {stop_reason: stop === "length" ? "max_tokens" : "end_turn", stop_sequence: null}, usage: {output_tokens: 3}}, {type: "message_stop"}];
  return new Response(rows.map(row => `${api === "openai-completions" ? "" : `event: ${row.type}\n`}data: ${JSON.stringify(row)}\n\n`).join("") + (api === "openai-completions" ? "data: [DONE]\n\n" : ""), {headers: {"content-type": "text/event-stream"}});
}
async function fixture(t, config = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-output-continuation-")), project = path.join(root, "project"), sessions = path.join(root, "sessions");
  await fs.mkdir(project); await fs.mkdir(sessions);
  const api = config.api || APIS[0], model = {id: "synthetic-continuation", reasoning: {mode: "disabled"}, outputBudget: {mode: "explicit", maxTokens: 12345}};
  const source = {id: "fixture", revision: 1, api, baseUrl: "https://synthetic.invalid/v1", models: [model], apiKey: "synthetic-unused"};
  const snapshot = resolvePiContext(model, api, {autoCompactEnabled: config.compaction !== false}, source);
  if (config.legacy) {snapshot.version = 2; delete snapshot.outputContinuation; snapshot.requestOutputPolicy = {version: 1, api, modelId: model.id, mode: "explicit", maxTokens: 12345, basis: "source-model-explicit"};}
  const payloads = [], events = []; let approvals = 0;
  const adapter = new PiSdkAdapter({cwd: project, projectRoot: project, sessionRoot: sessions, runtimePath, modelSource: source, piContextSnapshot: snapshot,
    executionMode: config.write ? "project" : "read-only", onApproval: async () => {approvals++; return "allow_once";},
    onEvent: event => {events.push(event); config.onEvent?.(event, adapter);},
    recoveryTransport: {fetch: async (_url, init) => {const payload = JSON.parse(init.body); payloads.push(payload); return config.fetch(payloads.length, payload, adapter, init)
      || sse(api, model.id, "complete", "stop");}}});
  const tracked = [adapter];
  t.after(async () => {for (const current of tracked.reverse()) await current.close(); const absolute = await fs.realpath(root), temp = await fs.realpath(os.tmpdir()); assert.equal(path.dirname(absolute), temp); assert.ok(path.basename(absolute).startsWith("mh-output-continuation-")); await fs.rm(absolute, {recursive: true, force: true});});
  await adapter.start(); const {sessionId} = await adapter.sessionNew();
  return {adapter, sessionId, project, sessions, source, api, model, payloads, events, approvals: () => approvals, track: current => tracked.push(current)};
}
const run = (f, params = {}) => f.adapter.sessionPrompt({sessionId: f.sessionId, text: "ORIGINAL_SYNTHETIC_PROMPT_ONCE", ...params});
for (const api of APIS) test(`${api} length then stop uses one public custom control in the same native session`, async t => {
  const f = await fixture(t, {api, fetch: call => sse(api, "synthetic-continuation", call === 1 ? "first " : "second", call === 1 ? "length" : "stop")});
  const result = await run(f); assert.equal(result.status, "completed"); assert.equal(result.text, "first second");
  assert.equal(f.payloads.length, 2); assert.equal(result.outputContinuation.attempts, 1); assert.equal(result.outputContinuation.reason, "completed");
  assert.equal(f.adapter.session.autoCompactionEnabled, true); assert.equal(result.usage.output, 6);
  assert.equal(f.events.filter(event => event.params.normalized.kind === "turn_started").length, 1);
  assert.equal(f.events.filter(event => event.params.normalized.kind === "turn_completed").length, 1);
  const messages = f.adapter.session.messages, custom = messages.filter(message => message.role === "custom" && message.customType === "mh_output_continuation");
  assert.equal(custom.length, 1); assert.equal(custom[0].display, false); assert.equal(custom[0].details.origin, "mh");
  assert.equal(JSON.stringify(custom[0]).includes("ORIGINAL_SYNTHETIC_PROMPT_ONCE"), false);
  assert.equal(messages.filter(message => message.role === "user").length, 1);
});
for (const compaction of [true, false]) test(`three extra length attempts stop incomplete and restore original compaction ${compaction}`, async t => {
  const f = await fixture(t, {compaction, fetch: call => sse(APIS[0], "synthetic-continuation", `part${call} `, "length")});
  const result = await run(f); assert.equal(result.status, "failed"); assert.equal(result.errorCode, "PI_OUTPUT_TRUNCATED");
  assert.equal(result.text, "part1 part2 part3 part4 "); assert.equal(f.payloads.length, 4); assert.equal(result.outputContinuation.attempts, 3);
  assert.equal(result.outputContinuation.reason, "limit"); assert.equal(f.adapter.session.autoCompactionEnabled, compaction); assert.equal(result.usage.output, 12);
});
test("legacy v2 remains one request with no automatic custom message", async t => {
  const f = await fixture(t, {legacy: true, fetch: () => sse(APIS[0], "synthetic-continuation", "legacy", "length")});
  const result = await run(f); assert.equal(f.payloads.length, 1); assert.equal(result.outputContinuation.maxAttempts, 0); assert.equal(result.errorCode, "PI_OUTPUT_TRUNCATED");
});
for (const compaction of [true, false]) test(`a new manual prompt after exhausted length preserves old history and compaction ${compaction}`, async t => {
  const f = await fixture(t, {compaction, fetch: (call, _payload, adapter) => {
    if (call === 5) assert.equal(adapter.session.autoCompactionEnabled, compaction, "new user message restores policy before its first provider request");
    return sse(APIS[0], "synthetic-continuation", call <= 4 ? `old-part-${call} ` : "new answer", call <= 4 ? "length" : "stop");
  }});
  const first = await run(f); assert.equal(first.errorCode, "PI_OUTPUT_TRUNCATED"); assert.equal(f.payloads.length, 4);
  const oldLengthMessages = f.adapter.session.messages.filter(message => message.role === "assistant" && message.stopReason === "length");
  assert.equal(oldLengthMessages.length, 4); assert.equal(f.adapter.session.autoCompactionEnabled, compaction);
  const second = await f.adapter.sessionPrompt({sessionId: f.sessionId, text: "NEXT_SYNTHETIC_NEW_USER_PROMPT"});
  assert.equal(second.status, "completed"); assert.equal(second.text, "new answer"); assert.equal(f.payloads.length, 5);
  assert.equal(f.adapter.session.messages.filter(message => message.role === "assistant" && message.stopReason === "length").length, 4);
  assert.equal(f.adapter.session.messages.filter(message => message.role === "user").length, 2);
  assert.equal(f.adapter.session.autoCompactionEnabled, compaction);
  assert.equal(f.events.some(event => ["compaction_start", "auto_compaction_start"].includes(event.params.event?.type)), false);
});
test("a fresh adapter loading exact truncated history guards startup without changing the saved snapshot", async t => {
  const f = await fixture(t, {fetch: call => sse(APIS[0], "synthetic-continuation", `old-part-${call} `, "length")});
  const first = await run(f); assert.equal(first.errorCode, "PI_OUTPUT_TRUNCATED"); await f.adapter.close();
  const loaded = new PiSdkAdapter({cwd: f.project, projectRoot: f.project, sessionRoot: f.sessions, runtimePath, modelSource: f.source,
    recoveryTransport: {fetch: async (_url, init) => {f.payloads.push(JSON.parse(init.body)); return sse(APIS[0], f.model.id, "new answer", "stop");}}});
  f.track(loaded); await loaded.start(); await loaded.sessionLoad({sessionId: f.sessionId});
  assert.equal(loaded.options.piContextSnapshot.version, 3);
  const before = JSON.stringify(loaded.options.piContextSnapshot);
  const result = await loaded.sessionPrompt({sessionId: f.sessionId, text: "NEW_PROMPT_AFTER_EXACT_LOAD"});
  assert.equal(result.status, "completed"); assert.equal(f.payloads.length, 5);
  assert.equal(loaded.session.messages.filter(message => message.role === "assistant" && message.stopReason === "length").length, 4);
  assert.equal(loaded.session.autoCompactionEnabled, true); assert.equal(JSON.stringify(loaded.options.piContextSnapshot), before);
});
test("a new length after guarded startup still restores the original enabled policy after its own continuation", async t => {
  const f = await fixture(t, {fetch: call => sse(APIS[0], "synthetic-continuation", call <= 4 ? `old-part-${call} ` : call === 5 ? "new-part " : "new-end", call <= 5 ? "length" : "stop")});
  assert.equal((await run(f)).errorCode, "PI_OUTPUT_TRUNCATED");
  const next = await f.adapter.sessionPrompt({sessionId: f.sessionId, text: "NEW_SYNTHETIC_TRUNCATED_PROMPT"});
  assert.equal(next.status, "completed"); assert.equal(next.text, "new-part new-end"); assert.equal(f.payloads.length, 6);
  assert.equal(next.outputContinuation.attempts, 1); assert.equal(f.adapter.session.autoCompactionEnabled, true);
  assert.equal(f.adapter.session.messages.filter(message => message.role === "assistant" && message.stopReason === "length").length, 5);
});
for (const stop of ["length", "stop"]) test(`repeated continuation text with ${stop} cannot impersonate completion or duplicate display`, async t => {
  const f = await fixture(t, {fetch: call => sse(APIS[0], "synthetic-continuation", "same answer", call === 1 ? "length" : stop)});
  const result = await run(f); assert.equal(result.status, "failed"); assert.equal(result.errorCode, "PI_OUTPUT_TRUNCATED");
  assert.equal(result.text, "same answer"); assert.equal(f.payloads.length, 2); assert.equal(result.outputContinuation.reason, "no_progress");
});
for (const [first, next] of [["first answer", "first answer plus new ending"],
  ["This first section ends with a sufficiently long repeated tail", "a sufficiently long repeated tail plus a new ending"]]) test("replayed prefix or substantial suffix cannot become success merely by appending new words", async t => {
  const f = await fixture(t, {fetch: call => sse(APIS[0], "synthetic-continuation", call === 1 ? first : next, call === 1 ? "length" : "stop")});
  const result = await run(f); assert.equal(result.status, "failed"); assert.equal(result.outputContinuation.reason, "no_progress");
  assert.equal(result.text, first); assert.equal(f.payloads.length, 2);
});
test("thinking-only length never triggers a custom continuation", async t => {
  const f = await fixture(t, {fetch: () => sse(APIS[0], "synthetic-continuation", "", "length", {reasoning_content: "private synthetic thinking"})});
  const result = await run(f); assert.equal(result.status, "failed"); assert.equal(f.payloads.length, 1); assert.equal(result.outputContinuation.reason, "no_text");
});
test("length containing tool fragments cannot execute or trigger the SDK's natural next request", async t => {
  const f = await fixture(t, {write: true, fetch: () => sse(APIS[0], "synthetic-continuation", "partial", "length", {tool_calls: [{index: 0, id: "fragment", type: "function", function: {name: "mh_write_file", arguments: '{"path":"bad.txt","content":'}}]})});
  const result = await run(f); assert.equal(result.status, "failed"); assert.equal(result.errorCode, "PI_OUTPUT_TRUNCATED");
  assert.equal(f.payloads.length, 1); assert.equal(f.approvals(), 0); await assert.rejects(fs.access(path.join(f.project, "bad.txt")));
  assert.equal(result.outputContinuation.reason, "tool_call");
});
test("a missing tool settlement at the protocol boundary blocks output continuation", async t => {
  let injected = false;
  const f = await fixture(t, {fetch: () => sse(APIS[0], "synthetic-continuation", "partial", "length"), onEvent(event, adapter) {
    if (!injected && event.params.normalized.kind === "usage" && adapter.lastAssistant?.stopReason === "length") {
      injected = true; adapter._sdkEvent({type: "tool_execution_start", toolCallId: "synthetic-unsettled", toolName: "mh_write_file", args: {path: "never-written.txt"}});
    }
  }});
  const result = await run(f); assert.equal(injected, true); assert.equal(f.payloads.length, 1);
  assert.equal(result.status, "failed"); assert.equal(result.errorCode, "PI_OUTPUT_TRUNCATED"); assert.equal(result.outputContinuation.reason, "pending_tools");
  assert.equal(result.outputContinuation.attempts, 0); assert.equal(f.approvals(), 0);
  assert.equal(f.adapter.session.messages.some(message => message.role === "custom"), false);
});
test("completed write remains in native context and a continuation cannot repeat it", async t => {
  const f = await fixture(t, {write: true, fetch: call => call === 2 ? sse(APIS[0], "synthetic-continuation", "partial", "length")
    : sse(APIS[0], "synthetic-continuation", "", "tool_calls", {tool_calls: [{index: 0, id: `write-${call}`, type: "function", function: {name: "mh_write_file", arguments: JSON.stringify({path: "result.txt", content: call === 1 ? "written-once" : "must-not-write"})}}]})});
  const result = await run(f); assert.equal(result.status, "failed"); assert.equal(result.errorCode, "PI_OUTPUT_TRUNCATED");
  assert.equal(f.payloads.length, 3); assert.equal(f.approvals(), 1); assert.equal(await fs.readFile(path.join(f.project, "result.txt"), "utf8"), "written-once");
  assert.ok(f.payloads[2].messages.some(message => message.role === "tool"));
  assert.equal(result.outputContinuation.reason, "tool_call");
});
test("preexisting new input suppresses output continuation without skipping the original request", async t => {
  const f = await fixture(t, {fetch: () => sse(APIS[0], "synthetic-continuation", "partial", "length")});
  const result = await run(f, {suppressOutputContinuation: true}); assert.equal(f.payloads.length, 1); assert.equal(result.errorCode, "PI_OUTPUT_TRUNCATED");
  assert.equal(result.outputContinuation.reason, "new_input");
});
for (const action of ["new_input", "cancel"]) test(`synchronous ${action} from continuation announcement wins before any extra request`, async t => {
  let pending;
  const f = await fixture(t, {fetch: () => sse(APIS[0], "synthetic-continuation", "partial", "length"), onEvent(event, adapter) {
    if (event.params.normalized.kind === "output_continuation" && event.params.normalized.outputContinuation.active) {
      if (action === "new_input") adapter.stopOutputContinuation("new_input");
      else pending = adapter.sessionCancel(adapter.sessionId);
    }
  }});
  const result = await run(f); await pending;
  assert.equal(f.payloads.length, 1); assert.equal(result.outputContinuation.attempts, 0);
  assert.equal(result.outputContinuation.reason, action === "cancel" ? "cancelled" : "new_input");
  assert.equal(result.status, action === "cancel" ? "interrupted" : "failed");
  assert.equal(f.adapter.session.autoCompactionEnabled, true);
});
test("new input after length event but before custom scheduling aborts the old native boundary", async t => {
  let steered, stopped = false;
  const f = await fixture(t, {fetch: () => sse(APIS[0], "synthetic-continuation", "partial", "length"), onEvent(event, adapter) {
    if (!stopped && event.params.normalized.kind === "usage" && adapter.lastAssistant?.stopReason === "length") {
      stopped = true; steered = assert.rejects(adapter.turnSteer({sessionId: adapter.sessionId, text: "NEW_SYNTHETIC_INPUT"}), {code: "PI_OUTPUT_CONTINUATION_NEW_INPUT"});
    }
  }});
  const result = await run(f); await steered;
  assert.equal(stopped, true); assert.equal(f.payloads.length, 1); assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "PI_OUTPUT_TRUNCATED"); assert.equal(result.outputContinuation.reason, "new_input");
  assert.equal(f.adapter.session.messages.some(message => message.role === "user" && JSON.stringify(message.content).includes("NEW_SYNTHETIC_INPUT")), false);
});
test("continuation HTTP2 disconnect preserves known aggregate usage and marks incomplete usage", async t => {
  const f = await fixture(t, {fetch: call => {
    if (call === 1) return sse(APIS[0], "synthetic-continuation", "first ", "length");
    let sent = false;
    return new Response(new ReadableStream({pull(controller) {
      if (!sent) {sent = true; controller.enqueue(new TextEncoder().encode('data: {"id":"fixture","choices":[{"index":0,"delta":{"content":"partial second"},"finish_reason":null}]}\n\n'));}
      else controller.error(new Error("synthetic HTTP/2 stream disconnected"));
    }}), {headers: {"content-type": "text/event-stream"}});
  }});
  const result = await run(f); assert.equal(result.status, "failed"); assert.equal(result.stopReason, "error");
  assert.equal(f.payloads.length, 2); assert.equal(result.text, "first partial second");
  assert.equal(result.usage.output, 3); assert.equal(result.usageComplete, false); assert.equal(result.outputContinuation.reason, "error");
  assert.equal(result.errorInfo.category, "transport"); assert.equal(f.adapter.session.autoCompactionEnabled, true);
});
for (const action of ["new_input", "cancel"]) test(`active continuation ${action} aborts its native stream and retains partial text`, async t => {
  let entered; const streaming = new Promise(resolve => {entered = resolve;});
  const f = await fixture(t, {fetch: (call, _payload, _adapter, init) => {
    if (call === 1) return sse(APIS[0], "synthetic-continuation", "first ", "length");
    let sent = false, controller;
    const stream = new ReadableStream({start(value) {controller = value;}, pull(value) {
      if (!sent) {sent = true; value.enqueue(new TextEncoder().encode('data: {"id":"fixture","choices":[{"index":0,"delta":{"content":"partial second"},"finish_reason":null}]}\n\n'));}
      else {entered(); return new Promise(() => {});}
    }});
    init.signal.addEventListener("abort", () => controller.error(Object.assign(new Error("synthetic stream aborted"), {name: "AbortError"})), {once: true});
    return new Response(stream, {headers: {"content-type": "text/event-stream"}});
  }});
  const pending = run(f); await streaming;
  for (let index = 0; index < 100 && !f.adapter._segmentText.includes("partial second"); index++) await Promise.resolve();
  assert.ok(f.adapter._segmentText.includes("partial second"), "cancel only after the SDK delivered the partial delta");
  if (action === "cancel") await f.adapter.sessionCancel(f.sessionId); else f.adapter.stopOutputContinuation("new_input");
  const result = await pending; assert.equal(f.payloads.length, 2);
  assert.equal(result.status, action === "cancel" ? "interrupted" : "failed");
  assert.equal(result.text, "first partial second"); assert.equal(result.outputContinuation.reason, action === "cancel" ? "cancelled" : "new_input");
  if (action !== "cancel") assert.equal(result.errorCode, "PI_OUTPUT_TRUNCATED");
  assert.equal(result.usageComplete, false); assert.equal(f.adapter.session.autoCompactionEnabled, true);
});
for (const failure of ["content_filter", 401, 403, 429, 503]) test(`${failure} failure never becomes an output continuation`, async t => {
  const f = await fixture(t, {fetch: () => typeof failure === "string" ? sse(APIS[0], "synthetic-continuation", "", failure)
    : new Response("synthetic rejected", {status: failure, headers: {"retry-after": "3600", "x-should-retry": "false"}})});
  const result = await run(f); assert.equal(result.status, "failed"); assert.equal(f.payloads.length, 1);
  assert.equal(result.outputContinuation.attempts, 0); assert.equal(result.outputContinuation.reason, "error");
});
test("concurrent native sessions keep continuation counters, text and compaction switches isolated", async t => {
  const a = await fixture(t, {fetch: call => sse(APIS[0], "synthetic-continuation", call === 1 ? "A-first " : "A-second", call === 1 ? "length" : "stop")});
  const b = await fixture(t, {compaction: false, fetch: () => sse(APIS[0], "synthetic-continuation", "B-stop", "stop")});
  const [left, right] = await Promise.all([run(a), run(b)]);
  assert.equal(left.text, "A-first A-second"); assert.equal(right.text, "B-stop");
  assert.equal(left.outputContinuation.attempts, 1); assert.equal(right.outputContinuation.attempts, 0);
  assert.equal(a.adapter.session.autoCompactionEnabled, true); assert.equal(b.adapter.session.autoCompactionEnabled, false);
});
