"use strict";

// Synthetic, in-memory only. Run with node tools/bench-architecture.cjs.
const assert = require("node:assert/strict");
const { createSessionPush } = require("../app/lib/session-push");
const { createTaskScheduler } = require("../app/lib/tasks");
const { localSessionSummary, remoteSessionSummary } = require("../app/lib/session-summary");

const median = values => Number(values.sort((a, b) => a - b)[Math.floor(values.length / 2)].toFixed(3));

function history(size) {
  const messages = Array.from({ length: size }, (_, i) => ({
    id: "message_" + String(i).padStart(8, "0"), role: i % 3 ? "agent" : "user",
    memberId: "member_" + i % 8, text: "synthetic", status: "completed",
    approvals: [], userInputs: [], interactionRequests: [],
  }));
  Object.assign(messages.at(-1), { role: "agent", status: "streaming", text: "" });
  return { id: "s", rev: 1, busy: true, messages };
}

function stream(indexed) {
  const session = history(10000), message = session.messages.at(-1);
  const push = createSessionPush({ lookup: () => session, mirror() {} });
  let bytes = 0, last, count = 0;
  const off = push.subscribe(session.id, { write(frame) {
    bytes += Buffer.byteLength(frame);
    last = frame;
    count++;
    return true;
  } }, { patch: true, delta: true, indexed });
  const timings = [];
  for (let i = 0; i < 100; i++) {
    session.rev++;
    message.text += "字";
    const start = performance.now();
    push.emitSessionSoon(session, message.id, { now: true, textOnly: true });
    if (i >= 10) timings.push(performance.now() - start);
  }
  off();
  assert.equal(count, 100);
  const patch = JSON.parse(last.split("\ndata: ")[1]);
  assert.equal(patch.rev, session.rev);
  assert.deepEqual(patch.deltas, [{ id: message.id, textAppend: "字" }]);
  if (indexed) assert.equal(patch.messageIndex, session.messages.length - 1);
  else assert.equal(patch.messageIds.length, session.messages.length);
  return { totalBytes: bytes, medianPublishMs: median(timings) };
}

function summaries() {
  const session = history(20000);
  function measure(project) {
    const times = [];
    for (let i = 0; i < 12; i++) {
      const start = performance.now();
      for (let j = 0; j < 10; j++) project(session);
      if (i >= 3) times.push((performance.now() - start) / 10);
    }
    return median(times);
  }
  return { localMedianMs: measure(localSessionSummary), remoteMedianMs: measure(remoteSessionSummary) };
}

async function fullQueue() {
  const sessions = {}, tasks = {}, settings = { maxConcurrentTasks: 1, maxConcurrentPerEngine: 1 };
  for (let i = 0; i < 1500; i++) sessions["s" + i] = { id: "s" + i, messages: [] };
  for (let i = 0; i < 1000; i++) tasks["q" + i] = { id: "q" + i, sessionId: "s" + i % 500,
    status: "queued", createdAt: "2026-12-13T00:00:00Z", input: { engine: "codex" } };
  const jobs = new Map([["s1499", { sessionId: "s1499", engine: "codex" }]]);
  const scheduler = createTaskScheduler({ store: { state: { sessions, tasks, settings }, save() {} }, jobs,
    canRunTask() { assert.fail("a saturated queue must not dispatch"); } });
  const times = [];
  try {
    for (let i = 0; i < 9; i++) {
      const start = performance.now();
      scheduler.kick();
      await new Promise(resolve => setImmediate(resolve));
      if (i >= 2) times.push(performance.now() - start);
    }
    for (const task of Object.values(tasks)) assert.equal(task.queueReason?.code, "global-limit");
    return { medianSelectionMs: median(times) };
  } finally { await scheduler.close(); }
}

async function run() {
  console.log(JSON.stringify({
    node: process.version,
    stream100Edits10000Messages: { legacyDelta: stream(false), indexedDelta: stream(true) },
    summary20000Messages: summaries(),
    fullQueue1500Sessions1000Tasks: await fullQueue(),
  }, null, 2));
}
run().catch(error => { console.error(error); process.exitCode = 1; });
