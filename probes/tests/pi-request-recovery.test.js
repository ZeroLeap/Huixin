"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { PiRequestRecovery, retryAfter } = require("../lib/pi-request-recovery");
const { normalizeErrorInfo } = require("../lib/error-info");
const loadRetry = () => import(pathToFileURL(path.resolve(__dirname, "../../runtime/pi/node_modules/@earendil-works/pi-ai/dist/utils/provider-retry.js")).href);
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
async function request(recovery, options) {
  const response = await options.fetch("https://synthetic.invalid", {});
  if (!response.ok) throw Object.assign(new Error("synthetic provider failure"), { status: response.status, headers: response.headers });
  return response;
}
test("Retry-After parses strict numeric seconds and HTTP dates, never free-form error text", () => {
  const now = Date.UTC(2026, 9, 31);
  assert.equal(retryAfter("56", now), now + 56000);
  assert.equal(retryAfter(new Date(now + 56000).toUTCString(), now), now + 56000);
  assert.equal(retryAfter("56 seconds", now), null);
  assert.equal(retryAfter("-1", now), null);
  assert.equal(retryAfter("Fri, 30 Oct 2026 23:59:00 GMT", now), now);
});
test("503 native SDK recovery waits full 56s and issues only one retry", async t => {
  const { retryProviderRequest } = await loadRetry();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.UTC(2026, 9, 31) });
  let calls = 0;
  const recovery = new PiRequestRecovery({ fetch: async () => ++calls === 1 ? new Response("", { status: 503, headers: { "retry-after": "56", "retry-after-ms": "1" } }) : new Response("ok") });
  t.after(() => recovery.close());
  const options = recovery.options();
  const pending = retryProviderRequest(() => request(recovery, options), options);
  await flush(); assert.equal(calls, 1);
  t.mock.timers.tick(15000); await flush(); assert.equal(calls, 1);
  t.mock.timers.tick(40999); await flush(); assert.equal(calls, 1);
  t.mock.timers.tick(1); await pending; assert.equal(calls, 2);
});
test("429 long cooldown surfaces deadline immediately without early retry", async t => {
  const { retryProviderRequest } = await loadRetry();
  const now = Date.UTC(2026, 9, 31);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  let calls = 0;
  const recovery = new PiRequestRecovery({ fetch: async () => { calls++; return new Response("", { status: 429, headers: { "retry-after": new Date(now + 3600000).toUTCString() } }); } });
  const options = recovery.options();
  await assert.rejects(retryProviderRequest(() => request(recovery, options), options));
  assert.equal(calls, 1); assert.equal(recovery.errorInfo.retryAt, new Date(now + 3600000).toISOString());
  assert.equal(recovery.errorInfo.httpStatus, 429); recovery.close();
});
test("cancelling SDK wait prevents another request", async t => {
  const { retryProviderRequest } = await loadRetry();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100000 });
  let calls = 0; const abort = new AbortController();
  const recovery = new PiRequestRecovery({ fetch: async () => { calls++; return new Response("", { status: 503, headers: { "retry-after": "56" } }); } });
  const options = recovery.options({}, abort.signal);
  const pending = retryProviderRequest(() => request(recovery, options), options); await flush(); abort.abort();
  await assert.rejects(pending, { name: "AbortError" }); t.mock.timers.tick(60000); await flush(); assert.equal(calls, 1); recovery.close();
});
test("recovery budget shared across requests rejects cooldown beyond remaining time", async t => {
  const { retryProviderRequest } = await loadRetry();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100000 });
  let calls = 0;
  const recovery = new PiRequestRecovery({ fetch: async () => ++calls === 2 ? new Response("ok") : new Response("", { status: 503, headers: { "retry-after": "56" } }) });
  let options = recovery.options(); const first = retryProviderRequest(() => request(recovery, options), options);
  await flush(); t.mock.timers.tick(56000); await first;
  t.mock.timers.tick(20000); options = recovery.options();
  await assert.rejects(retryProviderRequest(() => request(recovery, options), options));
  assert.equal(calls, 3); assert.equal(recovery.retries, 1); recovery.close();
});
test("auth and invalid parameters never retry even if x-should-retry=true", async () => {
  const { retryProviderRequest } = await loadRetry();
  for (const status of [400, 401, 403, 422]) {
    let calls = 0; const recovery = new PiRequestRecovery({ fetch: async () => { calls++; return new Response("", { status, headers: { "x-should-retry": "true" } }); } });
    const options = recovery.options(); await assert.rejects(retryProviderRequest(() => request(recovery, options), options));
    assert.equal(calls, 1); assert.equal(recovery.errorInfo.retryable, false); recovery.close();
  }
});
test("concurrent recovery transports isolate deadlines, statuses and cancellation", async () => {
  const abort = new AbortController();
  const a = new PiRequestRecovery({ fetch: async () => new Response("", { status: 429, headers: { "retry-after": "3600" } }) });
  const b = new PiRequestRecovery({ fetch: async () => new Response("ok") });
  const ao = a.options({}, abort.signal), bo = b.options(); await ao.fetch("https://a.invalid"); abort.abort();
  assert.equal((await bo.fetch("https://b.invalid")).status, 200); assert.equal(b.errorInfo.retryAt, null); assert.equal(a.errorInfo.httpStatus, 429);
  a.close(); b.close();
});
test("diagnostics whitelist strips headers, prompt and unknown state", () => {
  assert.deepEqual(normalizeErrorInfo({ category: "made-up", httpStatus: "503", retryable: "yes", headers: { authorization: "secret" }, prompt: "private", executionEnded: undefined }),
    { category: "unknown", httpStatus: null, retryable: null, retryAt: null, attempts: null, executionEnded: null });
});

test("recovery deadline aborts an in-flight retry as timeout, never user cancellation", async t => {
  const { retryProviderRequest } = await loadRetry();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100000 });
  let calls = 0;
  const recovery = new PiRequestRecovery({ fetch: async (_input, init) => {
    if (++calls === 1) return new Response("", { status: 503, headers: { "retry-after": "56" } });
    return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true }));
  } });
  const options = recovery.options(); const pending = retryProviderRequest(() => request(recovery, options), options);
  await flush(); t.mock.timers.tick(56000); await flush(); assert.equal(calls, 2);
  t.mock.timers.tick(64000); await assert.rejects(pending, { name: "AbortError" });
  assert.equal(recovery.errorInfo.category, "timeout"); assert.equal(recovery.timedOut, true); recovery.close();
});
test("finite native provider attempts cannot multiply across model calls in one turn", async t => {
  const { retryProviderRequest } = await loadRetry();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100000 });
  let calls = 0;
  const recovery = new PiRequestRecovery({ fetch: async () => { calls++; return new Response("", { status: 503, headers: { "retry-after": "1" } }); } });
  let options = recovery.options(); const pending = retryProviderRequest(() => request(recovery, options), options);
  const rejected = assert.rejects(pending);
  await flush(); t.mock.timers.tick(1000); await flush(); t.mock.timers.tick(1000); await rejected;
  assert.equal(calls, 3); assert.equal(recovery.retries, 2);
  options = recovery.options(); assert.equal(options.maxRetries, 0);
  await assert.rejects(retryProviderRequest(() => request(recovery, options), options)); assert.equal(calls, 4); recovery.close();
});
test("Cloudflare 520 and 502/504 gateway errors retry automatically and cap canned 60s Retry-After on 52x", async t => {
  const { retryProviderRequest } = await loadRetry();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.UTC(2026, 10, 18) });
  let calls = 0;
  const cfBody = JSON.stringify({ status: 520, zone: "cpacli.menghuaxunying.com", cloudflare_error: true, retryable: true, retry_after: 60 });
  const recovery = new PiRequestRecovery({
    maxRetries: 4,
    recoveryBudgetMs: 300000,
    fetch: async () => {
      calls++;
      if (calls === 1) return new Response(cfBody, { status: 520, headers: { "retry-after": "60" } });
      if (calls === 2) return new Response("Bad Gateway", { status: 502 });
      return new Response("ok", { status: 200 });
    },
  });
  t.after(() => recovery.close());
  const options = recovery.options();
  const pending = retryProviderRequest(() => request(recovery, options), options);
  await flush();
  assert.equal(calls, 1);
  // Canned Retry-After: 60 on Cloudflare 520 is capped to 3s instead of stalling 60s
  t.mock.timers.tick(3000);
  await flush();
  assert.equal(calls, 2);
  // 502 without Retry-After uses fast exponential backoff (<= 1s)
  t.mock.timers.tick(1500);
  const res = await pending;
  assert.equal(res.status, 200);
  assert.equal(calls, 3);
  assert.equal(recovery.retries, 2);
});
test("4xx error preview caps stream consumption at 32 KiB and times out stalled error bodies promptly", async () => {
  // 1. Large 4xx stream (1000 * 16 KiB = 16 MiB): reader stops and cancels at 32 KiB instead of buffering 16 MiB
  let pulls = 0;
  let cancelled = false;
  const firstChunk = Buffer.concat([
    Buffer.from('{"error":{"code":"PI_IMAGE_UNSUPPORTED","message":"'),
    Buffer.alloc(16384 - 52, "a"),
  ]);
  const filler = Buffer.alloc(16384, "b");
  const recovery = new PiRequestRecovery({
    maxRetries: 0,
    fetch: async () => new Response(new ReadableStream({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) controller.enqueue(firstChunk);
        else if (pulls <= 1000) controller.enqueue(filler);
        else controller.close();
      },
      cancel() { cancelled = true; },
    }), { status: 400, headers: { "content-type": "application/json", "content-length": String(1000 * 16384) } }),
  });
  try {
    const res = await recovery.options().fetch("https://synthetic.invalid/v1/messages");
    assert.equal(res.status, 400);
    assert.equal(recovery.providerErrorCode, "PI_IMAGE_UNSUPPORTED");
    const bodyBuf = Buffer.from(await res.arrayBuffer());
    assert.equal(bodyBuf.byteLength, 32768, "returned error body must be capped at 32 KiB");
    assert.ok(pulls <= 4, `stream must stop reading near 32 KiB instead of draining 1000 chunks, pulled ${pulls} chunks`);
    assert.equal(cancelled, true, "oversized 4xx stream must be cancelled at the cap");
  } finally {
    recovery.close();
  }

  // 2. Stalled never-ending 4xx stream: returns promptly after errorBodyTimeoutMs with captured providerErrorCode
  let stalledCancelled = false;
  const stalledRecovery = new PiRequestRecovery({
    maxRetries: 0,
    errorBodyTimeoutMs: 35,
    fetch: async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from('{"error":{"code":"RATE_LIMIT_STALLED","message":"slow'));
        // deliberately never closes
      },
      cancel() { stalledCancelled = true; },
    }), { status: 400, headers: { "content-type": "application/json" } }),
  });
  try {
    const started = Date.now();
    const res = await stalledRecovery.options().fetch("https://synthetic.invalid/v1/messages");
    const elapsed = Date.now() - started;
    assert.equal(res.status, 400);
    assert.equal(stalledRecovery.providerErrorCode, "RATE_LIMIT_STALLED");
    assert.equal(stalledCancelled, true);
    assert.ok(elapsed < 1500, `stalled 4xx body must not block indefinitely (took ${elapsed}ms)`);
  } finally {
    stalledRecovery.close();
  }

  // 3. P2-G: Calling close() on a stalled 400 response cancels the error body read immediately
  // even when errorBodyTimeoutMs is 0 (disabled) instead of hanging forever!
  let closedCancelled = false;
  const closeRecovery = new PiRequestRecovery({
    maxRetries: 0,
    errorBodyTimeoutMs: 0,
    fetch: async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from('{"error":{"code":"STALLED_UNTIL_CLOSE"'));
      },
      cancel() { closedCancelled = true; },
    }), { status: 400, headers: { "content-type": "application/json" } }),
  });
  const startedClose = Date.now();
  const pendingFetch = closeRecovery.options().fetch("https://synthetic.invalid/v1/messages");
  await new Promise((r) => setTimeout(r, 15));
  closeRecovery.close();
  const closedRes = await pendingFetch;
  const elapsedClose = Date.now() - startedClose;
  assert.equal(closedRes.status, 400);
  assert.equal(closedCancelled, true, "close() must immediately cancel in-flight 4xx error body reader");
  assert.ok(elapsedClose < 1000, `close() must abort stalled 4xx body immediately (took ${elapsedClose}ms)`);
});
