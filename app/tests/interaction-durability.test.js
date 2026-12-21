"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { attachInteractionRequests } = require("../lib/interaction-requests");

function fixture(t, timeoutMs = 60000) {
  const message = { id: "m", status: "streaming", interactionRequests: [] };
  const session = { id: "s", messages: [message], rev: 1, updatedAt: "initial" };
  const job = {
    sessionId: session.id, nativeId: "thread", turnId: "turn", agentMsgId: "m",
    adapter: { client: {} }, protocol: "codex", engine: "codex", consumeEvents: true,
    pendingInteractionRequests: new Map(), interactionRequestIds: new Set(),
  };
  const events = [];
  const relay = {
    getSession: () => session, getJob: () => job, store: { state: { sessions: { s: session } } },
    now: () => "now", touchSession(s) { s.rev++; s.updatedAt = "now"; },
    interactionTimeoutMs: timeoutMs,
    saveNow() {
      if (relay.fail) throw Object.assign(new Error("save failed"), { code: "STORE_DURABILITY_FAILED" });
      events.push("save:" + message.interactionRequests.at(-1).status);
      assert.doesNotMatch(JSON.stringify(session), /ANSWER-CANARY/);
    },
    persistControlState() {
      try { relay.saveNow(); return { persisted: true }; }
      catch (error) {
        if (error.code !== "STORE_DURABILITY_FAILED") throw error;
        events.push("storage-failed");
        return { persisted: false, code: error.code };
      }
    },
    emitSession() { events.push("emit:" + message.interactionRequests.at(-1).status); },
    recordRuntimeWarning(id, code) { events.push("warning:" + code); },
  };
  attachInteractionRequests(relay);
  t.after(() => {
    for (const p of job.pendingInteractionRequests.values()) clearTimeout(p.timer);
  });
  function start(permission = false) {
    return relay._waitInteractionRequest("s", "codex", {
      id: 1, method: permission ? "item/permissions/requestApproval" : "mcpServer/elicitation/request",
      params: {
        threadId: "thread", turnId: "turn", itemId: "i", permissions: { network: { enabled: true } },
        serverName: "fixture", mode: "form", message: "test",
        requestedSchema: { type: "object", properties: { note: { type: "string" } } },
      },
    }, job.adapter);
  }
  return { relay, job, session, message, events, start };
}

for (const permission of [false, true]) {
  test((permission ? "permission" : "form") + " answer is retryable after a failed save and resolves once after commit", async (t) => {
    const { relay, job, session, message, events, start } = fixture(t);
    const rpc = start(permission);
    const card = message.interactionRequests[0];
    const pending = job.pendingInteractionRequests.get(card.id);
    const resolve = pending.resolve;
    pending.resolve = result => { events.push("resolve"); resolve(result); };
    const body = permission ? { action: "accept", scope: "session", permissions: card.permissions }
      : { action: "accept", content: { note: "ANSWER-CANARY" } };
    const submit = () => relay.respondInteractionRequest("s", card.id, body);
    session.updatedAt = "before";
    const before = JSON.stringify(session);
    relay.fail = true;
    assert.throws(submit, { code: "STORE_DURABILITY_FAILED" });
    assert.deepEqual(events, ["save:pending", "emit:pending"]);
    assert.equal(JSON.stringify(session), before);
    assert.equal(job.pendingInteractionRequests.get(card.id), pending);
    relay.fail = false;
    assert.equal(submit().status, "answered");
    assert.deepEqual(await rpc, permission ? { scope: "session", permissions: card.permissions }
      : { action: "accept", content: body.content, _meta: null });
    assert.throws(submit, { statusCode: 409 });
    assert.deepEqual(events.slice(2), ["save:answered", "resolve", "emit:answered"]);
    assert.equal(job.pendingInteractionRequests.size, 0);
  });
}

test("failed registration releases the card, timer and request key", async (t) => {
  const { relay, job, message, start } = fixture(t);
  relay.fail = true;
  await assert.rejects(async () => start(), { code: "STORE_DURABILITY_FAILED" });
  assert.equal(job.pendingInteractionRequests.size, 0);
  assert.equal(job.interactionRequestIds.size, 0);
  assert.deepEqual(message.interactionRequests, []);
  relay.fail = false;
  const rpc = start();
  relay._expireInteractionRequests(job, "stop");
  assert.equal((await rpc).action, "cancel");
});

for (const answered of [false, true]) {
  test("timeout cancels safely during a storage outage, failed answer = " + answered, { timeout: 2000 }, async (t) => {
    const { relay, job, message, events, start } = fixture(t, 20);
    const rpc = start();
    const card = message.interactionRequests[0];
    relay.fail = true;
    const submit = () => relay.respondInteractionRequest("s", card.id, { action: "accept", content: {} });
    if (answered) assert.throws(submit, { code: "STORE_DURABILITY_FAILED" });
    assert.equal((await rpc).action, "cancel");
    assert.equal(card.decisionReason, "timeout");
    assert.equal(job.pendingInteractionRequests.size, 0);
    assert.deepEqual(events.slice(2), ["storage-failed", "emit:expired"]);
    assert.throws(submit, { statusCode: 409 });
  });
}

test("unexpected timeout persistence error is reported without escaping the timer", { timeout: 2000 }, async (t) => {
  const { relay, job, message, events, start } = fixture(t, 20);
  const rpc = start();
  relay.persistControlState = () => { throw new Error("unexpected write failure"); };
  assert.equal((await rpc).action, "cancel");
  assert.equal(message.interactionRequests[0].status, "expired");
  assert.equal(job.pendingInteractionRequests.size, 0);
  assert.equal(events.at(-1), "warning:INTERACTION_TIMEOUT_PUBLISH_FAILED");
});

test("failed SSE delivery after commit does not invite duplicate submission", async (t) => {
  const { relay, message, events, start } = fixture(t);
  const rpc = start();
  relay.emitSession = () => { throw new Error("SSE failed"); };
  const submit = () => relay.respondInteractionRequest("s", message.interactionRequests[0].id, { action: "decline" });
  assert.equal(submit().status, "answered");
  assert.equal((await rpc).action, "decline");
  assert.equal(events.at(-1), "warning:INTERACTION_BROADCAST_FAILED");
  assert.throws(submit, { statusCode: 409 });
});
