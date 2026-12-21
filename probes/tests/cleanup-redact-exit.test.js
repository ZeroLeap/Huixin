"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { runWithCleanup, exitCodeForStatus } = require("../lib/exit");
const { redact, redactString, redactError } = require("../lib/redact");
const { evaluateInterrupt } = require("../lib/handoff-eval");
const { statusDespiteSideEffects } = require("../lib/status");

class FakeAdapter {
  constructor(opts = {}) {
    this.closeCalls = 0;
    this.closed = false;
    this.hang = Boolean(opts.hang);
  }
  async close() {
    this.closeCalls += 1;
    this.closed = true;
    return { closeRequested: true, exited: !this.hang, processExitConfirmed: !this.hang, exitCode: this.hang ? null : 0 };
  }
}

test("cleanup runs on success, failure, and throw; close is not process-exit proof", async () => {
  const a = new FakeAdapter();
  await runWithCleanup(a, async () => "ok");
  assert.equal(a.closeCalls, 1);

  const b = new FakeAdapter();
  await assert.rejects(() => runWithCleanup(b, async () => { throw new Error("boom"); }));
  assert.equal(b.closeCalls, 1);

  const c = new FakeAdapter({ hang: true });
  const closeResult = await runWithCleanup(c, async (ad) => ad.close());
  assert.equal(c.closeCalls, 2);
  assert.equal(closeResult.processExitConfirmed, false);
});

test("BLOCKED PENDING_VERIFY NOT_RUN FAIL are non-zero exit codes", () => {
  assert.equal(exitCodeForStatus("PASS"), 0);
  for (const s of ["FAIL", "BLOCKED", "PENDING_VERIFY", "NOT_RUN", "UNSUPPORTED"]) {
    assert.notEqual(exitCodeForStatus(s), 0);
  }
});

test("file change cannot override failed or timed-out turns", () => {
  assert.equal(statusDespiteSideEffects({ waitError: "timeout", failed: false, wouldPass: true }), "PENDING_VERIFY");
  assert.equal(statusDespiteSideEffects({ waitError: null, failed: true, wouldPass: true }), "PENDING_VERIFY");
  assert.equal(statusDespiteSideEffects({ waitError: null, failed: false, wouldPass: true }), "PASS");
});

test("interrupt without confirmation stays PENDING_VERIFY and records side effects separately", () => {
  const pending = evaluateInterrupt({ stopRequested: true, confirmedStatus: null, waitError: "timeout" });
  assert.equal(pending.status, "PENDING_VERIFY");
  const pass = evaluateInterrupt({ stopRequested: true, confirmedStatus: "interrupted" });
  assert.equal(pass.status, "PASS");
});

test("redact covers password=, Cookie, URL userinfo, and nested/serialized secrets", () => {
  const text = [
    "password=hunter2",
    "Cookie: session=abc123",
    "https://user:s3cret@example.com/x",
    "https://example.com/?token=abc&x=1",
  ].join("\n");
  const out = redactString(text);
  assert.equal(out.includes("hunter2"), false);
  assert.equal(out.includes("session=abc123"), false);
  assert.equal(out.includes("s3cret"), false);
  assert.equal(out.includes("token=abc"), false);
  assert.match(out, /\[REDACTED\]/);

  const nested = redact({
    ok: true,
    auth: { password: "nested-secret" },
    blob: JSON.stringify({ token: "serialized-token-value" }),
  });
  assert.equal(nested.auth.password, "[REDACTED]");
  assert.equal(String(nested.blob).includes("serialized-token-value"), false);

  const err = redactError({ message: "failed password=oops", stack: "Error: password=oops\n at x" });
  assert.equal(err.message.includes("oops"), false);
});
