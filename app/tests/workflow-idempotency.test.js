"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { tmpDir } = require("./helpers");
const { createRelay } = require("../lib/relay");

function setup(t, dataDir) {
  const dir = dataDir || tmpDir("workflow-idempotency");
  const relay = createRelay({ dataDir: dir, artifactTimer: false, schedules: { timer: false }, resolveEngines: () => [],
    harnessScanner: { subscribe: () => () => {}, peek: () => null, status: () => ({ scanning: false }), async close() {} },
    createCodex() { throw new Error("Idempotency test must not invoke CLI"); },
  });
  relay.send = async (sessionId, text, extra) => {
    const session = relay.getSession(sessionId);
    session.messages.push({ id: `m-${extra.taskId}`, role: "agent", taskId: extra.taskId, status: "completed", text: "fixture" });
    return session;
  };
  relay.patchSettings({ autoCollectArtifacts: false, maxConcurrentTasks: 4, maxConcurrentPerEngine: 4 });
  t.after(() => relay.close());
  let session = Object.values(relay.store.state.sessions).find((row) => !row.parentSessionId);
  if (!session) {
    const project = path.join(dir, "project"); fs.mkdirSync(project);
    session = relay.createSession({ project, engine: "codex" });
  }
  return { relay, session, dataDir: dir };
}

function body(sessionId) {
  return { sessionId, clientRequestId: "request-key-1", goal: "compare findings", autoStart: true,
    steps: [{ engine: "codex", text: "first", group: "p", executionMode: "read-only" },
      { engine: "codex", text: "second", group: "p", executionMode: "read-only" }] };
}
async function flush() { for (let i = 0; i < 100; i++) await Promise.resolve(); }

test("same creation key does not duplicate workflow, children, fanout, or tasks", async (t) => {
  const h = setup(t);
  const request = body(h.session.id);
  const first = h.relay.createWorkflow(request);
  const repeated = h.relay.createWorkflow(JSON.parse(JSON.stringify(request)));
  assert.equal(first.id, repeated.id);
  assert.equal(repeated.clientRequestId, request.clientRequestId);
  assert.equal(Object.keys(h.relay.store.state.workflows).length, 1);
  assert.equal(Object.keys(h.relay.store.state.sessions).length, 3);
  assert.equal(Object.keys(h.relay.store.state.tasks).length, 2);
  assert.equal(h.session.messages.filter((m) => m.role === "fanout").length, 1);
  await flush();
  assert.equal(h.relay.createWorkflow(request).status, "completed");
  assert.equal(Object.keys(h.relay.store.state.tasks).length, 2);
});

test("creation key persists across process store reload without auto-starting again", async (t) => {
  const h = setup(t);
  const request = body(h.session.id);
  const first = h.relay.createWorkflow(request);
  await flush();
  await h.relay.close();
  const restarted = setup(t, h.dataDir);
  const repeated = restarted.relay.createWorkflow(request);
  assert.equal(repeated.id, first.id);
  assert.equal(repeated.status, "completed");
  assert.equal(Object.keys(restarted.relay.store.state.tasks).length, 2);
  assert.equal(Object.keys(restarted.relay.store.state.sessions).length, 3);
});

test("different intent with same key returns 409 and leaves existing workflow intact", async (t) => {
  const h = setup(t);
  const request = { ...body(h.session.id), autoStart: false };
  const first = h.relay.createWorkflow(request);
  for (const change of [{ goal: "changed" }, { autoStart: true }, { skillNames: ["other"] }, { references: ["different"] }]) {
    assert.throws(() => h.relay.createWorkflow({ ...request, ...change }), (err) => err.statusCode === 409);
  }
  assert.equal(Object.keys(h.relay.store.state.workflows).length, 1);
  assert.equal(h.relay.getWorkflow(first.id).status, "idle");
  assert.equal(Object.keys(h.relay.store.state.tasks).length, 0);
});

test("retrying accepted template intent does not depend on later template edits", (t) => {
  const h = setup(t);
  h.relay.store.state.settings.teams = [{ id: "team", name: "Team", steps: [{ engine: "codex", instruction: "inspect" }] }];
  const request = { sessionId: h.session.id, clientRequestId: "template-key", goal: "goal", teamId: "team" };
  const first = h.relay.createWorkflow(request);
  h.relay.store.state.settings.teams = [];
  assert.equal(h.relay.createWorkflow(request).id, first.id);
});

test("creation key is scoped to parent session and validates malformed keys", (t) => {
  const h = setup(t);
  const first = h.relay.createWorkflow({ ...body(h.session.id), autoStart: false });
  const other = h.relay.createSession({ project: h.session.project, engine: "codex" });
  const second = h.relay.createWorkflow({ ...body(other.id), autoStart: false });
  assert.notEqual(first.id, second.id);
  assert.throws(() => h.relay.createWorkflow({ ...body(h.session.id), clientRequestId: {} }), (err) => err.statusCode === 400);
});
