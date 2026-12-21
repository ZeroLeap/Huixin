"use strict";

const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { tmpDir } = require("./helpers");
const { createRelay } = require("../lib/relay");
const { executionFromEvents, thoughtsForDisplay, usageFromNative } = require("../lib/turn-view");
const { unseenMessages, formatPreferenceText, compactSessionContext, planTransfer } = require("../lib/context");

function note(method, params) {
  return { type: "notification", method, params };
}

function mockEngine(kind) {
  return {
    kind,
    threadStarts: [],
    sessionNews: [],
    resumes: [],
    loads: [],
    turns: [],
    prompts: [],
    lastOpts: null,
    closed: false,
    onEvent: null,
    async start() {},
    async initialize() {},
    async close() { this.closed = true; },
    pickAuthMethod() { return null; },
    async threadStart(p) {
      this.threadStarts.push(p);
      return { thread: { id: `${kind}_thr_${this.threadStarts.length}` } };
    },
    async threadResume(p) { this.resumes.push(p); },
    async sessionNew(p) {
      this.sessionNews.push(p);
      return { sessionId: `${kind}_sess_${this.sessionNews.length}` };
    },
    async sessionLoad(p) { this.loads.push(p); },
    async runTurn(p) {
      this.turns.push(p);
      return { status: "completed", completed: { status: "completed" }, text: `${kind}-out-${this.turns.length}`, turnId: `u_${kind}_${this.turns.length}` };
    },
    async sessionPrompt(p) {
      this.prompts.push(p);
      return { stopReason: "end_turn", text: `${kind}-out-${this.prompts.length}` };
    },
    async setModel(p) {
      this.modelsSet = this.modelsSet || [];
      this.modelsSet.push(p);
      this.currentModel = p && p.model || null;
    },
    async setEffort(p) {
      this.effortsSet = this.effortsSet || [];
      this.effortsSet.push(p);
      this.currentEffort = p && p.effort || null;
    },
  };
}

const createdRelays = [];
after(async () => {
  while (createdRelays.length) {
    const r = createdRelays.pop();
    try { await r.close(); } catch (_) {}
  }
});

function makeRelay(dataDir, codex, grok) {
  const relay = createRelay({
    dataDir,
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
    resolveEngines: () => [
      { id: "codex", name: "Codex", found: true },
      { id: "grok", name: "Grok", found: true },
    ],
    createCodex: (opts) => {
      codex.lastOpts = opts;
      codex.onEvent = opts.onEvent;
      codex.onApproval = opts.onApproval;
      return codex;
    },
    createGrok: (opts) => {
      grok.lastOpts = opts;
      grok.onEvent = opts.onEvent;
      grok.onPermission = opts.onPermission;
      return grok;
    },
  });
  createdRelays.push(relay);
  return relay;
}

function applyPrefs(relay, prefs) {
  relay.store.state.settings = { ...(relay.store.state.settings || {}), ...prefs };
}

test("agentDefaults fill omitted model/effort/mode and do not leak across agents", async () => {
  const dataDir = tmpDir("int-defaults");
  const codex = mockEngine("codex");
  const grok = mockEngine("grok");
  const relay = makeRelay(dataDir, codex, grok);
  applyPrefs(relay, {
    defaultEngine: "codex",
    defaultModel: "global-codex-model",
    agentDefaults: {
      codex: { model: "gpt-default", effort: "medium", executionMode: "project", outputStyle: "default", showThoughts: true },
      grok: { model: "grok-4.6", effort: "high", executionMode: "full", outputStyle: "concise", showThoughts: true },
    },
  });
  const s = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex" });
  assert.equal(s.model, "gpt-default");
  assert.equal(s.effort, "medium");
  await relay.send(s.id, "do work");
  assert.equal(codex.turns[0].model, "gpt-default");
  assert.equal(codex.turns[0].effort, "medium");
  assert.equal(codex.lastOpts.executionMode, "project");
  const first = relay.getSession(s.id).messages.find((m) => m.role === "agent");
  assert.equal(first.requestedModel, "gpt-default");
  assert.equal(first.requestedEffort, "medium");

  await relay.send(s.id, "review", { engine: "grok" });
  assert.equal(grok.lastOpts.model, "grok-4.6");
  assert.equal(grok.lastOpts.effort, "high");
  assert.equal(grok.lastOpts.executionMode, "full");
  const grokMsg = relay.getSession(s.id).messages.filter((m) => m.role === "agent").pop();
  assert.equal(grokMsg.requestedModel, "grok-4.6");
  assert.equal(grokMsg.requestedEffort, "high");
  assert.equal(grokMsg.executionMode, "full");
  assert.equal(grokMsg.requestedModel === "gpt-default", false);

  await relay.send(s.id, "override", { engine: "grok", model: "grok-4.5", effort: "low", executionMode: "project" });
  assert.equal(grok.lastOpts.model, "grok-4.5");
  assert.equal(grok.lastOpts.effort, "low");
  assert.equal(grok.lastOpts.executionMode, "project");
});

test("outputStyle enters native prompt without rewriting the stored user message", async () => {
  const dataDir = tmpDir("int-style");
  const grok = mockEngine("grok");
  const relay = makeRelay(dataDir, mockEngine("codex"), grok);
  applyPrefs(relay, {
    agentDefaults: { grok: { outputStyle: "concise" } },
  });
  const s = relay.createSession({ project: path.join(dataDir, "proj"), engine: "grok" });
  const original = "请检查登录页的错误提示";
  await relay.send(s.id, original);
  const user = relay.getSession(s.id).messages.find((m) => m.role === "user");
  assert.equal(user.text, original);
  assert.match(grok.prompts[0].text, /格式偏好/);
  assert.match(grok.prompts[0].text, /简洁/);
  assert.equal(grok.prompts[0].text.includes(original), true);
  const agent = relay.getSession(s.id).messages.find((m) => m.role === "agent");
  assert.equal(agent.outputStyle, "concise");

  await relay.send(s.id, original, { engine: "grok", outputStyle: "detailed" });
  assert.match(grok.prompts[1].text, /较详细/);
  assert.equal(relay.getSession(s.id).messages.filter((m) => m.role === "user").pop().text, original);
  assert.equal(formatPreferenceText("default"), "");
});

test("autoCollapse false leaves the process block open after completion", async () => {
  const dataDir = tmpDir("int-collapse");
  const relay = makeRelay(dataDir, mockEngine("codex"), mockEngine("grok"));
  const s = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex" });
  await relay.send(s.id, "default collapse");
  const collapsed = relay.getSession(s.id).messages.find((m) => m.role === "agent");
  assert.equal(collapsed.processOpen, false);
  assert.equal(collapsed.processCollapsedOnce, true);

  applyPrefs(relay, { autoCollapse: false });
  await relay.send(s.id, "keep open");
  const kept = relay.getSession(s.id).messages.filter((m) => m.role === "agent").pop();
  assert.equal(kept.processOpen, true);
  assert.equal(kept.processCollapsedOnce, false);
});

test("shareContext false skips other-agent replies but keeps native resume and history", async () => {
  const dataDir = tmpDir("int-share");
  const codex = mockEngine("codex");
  const grok = mockEngine("grok");
  const relay = makeRelay(dataDir, codex, grok);
  const s = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex" });
  await relay.send(s.id, "制作登录页面");
  applyPrefs(relay, { shareContext: false });
  await relay.send(s.id, "请复核", { engine: "grok" });
  const grokPrompt = grok.prompts[0].text;
  assert.equal(grokPrompt.includes("codex-out-"), false);
  assert.match(grokPrompt, /请复核/);
  const live = relay.getSession(s.id);
  assert.equal(live.nativeIds.codex, "codex_thr_1");
  assert.equal(live.nativeIds.grok, "grok_sess_1");
  assert.equal(live.messages.some((m) => m.role === "agent" && m.engine === "codex" && /codex-out-/.test(m.text)), true);
  const grokUnseen = unseenMessages(live, "grok", null, { shareContext: false });
  assert.equal(grokUnseen.some((m) => m.role === "agent" && m.engine === "codex"), false);

  await relay.send(s.id, "继续改", { engine: "codex" });
  assert.equal(codex.threadStarts.length, 1);
  assert.equal(codex.resumes.length, 1);
  assert.equal(codex.resumes[0].threadId, "codex_thr_1");
  assert.equal(codex.turns[1].text.includes("grok-out-"), false);
});

test("auto excerpt compact does not leak other-agent replies when shareContext is false", async () => {
  const otherReply = "CODEX_SECRET_REPLY_SHOULD_NOT_CROSS";
  const session = {
    nativeIds: { codex: "codex_thr_keep", grok: null },
    messages: [
      { id: "u1", role: "user", text: "制作登录页面" },
      { id: "a1", role: "agent", engine: "codex", text: otherReply },
    ],
  };
  const compact = compactSessionContext(session, {});
  assert.equal(compact.source, "excerpt");
  assert.match(compact.summary, /CODEX_SECRET_REPLY_SHOULD_NOT_CROSS/);
  const unseen = unseenMessages(session, "grok", null, { shareContext: false });
  assert.equal(unseen.filter((m) => m.role === "agent").length, 0);
  const packet = planTransfer({
    engine: "grok",
    currentText: "请复核",
    unseen,
    compact,
    session,
    shareContext: false,
  });
  assert.equal(packet.text.includes(otherReply), false);
  assert.equal(packet.text.includes("请复核"), true);
  assert.equal(session.messages.find((m) => m.id === "a1").text, otherReply);
  assert.equal(session.nativeIds.codex, "codex_thr_keep");

  const explicit = compactSessionContext(session, { summary: "用户指定的摘要，不含秘密回复" });
  assert.equal(explicit.source, "user");
  const kept = planTransfer({
    engine: "grok",
    currentText: "请复核",
    unseen,
    compact: explicit,
    session,
    shareContext: false,
  });
  assert.match(kept.text, /用户指定的摘要/);
  assert.equal(kept.text.includes(otherReply), false);

  const dataDir = tmpDir("int-share-compact");
  const codex = mockEngine("codex");
  const grok = mockEngine("grok");
  const relay = makeRelay(dataDir, codex, grok);
  const s = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex" });
  await relay.send(s.id, "制作登录页面");
  compactSessionContext(relay.getSession(s.id), {});
  applyPrefs(relay, { shareContext: false });
  await relay.send(s.id, "请复核", { engine: "grok" });
  assert.equal(grok.prompts[0].text.includes("codex-out-"), false);
  assert.equal(relay.getSession(s.id).messages.find((m) => m.role === "user").text, "制作登录页面");
  assert.equal(relay.getSession(s.id).nativeIds.codex, "codex_thr_1");
  assert.equal(relay.getSession(s.id).nativeIds.grok, "grok_sess_1");
});

test("autoCollectArtifacts false skips snapshot hooks and keeps native execution", async () => {
  const dataDir = tmpDir("int-art");
  const relay = makeRelay(dataDir, mockEngine("codex"), mockEngine("grok"));
  const s = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex" });
  const seen = [];
  relay.beforeTurn = async () => { seen.push("before"); return { snap: 1 }; };
  relay.afterTurn = async () => { seen.push("after"); };
  applyPrefs(relay, { autoCollectArtifacts: false });
  await relay.send(s.id, "skip snapshots");
  assert.deepEqual(seen, []);
  const msg = relay.getSession(s.id).messages.find((m) => m.role === "agent");
  assert.equal(msg.status, "completed");
  assert.equal(msg.artifactCapture, undefined);
  assert.ok(msg.execution);
  assert.equal(msg.text, "codex-out-1");

  applyPrefs(relay, { autoCollectArtifacts: true });
  await relay.send(s.id, "collect");
  assert.deepEqual(seen, ["before", "after"]);
});

test("showThoughts does not strip native public thoughts", () => {
  const events = [
    note("item/reasoning/summaryTextDelta", { itemId: "r1", summaryIndex: 0, delta: "想一下", threadId: "t", turnId: "u" }),
    note("item/completed", { threadId: "t", turnId: "u", item: { id: "r1", type: "reasoning", summary: ["想一下"] } }),
  ];
  const exec = executionFromEvents("codex", events, { threadId: "t", turnId: "u" });
  assert.equal(exec.thoughts[0].text, "想一下");
  assert.equal(thoughtsForDisplay(exec, false).length, 0);
  assert.equal(exec.thoughts[0].text, "想一下");
  assert.equal(thoughtsForDisplay(exec, true)[0].text, "想一下");
});

test("Codex thread/tokenUsage/updated last zeros are recorded and total is not this-turn usage", () => {
  const zeroLast = {
    cachedInputTokens: 0,
    reasoningOutputTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  };
  const zeroEvent = {
    type: "notification",
    method: "thread/tokenUsage/updated",
    params: {
      threadId: "fixture-thread-2",
      turnId: "fixture-turn-2",
      tokenUsage: {
        last: zeroLast,
        total: { ...zeroLast },
        modelContextWindow: 32000,
      },
    },
  };
  assert.deepEqual(usageFromNative({ status: "completed" }, [zeroEvent]), {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cachedInputTokens: 0,
    reasoningOutputTokens: 0,
  });
  assert.equal(usageFromNative({ status: "completed" }, []), null);

  const updates = [
    {
      type: "notification",
      method: "thread/tokenUsage/updated",
      params: {
        tokenUsage: {
          last: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          total: { inputTokens: 100, outputTokens: 100, totalTokens: 200 },
        },
      },
    },
    {
      type: "notification",
      method: "thread/tokenUsage/updated",
      params: {
        tokenUsage: {
          last: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
          total: { inputTokens: 30, outputTokens: 20, totalTokens: 50 },
        },
      },
    },
  ];
  assert.deepEqual(usageFromNative({}, updates), {
    inputTokens: 3,
    outputTokens: 2,
    totalTokens: 5,
  });
  assert.deepEqual(
    usageFromNative({ usage: { input_tokens: 3, output_tokens: 5 } }, []),
    { inputTokens: 3, outputTokens: 5 }
  );
});

test("showThoughts false is recorded on the message without changing native fill", async () => {
  const dataDir = tmpDir("int-thoughts");
  const relay = makeRelay(dataDir, mockEngine("codex"), mockEngine("grok"));
  applyPrefs(relay, {
    agentDefaults: { codex: { showThoughts: false } },
  });
  const s = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex" });
  await relay.send(s.id, "think");
  const msg = relay.getSession(s.id).messages.find((m) => m.role === "agent");
  assert.equal(msg.showThoughts, false);
  assert.ok(Array.isArray(msg.execution.thoughts));
});
