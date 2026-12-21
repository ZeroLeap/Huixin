"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { runContextEvidenceStdio } = require("../lib/context-evidence-mcp");
const { createContextEvidenceHost } = require("../lib/context-evidence-host");
const { createSessionResourceTools, resourceCatalogHint } = require("../lib/mh-resource-tools");
const { projectAsyncQuestions } = require("../lib/user-input");
const { tmpDir, waitUntil } = require("./helpers");

const ask = "huixin_ask_user";
const args = { questions: [{ title: "优先哪个方案？", options: ["学校", "专业"] }, { title: "还有什么限制？" }] };
const answers = { q_1: { answers: ["专业"] }, q_2: { answers: ["SYNTHETIC-ANSWER"] } };

function bridge({ env }) {
  const input = new PassThrough(), output = new PassThrough(), replies = new Map();
  const server = runContextEvidenceStdio({ input, output,
    url: env.MH_CONTEXT_EVIDENCE_BRIDGE_URL, token: env.MH_CONTEXT_EVIDENCE_BRIDGE_TOKEN });
  output.on("data", chunk => {
    const frame = JSON.parse(chunk);
    replies.set(frame.id, frame);
  });
  const send = (id, method, params = {}) => input.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  const question = (id, data = args) => send(id, "tools/call", { name: ask, arguments: data });
  const take = async id => {
    await waitUntil(() => replies.has(id), 3000);
    return replies.get(id);
  };
  return { close: server.close, send, question, take, replies };
}

async function fixture(t) {
  const dataDir = tmpDir("ask-user"), project = path.join(dataDir, "project");
  const rows = [{ id: "codex", found: true }];
  const scanner = { peek: () => rows, status: () => ({ scanning: false }), subscribe: () => () => {},
    async commandFor() { return "synthetic-never-executed"; }, async close() {} };
  let mcp, finish, prompt, hello, list;
  const relay = createRelay({ dataDir, resolveEngines: () => rows, engineScanner: scanner, harnessScanner: scanner,
    skillRoots: [], mcpSources: [], integrationEnv: {}, libraryHome: dataDir, artifactTimer: false,
    schedules: { timer: false }, projectMenu: { timer: false }, nativeHistory: { home: dataDir, roots: { codex: [] } },
    createCodex: opts => ({
      pendingUserInputs: new Set(),
      async start() {}, async initialize() {}, async close() { await mcp?.close(); finish?.("interrupted"); },
      async threadStart({ config }) {
        mcp = bridge(config["mcp_servers.mh_context_evidence"]);
        mcp.send(1, "initialize"); hello = (await mcp.take(1)).result;
        mcp.send(2, "tools/list"); list = (await mcp.take(2)).result.tools;
        return { thread: { id: "thread" } };
      },
      async runTurn({ text }) {
        prompt = text;
        this.activeTurn = { id: "turn" };
        opts.onEvent({ type: "notification", method: "turn/started", params: { threadId: "thread", turn: this.activeTurn } });
        return new Promise(resolve => { finish = status => resolve({ status, completed: { id: "turn", status }, text: "Done", turnId: "turn" }); });
      },
      async turnInterrupt() { finish("interrupted"); },
    }),
  });
  relay.patchSettings({ autoCollectArtifacts: false });
  const session = relay.createSession({ engine: "codex", project });
  const server = createAppServer({ relay, publicDir: path.join(__dirname, "../public"), port: 0 });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const running = relay.send(session.id, "Compare two options");
  t.after(async () => {
    finish?.("interrupted");
    await running;
    await relay.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  await waitUntil(() => finish, 4000);
  const job = relay.getJob(session.id);
  const reply = session.messages.find(item => item.id === job.agentMsgId);
  const post = async (card, values = answers, owner = session) => {
    const url = "http://127.0.0.1:" + server.address().port + "/api/sessions/" + owner.id + "/user-inputs/" + card.id;
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ answers: values }) });
    return { status: res.status, data: await res.json() };
  };
  assert.ok(list.some(tool => tool.name === ask));
  assert.match(hello.instructions, /huixin_ask_user/);
  assert.match(prompt, /huixin_ask_user/);
  return { relay, session, mcp, job, reply, post, running, finish };
}

test("a confirmed answer reaches the waiting Codex MCP invocation while the very same turn is still active", async t => {
  const { relay, session, mcp, reply, job, post, running, finish } = await fixture(t);
  const frames = [];
  t.after(relay.subscribe(session.id, { write(data) { frames.push(data); } }));
  mcp.question(3);
  await waitUntil(() => reply.userInputs?.length);
  const card = reply.userInputs[0];
  assert.equal(card.isBlocking, true);
  assert.deepEqual(card.questions.map(q => [q.id, q.question, q.isOther]), [["q_1", args.questions[0].title, true], ["q_2", args.questions[1].title, true]]);
  assert.equal(card.turnId, "turn");
  assert.equal(job.pendingApprovals.size, 0);
  assert.equal(job.adapter.pendingUserInputs.size, 1);
  assert.equal(mcp.replies.has(3), false);
  mcp.send(4, "ping");
  assert.deepEqual((await mcp.take(4)).result, {});
  const other = relay.createSession({ project: session.project, engine: "codex" });
  assert.equal((await post(card, answers, other)).status, 409);
  assert.equal((await post(card, { ...answers, q_2: { answers: ["a".repeat(2001)] } })).status, 400);
  assert.equal(card.status, "pending");
  const response = await post(card);
  assert.equal(response.status, 200);
  assert.equal(response.data.status, "answered");
  const { result } = await mcp.take(3);
  assert.equal(result.isError, false);
  assert.deepEqual(JSON.parse(result.content[0].text), { answers });
  assert.equal(relay.getJob(session.id), job);
  assert.equal(reply.status, "streaming");
  assert.equal(job.pendingUserInputs.size, 0);
  assert.equal(job.adapter.pendingUserInputs.size, 0);
  assert.equal((await post(card)).status, 409);
  assert.equal(session.messages.filter(m => m.role === "user").length, 1);
  finish("completed");
  await running;
  assert.doesNotMatch(JSON.stringify([response.data, session, frames]), /SYNTHETIC-ANSWER/);
});

test("explicit user cancellation unblocks the MCP call without consent or a new turn", async t => {
  const { relay, session, mcp, reply, job, post } = await fixture(t);
  mcp.question(3);
  await waitUntil(() => reply.userInputs?.length);
  const card = reply.userInputs[0];
  relay.respondUserInput(session.id, card.id, { action: "cancel" });
  const { result } = await mcp.take(3);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /已取消.*请勿推断/);
  assert.equal(job.pendingUserInputs.size, 0);
  assert.equal(job.adapter.pendingUserInputs.size, 0);
  assert.equal(relay.getJob(session.id), job);
  assert.equal(reply.status, "streaming");
  assert.equal((await post(card)).status, 409);
});

test("concurrent, cancelled, stopped and malformed questions cannot collect a later answer", async t => {
  const { relay, session, mcp, reply, job, post } = await fixture(t);
  for (const [index, data] of [{ ...args, sessionId: "foreign" }, { questions: [{ title: "X", options: ["A", "A"] }] },
    { questions: [{ title: "X", isSecret: true }] }, { questions: Array(6).fill({ title: "X" }) }].entries()) {
    mcp.question(10 + index, data);
    assert.equal((await mcp.take(10 + index)).result.isError, true);
  }
  assert.equal(job.pendingUserInputs.size, 0);
  mcp.question(3);
  await waitUntil(() => reply.userInputs?.length);
  const first = reply.userInputs[0];
  mcp.question(4);
  assert.equal((await mcp.take(4)).result.isError, true);
  assert.equal(job.pendingUserInputs.size, 1);
  mcp.send(undefined, "notifications/cancelled", { requestId: 3 });
  assert.equal((await mcp.take(3)).error.code, -32800);
  await waitUntil(() => first.status === "expired");
  mcp.question(5);
  await waitUntil(() => reply.userInputs.length === 2);
  assert.equal((await post(first)).status, 409);
  assert.equal(reply.userInputs[1].status, "pending");
  await relay.stop(session.id);
  assert.equal(reply.userInputs[1].status, "expired");
  assert.equal(job.pendingUserInputs.size, 0);
  assert.equal((await post(reply.userInputs[1])).status, 409);
});

test("timeouts and a replaced turn expire only their own pending card", async t => {
  const { mcp, reply, job, post } = await fixture(t);
  const controller = new AbortController();
  const pending = job.contextEvidenceHandle.resourceTools.call(ask, args, controller.signal);
  await waitUntil(() => reply.userInputs?.length);
  controller.abort(new DOMException("synthetic timeout", "TimeoutError"));
  await assert.rejects(pending, { statusCode: 409 });
  assert.equal(reply.userInputs[0].decisionReason, "timeout");
  assert.equal((await post(reply.userInputs[0])).status, 409);
  assert.equal(job.adapter.pendingUserInputs.size, 0);
  mcp.question(3);
  await waitUntil(() => reply.userInputs.length === 2);
  job.turnId = "replaced";
  assert.equal((await post(reply.userInputs[1])).status, 409);
  assert.equal((await mcp.take(3)).result.isError, true);
  assert.equal(reply.userInputs[1].status, "expired");
  assert.equal(job.pendingUserInputs.size, 0);
  assert.equal(job.adapter.pendingUserInputs.size, 0);
});

test("only negotiated Codex connections see the blocking question tool and prompt", async t => {
  const session = { id: "s", project: "synthetic" };
  const job = { protocol: "acp", contextEvidenceConfigured: true };
  const relay = { getJob: () => job, getCapabilityCatalog() {}, listProjects: () => ({ projects: [] }), _waitUserInput() { assert.fail(); } };
  const host = createContextEvidenceHost({ getSession: () => session, readEvidence() {},
    resourceToolsForSession: owner => createSessionResourceTools(relay, owner) });
  const handle = job.contextEvidenceHandle = host.forSession(session.id);
  const mcp = bridge((await handle.integration()).codex);
  t.after(async () => { await mcp.close(); await host.close(); });
  mcp.send(1, "initialize");
  assert.doesNotMatch((await mcp.take(1)).result.instructions, /huixin_ask_user/);
  mcp.send(2, "tools/list");
  assert.equal((await mcp.take(2)).result.tools.some(tool => tool.name === ask), false);
  mcp.question(3);
  assert.equal((await mcp.take(3)).error.code, -32602);
  for (const protocol of ["acp", "pi-sdk", "codex"]) {
    job.protocol = protocol;
    assert.doesNotMatch(resourceCatalogHint(relay, session, job), /huixin_ask_user/);
  }
});

test("a validated native async card fills a missing turn id only from the matching active turn", () => {
  const job = { protocol: "codex", nativeId: "thread", turnId: "live" }, message = {};
  const event = (turnId, questions) => ({ type: "notification", method: "item/completed", params: {
    threadId: "thread", turnId, item: { type: "agentMessage", id: "ask", delivery: "async", questions } } });
  assert.equal(projectAsyncQuestions(message, job, event("other", args.questions)), false);
  assert.equal(projectAsyncQuestions(message, job, event("live", [{ title: "" }])), false);
  assert.equal(message.turnId, undefined);
  assert.equal(projectAsyncQuestions(message, job, event("live", args.questions)), true);
  assert.equal(message.turnId, "live");
});
