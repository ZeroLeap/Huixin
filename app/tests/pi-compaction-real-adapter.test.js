"use strict";

// Context compaction on Pi, through the real adapter and Relay: the manual
// /compact command, the automatic one before a prompt, what each is recorded
// as having spent, and whether the conversation shows that it happened.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { piFixture, levels } = require("./helpers/pi-real-adapter");

const reply = (session) => session.messages.at(-1);
const steps = (message) => ((message.execution && message.execution.items) || []).filter(item => item.type === "contextCompaction");
const compact = (f, session) => f.relay.executeNativeCommand(session.id, { engine: "pi", command: "compact",
  expectedBinding: f.relay.listNativeCommands({ engine: "pi", sessionId: session.id }).binding });

async function started(t, models = [{ id: "m", reasoning: levels(["low", "high"], "low") }]) {
  const f = await piFixture(t, models);
  const session = f.create("m");
  f.sdk.context = { tokens: 5000, contextWindow: 32768 };
  await f.relay.send(session.id, "one");
  const trigger = reply(session).piContextSnapshot.effective.compaction.triggerTokens;
  return { f, session, trigger };
}

test("manual /compact compacts once, records what the summary cost and leaves the conversation usable", async (t) => {
  const { f, session } = await started(t);
  const result = await compact(f, session);
  assert.equal(result.command.status, "completed");
  assert.equal(f.sdk.compactions, 1);
  assert.equal(reply(session).text, "原生上下文压缩已完成");
  assert.deepEqual([reply(session).usage.totalTokens, reply(session).usage.usageComplete], [960, true]);
  assert.equal(reply(session).contextUsage.usedTokens, 1250, "the meter shows the compacted size");
  assert.equal(f.prompts().length, 1, "compaction is not sent to the model as a user prompt");

  await f.relay.send(session.id, "two");
  assert.equal(reply(session).status, "completed");
  assert.deepEqual(f.prompts().map(prompt => prompt.text), ["one", "two"]);
});

test("a context over the threshold is compacted before the prompt, and the turn shows it and includes its cost", async (t) => {
  const { f, session, trigger } = await started(t);
  f.sdk.context = { tokens: trigger + 10, contextWindow: 32768 };
  await f.relay.send(session.id, "two");
  const message = reply(session);
  assert.equal(message.status, "completed");
  assert.equal(f.sdk.compactions, 1);
  assert.deepEqual([message.usage.totalTokens, message.usage.usageComplete, message.usage.compactionUsageIncluded], [1080, true, true], "summary 960 + answer 120");
  assert.equal(steps(message).length, 1, "one compaction, reported by both the adapter and the SDK, is one step");
  assert.equal(steps(message)[0].status, "done");
  assert.match(steps(message)[0].detail, /发送前自动压缩；已完成/);
  assert.equal(message.execution.counts.tools, 0, "a compaction is not a tool call");
  assert.deepEqual(f.prompts().map(prompt => prompt.text), ["one", "two"], "the user's message is sent once, after compacting");
});

test("a failed automatic compaction does not lose the message: the turn runs, says so, and is not billed as complete", async (t) => {
  const { f, session, trigger } = await started(t);
  f.sdk.context = { tokens: trigger + 10, contextWindow: 32768 };
  f.sdk.compact = async () => { throw new Error("synthetic summary failure"); };
  await f.relay.send(session.id, "two");
  const message = reply(session);
  assert.equal(message.status, "completed");
  assert.equal(message.text, "done");
  assert.equal(message.usage.usageComplete, false);
  assert.equal(steps(message).length, 1);
  assert.equal(steps(message)[0].status, "failed");
  assert.match(steps(message)[0].detail, /压缩失败：synthetic summary failure。上下文没有压缩/);
  assert.equal(f.relay.getUsage({ sessionId: session.id }).totals.partialTurns, 1);
});

test("a failed manual /compact says why and does not leave the conversation stuck", async (t) => {
  const { f, session } = await started(t);
  f.sdk.compact = async () => { throw new Error("synthetic summary failure"); };
  const result = await compact(f, session);
  assert.equal(result.command.status, "failed");
  assert.equal(reply(session).text, "原生上下文压缩失败");
  assert.match(reply(session).error, /synthetic summary failure/);
  assert.deepEqual([session.busy, session.stopState, Boolean(f.relay.getJob(session.id))], [false, null, false]);
  f.sdk.compact = null;
  await f.relay.send(session.id, "two");
  assert.equal(reply(session).status, "completed");
});

test("/compact still works when the conversation's saved thinking level is one the model no longer takes", async (t) => {
  const { f, session } = await started(t);
  await f.relay.send(session.id, "two", { effort: "high" });
  assert.equal(session.enginePrefs.pi.effort, "high");
  // The same source now offers only "low"; the conversation is rebound to it.
  await f.edit([{ id: "m", reasoning: levels(["low"], "low") }]);
  assert.equal((await f.relay.rebindPiSource(session.id)).changed, true);
  // Straight after the rebind, before any ordinary turn: the last turn's policy
  // snapshot still names the old source revision.
  const result = await compact(f, session);
  assert.equal(result.command.status, "completed", "the stale level is inherited, not something the user just asked for");
  assert.equal(session.enginePrefs.pi.effort, null);
  await f.relay.send(session.id, "three");
  assert.deepEqual([reply(session).status, reply(session).effort], ["completed", "low"]);
});
