"use strict";

const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("node:fs");
const { tmpDir } = require("./helpers");
const { createRelay } = require("../lib/relay");
const { executionFromEvents, toolsFromEvents, usageFromNative } = require("../lib/turn-view");
const { classifyError } = require("../lib/errors");
const { unseenMessages, buildTransferText, compactSessionContext, cursorIdOf, planTransfer } = require("../lib/context");
const { createAttachmentStore } = require("../lib/attachments");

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
    modelsSet: [],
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

test("userMessage is not counted as a tool", () => {
  const events = [
    note("item/started", { threadId: "t", turnId: "u", item: { id: "um", type: "userMessage", text: "hi" } }),
    note("item/started", { threadId: "t", turnId: "u", item: { id: "c1", type: "commandExecution", command: "ls" } }),
  ];
  const exec = executionFromEvents("codex", events, { threadId: "t", turnId: "u" });
  assert.equal(exec.items.some((i) => i.type === "userMessage" || i.id === "um"), false);
  assert.equal(exec.counts.tools, 1);
  const tools = toolsFromEvents("codex", events);
  assert.equal(tools.some((t) => t.id === "um"), false);
  assert.equal(tools.length, 1);
});

test("usage stays unknown unless native returns numbers", () => {
  assert.equal(usageFromNative({ status: "completed" }, []), null);
  assert.deepEqual(
    usageFromNative({ usage: { input_tokens: 3, output_tokens: 5 } }, []),
    { inputTokens: 3, outputTokens: 5 }
  );
});

test("send extra engine injects unseen history and resumes native ids", async t => {
  const dataDir = tmpDir("core-ctx");
  const files = createAttachmentStore(dataDir);
  const codex = mockEngine("codex");
  const grok = mockEngine("grok");
  const relay = createRelay({
    dataDir,
    attachments: files,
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
  const s = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex" });
  const att = relay.addAttachment(s.id, { name: "note.txt", mime: "text/plain", data: Buffer.from("secret-note").toString("base64") });
  await relay.send(s.id, "制作登录页面", { attachments: [att.id] });
  await relay.send(s.id, "取消密码登录，改为仅二维码登录");
  assert.equal(codex.turns[1].text, "取消密码登录，改为仅二维码登录");
  assert.equal(codex.threadStarts.length, 1);

  await relay.send(s.id, "请复核", { engine: "grok" });
  const grokPrompt = grok.prompts[0].text;
  assert.match(grokPrompt, /制作登录页面/);
  assert.match(grokPrompt, /取消密码登录，改为仅二维码登录/);
  assert.match(grokPrompt, /codex-out-/);
  assert.match(grokPrompt, /请复核/);
  assert.match(grokPrompt, /note\.txt/);
  assert.equal(grokPrompt.includes("role\": \"handoff"), false);
  const afterGrok = relay.getSession(s.id);
  assert.equal(afterGrok.engine, "grok");
  assert.equal(afterGrok.nativeIds.codex, "codex_thr_1");
  assert.equal(afterGrok.nativeIds.grok, "grok_sess_1");
  const firstAgent = afterGrok.messages.filter((m) => m.role === "agent")[0];
  assert.equal(firstAgent.engine, "codex");
  assert.equal((firstAgent.deliveredEngines || []).includes("codex"), true);
  assert.equal(afterGrok.messages.filter((m) => m.role === "agent").pop().engine, "grok");
  assert.equal(afterGrok.draft, "");

  afterGrok.draft = "UNSENT_DRAFT_CORE_8147";
  const a2 = afterGrok.messages.filter((m) => m.role === "agent" && m.engine === "codex")[1];
  assert.equal(cursorIdOf(afterGrok, "codex"), a2.id);
  await relay.send(s.id, "继续改", { engine: "codex" });
  const back = codex.turns[2].text;
  assert.match(back, /grok-out-1/);
  assert.match(back, /请复核/);
  assert.match(back, /继续改/);
  assert.equal(back.includes("codex-out-1"), false);
  assert.equal(back.includes("UNSENT_DRAFT_CORE_8147"), false);
  const unseenBack = unseenMessages(relay.getSession(s.id), "codex", "none").filter((m) => m.role === "agent" && m.engine === "codex");
  assert.equal(unseenBack.length, 0);
  assert.equal(codex.threadStarts.length, 1);
  assert.equal(codex.resumes.length, 1);
  assert.equal(codex.resumes[0].threadId, "codex_thr_1");
  assert.equal(relay.getSession(s.id).messages.filter((m) => m.role === "agent")[0].engine, "codex");
});

test("Codex account catalog refusal is actionable and preserves the provider's diagnostic", async t => {
  const dataDir = tmpDir("core-model-refusal"), codex = mockEngine("codex");
  const relay = makeRelay(dataDir, codex, mockEngine("grok"));
  t.after(() => relay.close());
  const session = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex" });
  const raw = JSON.stringify({ type: "error", status: 400, error: { type: "invalid_request_error",
    code: "model_not_found", subreason: "model_not_in_accessible_catalog", message: "The requested model is unavailable for this account." } });
  codex.runTurn = async () => ({ status: "failed", completed: { status: "failed", error: { message: raw } },
    error: raw, errorCode: "BAD_REQUEST", executionEnded: true });
  await relay.send(session.id, "synthetic", { model: "fixture-old" });
  const reply = relay.getSession(session.id).messages.at(-1);
  assert.equal(reply.status, "failed");
  assert.equal(reply.requestedModel, "fixture-old");
  assert.equal(reply.errorCode, "MODEL_UNAVAILABLE");
  assert.match(reply.error, /model_not_in_accessible_catalog/);
  assert.equal(classifyError(Object.assign(new Error("unknown file"), { statusCode: 404 })).code, "NOT_FOUND");
});

test("requested model is stored; unconfirmed native model stays null", async () => {
  const dataDir = tmpDir("core-model");
  const codex = mockEngine("codex");
  const relay = makeRelay(dataDir, codex, mockEngine("grok"));
  const s = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex" });
  await relay.send(s.id, "hi", { model: "gpt-x", effort: "high" });
  const msg = relay.getSession(s.id).messages.find((m) => m.role === "agent");
  assert.equal(msg.requestedModel, "gpt-x");
  assert.equal(msg.requestedEffort, "high");
  assert.equal(msg.model, null);
  assert.equal(msg.effort, null);
  assert.equal(msg.usage, null);
  assert.equal(codex.turns[0].model, "gpt-x");
  assert.equal(codex.turns[0].effort, "high");
});

test("project execution mode reaches native start by default; team spaces preserve read-only", async () => {
  const dataDir = tmpDir("core-mode");
  const codex = mockEngine("codex");
  const grok = mockEngine("grok");
  const relay = makeRelay(dataDir, codex, grok);
  const project = path.join(dataDir, "proj");
  fs.mkdirSync(project, { recursive: true });
  const s = relay.createSession({ project, engine: "codex" });
  await relay.send(s.id, "write");
  assert.equal(codex.threadStarts[0].sandbox, "workspace-write");
  assert.equal(codex.lastOpts.executionMode, "project");
  await relay.send(s.id, "full", { executionMode: "full" });
  assert.equal(codex.resumes[0].sandbox, "danger-full-access");
  assert.equal(codex.lastOpts.executionMode, "full");
  await relay.send(s.id, "grok-write", { engine: "grok", executionMode: "project" });
  assert.equal(grok.lastOpts.executionMode, "project");
  const { space } = relay.createSpace({ name: "RO Space", folders: [project], members: [{ name: "Reviewer", engine: "codex", executionMode: "read-only" }] });
  const ro = relay.createSession({ project, engine: "codex", spaceId: space.id, memberId: space.members[0].id, executionMode: "read-only" });
  await relay.send(ro.id, "read");
  assert.equal(codex.threadStarts[1].sandbox, "read-only");
  assert.equal(codex.lastOpts.executionMode, "read-only");
});

test("full execution mode uses Codex danger-full-access + never and Grok yolo", async () => {
  const dataDir = tmpDir("core-full");
  const codex = mockEngine("codex");
  const grok = mockEngine("grok");
  const relay = makeRelay(dataDir, codex, grok);
  const s = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex" });
  await relay.send(s.id, "all-in", { executionMode: "full" });
  const start = codex.threadStarts[codex.threadStarts.length - 1];
  assert.equal(start.sandbox, "danger-full-access");
  assert.equal(start.approvalPolicy, "never");
  assert.equal(codex.lastOpts.executionMode, "full");
  await relay.send(s.id, "grok-all", { engine: "grok", executionMode: "full" });
  assert.equal(grok.lastOpts.executionMode, "full");
  assert.equal(grok.sessionNews[0].yoloMode, true);
});

test("same-agent history is not re-injected; handoff packets stay out of auto context", async () => {
  const dataDir = tmpDir("core-cursor");
  const relay = makeRelay(dataDir, mockEngine("codex"), mockEngine("grok"));
  const s = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex" });
  await relay.send(s.id, "one");
  const a1 = relay.getSession(s.id).messages.find((m) => m.role === "agent");
  await relay.handoff(s.id, { sourceMessageId: a1.id, extraText: "go" });
  const live = relay.getSession(s.id);
  const unseen = unseenMessages(live, "codex", "none");
  assert.equal(unseen.some((m) => m.role === "handoff"), false);
  const packet = live.messages.find((m) => m.role === "handoff");
  assert.ok(packet);
  const auto = buildTransferText({
    engine: "codex",
    currentText: "next",
    unseen: unseenMessages(live, "codex", live.messages[live.messages.length - 1].id),
    session: live,
  });
  assert.equal(String(auto).includes(packet.text), false);
});

test("compactContext keeps originals and labels excerpts", () => {
  const session = {
    messages: [
      { id: "u1", role: "user", text: "first" },
      { id: "a1", role: "agent", engine: "codex", text: "done" },
      { id: "h1", role: "handoff", kind: "handoff", text: "原始任务：\nfirst" },
    ],
  };
  const rec = compactSessionContext(session, {}, { maxChars: 40 });
  assert.equal(session.messages.length, 3);
  assert.equal(session.messages[0].text, "first");
  assert.match(rec.summary, /摘录|first|done/);
  assert.equal(rec.source, "excerpt");
  assert.ok(rec.coverage);
});

test("beforeTurn/afterTurn hooks and delivery error do not fail native success", async () => {
  const dataDir = tmpDir("core-hook");
  const relay = makeRelay(dataDir, mockEngine("codex"), mockEngine("grok"));
  const s = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex" });
  const seen = [];
  relay.beforeTurn = async () => {
    seen.push("before");
    return { snap: 1 };
  };
  relay.afterTurn = async (session, msg, extra, before) => {
    seen.push(before && before.snap);
    throw new Error("artifact missing");
  };
  await relay.send(s.id, "hi", { taskId: "task_1" });
  const msg = relay.getSession(s.id).messages.find((m) => m.role === "agent");
  assert.deepEqual(seen, ["before", 1]);
  assert.equal(msg.status, "completed");
  assert.equal(msg.taskId, "task_1");
  assert.match(msg.deliveryError, /artifact missing/);
});

test("native failure still captures the actual partial file delivery", async () => {
  const dataDir = tmpDir("partial-delivery");
  const project = path.join(dataDir, "project");
  fs.mkdirSync(project);
  const codex = mockEngine("codex");
  codex.runTurn = async () => {
    fs.writeFileSync(path.join(project, "partial.txt"), "actual partial result");
    throw new Error("native process failed after writing");
  };
  const relay = makeRelay(dataDir, codex, mockEngine("grok"));
  try {
    const session = relay.createSession({ project, engine: "codex" });
    const result = await relay.send(session.id, "write a file", { executionMode: "project", taskId: "partial_task" });
    const reply = result.messages.find(m => m.role === "agent");
    assert.equal(reply.status, "failed");
    assert.match(reply.error, /native process failed/);
    const delivery = relay.listArtifacts(session.id).artifacts.find(a => a.name === "partial.txt");
    assert.ok(delivery, "the failed turn retains its actual changed file");
    assert.equal(delivery.taskId, "partial_task");
    assert.equal(delivery.messageId, reply.id);
    assert.equal(relay.readArtifactContent(delivery.id).buf.toString(), "actual partial result");
  } finally {
    await relay.close();
  }
});

test("truncated transfer records omitted history without marking it fully delivered", async () => {
  const dataDir = tmpDir("transfer-coverage");
  const codex = mockEngine("codex");
  const grok = mockEngine("grok");
  const relay = makeRelay(dataDir, codex, grok);
  try {
    relay.patchSettings({ contextMaxChars: 1024 });
    const s = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex" });
    codex.runTurn = async () => ({ status: "completed", text: "HISTORY_".repeat(600) });
    await relay.send(s.id, "ORIGINAL_TASK_8147");
    const first = s.messages.find(m => m.role === "user");
    const previous = s.messages.find(m => m.role === "agent");
    await relay.send(s.id, "CURRENT_TASK_8147", { engine: "grok" });
    const reply = s.messages.at(-1);
    assert.ok(grok.prompts[0].text.includes("CURRENT_TASK_8147"));
    assert.equal(reply.contextTransfer.truncated, true);
    assert.ok(reply.contextTransfer.omittedMessageIds.includes(first.id));
    assert.ok(reply.contextTransfer.partialMessageIds.includes(previous.id));
    assert.ok(!(previous.deliveredEngines || []).includes("grok"));
    const stillUnseen = unseenMessages(s, "grok");
    assert.ok(stillUnseen.some(m => m.id === first.id));
    assert.ok(stillUnseen.some(m => m.id === previous.id));
  } finally { await relay.close(); }
});

test("resume failure is classified and does not start a new native session", async () => {
  const dataDir = tmpDir("core-resume");
  const codex = mockEngine("codex");
  codex.threadResume = async () => { throw new Error("thread not found"); };
  const relay = makeRelay(dataDir, codex, mockEngine("grok"));
  const s = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex", nativeId: "thr_keep" });
  await relay.send(s.id, "hello");
  const msg = relay.getSession(s.id).messages[1];
  assert.equal(msg.status, "failed");
  assert.equal(msg.errorCode, "RESUME_FAILED");
  assert.match(msg.error, /thr_keep/);
  assert.equal(codex.threadStarts.length, 0);
  assert.equal(classifyError(new Error("无法接续原生会话 x")).code, "RESUME_FAILED");
});

test("custom acp connection uses grok-style prompt factory", async () => {
  const dataDir = tmpDir("core-custom");
  const grok = mockEngine("grok");
  const relay = makeRelay(dataDir, mockEngine("codex"), grok);
  relay.store.state.connections = {
    other: { id: "other", name: "Other", protocol: "acp", enabled: true },
  };
  const s = relay.createSession({ project: path.join(dataDir, "proj"), engine: "other" });
  await relay.send(s.id, "hello custom");
  assert.equal(grok.prompts.length, 1);
  assert.equal(grok.prompts[0].text, "hello custom");
  const msg = relay.getSession(s.id).messages.find((m) => m.role === "agent");
  assert.equal(msg.engine, "other");
  assert.equal(msg.protocol, "acp");
});

test("patchSession keeps draft/process and accepts title/model/mode", async () => {
  const dataDir = tmpDir("core-patch");
  const relay = makeRelay(dataDir, mockEngine("codex"), mockEngine("grok"));
  const s = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex" });
  s.draft = "keep";
  const patched = relay.patchSession(s.id, {
    title: "Renamed",
    pinned: true,
    archived: false,
    model: "m1",
    effort: "low",
    executionMode: "project",
    draft: "keep",
  });
  assert.equal(patched.title, "Renamed");
  assert.equal(patched.pinned, true);
  assert.equal(patched.model, "m1");
  assert.equal(patched.executionMode, "project");
  assert.equal(patched.draft, "keep");
});

test("inspectEngine delegates to registry", () => {
  const dataDir = tmpDir("core-insp");
  const relay = makeRelay(dataDir, mockEngine("codex"), mockEngine("grok"));
  assert.ok(relay.registry);
  assert.equal(typeof relay.inspectEngine, "function");
  assert.equal(typeof relay.getModels, "function");
});

test("current instruction survives a long compact summary", () => {
  const currentText = "CURRENT_TASK_MUST_SURVIVE_20260910";
  const packet = buildTransferText({
    engine: "grok",
    currentText,
    unseen: [],
    compact: { summary: "Earlier history. ".repeat(200), source: "user" },
    maxChars: 1000,
    session: { messages: [] },
  });
  assert.equal(packet.includes(currentText), true);
  const plan = planTransfer({
    engine: "grok",
    currentText,
    unseen: [
      { id: "u1", role: "user", text: "x".repeat(800) },
      { id: "a1", role: "agent", engine: "codex", text: "y".repeat(800) },
    ],
    maxChars: 400,
    session: { messages: [] },
  });
  assert.equal(plan.text.includes(currentText), true);
  assert.equal(plan.coverage.currentPreserved, true);
  assert.equal(plan.truncated, true);
});

test("switching agent does not inherit the previous engine model", async () => {
  const dataDir = tmpDir("core-model-iso");
  const codex = mockEngine("codex");
  const grok = mockEngine("grok");
  const relay = makeRelay(dataDir, codex, grok);
  const s = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex" });
  await relay.send(s.id, "hi", { model: "gpt-x", effort: "high" });
  assert.equal(codex.turns[0].model, "gpt-x");
  await relay.send(s.id, "review", { engine: "grok" });
  assert.equal(grok.lastOpts.model, null);
  const grokMsg = relay.getSession(s.id).messages.filter((m) => m.role === "agent").pop();
  assert.equal(grokMsg.requestedModel, null);
  assert.equal(grokMsg.confirmedModel, null);
  assert.equal(grokMsg.model, null);
});

test("history image is noted for acp and does not fail a text follow-up", async t => {
  const dataDir = tmpDir("core-img");
  const files = createAttachmentStore(dataDir);
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
  const relay = createRelay({
    dataDir,
    attachments: files,
    createCodex: (opts) => {
      const adapter = mockEngine("codex");
      adapter.onEvent = opts.onEvent;
      adapter.onApproval = opts.onApproval;
      adapter.runTurn = async function runTurn(p) {
        this.turns.push(p);
        return { status: "completed", completed: { status: "completed" }, text: "img-ok", turnId: "u1" };
      };
      adapter.threadStart = async () => ({ thread: { id: "thr_img" } });
      relay._codex = adapter;
      return adapter;
    },
    createGrok: (opts) => {
      const adapter = mockEngine("grok");
      adapter.onEvent = opts.onEvent;
      adapter.onPermission = opts.onPermission;
      adapter.initializeResult = { agentCapabilities: { image: false } };
      relay._grok = adapter;
      return adapter;
    },
  });
  t.after(() => relay.close());
  const s = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex" });
  const img = relay.addAttachment(s.id, { name: "shot.png", mime: "image/png", data: png.toString("base64") });
  await relay.send(s.id, "看图", { attachments: [img.id] });
  await relay.send(s.id, "文字复核", { engine: "grok" });
  const prompt = relay._grok.prompts[0].text;
  assert.match(prompt, /无法接收这些已发送图片/);
  assert.match(prompt, /shot\.png/);
  assert.match(prompt, /文字复核/);
});
