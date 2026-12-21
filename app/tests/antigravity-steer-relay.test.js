"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRelay } = require("../lib/relay");
const { createMemoryVault } = require("../lib/model-sources");
const { createEngineRegistry } = require("../lib/engines");
const { engineCapabilities } = require("../lib/engine-capabilities");
const { parseWritten, replyMethod, waitUntil } = require("./helpers");

const nativeId = "synthetic-agy-session";
const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
const connection = { id: "antigravity", enabled: true, protocol: "acp", command: path.resolve("synthetic/agy.exe"), args: [] };
const scanner = { peek: () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), async close() {} };

// Exercise the actual transport selection, adapter and JSON-RPC correlation in memory.
function fakeAdapter(opts, config = connection) {
  return createEngineRegistry({
    getConnections: () => ({ antigravity: config }), harnessScanner: scanner, engineScanner: scanner,
  }).create("antigravity", { ...opts, fake: true, env: {} });
}

async function activeTurn(t, image = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-agy-steer-"));
  const project = path.join(root, "project"), home = path.join(root, "empty-home");
  fs.mkdirSync(project);
  let adapter;
  const relay = createRelay({
    dataDir: path.join(root, "data"), artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    modelSourceVault: createMemoryVault(), antigravityAccountVault: createMemoryVault(),
    skillRoots: [], mcpSources: [], libraryHome: home, nativeHistory: { home }, integrationEnv: {},
    git: { run: async () => ({ ok: false }) }, resolveEngines: () => [], harnessScanner: scanner,
    createGrok(opts) {
      adapter = fakeAdapter(opts);
      return adapter;
    },
  });
  relay.store.state.settings.autoCollectArtifacts = false;
  relay.store.state.connections.antigravity = { ...connection };
  const coldCapabilities = relay.snapshot().connections.antigravity.capabilities;
  const session = relay.createSession({ project, engine: "antigravity", executionMode: "full" });
  const sent = relay.send(session.id, "original", { executionMode: "full" });
  const ingest = body => adapter.client.ingestLine(JSON.stringify({ jsonrpc: "2.0", ...body }));
  const prompts = () => parseWritten(adapter).map(r => r.msg).filter(r => r.method === "session/prompt");
  const finish = index => ingest({ id: prompts()[index].id, result: { stopReason: "end_turn" } });
  const chunk = text => ingest({ method: "session/update", params: { sessionId: nativeId,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
  t.after(async () => {
    for (const id of [...(adapter?.client?.pending.keys() || [])]) ingest({ id, result: { stopReason: "cancelled" } });
    await relay.close();
    await sent;
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^mh-agy-steer-/);
    fs.rmSync(root, { recursive: true, force: true });
  });
  await waitUntil(() => adapter?.client, 3000);
  const answered = new Set();
  await replyMethod(adapter, "initialize", { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image } } }, answered);
  await replyMethod(adapter, "session/new", { sessionId: nativeId }, answered);
  await waitUntil(() => prompts().length === 1);
  const job = relay.getJob(session.id), reply = session.messages.find(m => m.id === job.agentMsgId);
  const steer = (text, extra) => relay.steer(session.id, { text, clientRequestId: "request-" + text, expectedTurnId: job.turnId, ...extra });
  return { relay, adapter, session, sent, job, reply, prompts, finish, chunk, steer, ingest, coldCapabilities };
}

test("native AGy interleaves two steers with streaming output and ends only on the last prompt receipt", { timeout: 10000 }, async t => {
  const { relay, adapter, session, sent, job, reply, prompts, finish, chunk, steer, coldCapabilities } = await activeTurn(t);
  assert.match(job.turnId, /^acp_turn_\d+$/);
  assert.equal(reply.turnId, job.turnId);
  assert.equal(reply.nativeRun.turnId, job.turnId);
  assert.equal(coldCapabilities.canSteer, true);
  assert.equal(relay.snapshot().connections.antigravity.capabilities.canSteer, true);
  chunk("before ");
  const file = relay.addAttachment(session.id, { name: "pixel.png", mime: "image/png", data: pixel });
  const attached = { attachments: [file.id] };
  const first = steer("first", attached);
  await waitUntil(() => prompts().length === 2);
  assert.equal(session.steerDelivery.state, "submitting");
  assert.equal(session.messages.some(m => m.steer), false);
  assert.equal(prompts()[1].params.sessionId, nativeId);
  assert.match(prompts()[1].params.prompt[0].text, /first/);
  assert.deepEqual(prompts()[1].params.prompt.find(x => x.type === "image"), { type: "image", mimeType: "image/png", data: pixel });
  // agy 1.5.32 returns end_turn for the displaced request before emitting further chunks.
  finish(0);
  const accepted = await first;
  assert.equal(accepted.delivery.state, "accepted");
  assert.equal(accepted.message.steerReplyId, reply.id);
  assert.equal((await steer("first", attached)).message.id, accepted.message.id);
  assert.equal(prompts().length, 2);
  assert.equal(relay.getJob(session.id), job);
  assert.equal(adapter.promptInFlight, true);
  chunk("between ");
  const second = steer("second");
  await waitUntil(() => prompts().length === 3);
  finish(1);
  assert.equal((await second).delivery.state, "accepted");
  assert.equal(session.busy, true);
  assert.equal(reply.status, "streaming");
  assert.equal(reply.turnId, job.turnId);
  chunk("after");
  finish(2);
  await sent;
  assert.equal(reply.status, "completed");
  assert.equal(reply.executionEnded, true);
  assert.equal(reply.text, "before between after");
  assert.equal(session.busy, false);
  assert.equal(adapter.promptInFlight, false);
  assert.deepEqual(session.messages.filter(m => m.steer).map(m => m.text), ["first", "second"]);
  assert.equal(parseWritten(adapter).some(r => r.msg.method === "session/cancel"), false);
});

test("mismatched bindings and unsupported ACP images never reach the active AGy session", { timeout: 10000 }, async t => {
  const { relay, adapter, session, sent, job, prompts, finish, chunk, steer } = await activeTurn(t, false);
  assert.match(job.turnId, /^acp_turn_\d+$/);
  await assert.rejects(steer("stale", { expectedTurnId: "acp_turn_0" }), { deliveryState: "rejected" });
  await assert.rejects(async () => adapter.turnSteer({ sessionId: "different", expectedTurnId: job.turnId,
    text: "wrong session", prompt: [{ type: "text", text: "wrong session" }] }), { steerRejected: true });
  const file = relay.addAttachment(session.id, { name: "pixel.png", mime: "image/png", data: pixel });
  await assert.rejects(steer("unavailable", { attachments: [file.id] }), { deliveryState: "rejected" });
  assert.equal(prompts().length, 1);
  assert.equal(session.messages.some(m => m.steer), false);
  chunk("original result");
  finish(0);
  await sent;
  assert.equal(session.messages.at(-1).status, "completed");
});

test("a queued AGy steer consumes the item only when its predecessor acknowledges handoff", { timeout: 10000 }, async t => {
  const { relay, session, job, sent, prompts, finish, chunk } = await activeTurn(t);
  const queued = relay.enqueueTask({ sessionId: session.id, engine: "antigravity", text: "queued follow-up", executionMode: "full" });
  const body = { expectedTurnId: job.turnId, clientRequestId: "queued-request" };
  const action = relay.steerQueuedTask(queued.id, body);
  await waitUntil(() => prompts().length === 2);
  assert.equal(relay.getTask(queued.id).status, "queued");
  assert.equal(relay.getTask(queued.id).steerDelivery.state, "submitting");
  finish(0);
  const accepted = await action;
  assert.equal(accepted.task.status, "cancelled");
  assert.equal(accepted.task.steerDelivery.state, "accepted");
  assert.equal(accepted.message.steerQueuedTaskId, queued.id);
  assert.equal((await relay.steerQueuedTask(queued.id, body)).message.id, accepted.message.id);
  assert.equal(relay.getJob(session.id), job);
  chunk("done");
  finish(1);
  await sent;
  assert.equal(prompts().length, 2);
});

test("AGy refusing the second prompt leaves the first prompt active and the follow-up unconsumed", { timeout: 10000 }, async t => {
  const { adapter, session, sent, reply, prompts, finish, chunk, steer, ingest } = await activeTurn(t);
  const pending = assert.rejects(steer("refused"), { deliveryState: "rejected" });
  await waitUntil(() => prompts().length === 2);
  ingest({ id: prompts()[1].id, error: { code: -32602, message: "prompt refused" } });
  await pending;
  assert.equal(session.steerDelivery.state, "rejected");
  assert.equal(session.messages.some(m => m.steer), false);
  assert.equal(adapter.promptInFlight, true);
  chunk("original result");
  finish(0);
  await sent;
  assert.equal(reply.text, "original result");
  assert.equal(reply.status, "completed");
});

test("losing transport before the AGy handoff keeps the receipt unknown and prevents a retry", { timeout: 10000 }, async t => {
  const { adapter, session, sent, prompts, steer } = await activeTurn(t);
  const pending = assert.rejects(steer("uncertain"), { deliveryState: "unknown" });
  await waitUntil(() => prompts().length === 2);
  await adapter.client.close();
  await pending;
  await sent;
  assert.equal(session.steerDelivery.state, "unknown");
  assert.equal(session.messages.some(m => m.steer), false);
  await assert.rejects(steer("uncertain"), { deliveryState: "unknown" });
  assert.equal(prompts().length, 2);
});

test("stopping an AGy form cannot cancel the next turn on the same native session", { timeout: 10000 }, async t => {
  const { relay, session, job, adapter, sent, prompts, finish, chunk } = await activeTurn(t);
  const question = adapter._onServerRequest("elicitation/create", {
    sessionId: nativeId, mode: "form", message: "Which tests?",
    requestedSchema: { type: "object", properties: { suite: { type: "string" } } },
  }, 91);
  assert.equal(job.pendingInteractionRequests.size, 1);
  // Hold the single yield after the form is expired, so the replacement
  // reliably acquires this session before the old stop resumes.
  let resume;
  const immediate = t.mock.method(globalThis, "setImmediate", resolve => { resume = resolve; }, { times: 1 });
  const stopping = relay.stop(session.id, { expectedJob: job });
  immediate.mock.restore();
  assert.equal(typeof resume, "function");
  assert.deepEqual(await question, { action: "cancel" });
  assert.equal(job.pendingInteractionRequests.size, 0);
  chunk("original result");
  finish(0);
  await sent;
  const next = relay.send(session.id, "replacement", { executionMode: "full" });
  await waitUntil(() => prompts().length === 2);
  const replacement = relay.getJob(session.id);
  assert.equal(replacement.adapter, adapter);
  assert.notEqual(replacement.turnId, job.turnId);
  resume();
  await job.stopPromise;
  await stopping;
  assert.equal(parseWritten(adapter).some(r => r.msg.method === "session/cancel"), false);
  assert.equal(relay.getJob(session.id), replacement);
  assert.equal(session.busy, true);
  chunk("replacement result");
  finish(1);
  await next;
  assert.equal(session.messages.at(-1).status, "completed");
  assert.equal(session.messages.at(-1).text, "replacement result");
});

test("a delayed cancel receipt retains the reservation and then resumes the merged guide once", { timeout: 10000 }, async t => {
  const { relay, session, adapter, job, sent, prompts, finish, chunk, steer, ingest } = await activeTurn(t);
  relay.store.state.settings.stopForceCloseGraceMs = 10;
  const accepted = steer("earlier update");
  await waitUntil(() => prompts().length === 2);
  finish(0);
  await accepted;
  const queue = text => relay.enqueueTask({ sessionId: session.id, engine: "antigravity", executionMode: "full", text });
  const first = queue("additional A"), second = queue("additional B");
  const guided = await relay.guideQueuedTask(second.id);
  assert.deepEqual(guided.task.guideContinuation.mergedTaskIds, [first.id, second.id]);
  assert.equal(guided.task.guideContinuation.originalTaskText, "original");
  await waitUntil(() => session.stopState === "unconfirmed");
  assert.equal(relay.getJob(session.id), job);
  assert.equal(prompts().length, 2);
  assert.equal(relay.getTask(second.id).status, "queued");
  assert.equal(parseWritten(adapter).filter(r => r.msg.method === "session/cancel").length, 1);
  ingest({ id: prompts()[1].id, result: { stopReason: "cancelled" } });
  await sent;
  await waitUntil(() => prompts().length === 3, 3000);
  assert.equal(session.stopState, null);
  assert.match(prompts()[2].params.prompt[0].text, /additional A\n\nadditional B/);
  chunk("done");
  finish(2);
  await waitUntil(() => relay.getTask(second.id).status === "completed");
  assert.equal(relay.getTask(first.id).mergedIntoTaskId, second.id);
  assert.equal(prompts().length, 3);
});

test("AGy discovery, legacy identities and external ACP servers do not advertise native steering", async t => {
  const external = { ...connection, acpCommand: path.resolve("synthetic/custom.exe"), acpArgs: ["acp"] };
  const obsolete = { ...connection, acpCommand: process.execPath, acpArgs: [path.resolve("synthetic/agy-acp-shim.js")] };
  assert.equal(engineCapabilities("acp", null, "antigravity", obsolete).canSteer, true);
  assert.equal(engineCapabilities("acp", null, "antigravity", {}).canSteer, false);
  assert.equal(engineCapabilities("acp", null, "antigravity", external).canSteer, false);
  for (const [adapter, transport] of [
    [fakeAdapter({ metadataOnly: true }), "native-acp"],
    [fakeAdapter({ nativeId: "agy-12" }), "legacy-shim"],
    [fakeAdapter({}, external), "external-acp"],
  ]) {
    t.after(() => adapter.close());
    assert.equal(adapter.antigravityTransport, transport);
    assert.equal(adapter.canSteer, false);
    assert.equal(engineCapabilities("acp", adapter, "antigravity").canSteer, false);
  }
});
