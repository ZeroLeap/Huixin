"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { GrokAcpAdapter } = require("../adapters/grok-acp");
const { CodexAppServerAdapter } = require("../adapters/codex-app-server");

test("ACP virtual timeout retains prompt slot and binds delayed response to original attempt", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const events = [];
  const adapter = new GrokAcpAdapter({ fake: true, command: "fixture-only", cwd: __dirname, onEvent: e => events.push(e) });
  await adapter.start();
  const pending = adapter.sessionPrompt({ sessionId: "exact-acp", text: "private-prompt-fixture", attemptId: "attempt-one" }, 56000);
  const sent = JSON.parse(adapter.client.written.at(-1));
  t.mock.timers.tick(56000);
  const timedOut = await pending;
  assert.equal(timedOut.executionEnded, null);
  assert.equal(timedOut.errorInfo.category, "timeout");
  assert.equal(adapter.promptInFlight, true);
  await assert.rejects(adapter.sessionPrompt({ sessionId: "exact-acp", text: "overlap" }), /one in-flight/);
  adapter.client.ingestLine(JSON.stringify({ id: String(sent.id), result: { stopReason: "end_turn" } }));
  assert.equal(adapter.promptInFlight, true);
  adapter.client.ingestLine(JSON.stringify({ id: sent.id, result: { stopReason: "end_turn" } }));
  assert.equal(adapter.promptInFlight, false);
  const terminal = events.find(e => e.type === "native_terminal");
  assert.deepEqual(terminal.params, { sessionId: "exact-acp", attemptId: "attempt-one" });
  assert.equal(terminal.outcome.executionEnded, true);
  assert.equal(events.filter(e => e.type === "rpc_out" && e.message.method === "session/prompt").length, 1);
  assert.equal(JSON.stringify(events).includes("private-prompt-fixture"), false);
  t.mock.timers.reset(); await adapter.close();
});

test("Codex wait deadline remains unknown and rejects another round until exact terminal", async t => {
  const adapter = new CodexAppServerAdapter({ fake: true, command: "fixture-only", cwd: __dirname });
  await adapter.start();
  adapter.turnStart = async () => ({ turn: { id: "exact-turn" } });
  adapter.waitForTurnCompleted = async () => { throw Object.assign(new Error("virtual deadline"), { code: "REQUEST_TIMEOUT" }); };
  const result = await adapter.runTurn({ threadId: "exact-thread", text: "fixture", attemptId: "attempt-one" });
  assert.equal(result.executionEnded, null);
  assert.equal(result.errorInfo.category, "timeout");
  await assert.rejects(adapter.runTurn({ threadId: "exact-thread", text: "repeat" }), /尚未确认/);
  adapter.client.ingestLine(JSON.stringify({ method: "turn/completed", params: { threadId: "wrong-thread", turn: { id: "exact-turn", status: "interrupted" } } }));
  assert.equal(adapter.executionUnconfirmed, true);
  adapter.client.ingestLine(JSON.stringify({ method: "turn/completed", params: { threadId: "exact-thread", turn: { id: "exact-turn", status: "interrupted" } } }));
  assert.equal(adapter.executionUnconfirmed, false);
  await adapter.close();
});

for (const delayed of [false, true]) test(`ACP ${delayed ? "late" : "direct"} explicit RPC rejection releases only its correlated prompt`, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const events = [];
  const adapter = new GrokAcpAdapter({ fake: true, command: "fixture-only", cwd: __dirname, onEvent: e => events.push(e) });
  await adapter.start();
  const pending = adapter.sessionPrompt({ sessionId: "s", text: "fixture", attemptId: "a" }, 100);
  const sent = JSON.parse(adapter.client.written.at(-1));
  if (delayed) { t.mock.timers.tick(100); await pending; assert.equal(adapter.promptInFlight, true); }
  adapter.client.ingestLine(JSON.stringify({ id: sent.id, error: { code: -32602, message: "bad params" } }));
  if (!delayed) assert.equal((await pending).executionEnded, true);
  else assert.equal(events.find(e => e.type === "native_terminal").outcome.executionEnded, true);
  assert.equal(adapter.promptInFlight, false);
  t.mock.timers.reset(); await adapter.close();
});

test("raw RPC diagnostics retain IDs without prompt, images, result payload or response headers", async () => {
  const events = [];
  const adapter = new CodexAppServerAdapter({ fake: true, command: "fixture-only", cwd: __dirname, onEvent: e => events.push(e) });
  await adapter.start();
  const pending = adapter.client.request("turn/start", { threadId: "t", input: [{ type: "text", text: "private-context" }, { type: "image", imageUrl: "data:private-image" }] });
  const sent = JSON.parse(adapter.client.written.at(-1));
  adapter.client.ingestLine(JSON.stringify({ id: sent.id, result: { turn: { id: "u", status: "inProgress", items: [{ text: "private-result" }] }, headers: { authorization: "private-header" } } }));
  const response = await pending;
  assert.equal(response.turn.items[0].text, "private-result");
  const logged = JSON.stringify(events.filter(e => ["rpc_in", "rpc_out"].includes(e.type)));
  for (const value of ["private-context", "private-image", "private-result", "private-header"]) assert.equal(logged.includes(value), false);
  assert.equal(events.find(e => e.type === "rpc_in").message.result.turn.id, "u");
  await adapter.close();
});

for (const rejection of [false, true]) test(`old delayed turn/start ${rejection ? "rejection" : "response"} cannot mutate a newer Codex attempt`, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const adapter = new CodexAppServerAdapter({ fake: true, command: "fixture-only", cwd: __dirname });
  await adapter.start();
  const first = adapter.runTurn({ threadId: "t", text: "first", attemptId: "old" });
  const rejectedFirst = assert.rejects(first, /timed out/);
  const oldRequest = JSON.parse(adapter.client.written.at(-1));
  t.mock.timers.tick(30000);
  await rejectedFirst;
  assert.equal(adapter.confirmExecutionEnded({ threadId: "t", turnId: "old-turn", attemptId: "foreign" }), false);
  assert.equal(adapter.confirmExecutionEnded({ threadId: "t", turnId: "old-turn", attemptId: "old" }), true);
  const next = adapter.runTurn({ threadId: "t", text: "next", attemptId: "new" });
  const nextRequest = JSON.parse(adapter.client.written.at(-1));
  adapter.client.ingestLine(JSON.stringify({ id: nextRequest.id, result: { turn: { id: "new-turn", status: "inProgress" } } }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(adapter.activeTurn.id, "new-turn");
  adapter.client.ingestLine(JSON.stringify({ id: oldRequest.id, ...(rejection
    ? { error: { code: -32602, message: "old rejection" } }
    : { result: { turn: { id: "old-turn", status: "completed" } } }) }));
  assert.equal(adapter.activeTurn.id, "new-turn");
  assert.equal(adapter.executionUnconfirmed, true);
  adapter.client.ingestLine(JSON.stringify({ method: "turn/started", params: { threadId: "t", turn: { id: "old-turn", status: "inProgress" } } }));
  adapter.client.ingestLine(JSON.stringify({ method: "turn/completed", params: { threadId: "t", turn: { id: "old-turn", status: "completed" } } }));
  assert.equal(adapter.activeTurn.id, "new-turn");
  assert.equal(adapter.executionUnconfirmed, true);
  adapter.client.ingestLine(JSON.stringify({ method: "turn/completed", params: { threadId: "t", turn: { id: "new-turn", status: "interrupted" } } }));
  assert.equal((await next).executionEnded, true);
  t.mock.timers.reset(); await adapter.close();
});
