"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { projectSession } = require("../../remote/lib/protocol.cjs");
const { localSessionSummary, remoteSessionSummary, lightSession } = require("../lib/session-summary");

test("remote preview and pending counts outlive the generation window", () => {
  const session = { id: "session", engine: "codex", model: "x", nativeIds: { codex: "PRIVATE_ID" },
    messages: [{ id: "agent", role: "agent", text: "**Ready** [link](https://example.invalid)",
      approvals: [{ id: "approval", status: "pending", command: "PRIVATE_COMMAND" }] }] };
  for (let i = 1; i < 80; i++) session.messages.push({ id: "u" + i, role: "user", text: "PRIVATE_USER" });
  const before = remoteSessionSummary(session);
  assert.equal(before.generation, projectSession(session).generation);
  session.messages.push({ id: "next", role: "user" });
  const after = remoteSessionSummary(session);
  assert.notEqual(before.generation, after.generation);
  assert.equal(after.generation, projectSession(session).generation);
  assert.equal(after.messages[0].text, "Ready link");
  assert.equal(after.pending.approvals, 1);
  assert.doesNotMatch(JSON.stringify(after), /PRIVATE_|example\.invalid/);
});

test("the two projections count different pending scopes and observe in-place changes", () => {
  const pending = { status: "pending" };
  const last = { id: "a3", role: "agent", memberId: "two", status: "stopping", text: "first",
    userInputs: [pending, { status: "pending", isBlocking: false }],
    interactionRequests: [{ status: "pending", isBlocking: false }, { status: "answered" }] };
  const session = { id: "s", rev: 3, messages: [
    { id: "a1", role: "agent", memberId: "two", status: "completed", approvals: [pending] },
    { id: "a2", role: "agent", memberId: "one", status: "streaming", approvals: [pending] },
    last, { id: "user", role: "user", memberId: "other" },
  ] };
  const local = localSessionSummary(session);
  const remote = remoteSessionSummary(session);
  assert.deepEqual(local._memberIds, ["two", "one"]);
  assert.equal(local._lastAgent.id, "a3");
  assert.deepEqual(local._pending, { approvals: 1, inputs: 2, blockingInputs: 1, interactions: 1, blockingInteractions: 0 });
  assert.deepEqual(remote.pending, { approvals: 2, inputs: 2, interactions: 1 });
  last.text = "second";
  last.status = "completed";
  pending.status = "answered";
  assert.equal(localSessionSummary(session)._pending.inputs, 0);
  assert.equal(remoteSessionSummary(session).messages[0].text, "second");
  assert.equal(remoteSessionSummary(session).pending.approvals, 0);
  assert.equal(remote.messages[0].text, "first");
  assert.equal(local._lastAgent.status, "stopping");
});

test("summaries never walk tool bodies, native history bodies or previous previews", () => {
  const hidden = { get text() { throw Error("body touched"); }, get tools() { throw Error("tool touched"); } };
  const history = { id: "nh", nativeId: "internal", coverage: { history: "partial", truncated: true, payload: hidden },
    get messages() { throw Error("history touched"); } };
  const session = { id: "s", nativeHistory: history, nativeHistories: { codex: history }, draft: " draft ",
    messages: [null, hidden, { role: "agent", id: "last", text: "x".repeat(1000) }] };
  const local = localSessionSummary(session);
  assert.equal(local._hasDraft, true);
  assert.equal(local._lastAgent.text, "");
  assert.deepEqual(local.nativeHistory.coverage, { history: "partial", truncated: true });
  assert.equal(local.nativeHistories.codex.nativeId, "internal");
  const remote = remoteSessionSummary(session);
  assert.equal(remote.messages[0].text.length, 140);
  assert.doesNotMatch(JSON.stringify(remote), /internal|draft|nativeHistor/);
  assert.deepEqual(lightSession({ id: "s", get messages() { throw Error("history touched"); } }),
    { id: "s", light: true, rev: null, updatedAt: null, parentSessionId: null });
});

test("non-scalar identifiers cannot smuggle nested content into a directory row", () => {
  const object = { nested: "PRIVATE_BODY" };
  const session = { id: "s", spaceId: object, memberId: object, updatedAt: object, parentSessionId: "p",
    groupLane: { parentSessionId: "p", memberId: object }, nativeIds: { codex: object }, project: { id: "p", label: "P", object } };
  for (const project of [lightSession, localSessionSummary, remoteSessionSummary]) {
    assert.doesNotMatch(JSON.stringify(project(session)), /PRIVATE_BODY/);
  }
});

test("local and remote summaries each read the history once, light rows do not read it", () => {
  const history = Array.from({ length: 2048 }, (_, i) => ({
    id: "a" + i, role: "agent", memberId: "member" + (i % 4), status: "completed",
  }));
  let reads = 0;
  const messages = new Proxy(history, { get(target, key, receiver) {
    if (typeof key === "string" && /^\d+$/.test(key)) reads++;
    return Reflect.get(target, key, receiver);
  } });
  const session = { id: "s", messages };
  lightSession(session);
  assert.equal(reads, 0);
  for (const project of [localSessionSummary, remoteSessionSummary]) {
    reads = 0;
    project(session);
    assert.equal(reads, history.length);
  }
});
