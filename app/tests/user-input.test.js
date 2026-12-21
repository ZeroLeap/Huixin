"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createEngineRegistry } = require("../lib/engines");
const { migrateState } = require("../lib/store");
const { tmpDir, waitUntil, replyMethod, parseWritten, cleanupFakeSend } = require("./helpers");
const { CodexAppServerAdapter } = require("../../probes/adapters/codex-app-server");
const { GrokAcpAdapter } = require("../../probes/adapters/grok-acp");
const { ClaudeSession } = require("../lib/claude-acp-shim");
const { executionFromEvents } = require("../lib/turn-view");

function request(port, route, body) {
  const data = Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: route, method: "POST", headers: {
      "content-type": "application/json", "content-length": data.length,
    } }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    });
    req.on("error", reject);
    req.end(data);
  });
}

async function fixture(t, engine = "codex") {
  const dataDir = tmpDir("user-input");
  let adapter;
  let resolveTurn;
  const factory = (opts) => (adapter = {
    client: { closed: false }, onUserInput: opts.onUserInput,
    async start() {}, async initialize() {},
    async threadStart() { return { thread: { id: "native" } }; },
    async sessionNew() { return { sessionId: "native" }; },
    async runTurn() {
      this.activeTurn = { id: "turn-1" };
      opts.onEvent({ type: "notification", method: "turn/started", params: { threadId: "native", turn: this.activeTurn } });
      return new Promise((resolve) => { resolveTurn = resolve; });
    },
    sessionPrompt() { return this.runTurn(); },
    event(method, params) { opts.onEvent({ type: "notification", method, params }); },
    finish(status = "completed") {
      if (resolveTurn) { const resolve = resolveTurn; resolveTurn = null; resolve({ completed: { id: "turn-1", status } }); }
    },
    async turnInterrupt() { this.finish("interrupted"); },
    async close() { this.client.closed = true; this.finish("interrupted"); },
  });
  const relay = createRelay({ dataDir, createCodex: factory, createGrok: factory, schedules: { timer: false } });
  relay.store.state.settings.autoCollectArtifacts = false;
  const session = relay.createSession({ project: path.join(dataDir, "project"), engine });
  const sending = relay.send(session.id, "fixture request");
  await waitUntil(() => resolveTurn);
  const server = createAppServer({ relay, port: 0, publicDir: path.join(__dirname, "..", "public") });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    adapter.finish("interrupted");
    await sending;
    await relay.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return { relay, session, adapter, sending, dataDir, port: server.address().port };
}

function ask(f, id = 7, params = {}) {
  return f.adapter.onUserInput({ id, method: "item/tool/requestUserInput", params: {
    threadId: "native", turnId: "turn-1", itemId: "ask-1",
    questions: [{ id: "choice", header: "选择", question: "下一步做什么？", isOther: false, isSecret: false,
      options: [{ label: "继续", description: "继续验证" }, { label: "检查", description: "检查结果" }] }], ...params,
  } });
}

const cardOf = (f) => f.session.messages.find((m) => m.role === "agent").userInputs.at(-1);
const route = (f, card) => `/api/sessions/${f.session.id}/user-inputs/${card.id}`;

test("async replies reach the live Codex turn once and belong to the question that was submitted", async t => {
  const f = await fixture(t);
  const msg = f.session.messages[1], calls = [];
  f.adapter.canSteer = true;
  f.adapter.turnSteer = async params => {
    assert.equal(f.session.busy, true);
    calls.push(params);
    return { turnId: params.expectedTurnId };
  };
  const askItem = id => f.adapter.event("item/completed", {
    threadId: "native", turnId: "turn-1", item: { id, type: "agentMessage", delivery: "async",
      text: "Choose " + id, questions: [{ title: "Choose " + id, options: ["A", "B"] }] }
  });
  const send = body => request(f.port, "/api/sessions/" + f.session.id + "/steer",
    { expectedTurnId: "turn-1", text: "B", ...body });
  askItem("question-1");
  const note = await send({ clientRequestId: "ordinary", text: "also check dates" });
  assert.equal(note.status, 200);
  assert.equal(note.body.message.steerQuestionItemId, undefined);
  askItem("question-2");
  const answer = { clientRequestId: "answer", expectedReplyId: msg.id, expectedQuestionItemId: "question-2" };
  for (const change of [{ expectedQuestionItemId: "question-1" }, { expectedReplyId: "other" }]) {
    const stale = await send({ ...answer, ...change, clientRequestId: "old" });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.fallback, undefined);
  }
  const result = await send(answer);
  assert.equal(result.status, 200);
  assert.equal(result.body.message.steerReplyId, msg.id);
  assert.equal(result.body.message.steerQuestionItemId, "question-2");
  assert.equal(result.body.delivery.state, "accepted");
  assert.equal((await send(answer)).body.message.id, result.body.message.id);
  assert.equal((await send({ ...answer, clientRequestId: "second-window" })).status, 409);
  assert.equal((await send({ ...answer, expectedQuestionItemId: "question-1" })).status, 409);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], { threadId: "native", expectedTurnId: "turn-1", input: [{ type: "text", text: "B" }] });
  assert.equal(f.session.busy, true);
  assert.equal(Object.keys(f.relay.store.state.tasks).length, 0);
  f.adapter.finish();
  await f.sending;
});

test("an async question distinguishes a closed turn from an unsupported live steer", async t => {
  const f = await fixture(t);
  const msg = f.session.messages[1], scope = { threadId: "native", turnId: "turn-1" };
  f.adapter.event("item/completed", { ...scope, item: { type: "agentMessage", phase: "commentary",
    id: "ask", delivery: "async", text: "Choose", questions: [{ title: "Choose" }] } });
  const send = clientRequestId => request(f.port, "/api/sessions/" + f.session.id + "/steer", {
    clientRequestId, expectedTurnId: "turn-1", text: "B", expectedQuestionItemId: "ask", expectedReplyId: msg.id
  });
  const busy = await send("unsupported");
  assert.equal(busy.status, 409);
  assert.notEqual(busy.body.code, "STEER_TURN_CLOSED");
  f.adapter.canSteer = true;
  f.adapter.turnSteer = () => assert.fail("must not submit after the final answer");
  f.adapter.event("item/started", { ...scope, item: { type: "agentMessage", phase: "final_answer", id: "end" } });
  const closing = await send("finishing");
  assert.equal(closing.status, 409);
  assert.equal(closing.body.code, "STEER_TURN_CLOSED");
  assert.equal(closing.body.deliveryState, "rejected");
  f.adapter.finish();
  await f.sending;
});

test("Codex async questions survive group projection, without blocking or gluing the next answer to an option", async t => {
  const f = await fixture(t);
  const parent = f.relay.createSession({ project: f.session.project, engine: "codex" });
  f.session.parentSessionId = parent.id;
  f.session.groupLane = { parentSessionId: parent.id, memberId: "member" };
  parent.groupLanes = { member: f.session.id };
  const frames = [];
  t.after(f.relay.subscribe(parent.id, { write(frame) { frames.push(frame); } }));
  const scope = { threadId: "native", turnId: "turn-1" };
  const item = { type: "agentMessage", delivery: "async", id: "a", text: "安装？\n\n- 允许\n- 离线",
    questions: [{ title: "安装？", options: ["允许", "离线"], extra: "NOT_FOR_CARD" }, { title: "补充说明" }] };
  const msg = f.session.messages[1];
  f.adapter.event("item/completed", { ...scope, item, threadId: "foreign" });
  f.adapter.event("item/completed", { ...scope, item, turnId: "old" });
  f.adapter.event("item/completed", { ...scope, item: { ...item, id: "bad", text: "", questions: [{ title: "?", options: [42] }] } });
  assert.equal(msg.asyncQuestions, undefined);
  f.adapter.event("item/completed", { ...scope, item });
  assert.equal(msg.asyncQuestions.length, 2);
  assert.equal(msg.asyncQuestions[1].options.length, 0);
  assert.equal(msg.asyncQuestions[0].isOther, true);
  assert.deepEqual(msg.asyncQuestions[0].options, [{ label: "允许" }, { label: "离线" }]);
  assert.equal(f.relay.getJob(f.session.id).pendingUserInputs.size, 0);
  await waitUntil(() => frames.some(frame => frame.includes('"asyncQuestions"')));
  assert.equal(frames.some(frame => frame.includes("NOT_FOR_CARD")), false);
  const final = { id: "b", type: "agentMessage", phase: "final_answer", text: "继续检查。" };
  for (const delta of ["继续", "检查。"]) f.adapter.event("item/agentMessage/delta", { ...scope, itemId: "b", delta });
  assert.equal(msg.text, item.text + "\n\n" + final.text);
  f.adapter.event("turn/completed", { threadId: scope.threadId, turn: { id: scope.turnId, status: "completed", items: [item, final] } });
  f.adapter.finish();
  await f.sending;
  const mirrored = parent.messages.find(m => m.asyncQuestionItemId === "a");
  assert.equal(mirrored.memberId, "member");
  assert.equal(mirrored.status, "completed");
  assert.deepEqual(mirrored.asyncQuestions, msg.asyncQuestions);
  assert.equal(mirrored.text, item.text + "\n\n" + final.text);
});

test("Codex terminal-only async questions do not become approval requests, and repeated items do not reopen old questions", async t => {
  const f = await fixture(t);
  const first = { id: "one", type: "agentMessage", delivery: "async", questions: [{ title: "First?" }], text: "First?" };
  const second = { id: "two", type: "agentMessage", questions: [{ title: "Second?", options: null }], text: "Second?" };
  const emit = item => f.adapter.event("item/completed", { threadId: "native", turnId: "turn-1", item });
  emit(first);
  const msg = f.session.messages[1];
  const original = msg.asyncQuestions;
  emit(first);
  assert.equal(msg.asyncQuestions, original);
  f.adapter.event("turn/completed", { threadId: "native", turn: { id: "turn-1", status: "completed", items: [first, second] } });
  assert.equal(msg.asyncQuestionItemId, "two");
  assert.equal(msg.asyncQuestions[0].question, "Second?");
  assert.deepEqual(msg.asyncQuestions[0].options, []);
  assert.equal(msg.approvals?.length || 0, 0);
  assert.equal(msg.userInputs?.length || 0, 0);
});

test("HTTP user answers complete the original pending request exactly once", async (t) => {
  const f = await fixture(t);
  const pending = ask(f);
  const card = cardOf(f);
  assert.equal(card.status, "pending");
  const result = await request(f.port, route(f, card), { answers: { choice: { answers: ["继续"] } } });
  assert.equal(result.status, 200);
  assert.equal(result.body.status, "answered");
  assert.equal(result.body.answers, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(await pending)), { answers: { choice: { answers: ["继续"] } } });
  assert.equal((await request(f.port, route(f, card), { answers: { choice: { answers: ["检查"] } } })).status, 409);
});

test("explicit cancel releases only the targeted RPC without answering or ending the turn", async (t) => {
  const f = await fixture(t);
  const pending = ask(f), card = cardOf(f);
  const next = ask(f, 8), other = cardOf(f);
  const cancel = { action: "cancel" };
  const answer = { answers: { choice: { answers: ["检查"] } } };
  const foreign = f.relay.createSession({ project: f.session.project, engine: "codex" });
  assert.equal((await request(f.port, route({ session: foreign }, card), cancel)).status, 409);
  for (const body of [{ ...cancel, ...answer }, { action: "skip", ...answer }, { ...cancel, optionId: "allow" }]) {
    assert.equal((await request(f.port, route(f, card), body)).status, 400);
    assert.equal(card.status, "pending");
  }
  const result = await request(f.port, route(f, card), cancel);
  assert.equal(result.status, 200);
  assert.equal(result.body.status, "expired");
  assert.equal(result.body.decisionReason, "cancelled");
  assert.equal(result.body.answers, undefined);
  assert.deepEqual(await pending, { answers: {} });
  assert.equal(f.relay.getJob(f.session.id).pendingUserInputs.size, 1);
  assert.equal(other.status, "pending");
  for (const body of [cancel, answer]) assert.equal((await request(f.port, route(f, card), body)).status, 409);
  assert.equal((await request(f.port, route(f, other), answer)).status, 200);
  assert.deepEqual((await next).answers.choice, answer.answers.choice);
  assert.equal((await request(f.port, route(f, other), cancel)).status, 409);
  assert.equal(other.status, "answered");
});

test("a failed decision write leaves the question pending for retry", async (t) => {
  const f = await fixture(t);
  const pending = ask(f), card = cardOf(f);
  const save = f.relay.saveNow;
  f.relay.saveNow = () => { throw new Error("simulated write failure"); };
  try {
    assert.throws(() => f.relay.respondUserInput(f.session.id, card.id, { action: "cancel" }), /simulated write failure/);
    assert.equal(card.status, "pending");
    assert.equal(card.finishedAt, undefined);
    assert.equal(card.decisionReason, undefined);
    assert.ok(f.relay.getJob(f.session.id).pendingUserInputs.has(card.id));
  } finally { f.relay.saveNow = save; }
  f.relay.respondUserInput(f.session.id, card.id, { answers: { choice: { answers: ["继续"] } } });
  assert.deepEqual((await pending).answers.choice, { answers: ["继续"] });
});

test("invalid, missing and unsupported answers return 400 without consuming the pending request", async (t) => {
  const f = await fixture(t);
  const pending = ask(f);
  const card = cardOf(f);
  for (const body of [null, {}, { answers: {} }, { answers: { unknown: { answers: ["x"] } } },
    { answers: { choice: { answers: [] } } }, { answers: { choice: { answers: [" "] } } },
    { answers: { choice: { answers: ["无此选项"] } } }, { answers: { choice: { answers: ["继续", "检查"] } } }]) {
    assert.equal((await request(f.port, route(f, card), body)).status, 400);
    assert.equal(card.status, "pending");
  }
  f.relay.respondUserInput(f.session.id, card.id, { answers: { choice: { answers: ["检查"] } } });
  await pending;
});

test("free and secret answers are sent once but never retained in HTTP cards, snapshots or storage", async (t) => {
  const f = await fixture(t);
  const pending = ask(f, "secret-id", { isBlocking: false, questions: [
    { id: "secret", question: "合成密码", isSecret: true, options: null },
    { id: "free", question: "其他说明", isOther: true, options: [{ label: "默认" }] },
  ] });
  const card = cardOf(f);
  assert.equal(card.isBlocking, false);
  const secret = "SYNTHETIC_ANSWER_ONLY_7391";
  const free = "SYNTHETIC_FREE_ANSWER_9183";
  const result = await request(f.port, route(f, card), { answers: {
    secret: { answers: [secret] }, free: { answers: [free] },
  } });
  assert.equal(result.status, 200);
  assert.equal((await pending).answers.secret.answers[0], secret);
  for (const serialized of [JSON.stringify(result.body), JSON.stringify(f.relay.snapshot()), fs.readFileSync(path.join(f.dataDir, "state.json"), "utf8")]) {
    assert.ok(!serialized.includes(secret));
    assert.ok(!serialized.includes(free));
  }
});

test("foreign thread, turn, adapter, protocol and duplicate request IDs cannot attach input cards", async (t) => {
  const f = await fixture(t);
  for (const params of [{ threadId: "other" }, { turnId: "old" }, { itemId: "" }, { questions: [] }]) {
    assert.throws(() => ask(f, 7, params), (error) => error.code === -32602);
  }
  const pending = ask(f, 7);
  assert.throws(() => ask(f, 7), /重复/);
  assert.throws(() => f.relay._waitUserInput(f.session.id, "codex", {}, {}), /不属于/);
  f.relay.respondUserInput(f.session.id, cardOf(f).id, { answers: { choice: { answers: ["继续"] } } });
  await pending;
  assert.throws(() => ask(f, 7), /重复/);
});

test("stopping expires input before native interrupt and late answers conflict", async (t) => {
  const f = await fixture(t);
  const pending = ask(f);
  const card = cardOf(f);
  await f.relay.stop(f.session.id);
  assert.deepEqual(await pending, { answers: {} });
  assert.equal(card.status, "expired");
  assert.equal(card.decisionReason, "stop");
  assert.equal((await request(f.port, route(f, card), { answers: { choice: { answers: ["继续"] } } })).status, 409);
});

test("turn completion expires unanswered nonblocking input", async (t) => {
  const f = await fixture(t);
  const pending = ask(f, 7, { isBlocking: false });
  const card = cardOf(f);
  f.adapter.finish();
  await f.sending;
  assert.deepEqual(await pending, { answers: {} });
  assert.equal(card.decisionReason, "turn-ended");
});

test("close and restart leave no actionable stale questions", async (t) => {
  const f = await fixture(t);
  const pending = ask(f);
  const before = JSON.parse(JSON.stringify(f.relay.store.state));
  const migrated = migrateState(before);
  const restored = migrated.sessions[f.session.id].messages.find((m) => m.role === "agent").userInputs[0];
  assert.equal(restored.status, "expired");
  assert.equal(restored.decisionReason, "restart");
  const card = cardOf(f);
  await f.relay.close();
  assert.deepEqual(await pending, { answers: {} });
  assert.equal(card.decisionReason, "close");
});

test("serverRequest/resolved matches exact native thread and request ID type", async (t) => {
  const f = await fixture(t);
  const pending = ask(f, 7);
  const card = cardOf(f);
  f.adapter.event("serverRequest/resolved", { threadId: "other", requestId: 7 });
  f.adapter.event("serverRequest/resolved", { threadId: "native", requestId: "7" });
  assert.equal(card.status, "pending");
  f.adapter.event("serverRequest/resolved", { threadId: "native", requestId: 7 });
  assert.deepEqual(await pending, { answers: {} });
  assert.equal(card.decisionReason, "resolved");
});

test("ACP adapters do not receive a Codex user-input callback", async (t) => {
  const f = await fixture(t, "grok");
  assert.equal(f.adapter.onUserInput, undefined);
});

test("production registry factories preserve user-input callback for Codex protocol", async () => {
  const callback = () => Promise.resolve({ answers: {} });
  const registry = createEngineRegistry({ engineScanner: {
    peek: () => [], resolveEngine: async () => ({ found: true, spawnCommand: "nonexistent-fake-codex" }),
    commandFor: async () => "nonexistent-fake-codex", isFile: async () => true, close: async () => {},
  }, getConnections: () => ({
    codex: { id: "codex", protocol: "codex", command: "nonexistent-fake-codex" },
  }) });
  try {
    const direct = registry.create("codex", { onUserInput: callback, fake: true });
    assert.equal(direct.onUserInput, callback);
    const asyncAdapter = await registry.createAsync("codex", { onUserInput: callback, fake: true });
    assert.equal(asyncAdapter.onUserInput, callback);
  } finally { await registry.closeEngineDiscovery(); }
});

test("Codex wire request reaches Relay SSE snapshot and the original wire response", async (t) => {
  const dataDir = tmpDir("user-input-wire");
  const holder = {};
  const relay = createRelay({ dataDir, schedules: { timer: false }, createCodex: (opts) => {
    holder.adapter = new CodexAppServerAdapter({ ...opts, fake: true });
    return holder.adapter;
  } });
  relay.store.state.settings.autoCollectArtifacts = false;
  const session = relay.createSession({ project: path.join(dataDir, "project"), engine: "codex" });
  const sending = relay.send(session.id, "wire fixture");
  t.after(async () => { await cleanupFakeSend(holder, sending); await relay.close(); });
  await waitUntil(() => holder.adapter && holder.adapter.client);
  const answered = new Set();
  const adapter = holder.adapter;
  await replyMethod(adapter, "initialize", {}, answered);
  await replyMethod(adapter, "thread/start", { thread: { id: "thr_1" } }, answered);
  await replyMethod(adapter, "turn/start", { turn: { id: "u1", status: "inProgress" } }, answered);
  // The adapter accepts the turn on the tick after the reply is read. Until
  // then a request naming that turn is refused as belonging to an unconfirmed
  // start, so let the acknowledgement land before feeding more lines.
  await waitUntil(() => adapter.activeTurn && adapter.activeTurn.id === "u1");
  adapter.client.ingestLine(JSON.stringify({ method: "turn/started", params: { threadId: "thr_1", turn: { id: "u1" } } }));
  const frames = [];
  const unsubscribe = relay.subscribe(session.id, { write: (frame) => frames.push(frame) });
  t.after(unsubscribe);
  adapter.client.ingestLine(JSON.stringify({ id: 91, method: "item/tool/requestUserInput", params: {
    threadId: "thr_1", turnId: "u1", itemId: "wire-ask", questions: [{ id: "q", question: "输入测试答案", isSecret: true }],
  } }));
  await waitUntil(() => session.messages[1].userInputs && session.messages[1].userInputs.length);
  const card = session.messages[1].userInputs[0];
  assert.ok(frames.some((frame) => frame.includes(card.id) && frame.includes('"status":"pending"')));
  relay.respondUserInput(session.id, card.id, { answers: { q: { answers: ["SYNTHETIC_WIRE_ANSWER"] } } });
  await waitUntil(() => parseWritten(adapter).some(({ msg }) => msg.id === 91 && msg.result));
  const response = parseWritten(adapter).find(({ msg }) => msg.id === 91 && msg.result).msg;
  assert.equal(response.result.answers.q.answers[0], "SYNTHETIC_WIRE_ANSWER");
  assert.ok(!JSON.stringify(adapter.events).includes("SYNTHETIC_WIRE_ANSWER"));
  assert.ok(frames.every((frame) => !frame.includes("SYNTHETIC_WIRE_ANSWER")));
  adapter.client.ingestLine(JSON.stringify({ id: 92, method: "item/tool/requestUserInput", params: {
    threadId: "thr_1", turnId: "u1", itemId: "wire-cancel", questions: [{ id: "q", question: "略过这一题？" }],
  } }));
  await waitUntil(() => session.messages[1].userInputs.length === 2);
  const skipped = session.messages[1].userInputs[1];
  relay.respondUserInput(session.id, skipped.id, { action: "cancel" });
  await waitUntil(() => parseWritten(adapter).some(({ msg }) => msg.id === 92 && msg.result));
  assert.deepEqual(parseWritten(adapter).filter(({ msg }) => msg.id === 92).map(({ msg }) => msg.result), [{ answers: {} }]);
  assert.equal(adapter.pendingUserInputs.size, 0);
  assert.ok(frames.some(frame => frame.includes(skipped.id) && frame.includes('"decisionReason":"cancelled"')));
  adapter.client.ingestLine(JSON.stringify({ method: "turn/completed", params: { threadId: "thr_1", turn: { id: "u1", status: "completed" } } }));
  await sending;
});

test("terminal notification expires questions before the adapter runTurn promise settles", async (t) => {
  const f = await fixture(t);
  const pending = ask(f);
  const card = cardOf(f);
  f.adapter.event("turn/completed", { threadId: "native", turn: { id: "turn-1", status: "completed" } });
  assert.equal(card.status, "expired");
  assert.deepEqual(await pending, { answers: {} });
  assert.throws(() => f.relay.respondUserInput(f.session.id, card.id, { answers: { choice: { answers: ["继续"] } } }), (error) => error.statusCode === 409);
});

test("Claude AskUserQuestion bridges through askUserInput into updatedInput.answers", async () => {
  const written = [];
  const received = [];
  const session = new ClaudeSession({
    id: "11111111-1111-4111-8111-111111111111",
    askUserInput: async (params) => {
      received.push(params);
      return { answers: { [params.questions[0].id]: { answers: ["选项 A"] } } };
    },
  });
  session.turn = { resolve() {}, reject() {}, streamed: false, subagents: new Map() };
  session.write = (msg) => written.push(msg);

  await session.permission({
    type: "control_request",
    request_id: "req_ask_1",
    request: {
      subtype: "can_use_tool",
      tool_name: "AskUserQuestion",
      tool_use_id: "tu_1",
      input: {
        questions: [{
          header: "架构",
          question: "选择存储方案？",
          multiSelect: false,
          options: [{ label: "选项 A", description: "SQLite" }, { label: "选项 B", description: "JSON" }],
        }],
      },
    },
  });

  assert.equal(received.length, 1);
  assert.equal(received[0].questions[0].question, "选择存储方案？");
  assert.equal(written.length, 1);
  assert.equal(written[0].type, "control_response");
  assert.equal(written[0].response.subtype, "success");
  assert.equal(written[0].response.response.behavior, "allow");
  assert.deepEqual(written[0].response.response.updatedInput.answers, { "选择存储方案？": "选项 A" });
});

test("GrokAcpAdapter routes mh/request_user_input to onUserInput with session/turn scope", async (t) => {
  const calls = [];
  const adapter = new GrokAcpAdapter({
    command: "fake-claude",
    cwd: process.cwd(),
    fake: true,
    onUserInput: async (req) => {
      calls.push(req);
      return { answers: { q_1: { answers: ["继续"] } } };
    },
  });
  t.after(() => adapter.close());
  await adapter.start();
  adapter.sessionId = "sess-claude-1";
  adapter.promptToken = { id: "acp_turn_1" };

  const res = await adapter._handleUserInput({
    sessionId: "sess-claude-1",
    itemId: "tu_ask",
    questions: [{ id: "q_1", question: "是否继续？", options: [{ label: "继续" }] }],
  }, "ui_1");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "item/tool/requestUserInput");
  assert.equal(calls[0].params.threadId, "sess-claude-1");
  assert.equal(calls[0].params.turnId, "acp_turn_1");
  assert.deepEqual(res, { answers: { q_1: { answers: ["继续"] } } });

  await assert.rejects(() => adapter._handleUserInput({ sessionId: "wrong-session", questions: [] }, "ui_2"), /does not match/);
});

test("turn-view preserves structured askQuestions from ACP ask_question rawInput", () => {
  const ex = executionFromEvents("antigravity", [
    {
      type: "notification",
      method: "session/update",
      params: {
        sessionId: "agy-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_ask_1",
          title: "Run ask_question",
          kind: "other",
          status: "in_progress",
          rawInput: {
            questions: [{
              question: "选择哪种交互？",
              is_multi_select: true,
              options: ["(Recommended) 卡片分页", "纯文本"],
            }],
          },
        },
      },
    },
  ], { sessionId: "agy-1" }, "acp");
  const item = ex.items.find((x) => x.id === "tc_ask_1");
  assert.ok(item && Array.isArray(item.askQuestions));
  assert.equal(item.askQuestions.length, 1);
  assert.equal(item.askQuestions[0].question, "选择哪种交互？");
  assert.equal(item.askQuestions[0].multiSelect, true);
  assert.equal(item.askQuestions[0].options[0].label, "(Recommended) 卡片分页");
});

test("group-lane userInputs mirror to parent SSE and accept answering via owned parent session route", async (t) => {
  const f = await fixture(t);
  const parent = f.relay.createSession({ project: f.session.project, engine: "codex" });
  f.session.parentSessionId = parent.id;
  f.session.groupLane = { parentSessionId: parent.id, memberId: "mem_ui" };
  parent.groupLanes = { mem_ui: f.session.id };

  const parentFrames = [];
  const unsub = f.relay.subscribe(parent.id, { write: (frame) => parentFrames.push(frame) });
  t.after(unsub);

  const pending = ask(f);
  const card = cardOf(f);
  assert.ok(parentFrames.some((frame) => frame.includes(card.id) && frame.includes('"status":"pending"')));

  const answered = await request(f.port, `/api/sessions/${parent.id}/user-inputs/${card.id}`, {
    answers: { choice: { answers: ["检查"] } },
  });
  assert.equal(answered.status, 200);
  const resolved = await pending;
  assert.deepEqual(resolved.answers.choice, { answers: ["检查"] });
  const mirrored = parent.messages.flatMap((m) => m.userInputs || []).find((c) => c.id === card.id);
  assert.equal(mirrored?.status, "answered");
  assert.ok(parentFrames.some((frame) => frame.includes(card.id) && frame.includes('"status":"answered"')));

  const cancelPending = ask(f, 8), cancelCard = cardOf(f);
  const cancelled = await request(f.port, route({ session: parent }, cancelCard), { action: "cancel" });
  assert.equal(cancelled.status, 200);
  assert.deepEqual(await cancelPending, { answers: {} });
  assert.ok(parentFrames.some(frame => frame.includes(cancelCard.id) && frame.includes('"decisionReason":"cancelled"')));
  assert.equal(mirrored.status, "answered");
});
