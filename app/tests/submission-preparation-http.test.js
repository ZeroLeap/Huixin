"use strict";
// Actual HTTP helper with a deterministic clock and response-close boundary.
// No sockets, engine processes, credentials, model or external fetch.
const { test } = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { EventEmitter } = require("node:events");
const source = fs.readFileSync(path.join(__dirname, "../lib/http.js"), "utf8");
const start = source.indexOf("async function prepareMetadataForResponse("), end = source.indexOf("\nfunction disposition(", start);
assert.ok(start >= 0 && end > start);
const flush = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); };
function fixture() {
  const timers = new Map(); let now = 0;
  const res = Object.assign(new EventEmitter(), { writableEnded: false, destroyed: false });
  const env = { AbortController, EventEmitter, performance: { now: () => now },
    setTimeout(fn, ms) { const handle = { unref() {} }; timers.set(handle, { fn, at: now + ms }); return handle; },
    clearTimeout(handle) { timers.delete(handle); } };
  vm.runInNewContext(source.slice(start, end) + "\nthis.prepare=prepareMetadataForResponse;", env);
  return { res, prepare: env.prepare, timers, block(ms) { now += ms; },
    advance(ms) { now += ms; for (const [handle, timer] of timers) if (timer.at <= now) { timers.delete(handle); timer.fn(); } } };
}
test("response close cancels pure preparation even when its transport ignores the signal", async () => {
  const f = fixture(); let release, signal, calls = 0;
  const operation = f.prepare(f.res, value => { calls++; signal = value; return new Promise(resolve => { release = resolve; }); });
  const rejected = assert.rejects(operation, error => error.statusCode === 409 && error.code === "SUBMISSION_PREPARATION_CANCELLED");
  await flush(); assert.equal(calls, 1); f.res.emit("close"); await rejected;
  assert.equal(signal.aborted, true); assert.equal(f.timers.size, 0); assert.equal(f.res.listenerCount("close"), 0);
  release({ prepared: true }); await flush(); assert.equal(calls, 1, "late completion cannot trigger another preparation");
});
test("pure preparation times out after 50 seconds, before the caller's 60 second deadline", async () => {
  const f = fixture(); let ended = false, signal;
  const operation = f.prepare(f.res, value => { signal = value; return new Promise(() => {}); });
  operation.then(() => { ended = true; }, () => { ended = true; });
  const rejected = assert.rejects(operation, error => error.statusCode === 408 && error.code === "SUBMISSION_PREPARATION_TIMEOUT" && /未接收任务/.test(error.message));
  await flush(); f.advance(49999); await flush(); assert.equal(ended, false);
  f.advance(1); await rejected; assert.equal(signal.aborted, true); assert.equal(f.timers.size, 0); assert.equal(f.res.listenerCount("close"), 0);
});
test("image, host and buffer checks share the original deadline even between awaits", async () => {
  const f = fixture();
  await f.prepare(f.res, () => f.advance(38000));
  f.advance(1000);
  let signal;
  const operation = f.prepare(f.res, s => { signal = s; return new Promise(() => {}); });
  const rejected = assert.rejects(operation, { code: "SUBMISSION_PREPARATION_TIMEOUT", statusCode: 408 });
  await flush(); f.advance(10999); assert.equal(signal.aborted, false);
  f.advance(1); await rejected;
  assert.equal(signal.aborted, true);
  await assert.rejects(f.prepare(f.res, () => assert.fail("expired preparation started")), {statusCode: 408});
  assert.equal(f.res.listenerCount("close"), 0);
});
test("late preparation results are rejected even before timer and close events are processed", async () => {
  const slow = fixture();
  await assert.rejects(slow.prepare(slow.res, () => slow.block(50001)), {statusCode: 408});
  for (const socket of [true, false]) {
    const f = fixture();
    await assert.rejects(f.prepare(f.res, () => {
      if (socket) f.res.socket = {destroyed: true};
      else f.res.destroyed = true;
    }), {code: "SUBMISSION_PREPARATION_CANCELLED", statusCode: 409});
    assert.equal(f.timers.size, 0); assert.equal(f.res.listenerCount("close"), 0);
  }
});
test("legacy synchronous handoff has no preparation deadline and disconnect means unknown", async () => {
  const f = fixture(); let finish, signal, ended = false;
  const operation = f.prepare(f.res, value => { signal = value; return new Promise(resolve => { finish = resolve; }); }, { preparationOnly: false });
  operation.then(() => { ended = true; }, () => { ended = true; });
  const rejected = assert.rejects(operation, error => error.statusCode === 503 && error.code === "SUBMISSION_RESULT_UNKNOWN"
    && /待核对/.test(error.message) && !/未接收|未发送/.test(error.message));
  await flush(); assert.equal(f.timers.size, 0); f.advance(120000); await flush(); assert.equal(ended, false); assert.equal(signal.aborted, false);
  f.res.emit("close"); await rejected; finish({ completed: true }); await flush();
  assert.equal(f.res.listenerCount("close"), 0);
});
test("an already destroyed response never starts preparation", async () => {
  const f = fixture(); f.res.destroyed = true; let calls = 0;
  await assert.rejects(f.prepare(f.res, () => { calls++; return {}; }), error => error.statusCode === 409);
  assert.equal(calls, 0); assert.equal(f.timers.size, 0); assert.equal(f.res.listenerCount("close"), 0);
});
test("a normal preparation preserves its result and clears its deadline and close listener", async () => {
  const f = fixture(), expected = { model: "synthetic-prepared" };
  assert.equal(await f.prepare(f.res, async () => expected), expected);
  assert.equal(f.timers.size, 0); assert.equal(f.res.listenerCount("close"), 0);
});
