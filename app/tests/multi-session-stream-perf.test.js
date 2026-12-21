"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const { tmpDir, waitUntil } = require("./helpers");
const { createRelay } = require("../lib/relay");

// Synthetic adapter notifications, no native processes, user data or external services.
function fixture(t) {
  const dataDir = tmpDir("parallel-stream");
  const relay = createRelay({ dataDir, noModelCalls: true, resolveEngines: () => [],
    integrationEnv: {}, skillRoots: [], mcpSources: [], nativeHistory: { home: dataDir, roots: { codex: [] } },
    artifactTimer: false, projectMenu: { timer: false }, schedules: { timer: false } });
  t.after(async () => {
    relay.jobs.clear();
    await relay.close({ discardWrites: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  function lane(index, tools = 0) {
    const session = relay.createSession({ engine: "codex", project: path.join(dataDir, "project") });
    const msg = { id: "a" + index, role: "agent", engine: "codex", status: "streaming", text: "" };
    session.messages.push(msg);
    session.busy = true;
    const job = { sessionId: session.id, adapter: {}, consumeEvents: true, engine: "codex", protocol: "codex",
      agentMsgId: msg.id, nativeId: "thread_" + index, turnId: "turn_" + index, events: [], pendingApprovals: new Map() };
    relay.jobs.set(session.id, job);
    const scope = { threadId: job.nativeId, turnId: job.turnId };
    const note = (method, data) => ({ type: "notification", method, params: { ...scope, ...data } });
    const emit = (event) => relay._onAdapterEvent(session.id, event, job.adapter, job.engine);
    for (let i = 0; i < tools; i++) job.events.push(note("item/completed", { item: {
      type: "commandExecution", id: "c" + i, command: "echo synthetic", aggregatedOutput: "x".repeat(4096), exitCode: 0, status: "completed" } }));
    const send = delta => {
      const event = note("item/agentMessage/delta", { itemId: "answer", delta });
      // JsonRpcStdio emits the diagnostic event immediately before each notification.
      emit({ type: "rpc_in", message: event });
      emit(event);
    };
    send("begin");
    return { session, msg, send, emit, note, job };
  }
  return { relay, lane };
}

test("parallel streams ignore diagnostic copies and keep first and last text", async t => {
  const { relay, lane } = fixture(t);
  const streams = Array.from({ length: 4 }, (_, i) => lane(i, 40));
  const frames = [];
  relay.subscribe(streams[0].session.id, { write: frame => frames.push(frame) }, { patch: true, delta: true });
  let projections = 0;
  const fill = relay._fillExecution;
  relay._fillExecution = (...args) => { projections++; return fill(...args); };
  const rev = streams[0].session.rev;
  const start = performance.now();
  for (let n = 0; n < 40; n++) for (const stream of streams) stream.send("a");
  const ms = performance.now() - start;
  t.diagnostic("4 simultaneous sessions, 40 previous tools each, 160 chunks: " + ms.toFixed(2) + " ms sync, " + projections + " execution rebuilds");
  for (const stream of streams) {
    assert.equal(stream.msg.text, "begin" + "a".repeat(40));
    assert.ok(stream.msg.firstTextAt);
  }
  assert.equal(streams[0].session.rev - rev, 40);
  assert.equal(projections, 0);
  await waitUntil(() => frames.length > 0);
  assert.ok(frames[0].includes("textAppend"));
});

test("unwatched or non-delta sessions skip delta snapshots; rejoining seeds an exact baseline", t => {
  const { relay, lane } = fixture(t);
  const { session, msg } = lane(1);
  let reads = 0;
  msg.tools = [{ toJSON() { reads++; return { name: "synthetic" }; } }];
  const push = () => { relay.touchSession(session); relay.emitSessionSoon(session, msg.id, { now: true }); };
  relay.emitSession(session);
  push();
  assert.equal(reads, 0);
  const off = relay.subscribe(session.id, { write() {} }, { patch: true });
  push();
  assert.equal(reads, 1, "one payload, no unused delta snapshot");
  off();
  const frames = [];
  const unsubscribe = relay.subscribe(session.id, { write: raw => frames.push(raw) }, { patch: true, delta: true });
  msg.text += "kept";
  push();
  assert.match(frames[0], /"textAppend":"kept"/);
  unsubscribe();
  msg.text += "offline";
  push();
  relay.subscribe(session.id, { write: raw => frames.push(raw) }, { patch: true, delta: true });
  msg.text += "online";
  push();
  assert.match(frames[1], /"textAppend":"online"/);
});

test("ordinary turn completion immediately projects only the current reply, pending inputs retain the full fallback", t => {
  for (const pending of [false, true]) {
    const { relay, lane } = fixture(t);
    const { session, job, msg, emit, note } = lane(1);
    const prior = { id: "past", role: "agent", status: "completed", text: "p".repeat(1024 * 1024) };
    session.messages.unshift(prior);
    relay.touchSession(session);
    relay.emitSession(session);
    const frames = [];
    relay.subscribe(session.id, { write: raw => frames.push(raw) }, { patch: true, delta: true });
    if (pending) {
      const card = { status: "pending" };
      prior.userInputs = [card];
      job.pendingUserInputs = new Map([["q", { card, resolve() { job.pendingUserInputs.clear(); } }]]);
    }
    emit(note("turn/completed", { turn: { id: job.turnId, status: "completed", items: [
      { id: "answer", type: "agentMessage", text: "begin done", phase: "final_answer" },
    ] } }));
    assert.equal(msg.text, "begin done");
    const frame = frames.at(-1);
    assert.ok(frame, "must push before returning");
    if (pending) {
      assert.equal(prior.userInputs[0].status, "expired");
      assert.match(frame.slice(0, 40), /^event: session\n/);
    } else {
      t.diagnostic("ordinary completion with 1 MiB history: " + Buffer.byteLength(frame) + " SSE bytes");
      assert.ok(frame.length < 10000);
      assert.match(frame, /^event: session-patch\n/);
      assert.match(frame, /"textAppend":" done"/);
    }
  }
});

test("group streaming keeps the parent's independent tool copies through text only and refreshes them on gaps and completion", async t => {
  const { relay, lane } = fixture(t);
  const { session, msg, send, note, emit, job } = lane(1, 2);
  const parent = relay.createSession({ project: session.project, engine: "codex" });
  parent.groupLanes = { member: session.id };
  session.parentSessionId = parent.id;
  session.groupLane = { parentSessionId: parent.id, memberId: "member" };
  relay.emitSession(session);
  const mirror = parent.messages.at(-1);
  const { tools, execution } = mirror;
  assert.notEqual(tools, msg.tools);
  assert.notEqual(execution, msg.execution);
  send(" more");
  await waitUntil(() => mirror.text === "begin more");
  assert.equal(mirror.tools, tools);
  assert.equal(mirror.execution, execution);
  msg.execution.items[0].title = "changed outside the stream";
  relay.touchSession(session);
  send(" next");
  await waitUntil(() => mirror.text === "begin more next");
  assert.notEqual(mirror.execution, execution);
  assert.equal(mirror.execution.items[0].title, "changed outside the stream");
  emit(note("item/completed", { item: { type: "commandExecution", id: "c2", command: "echo final", status: "completed" } }));
  send(" last");
  emit(note("turn/completed", { turn: { id: job.turnId, status: "completed" } }));
  assert.equal(mirror.text, "begin more next last");
  assert.equal(mirror.execution.items.length, 3);
  assert.notEqual(mirror.tools, msg.tools);
  assert.notEqual(mirror.execution.items[0], msg.execution.items[0]);
  assert.deepEqual(mirror.execution, JSON.parse(JSON.stringify(msg.execution)));
});
