"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { createRelay } = require("../lib/relay");

test("new reply preserves the execution project when the session's current project later changes", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-message-project-"));
  const first = path.join(root, "first"), second = path.join(root, "second");
  fs.mkdirSync(first); fs.mkdirSync(second);
  const scanner = { peek: () => [], scan: async () => { throw Error("NO_DISCOVERY"); }, subscribe: () => () => {}, status: () => ({ scanning: false }), close: async () => {} };
  const options = { dataDir: path.join(root, "data"), engineScanner: scanner, harnessScanner: scanner,
    skillRoots: [], mcpSources: [], integrationEnv: {}, artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    nativeHistory: { home: path.join(root, "home"), roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    createCodex: () => ({ client: { closed: false }, async start() {}, async initialize() {},
      async threadStart() { return { thread: { id: "synthetic-thread" } }; },
      async runTurn() { return { status: "completed", text: "synthetic reply", turnId: "synthetic-turn", completed: { id: "synthetic-turn", status: "completed" }, executionEnded: true }; },
      async close() { this.client.closed = true; } }) };
  const relay = createRelay(options); let restored;
  t.after(async () => {
    if (restored) await restored.close(); await relay.close();
    const resolved = path.resolve(root); assert.equal(path.dirname(resolved), path.resolve(os.tmpdir())); assert.match(path.basename(resolved), /^mh-message-project-/);
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  const session = relay.createSession({ project: first, engine: "codex", executionMode: "read-only" });
  await relay.send(session.id, "synthetic input");
  const reply = relay.getSession(session.id).messages.find(m => m.role === "agent");
  assert.equal(reply.project, first);
  // Simulate a later metadata move without changing old message evidence.
  session.project = second; relay.saveNow(); await relay.close();
  restored = createRelay(options);
  assert.equal(restored.getSession(session.id).project, second);
  assert.equal(restored.getSession(session.id).messages.find(m => m.role === "agent").project, first);
});
