"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { tmpDir, waitUntil } = require("./helpers");
const { createRelay } = require("../lib/relay");
const { migrateSession } = require("../lib/store");

function mockEngine(kind) {
  return {
    kind,
    threadStarts: 0,
    sessionNews: 0,
    resumes: [],
    loads: [],
    turns: [],
    prompts: [],
    closed: false,
    onEvent: null,
    async start() {},
    async initialize() {},
    async close() { this.closed = true; },
    pickAuthMethod() { return null; },
    async threadStart() {
      this.threadStarts += 1;
      return { thread: { id: `${kind}_thr_${this.threadStarts}` } };
    },
    async threadResume(p) { this.resumes.push(p); },
    async sessionNew() {
      this.sessionNews += 1;
      return { sessionId: `${kind}_sess_${this.sessionNews}` };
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
  };
}

function makeRelay(t, dataDir, codex, grok) {
  const relay = createRelay({
    dataDir,
    resolveEngines: () => [
      { id: "codex", name: "Codex", found: true },
      { id: "grok", name: "Grok", found: true },
    ],
    createCodex: (opts) => {
      codex.onEvent = opts.onEvent;
      codex.onApproval = opts.onApproval;
      return codex;
    },
    createGrok: (opts) => {
      grok.onEvent = opts.onEvent;
      grok.onPermission = opts.onPermission;
      return grok;
    },
  });
  t.after(() => relay.close());
  return relay;
}

test("same chat A1 to B1 then resume A1 and B1", async t => {
  const dataDir = tmpDir("ho-id");
  const codex = mockEngine("codex");
  const grok = mockEngine("grok");
  const relay = makeRelay(t, dataDir, codex, grok);
  const s = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex" });
  await relay.send(s.id, "first task");
  const afterA = relay.getSession(s.id);
  const a1 = afterA.messages.find((m) => m.role === "agent");
  assert.equal(a1.engine, "codex");
  assert.equal(afterA.nativeIds.codex, "codex_thr_1");
  assert.equal(codex.threadStarts, 1);

  await relay.handoff(s.id, { sourceMessageId: a1.id, extraText: "check this" });
  const afterB = relay.getSession(s.id);
  assert.equal(afterB.engine, "grok");
  assert.equal(afterB.nativeIds.grok, "grok_sess_1");
  assert.equal(afterB.nativeIds.codex, "codex_thr_1");
  const b1 = afterB.messages.filter((m) => m.role === "agent").pop();
  assert.equal(b1.engine, "grok");
  assert.equal(grok.sessionNews, 1);
  assert.match(grok.prompts[0].text, /first task/);
  assert.match(grok.prompts[0].text, /check this/);

  await relay.handoff(s.id, { sourceMessageId: b1.id, extraText: "back" });
  const afterA2 = relay.getSession(s.id);
  assert.equal(afterA2.engine, "codex");
  assert.equal(codex.threadStarts, 1);
  assert.equal(codex.resumes.length, 1);
  assert.equal(codex.resumes[0].threadId, "codex_thr_1");
  const a2 = afterA2.messages.filter((m) => m.role === "agent").pop();
  assert.equal(a2.engine, "codex");
  assert.equal(a2.nativeId, "codex_thr_1");

  await relay.handoff(s.id, { sourceMessageId: a2.id });
  const afterB2 = relay.getSession(s.id);
  assert.equal(grok.sessionNews, 1);
  assert.equal(grok.loads.length, 1);
  assert.equal(grok.loads[0].sessionId, "grok_sess_1");
  assert.equal(afterB2.nativeIds.grok, "grok_sess_1");
  assert.equal(afterB2.messages.filter((m) => m.role === "agent" && m.engine === "codex").length, 2);
});

test("old state migrates nativeIds and historical authors", () => {
  const session = migrateSession({
    engine: "codex",
    nativeId: "thr_old",
    messages: [
      { id: "u1", role: "user", text: "ask" },
      { id: "a1", role: "agent", text: "ans", status: "completed" },
    ],
  });
  assert.equal(session.nativeIds.codex, "thr_old");
  assert.equal(session.nativeId, "thr_old");
  assert.equal(session.messages[1].engine, "codex");
  assert.equal(session.originalTask, "ask");
});

test("handoff keeps composer draft and attachments", async t => {
  const dataDir = tmpDir("ho-draft");
  const relay = makeRelay(t, dataDir, mockEngine("codex"), mockEngine("grok"));
  const s = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex" });
  await relay.send(s.id, "task");
  const live = relay.getSession(s.id);
  live.draft = "unsent";
  live.draftAttachments = [{ id: "a_keep", name: "n.txt" }];
  const agent = live.messages.find((m) => m.role === "agent");
  await relay.handoff(s.id, { sourceMessageId: agent.id, extraText: "go" });
  const after = relay.getSession(s.id);
  assert.equal(after.draft, "unsent");
  assert.equal(after.draftAttachments[0].id, "a_keep");
  const packet = after.messages.find((m) => m.role === "handoff");
  assert.equal(packet.fromEngine, "codex");
  assert.equal(packet.toEngine, "grok");
  assert.equal((packet.attachments || []).length, 0);
});

test("cannot handoff while a job is running", async t => {
  const dataDir = tmpDir("ho-busy");
  const codex = mockEngine("codex");
  let release;
  codex.runTurn = () => new Promise((r) => { release = r; });
  const relay = makeRelay(t, dataDir, codex, mockEngine("grok"));
  const s = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex" });
  const first = relay.send(s.id, "task");
  await waitUntil(() => typeof release === "function");
  assert.ok(relay.job);
  assert.equal(relay.getSession(s.id).busy, true);
  const fakeDone = { id: "m_done", role: "agent", engine: "codex", status: "completed", text: "x" };
  relay.getSession(s.id).messages.push(fakeDone);
  assert.throws(() => relay.previewHandoff(s.id, { sourceMessageId: "m_done" }), /进行中/);
  release({ status: "completed", completed: { status: "completed" }, text: "ok", turnId: "u1" });
  await first;
});

test("consecutive handoff keeps original user task and selected reply verbatim", async t => {
  const dataDir = tmpDir("ho-seq");
  const relay = makeRelay(t, dataDir, mockEngine("codex"), mockEngine("grok"));
  const s = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex" });
  await relay.send(s.id, "do work");
  const a1 = relay.getSession(s.id).messages.find((m) => m.role === "agent");
  await relay.handoff(s.id, { sourceMessageId: a1.id, extraText: "please review" });
  const afterB = relay.getSession(s.id);
  const packet1 = afterB.messages.find((m) => m.role === "handoff");
  const b1 = afterB.messages.filter((m) => m.role === "agent").pop();
  assert.equal(afterB.originalTask, "do work");
  assert.match(packet1.text, /原始任务：\ndo work/);
  assert.match(packet1.text, /please review/);
  assert.match(packet1.text, /选中回复（Codex）：\ncodex-out-1/);
  await relay.handoff(s.id, { sourceMessageId: b1.id, extraText: "return" });
  const afterA = relay.getSession(s.id);
  const packet2 = afterA.messages.filter((m) => m.role === "handoff").pop();
  const origBlock = packet2.text.split("选中回复")[0];
  assert.equal(afterA.originalTask, "do work");
  assert.match(origBlock, /原始任务：\ndo work/);
  assert.equal((origBlock.match(/原始任务：/g) || []).length, 1);
  assert.equal(origBlock.includes(packet1.text), false);
  assert.match(packet2.text, /选中回复（Grok）：\ngrok-out-1/);
  assert.equal(b1.text, "grok-out-1");
});

test("handoff includes ordinary user follow-ups before selected reply", async t => {
  const dataDir = tmpDir("ho-follow");
  const relay = makeRelay(t, dataDir, mockEngine("codex"), mockEngine("grok"));
  const s = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex" });
  await relay.send(s.id, "制作登录页面");
  await relay.send(s.id, "取消密码登录，改为仅二维码登录");
  const live = relay.getSession(s.id);
  live.draft = "未发送的草稿不应进入交接";
  live.draftAttachments = [{ id: "a_draft", name: "note.txt" }];
  const agents = live.messages.filter((m) => m.role === "agent");
  const selected = agents[agents.length - 1];
  const preview = relay.previewHandoff(s.id, { sourceMessageId: selected.id });
  assert.match(preview.text, /原始任务：\n制作登录页面/);
  assert.match(preview.text, /本轮补充要求：\n1\. 取消密码登录，改为仅二维码登录/);
  assert.match(preview.text, /选中回复（Codex）：\ncodex-out-2/);
  assert.equal(preview.text.includes("未发送的草稿不应进入交接"), false);
  assert.equal(preview.text.includes("codex-out-1"), false);
  assert.equal(live.draft, "未发送的草稿不应进入交接");
});

test("cached adapter second turn streams summary and stop uses that turnId", async t => {
  const dataDir = tmpDir("ho-cache");
  const codex = mockEngine("codex");
  const interrupts = [];
  let hangSecond;
  let created = 0;
  codex.turnInterrupt = async (p) => { interrupts.push(p); };
  codex.runTurn = async function runTurn(p) {
    this.turns.push(p);
    const n = this.turns.length;
    const turnId = `u_codex_${n}`;
    if (n === 1) {
      return { status: "completed", completed: { status: "completed" }, text: "codex-out-1", turnId };
    }
    await new Promise((resolve) => { hangSecond = resolve; });
    return { status: "interrupted", completed: { status: "interrupted" }, text: "", turnId };
  };
  const relay = createRelay({
    dataDir,
    resolveEngines: () => [
      { id: "codex", name: "Codex", found: true },
      { id: "grok", name: "Grok", found: true },
    ],
    createCodex: (opts) => {
      created += 1;
      codex.onEvent = opts.onEvent;
      codex.onApproval = opts.onApproval;
      return codex;
    },
    createGrok: () => mockEngine("grok"),
  });
  t.after(() => relay.close());
  const s = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex" });
  await relay.send(s.id, "first");
  const send2 = relay.send(s.id, "second");
  await waitUntil(() => typeof hangSecond === "function" && relay.job && relay.job.adapter === codex && relay.job.consumeEvents);
  assert.equal(created, 1);
  const threadId = "codex_thr_1";
  const turnId = "u_codex_2";
  codex.onEvent({ type: "notification", method: "turn/started", params: { threadId, turn: { id: turnId } } });
  codex.onEvent({
    type: "notification",
    method: "item/reasoning/summaryTextDelta",
    params: { itemId: "r2", summaryIndex: 0, delta: "第二轮思考", threadId, turnId },
  });
  codex.onEvent({
    type: "notification",
    method: "item/started",
    params: { threadId, turnId, item: { id: "c2", type: "commandExecution", command: "ls" } },
  });
  await waitUntil(() => {
    const msg = relay.getSession(s.id).messages.filter((m) => m.role === "agent").pop();
    return msg
      && msg.turnId === turnId
      && msg.execution
      && msg.execution.thoughts.some((t) => t.text.includes("第二轮思考"))
      && msg.execution.items.some((it) => it.command === "ls");
  });
  const beforeStale = JSON.stringify(relay.getSession(s.id).messages.filter((m) => m.role === "agent").pop().execution);
  relay._onAdapterEvent(s.id, {
    type: "notification",
    method: "item/reasoning/summaryTextDelta",
    params: { itemId: "stale_r", summaryIndex: 0, delta: "旧适配器晚到", threadId, turnId },
  }, {}, "codex");
  const afterStale = relay.getSession(s.id).messages.filter((m) => m.role === "agent").pop();
  assert.equal(JSON.stringify(afterStale.execution), beforeStale);
  assert.equal(afterStale.execution.thoughts.some((t) => t.text.includes("旧适配器晚到")), false);
  const firstAgent = relay.getSession(s.id).messages.find((m) => m.role === "agent");
  assert.equal((firstAgent.execution && firstAgent.execution.thoughts || []).some((t) => t.text.includes("第二轮思考")), false);
  await relay.stop(s.id);
  assert.equal(interrupts.length, 1);
  assert.equal(interrupts[0].turnId, turnId);
  hangSecond();
  await send2;
});

test("reused grok adapter second turn keeps thought and tool events", async t => {
  const dataDir = tmpDir("ho-g2");
  const grok = mockEngine("grok");
  grok.sessionPrompt = async function sessionPrompt(p) {
    this.prompts.push(p);
    const n = this.prompts.length;
    if (n === 2 && this.onEvent) {
      this.onEvent({
        type: "notification",
        method: "session/update",
        params: {
          sessionId: "grok_sess_1",
          update: { sessionUpdate: "agent_thought_chunk", content: { text: "grok二轮思考" } },
        },
      });
      this.onEvent({
        type: "notification",
        method: "session/update",
        params: {
          sessionId: "grok_sess_1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc2",
            title: "read",
            kind: "read",
            status: "completed",
            locations: [{ path: "a.txt" }],
          },
        },
      });
    }
    return { stopReason: "end_turn", text: `grok-out-${n}` };
  };
  const relay = makeRelay(t, dataDir, mockEngine("codex"), grok);
  const s = relay.createSession({ project: path.join(dataDir, "proj"), engine: "grok" });
  await relay.send(s.id, "one");
  await relay.send(s.id, "two");
  const agents = relay.getSession(s.id).messages.filter((m) => m.role === "agent");
  assert.equal(grok.sessionNews, 1);
  assert.equal(agents.length, 2);
  assert.ok(agents[1].execution.thoughts.some((t) => t.text.includes("grok二轮思考")));
  assert.ok(agents[1].execution.items.some((it) => (it.locations || []).some((l) => l.path === "a.txt")));
  assert.equal(agents[0].execution.thoughts.some((t) => t.text.includes("grok二轮思考")), false);
});
