"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { GrokAcpAdapter } = require("../adapters/grok-acp");

const flush = () => new Promise(resolve => setImmediate(resolve));

async function setup(t, timeoutMs = 0) {
  const events = [];
  const adapter = new GrokAcpAdapter({ fake: true, antigravityTransport: "native-acp", onEvent: event => events.push(event) });
  await adapter.start();
  t.after(() => adapter.close());
  const sessionId = adapter.sessionId = "fake-session";
  const turn = adapter.sessionPrompt({ text: "original", sessionId, attemptId: "attempt", timeoutMs });
  const expectedTurnId = adapter.promptToken.id;
  const steer = (overrides, ms) => adapter.turnSteer({ sessionId, expectedTurnId, text: "second", ...overrides }, ms);
  const reply = (index, payload = { result: { stopReason: "end_turn" } }) =>
    adapter.client.ingestLine(JSON.stringify({ id: JSON.parse(adapter.client.written[index]).id, ...payload }));
  return { adapter, turn, steer, reply, events, expectedTurnId };
}

test("only a steer with the current session and logical turn can issue a second prompt", async t => {
  const { adapter, turn, steer, reply } = await setup(t);
  await assert.rejects(adapter.sessionPrompt({ text: "not a steer" }), /in-flight/);
  for (const bad of [{ sessionId: "other" }, { expectedTurnId: "old" }, { turnId: "old" }, { text: " " }]) {
    await assert.rejects(steer(bad), { steerRejected: true });
  }
  const accepted = steer();
  await assert.rejects(steer(), { steerRejected: true });
  assert.equal(adapter.client.written.length, 2);
  reply(0);
  await accepted;
  assert.equal(adapter.sessionCancel(), true);
  assert.equal(JSON.parse(adapter.client.written.at(-1)).method, "session/cancel");
  await assert.rejects(steer(), { steerRejected: true });
  reply(1, { result: { stopReason: "cancelled" } });
  assert.equal((await turn).stopReason, "cancelled");
  await assert.rejects(steer(), { steerRejected: true });
  await adapter.close();
  assert.equal(adapter.sessionCancel(), false);
  assert.equal(new GrokAcpAdapter({}).sessionCancel("unbound"), false);
});

test("an immediate refusal in the same input batch as end_turn wins over an inferred handoff", async t => {
  const { turn, steer, reply } = await setup(t);
  const refused = assert.rejects(steer(), { steerRejected: true, rpcError: { code: -32602, message: "refused" } });
  reply(0);
  reply(1, { error: { code: -32602, message: "refused" } });
  await refused;
  await assert.rejects(steer(), { steerRejected: true });
  assert.equal((await turn).stopReason, "end_turn");
});

test("a replacement completing first cannot let a delayed predecessor close a newer turn", async t => {
  const { adapter, turn, steer, reply, expectedTurnId } = await setup(t);
  const accepted = steer();
  reply(1, { result: { stopReason: "max_tokens" } });
  assert.equal((await accepted).turnId, expectedTurnId);
  assert.equal((await turn).stopReason, "max_tokens");
  const next = adapter.sessionPrompt({ text: "third", timeoutMs: 0 });
  reply(0);
  await flush();
  assert.notEqual(adapter.promptToken.id, expectedTurnId);
  assert.equal(adapter.promptInFlight, true);
  await assert.rejects(steer(), { steerRejected: true });
  reply(2);
  assert.equal((await next).stopReason, "end_turn");
});

test("ack timeout neither frees nor cancels the ongoing native turn", async t => {
  const { adapter, turn, steer, reply } = await setup(t);
  await assert.rejects(steer({}, 5), error => !error.steerRejected && /回执超时/.test(error.message));
  assert.equal(adapter.promptInFlight, true);
  assert.equal(adapter.client.written.length, 2);
  reply(0);
  await flush();
  assert.equal(adapter.promptInFlight, true);
  reply(1);
  assert.equal((await turn).executionEnded, true);
});

test("after RPC timeouts only the replacement can provide late terminal evidence", async t => {
  const { adapter, turn, steer, reply, events } = await setup(t, 20);
  const uncertain = assert.rejects(steer(), /timed out/);
  assert.equal((await turn).executionEnded, null);
  await uncertain;
  const terminals = () => events.filter(event => event.type === "native_terminal");
  reply(0);
  assert.equal(terminals().length, 0);
  assert.equal(adapter.promptInFlight, true);
  reply(1, { result: { stopReason: "cancelled" } });
  assert.equal(terminals().length, 1);
  assert.equal(terminals()[0].params.attemptId, "attempt");
  assert.equal(terminals()[0].outcome.stopReason, "cancelled");
  assert.equal(adapter.promptInFlight, false);
});

test("after two timeouts a late refusal of the replacement cannot release the original", async t => {
  const { adapter, turn, steer, reply, events } = await setup(t, 20);
  const uncertain = assert.rejects(steer(), /timed out/);
  assert.equal((await turn).executionEnded, null);
  await uncertain;
  reply(1, { error: { code: -32602, message: "refused" } });
  assert.equal(events.some(event => event.type === "native_terminal"), false);
  assert.equal(adapter.promptInFlight, true);
  reply(0);
  assert.equal(events.filter(event => event.type === "native_terminal").length, 1);
  assert.equal(adapter.promptInFlight, false);
});
