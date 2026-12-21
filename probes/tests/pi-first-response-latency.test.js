"use strict";
// Controllable monotonic clock and in-memory provider stream only. No model,
// native process, real configuration/history/credential or network access.
const { test } = require("node:test"), assert = require("node:assert/strict");
const { createPiCacheObservation } = require("../lib/pi-cache-observation");
const encoder = new TextEncoder();
const frame = value => encoder.encode(`data: ${JSON.stringify(value)}\n\n`);
const body = JSON.stringify({ model: "synthetic-latency-model", messages: [{ role: "user", content: "SYNTHETIC_PRIVATE_PROMPT" }] });
const identity = { sourceId: "synthetic-source", revision: 1, api: "openai-completions", provider: "synthetic-provider",
  model: "synthetic-latency-model", ownerSessionId: "synthetic-owner" };

test("first public text latency is published while the provider body remains open, independently of earlier reasoning and later tools", async () => {
  let now = 10000, controller;
  const seen = [], observer = createPiCacheObservation({ identity, now: () => now, onObservation: row => seen.push(row),
    getContext: () => ({ nativeSessionId: "synthetic-native", cacheNamespace: "synthetic-cache", turnId: "synthetic-turn" }) });
  const observedFetch = observer.wrapFetch(async () => {
    now = 10200;
    return new Response(new ReadableStream({ start(value) { controller = value; } }), { headers: { "content-type": "text/event-stream" } });
  });
  const response = await observedFetch("https://synthetic.invalid", { body }), reader = response.body.getReader();
  try {
    let read = reader.read(); now = 10500;
    controller.enqueue(frame({ choices: [{ index: 0, delta: { reasoning_content: "SYNTHETIC_PRIVATE_REASONING" }, finish_reason: null }] }));
    await read;
    assert.equal(observer.snapshot().at(-1).usage.ttft.clientFirstTextMs, null, "reasoning is not a first public text token");
    read = reader.read(); now = 11000;
    controller.enqueue(frame({ choices: [{ index: 0, delta: { content: "Public progress." }, finish_reason: null }] }));
    await read;
    assert.equal(seen.at(-1).usage.ttft.clientFirstTextMs, 1000, "a live first-text milestone must not wait for the terminal usage frame");
    assert.equal(observer.snapshot().at(-1).bodyState, "reading");
    now = 50000; // Later tools/turn execution must never redefine this request's TTFT.
    assert.equal(observer.snapshot().at(-1).usage.ttft.clientFirstTextMs, 1000);
    assert.doesNotMatch(JSON.stringify(seen), /SYNTHETIC_PRIVATE_PROMPT|SYNTHETIC_PRIVATE_REASONING|Public progress\./);
  } finally { await reader.cancel(); observer.close(); }
});

test("request first-text clock begins at actual fetch rather than local payload diagnostic preparation", async () => {
  let now = 10000, actualFetchAt;
  const observer = createPiCacheObservation({ identity, now: () => now });
  const init = {};
  Object.defineProperty(init, "body", { get() { now = 10100; return body; } });
  const observedFetch = observer.wrapFetch(async () => {
    actualFetchAt = now;
    return new Response(new ReadableStream({ pull(controller) {
      now = 10200;
      controller.enqueue(frame({ choices: [{ index: 0, delta: { content: "Synthetic first text." }, finish_reason: "stop" }] })); controller.close();
    } }), { headers: { "content-type": "text/event-stream" } });
  });
  try {
    await (await observedFetch("https://synthetic.invalid", init)).text();
    assert.equal(actualFetchAt, 10100);
    assert.equal(observer.snapshot().at(-1).usage.ttft.clientFirstTextMs, 100, "the 100ms synthetic local observation phase is not provider first-text time");
  } finally { observer.close(); }
});

const apis = ["openai-completions", "openai-responses", "anthropic-messages"];
function protocolFrame(api, phase) {
  let value;
  if (api === "openai-completions") value = phase === "control" ? { choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] }
    : phase === "reasoning" ? { choices: [{ index: 0, delta: { reasoning_content: "PRIVATE_REASONING_BODY" }, finish_reason: null }] }
      : phase === "tool" ? { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "private-call", function: { name: "PRIVATE_TOOL_NAME", arguments: '{"private":"PRIVATE_TOOL_ARGS"}' } }] }, finish_reason: null }] }
        : phase === "text" ? { choices: [{ index: 0, delta: { content: "PRIVATE_OUTPUT_BODY" }, finish_reason: null }] }
          : { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 25, cache_write_tokens: 0 } } };
  if (api === "openai-responses") value = phase === "control" ? { type: "response.created", response: { id: "private-response", status: "in_progress" } }
    : phase === "reasoning" ? { type: "response.reasoning_summary_text.delta", delta: "PRIVATE_REASONING_BODY" }
      : phase === "tool" ? { type: "response.output_item.added", item: { type: "function_call", name: "PRIVATE_TOOL_NAME", arguments: "PRIVATE_TOOL_ARGS" } }
        : phase === "text" ? { type: "response.output_text.delta", delta: "PRIVATE_OUTPUT_BODY" }
          : { type: "response.completed", response: { status: "completed", output: [], usage: { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 25, cache_write_tokens: 0 } } } };
  if (api === "anthropic-messages") value = phase === "control" ? { type: "message_start", message: { usage: { input_tokens: 75, cache_read_input_tokens: 25, cache_creation_input_tokens: 0 } } }
    : phase === "reasoning" ? { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "PRIVATE_REASONING_BODY" } }
      : phase === "tool" ? { type: "content_block_start", content_block: { type: "tool_use", id: "private-call", name: "PRIVATE_TOOL_NAME", input: { private: "PRIVATE_TOOL_ARGS" } } }
        : phase === "text" ? { type: "content_block_delta", delta: { type: "text_delta", text: "PRIVATE_OUTPUT_BODY" } }
          : { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 10 } };
  return `data: ${JSON.stringify(value)}\n\n` + (phase !== "end" ? "" : api === "openai-completions" ? "data: [DONE]\n\n" : api === "anthropic-messages" ? 'data: {"type":"message_stop"}\n\n' : "");
}
async function controlled(api, purpose = "model_turn") {
  let now = 0, controller, calls = 0, cancellations = 0;
  const seen = [], sent = [], received = [], observer = createPiCacheObservation({ identity: { ...identity, api }, now: () => now,
    getContext: () => ({ nativeSessionId: "synthetic-native", cacheNamespace: "synthetic-cache", turnId: "synthetic-turn", purpose }), onObservation: row => seen.push(row) });
  const response = await observer.wrapFetch(async () => {
    calls++; now = 20;
    return new Response(new ReadableStream({ start(value) { controller = value; }, cancel() { cancellations++; } }),
      { headers: { "content-type": "text/event-stream", authorization: "PRIVATE_HEADER" } });
  })("https://synthetic.invalid", { body });
  const reader = response.body.getReader();
  return { observer, seen, calls: () => calls, cancellations: () => cancellations,
    row: () => observer.snapshot().at(-1),
    async sendAt(ms, text) { const reading = reader.read(); now = ms; const bytes = encoder.encode(text); sent.push(Buffer.from(bytes)); controller.enqueue(bytes);
      const chunk = await reading; assert.equal(chunk.done, false); received.push(Buffer.from(chunk.value)); assert.deepEqual(received.at(-1), sent.at(-1)); },
    async finishAt(ms) { now = ms; controller.close(); assert.equal((await reader.read()).done, true); assert.deepEqual(Buffer.concat(received), Buffer.concat(sent)); },
    async cancelAt(ms) { now = ms; await reader.cancel({ private: "PRIVATE_CANCEL_REASON" }); },
    async close() { await reader.cancel(); observer.close(); } };
}

for (const api of apis) test(`${api}: headers and first byte precede distinct reasoning/tool/text milestones with bounded live notifications`, async () => {
  const f = await controlled(api);
  try {
    assert.equal(f.row().latency.responseHeadersMs, 20); assert.equal(f.row().latency.requestPreparationMs, 0);
    await f.sendAt(30, ": heartbeat\n\n" + protocolFrame(api, "control"));
    assert.equal(f.row().latency.firstByteMs, 30); assert.equal(f.row().latency.firstModelEventMs, null);
    await f.sendAt(50, protocolFrame(api, "reasoning"));
    assert.equal(f.row().latency.firstModelEventMs, 50); assert.equal(f.row().latency.firstModelEventKind, "reasoning");
    assert.equal(f.row().latency.firstReasoningMs, 50); assert.equal(f.row().latency.firstOutputTextMs, null);
    await f.sendAt(70, protocolFrame(api, "tool")); assert.equal(f.row().latency.firstToolCallMs, 70);
    await f.sendAt(90, protocolFrame(api, "text"));
    assert.equal(f.seen.at(-1).latency.firstOutputTextMs, 90); assert.equal(f.row().usage.ttft.clientFirstTextMs, 90);
    const notifications = f.seen.length;
    for (let index = 0; index < 100; index++) await f.sendAt(100 + index, protocolFrame(api, "text"));
    assert.equal(f.seen.length, notifications, "later chunks are not new latency milestones");
    await f.sendAt(300, protocolFrame(api, "end")); await f.finishAt(400);
    assert.equal(f.row().latency.totalMs, 400); assert.equal(f.row().latency.basis, "actual_fetch"); assert.equal(f.row().latency.purpose, "model_turn");
    assert.equal(f.row().usage.complete, true); assert.equal(f.row().usage.counts.prompt, 100); assert.equal(f.calls(), 1);
    assert.doesNotMatch(JSON.stringify(f.seen), /PRIVATE_REASONING_BODY|PRIVATE_OUTPUT_BODY|PRIVATE_TOOL_NAME|PRIVATE_TOOL_ARGS|PRIVATE_HEADER|PRIVATE_CANCEL_REASON|SYNTHETIC_PRIVATE_PROMPT/);
  } finally { await f.close(); }
});

for (const api of apis) test(`${api}: tool-only output and internal compaction text cannot become an invented public-text milestone`, async () => {
  const tools = await controlled(api), summary = await controlled(api, "compaction");
  try {
    await tools.sendAt(30, protocolFrame(api, "control")); await tools.sendAt(40, protocolFrame(api, "tool"));
    await tools.sendAt(50, protocolFrame(api, "end")); await tools.finishAt(60);
    assert.equal(tools.row().latency.firstModelEventKind, "tool_call"); assert.equal(tools.row().latency.firstToolCallMs, 40);
    assert.equal(tools.row().latency.firstOutputTextMs, null); assert.equal(tools.row().usage.ttft.clientFirstTextMs, null);
    await summary.sendAt(30, protocolFrame(api, "control")); await summary.sendAt(40, protocolFrame(api, "text")); await summary.cancelAt(50);
    assert.equal(summary.row().latency.purpose, "compaction"); assert.equal(summary.row().latency.firstOutputTextMs, 40);
    assert.equal(Object.hasOwn(summary.row().latency, "firstPublicTextMs"), false); assert.equal(summary.row().latency.totalMs, 50);
    assert.equal(summary.row().usage.complete, false); assert.equal(summary.cancellations(), 1);
  } finally { await tools.close(); await summary.close(); }
});

test("unknown purpose, same-frame ambiguity, errors and cancellation remain observed facts without body reads or replay", async () => {
  let now = 0, reads = 0;
  const observer = createPiCacheObservation({ identity, now: () => now });
  try {
    const out = await observer.wrapFetch(async () => { now = 25; return new Response(new ReadableStream({ pull() { reads++; } }, { highWaterMark: 0 }), { status: 503 }); })
      ("synthetic", { body: JSON.stringify({ model: identity.model, purpose: "model_turn", messages: [] }) });
    assert.equal(observer.snapshot().at(-1).latency.purpose, "unknown"); assert.equal(observer.snapshot().at(-1).latency.totalMs, 25);
    assert.equal(observer.snapshot().at(-1).latency.firstByteMs, null); assert.equal(reads, 0); await out.body.cancel();
    const failure = new Error("PRIVATE_TRANSPORT_FAILURE"); now = 100;
    await assert.rejects(observer.wrapFetch(async () => { now = 130; throw failure; })("synthetic", { body }), error => error === failure);
    assert.equal(observer.snapshot().at(-1).latency.totalMs, 30); assert.equal(observer.snapshot().at(-1).latency.responseHeadersMs, null);
    assert.equal(observer.snapshot().at(-1).bodyState, "transport_failed");
  } finally { observer.close(); }
  const f = await controlled("openai-completions");
  try {
    await f.sendAt(40, `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "PRIVATE_REASONING_BODY", content: "PRIVATE_OUTPUT_BODY" } }] })}\n\n`);
    assert.equal(f.row().latency.firstModelEventMs, 40); assert.equal(f.row().latency.firstModelEventKind, null);
    assert.equal(f.row().latency.firstReasoningMs, 40); assert.equal(f.row().latency.firstOutputTextMs, 40);
    await f.cancelAt(60); assert.equal(f.row().latency.totalMs, 60); assert.equal(f.calls(), 1);
  } finally { await f.close(); }
});

test("Responses snapshot-only public output has a first observation while encrypted-only reasoning remains nonsemantic", async () => {
  const f = await controlled("openai-responses");
  try {
    await f.sendAt(30, 'data: {"type":"response.output_item.done","item":{"type":"reasoning","encrypted_content":"PRIVATE_ENCRYPTED_REASONING"}}\n\n');
    assert.equal(f.row().latency.firstModelEventMs, null);
    await f.sendAt(80, 'data: {"type":"response.output_item.done","item":{"type":"message","content":[{"type":"output_text","text":"PRIVATE_SNAPSHOT_TEXT"}]}}\n\n');
    assert.equal(f.row().latency.firstOutputTextMs, 80); assert.equal(f.seen.at(-1).latency.firstModelEventKind, "text");
    assert.doesNotMatch(JSON.stringify(f.seen), /PRIVATE_ENCRYPTED_REASONING|PRIVATE_SNAPSHOT_TEXT/);
  } finally { await f.close(); }
});

test("first byte is a client-consumption observation and never an invented socket arrival timestamp", async () => {
  let now = 0, controller;
  const observer = createPiCacheObservation({ identity, now: () => now });
  const response = await observer.wrapFetch(async () => { now = 20;
    return new Response(new ReadableStream({ start(value) { controller = value; } }), { headers: { "content-type": "text/event-stream" } });
  })("synthetic", { body });
  const reader = response.body.getReader();
  try {
    now = 30; controller.enqueue(frame({ choices: [{ delta: { content: "PRIVATE_DELAYED_TEXT" } }] }));
    assert.equal(observer.snapshot().at(-1).latency.firstByteMs, null, "no eager read for timing");
    now = 90; await reader.read();
    assert.equal(observer.snapshot().at(-1).latency.firstByteMs, 90); assert.equal(observer.snapshot().at(-1).latency.firstOutputTextMs, 90);
  } finally { await reader.cancel(); observer.close(); }
});

for (const kind of ["thinking", "text"]) test(`Anthropic nonempty ${kind} block start is actual content even without deltas`, async () => {
  const f = await controlled("anthropic-messages");
  try {
    await f.sendAt(30, `data: ${JSON.stringify({ type: "content_block_start", content_block: { type: kind, [kind]: "" } })}\n\n`);
    await f.sendAt(40, 'data: {"type":"content_block_start","content_block":{"type":"redacted_thinking","data":"PRIVATE_ENCRYPTED_REASONING"}}\n\n');
    assert.equal(f.row().latency.firstModelEventMs, null, "empty start and encrypted-only reasoning do not prove content");
    await f.sendAt(60, `data: ${JSON.stringify({ type: "content_block_start", content_block: { type: kind, [kind]: "PRIVATE_INITIAL_CONTENT" } })}\n\n`);
    assert.equal(f.row().latency.firstModelEventMs, 60); assert.equal(f.row().latency.firstModelEventKind, kind === "thinking" ? "reasoning" : "text");
    assert.equal(f.row().latency[kind === "thinking" ? "firstReasoningMs" : "firstOutputTextMs"], 60);
    assert.equal(f.row().latency[kind === "thinking" ? "firstOutputTextMs" : "firstReasoningMs"], null);
    assert.doesNotMatch(JSON.stringify(f.seen), /PRIVATE_ENCRYPTED_REASONING|PRIVATE_INITIAL_CONTENT/);
  } finally { await f.close(); }
});
