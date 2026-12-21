"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createRelay } = require("../lib/relay");
const { tmpDir } = require("./helpers");

for (const terminal of ["closed", "transportError"]) {
  test(`a runtime with ${terminal} is replaced and resumes only its explicit native ID`, async (t) => {
    const dataDir = tmpDir("runtime-recovery");
    const adapters = [];
    const calls = [];
    const relay = createRelay({ dataDir, schedules: { timer: false }, createCodex(opts) {
      const index = adapters.length;
      const adapter = {
        client: { closed: false, transportError: null },
        async start() { calls.push([index, "start"]); },
        async initialize() {},
        async threadStart() { calls.push([index, "thread/start"]); return { thread: { id: "explicit-native-id" } }; },
        async threadResume(params) { calls.push([index, "thread/resume", params.threadId]); return { thread: { id: params.threadId } }; },
        async runTurn(params) {
          calls.push([index, "turn/start", params.threadId, params.text]);
          opts.onEvent({ type: "notification", method: "turn/started", params: {
            threadId: params.threadId, turn: { id: `turn-${calls.length}` },
          } });
          return { status: "completed", completed: { status: "completed" }, text: "fixture complete" };
        },
        async close() { this.client.closed = true; calls.push([index, "close"]); },
      };
      adapters.push(adapter);
      return adapter;
    } });
    t.after(() => relay.close());
    relay.store.state.settings.autoCollectArtifacts = false;
    const session = relay.createSession({ project: path.join(dataDir, "project"), engine: "codex" });
    await relay.send(session.id, "first task");
    adapters[0].client[terminal] = terminal === "closed" ? true : new Error("fixture process error");
    await relay.send(session.id, "explicit follow-up");
    assert.equal(adapters.length, 2);
    assert.equal(calls.filter((call) => call[1] === "thread/start").length, 1);
    assert.deepEqual(calls.find((call) => call[1] === "thread/resume"), [1, "thread/resume", "explicit-native-id"]);
    assert.equal(calls.filter((call) => call[1] === "turn/start").length, 2, "no automatic replay of the first task");
    assert.equal(session.messages.filter((m) => m.role === "agent" && m.status === "completed").length, 2);
  });
}

test("a healthy runtime is reused without another process or thread resume", async (t) => {
  const dataDir = tmpDir("runtime-reuse");
  let creates = 0;
  const relay = createRelay({ dataDir, schedules: { timer: false }, createCodex() {
    creates += 1;
    return {
      client: { closed: false }, async start() {}, async initialize() {}, async close() {},
      async threadStart() { return { thread: { id: "healthy-native" } }; },
      async threadResume() { throw new Error("unexpected resume"); },
      async runTurn() { return { status: "completed", completed: { status: "completed" } }; },
    };
  } });
  t.after(() => relay.close());
  relay.store.state.settings.autoCollectArtifacts = false;
  const session = relay.createSession({ project: path.join(dataDir, "project"), engine: "codex" });
  await relay.send(session.id, "first");
  await relay.send(session.id, "second");
  assert.equal(creates, 1);
  assert.ok(session.messages.filter((m) => m.role === "agent").every((m) => m.status === "completed"));
});
