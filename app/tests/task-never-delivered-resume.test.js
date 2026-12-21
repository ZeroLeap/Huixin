"use strict";

// "续办" on a task whose request never reached the engine. Three shapes used to
// go wrong:
//   · the engine failed to start in a conversation that already had history:
//     the continuation sent "请从中断处继续完成上一任务" into a native session
//     that had never seen the request, so the request itself was lost;
//   · the engine failed to start on the first turn of a new conversation: the
//     continuation was refused for good ("缺少匹配的精确原生会话");
//   · the send was refused before an attempt existed: refused for good
//     ("原生执行是否结束尚未确认"), although nothing had run.
// Engines are synthetic; nothing is spawned and no model runs.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createRelay } = require("../lib/relay");
const { tmpDir, waitUntil } = require("./helpers");

const quiet = { artifactTimer: false, skillRoots: [], mcpSources: [], schedules: { timer: false }, projectMenu: { timer: false }, resolveEngines: () => [], integrationEnv: {},
  harnessScanner: { peek: () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), async close() {} } };
const CONTINUE = /从中断处继续/;

function boot(t) {
  const dataDir = tmpDir("never-delivered");
  const engine = { startFails: false, hold: null, prompts: [], resumed: [], started: 0 };
  const relay = createRelay({ ...quiet, dataDir, createGrok: () => { throw new Error("NO_NATIVE_PROCESS"); },
    createCodex() {
      return { async start() { if (engine.startFails) throw new Error("synthetic spawn failure"); }, async initialize() {},
        async threadStart() { engine.started += 1; return { thread: { id: `native-${engine.started}` } }; },
        async threadResume(p) { engine.resumed.push(p.threadId); return { thread: { id: p.threadId } }; },
        async close() {},
        async runTurn(p) {
          engine.prompts.push(p.input.map(part => part.text || "").join("\n"));
          const id = `turn-${engine.prompts.length}`;
          if (engine.hold) await engine.hold;
          return { status: "completed", text: "synthetic reply", turnId: id, completed: { id, status: "completed" }, executionEnded: true };
        } };
    } });
  relay.patchSettings({ autoCollectArtifacts: false });
  t.after(() => relay.close().catch(() => {}));
  const settled = async (id) => { await waitUntil(() => ["completed", "failed", "interrupted"].includes(relay.getTask(id).status)); return relay.getTask(id); };
  return { relay, dataDir, engine, settled };
}

test("the engine failed to start in a conversation with history: continuing delivers the request itself, once, in the same native session", async (t) => {
  const { relay, dataDir, engine, settled } = boot(t);
  const session = relay.createSession({ engine: "codex", project: dataDir });
  await settled(relay.enqueueTask({ sessionId: session.id, text: "FIRST_REQUEST" }).id);
  await relay._closeRuntime(session.id);
  engine.startFails = true;
  const lost = await settled(relay.enqueueTask({ sessionId: session.id, text: "SECOND_REQUEST_NEVER_DELIVERED" }).id);
  const reply = session.messages.at(-1);
  assert.deepEqual([lost.status, lost.executionEnded, reply.executionEnded, Boolean(reply.nativeRun), reply.turnId], ["failed", true, true, false, null]);
  assert.equal(engine.prompts.length, 1, "the second request never reached the engine");

  engine.startFails = false;
  const child = await settled(relay.resumeTask(lost.id, {}).id);
  assert.equal(child.status, "completed");
  assert.deepEqual(engine.resumed, ["native-1"]);
  const sent = engine.prompts.at(-1);
  assert.doesNotMatch(sent, CONTINUE, "there is nothing in the engine to continue from");
  assert.equal(sent.split("SECOND_REQUEST_NEVER_DELIVERED").length - 1, 1, "the request is delivered exactly once");
  assert.doesNotMatch(sent, /FIRST_REQUEST/);
  assert.equal(relay.getTask(lost.id).resumedBy, child.id);
});

test("the engine failed to start on the first turn of a new conversation: continuing is possible and sends the request", async (t) => {
  const { relay, dataDir, engine, settled } = boot(t);
  const session = relay.createSession({ engine: "codex", project: dataDir });
  engine.startFails = true;
  const lost = await settled(relay.enqueueTask({ sessionId: session.id, text: "ONLY_REQUEST" }).id);
  assert.deepEqual([lost.status, lost.executionEnded, lost.nativeId || null], ["failed", true, null]);
  engine.startFails = false;
  const child = await settled(relay.resumeTask(lost.id, {}).id);
  assert.equal(child.status, "completed");
  assert.equal(engine.prompts.length, 1);
  assert.match(engine.prompts[0], /ONLY_REQUEST/);
  assert.doesNotMatch(engine.prompts[0], CONTINUE);
});

test("a send refused before an attempt existed leaves nothing unknown: the task records that and can be continued", async (t) => {
  const { relay, dataDir, engine, settled } = boot(t);
  const session = relay.createSession({ engine: "codex", project: dataDir });
  let release; engine.hold = new Promise((resolve) => { release = resolve; });
  const first = relay.enqueueTask({ sessionId: session.id, text: "FIRST_REQUEST" });
  await waitUntil(() => engine.prompts.length === 1);
  const queued = relay.enqueueTask({ sessionId: session.id, text: "QUEUED_REQUEST" });
  await waitUntil(() => relay.getTask(queued.id).status === "queued");
  relay.noModelCalls = true; // the refusal: relay.send throws before creating an attempt
  engine.hold = null; release();
  await settled(first.id);
  const refused = await settled(queued.id);
  assert.deepEqual([refused.status, refused.executionEnded, relay.store.state.tasks[queued.id].dispatchRefused], ["failed", true, true]);
  assert.match(refused.error, /已禁用模型调用/);
  assert.equal(session.messages.some(m => m.taskId === queued.id), false, "no attempt was created");
  assert.deepEqual([session.busy, session.stopState], [false, null]);

  relay.noModelCalls = false;
  const child = await settled(relay.resumeTask(refused.id, {}).id);
  assert.equal(child.status, "completed");
  assert.match(engine.prompts.at(-1), /QUEUED_REQUEST/);
  assert.doesNotMatch(engine.prompts.at(-1), CONTINUE);
});

test("a turn that did reach the engine is still continued, not re-sent; and one whose end is unknown is still refused", async (t) => {
  const { relay, dataDir, engine, settled } = boot(t);
  const session = relay.createSession({ engine: "codex", project: dataDir });
  const done = await settled(relay.enqueueTask({ sessionId: session.id, text: "REACHED_REQUEST" }).id);
  const reply = session.messages.at(-1);
  // What an interrupted-but-ended turn looks like.
  Object.assign(reply, { status: "interrupted", executionEnded: true });
  Object.assign(relay.store.state.tasks[done.id], { status: "interrupted", executionEnded: true });
  const child = await settled(relay.resumeTask(done.id, {}).id);
  assert.equal(child.status, "completed");
  assert.match(engine.prompts.at(-1), CONTINUE);
  assert.doesNotMatch(engine.prompts.at(-1), /REACHED_REQUEST/);

  const unknown = session.messages.at(-1);
  Object.assign(unknown, { status: "failed", executionEnded: null });
  Object.assign(relay.store.state.tasks[child.id], { status: "failed", executionEnded: null });
  assert.throws(() => relay.resumeTask(child.id, {}), (error) => error.statusCode === 409 && /尚未确认/.test(error.message));
});

test("records from before execution end was tracked: the continuation follows the conversation's own lock instead of failing for ever", async (t) => {
  const { relay, dataDir, engine, settled } = boot(t);
  const session = relay.createSession({ engine: "codex", project: dataDir });
  const old = await settled(relay.enqueueTask({ sessionId: session.id, text: "OLD_REQUEST" }).id);
  const reply = session.messages.at(-1), task = relay.store.state.tasks[old.id];
  Object.assign(reply, { status: "interrupted" }); delete reply.executionEnded; delete reply.errorInfo;
  Object.assign(task, { status: "interrupted" }); delete task.executionEnded; delete task.errorInfo;

  session.stopState = "unconfirmed"; // a locked conversation is refused all the same
  assert.throws(() => relay.resumeTask(old.id, {}), (error) => error.statusCode === 409);
  session.stopState = null;
  const child = await settled(relay.resumeTask(old.id, {}).id);
  assert.equal(child.status, "completed");
  assert.deepEqual(engine.resumed, []);
  assert.match(engine.prompts.at(-1), CONTINUE);
});
