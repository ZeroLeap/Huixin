"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { loadState } = require("../lib/store");
const { tmpDir, waitUntil } = require("./helpers");

// Local adapter calls are the observation boundary. Never launch a CLI or use
// the operator's project, model accounts, integration settings or history.
function fixture(t) {
  const root = tmpDir("per-agent-defaults");
  const project = path.join(root, "project");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(project);
  const connections = [], turns = [];
  let serial = 0;
  const relay = createRelay({
    dataDir, artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    skillRoots: [], mcpSources: [], integrationEnv: {}, resolveEngines: () => [],
    nativeHistory: { home: root, roots: { codex: [], grok: [], claude: [], kimi: [], pi: [] } },
    createCodex({ executionMode }) {
      const id = ++serial;
      return {
        async start() {}, async initialize() {}, async close() {},
        async threadStart(options) {
          connections.push({ id, kind: "start", options });
          return { thread: { id: "thread-" + id } };
        },
        async threadResume(options) {
          connections.push({ id, kind: "resume", options });
          return { thread: { id: options.threadId } };
        },
        async runTurn({ model, effort }) {
          turns.push({ id, model: model ?? null, effort: effort ?? null, executionMode });
          return { status: "completed", completed: { status: "completed" }, turnId: "t-" + turns.length, text: "ok" };
        },
      };
    },
  });
  relay.patchSettings({ autoCollectArtifacts: false });
  t.after(async () => {
    await relay.close();
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^agent-relay-app-per-agent-defaults-/);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { relay, project, dataDir, connections, turns };
}

test("PATCH settings validates Codex native auto compaction before merging and persists valid changes", async t => {
  const { relay, dataDir } = fixture(t);
  const server = createAppServer({ relay, port: 0, publicDir: __dirname, noModelCalls: true });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  async function patch(engine, autoCompactTokens, model, withOrigin = true) {
    const res = await fetch(origin + "/api/settings", {
      method: "PATCH", headers: { ...(withOrigin ? { origin } : {}), "content-type": "application/json" },
      body: JSON.stringify({ agentDefaults: { [engine]: { model, autoCompactTokens } } }),
    });
    return { status: res.status, data: await res.json() };
  }
  try {
    assert.equal((await patch("codex", 1024, "no-origin", false)).status, 403);
    for (const limit of [1024, 2000000]) {
      const result = await patch("codex", limit, "baseline");
      assert.equal(result.status, 200);
      assert.equal(result.data.agentDefaults.codex.autoCompactTokens, limit);
    }
    for (const value of [0, 1023, 1024.1, 2000001, "4096", true]) {
      assert.equal((await patch("codex", value, "must-not-merge")).status, 400);
    }
    for (const mainstream of ["antigravity", "claude", "grok", "gemini", "kimi", "dsh"]) {
      const ok = await patch(mainstream, 200000, "m-" + mainstream);
      assert.equal(ok.status, 200);
      assert.equal(ok.data.agentDefaults[mainstream].autoCompactTokens, 200000);
      const cleared = await patch(mainstream, null);
      assert.equal(cleared.status, 200);
      assert.equal(loadState(dataDir).settings.agentDefaults[mainstream].autoCompactTokens ?? null, null);
    }
    assert.equal((await patch("pi", 8192)).status, 400);
    assert.equal((await patch("unknown-engine", 8192)).status, 400);
    relay.patchSettings({ agentDefaults: { codex: { effort: "high" } } });
    const saved = loadState(dataDir).settings.agentDefaults.codex;
    assert.equal(saved.model, "baseline");
    assert.equal(saved.autoCompactTokens, 2000000);
    assert.equal(saved.effort, "high");
    assert.equal((await patch("codex", null)).status, 200);
    assert.equal(loadState(dataDir).settings.agentDefaults.codex.autoCompactTokens ?? null, null);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("Codex uses the configured threshold on start and rebinds the same thread only when it changes", async t => {
  const { relay, project, connections, turns } = fixture(t);
  const set = autoCompactTokens => relay.patchSettings({ agentDefaults: { codex: { autoCompactTokens } } });
  set(48000);
  const s = relay.createSession({ engine: "codex", project });
  for (const limit of [48000, 48000, 64000, null]) {
    set(limit);
    await relay.send(s.id, "test");
    assert.equal(s.messages.at(-1).status, "completed");
    assert.equal(connections.at(-1).options.config?.model_auto_compact_token_limit, limit ?? undefined);
    assert.ok(!s.integrationMcpKeys?.codex?.includes("model_auto_compact_token_limit"));
  }
  assert.deepEqual(turns.map(x => x.id), [1, 1, 2, 3]);
  assert.deepEqual(connections.map(x => [x.kind, x.options.threadId]), [
    ["start", undefined], ["resume", "thread-1"], ["resume", "thread-1"],
  ]);
  assert.ok(!Object.hasOwn(connections.at(-1).options.config || {}, "model_auto_compact_token_limit"));
});

for (const override of [
  { model: "chosen", effort: "low", executionMode: "project" },
  { model: null, effort: null, executionMode: "project" },
]) {
  test("session PATCH overrides defaults and stale preferences for direct and queued sends: " + (override.model || "native"), async t => {
    const { relay, project, turns } = fixture(t);
    const defaults = { model: "global", effort: "high", executionMode: "full" };
    relay.patchSettings({ agentDefaults: { codex: defaults } });
    const overriddenSession = () => {
      const s = relay.createSession({ engine: "codex", project, model: "old", effort: "medium", executionMode: "full" });
      return relay.patchSession(s.id, override);
    };
    const values = ({ model, effort, executionMode }) => ({ model, effort, executionMode });
    const task = relay.enqueueTask({ sessionId: overriddenSession().id, text: "queued" });
    await waitUntil(() => relay.getTask(task.id).status === "completed", 3000);
    assert.deepEqual(values(task.input), override);
    assert.deepEqual(values(turns[0]), override);
    await relay.send(overriddenSession().id, "direct");
    assert.deepEqual(values(turns[1]), override);
    assert.deepEqual(values(relay.createSession({ engine: "codex", project })), defaults);
  });
}

test("an explicit session choice equal to today's defaults survives a later change of defaults", async t => {
  const { relay, project, turns, dataDir } = fixture(t);
  const original = { model: "first", effort: "low", executionMode: "project" };
  relay.patchSettings({ agentDefaults: { codex: original } });
  const pinned = relay.createSession({ engine: "codex", project });
  const inherited = relay.createSession({ engine: "codex", project });
  relay.patchSession(pinned.id, original);
  relay.patchSettings({ agentDefaults: { codex: { model: "later", effort: "high" } } });
  assert.deepEqual(loadState(dataDir).sessions[pinned.id].enginePrefs.codex, original);
  await relay.send(pinned.id, "keep my choices");
  await relay.send(inherited.id, "inherit");
  assert.deepEqual(turns.map(({ model, effort }) => [model, effort]), [["first", "low"], ["later", "high"]]);
});

for (const delivery of ["direct", "queued"]) {
  async function send(relay, session) {
    if (delivery === "direct") return relay.send(session.id, "direct");
    const task = relay.enqueueTask({ sessionId: session.id, text: "queued" });
    await waitUntil(() => relay.getTask(task.id).status === "completed", 3000);
    assert.equal(task.input.effort, null, "the queue must not freeze another model's effort");
  }
  test("switching only the conversation model clears its old effort: " + delivery, async t => {
    const { relay, project, turns } = fixture(t);
    relay.patchSettings({ agentDefaults: { codex: { model: "a", effort: "high" } } });
    const s = relay.createSession({ engine: "codex", project, model: "a", effort: "low" });
    relay.patchSession(s.id, { model: "b" });
    assert.equal(s.effort, null);
    await send(relay, s);
    assert.equal(turns[0].model, "b");
    assert.equal(turns[0].effort, null);
  });
  test("the global effort for a different model cannot leak into the agent default: " + delivery, async t => {
    const { relay, project, turns } = fixture(t);
    relay.patchSettings({
      defaultEngine: "codex", defaultModel: "b", defaultEffort: "high",
      agentDefaults: { codex: { model: "a", effort: null } },
    });
    const s = relay.createSession({ engine: "codex", project });
    assert.equal(s.model, "a");
    assert.equal(s.effort, null);
    await send(relay, s);
    assert.equal(turns[0].model, "a");
    assert.equal(turns[0].effort, null);
  });
}

test("Pi inherits the default model and its exact source revision without inheriting Codex permissions", t => {
  const { relay, project } = fixture(t);
  const pi = { model: "demo", effort: "medium", sourceConnectionId: "source-a", sourceConnectionRevision: 7, executionMode: "project" };
  const source = { id: "source-a", revision: 7, api: "openai-completions", models: [{ id: "demo", efforts: ["medium"] }] };
  relay.modelSources = { get: id => id === source.id ? source : null, listMetadata: () => [source] };
  relay.patchSettings({ agentDefaults: { pi, codex: { model: "other", executionMode: "full" } } });
  const s = relay.createSession({ engine: "pi", project });
  for (const [key, value] of Object.entries(pi)) assert.equal(s[key], value, key);
  const c = relay.createSession({ engine: "codex", project });
  assert.equal(c.sourceConnectionId, null);
  assert.equal(c.sourceConnectionRevision, null);
});
