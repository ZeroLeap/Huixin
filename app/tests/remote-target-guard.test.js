"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");

test("HTTP dispatch checks the current turn/engine atomically and preserves legacy requests", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-target-guard-"));
  const relay = createRelay({ dataDir: dir, noModelCalls: false, skillRoots: [], mcpSources: [],
    schedules: { timer: false }, harnessScanner: { peek: () => [], scanHarnessesAsync: async () => [],
      subscribe: () => () => {}, status: () => ({ scanning: false }), async close() {} },
    createCodex() { throw new Error("No model allowed in guard test"); },
    createGrok() { throw new Error("No model allowed in guard test"); } });
  const session = relay.createSession({ project: dir, engine: "codex" });
  let stops = 0, sends = 0;
  relay.stop = async () => { stops++; return { ok: true }; };
  relay.enqueueTask = () => { sends++; return { id: "guard-task" }; };
  const server = createAppServer({ relay, port: 0, publicDir: dir });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await relay.close();
    assert.equal(path.dirname(dir), path.resolve(os.tmpdir())); assert.ok(path.basename(dir).startsWith("mh-target-guard-")); fs.rmSync(dir, { recursive: true }); });
  const post = async (route, body) => fetch(`http://127.0.0.1:${server.address().port}/api/sessions/${session.id}/${route}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  for (const route of ["messages", "stop"]) {
    const body = route === "messages" ? { text: "synthetic", async: true } : {};
    const success = route === "messages" ? 202 : 200;
    assert.equal((await post(route, { ...body, expectedAgentMessageId: null, expectedEngine: "codex" })).status, success);
    session.messages.push({ id: "new-turn-" + route, role: "agent", status: "streaming", text: "" });
    const before = stops + sends;
    assert.equal((await post(route, { ...body, expectedAgentMessageId: null })).status, 409);
    assert.equal((await post(route, { ...body, expectedAgentMessageId: session.messages.at(-1).id, expectedEngine: "grok" })).status, 409);
    assert.equal((await post(route, { ...body, expectedAgentMessageId: {} })).status, 400);
    assert.equal(stops + sends, before);
    session.messages.at(-1).text = "streamed more text";
    assert.equal((await post(route, { ...body, expectedAgentMessageId: session.messages.at(-1).id, expectedEngine: "codex" })).status, success);
    assert.equal((await post(route, body)).status, success);
    session.messages = [];
  }
  assert.equal(stops, 3); assert.equal(sends, 3);
});
