"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { excerptMessages, compactSessionContext, planTransfer } = require("../lib/context");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");

test("history transfer and compaction preserve final results without forwarding commentary", () => {
  const session = { messages: [
    { id: "u1", role: "user", text: "synthetic goal" },
    { id: "a1", role: "agent", engine: "codex", status: "completed", text: "SYNTHETIC_COMMENTARY\n{\"result\":true}", finalText: '{"result":true}' },
    { id: "a2", role: "agent", engine: "grok", status: "completed", text: "legacy result" },
  ] };
  const excerpt = excerptMessages(session.messages, 8192);
  const compact = compactSessionContext(session, {}, { maxChars: 8192 });
  const transfer = planTransfer({ engine: "pi", currentText: "continue synthetic goal", unseen: session.messages, maxChars: 8192 });
  for (const text of [excerpt.text, compact.summary, transfer.text]) {
    assert.equal(text.includes("SYNTHETIC_COMMENTARY"), false);
    assert.ok(text.includes('{"result":true}'));
    assert.ok(text.includes("legacy result"));
    assert.ok(text.includes("synthetic goal"));
  }
  assert.equal(session.messages[1].text.includes("SYNTHETIC_COMMENTARY"), true);
  assert.equal(excerpt.count, 3);
});

test("an explicitly empty final result never falls back to display commentary in history", () => {
  const messages = [{ id: "a1", role: "agent", engine: "codex", status: "completed", text: "COMMENTARY_IS_NOT_A_RESULT", finalText: "" }];
  const excerpt = excerptMessages(messages, 8192);
  const transfer = planTransfer({ engine: "grok", currentText: "next", unseen: messages, maxChars: 8192 });
  for (const text of [excerpt.text, transfer.text]) {
    assert.equal(text.includes("COMMENTARY_IS_NOT_A_RESULT"), false);
    assert.ok(text.includes("(空)"));
  }
});

test("capabilities HTTP describes implementation support without starting an engine or scanning accounts", async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-application-capabilities-"));
  let adapterAttempts = 0;
  const deny = () => { adapterAttempts++; throw new Error("UNEXPECTED_ENGINE_CREATION"); };
  const relay = createRelay({ dataDir, noModelCalls: true, artifactTimer: false, schedules: { timer: false },
    resolveEngines: () => [], createCodex: deny, createGrok: deny, createPi: deny,
    skillRoots: [], mcpSources: [], harnessOptions: { readLocalAuth: false }, engineOptions: { resolverOptions: { readLoginStatus: false } } });
  const server = createAppServer({ relay, port: 0, noModelCalls: true });
  t.after(async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await relay.close();
    assert.equal(path.dirname(path.resolve(dataDir)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(dataDir).startsWith("mh-application-capabilities-"));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  assert.notEqual(server.address().port, 8787);
  assert.notEqual(server.address().port, 8809);
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/capabilities`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control"), /no-store/);
  const body = await response.json();
  assert.equal(body.version, 1);
  assert.equal(body.session.manualUnread.supported, true);
  assert.equal(body.session.projectMove.supported, false);
  assert.equal(body.agentDefaults.subagentModel.supported, true);
  assert.ok(body.session.projectMove.reason);
  assert.equal(body.engines.pi.restrictionGuarantee, "controlled_tools");
  assert.equal(body.engines.pi.mcp, false);
  assert.equal(body.engines.pi.skills, true);
  assert.equal(body.engines.pi.userInput, true);
  assert.equal(body.engines.pi.shell, true);
  assert.equal(body.engines.pi.executionModes.includes("full"), true);
  assert.equal(adapterAttempts, 0);
  assert.equal(relay.runtimes.size, 0);
});
