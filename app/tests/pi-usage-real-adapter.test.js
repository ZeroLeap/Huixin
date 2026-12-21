"use strict";

// What a Pi turn is recorded as having spent, through the real adapter, Relay
// and the usage report the page reads.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { piFixture, levels } = require("./helpers/pi-real-adapter");

const end = (session, usage, stopReason = "stop", text = "done") =>
  session.listener({ type: "message_end", message: { role: "assistant", content: text ? [{ type: "text", text }] : [], stopReason, usage } });
const reply = (session) => session.messages.at(-1);

test("a turn with two model calls and a prompt cache is counted once, with the cache inside the prompt and not twice", async (t) => {
  const f = await piFixture(t, [{ id: "m", reasoning: levels(["low", "high"], "low") }]);
  const session = f.create("m");
  f.sdk.script = async (sdkSession) => {
    // Back the normalized SDK buckets with actual observer wire evidence;
    // SDK-only zero-filled counters are no longer proof of a known cache rate.
    const raw = async (prompt, output, read, write, stop) => {
      const fetch = f.adapters.at(-1).requestObservation.wrapFetch(async () => new Response("data: " + JSON.stringify({
        choices: [{ delta: {}, finish_reason: stop }], usage: { prompt_tokens: prompt, completion_tokens: output,
          prompt_tokens_details: { cached_tokens: read, cache_write_tokens: write } },
      }) + "\n\ndata: [DONE]\n\n"));
      const response = await fetch("https://synthetic.invalid/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: [] }) });
      await response.text();
    };
    await raw(550, 10, 400, 50, "tool_calls");
    end(sdkSession, { input: 100, output: 10, cacheRead: 400, cacheWrite: 50, totalTokens: 560, reasoning: 4 }, "toolUse", "");
    await raw(570, 30, 550, 0, "stop");
    end(sdkSession, { input: 20, output: 30, cacheRead: 550, cacheWrite: 0, totalTokens: 600, reasoning: 6 });
  };
  await f.relay.send(session.id, "one");
  assert.deepEqual(reply(session).usage, { inputTokens: 120, outputTokens: 40, totalTokens: 1160, cachedInputTokens: 950, cacheWriteInputTokens: 50,
    reasoningOutputTokens: 10, usageComplete: true, usageSource: "pi_turn", inputIncludesCached: false,
    cacheAccounting: { version: 1, basis: "provider_request_observer", requestCount: 2, coverageComplete: true, complete: true,
      promptInputTokens: 1120, freshInputTokens: 120, cachedInputTokens: 950, cacheWriteInputTokens: 50,
      promptKnown: true, freshKnown: true, readKnown: true, writeKnown: true } });

  const report = f.relay.getUsage({ sessionId: session.id });
  assert.equal(report.totals.totalTokens, 1160);
  assert.equal(report.totals.promptInputTokens, 1120, "fresh 120 + cache read 950 + cache write 50");
  assert.equal(report.totals.freshInputTokens, 120);
  assert.equal(report.totals.cacheHitReadTokens, 950);
  assert.equal(report.totals.outputTokens, 40, "reasoning tokens are part of the output, not added to it");
  assert.equal(report.totals.recordedTurns, 1);
  assert.equal(report.totals.partialTurns, 0);
  assert.equal(report.daily.length, 1);
  assert.equal(report.daily[0].totals.totalTokens, 1160);
});

test("no usage is unknown, a suspicious all-zero report and a failed turn are partial; none of them is shown as a measured zero", async (t) => {
  const f = await piFixture(t, [{ id: "m" }]);
  const session = f.create("m");
  f.sdk.script = (sdkSession) => end(sdkSession, undefined);
  await f.relay.send(session.id, "provider reports nothing");
  assert.equal(reply(session).status, "completed");
  assert.equal(reply(session).usage, null);

  f.sdk.script = (sdkSession) => end(sdkSession, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 });
  await f.relay.send(session.id, "provider reports zeros for a real answer");
  assert.equal(reply(session).usage.usageComplete, false);

  f.sdk.script = (sdkSession) => { end(sdkSession, { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110 }, "toolUse", ""); throw new Error("synthetic provider failure"); };
  await f.relay.send(session.id, "fails after its first call").catch(() => {});
  assert.equal(reply(session).status, "failed");
  assert.equal(reply(session).usage.totalTokens, 110, "what was spent before the failure is kept");
  assert.equal(reply(session).usage.usageComplete, false);

  const totals = f.relay.getUsage({ sessionId: session.id }).totals;
  assert.deepEqual([totals.recordedTurns, totals.unknownTurns, totals.partialTurns, totals.totalTokens], [2, 1, 2, 110]);
});

test("the usage report names a Pi model source the way the user named it, and keeps the id once the source is gone", async (t) => {
  const f = await piFixture(t, [{ id: "m" }], { source: { name: "办公室中转" } });
  const session = f.create("m");
  await f.relay.send(session.id, "one");
  const row = () => f.relay.getUsage({ sessionId: session.id }).models.find(model => model.engine === "pi");
  assert.equal(row().sourceName, "办公室中转");
  assert.equal(row().sourceConnectionId, f.source.id);
  assert.equal(row().model, "m");

  await f.sources.remove(f.source.id);
  assert.equal(row().sourceName, f.source.id);
});
