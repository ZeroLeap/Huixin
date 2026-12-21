"use strict";

// What a Codex turn spent. Codex reports each model call (`last`) and the
// thread's running ledger (`total`). A turn that uses tools makes several
// calls; recording only `last` kept the final call and dropped the rest.
//
// The single-call and compaction fixtures use observed token counts.
// The multi-call fixture uses synthetic counts.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { usageFromNative } = require("../lib/turn-view");
const { createRelay } = require("../lib/relay");
const { CodexAppServerAdapter } = require("../../probes/adapters/codex-app-server");
const { replyMethod, waitUntil } = require("./helpers");

const THREAD = "thread-a";
const scope = (turnId) => ({ engine: "codex", protocol: "codex", nativeId: THREAD, threadId: THREAD, turnId });
const counts = (totalTokens, inputTokens, cachedInputTokens, outputTokens) =>
  ({ totalTokens, inputTokens, cachedInputTokens, cacheWriteInputTokens: 0, outputTokens, reasoningOutputTokens: 0 });
const update = (turnId, last, total) => ({ type: "notification", method: "thread/tokenUsage/updated",
  params: { threadId: THREAD, turnId, tokenUsage: { modelContextWindow: 475000, last, total } } });

const recorded = {
  first: update("turn-1", counts(31390, 31385, 7296, 5), counts(31390, 31385, 7296, 5)),
  compaction: update("turn-2", counts(21796, 0, 0, 0), counts(31390, 31385, 7296, 5)),
  next: update("turn-3", counts(31864, 31843, 31232, 21), counts(63254, 63228, 38528, 26)),
};

test("a single-call turn is that call, now recorded as the whole turn", () => {
  assert.deepEqual(usageFromNative({}, [recorded.first], scope("turn-1")),
    { ...counts(31390, 31385, 7296, 5), usageComplete: true, usageSource: "codex_turn_total" });
  // Later turn on the same thread: the ledger holds earlier turns too, the turn does not.
  assert.deepEqual(usageFromNative({}, [recorded.first, recorded.compaction, recorded.next], scope("turn-3")),
    { ...counts(31864, 31843, 31232, 21), usageComplete: true, usageSource: "codex_turn_total" });
});

test("the context estimate Codex sends after compacting is not counted as tokens spent", () => {
  const usage = usageFromNative({}, [recorded.compaction], scope("turn-2"));
  assert.deepEqual(usage, { ...counts(0, 0, 0, 0), usageComplete: false, usageSource: "codex_turn_total" },
    "the ledger did not move; 21796 was the size of the compacted context, not a bill");
});

test("a turn with several model calls is the sum of them; a repeated snapshot is not counted twice", () => {
  const events = [
    update("turn-4", counts(1100, 1000, 0, 100), counts(64354, 64228, 38528, 126)),
    update("turn-4", counts(1100, 1000, 0, 100), counts(64354, 64228, 38528, 126)), // repeated snapshot
    update("turn-4", counts(2300, 2100, 1000, 200), counts(66654, 66328, 39528, 326)),
    update("turn-4", counts(1250, 1200, 800, 50), counts(67904, 67528, 40328, 376)),
  ];
  assert.deepEqual(usageFromNative({}, events, scope("turn-4")),
    { ...counts(4650, 4300, 1800, 350), usageComplete: true, usageSource: "codex_turn_total" });
});

test("a compaction in the middle of a turn keeps the calls around it and marks the turn incomplete", () => {
  const events = [
    update("turn-4", counts(1100, 1000, 0, 100), counts(64354, 64228, 38528, 126)),
    update("turn-4", counts(900, 0, 0, 0), counts(64354, 64228, 38528, 126)), // compaction snapshot: ledger did not move
    update("turn-4", counts(1250, 1200, 800, 50), counts(65604, 65428, 39328, 176)),
  ];
  assert.deepEqual(usageFromNative({}, events, scope("turn-4")),
    { ...counts(2350, 2200, 800, 150), usageComplete: false, usageSource: "codex_turn_total" },
    "what the compaction itself cost is not reported by Codex");
});

test("a ledger that is missing, partial or goes backwards is not trusted; the last call is kept and marked partial", () => {
  const partialLedger = update("turn-5", counts(120, 100, 0, 20), { inputTokens: 9000, totalTokens: 9999 });
  assert.deepEqual(usageFromNative({}, [partialLedger], scope("turn-5")),
    { ...counts(120, 100, 0, 20), usageComplete: false, usageSource: "codex_last_call" });
  const backwards = [update("turn-6", counts(120, 100, 0, 20), counts(5000, 4000, 0, 1000)), update("turn-6", counts(60, 50, 0, 10), counts(60, 50, 0, 10))];
  assert.deepEqual(usageFromNative({}, backwards, scope("turn-6")),
    { ...counts(60, 50, 0, 10), usageComplete: false, usageSource: "codex_last_call" });
});

function relayWith(t, createCodex) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-usage-codex-ledger-"));
  const relay = createRelay({ dataDir, artifactTimer: false, skillRoots: [], mcpSources: [], schedules: { timer: false }, resolveEngines: () => [],
    harnessScanner: { peek: () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), async close() {} },
    createGrok: () => { throw new Error("NO_NATIVE_PROCESS"); }, createCodex });
  relay.patchSettings({ autoCollectArtifacts: false });
  t.after(async () => { await relay.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  return { relay, dataDir };
}

test("the real Codex adapter through Relay: a two-call turn is stored and totalled as both calls", async (t) => {
  const holders = [];
  const { relay, dataDir } = relayWith(t, (options) => { const adapter = new CodexAppServerAdapter({ ...options, fake: true }); holders.push(adapter); return adapter; });
  const session = relay.createSession({ project: dataDir, engine: "codex", executionMode: "read-only" });
  const sending = relay.send(session.id, "Synthetic two-call turn"); sending.catch(() => {});
  await waitUntil(() => holders[0]?.client);
  const adapter = holders[0], answered = new Set();
  await replyMethod(adapter, "initialize", {}, answered);
  await replyMethod(adapter, "thread/start", { thread: { id: THREAD } }, answered);
  await replyMethod(adapter, "turn/start", { turn: { id: "turn-a", status: "inProgress" } }, answered);
  const incoming = (message) => adapter.client.ingestLine(JSON.stringify(message));
  const wire = (event) => incoming({ method: event.method, params: event.params });
  wire(update("turn-a", counts(1100, 1000, 0, 100), counts(1100, 1000, 0, 100)));
  wire(update("turn-a", counts(2300, 2100, 1000, 200), counts(3400, 3100, 1000, 300)));
  incoming({ method: "item/completed", params: { threadId: THREAD, turnId: "turn-a", item: { id: "final", type: "agentMessage", phase: "final_answer", text: "Synthetic final result" } } });
  incoming({ method: "turn/completed", params: { threadId: THREAD, turn: { id: "turn-a", status: "completed" } } });
  await sending;
  const message = relay.getSession(session.id).messages.find(m => m.role === "agent");
  assert.equal(message.status, "completed");
  assert.deepEqual(message.usage, { ...counts(3400, 3100, 1000, 300), usageComplete: true, usageSource: "codex_turn_total" });
  const totals = relay.getUsage({ sessionId: session.id }).totals;
  assert.equal(totals.totalTokens, 3400);
  assert.equal(totals.promptInputTokens, 3100, "Codex input already contains the cached part");
  assert.equal(totals.freshInputTokens, 2100);
  assert.equal(totals.cacheHitReadTokens, 1000);
  assert.equal(totals.partialTurns, 0);
});

test("a turn that fails after the engine reported tokens keeps them, marked incomplete, instead of becoming unknown", async (t) => {
  const { relay, dataDir } = relayWith(t, (options) => ({
    async start() {}, async initialize() {}, async close() {}, async turnInterrupt() {},
    async threadStart() { return { thread: { id: THREAD } }; },
    async runTurn() {
      options.onEvent({ type: "notification", method: "turn/started", params: { threadId: THREAD, turn: { id: "turn-f", status: "inProgress" } } });
      options.onEvent(update("turn-f", counts(1100, 1000, 0, 100), counts(1100, 1000, 0, 100)));
      throw new Error("synthetic transport loss");
    },
  }));
  const session = relay.createSession({ project: dataDir, engine: "codex", executionMode: "read-only" });
  await relay.send(session.id, "Synthetic failing turn").catch(() => {});
  const message = relay.getSession(session.id).messages.find(m => m.role === "agent");
  assert.equal(message.status, "failed");
  assert.deepEqual(message.usage, { ...counts(1100, 1000, 0, 100), usageComplete: false, usageSource: "codex_turn_total" });
  const totals = relay.getUsage({ sessionId: session.id }).totals;
  assert.equal(totals.unknownTurns, 0);
  assert.equal(totals.partialTurns, 1);
  assert.equal(totals.totalTokens, 1100);
});

test("Codex records engine-reported GPT model and effort in Usage when Turn omits model, on model override via thread/read, and recovers legacy contextUsage.model", async (t) => {
  const holders = [];
  const { relay, dataDir } = relayWith(t, (options) => {
    const adapter = new CodexAppServerAdapter({ ...options, fake: true });
    adapter.reconcileThreadModelOnTurnEnd = true;
    holders.push(adapter);
    return adapter;
  });
  const session = relay.createSession({ project: dataDir, engine: "codex", executionMode: "read-only", model: "gpt-6.2-sol", effort: "high" });
  const send1 = relay.send(session.id, "Turn 1 on gpt-6.2-sol", { model: "gpt-6.2-sol", effort: "high" });
  send1.catch(() => {});
  await waitUntil(() => holders[0]?.client);
  const adapter = holders[0], answered = new Set();
  await replyMethod(adapter, "initialize", {}, answered);
  // Real Codex ThreadStartResponse returns model + default reasoningEffort ("medium"), while Turn omits model/effort.
  await replyMethod(adapter, "thread/start", { thread: { id: THREAD, model: "gpt-6.2-sol", reasoningEffort: "medium" }, model: "gpt-6.2-sol", reasoningEffort: "medium" }, answered);
  await replyMethod(adapter, "turn/start", { turn: { id: "turn-m1", status: "inProgress" } }, answered);
  const incoming = (message) => adapter.client.ingestLine(JSON.stringify(message));
  incoming({ method: "thread/tokenUsage/updated", params: { threadId: THREAD, turnId: "turn-m1", tokenUsage: { last: counts(1200, 1000, 800, 200), total: counts(1200, 1000, 800, 200) } } });
  incoming({ method: "item/completed", params: { threadId: THREAD, turnId: "turn-m1", item: { id: "a1", type: "agentMessage", phase: "final_answer", text: "ok1" } } });
  incoming({ method: "turn/completed", params: { threadId: THREAD, turn: { id: "turn-m1", status: "completed" } } });
  // Turn 1 overrode effort to "high", so adapter reconciles via thread/read
  await replyMethod(adapter, "thread/read", { thread: { id: THREAD, model: "gpt-6.2-sol", reasoningEffort: "high" } }, answered);
  await send1;

  const msg1 = relay.getSession(session.id).messages.find((m) => m.role === "agent");
  assert.equal(msg1.confirmedModel, "gpt-6.2-sol");
  assert.equal(msg1.model, "gpt-6.2-sol");
  assert.equal(msg1.confirmedEffort, "high");
  assert.equal(msg1.resolvedModel?.source, "engine-reported");

  // Turn 2 switches to gpt-6.1-sol (triggers fresh runtime/resume, or override reconciled via thread/read)
  const send2 = relay.send(session.id, "Turn 2 on gpt-6.1-sol", { model: "gpt-6.1-sol", effort: "xhigh" });
  send2.catch(() => {});
  await waitUntil(() => holders.length >= 2 && holders[1]?.client);
  const adapter2 = holders[1], answered2 = new Set();
  await replyMethod(adapter2, "initialize", {}, answered2);
  // Simulate thread/resume returning prior thread model gpt-6.2-sol while turn/start overrides to gpt-6.1-sol
  await replyMethod(adapter2, "thread/resume", { thread: { id: THREAD, model: "gpt-6.2-sol", reasoningEffort: "high" }, model: "gpt-6.2-sol", reasoningEffort: "high" }, answered2);
  await replyMethod(adapter2, "turn/start", { turn: { id: "turn-m2", status: "inProgress" } }, answered2);
  const incoming2 = (message) => adapter2.client.ingestLine(JSON.stringify(message));
  incoming2({ method: "thread/tokenUsage/updated", params: { threadId: THREAD, turnId: "turn-m2", tokenUsage: { last: counts(2200, 2000, 1500, 200), total: counts(3400, 3000, 2300, 400) } } });
  incoming2({ method: "item/completed", params: { threadId: THREAD, turnId: "turn-m2", item: { id: "a2", type: "agentMessage", phase: "final_answer", text: "ok2" } } });
  incoming2({ method: "turn/completed", params: { threadId: THREAD, turn: { id: "turn-m2", status: "completed" } } });
  await replyMethod(adapter2, "thread/read", { thread: { id: THREAD, model: "gpt-6.1-sol", reasoningEffort: "xhigh" } }, answered2);
  await send2;

  const msg2 = relay.getSession(session.id).messages.filter((m) => m.role === "agent").at(-1);
  assert.equal(msg2.confirmedModel, "gpt-6.1-sol");
  assert.equal(msg2.confirmedEffort, "xhigh");
  assert.equal(msg2.resolvedModel?.source, "engine-reported");

  // Historical Codex turn that lacked confirmedModel/resolvedModel but saved contextUsage.model is recovered
  relay.store.state.sessions[session.id].messages.push({
    id: "legacy-ctx-msg", role: "agent", engine: "codex", status: "completed",
    confirmedModel: null, model: null, finishedAt: "2026-12-02T09:06:58Z",
    contextUsage: { model: "gpt-6.2-sol", usedTokens: 50000, capacityTokens: 400000 },
    usage: { ...counts(500, 400, 300, 100), usageComplete: true, usageSource: "codex_turn_total" },
  });

  const usage = relay.getUsage({ sessionId: session.id });
  assert.ok(usage.models.some((m) => m.model === "gpt-6.2-sol" && m.recordedTurns === 2));
  assert.ok(usage.models.some((m) => m.model === "gpt-6.1-sol" && m.recordedTurns === 1));
  assert.ok(usage.requests.some((r) => r.model === "gpt-6.2-sol" && r.effort === "high"));
  assert.ok(usage.requests.some((r) => r.model === "gpt-6.1-sol" && r.effort === "xhigh"));
  assert.equal(usage.requests.some((r) => r.model === "未记录模型"), false);
});
