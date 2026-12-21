"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRelay } = require("../lib/relay");
const { tmpDir } = require("./helpers");

function fixture(t) {
  const dataDir = tmpDir("group-parent-stop"), calls = [];
  const home = path.join(dataDir, "empty-home");
  const scanner = { peek: () => [], status: () => ({}), subscribe: () => () => {},
    scanHarnessesAsync: async () => [], close: async () => {} };
  const relay = createRelay({ dataDir, libraryHome: home, harnessScanner: scanner, resolveEngines: () => [],
    skillRoots: [], mcpSources: [], integrationEnv: {}, artifactTimer: false, noModelCalls: true,
    schedules: { timer: false }, projectMenu: { timer: false }, nativeHistory: { home, roots: {} } });
  const parent = relay.createSession({ project: dataDir, engine: "codex" });
  const lane = relay.createSession({ project: dataDir, engine: "codex" });
  parent.groupLanes = { B: lane.id };
  function install(session, taskId) {
    session.busy = true;
    const job = { sessionId: session.id, taskId, pendingApprovals: new Map(),
      abortInitializing: async () => { calls.push(taskId); } };
    relay.jobs.set(session.id, job);
    return job;
  }
  const a = install(parent, "direct-A"), b = install(lane, "lane-B");
  t.after(async () => {
    for (const job of relay.jobs.values()) clearTimeout(job.stopGraceTimer);
    relay.jobs.clear();
    await relay.close();
    assert.equal(path.dirname(dataDir), path.resolve(os.tmpdir()));
    assert.match(path.basename(dataDir), /^agent-relay-app-group-parent-stop-/);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { relay, parent, lane, calls, a, b };
}

test("a stop for the direct parent task leaves its active member lane running", async t => {
  const { relay, parent, calls, b } = fixture(t);
  parent.groupChat = { status: "active", roundId: "round", activeTaskIds: ["direct-A", "lane-B"] };
  const result = await relay.stop(parent.id, { expectedTaskId: "direct-A" });
  assert.deepEqual(calls, ["direct-A"]);
  assert.equal(result.confirmed, true);
  assert.ok(!b.stopRequested);
  assert.equal(parent.groupChat.status, "active");
});

test("member lane stop and stale task stop cannot touch the parent execution", async t => {
  const { relay, parent, lane, calls, a } = fixture(t);
  const stale = await relay.stop(parent.id, { targetLaneSessionId: lane.id, expectedTaskId: "previous-B" });
  assert.equal(stale.alreadyEnded, true);
  const stopped = await relay.stop(parent.id, { targetLaneSessionId: lane.id, expectedTaskId: "lane-B" });
  assert.deepEqual(calls, ["lane-B"]);
  assert.equal(stopped.confirmed, true);
  assert.ok(!a.stopRequested);
});

test("an unscoped group stop covers the parent and lane and reports partial failure", async t => {
  const { relay, parent, lane, calls, b } = fixture(t);
  delete b.abortInitializing;
  Object.assign(b, { ranTurn: true, nativeId: "thread-B", turnId: "turn-B" });
  b.adapter = { turnInterrupt: async target => {
    assert.deepEqual(target, { threadId: "thread-B", turnId: "turn-B" });
    calls.push("lane-B");
    throw Error("fixture cancellation failed");
  } };
  b.engine = "codex";
  const result = await relay.stop(parent.id);
  assert.deepEqual(calls.sort(), ["direct-A", "lane-B"]);
  assert.equal(result.confirmed, false);
  assert.deepEqual(result.failures, [{ sessionId: lane.id, error: "fixture cancellation failed" }]);
});
