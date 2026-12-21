"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { usageFromNative } = require("../lib/turn-view");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { GrokAcpAdapter } = require("../../probes/adapters/grok-acp");
const { CodexAppServerAdapter } = require("../../probes/adapters/codex-app-server");
const { loadState } = require("../lib/store");
const { replyMethod, waitUntil } = require("./helpers");

const scope = { engine: "grok", protocol: "acp", nativeId: "session-a", sessionId: "session-a", turnId: "prompt-a" };
const wholePrompt = { inputTokens: 100, outputTokens: 20, totalTokens: 120, cachedReadTokens: 60,
  cacheCreationTokens: 10, reasoningTokens: 5, modelCalls: 2, costUsdTicks: 0,
  modelUsage: { model: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } } };
const result = usage => ({ result: { stopReason: "end_turn", _meta: { sessionId: "session-a", promptId: "prompt-a", requestId: "prompt-a",
  inputTokens: 7, outputTokens: 3, totalTokens: 99999, cachedReadTokens: 2, reasoningTokens: 1, ...(usage === undefined ? {} : { usage }) } } });
const expected = { inputTokens: 100, outputTokens: 20, totalTokens: 120, cachedInputTokens: 60,
  cacheWriteInputTokens: 10, reasoningOutputTokens: 5, usageComplete: true, usageSource: "grok_prompt" };

test("Grok prompt response uses whole-prompt _meta.usage, not last-call siblings or per-model rows", () => {
  assert.deepEqual(usageFromNative(result(wholePrompt), [], scope), expected);
});
test("Grok missing whole-prompt ledger retains explicitly partial last-call counts and never its ambiguous total", () => {
  assert.deepEqual(usageFromNative(result(), [], scope), { inputTokens: 7, outputTokens: 3, cachedInputTokens: 2,
    reasoningOutputTokens: 1, usageComplete: false, usageSource: "grok_last_call" });
});
test("Grok context usage_update is not billable turn tokens and cannot override a prompt result", () => {
  const events = [{ type: "notification", method: "session/update", params: { sessionId: "session-a", update: {
    sessionUpdate: "usage_update", used: 100000, size: 200000, cost: { amount: 7, currency: "USD" }, usage: { inputTokens: 900000 } } } }];
  assert.deepEqual(usageFromNative(result(wholePrompt), events, scope), expected);
  assert.equal(usageFromNative({}, events, scope), null);
});
test("Grok durable result snapshots bind session and prompt and do not add replay duplicates", () => {
  const event = { type: "notification", method: "_x.ai/session/update", params: { sessionId: "session-a",
    update: { sessionUpdate: "turn_completed", prompt_id: "prompt-a", usage: wholePrompt } } };
  const other = structuredClone(event); other.params.sessionId = "other"; other.params.update.usage.inputTokens = 900;
  const stale = structuredClone(event); stale.params.update.prompt_id = "old-prompt";
  assert.deepEqual(usageFromNative({}, [event, event, other, stale], scope), expected);
  assert.equal(usageFromNative({}, [other, stale], scope), null);
  const foreignResult = result(wholePrompt); foreignResult.result._meta.sessionId = "other";
  assert.equal(usageFromNative(foreignResult, [], scope), null);
  foreignResult.result.usage = { inputTokens: 8888 };
  assert.equal(usageFromNative(foreignResult, [], scope), null);
  const wrongPrompt = result(wholePrompt); wrongPrompt.result._meta.promptId = "old-prompt";
  assert.equal(usageFromNative(wrongPrompt, [], scope), null);
  const missingSession = result(wholePrompt); delete missingSession.result._meta.sessionId;
  assert.equal(usageFromNative(missingSession, [], scope), null);
});
test("reported zero remains zero and incomplete native usage remains explicitly partial", () => {
  const zero = { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedReadTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0 };
  const usage = usageFromNative(result({ ...zero, usageIsIncomplete: true }), [], scope);
  assert.deepEqual(usage, { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: 0,
    cacheWriteInputTokens: 0, reasoningOutputTokens: 0, usageComplete: false, usageSource: "grok_prompt" });
  assert.deepEqual(usageFromNative(result({ cachedReadTokens: 0 }), [], scope), {
    cachedInputTokens: 0, usageComplete: false, usageSource: "grok_prompt" });
});
test("Codex usage matches exact thread and turn, keeps last snapshot zeros and ignores cumulative total", () => {
  const codexScope = { engine: "codex", protocol: "codex", nativeId: "thread-a", turnId: "turn-a" };
  const event = { type: "notification", method: "thread/tokenUsage/updated", params: { threadId: "thread-a", turnId: "turn-a",
    tokenUsage: { last: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, total: { inputTokens: 8000, totalTokens: 9000 } } } };
  const foreign = structuredClone(event); foreign.params.threadId = "thread-b"; foreign.params.tokenUsage.last.inputTokens = 50;
  const stale = structuredClone(event); stale.params.turnId = "turn-old";
  assert.deepEqual(usageFromNative({}, [event, foreign, stale], codexScope), { inputTokens: 0, outputTokens: 0, totalTokens: 0,
    usageComplete: false, usageSource: "codex_last_call" });
  assert.equal(usageFromNative({}, [foreign, stale], codexScope), null);
  assert.equal(usageFromNative({}, [event], { engine: "codex", nativeId: "thread-a" }), null);
  assert.equal(usageFromNative({}, [event], { engine: "grok", nativeId: "thread-a", turnId: "turn-a" }), null);
});
test("nested native cache/reasoning details are subsets and repeated snapshots are not summed", () => {
  const usage = usageFromNative({ usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14,
    input_tokens_details: { cached_tokens: 6 }, output_tokens_details: { reasoning_tokens: 2 } } }, []);
  assert.deepEqual(usage, { inputTokens: 10, outputTokens: 4, totalTokens: 14, cachedInputTokens: 6, reasoningOutputTokens: 2 });
  const event = { type: "notification", method: "thread/tokenUsage/updated", params: { threadId: "t", turnId: "u",
    tokenUsage: { last: { inputTokens: 3, outputTokens: 2, totalTokens: 5 }, total: { totalTokens: 5000 } } } };
  assert.equal(usageFromNative({}, [event, event], { engine: "codex", nativeId: "t", turnId: "u" }).totalTokens, 5);
});
test("usage numeric fields reject negative, noninteger or nonnumeric data rather than manufacturing zeros", () => {
  assert.equal(usageFromNative({ usage: { inputTokens: -1, outputTokens: "3", totalTokens: 1.1 } }, []), null);
  assert.equal(usageFromNative({ start: { usage: { inputTokens: 8000, outputTokens: 1000 } } }, [], scope), null,
    "a pre-prompt start response is not observed consumption for the new prompt");
});

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-usage-native-"));
  const holders = [];
  const relay = createRelay({ dataDir, artifactTimer: false, skillRoots: [], mcpSources: [], schedules: { timer: false }, resolveEngines: () => [],
    harnessScanner: { peek: () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), async close() {} },
    createGrok(options) { const adapter = new GrokAcpAdapter({ ...options, fake: true }); holders.push(adapter); return adapter; },
    createCodex(options) { const adapter = new CodexAppServerAdapter({ ...options, fake: true }); holders.push(adapter); return adapter; },
  });
  relay.patchSettings({ autoCollectArtifacts: false });
  t.after(async () => { await relay.close(); assert.equal(path.dirname(path.resolve(dataDir)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(dataDir).startsWith("mh-usage-native-")); fs.rmSync(dataDir, { recursive: true, force: true }); });
  return { relay, dataDir, holders };
}

test("production Grok adapter through relay/store/HTTP records prompt tokens without a real CLI or model", async t => {
  const { relay, dataDir, holders } = fixture(t);
  const session = relay.createSession({ project: dataDir, engine: "grok", executionMode: "read-only" });
  const sending = relay.send(session.id, "Synthetic response fixture");
  sending.catch(() => {});
  await waitUntil(() => holders[0]?.client);
  const adapter = holders[0], answered = new Set();
  await replyMethod(adapter, "initialize", { protocolVersion: 1, agentCapabilities: {} }, answered);
  await replyMethod(adapter, "session/new", { sessionId: "session-a" }, answered);
  await replyMethod(adapter, "session/prompt", result(wholePrompt).result, answered);
  await sending;
  const message = relay.getSession(session.id).messages.find(m => m.role === "agent");
  assert.equal(message.status, "completed");
  assert.deepEqual(message.usage, expected);
  const stored = loadState(dataDir);
  assert.deepEqual(stored.sessions[session.id].messages.find(m => m.id === message.id).usage, expected);
  const server = createAppServer({ relay, publicDir: path.join(__dirname, "../public"), port: 0 });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  assert.notEqual(server.address().port, 8787); assert.notEqual(server.address().port, 8809);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/usage`);
  assert.equal(response.status, 200);
  const usage = await response.json();
  assert.equal(usage.totals.inputTokens, 100); assert.equal(usage.totals.totalTokens, 120);
  assert.equal(usage.totals.cachedInputTokens, 60); assert.equal(usage.totals.cacheWriteInputTokens, 10);
  assert.equal(usage.totals.reasoningOutputTokens, 5); assert.equal(usage.totals.recordedTurns, 1);
});

test("production Codex adapter retains exact-thread/turn token snapshot through relay and storage", async t => {
  const { relay, dataDir, holders } = fixture(t);
  const session = relay.createSession({ project: dataDir, engine: "codex", executionMode: "read-only" });
  const sending = relay.send(session.id, "Synthetic Codex transport fixture"); sending.catch(() => {});
  await waitUntil(() => holders[0]?.client);
  const adapter = holders[0], answered = new Set();
  await replyMethod(adapter, "initialize", {}, answered);
  await replyMethod(adapter, "thread/start", { thread: { id: "thread-a" } }, answered);
  await replyMethod(adapter, "turn/start", { turn: { id: "turn-a", status: "inProgress" } }, answered);
  const incoming = message => adapter.client.ingestLine(JSON.stringify(message));
  incoming({ method: "thread/tokenUsage/updated", params: { threadId: "thread-a", turnId: "turn-a",
    tokenUsage: { last: { inputTokens: 4, outputTokens: 2, totalTokens: 6, cachedInputTokens: 1, reasoningOutputTokens: 1 },
      total: { inputTokens: 8000, totalTokens: 9000 } } } });
  incoming({ method: "thread/tokenUsage/updated", params: { threadId: "other-thread", turnId: "turn-a",
    tokenUsage: { last: { inputTokens: 9999, totalTokens: 9999 } } } });
  incoming({ method: "item/completed", params: { threadId: "thread-a", turnId: "turn-a", item: {
    id: "final", type: "agentMessage", phase: "final_answer", text: "Synthetic final result" } } });
  incoming({ method: "turn/completed", params: { threadId: "thread-a", turn: { id: "turn-a", status: "completed" } } });
  await sending;
  const message = relay.getSession(session.id).messages.find(m => m.role === "agent");
  assert.equal(message.status, "completed");
  assert.deepEqual(message.usage, { inputTokens: 4, outputTokens: 2, totalTokens: 6, cachedInputTokens: 1,
    reasoningOutputTokens: 1, usageComplete: false, usageSource: "codex_last_call" });
  assert.deepEqual(loadState(dataDir).sessions[session.id].messages.find(m => m.id === message.id).usage, message.usage);
});

test("team parent usage includes exact child turns once and preserves missing measurements as unknown", t => {
  const { relay, dataDir } = fixture(t);
  const parent = relay.createSession({ project: dataDir, engine: "grok" });
  const child = relay.createSession({ project: dataDir, engine: "grok", parentSessionId: parent.id });
  parent.messages.push({ id: "parent-summary", role: "fanout", children: [{ sessionId: child.id }], usage: { inputTokens: 100 } });
  child.messages.push({ id: "actual-turn", taskId: "actual-task", role: "agent", engine: "grok", usage: expected });
  relay.store.state.tasks["actual-task"] = { id: "actual-task", sessionId: child.id };
  parent.messages.push({ id: "mirrored-child-result", taskId: "actual-task", role: "agent", engine: "grok", usage: expected });
  child.messages.push({ id: "unknown-turn", taskId: "unknown-task", role: "agent", engine: "grok", usage: null });
  const totals = relay.getUsage({ sessionId: parent.id }).totals;
  assert.equal(totals.inputTokens, 100); assert.equal(totals.totalTokens, 120);
  assert.equal(totals.recordedTurns, 1); assert.equal(totals.unknownTurns, 1);
  assert.deepEqual(relay.getUsage().totals, totals);
  const partial = { id: "partial", taskId: "partial-task", role: "agent", engine: "grok", usage: { inputTokens: 2, usageComplete: false } };
  child.messages.push(partial);
  const after = relay.getUsage({ sessionId: parent.id }).totals;
  assert.equal(after.totalTokens, 120, "missing output is unknown, not zero"); assert.equal(after.partialTurns, 1);
});

test("daily usage uses the declared Shanghai day boundary and the same deduplicated child-turn set", t => {
  const { relay, dataDir } = fixture(t);
  const parent = relay.createSession({ project: dataDir, engine: "grok" });
  const child = relay.createSession({ project: dataDir, engine: "grok", parentSessionId: parent.id });
  child.messages.push({ id: "before-midnight", role: "agent", engine: "grok", finishedAt: "2026-10-24T15:59:00Z",
    usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } });
  const measuredZero = { id: "after-midnight", taskId: "zero-task", role: "agent", engine: "grok",
    finishedAt: "2026-10-24T16:01:00Z", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
  child.messages.push(measuredZero);
  relay.store.state.tasks["zero-task"] = { sessionId: child.id };
  parent.messages.push({ ...measuredZero, id: "mirrored-after-midnight" });
  child.messages.push({ id: "unknown-after-midnight", role: "agent", engine: "grok", finishedAt: "2026-10-24T16:02:00Z", usage: null });
  child.messages.push({ id: "undated", role: "agent", engine: "grok", usage: { inputTokens: 4, outputTokens: 3, totalTokens: 7 } });
  const data = relay.getUsage({ sessionId: parent.id });
  assert.equal(data.timeZone, "Asia/Shanghai"); assert.deepEqual(data.daily.map(day => day.day), ["2026-10-24", "2026-10-25"]);
  assert.equal(data.daily[0].totals.totalTokens, 5);
  assert.equal(data.daily[1].totals.totalTokens, 0); assert.equal(data.daily[1].totals.recordedTurns, 1); assert.equal(data.daily[1].totals.unknownTurns, 1);
  assert.equal(data.undated.totals.totalTokens, 7); assert.equal(data.undatedTurns, 1);
  assert.equal(data.totals.totalTokens, data.daily.reduce((sum, day) => sum + day.totals.totalTokens, 0) + data.undated.totals.totalTokens);
  assert.equal(data.totals.recordedTurns, 3); assert.equal(data.totals.unknownTurns, 1);
  assert.equal(data.totals.costUsd, null); assert.ok(data.daily.every(day => day.totals.costUsd === null));
});
