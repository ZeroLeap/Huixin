"use strict";

// Team members that work in their own conversations (parallel groups, Pi, two
// members on one engine) leave nothing in the conversation the team was started
// from. A follow-up there, or a second team run, used to be sent with no trace
// of what the team had been asked or had produced.
// Engines are synthetic; nothing is spawned and no model runs.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createRelay } = require("../lib/relay");
const { tmpDir, waitUntil: rawWaitUntil } = require("./helpers");
const waitUntil = (fn, ms = 5000) => rawWaitUntil(fn, ms);

const quiet = { artifactTimer: false, skillRoots: [], mcpSources: [], schedules: { timer: false }, projectMenu: { timer: false }, integrationEnv: {},
  resolveEngines: () => [{ id: "codex", name: "Codex", found: true, versionText: "t" }, { id: "grok", name: "Grok", found: true, versionText: "t" }],
  harnessScanner: { peek: () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), async close() {} } };

function boot(t, settings, failTurn = () => false) {
  const dataDir = tmpDir("team-results");
  const turns = []; // { engine, thread, text } in the order the engines received them
  let adapters = 0;
  const reply = (engine, text) => {
    turns.push({ engine, text });
    if (/MAKE_THIS_FAIL/.test(text.split("\n")[0]) || failTurn(text)) return null;
    return `RESULT_${turns.length}`;
  };
  const relay = createRelay({ ...quiet, dataDir,
    createCodex() {
      const id = ++adapters;
      return { async start() {}, async initialize() {}, async close() {}, async turnInterrupt() {},
        async threadStart() { return { thread: { id: `thr-${id}` } }; },
        async threadResume(p) { return { thread: { id: p.threadId } }; },
        async runTurn(p) {
          const text = reply("codex", p.text), turnId = `u${turns.length}`;
          if (text === null) return { status: "failed", completed: { id: turnId, status: "failed", error: { message: "boom" } }, text: "", turnId, executionEnded: true };
          return { status: "completed", completed: { id: turnId, status: "completed" }, text, turnId, executionEnded: true };
        } };
    },
    createGrok() {
      const id = ++adapters;
      return { async start() {}, async initialize() { return {}; }, async close() {}, async sessionCancel() {},
        async sessionNew() { return { sessionId: `acp-${id}` }; }, async sessionLoad() { return {}; },
        async sessionPrompt(p) { return { stopReason: "end_turn", text: reply("grok", p.text), executionEnded: true }; } };
    } });
  relay.patchSettings({ autoCollectArtifacts: false, ...(settings || {}) });
  t.after(() => relay.close().catch(() => {}));
  const project = path.join(dataDir, "proj"); fs.mkdirSync(project);
  const parent = relay.createSession({ project, engine: "codex" });
  const run = async (body) => {
    const wf = relay.createWorkflow({ sessionId: parent.id, autoStart: true, ...body });
    await waitUntil(() => ["completed", "paused"].includes(relay.getWorkflow(wf.id).status));
    return relay.getWorkflow(wf.id);
  };
  return { relay, parent, turns, run };
}

const count = (text, needle) => text.split(needle).length - 1;

async function replaceNativeThread(relay, parent) {
  await relay._closeRuntime(parent.id);
  const previousThread = parent.nativeIds.codex;
  parent.nativeIds.codex = null;
  parent.nativeId = null;
  return previousThread;
}
// Two members on one engine with different roles, plus a parallel pair: every step runs in its own conversation.
const TEAM = { name: "发布小组", goal: "GOAL_SHIP_THE_FEATURE", steps: [
  { role: "规划", engine: "codex", text: "PLAN" },
  { role: "实现", engine: "codex", text: "BUILD", group: "g" },
  { role: "核对", engine: "grok", text: "CHECK", group: "g" },
] };

test("a follow-up in the conversation the team was started from carries the team's task and every member's result, once", async (t) => {
  const { relay, parent, turns, run } = boot(t);
  const wf = await run(TEAM);
  assert.equal(wf.status, "completed");
  assert.equal(parent.messages.some(m => m.role === "agent"), false, "no member worked in the parent conversation");

  await relay.send(parent.id, "FOLLOW_UP_ONE");
  const first = turns.at(-1).text;
  assert.match(first, /GOAL_SHIP_THE_FEATURE/);
  for (const result of ["RESULT_1", "RESULT_2", "RESULT_3"]) assert.equal(count(first, result), 1, `${result} is delivered once`);
  assert.match(first, /团队「发布小组」第 1 步 · 规划 · codex/);
  assert.match(first, /团队「发布小组」第 3 步 · 核对 · grok/);
  assert.ok(first.indexOf("RESULT_1") < first.indexOf("RESULT_3") && first.indexOf("RESULT_3") < first.indexOf("FOLLOW_UP_ONE"), "in the order the work happened, before the new request");
  assert.equal(parent.messages.at(-1).contextTransfer.messageCount, 4, "the reply records what was carried over");

  await relay.send(parent.id, "FOLLOW_UP_TWO");
  const second = turns.at(-1).text;
  assert.doesNotMatch(second, /RESULT_[123]\b|GOAL_SHIP_THE_FEATURE/, "the same engine is not given the results again");

  // Another engine in the same conversation has not seen them yet.
  await relay.send(parent.id, "FOLLOW_UP_THREE", { engine: "grok" });
  const third = turns.at(-1);
  assert.equal(third.engine, "grok");
  assert.equal(count(third.text, "RESULT_1"), 1);
  assert.match(third.text, /GOAL_SHIP_THE_FEATURE/);
});

test("the next team run started from the same conversation knows what the previous team did; a team's own steps are not handed their team's results twice", async (t) => {
  const { turns, run } = boot(t);
  await run(TEAM);
  const before = turns.length;
  const next = await run({ name: "第二轮", goal: "GOAL_SECOND_ROUND", steps: [
    { role: "甲", engine: "codex", text: "SECOND_A" }, { role: "乙", engine: "codex", text: "SECOND_B" }] });
  assert.equal(next.status, "completed");
  const [a, b] = turns.slice(before).map(turn => turn.text);
  for (const result of ["RESULT_1", "RESULT_2", "RESULT_3"]) assert.equal(count(a, result), 1, `the first member of the next run sees ${result}`);
  assert.match(a, /GOAL_SHIP_THE_FEATURE/);
  // 乙 is handed 甲's reply by the step hand-over; the parent context must not repeat it.
  assert.equal(count(b, "RESULT_4"), 1);
  assert.equal(count(b, "RESULT_1"), 1);
});

test("a step that runs in the parent conversation is handed its predecessor once, by the step hand-over only", async (t) => {
  const { parent, turns, run } = boot(t);
  // codex twice with different roles → both in member conversations; grok once → runs in the parent.
  const wf = await run({ name: "接力", goal: "GOAL_RELAY", steps: [
    { role: "写", engine: "codex", text: "WRITE" }, { role: "查", engine: "grok", text: "REVIEW" }, { role: "改", engine: "codex", text: "FIX" }] });
  assert.equal(wf.status, "completed");
  assert.equal(parent.messages.filter(m => m.role === "agent").length, 1);
  assert.equal(count(turns[1].text, "RESULT_1"), 1);
  assert.doesNotMatch(turns[1].text, /团队「接力」/);
});

test("results that did not complete are not passed on, and nothing is passed on when sharing context between agents is off", async (t) => {
  const failed = boot(t);
  const wf = await failed.run({ name: "半途", goal: "GOAL_HALF", steps: [
    { role: "甲", engine: "codex", text: "FIRST" }, { role: "乙", engine: "codex", text: "MAKE_THIS_FAIL" }] });
  assert.equal(wf.status, "paused");
  await failed.relay.send(failed.parent.id, "FOLLOW_UP");
  const text = failed.turns.at(-1).text;
  assert.equal(count(text, "RESULT_1"), 1, "the member that finished is passed on");
  assert.doesNotMatch(text, /第 2 步/);

  const off = boot(t, { shareContext: false });
  await off.run(TEAM);
  await off.relay.send(off.parent.id, "FOLLOW_UP");
  assert.equal(off.turns.at(-1).text, "FOLLOW_UP");
});

test("a saved MH summary is delivered once per native recipient and again after replacement", async t => {
  const { relay, parent, turns } = boot(t, {}, text => text.endsWith("reject this turn"));
  await relay.send(parent.id, "original instruction");
  relay.compactContext(parent.id, { summary: "CHECKPOINT_FIRST" });
  await relay.send(parent.id, "reject this turn");
  assert.equal(parent.messages.at(-1).status, "failed");
  assert.match(turns.at(-1).text, /CHECKPOINT_FIRST/);
  await relay.send(parent.id, "after summary");
  assert.match(turns.at(-1).text, /CHECKPOINT_FIRST/);
  await relay.send(parent.id, "same native thread");
  assert.doesNotMatch(turns.at(-1).text, /CHECKPOINT_FIRST/);
  await relay.send(parent.id, "different engine", { engine: "grok" });
  assert.match(turns.at(-1).text, /CHECKPOINT_FIRST/);
  await relay.send(parent.id, "return to original engine", { engine: "codex" });
  assert.doesNotMatch(turns.at(-1).text, /CHECKPOINT_FIRST/);
  // The MH conversation survives replacement of the native thread.
  const previousThread = await replaceNativeThread(relay, parent);
  await relay.send(parent.id, "new native thread");
  assert.notEqual(parent.nativeIds.codex, previousThread);
  assert.match(turns.at(-1).text, /CHECKPOINT_FIRST/);
  relay.compactContext(parent.id, { summary: "CHECKPOINT_REVISED" });
  await relay.send(parent.id, "after revision");
  assert.match(turns.at(-1).text, /CHECKPOINT_REVISED/);
});

test("child results and goal follow the native recipient, not a legacy engine receipt or an unsuccessful turn", async t => {
  const { relay, parent, turns, run } = boot(t, {}, text => text.endsWith("REJECT_FOLLOW_UP"));
  const wf = await run(TEAM);
  const stored = relay.store.state.workflows[wf.id];
  stored.goalDeliveredTo = ["codex"];
  for (const step of stored.steps) step.resultDelivered = { taskId: step.taskId, engines: ["codex"] };
  await relay.send(parent.id, "REJECT_FOLLOW_UP");
  assert.equal(parent.messages.at(-1).status, "failed");
  await relay.send(parent.id, "successful follow-up");
  assert.match(turns.at(-1).text, /RESULT_1/);
  assert.match(turns.at(-1).text, /GOAL_SHIP_THE_FEATURE/);
  await relay.send(parent.id, "already in this thread");
  assert.doesNotMatch(turns.at(-1).text, /RESULT_[123]|GOAL_SHIP_THE_FEATURE/);
  const previousThread = await replaceNativeThread(relay, parent);
  await relay.send(parent.id, "continue in a new native thread");
  assert.notEqual(parent.nativeIds.codex, previousThread);
  assert.match(turns.at(-1).text, /RESULT_1/);
  assert.match(turns.at(-1).text, /GOAL_SHIP_THE_FEATURE/);
  await relay.send(parent.id, "also already in this new thread");
  assert.doesNotMatch(turns.at(-1).text, /RESULT_[123]|GOAL_SHIP_THE_FEATURE/);
});

test("large child results continue within budget and a deferred team goal is still delivered", async t => {
  const { relay, parent, turns, run } = boot(t, { contextMaxChars: 1024 });
  const wf = await run(TEAM);
  const last = wf.steps.at(-1);
  const task = relay.getTask(last.taskId);
  const result = relay.getSession(last.sessionId).messages.find(msg => msg.id === task.responseMessageId);
  const source = "🔖".repeat(1300) + "END_CHILD_RESULT";
  result.finalText = source;
  const chunks = [];
  let goalSeen = false;
  for (let i = 1; i <= 6; i++) {
    await relay.send(parent.id, "follow up " + i);
    const prompt = turns.at(-1).text;
    assert.ok(prompt.length <= 1024);
    const match = prompt.match(/\[团队「发布小组」第 3 步[^\n]*\]\n([^\n]+)/);
    if (match) chunks.push(match[1].replace(/…$/, ""));
    if (prompt.includes("GOAL_SHIP_THE_FEATURE")) goalSeen = true;
  }
  assert.equal(chunks.join(""), source);
  assert.equal(goalSeen, true);
});

test("a long MH summary continues from its last confirmed chunk within the context limit", async t => {
  const { relay, parent, turns } = boot(t, { contextMaxChars: 1024 });
  const summary = "🔖".repeat(1200) + "END_CHECKPOINT";
  await relay.send(parent.id, "original");
  relay.compactContext(parent.id, { summary });
  const chunks = [];
  for (let i = 1; i <= 3; i++) {
    await relay.send(parent.id, "next " + i);
    const prompt = turns.at(-1).text;
    assert.ok(prompt.length <= 1024);
    const match = prompt.match(/压缩摘要(?:（续）)?：\n([^\n]+)\n/);
    assert.ok(match, "this turn must deliver the next part of the summary");
    const chunk = match[1].replace(/…$/, "");
    assert.ok(chunk.isWellFormed());
    chunks.push(chunk);
  }
  assert.equal(chunks.join(""), summary);
  await relay.send(parent.id, "after all chunks");
  assert.doesNotMatch(turns.at(-1).text, /压缩摘要|END_CHECKPOINT/);
});
