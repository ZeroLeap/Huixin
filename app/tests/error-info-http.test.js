"use strict";

// Real HTTP routing/serialization with in-memory requests. No listening server,
// Relay initialization, prewarm, process, authentication or model calls.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Readable } = require("node:stream");
const { createAppServer } = require("../lib/http");

async function resumeResponse(implementation, body = { clientRequestId: "mh-resume:parent" }) {
  const seen = [];
  const relay = { _backendServices: { synthetic: true }, noModelCalls: false,
    resumeTask(id, input) { seen.push({ id, input }); return implementation(id, input); },
  };
  const server = createAppServer({ relay, port: 0 });
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  req.method = "POST";
  req.url = "/api/tasks/parent/resume";
  req.headers = { host: "127.0.0.1", "content-type": "application/json" };
  req.socket = { remoteAddress: "127.0.0.1" };
  let status, headers, payload;
  const response = {
    writeHead(code, values) { status = code; headers = values; },
    end(value) { payload = Buffer.from(value).toString("utf8"); },
  };
  await server.listeners("request")[0](req, response);
  return { status, headers, body: JSON.parse(payload), payload, seen };
}

test("resume HTTP preserves trusted diagnostics and serializes only the public whitelist", async () => {
  const errorInfo = { category: "rate_limit", httpStatus: 429, retryable: true,
    retryAt: "2026-10-31T03:10:00.000Z", attempts: 2, executionEnded: true };
  const out = await resumeResponse(() => {
    throw Object.assign(new Error("synthetic cooldown"), { statusCode: 409,
      errorInfo: { ...errorInfo, headers: { authorization: "synthetic-must-not-leak" },
        prompt: "synthetic-must-not-leak", response: "synthetic-must-not-leak" },
      headers: { authorization: "synthetic-must-not-leak" },
    });
  });
  assert.equal(out.status, 409);
  assert.equal(out.body.error, "synthetic cooldown");
  assert.deepEqual(out.body.errorInfo, errorInfo);
  assert.equal(out.payload.includes("synthetic-must-not-leak"), false);
  assert.equal(out.headers["Cache-Control"], "no-store");
});

test("resume HTTP keeps unknown native fields unknown despite status-like error text", async () => {
  const out = await resumeResponse(() => {
    throw Object.assign(new Error("synthetic 503 Retry-After: 56 execution stopped"), {
      statusCode: 409, errorInfo: { category: "timeout", executionEnded: null },
    });
  });
  assert.equal(out.status, 409);
  assert.deepEqual(out.body.errorInfo, { category: "timeout", httpStatus: null,
    retryable: null, retryAt: null, attempts: null, executionEnded: null });
});

test("resume HTTP forwards stable action identity and returns the existing continuation", async () => {
  const existing = { id: "already-created-child", status: "running", resumedFrom: "parent" };
  const input = { clientRequestId: "mh-resume:parent", text: "continue from saved checkpoint" };
  const out = await resumeResponse(() => existing, input);
  assert.equal(out.status, 202);
  assert.deepEqual(out.seen, [{ id: "parent", input }]);
  assert.deepEqual(out.body.task, existing);
});
