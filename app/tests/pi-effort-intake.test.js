"use strict";

// Reasoning effort on Pi, checked against the real adapter. An effort the model
// cannot take used to be saved into the conversation first and then fail inside
// the turn with an English message, after which every later message in that
// conversation failed the same way.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { piFixture, levels } = require("./helpers/pi-real-adapter");

const MODELS = [
  { id: "three-levels", reasoning: levels(["low", "medium", "high"], "medium") },
  { id: "no-levels" },
];
const reply = (session) => session.messages.at(-1);

test("the effort that reaches the model is the one asked for, the one kept, or the model default", async (t) => {
  const f = await piFixture(t, MODELS);
  const session = f.create("three-levels");
  await f.relay.send(session.id, "one");
  await f.relay.send(session.id, "two", { effort: "high" });
  await f.relay.send(session.id, "three");
  await f.relay.send(session.id, "four", { effort: null });
  assert.deepEqual(f.prompts().map(call => call.thinkingLevel), ["medium", "high", "high", "medium"]);
  assert.deepEqual(session.messages.filter(m => m.role === "agent").map(m => m.effort), ["medium", "high", "high", "medium"]);
});

test("an effort the model cannot take is refused before anything is saved, and the conversation keeps working", async (t) => {
  const f = await piFixture(t, MODELS);
  const session = f.create("three-levels");
  await f.relay.send(session.id, "one", { effort: "high" });
  const before = session.messages.length;

  await assert.rejects(f.relay.send(session.id, "two", { effort: "xhigh" }),
    (err) => err.statusCode === 400 && /不支持思考强度「xhigh」/.test(err.message) && /low、medium、high/.test(err.message));
  assert.equal(session.messages.length, before, "no failed turn is left in the conversation");
  assert.equal(session.effort, "high", "the earlier choice is still the saved one");
  assert.equal(session.enginePrefs.pi.effort, "high");

  await f.relay.send(session.id, "three");
  assert.equal(reply(session).status, "completed");
  assert.equal(f.prompts().at(-1).thinkingLevel, "high");

  const plain = f.create("no-levels");
  await assert.rejects(f.relay.send(plain.id, "one", { effort: "high" }), (err) => err.statusCode === 400 && /没有登记可调的思考强度/.test(err.message));
  await f.relay.send(plain.id, "two");
  assert.equal(reply(plain).status, "completed");
});

test("an inherited effort the model cannot take falls back to the model default instead of failing every message", async (t) => {
  const f = await piFixture(t, MODELS);
  // An agent-wide default chosen for some other model.
  f.relay.patchSettings({ agentDefaults: { pi: { effort: "xhigh" } } });
  const fresh = f.create("three-levels");
  await f.relay.send(fresh.id, "one");
  assert.equal(reply(fresh).status, "completed");
  assert.equal(f.prompts().at(-1).thinkingLevel, "medium");

  // A conversation saved by an earlier build with an effort that never worked.
  const stuck = f.create("three-levels");
  stuck.effort = "xhigh";
  stuck.enginePrefs = { pi: { model: "three-levels", effort: "xhigh" } };
  await f.relay.send(stuck.id, "one");
  assert.equal(reply(stuck).status, "completed");
  assert.equal(f.prompts().at(-1).thinkingLevel, "medium");
  assert.equal(stuck.effort, null, "the unusable saved choice is cleared, so the page stops showing it");
  assert.equal(stuck.enginePrefs.pi.effort, null);
});

test("queued messages follow the same rule", async (t) => {
  const f = await piFixture(t, MODELS);
  const session = f.create("three-levels");
  const input = { sessionId: session.id, engine: "pi", model: "three-levels", sourceConnectionId: f.source.id, sourceConnectionRevision: f.revision() };
  assert.throws(() => f.relay.enqueueTask({ ...input, text: "refused", effort: "xhigh" }),
    (err) => err.statusCode === 400 && /不支持思考强度「xhigh」/.test(err.message));
  assert.equal(Object.keys(f.relay.store.state.tasks).length, 0, "nothing was queued");

  f.relay.patchSettings({ agentDefaults: { pi: { effort: "xhigh" } } });
  const inherited = await f.settled(f.relay.enqueueTask({ ...input, text: "inherited" }).id);
  assert.equal(inherited.status, "completed");
  assert.equal(inherited.input.effort, null);
  assert.equal(f.prompts().at(-1).thinkingLevel, "medium");

  const chosen = await f.settled(f.relay.enqueueTask({ ...input, text: "chosen", effort: "low" }).id);
  assert.equal(chosen.status, "completed");
  assert.equal(f.prompts().at(-1).thinkingLevel, "low");
});

test("a team run with a member whose effort the model cannot take is refused before its first step", async (t) => {
  const f = await piFixture(t, MODELS);
  const parent = f.create("three-levels");
  const step = (extra) => ({ engine: "pi", model: "three-levels", sourceConnectionId: f.source.id, sourceConnectionRevision: f.revision(), executionMode: "project", ...extra });
  assert.throws(() => f.relay.createWorkflow({ sessionId: parent.id, goal: "synthetic goal", autoStart: true,
    steps: [step({ role: "写作", text: "first", effort: "low" }), step({ role: "审稿", text: "second", effort: "xhigh" })] }),
    (err) => err.statusCode === 400 && /第 2 步（审稿）/.test(err.message) && /不支持思考强度「xhigh」/.test(err.message));
  assert.equal(Object.keys(f.relay.store.state.workflows).length, 0, "no half-started run is left behind");
  assert.equal(Object.keys(f.relay.store.state.tasks).length, 0);
  assert.equal(f.prompts().length, 0, "the first member did not run either");
});
