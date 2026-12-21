"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { tmpDir, waitUntil } = require("./helpers");

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["note", "flag", "count", "label", "picks"],
  properties: {
    note: { type: "string", minLength: 1 },
    flag: { type: "boolean" },
    count: { type: "integer", minimum: 0 },
    blank: { type: "string" },
    label: { type: "string", enum: ["甲", "乙"] },
    picks: { type: "array", items: { type: "string", enum: ["a", "b"] }, minItems: 1, maxItems: 2 },
  },
};

function staticScanner() {
  return {
    scanHarnessesAsync: async () => [],
    peek: () => [],
    status: () => ({ scannedAt: "2026-10-21T00:00:00.000Z", scanning: false }),
    subscribe: () => () => {},
    async close() {},
  };
}

function request(port, method, route, body) {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const headers = { Host: `127.0.0.1:${port}` };
    if (payload) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = payload.length;
    }
    const req = http.request({ hostname: "127.0.0.1", port, method, path: route, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(new Error(`HTTP test timed out: ${method} ${route}`)));
    req.end(payload || undefined);
  });
}

async function setup(t, options = {}) {
  const dataDir = tmpDir("interaction-lifecycle");
  const project = path.join(dataDir, "project");
  fs.mkdirSync(project);
  const started = [];
  const relay = createRelay({
    dataDir,
    noModelCalls: options.noModelCalls !== false,
    interactionTimeoutMs: options.interactionTimeoutMs || 600000,
    resolveEngines: () => [
      { id: "codex", name: "Codex", found: true, versionText: "fake" },
      { id: "grok", name: "Grok", found: true, versionText: "fake" },
    ],
    createCodex: () => { started.push("codex"); throw new Error("交互测试不能启动 Codex"); },
    createGrok: () => { started.push("grok"); throw new Error("交互测试不能启动 Grok"); },
    harnessScanner: staticScanner(),
    schedules: { timer: false },
  });
  const session = relay.createSession({ project, engine: options.engine || "codex", title: "交互生命周期" });
  const server = createAppServer({ relay, publicDir: path.join(__dirname, "..", "public"), port: 0 });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await relay.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { relay, session, project, started, dataDir, port: server.address().port };
}

function fakeAdapter(turnId = "turn-1") {
  return { client: { closed: false, transportError: null }, activeTurn: turnId ? { id: turnId } : null };
}

function attachJob(relay, session, adapter, extra = {}) {
  const agentMsg = {
    id: extra.agentMsgId || `m-agent-${session.messages.length}`,
    role: "agent",
    status: "streaming",
    text: "",
    engine: extra.engine || "codex",
    interactionRequests: [],
  };
  session.messages.push(agentMsg);
  const job = {
    sessionId: session.id,
    adapter,
    engine: extra.engine || "codex",
    protocol: extra.protocol || (extra.engine === "grok" ? "acp" : "codex"),
    project: session.project,
    startedAt: extra.startedAt || "2026-10-21T00:00:00.000Z",
    runtimeGeneration: Object.prototype.hasOwnProperty.call(extra, "generation") ? extra.generation : 1,
    nativeId: Object.prototype.hasOwnProperty.call(extra, "nativeId") ? extra.nativeId : "thread-1",
    turnId: Object.prototype.hasOwnProperty.call(extra, "turnId") ? extra.turnId : "turn-1",
    agentMsgId: agentMsg.id,
    consumeEvents: extra.consumeEvents !== false,
    stopRequested: false,
    pendingApprovals: new Map(),
    pendingUserInputs: new Map(),
    pendingInteractionRequests: new Map(),
    interactionRequestIds: new Set(),
    events: [],
  };
  relay.jobs.set(session.id, job);
  session.busy = true;
  return { job, agentMsg };
}

function codexForm(id, extra = {}) {
  return {
    method: "mcpServer/elicitation/request",
    id,
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      serverName: "fixture",
      mode: "form",
      message: "请填写",
      requestedSchema: SCHEMA,
      ...extra,
    },
  };
}

function answerBody(note) {
  return {
    action: "accept",
    content: { note, flag: false, count: 0, blank: "", label: "甲", picks: ["b"] },
  };
}

function cardOf(agentMsg) {
  return agentMsg.interactionRequests[agentMsg.interactionRequests.length - 1];
}

test("Codex form keeps false, zero, blank, unicode and enum, and does not persist the answer", async (t) => {
  const env = await setup(t);
  const adapter = fakeAdapter();
  const { job, agentMsg } = attachJob(env.relay, env.session, adapter);
  const canary = "CANARY-交互-🌟-7f3a";
  const pending = env.relay._waitInteractionRequest(env.session.id, "codex", codexForm(1), adapter);
  const card = cardOf(agentMsg);
  assert.equal(card.status, "pending");
  const missing = await request(env.port, "POST", `/api/sessions/${env.session.id}/interactions/${card.id}`, {
    action: "accept", content: { flag: false, count: 0, label: "甲", picks: ["b"] },
  });
  assert.equal(missing.status, 400);
  assert.equal(card.status, "pending");
  assert.equal(job.pendingInteractionRequests.size, 1);
  const saved = await request(env.port, "POST", `/api/sessions/${env.session.id}/interactions/${card.id}`, answerBody(canary));
  assert.equal(saved.status, 200);
  assert.equal(saved.json.status, "answered");
  assert.equal(saved.json.action, "accept");
  assert.equal(saved.text.includes(canary), false);
  const wire = await pending;
  assert.equal(wire.action, "accept");
  assert.equal(wire._meta, null);
  assert.equal(wire.content.flag, false);
  assert.equal(wire.content.count, 0);
  assert.equal(wire.content.blank, "");
  assert.equal(wire.content.label, "甲");
  assert.deepEqual(wire.content.picks, ["b"]);
  assert.equal([...wire.content.note].length, [...canary].length);
  const again = await request(env.port, "POST", `/api/sessions/${env.session.id}/interactions/${card.id}`, answerBody("second"));
  assert.equal(again.status, 409);
  assert.equal(wire.content.note, canary);
  const persisted = fs.readFileSync(path.join(env.dataDir, "state.json"), "utf8");
  assert.equal(persisted.includes(canary), false);
  assert.equal(JSON.stringify(env.session).includes(canary), false);
  assert.equal(JSON.stringify(job.events).includes(canary), false);
});

test("decline and cancel stay distinct from an unsupported form", async (t) => {
  const env = await setup(t);
  const adapter = fakeAdapter();
  const { agentMsg } = attachJob(env.relay, env.session, adapter);
  const declined = env.relay._waitInteractionRequest(env.session.id, "codex", codexForm(2), adapter);
  const declineCard = cardOf(agentMsg);
  const declineHttp = await request(env.port, "POST", `/api/sessions/${env.session.id}/interactions/${declineCard.id}`, { action: "decline", content: { note: "CANARY-DECLINE" } });
  assert.equal(declineHttp.status, 200);
  assert.equal(declineHttp.json.action, "decline");
  assert.deepEqual(await declined, { action: "decline", content: null, _meta: null });
  assert.equal(declineHttp.text.includes("CANARY-DECLINE"), false);

  const cancelled = env.relay._waitInteractionRequest(env.session.id, "codex", codexForm(3), adapter);
  const cancelCard = cardOf(agentMsg);
  await request(env.port, "POST", `/api/sessions/${env.session.id}/interactions/${cancelCard.id}`, { action: "cancel" });
  assert.deepEqual(await cancelled, { action: "cancel", content: null, _meta: null });
  assert.equal(cancelCard.action, "cancel");

  const unsupported = env.relay._waitInteractionRequest(env.session.id, "codex", codexForm("openai", { mode: "openai/form", requestedSchema: { type: "object" } }), adapter);
  const bad = cardOf(agentMsg);
  assert.equal(bad.status, "unsupported");
  assert.match(bad.unsupportedReason, /不支持/);
  assert.deepEqual(await unsupported, { action: "cancel", content: null, _meta: null });
  assert.notEqual(bad.action, "decline");
});

test("permission grants stay inside the request and advanced entries are not a user decline", async (t) => {
  const env = await setup(t);
  const adapter = fakeAdapter();
  const { agentMsg } = attachJob(env.relay, env.session, adapter);
  const pending = env.relay._waitInteractionRequest(env.session.id, "codex", {
    method: "item/permissions/requestApproval",
    id: 4,
    params: {
      threadId: "thread-1", turnId: "turn-1", itemId: "item-1",
      permissions: { fileSystem: { read: ["D:\\isolated\\a", "D:\\isolated\\b"] }, network: { enabled: true } },
    },
  }, adapter);
  const card = cardOf(agentMsg);
  const extra = await request(env.port, "POST", `/api/sessions/${env.session.id}/interactions/${card.id}`, {
    action: "accept", scope: "turn", permissions: { fileSystem: { read: ["D:\\isolated\\secret"] } },
  });
  assert.equal(extra.status, 400);
  assert.equal(card.status, "pending");
  const granted = await request(env.port, "POST", `/api/sessions/${env.session.id}/interactions/${card.id}`, {
    action: "accept", scope: "session", permissions: { fileSystem: { read: ["D:\\isolated\\a"] } },
  });
  assert.equal(granted.status, 200);
  assert.equal(granted.json.scope, "session");
  assert.deepEqual(await pending, { permissions: { fileSystem: { read: ["D:\\isolated\\a"] } }, scope: "session" });

  const blocked = env.relay._waitInteractionRequest(env.session.id, "codex", {
    method: "item/permissions/requestApproval",
    id: 5,
    params: {
      threadId: "thread-1", turnId: "turn-1", itemId: "item-2",
      permissions: { fileSystem: { read: ["D:\\isolated\\a"], entries: [{ path: "D:\\wide" }] } },
    },
  }, adapter);
  const unsupported = cardOf(agentMsg);
  assert.equal(unsupported.status, "unsupported");
  assert.match(unsupported.unsupportedReason, /高级文件权限|不支持/);
  assert.deepEqual(await blocked, { permissions: {}, scope: "turn" });
  assert.notEqual(unsupported.action, "decline");
});

test("numeric and string request ids do not collide, and a null turn stays answerable", async (t) => {
  const env = await setup(t);
  const adapter = fakeAdapter();
  const { job, agentMsg } = attachJob(env.relay, env.session, adapter, { turnId: null });
  const numeric = env.relay._waitInteractionRequest(env.session.id, "codex", codexForm(1, { turnId: null }), adapter);
  const text = env.relay._waitInteractionRequest(env.session.id, "codex", codexForm("1", { turnId: null }), adapter);
  assert.equal(agentMsg.interactionRequests.length, 2);
  job.turnId = "turn-later";
  const first = agentMsg.interactionRequests[0];
  const saved = await request(env.port, "POST", `/api/sessions/${env.session.id}/interactions/${first.id}`, answerBody("one"));
  assert.equal(saved.status, 200);
  assert.equal((await numeric).content.note, "one");
  let textSettled = false;
  text.then(() => { textSettled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(textSettled, false);
  await request(env.port, "POST", `/api/sessions/${env.session.id}/interactions/${agentMsg.interactionRequests[1].id}`, answerBody("two"));
  assert.equal((await text).content.note, "two");
});

test("stop, timeout, disconnect, resolved and turn end reject a late answer", async (t) => {
  const timeoutEnv = await setup(t, { interactionTimeoutMs: 20 });
  const timeoutAdapter = fakeAdapter();
  const timeoutJob = attachJob(timeoutEnv.relay, timeoutEnv.session, timeoutAdapter);
  const timed = timeoutEnv.relay._waitInteractionRequest(timeoutEnv.session.id, "codex", codexForm(11), timeoutAdapter);
  await waitUntil(() => cardOf(timeoutJob.agentMsg).status === "expired");
  assert.equal(cardOf(timeoutJob.agentMsg).decisionReason, "timeout");
  assert.deepEqual(await timed, { action: "cancel", content: null, _meta: null });
  assert.equal((await request(timeoutEnv.port, "POST", `/api/sessions/${timeoutEnv.session.id}/interactions/${cardOf(timeoutJob.agentMsg).id}`, answerBody("late"))).status, 409);

  const env = await setup(t);
  const stopAdapter = fakeAdapter();
  const stopped = attachJob(env.relay, env.session, stopAdapter);
  const stopPending = env.relay._waitInteractionRequest(env.session.id, "codex", codexForm(12), stopAdapter);
  await env.relay.stop(env.session.id);
  assert.equal(cardOf(stopped.agentMsg).decisionReason, "stop");
  assert.deepEqual(await stopPending, { action: "cancel", content: null, _meta: null });
  assert.equal((await request(env.port, "POST", `/api/sessions/${env.session.id}/interactions/${cardOf(stopped.agentMsg).id}`, answerBody("late"))).status, 409);

  const disconnectAdapter = fakeAdapter();
  const disconnected = attachJob(env.relay, env.session, disconnectAdapter);
  const disconnectPending = env.relay._waitInteractionRequest(env.session.id, "codex", codexForm(13), disconnectAdapter);
  env.relay._onAdapterEvent(env.session.id, { type: "transport_closed" }, disconnectAdapter, "codex");
  assert.equal(cardOf(disconnected.agentMsg).decisionReason, "disconnect");
  assert.deepEqual(await disconnectPending, { action: "cancel", content: null, _meta: null });

  const resolvedAdapter = fakeAdapter();
  const resolved = attachJob(env.relay, env.session, resolvedAdapter);
  const resolvedPending = env.relay._waitInteractionRequest(env.session.id, "codex", codexForm(14), resolvedAdapter);
  env.relay._onAdapterEvent(env.session.id, { type: "notification", method: "serverRequest/resolved", params: { threadId: "thread-1", requestId: 14 } }, resolvedAdapter, "codex");
  assert.equal(cardOf(resolved.agentMsg).decisionReason, "resolved");
  assert.deepEqual(await resolvedPending, { action: "cancel", content: null, _meta: null });

  const turnAdapter = fakeAdapter();
  const turned = attachJob(env.relay, env.session, turnAdapter);
  const turnPending = env.relay._waitInteractionRequest(env.session.id, "codex", codexForm(15), turnAdapter);
  env.relay._onAdapterEvent(env.session.id, { type: "notification", method: "turn/completed", params: { threadId: "thread-1", turnId: "turn-1" } }, turnAdapter, "codex");
  assert.equal(cardOf(turned.agentMsg).decisionReason, "turn-ended");
  assert.deepEqual(await turnPending, { action: "cancel", content: null, _meta: null });
});

test("a replaced runtime and a new job cannot receive an old form answer", async (t) => {
  const env = await setup(t);
  const adapter = fakeAdapter();
  const first = attachJob(env.relay, env.session, adapter);
  const pending = env.relay._waitInteractionRequest(env.session.id, "codex", codexForm(16), adapter);
  const card = cardOf(first.agentMsg);
  first.job.runtimeGeneration = 2;
  const replaced = await request(env.port, "POST", `/api/sessions/${env.session.id}/interactions/${card.id}`, answerBody("CANARY-REPLACED"));
  assert.equal(replaced.status, 409);
  assert.equal(replaced.text.includes("CANARY-REPLACED"), false);
  assert.equal(card.decisionReason, "replaced");
  assert.deepEqual(await pending, { action: "cancel", content: null, _meta: null });

  const oldAdapter = fakeAdapter();
  const old = attachJob(env.relay, env.session, oldAdapter, { nativeId: "thread-old", agentMsgId: "m-old" });
  let oldSettled = null;
  const oldPending = env.relay._waitInteractionRequest(env.session.id, "codex", codexForm(17, { threadId: "thread-old" }), oldAdapter).then((result) => { oldSettled = result; });
  const oldCard = cardOf(old.agentMsg);
  const nextAdapter = fakeAdapter();
  attachJob(env.relay, env.session, nextAdapter, { nativeId: "thread-new", generation: 9, agentMsgId: "m-new" });
  const late = await request(env.port, "POST", `/api/sessions/${env.session.id}/interactions/${oldCard.id}`, answerBody("CANARY-NEW-JOB"));
  assert.equal(late.status, 409);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(oldSettled, null);
  env.relay._expireInteractionRequests(old.job, "stop");
  await oldPending;
  assert.deepEqual(oldSettled, { action: "cancel", content: null, _meta: null });

  const other = env.relay.createSession({ project: env.session.project, engine: "codex", title: "另一会话" });
  const foreign = await request(env.port, "POST", `/api/sessions/${other.id}/interactions/${oldCard.id}`, answerBody("CANARY-OTHER"));
  assert.equal(foreign.status, 409);
});

test("dangerous keys, unknown constraints and oversized schemas are unsupported rather than declined", async (t) => {
  const env = await setup(t);
  const adapter = fakeAdapter();
  const { agentMsg } = attachJob(env.relay, env.session, adapter);
  const dangerousSchema = JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}},"additionalProperties":false}');
  const dangerous = env.relay._waitInteractionRequest(env.session.id, "codex", codexForm(18, { requestedSchema: dangerousSchema }), adapter);
  assert.equal(cardOf(agentMsg).status, "unsupported");
  assert.deepEqual(await dangerous, { action: "cancel", content: null, _meta: null });

  const unknown = env.relay._waitInteractionRequest(env.session.id, "codex", codexForm(19, {
    requestedSchema: { type: "object", properties: { note: { type: "string", pattern: ".*" } }, additionalProperties: false },
  }), adapter);
  assert.equal(cardOf(agentMsg).status, "unsupported");
  assert.match(cardOf(agentMsg).unsupportedReason, /不支持/);
  assert.deepEqual(await unknown, { action: "cancel", content: null, _meta: null });

  const properties = {};
  for (let i = 0; i < 51; i += 1) properties[`f${i}`] = { type: "string" };
  const oversized = env.relay._waitInteractionRequest(env.session.id, "codex", codexForm(20, {
    requestedSchema: { type: "object", properties, additionalProperties: false },
  }), adapter);
  assert.equal(cardOf(agentMsg).status, "unsupported");
  await oversized;

  const huge = env.relay._waitInteractionRequest(env.session.id, "codex", codexForm(21), adapter);
  const hugeCard = cardOf(agentMsg);
  const tooLong = await request(env.port, "POST", `/api/sessions/${env.session.id}/interactions/${hugeCard.id}`, {
    action: "accept", content: { note: "x".repeat(130000), flag: true, count: 1, label: "甲", picks: ["a"] },
  });
  assert.equal(tooLong.status, 400);
  assert.equal(hugeCard.status, "pending");
  await request(env.port, "POST", `/api/sessions/${env.session.id}/interactions/${hugeCard.id}`, { action: "cancel" });
  assert.deepEqual(await huge, { action: "cancel", content: null, _meta: null });
});

test("Grok elicit uses outcome, attributes completion to one URL card, and rejects a repeated tool call", async (t) => {
  const env = await setup(t);
  const adapter = fakeAdapter(null);
  const { job, agentMsg } = attachJob(env.relay, env.session, adapter, { engine: "grok", protocol: "acp", nativeId: "sess-1", turnId: null });
  const form = env.relay._waitInteractionRequest(env.session.id, "grok", {
    origin: "grok", method: "x.ai/mcp/elicit", id: "rpc-1",
    params: { sessionId: "sess-1", toolCallId: "tool-1", serverName: "fixture", message: "填写", mode: "form", requestedSchema: SCHEMA },
  }, adapter);
  const formCard = cardOf(agentMsg);
  const saved = await request(env.port, "POST", `/api/sessions/${env.session.id}/interactions/${formCard.id}`, answerBody("CANARY-GROK"));
  assert.equal(saved.status, 200);
  assert.equal(saved.text.includes("CANARY-GROK"), false);
  const wire = await form;
  assert.deepEqual(Object.keys(wire).sort(), ["content", "outcome"]);
  assert.equal(wire.outcome, "accept");
  assert.equal(wire.content.flag, false);
  assert.equal(wire.content.count, 0);
  assert.equal(wire.action, undefined);

  const declined = env.relay._waitInteractionRequest(env.session.id, "grok", {
    origin: "grok", method: "x.ai/mcp/elicit", id: 2,
    params: { sessionId: "sess-1", toolCallId: "tool-2", serverName: "fixture", message: "再填", mode: "form" },
  }, adapter);
  await request(env.port, "POST", `/api/sessions/${env.session.id}/interactions/${cardOf(agentMsg).id}`, { action: "decline" });
  assert.deepEqual(await declined, { outcome: "decline" });

  const firstUrl = env.relay._waitInteractionRequest(env.session.id, "grok", {
    origin: "grok", method: "x.ai/mcp/elicit", id: 3,
    params: { sessionId: "sess-1", toolCallId: "tool-3", serverName: "fixture", message: "打开", mode: "url", url: "https://example.test/a", elicitationId: "el-a" },
  }, adapter);
  const secondUrl = env.relay._waitInteractionRequest(env.session.id, "grok", {
    origin: "grok", method: "x.ai/mcp/elicit", id: 4,
    params: { sessionId: "sess-1", toolCallId: "tool-4", serverName: "other", message: "另一个", mode: "url", url: "https://example.test/b", elicitationId: "el-b" },
  }, adapter);
  const urlCards = agentMsg.interactionRequests.filter((card) => card.kind === "mcpUrl");
  env.relay._onAdapterEvent(env.session.id, { type: "notification", method: "x.ai/mcp/elicit_complete", params: { sessionId: "sess-1", elicitationId: "el-a", serverName: "fixture" } }, adapter, "grok");
  assert.equal(urlCards[0].externalStatus, "completed");
  assert.equal(urlCards[1].externalStatus, undefined);
  assert.equal(urlCards[0].status, "pending");
  env.relay._onAdapterEvent(env.session.id, { type: "notification", method: "x.ai/mcp/elicit_complete", params: { sessionId: "sess-1", elicitationId: "el-a", serverName: "other" } }, adapter, "grok");
  env.relay._onAdapterEvent(env.session.id, { type: "notification", method: "x.ai/mcp/elicit_complete", params: { sessionId: "other", elicitationId: "el-b" } }, adapter, "grok");
  assert.equal(urlCards[1].externalStatus, undefined);
  env.relay._onAdapterEvent(env.session.id, { type: "notification", method: "x.ai/mcp/elicit_complete", params: { sessionId: "sess-1", elicitationId: "el-b" } }, adapter, "grok");
  assert.equal(urlCards[1].externalStatus, "completed");
  let firstSettled = false;
  firstUrl.then(() => { firstSettled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(firstSettled, false);
  await request(env.port, "POST", `/api/sessions/${env.session.id}/interactions/${urlCards[0].id}`, { action: "accept" });
  assert.deepEqual(await firstUrl, { outcome: "accept" });
  await request(env.port, "POST", `/api/sessions/${env.session.id}/interactions/${urlCards[1].id}`, { action: "cancel" });
  assert.deepEqual(await secondUrl, { outcome: "cancel" });

  const held = env.relay._waitInteractionRequest(env.session.id, "grok", {
    origin: "grok", method: "x.ai/mcp/elicit", id: 5,
    params: { sessionId: "sess-1", toolCallId: "tool-5", serverName: "fixture", message: "占用", mode: "form" },
  }, adapter);
  assert.throws(() => env.relay._waitInteractionRequest(env.session.id, "grok", {
    origin: "grok", method: "x.ai/mcp/elicit", id: 6,
    params: { sessionId: "sess-1", toolCallId: "tool-5", serverName: "fixture", message: "重复", mode: "form" },
  }, adapter), /同一工具调用/);
  assert.equal(job.pendingInteractionRequests.size, 1);
  await request(env.port, "POST", `/api/sessions/${env.session.id}/interactions/${cardOf(agentMsg).id}`, { action: "cancel" });
  assert.deepEqual(await held, { outcome: "cancel" });

  const unsupported = env.relay._waitInteractionRequest(env.session.id, "grok", {
    origin: "grok", method: "x.ai/mcp/elicit", id: 7,
    params: { sessionId: "sess-1", toolCallId: "tool-7", serverName: "fixture", message: "未知", mode: "openai/form" },
  }, adapter);
  assert.equal(cardOf(agentMsg).status, "unsupported");
  assert.match(cardOf(agentMsg).unsupportedReason, /不支持/);
  assert.deepEqual(await unsupported, { outcome: "cancel" });
});

test("restart expires a saved pending card and a late submit cannot reach a new process", async (t) => {
  const env = await setup(t);
  const adapter = fakeAdapter();
  const { agentMsg } = attachJob(env.relay, env.session, adapter);
  const pending = env.relay._waitInteractionRequest(env.session.id, "codex", codexForm(22), adapter);
  const cardId = cardOf(agentMsg).id;
  const snapshot = fs.readFileSync(path.join(env.dataDir, "state.json"), "utf8");
  assert.equal(snapshot.includes(cardId), true);
  await env.relay.close();
  assert.deepEqual(await pending, { action: "cancel", content: null, _meta: null });
  fs.writeFileSync(path.join(env.dataDir, "state.json"), snapshot);
  const restarted = createRelay({
    dataDir: env.dataDir,
    noModelCalls: true,
    resolveEngines: () => [{ id: "codex", name: "Codex", found: true }],
    createCodex: () => { throw new Error("重启后不能启动 Codex"); },
    harnessScanner: staticScanner(),
    schedules: { timer: false },
  });
  const server = createAppServer({ relay: restarted, publicDir: path.join(__dirname, "..", "public"), port: 0 });
  try {
    const session = restarted.getSession(env.session.id);
    const card = session.messages.flatMap((message) => message.interactionRequests || []).find((item) => item.id === cardId);
    assert.equal(card.status, "expired");
    assert.equal(card.decisionReason, "restart");
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const late = await request(server.address().port, "POST", `/api/sessions/${env.session.id}/interactions/${cardId}`, answerBody("CANARY-RESTART"));
    assert.equal(late.status, 409);
    assert.equal(late.text.includes("CANARY-RESTART"), false);
  } finally {
    if (server.listening) await new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
    // setup's after hook removes dataDir. Release its second owner first.
    await restarted.close();
  }
});

test("message HTTP forwards skill and MCP selection before any CLI start", async (t) => {
  const env = await setup(t, { noModelCalls: false });
  const missingMcp = await request(env.port, "POST", `/api/sessions/${env.session.id}/messages`, {
    text: "use the fixture", mcpServerNames: ["missing_server"],
  });
  assert.equal(missingMcp.status, 400);
  assert.match(missingMcp.text, /未导入/);
  const missingSkill = await request(env.port, "POST", `/api/sessions/${env.session.id}/messages`, {
    text: "use the skill", skillNames: ["missing_skill"],
  });
  assert.equal(missingSkill.status, 400);
  assert.match(missingSkill.text, /未导入/);
  assert.deepEqual(env.started, []);
});

test("group-lane interaction requests mirror to parent SSE on create/answer and accept both lane and parent session routes", async (t) => {
  const env = await setup(t);
  const parent = env.session;
  const lane = env.relay.createSession({ project: env.project, engine: "codex", parentSessionId: parent.id });
  lane.groupLane = { parentSessionId: parent.id, memberId: "mem_1" };
  parent.groupLanes = { mem_1: lane.id };
  const foreign = env.relay.createSession({ project: env.project, engine: "codex" });

  const parentFrames = [];
  const unsub = env.relay.subscribe(parent.id, { write: (frame) => parentFrames.push(frame) });
  t.after(unsub);

  const adapter = fakeAdapter();
  const { agentMsg } = attachJob(env.relay, lane, adapter);

  // 1) Answer via explicit child laneSessionId route
  const pending1 = env.relay._waitInteractionRequest(lane.id, "codex", codexForm(91), adapter);
  const card1 = cardOf(agentMsg);
  assert.ok(parentFrames.some((f) => f.includes(card1.id) && f.includes('"status":"pending"')));
  const mirrored1 = () => parent.messages.flatMap((m) => m.interactionRequests || []).find((c) => c.id === card1.id);
  assert.equal(mirrored1()?.status, "pending");

  // Unrelated foreign session must still be rejected
  const denied = await request(env.port, "POST", `/api/sessions/${foreign.id}/interactions/${card1.id}`, answerBody("NOPE"));
  assert.equal(denied.status, 409);

  const okLane = await request(env.port, "POST", `/api/sessions/${lane.id}/interactions/${card1.id}`, answerBody("LANE_OK"));
  assert.equal(okLane.status, 200);
  assert.deepEqual(await pending1, { action: "accept", content: answerBody("LANE_OK").content, _meta: null });
  assert.equal(mirrored1()?.status, "answered");
  assert.ok(parentFrames.some((f) => f.includes(card1.id) && f.includes('"status":"answered"')));

  // 2) Answer via parent group session route (fallback for clients posting to parentSessionId)
  const pending2 = env.relay._waitInteractionRequest(lane.id, "codex", codexForm(92), adapter);
  const card2 = cardOf(agentMsg);
  const okParent = await request(env.port, "POST", `/api/sessions/${parent.id}/interactions/${card2.id}`, answerBody("PARENT_OK"));
  assert.equal(okParent.status, 200);
  assert.deepEqual(await pending2, { action: "accept", content: answerBody("PARENT_OK").content, _meta: null });
  const mirrored2 = parent.messages.flatMap((m) => m.interactionRequests || []).find((c) => c.id === card2.id);
  assert.equal(mirrored2?.status, "answered");
  assert.ok(parentFrames.some((f) => f.includes(card2.id) && f.includes('"status":"answered"')));
});
