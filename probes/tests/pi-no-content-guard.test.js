"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { PiRequestRecovery, EFFORT_FIRST_CONTENT_TIMEOUT_MS, firstContentTimeoutForEffort } = require("../lib/pi-request-recovery");
const { createPiCacheObservation } = require("../lib/pi-cache-observation");
const encode = text => new TextEncoder().encode(text);
const flush = async () => { for (let i = 0; i < 24; i++) await Promise.resolve(); };
function setup(t, { api = "openai-completions", content, disabled = false, fetch: customFetch } = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100000 });
  let calls = 0, cancelled = 0, providerSignal;
  const observer = createPiCacheObservation({ identity: { api, model: "synthetic", provider: "synthetic", sourceId: "source", revision: 1 },
    getContext: () => ({ nativeSessionId: "native", cacheNamespace: "native", turnId: "turn" }) });
  const rawFetch = customFetch || (async (_input, init) => {
    calls++; providerSignal = init.signal;
    return new Response(new ReadableStream({ start(controller) { if (content) controller.enqueue(encode(content)); },
      cancel() { cancelled++; } }), { headers: { "content-type": "text/event-stream" } });
  });
  const recovery = new PiRequestRecovery({ fetch: observer.wrapFetch(rawFetch), firstContentTimeoutMs: disabled ? 0 : 50 });
  t.after(() => { recovery.close(); observer.close(); });
  return { recovery, options: recovery.options(), observer, calls: () => calls, cancelled: () => cancelled, signal: () => providerSignal };
}
async function open(f) { const response = await f.options.fetch("https://synthetic.invalid", { body: JSON.stringify({ model: "synthetic", messages: [] }) }); return response.body.getReader(); }
test("stalled HTTP200 reader stops at first-content deadline, aborts actual stream and never retries", async t => {
  const f = setup(t); const reader = await open(f); const pending = reader.read();
  let stopped = false; const rejected = assert.rejects(pending, { name: "AbortError" }).then(() => { stopped = true; });
  await flush(); t.mock.timers.tick(49); await flush(); assert.equal(stopped, false);
  t.mock.timers.tick(1); await flush(); assert.equal(stopped, true); await rejected;
  assert.equal(f.calls(), 1); assert.equal(f.cancelled(), 1); assert.equal(f.signal().aborted, true);
  assert.equal(f.recovery.errorInfo.category, "timeout"); assert.equal(f.recovery.errorInfo.abortSource, "response_no_content");
  assert.equal(f.recovery.errorInfo.phase, "response_body"); assert.equal(f.recovery.errorInfo.retryable, false);
  assert.equal(f.recovery.errorInfo.executionEnded, true);
  await assert.rejects(f.options.fetch("https://synthetic.invalid")); assert.equal(f.calls(), 1);
});
test("heartbeat, empty content and usage-only SSE do not count as model content", async t => {
  const f = setup(t, { content: ': ping\n\ndata: {"choices":[{"delta":{"content":""}}]}\n\ndata: {"usage":{"prompt_tokens":10}}\n\n' });
  const reader = await open(f); await reader.read(); const pending = assert.rejects(reader.read());
  t.mock.timers.tick(50); await flush(); assert.equal(f.signal().aborted, true); await pending;
  assert.equal(f.observer.snapshot()[0].latency.firstModelEventMs, null);
});
for (const [api, content] of [
  ["openai-completions", 'data: {"choices":[{"delta":{"reasoning_content":"SYNTHETIC_THINKING"}}]}\n\n'],
  ["openai-responses", 'data: {"type":"response.output_text.delta","delta":"SYNTHETIC_TEXT"}\n\n'],
  ["anthropic-messages", 'data: {"type":"content_block_start","content_block":{"type":"tool_use","name":"synthetic_tool"}}\n\n'],
]) test(`${api} real content releases the first-content guard for long reasoning/tool work`, async t => {
  const f = setup(t, { api, content }), reader = await open(f); await reader.read();
  t.mock.timers.tick(500000); await flush(); assert.equal(f.signal().aborted, false);
  assert.notEqual(f.observer.snapshot()[0].latency.firstModelEventMs, null); await reader.cancel();
});
test("external cancellation and recovery close stop a stalled reader with their original source", async t => {
  const f = setup(t), reader = await open(f), pending = assert.rejects(reader.read());
  f.recovery.close(); await flush(); assert.equal(f.signal().aborted, true); await pending;
  assert.equal(f.recovery.errorInfo.category, "cancelled"); assert.equal(f.recovery.errorInfo.abortSource, "host_shutdown");
});
test("zero disables only the first-content deadline", async t => {
  const f = setup(t, { disabled: true }), reader = await open(f);
  t.mock.timers.tick(500000); await flush(); assert.equal(f.signal().aborted, false); await reader.cancel();
});
test("abort-errored read confirms termination even when later cancel rejects", async t => {
  const f = setup(t, { fetch: async (_input, init) => new Response(new ReadableStream({
    start(controller) { init.signal.addEventListener("abort", () => controller.error(Object.assign(Error("stopped"), { name: "AbortError" })), { once: true }); },
  }), { headers: { "content-type": "text/event-stream" } }) });
  const reader = await open(f), rejected = assert.rejects(reader.read());
  t.mock.timers.tick(50); await flush(); await f.recovery.settlePending(); await rejected;
  assert.equal(f.recovery.errorInfo.executionEnded, true); assert.equal(f.recovery.errorInfo.abortSource, "response_no_content");
});
test("cancel closing a local reader is not proof an uncooperative underlying transport stopped", async t => {
  const f = setup(t, { fetch: async () => new Response(new ReadableStream({ cancel() { return new Promise(() => {}); } }),
    { headers: { "content-type": "text/event-stream" } }) });
  const reader = await open(f), rejected = assert.rejects(reader.read());
  t.mock.timers.tick(50); await flush(); assert.equal(f.recovery.errorInfo.executionEnded, false);
  t.mock.timers.tick(1000); await flush(); await rejected; await f.recovery.settlePending();
  assert.equal(f.recovery.errorInfo.executionEnded, false); assert.equal(f.recovery.errorInfo.category, "timeout");
});
test("old stream late cancellation cannot clear the newer attempt's first-content guard", async t => {
  let call = 0;
  const f = setup(t, { fetch: async () => new Response(new ReadableStream({ start(controller) {
    if (++call === 1) controller.enqueue(encode('data: {"choices":[{"delta":{"content":"first"}}]}\n\n'));
  } }), { headers: { "content-type": "text/event-stream" } }) });
  const old = await open(f); await old.read(); const current = await open(f), rejected = assert.rejects(current.read());
  await old.cancel(); t.mock.timers.tick(50); await flush(); await rejected;
  assert.equal(f.recovery.errorInfo.abortSource, "response_no_content"); assert.equal(f.recovery.errorInfo.attempts, 2);
});
test("header wait counts toward the first-content deadline and a real fetch AbortError confirms stop", async t => {
  const f = setup(t, { fetch: (_input, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(Object.assign(Error("transport stopped"), { name: "AbortError" })), { once: true });
  }) });
  const pending = assert.rejects(open(f), { name: "AbortError" }); await flush();
  t.mock.timers.tick(50); await flush(); await pending;
  assert.equal(f.recovery.errorInfo.phase, "request"); assert.equal(f.recovery.errorInfo.executionEnded, true);
  assert.equal(f.recovery.errorInfo.abortSource, "response_no_content");
});
test("first-content timeout automatically scales by reasoning effort while preserving explicit overrides", async t => {
  assert.deepEqual(
    [null, undefined, "off", "minimal", "low", "medium", "high", "xhigh", "max", "unknown"].map(firstContentTimeoutForEffort),
    [180000, 180000, 180000, 180000, 180000, 300000, 480000, 600000, 900000, 180000]
  );
  assert.equal(new PiRequestRecovery({ effort: "max" }).firstContentTimeoutMs, EFFORT_FIRST_CONTENT_TIMEOUT_MS.max);
  assert.equal(new PiRequestRecovery({ effort: "max", firstContentTimeoutMs: 50 }).firstContentTimeoutMs, 50);
  assert.equal(new PiRequestRecovery({ effort: "max", firstContentTimeoutMs: 0 }).firstContentTimeoutMs, 0);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100000 });
  let providerSignal;
  const recovery = new PiRequestRecovery({
    effort: "max",
    fetch: async (_input, init) => {
      providerSignal = init.signal;
      return new Response(new ReadableStream({ start(c) { c.enqueue(encode(": heartbeat\n\n")); } }), { headers: { "content-type": "text/event-stream" } });
    },
  });
  t.after(() => recovery.close());
  const reader = (await recovery.options().fetch("https://synthetic.invalid")).body.getReader();
  await reader.read();
  const pending = assert.rejects(reader.read(), { name: "AbortError" });
  t.mock.timers.tick(899999); await flush(); assert.equal(providerSignal.aborted, false);
  t.mock.timers.tick(1); await flush(); assert.equal(providerSignal.aborted, true);
  await pending;
  assert.equal(recovery.errorInfo.abortSource, "response_no_content");
});
test("visible reasoning_details releases first-content guard while encrypted reasoning_details alone does not", async t => {
  for (const [kind, payload, shouldRelease] of [
    ["reasoning.text", 'data: {"choices":[{"delta":{"reasoning_details":[{"type":"reasoning.text","text":"SYNTHETIC_DETAIL"}]}}]}\n\n', true],
    ["reasoning.summary", 'data: {"choices":[{"delta":{"reasoning_details":[{"type":"reasoning.summary","summary":"SYNTHETIC_SUMMARY"}]}}]}\n\n', true],
    ["reasoning.encrypted", 'data: {"choices":[{"delta":{"reasoning_details":[{"type":"reasoning.encrypted","data":"OPAQUE"}]}}]}\n\n', false],
  ]) {
    const f = setup(t, { api: "openai-completions", content: payload });
    const reader = await open(f);
    await reader.read();
    if (shouldRelease) {
      t.mock.timers.tick(500000); await flush();
      assert.equal(f.signal().aborted, false, `${kind} should release first-content guard`);
      assert.notEqual(f.observer.snapshot()[0].latency.firstModelEventMs, null);
      await reader.cancel();
    } else {
      const pending = assert.rejects(reader.read(), { name: "AbortError" });
      t.mock.timers.tick(50); await flush();
      assert.equal(f.signal().aborted, true, `${kind} alone must not release first-content guard`);
      assert.equal(f.observer.snapshot()[0].latency.firstModelEventMs, null);
      await pending;
    }
    t.mock.timers.reset();
  }
});
test("multi-step turn automatically retries mid-turn HTTP200 response_no_content stalls and recovers transparently", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100000 });
  let calls = 0, cancelled = 0;
  const waits = [];
  const observer = createPiCacheObservation({ identity: { api: "openai-completions", model: "claude-opus-5-5", provider: "cpa", sourceId: "src_cpa", revision: 1 },
    getContext: () => ({ nativeSessionId: "native", cacheNamespace: "native", turnId: "turn" }) });
  const rawFetch = async () => {
    const c = ++calls;
    return new Response(new ReadableStream({
      start(controller) {
        if (c === 1) {
          controller.enqueue(encode('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"mh_read_file","arguments":"{}"}}]}}]}\n\n'));
          controller.close();
        } else if (c === 2) {
          // Step 2 attempt 1 stalls after HTTP 200 heartbeat
          controller.enqueue(encode(': heartbeat\n\ndata: {"id":"msg_stall","choices":[{"delta":{"role":"assistant","content":""}}]}\n\n'));
        } else if (c === 3) {
          // Step 2 retry 1 succeeds with real reasoning + content
          controller.enqueue(encode('data: {"choices":[{"delta":{"reasoning_content":"recovered thinking"}}]}\n\ndata: {"choices":[{"delta":{"content":"RECOVERED_STEP_2"}}]}\n\n'));
          controller.close();
        }
      },
      cancel() { cancelled++; },
    }), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const recovery = new PiRequestRecovery({
    fetch: observer.wrapFetch(rawFetch),
    effort: "max",
    firstContentTimeoutMs: 50,
    noContentRetries: 2,
    onWait: info => waits.push(info),
  });
  t.after(() => { recovery.close(); observer.close(); });
  // Step 1 succeeds and produces real model content
  const r1 = (await recovery.options().fetch("https://synthetic.invalid", { body: JSON.stringify({ model: "claude-opus-5-5", messages: [] }) })).body.getReader();
  const c1 = await r1.read();
  assert.equal(c1.done, false);
  assert.equal(recovery.completedSteps, 1);
  await r1.cancel();

  // Step 2 stalls on first attempt (c=2), automatically retries (c=3) at 50ms, and delivers recovered content
  const r2 = (await recovery.options().fetch("https://synthetic.invalid", { body: JSON.stringify({ model: "claude-opus-5-5", messages: [] }) })).body.getReader();
  const heartbeatChunk = await r2.read();
  assert.match(new TextDecoder().decode(heartbeatChunk.value), /heartbeat/);
  const nextRead = r2.read();
  t.mock.timers.tick(50);
  await flush();
  const sepOrContent = await nextRead;
  const chunks = [new TextDecoder().decode(sepOrContent.value)];
  for (;;) {
    const part = await r2.read();
    if (part.done) break;
    chunks.push(new TextDecoder().decode(part.value));
  }
  assert.match(chunks.join(""), /RECOVERED_STEP_2/);
  assert.equal(calls, 3);
  assert.equal(cancelled, 1);
  assert.equal(waits.length, 1);
  assert.equal(waits[0].abortSource, "response_no_content");
  assert.equal(waits[0].retryable, true);
});
test("multi-step turn stops cleanly and confirms termination after exhausting noContentRetries", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100000 });
  let calls = 0, cancelled = 0;
  const observer = createPiCacheObservation({ identity: { api: "openai-completions", model: "claude-opus-5-5", provider: "cpa", sourceId: "src_cpa", revision: 1 },
    getContext: () => ({ nativeSessionId: "native", cacheNamespace: "native", turnId: "turn" }) });
  const rawFetch = async () => {
    const c = ++calls;
    return new Response(new ReadableStream({
      start(controller) {
        if (c === 1) {
          controller.enqueue(encode('data: {"choices":[{"delta":{"content":"STEP_1_OK"}}]}\n\n'));
          controller.close();
        } else {
          controller.enqueue(encode(": heartbeat\n\n"));
        }
      },
      cancel() { cancelled++; },
    }), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const recovery = new PiRequestRecovery({
    fetch: observer.wrapFetch(rawFetch),
    firstContentTimeoutMs: 50,
    noContentRetries: 2,
  });
  t.after(() => { recovery.close(); observer.close(); });
  const r1 = (await recovery.options().fetch("https://synthetic.invalid")).body.getReader();
  await r1.read();
  await r1.cancel();

  const r2 = (await recovery.options().fetch("https://synthetic.invalid")).body.getReader();
  await r2.read(); // initial heartbeat (c=2)
  const readAfterRetry1 = r2.read();
  t.mock.timers.tick(50); await flush();
  await readAfterRetry1; // separator \n\n before c=3
  await r2.read(); // heartbeat from c=3
  const readAfterRetry2 = r2.read();
  t.mock.timers.tick(50); await flush();
  await readAfterRetry2; // separator \n\n before c=4
  await r2.read(); // heartbeat from c=4
  const finalPending = assert.rejects(r2.read(), { name: "AbortError" });
  t.mock.timers.tick(50); await flush();
  await finalPending;
  await recovery.settlePending();
  assert.equal(calls, 4); // 1 (step 1) + 3 (step 2 initial + 2 retries)
  assert.equal(cancelled, 3);
  assert.equal(recovery.errorInfo.abortSource, "response_no_content");
  assert.equal(recovery.errorInfo.executionEnded, true);
  assert.equal(recovery.errorInfo.retries, 2);
  assert.equal(recovery.errorInfo.attempts, 4);
});
