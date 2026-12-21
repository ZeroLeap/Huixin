"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { CodexAppServerAdapter } = require("../adapters/codex-app-server");
const { assembleAgentText } = require("../lib/codex-events");

const scope = { threadId: "thread-final", turnId: "turn-final" };
const item = (id, text, phase, method = "item/completed", target = scope) => ({ method,
  params: { ...target, item: { id, type: "agentMessage", text, ...(phase === undefined ? {} : { phase }) } } });
const delta = (id, text, target = scope) => ({ method: "item/agentMessage/delta", params: { ...target, itemId: id, delta: text } });
const done = (status = "completed", items) => ({ method: "turn/completed", params: { threadId: scope.threadId,
  turn: { id: scope.turnId, status, ...(items ? { items } : {}), ...(status === "failed" ? { error: { message: "synthetic native failure" } } : {}) } } });

// Wire-level transport fixtures exercise the production adapter without spawning
// CLI/model processes or accessing any account, data directory or credentials.
async function run(t, events, terminal = done()) {
  const adapter = new CodexAppServerAdapter({ fake: true });
  await adapter.start();
  t.after(() => adapter.close());
  const pending = adapter.runTurn({ threadId: scope.threadId, text: "synthetic request", timeoutMs: 1000 });
  const request = JSON.parse(adapter.client.written.at(-1));
  adapter.client.ingestLine(JSON.stringify({ id: request.id, result: { turn: { id: scope.turnId, status: "inProgress" } } }));
  for (const event of [...events, ...(terminal ? [terminal] : [])]) adapter.client.ingestLine(JSON.stringify(event));
  if (!terminal) await adapter.close();
  return pending;
}

test("runTurn retains commentary for display but returns only the declared final answer", async t => {
  const events = [item("progress", "Checking now.", "commentary"), delta("answer", "{\"mh_review\":"),
    item("answer", '{"mh_review":{"verdict":"pass","summary":"synthetic","issues":[]}}', "final_answer")];
  const result = await run(t, events);
  assert.equal(result.text, events[2].params.item.text);
  assert.ok(result.displayText.includes("Checking now."));
  assert.equal(assembleAgentText(events, scope), result.displayText);
  assert.equal(result.answer.selection, "final_answer");
  assert.deepEqual(result.answer.itemIds, ["answer"]);
  assert.equal(result.failed, false);
});

test("phase is joined by item ID across interleaved deltas and reordered started/completed events", async t => {
  const result = await run(t, [item("answer", "", "final_answer", "item/started"),
    delta("progress", "working"), delta("answer", "outdated partial"), item("progress", "working", "commentary"),
    item("answer", "authoritative final", null), item("answer", "", null, "item/started")]);
  assert.equal(result.text, "authoritative final");
  assert.equal(result.answer.phaseKnown, true);
});

test("a final item remains selected when commentary/partial output completes after it", async t => {
  const result = await run(t, [item("answer", "terminal", "final_answer"), item("partial", "partial", "partial_answer"),
    item("progress", "late progress", "commentary")]);
  assert.equal(result.text, "terminal");
});

test("duplicate completion is idempotent and several final items select the last distinct terminal item", async t => {
  const result = await run(t, [item("first", "earlier final", "final_answer"), item("answer", "terminal", "final_answer"),
    item("answer", "terminal", "final_answer"), item("first", "earlier final", "final_answer")]);
  assert.equal(result.text, "terminal");
  assert.deepEqual(result.answer.itemIds, ["answer"]);
});

test("legacy phase absent or null retains compatibility while explicitly reporting phase unknown", async t => {
  const result = await run(t, [delta("legacy", "A"), delta("legacy", "B"), item("legacy", "AB", null),
    item("legacy-second", "C", undefined)]);
  assert.equal(result.text, "ABC");
  assert.equal(result.answer.selection, "legacy_phase_unknown");
  assert.equal(result.answer.phaseKnown, false);
  assert.equal(result.failed, false);
});

for (const phases of [["commentary"], ["partial_answer"], ["commentary", null], ["future_phase"]]) {
  test(`native completion without declared final does not promote ${JSON.stringify(phases)}`, async t => {
    const result = await run(t, phases.map((phase, index) => item(`item-${index}`, '{"mh_review":{"verdict":"pass"}}', phase)));
    assert.equal(result.text, "");
    assert.equal(result.failed, true);
    assert.equal(result.status, "completed", "native terminal status remains factual");
    assert.equal(result.answer.issue, "CODEX_FINAL_ANSWER_MISSING");
    assert.equal(result.answerError.code, "CODEX_FINAL_ANSWER_MISSING");
    assert.ok(result.displayText.length > 0);
  });
}

test("started final and partial deltas require a completed final item", async t => {
  const result = await run(t, [item("answer", "", "final_answer", "item/started"), delta("answer", "unfinished")]);
  assert.equal(result.text, "");
  assert.equal(result.answer.issue, "CODEX_FINAL_ANSWER_MISSING");
});

test("turn snapshot final items can supply a final without item notifications", async t => {
  const result = await run(t, [item("progress", "working", "commentary")], done("completed", [
    { id: "progress", type: "agentMessage", text: "working", phase: "commentary" },
    { id: "answer", type: "agentMessage", text: "snapshot final", phase: "final_answer" },
  ]));
  assert.equal(result.text, "snapshot final");
  assert.ok(result.displayText.includes("working"));
  assert.ok(result.displayText.includes("snapshot final"));
});

test("late started metadata still classifies an already completed phase-unknown item", async t => {
  const result = await run(t, [item("progress", "checking", "commentary"),
    item("answer", "terminal", null), item("answer", "", "final_answer", "item/started")]);
  assert.equal(result.text, "terminal");
  assert.equal(result.answer.selection, "final_answer");
});

test("contradictory duplicate completion fails explicitly without replacing the answer", async t => {
  const result = await run(t, [item("answer", "original", "final_answer"), item("answer", "changed", "final_answer")]);
  assert.equal(result.text, "");
  assert.equal(result.failed, true);
  assert.equal(result.answer.issue, "CODEX_FINAL_ANSWER_CONFLICT");
  assert.equal(result.answerError.code, "CODEX_FINAL_ANSWER_CONFLICT");
});

test("malformed phase-tagged item without ID cannot downgrade to legacy unknown", async t => {
  const result = await run(t, [{ method: "item/completed", params: { ...scope,
    item: { type: "agentMessage", text: "not a valid final", phase: "commentary" } } }]);
  assert.equal(result.text, "");
  assert.equal(result.answer.phaseKnown, true);
  assert.equal(result.answer.issue, "CODEX_FINAL_ANSWER_MISSING");
});

test("foreign, unscoped and post-terminal answers cannot replace this turn's final", async t => {
  const result = await run(t, [item("foreign", "wrong turn", "final_answer", "item/completed", { ...scope, turnId: "other" }),
    item("foreign-thread", "wrong thread", "final_answer", "item/completed", { ...scope, threadId: "other" }),
    item("unscoped", "missing thread", "final_answer", "item/completed", { turnId: scope.turnId }),
    item("answer", "correct", "final_answer"), done(), item("late", "too late", "final_answer"), done()]);
  assert.equal(result.text, "correct");
  assert.deepEqual(result.answer.itemIds, ["answer"]);
});

for (const status of ["interrupted", "failed"]) test(`missing final does not overwrite native ${status}`, async t => {
  const result = await run(t, [item("progress", "partial progress", "commentary")], done(status));
  assert.equal(result.status, status);
  assert.equal(result.completed.status, status);
  assert.equal(result.text, "");
  assert.equal(result.answerError, null);
  if (status === "failed") assert.equal(result.failed, true);
});

test("transport failure preserves display and wait error without promoting commentary", async t => {
  const result = await run(t, [item("progress", "before disconnect", "commentary")], null);
  assert.equal(result.completed, null);
  assert.equal(result.text, "");
  assert.match(result.displayText, /before disconnect/);
  assert.equal(result.failed, true);
  assert.match(result.waitError, /结果尚未确认/);
  assert.equal(result.answerError, null);
});
