"use strict";
// Local, synthetic adapters. No CLI, model, existing thread or daily state.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { tmpDir, waitUntil } = require("./helpers");
const { createRelay } = require("../lib/relay");

function fixture(t, options = {}) {
  const dataDir = tmpDir("codex-writer");
  const nativeId = "thr_synthetic";
  const handles = [];
  let writer = options.external ? "external" : null;
  const relay = createRelay({
    dataDir, resolveEngines: () => [], integrationEnv: {}, skillRoots: [], mcpSources: [],
    nativeHistory: { home: dataDir, roots: { codex: [] } },
    artifactTimer: false, projectMenu: { timer: false }, schedules: { timer: false },
    createCodex() {
      const adapter = {
        resumes: [], resumeTimeouts: [], turns: [], reads: [], closed: false, starts: 0,
        async start() {}, async initialize() {},
        async threadStart() { this.starts++; writer = this; return { thread: { id: nativeId } }; },
        async threadResume({ threadId }, timeoutMs) {
          this.resumes.push(threadId);
          this.resumeTimeouts.push(timeoutMs);
          if (writer) throw new Error("thread " + threadId + " already has an active writer");
          writer = this;
          return { thread: { id: threadId } };
        },
        async threadRead(params) {
          this.reads.push(params);
          if (options.read) return options.read(params);
          return { thread: { id: params.threadId, status: { type: "idle" }, turns: [{ id: "old", status: "completed" }] } };
        },
        async runTurn({ threadId }) {
          this.turns.push(threadId);
          if (options.hold) await options.hold;
          return { status: "completed", turnId: "old", completed: { id: "old", status: "completed" }, text: "ok" };
        },
        async close() {
          this.closed = true;
          if (writer === this) writer = options.takeover ? "external" : null;
          return { exited: true, processExitConfirmed: true };
        },
      };
      handles.push(adapter);
      return adapter;
    },
  });
  relay.store.state.settings.autoCollectArtifacts = false;
  const makeSession = (threadId) => relay.createSession({
    engine: "codex", project: path.join(dataDir, "project"), ...(threadId ? { nativeId: threadId } : {}),
  });
  const send = async s => { await relay.send(s.id, "synthetic"); return s.messages.at(-1); };
  t.after(async () => { options.release?.(); await relay.close(); });
  return { relay, nativeId, handles, makeSession, send };
}

test("existing warm Codex thread is inspected for recovery without acquiring a second writer", async t => {
  const { makeSession, send, handles, nativeId } = fixture(t);
  const s = makeSession();
  await send(s);
  s.unverifiedRestartRecovery = { engine: "codex", nativeId, turnId: "old", reason: "service_restarted" };
  assert.equal((await send(s)).status, "completed");
  assert.equal(handles.length, 1);
  assert.deepEqual(handles[0].reads, [{ threadId: nativeId, includeTurns: true }]);
  assert.deepEqual(handles[0].resumes, []);
  assert.equal(s.unverifiedRestartRecovery, undefined);
});

test("an idle owner of the exact thread is released before one resume retry and one delivery", async t => {
  const { makeSession, send, handles, nativeId, relay } = fixture(t, {
    read: async ({ threadId }) => {
      await new Promise(resolve => setTimeout(resolve, 25));
      return { thread: { id: threadId, status: { type: "idle" }, turns: [{ id: "old", status: "completed" }] } };
    },
  });
  const original = makeSession();
  await send(original);
  const current = makeSession(nativeId);
  assert.equal((await send(current)).status, "completed");
  assert.equal(handles[0].closed, true);
  assert.equal(relay.runtimes.has(original.id), false);
  assert.equal(original.nativeId, nativeId);
  assert.deepEqual(handles[1].resumes, [nativeId, nativeId]);
  const [initialMs, retryMs] = handles[1].resumeTimeouts;
  assert.ok(initialMs <= 180_000 && retryMs > 0 && retryMs < initialMs, "owner release must not reset the resume deadline");
  assert.deepEqual(handles[1].turns, [nativeId]);
  assert.equal(handles[1].starts, 0);
});

test("warm recovery never dispatches when only the thread status shows an active turn", async t => {
  const { makeSession, send, handles, nativeId } = fixture(t, {
    read: () => ({ thread: { id: "thr_synthetic", status: { type: "active" }, turns: [] } }),
  });
  const s = makeSession();
  await send(s);
  s.unverifiedRestartRecovery = { engine: "codex", nativeId, turnId: "old", reason: "service_restarted" };
  assert.equal((await send(s)).status, "failed");
  assert.equal(handles[0].closed, false);
  assert.deepEqual(handles[0].turns, [nativeId]);
  assert.equal(s.unverifiedRestartRecovery.nativeStatus.threadHasActiveTurn, true);
});

test("an owner that starts a new job during inspection cannot be evicted by a stale idle result", async t => {
  let resolveRead, release;
  const read = () => new Promise(resolve => { resolveRead = resolve; });
  const options = { read };
  const { makeSession, send, handles, nativeId } = fixture(t, options);
  const s = makeSession();
  await send(s);
  const resuming = send(makeSession(nativeId));
  await waitUntil(() => resolveRead);
  options.hold = new Promise(resolve => { release = options.release = resolve; });
  const running = send(s);
  await waitUntil(() => handles[0].turns.length === 2);
  resolveRead({ thread: { id: nativeId, status: { type: "idle" }, turns: [] } });
  assert.match((await resuming).error, /占用/);
  assert.equal(handles[0].closed, false);
  assert.deepEqual(handles[1].turns, []);
  release();
  assert.equal((await running).status, "completed");
});

test("an external writer leaves the exact session retryable without automatic resend or a replacement thread", async t => {
  const { makeSession, send, handles, nativeId, relay } = fixture(t, { external: true });
  const s = makeSession(nativeId);
  const msg = await send(s);
  assert.equal(msg.status, "failed");
  assert.equal(msg.deliveryState, "not_delivered");
  assert.match(msg.error, /占用.*未发送.*续办/);
  assert.equal(msg.errorInfo.retryable, false);
  assert.equal(s.nativeId, nativeId);
  assert.equal(s.busy, false);
  assert.equal(relay.runtimes.has(s.id), false);
  assert.deepEqual(handles[0].resumes, [nativeId]);
  assert.deepEqual(handles[0].turns, []);
  assert.equal(handles[0].starts, 0);
});

test("an active local writer is never inspected, interrupted, or evicted", async t => {
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  const { makeSession, send, handles, nativeId } = fixture(t, { hold, release });
  const s = makeSession();
  const running = send(s);
  await waitUntil(() => handles[0]?.turns.length === 1);
  const msg = await send(makeSession(nativeId));
  assert.match(msg.error, /占用/);
  assert.equal(handles[0].closed, false);
  assert.deepEqual(handles[0].reads, []);
  assert.deepEqual(handles[1].turns, []);
  release();
  assert.equal((await running).status, "completed");
});

for (const [name, info] of [
  ["active turn", { id: "thr_synthetic", status: { type: "idle" }, turns: [{ status: "inProgress" }] }],
  ["missing status", { id: "thr_synthetic", turns: [] }],
  ["other thread", { id: "other", status: { type: "idle" }, turns: [] }],
]) test("the local writer stays attached on " + name, async t => {
  const { makeSession, send, handles, nativeId } = fixture(t, { read: () => ({ thread: info }) });
  await send(makeSession());
  const msg = await send(makeSession(nativeId));
  assert.match(msg.error, /占用/);
  assert.equal(handles[0].closed, false);
  assert.equal(handles[0].reads.length, 1);
  assert.deepEqual(handles[1].resumes, [nativeId]);
  assert.deepEqual(handles[1].turns, []);
});

test("a writer taking over during release does not trigger a retry loop", async t => {
  const { makeSession, send, handles, nativeId } = fixture(t, { takeover: true });
  await send(makeSession());
  const msg = await send(makeSession(nativeId));
  assert.match(msg.error, /占用/);
  assert.deepEqual(handles[1].resumes, [nativeId, nativeId]);
  assert.deepEqual(handles[1].turns, []);
});
