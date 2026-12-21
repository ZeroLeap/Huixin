"use strict";
// Synthetic persisted state and history only. No service, native process, model,
// credential discovery or successful deletion is invoked.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRelay } = require("../lib/relay");

function fixture(t, state = "unconfirmed") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-quarantine-controls-"));
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  const relay = createRelay({ dataDir: path.join(root, "data"), resolveEngines: () => [], now: () => "2026-10-31T00:00:00.000Z",
    integrationEnv: {}, skillRoots: [], mcpSources: [], artifactTimer: false,
    schedules: { timer: false }, projectMenu: { timer: false },
    nativeHistory: { home: path.join(root, "empty-home"), roots: { codex: [], grok: [], claude: [], kimi: [], pi: [] } },
    createCodex() { throw new Error("must never dispatch"); },
  });
  t.after(async () => {
    await relay.close();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("mh-quarantine-controls-"));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const session = relay.createSession({ project, engine: "codex", nativeId: "exact-native", nativeIds: { codex: "exact-native" } });
  session.busy = false;
  session.stopState = state;
  session.messages = [{ id: "attempt-message", role: "agent", status: "interrupted", executionEnded: null, text: "partial synthetic output" }];
  relay.getSession(session.id); // Normalize the synthetic persisted fixture before checking no control mutation.
  return { relay, session, project };
}

for (const state of ["unconfirmed", "stopping"]) {
  test(`persisted ${state} blocks reset and deletion preflight without erasing its reservation`, t => {
    const { relay, session } = fixture(t, state);
    const before = JSON.stringify(session);
    assert.throws(() => relay.resetSession(session.id), error => error.statusCode === 409);
    assert.throws(() => relay.deleteSession(session.id), error => error.statusCode === 409);
    assert.equal(JSON.stringify(session), before);
    assert.ok(relay.store.state.sessions[session.id]);
    assert.equal(relay.projectMenuActive(session.id), true);
  });
}

test("an uncertain child keeps its parent and project controls reserved", t => {
  const { relay, session, project } = fixture(t);
  const parent = relay.createSession({ project, engine: "codex" });
  session.parentSessionId = parent.id;
  assert.equal(relay.projectMenuActive(parent.id), true);
  assert.throws(() => relay.resetSession(parent.id), error => error.statusCode === 409);
  assert.throws(() => relay.deleteSession(parent.id), error => error.statusCode === 409);
  assert.equal(parent.archived, false);
});

test("history reference stays passive and import cannot overwrite an uncertain attempt", async t => {
  const { relay, session, project } = fixture(t);
  const source = { id: "nh_synthetic", engine: "codex", nativeId: "exact-native", project,
    title: "must not replace title", nativeFormat: "codex", canResume: true, messages: [] };
  // These are the reader object used by the production closure; all I/O is synthetic.
  relay.nativeHistory.describe = async () => source;
  relay.nativeHistory.read = async () => source;
  const before = JSON.stringify(session);
  const result = await relay.referenceNativeSession(source.id);
  assert.equal(result.session.id, session.id);
  assert.equal(result.created, false);
  await assert.rejects(relay.importNativeSession(source.id), error => error.statusCode === 409);
  assert.equal(JSON.stringify(session), before);
  assert.equal(session.stopState, "unconfirmed");
});
