"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Readable } = require("node:stream");
const { createAppServer } = require("../lib/http");

async function request(url, body, methods) {
  const relay = { _backendServices: { synthetic: true }, ...methods };
  const server = createAppServer({ relay, port: 0 });
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  Object.assign(req, { method: "POST", url, headers: { host: "127.0.0.1", "content-type": "application/json" }, socket: { remoteAddress: "127.0.0.1" } });
  let status, payload;
  await server.listeners("request")[0](req, { writeHead(code) { status = code; }, end(value) { payload = JSON.parse(value); } });
  return { status, payload };
}

test("queued steer HTTP forwards the exact clicked turn and stable delivery identity", async () => {
  const body = { expectedTurnId: "turn-a", clientRequestId: "mh-steer:queue-a" };
  const seen = [];
  const out = await request("/api/tasks/queue-a/steer", body, {
    async steerQueuedTask(id, input) { seen.push({ id, input }); return { steerDelivery: { state: "unknown", requestId: input.clientRequestId } }; },
  });
  assert.equal(out.status, 200); assert.deepEqual(seen, [{ id: "queue-a", input: body }]);
  assert.equal(out.payload.steerDelivery.state, "unknown");
});

test("explicit steer reconciliation has its own HTTP contract and preserves action identity", async () => {
  const body = { requestId: "mh-steer:queue-a", resolution: "accepted", confirmedByUser: true };
  const seen = [];
  const out = await request("/api/tasks/queue-a/steer/resolve", body, {
    resolveQueuedSteer(id, input) { seen.push({ id, input }); return { task: { id, steerDelivery: { state: "accepted" } } }; },
  });
  assert.equal(out.status, 200); assert.deepEqual(seen, [{ id: "queue-a", input: body }]);
  assert.equal(out.payload.task.steerDelivery.state, "accepted");
});

test("unknown steer delivery crosses HTTP as uncertainty without queue fallback or arbitrary fields", async () => {
  const out = await request("/api/sessions/session-a/steer", { text: "guide", expectedTurnId: "turn-a", clientRequestId: "request-a" }, {
    async steer() { throw Object.assign(new Error("receipt unknown"), { statusCode: 409, code: "STEER_DELIVERY_UNKNOWN", deliveryState: "unknown", input: "PRIVATE_INPUT", headers: { token: "PRIVATE_HEADER" } }); },
  });
  assert.equal(out.status, 409);
  assert.deepEqual(out.payload, { error: "receipt unknown", code: "STEER_DELIVERY_UNKNOWN", deliveryState: "unknown" });
});

test("queued preempt HTTP calls relay.preemptQueuedTask and returns updated task state", async () => {
  const seen = [];
  const out = await request("/api/tasks/queue-b/preempt", {}, {
    async preemptQueuedTask(id) { seen.push(id); return { task: { id, status: "running" }, interruptedTaskId: "task-a", stopped: true, tasks: [] }; },
  });
  assert.equal(out.status, 200);
  assert.deepEqual(seen, ["queue-b"]);
  assert.equal(out.payload.stopped, true);
  assert.equal(out.payload.interruptedTaskId, "task-a");
});
