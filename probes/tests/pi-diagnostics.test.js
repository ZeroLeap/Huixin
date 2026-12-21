"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { PiRequestRecovery } = require("../lib/pi-request-recovery");
const { normalizeErrorInfo } = require("../lib/error-info");
const { PiSdkAdapter } = require("../adapters/pi-sdk");

test("HTTP 200 headers followed by body failure retain stream phase without replay", async () => {
  let body, calls = 0;
  const recovery = new PiRequestRecovery({ fetch: async () => {
    calls++;
    return new Response(new ReadableStream({ start(controller) { body = controller; } }));
  } });
  try {
    const response = await recovery.options().fetch("https://synthetic.invalid");
    assert.equal(recovery.errorInfo.phase, "response_headers");
    const reader = response.body.getReader();
    const reading = reader.read();
    body.error(Object.assign(new Error("private payload must not enter diagnostics"), { name: "AbortError" }));
    await assert.rejects(reading);
    assert.equal(recovery.errorInfo.httpStatus, 200);
    assert.equal(recovery.errorInfo.phase, "response_body");
    assert.equal(recovery.errorInfo.streamState, "interrupted");
    assert.equal(recovery.errorInfo.abortSource, "unknown");
    assert.equal(recovery.errorInfo.category, "transport");
    assert.equal(recovery.errorInfo.retries, 0);
    assert.equal(calls, 1);
    assert.ok(!JSON.stringify(recovery.errorInfo).includes("private payload"));
  } finally { recovery.close(); }
});

test("response body end is recorded separately from SDK completion", async () => {
  const recovery = new PiRequestRecovery({ fetch: async () => new Response("synthetic") });
  try {
    assert.equal(await (await recovery.options().fetch("https://synthetic.invalid")).text(), "synthetic");
    assert.equal(recovery.errorInfo.streamState, "ended");
    assert.equal(recovery.errorInfo.executionEnded, null);
  } finally { recovery.close(); }
});

test("a late failure from an old body cannot overwrite a newer response", async () => {
  let body, calls = 0;
  const recovery = new PiRequestRecovery({ fetch: async () => ++calls === 1
    ? new Response(new ReadableStream({ start(controller) { body = controller; } }))
    : new Response("new response", { status: 201 }) });
  try {
    const oldReader = (await recovery.options().fetch("https://synthetic.invalid/old")).body.getReader();
    const oldRead = oldReader.read();
    await (await recovery.options().fetch("https://synthetic.invalid/new")).text();
    body.error(new Error("late failed body"));
    await assert.rejects(oldRead);
    assert.equal(recovery.errorInfo.httpStatus, 201);
    assert.equal(recovery.errorInfo.streamState, "ended");
    assert.equal(recovery.errorInfo.category, "unknown");
    assert.equal(recovery.errorInfo.attempts, 2);
  } finally { recovery.close(); }
});

test("cancelling a pending reader is SDK cancellation rather than a transport interruption", async () => {
  const recovery = new PiRequestRecovery({ fetch: async () => new Response(new ReadableStream({ pull() { return new Promise(() => {}); } })) });
  try {
    const reader = (await recovery.options().fetch("https://synthetic.invalid")).body.getReader();
    const pending = reader.read();
    await reader.cancel("arbitrary private reason");
    assert.deepEqual(await pending, { value: undefined, done: true });
    assert.equal(recovery.errorInfo.category, "cancelled");
    assert.equal(recovery.errorInfo.abortSource, "sdk");
    assert.equal(recovery.errorInfo.streamState, "cancelled");
    assert.ok(!JSON.stringify(recovery.errorInfo).includes("private"));
  } finally { recovery.close(); }
});

test("SDK cancellation and host cancellation keep different evidence", async () => {
  for (const source of ["sdk", "host_stop"]) {
    const abort = new AbortController();
    const recovery = new PiRequestRecovery({ fetch: async (_url, init) => new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => reject(Object.assign(new Error("Request aborted"), { name: "AbortError" })), { once: true });
    }) });
    const options = source === "sdk" ? recovery.options({ signal: abort.signal }) : recovery.options({}, abort.signal);
    try {
      const operation = options.fetch("https://synthetic.invalid");
      abort.abort({ mhAbortSource: source, private: "secret" });
      await assert.rejects(operation);
      assert.equal(recovery.errorInfo.abortSource, source);
      assert.equal(recovery.errorInfo.category, "cancelled");
      assert.ok(!JSON.stringify(recovery.errorInfo).includes("secret"));
    } finally { recovery.close(); }
  }
});

test("the first abort source wins when another source aborts before rejection is handled", async () => {
  const sdk = new AbortController(), host = new AbortController();
  const recovery = new PiRequestRecovery({ fetch: async (_url, init) => new Promise((_, reject) => {
    init.signal.addEventListener("abort", () => reject(Object.assign(new Error("Request aborted"), { name: "AbortError" })), { once: true });
  }) });
  try {
    const operation = recovery.options({ signal: sdk.signal }, host.signal).fetch("https://synthetic.invalid");
    sdk.abort(); host.abort({ mhAbortSource: "host_stop" });
    await assert.rejects(operation);
    assert.equal(recovery.errorInfo.abortSource, "sdk");
  } finally { recovery.close(); }
});

test("budget cancellation cannot be relabelled by a later host abort", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  let calls = 0;
  const host = new AbortController();
  const recovery = new PiRequestRecovery({ fetch: async (_url, init) => {
    if (++calls === 1) return new Response("busy", { status: 503, headers: { "retry-after": "1" } });
    return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(Object.assign(new Error("Request aborted"), { name: "AbortError" })), { once: true }));
  } });
  try {
    const options = recovery.options({}, host.signal);
    await options.fetch("https://synthetic.invalid");
    const pending = options.fetch("https://synthetic.invalid");
    t.mock.timers.tick(120000); host.abort();
    await assert.rejects(pending);
    assert.equal(recovery.errorInfo.abortSource, "recovery_budget");
    assert.equal(recovery.errorInfo.category, "timeout");
    assert.equal(recovery.errorInfo.retries, 1);
  } finally { recovery.close(); }
});

test("late non-200 fetch cannot overwrite a newer request diagnostic", async () => {
  let resolveOld, calls = 0;
  const recovery = new PiRequestRecovery({ fetch: async () => ++calls === 1
    ? new Promise(resolve => { resolveOld = resolve; }) : new Response("current", { status: 202 }) });
  try {
    const old = recovery.options().fetch("https://synthetic.invalid/old");
    await (await recovery.options().fetch("https://synthetic.invalid/current")).text();
    resolveOld(new Response("old failure", { status: 401 })); await old;
    assert.equal(recovery.errorInfo.httpStatus, 202);
    assert.equal(recovery.errorInfo.category, "unknown");
  } finally { recovery.close(); }
});

test("generic SDK abort text cannot be classified as user cancellation", () => {
  const adapter = new PiSdkAdapter();
  const info = adapter._failureInfo({ errorMessage: "Request aborted", stopReason: "aborted" });
  assert.equal(info.abortSource, "unknown");
  assert.equal(info.phase, "sdk_completion");
  assert.equal(info.category, "unknown");
});

test("154 model requests do not become 154 retries and generic abort retains unknown origin", async () => {
  const recovery = new PiRequestRecovery({ fetch: async () => new Response("ok") });
  try {
    for (let i = 0; i < 154; i++) await (await recovery.options().fetch("https://synthetic.invalid")).text();
    const adapter = new PiSdkAdapter(); adapter.requestRecovery = recovery;
    const info = adapter._failureInfo({ errorMessage: "Request aborted", stopReason: "aborted" });
    assert.equal(info.attempts, 154); assert.equal(info.retries, 0);
    assert.equal(info.abortSource, "unknown"); assert.equal(info.phase, "sdk_completion");
    assert.equal(info.httpStatus, 200); assert.equal(info.streamState, "ended");
    assert.equal(info.category, "unknown");
  } finally { recovery.close(); }
});

test("failure normalization preserves observed first SDK cancellation over later host cancellation", () => {
  const adapter = new PiSdkAdapter(); adapter.turnAbort = new AbortController();
  adapter.turnAbort.abort({ mhAbortSource: "host_stop" });
  adapter.requestRecovery = { attempts: 1, retries: 0, errorInfo: { category: "cancelled", abortSource: "sdk", phase: "request" } };
  assert.equal(adapter._failureInfo({ errorMessage: "Request aborted" }, true).abortSource, "sdk");
});

test("diagnostic extension accepts finite facts but no free-form abort reason", () => {
  const safe = normalizeErrorInfo({ phase: "response_body", streamState: "interrupted", abortSource: "network", retries: 2,
    abortReason: "private input", headers: { authorization: "private" } });
  assert.equal(safe.phase, "response_body");
  assert.equal(safe.retries, 2);
  assert.equal(safe.abortSource, "network");
  assert.ok(!JSON.stringify(safe).includes("private"));
  const bad = normalizeErrorInfo({ phase: "private", abortSource: "private", streamState: "private", retries: -1 });
  assert.ok(!JSON.stringify(bad).includes("private"));
});

test("final thinking snapshot preserves original content indices, including failure", () => {
  const adapter = new PiSdkAdapter();
  adapter._sdkEvent({ type: "message_start", message: { role: "assistant" } });
  adapter._sdkEvent({ type: "message_end", message: { role: "assistant", stopReason: "error", content: [
    { type: "text", text: "answer" }, { type: "thinking", thinking: "complete A" },
    { type: "toolCall", id: "tool" }, { type: "thinking", thinking: "complete B" },
  ] } });
  const snapshot = adapter.events.map(event => event.params.normalized).find(event => event.kind === "thinking_message");
  assert.deepEqual(snapshot.blocks, [{ contentIndex: 1, text: "complete A" }, { contentIndex: 3, text: "complete B" }]);
  assert.equal(snapshot.authoritative, true);
});
