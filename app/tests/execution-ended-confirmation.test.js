"use strict";

// "结束待核对" (stopState "unconfirmed") blocks a conversation until the engine
// reports the exact turn's end. Two situations never produce that report: the
// engine process is lost while the service keeps running, and a service
// restart. Both used to be permanent, and with the default limit of one
// running task they refused every other conversation too. These tests pin the
// explicit way out. Engines are synthetic; nothing is spawned and no model runs.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), http = require("node:http"), path = require("node:path");
const os = require("node:os"), childProcess = require("node:child_process");
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  childProcess[name] = () => { throw Error("EXECUTION_END_FIXTURE_NO_REAL_PROCESS:" + name); };
}
globalThis.fetch = () => { throw Error("EXECUTION_END_FIXTURE_NO_EXTERNAL_FETCH"); };
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { fileOf } = require("../lib/store");
const { CodexAppServerAdapter } = require("../../probes/adapters/codex-app-server");
const { tmpDir, waitUntil: rawWaitUntil, replyMethod } = require("./helpers");
const waitUntil = (fn, ms = 5000) => rawWaitUntil(fn, ms);
const { createMemoryVault } = require("../lib/model-sources");

function quiet(dataDir) {
  const home = path.join(dataDir, "empty-home"), vault = createMemoryVault();
  vault.get = async () => { throw Error("EXECUTION_END_FIXTURE_NO_CREDENTIAL_READ"); };
  return { artifactTimer: false, skillRoots: [], mcpSources: [], schedules: { timer: false }, projectMenu: { timer: false }, resolveEngines: () => [], integrationEnv: {},
    modelSourceVault: vault, libraryHome: home,
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    harnessScanner: { peek: () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), async close() {} } };
}
const owners = new WeakMap();
function fixtureOwner(t) {
  if (owners.has(t)) return owners.get(t);
  const owner = { instances: [], directories: new Set(), beforeClose: [] };
  owners.set(t, owner);
  t.after(async () => {
    for (const cleanup of owner.beforeClose.slice().reverse()) await cleanup();
    for (const { relay, adapters } of owner.instances.slice().reverse()) {
      // Assertions have already inspected unknown exits. The in-process fake
      // can now positively acknowledge cleanup without changing the snapshot.
      for (const adapter of adapters) { adapter.closeResult = undefined; adapter.end?.("interrupted"); }
      await relay.close();
    }
    for (const directory of owner.directories) {
      const absolute = path.resolve(directory);
      assert.equal(path.dirname(absolute), path.resolve(os.tmpdir()));
      assert.match(path.basename(absolute), /^agent-relay-app-execution-ended-/);
      fs.rmSync(absolute, { recursive: true, force: true });
    }
  });
  return owner;
}
function ownRelay(t, relay, dataDir, adapters) {
  const owner = fixtureOwner(t); owner.instances.push({ relay, adapters }); owner.directories.add(dataDir);
}
const conflict = (pattern) => (error) => error.statusCode === 409 && pattern.test(error.message);

// A relay whose Codex engine holds every turn until the test ends it.
function boot(t, options = {}) {
  const dataDir = options.dataDir || tmpDir("execution-ended");
  const adapters = [];
  const relay = createRelay({ ...quiet(dataDir), dataDir, createGrok: () => { throw new Error("NO_NATIVE_PROCESS"); },
    createCodex(factory) {
      const adapter = { resumed: [], turns: [], closes: 0, closeResult: undefined, interrupt: null,
        async start() {}, async initialize() {},
        async threadStart() { return { thread: { id: `native-${adapters.indexOf(adapter) + 1}` } }; },
        async threadResume(p) { adapter.resumed.push(p.threadId); return { thread: { id: p.threadId } }; },
        async close() { adapter.closes += 1; adapter.end("interrupted"); return adapter.closeResult; },
        async turnInterrupt(p) { if (adapter.interrupt) return adapter.interrupt(p); adapter.end("interrupted"); },
        runTurn(p) {
          const id = `turn-${adapter.turns.length + 1}`;
          factory.onEvent({ type: "notification", method: "turn/started", params: { threadId: p.threadId, turn: { id, status: "inProgress" } } });
          if (options.runTurn) return options.runTurn(p, id, factory.onEvent);
          return new Promise((resolve) => { adapter.turns.push({ id, threadId: p.threadId, resolve }); });
        },
        end(status = "completed") {
          for (const turn of adapter.turns.splice(0)) {
            factory.onEvent({ type: "notification", method: "turn/completed", params: { threadId: turn.threadId, turn: { id: turn.id, status } } });
            turn.resolve({ status, text: "synthetic reply", turnId: turn.id, completed: { id: turn.id, status }, executionEnded: true });
          }
        } };
      adapters.push(adapter);
      return adapter;
    } });
  relay.patchSettings({ autoCollectArtifacts: false });
  ownRelay(t, relay, dataDir, adapters);
  return { relay, dataDir, adapters };
}

// What a service that died mid-turn leaves on disk, loaded by a new service.
async function restartedMidTurn(t) {
  const first = boot(t);
  const project = path.join(first.dataDir, "project"), elsewhere = path.join(first.dataDir, "elsewhere");
  fs.mkdirSync(project); fs.mkdirSync(elsewhere);
  const session = first.relay.createSession({ engine: "codex", project, executionMode: "project" });
  const task = first.relay.enqueueTask({ sessionId: session.id, text: "synthetic long task" });
  await waitUntil(() => session.messages.at(-1)?.turnId);
  const dataDir = tmpDir("execution-ended-restart");
  fs.writeFileSync(fileOf(dataDir), JSON.stringify(first.relay.store.state));
  const next = boot(t, { dataDir });
  return { ...next, sessionId: session.id, taskId: task.id, elsewhere, nativeId: session.nativeId || session.nativeIds.codex };
}

test("after an abrupt restart the interrupted conversation settles cleanly and immediately accepts new messages and resume", async (t) => {
  const f = await restartedMidTurn(t);
  f.relay.patchSettings({ maxConcurrentTasks: 1, maxConcurrentPerEngine: 1 });
  const session = f.relay.getSession(f.sessionId);
  const reply = session.messages.at(-1);
  assert.equal(session.stopState, null);
  assert.equal(session.busy, false);
  assert.equal(reply.status, "interrupted");
  assert.equal(reply.executionEnded, true);
  assert.equal(reply.executionEndConfirmation.by, "restart");
  assert.equal(f.relay.getTask(f.taskId).status, "interrupted");
  assert.equal(f.relay.getTask(f.taskId).executionEnded, true);

  // Sending in this conversation starts immediately instead of sitting behind an unconfirmed lock.
  const followUp = f.relay.enqueueTask({ sessionId: session.id, text: "continue immediately" });
  await waitUntil(() => f.adapters.length === 1 && f.adapters[0].turns.length === 1);
  assert.equal(f.relay.getTask(followUp.id).status, "running");
  f.adapters[0].end();
  await waitUntil(() => f.relay.getTask(followUp.id).status === "completed");
});

test("resuming an interrupted task after an abrupt restart continues in the same native session without manual unlock", async (t) => {
  const f = await restartedMidTurn(t);
  const session = f.relay.getSession(f.sessionId);
  assert.deepEqual([session.stopState, session.stopError, session.busy], [null, null, false]);

  const other = f.relay.createSession({ engine: "codex", project: f.elsewhere });
  const unrelated = f.relay.send(other.id, "unrelated");
  await waitUntil(() => f.adapters[0]?.turns.length === 1);
  f.adapters[0].end(); await unrelated;
  assert.equal(other.messages.at(-1).status, "completed");

  const resumed = f.relay.resumeTask(f.taskId, {});
  await waitUntil(() => f.adapters[1]?.turns.length === 1);
  assert.deepEqual(f.adapters[1].resumed, [f.nativeId], "continues the same native conversation, not a new one");
  f.adapters[1].end();
  await waitUntil(() => f.relay.getTask(resumed.id).status === "completed");

  const dataDir = tmpDir("execution-ended-again");
  fs.writeFileSync(fileOf(dataDir), JSON.stringify(f.relay.store.state));
  assert.equal(boot(t, { dataDir }).relay.getSession(f.sessionId).stopState, null);
});

test("an engine process lost while the service keeps running: stop cannot help, confirming closes that process and releases", async (t) => {
  const THREAD = "thread-lost";
  const dataDir = tmpDir("execution-ended-lost");
  const holders = [];
  const relay = createRelay({ ...quiet(dataDir), dataDir, createGrok: () => { throw new Error("NO_NATIVE_PROCESS"); },
    createCodex: (options) => { const adapter = new CodexAppServerAdapter({ ...options, fake: true }); holders.push(adapter); return adapter; } });
  relay.patchSettings({ autoCollectArtifacts: false });
  ownRelay(t, relay, dataDir, holders);
  const session = relay.createSession({ project: dataDir, engine: "codex", executionMode: "read-only" });
  const open = async (index, start) => {
    await waitUntil(() => holders[index]?.client);
    const adapter = holders[index], answered = new Set();
    await replyMethod(adapter, "initialize", {}, answered);
    const request = await replyMethod(adapter, start, { thread: { id: THREAD } }, answered);
    await replyMethod(adapter, "turn/start", { turn: { id: `turn-${index}`, status: "inProgress" } }, answered);
    adapter.client.ingestLine(JSON.stringify({ method: "turn/started", params: { threadId: THREAD, turn: { id: `turn-${index}`, status: "inProgress" } } }));
    return { adapter, request };
  };
  const first = relay.send(session.id, "synthetic turn"); first.catch(() => {});
  const { adapter } = await open(0, "thread/start");
  await waitUntil(() => session.messages.at(-1)?.turnId);
  await adapter.client.close(); // the engine process is gone
  await first.catch(() => {});
  const reply = session.messages.at(-1);
  assert.deepEqual([session.busy, session.stopState, reply.status, reply.executionEnded], [true, "unconfirmed", "failed", null]);
  assert.match(reply.error, /连接已断开/);
  const stopped = await relay.stop(session.id);
  assert.equal(stopped.confirmed, false);
  assert.ok(stopped.error, "an interrupt cannot reach a process that is gone");
  assert.equal(session.stopState, "unconfirmed");

  const result = await relay.confirmExecutionEnded(session.id);
  assert.deepEqual([result.confirmed, result.by], [true, "runtime_closed"]);
  assert.equal(relay.getJob(session.id), null);
  assert.equal(relay.runtimes.has(session.id), false);
  assert.deepEqual([session.busy, session.stopState, reply.status, reply.executionEnded], [false, null, "failed", true]);
  assert.equal(reply.executionEndConfirmation.by, "runtime_closed");

  const second = relay.send(session.id, "continue");
  const next = await open(1, "thread/resume");
  assert.equal(next.request.params.threadId, THREAD, "the same native thread is resumed in a fresh process");
  next.adapter.client.ingestLine(JSON.stringify({ method: "item/completed", params: { threadId: THREAD, turnId: "turn-1", item: { id: "final", type: "agentMessage", phase: "final_answer", text: "Synthetic final result" } } }));
  next.adapter.client.ingestLine(JSON.stringify({ method: "turn/completed", params: { threadId: THREAD, turn: { id: "turn-1", status: "completed" } } }));
  await second;
  assert.equal(session.messages.at(-1).status, "completed");
});

test("quitting normally while a turn runs: the service closed that engine process itself, so the next start has nothing to confirm", async (t) => {
  const THREAD = "thread-quit";
  const dataDir = tmpDir("execution-ended-quit");
  const elsewhere = path.join(dataDir, "elsewhere"); fs.mkdirSync(elsewhere);
  const holders = [];
  const relay = createRelay({ ...quiet(dataDir), dataDir, createGrok: () => { throw new Error("NO_NATIVE_PROCESS"); },
    createCodex: (options) => { const adapter = new CodexAppServerAdapter({ ...options, fake: true }); holders.push(adapter); return adapter; } });
  relay.patchSettings({ autoCollectArtifacts: false });
  ownRelay(t, relay, dataDir, holders);
  const session = relay.createSession({ project: dataDir, engine: "codex", executionMode: "project" });
  const task = relay.enqueueTask({ sessionId: session.id, text: "synthetic long task" });
  await waitUntil(() => holders[0]?.client);
  const answered = new Set();
  await replyMethod(holders[0], "initialize", {}, answered);
  await replyMethod(holders[0], "thread/start", { thread: { id: THREAD } }, answered);
  await replyMethod(holders[0], "turn/start", { turn: { id: "turn-0", status: "inProgress" } }, answered);
  holders[0].client.ingestLine(JSON.stringify({ method: "turn/started", params: { threadId: THREAD, turn: { id: "turn-0", status: "inProgress" } } }));
  await waitUntil(() => session.messages.at(-1)?.turnId);
  await relay.close(); // Ctrl+C, closing the window, a tray "quit"

  const next = boot(t, { dataDir });
  const loaded = next.relay.getSession(session.id), reply = loaded.messages.at(-1);
  assert.deepEqual([loaded.busy, loaded.stopState, loaded.stopError], [false, null, null]);
  assert.deepEqual([reply.status, reply.executionEnded, reply.executionEndConfirmation.by], ["interrupted", true, "runtime_closed"]);
  assert.deepEqual([next.relay.getTask(task.id).status, next.relay.getTask(task.id).executionEnded], ["interrupted", true]);
  // Nothing is reserved: another conversation runs, and the interrupted task continues where it was.
  const other = next.relay.createSession({ engine: "codex", project: elsewhere });
  const unrelated = next.relay.send(other.id, "unrelated");
  await waitUntil(() => next.adapters[0]?.turns.length === 1);
  next.adapters[0].end();
  await unrelated;
  const child = next.relay.resumeTask(task.id, {});
  await waitUntil(() => next.adapters[1]?.turns.length === 1);
  assert.deepEqual(next.adapters[1].resumed, [THREAD]);
  next.adapters[1].end();
  await waitUntil(() => next.relay.getTask(child.id).status === "completed");
});

test("after restarting from an unverified close, the new service instance clears the stale lock cleanly", async (t) => {
  for (const closeResult of [{ closeRequested: true, exited: false, processExitConfirmed: false }, undefined]) {
    const first = boot(t, { runTurn: () => new Promise(() => {}) });
    const session = first.relay.createSession({ engine: "codex", project: path.join(first.dataDir, "p") });
    first.relay.send(session.id, "synthetic").catch(() => {});
    await waitUntil(() => session.messages.at(-1)?.turnId);
    first.adapters[0].closeResult = closeResult;
    await first.relay.close().catch(() => {});
    const snapshotDir = tmpDir("execution-ended-close-snapshot");
    fs.writeFileSync(fileOf(snapshotDir), JSON.stringify(first.relay.store.state));
    first.adapters[0].closeResult = undefined;
    await first.relay.close();
    const next = boot(t, { dataDir: snapshotDir });
    const loaded = next.relay.getSession(session.id);
    assert.equal(loaded.stopState, null, `close result ${JSON.stringify(closeResult)}`);
    assert.equal(loaded.messages.at(-1).executionEnded, true);
  }
});

test("the lock stays when the engine process's exit is not confirmed, and a turn still being awaited must be stopped first", async (t) => {
  const timeout = () => ({ failed: true, waitError: "synthetic deadline", executionEnded: null,
    errorInfo: { category: "timeout", httpStatus: null, retryable: null, retryAt: null, attempts: null, executionEnded: null } });
  const parked = boot(t, { runTurn: timeout });
  const session = parked.relay.createSession({ engine: "codex", project: path.join(parked.dataDir, "p") });
  await parked.relay.send(session.id, "synthetic");
  assert.equal(session.stopState, "unconfirmed");
  parked.adapters[0].closeResult = { closeRequested: true, exited: false, processExitConfirmed: false };
  await assert.rejects(parked.relay.confirmExecutionEnded(session.id), conflict(/没有得到确认/));
  assert.deepEqual([session.stopState, session.busy, Boolean(parked.relay.getJob(session.id))], ["unconfirmed", true, true]);
  assert.equal(session.messages.at(-1).executionEnded, null);
  // Once the process is really gone (the user ended it), the same action works.
  parked.adapters[0].closeResult = undefined;
  assert.equal((await parked.relay.confirmExecutionEnded(session.id)).by, "runtime_closed");
  assert.deepEqual([session.stopState, session.busy, parked.relay.getJob(session.id)], [null, false, null]);
  assert.equal(parked.adapters[0].closes, 2);

  const held = boot(t);
  const running = held.relay.createSession({ engine: "codex", project: path.join(held.dataDir, "p") });
  const sending = held.relay.send(running.id, "synthetic");
  await waitUntil(() => held.adapters[0]?.turns.length === 1);
  held.adapters[0].interrupt = async () => { throw new Error("synthetic interrupt failure"); };
  await held.relay.stop(running.id);
  assert.equal(running.stopState, "unconfirmed");
  await assert.rejects(held.relay.confirmExecutionEnded(running.id), conflict(/请先停止/));
  assert.equal(held.adapters[0].closes, 0, "a turn that is still running is never killed by a confirmation");
  held.adapters[0].interrupt = null;
  await held.relay.stop(running.id); await sending;
  assert.deepEqual([running.stopState, running.busy], [null, false]);
});

test("a team stopped mid-step by an abrupt restart pauses cleanly and resumes directly in the same native conversation", async (t) => {
  const first = boot(t);
  const project = path.join(first.dataDir, "project"); fs.mkdirSync(project);
  const parent = first.relay.createSession({ engine: "codex", project });
  const wf = first.relay.createWorkflow({ sessionId: parent.id, name: "接力", autoStart: true, steps: [
    { engine: "codex", role: "实现", text: "synthetic step one", executionMode: "read-only" },
    { engine: "codex", role: "复核", text: "synthetic step two", executionMode: "read-only" },
  ] });
  await waitUntil(() => first.adapters[0]?.turns.length === 1);
  const stepSession = first.relay.getWorkflow(wf.id).steps[0].sessionId || parent.id;
  const nativeId = first.relay.getJob(stepSession).nativeId;
  const dataDir = tmpDir("execution-ended-team");
  fs.writeFileSync(fileOf(dataDir), JSON.stringify(first.relay.store.state));
  const f = boot(t, { dataDir });

  assert.equal(f.relay.getWorkflow(wf.id).status, "paused");
  assert.equal(f.relay.getSession(stepSession).stopState, "unconfirmed");
  assert.equal(f.relay.getSession(stepSession).unverifiedRestartRecovery?.workflowTaskId, f.relay.getWorkflow(wf.id).steps[0].taskId);
  assert.equal(f.adapters.length, 0);
  assert.throws(() => f.relay.resumeWorkflow(wf.id), conflict(/尚未确认/));

  const confirmed = await f.relay.confirmExecutionEnded(stepSession);
  assert.equal(confirmed.confirmed, true);
  assert.equal(f.relay.getSession(stepSession).stopState, null);

  f.relay.resumeWorkflow(wf.id);
  await waitUntil(() => f.adapters[0]?.turns.length === 1);
  assert.deepEqual(f.adapters[0].resumed, [nativeId], "step one continues in its own native conversation");
  f.adapters[0].end();
  await waitUntil(() => f.relay.getWorkflow(wf.id).steps[1].status === "running");
  await waitUntil(() => f.adapters.reduce((n, adapter) => n + adapter.turns.length, 0) === 1);
  for (const adapter of f.adapters) adapter.end();
  await waitUntil(() => f.relay.getWorkflow(wf.id).status === "completed");
  assert.deepEqual(f.relay.getWorkflow(wf.id).steps.map(step => step.status), ["completed", "completed"]);
});

function post(port, route, body) {
  const payload = Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, method: "POST", path: route,
      headers: { Host: `127.0.0.1:${port}`, "Content-Type": "application/json", "Content-Length": payload.length } }, (res) => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") }));
    });
    req.on("error", reject);
    req.end(payload);
  });
}

test("POST /api/sessions/:id/execution-ended is the page's entry for live unconfirmed sessions and honours the optimistic message guard", async (t) => {
  const timeout = () => ({ failed: true, waitError: "synthetic deadline", executionEnded: null,
    errorInfo: { category: "timeout", httpStatus: null, retryable: null, retryAt: null, attempts: null, executionEnded: null } });
  const f = boot(t, { runTurn: timeout });
  const session = f.relay.createSession({ engine: "codex", project: path.join(f.dataDir, "p") });
  await f.relay.send(session.id, "synthetic");
  assert.equal(session.stopState, "unconfirmed");
  const server = createAppServer({ relay: f.relay, publicDir: path.join(__dirname, "..", "public"), port: 0 });
  fixtureOwner(t).beforeClose.push(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const route = `/api/sessions/${session.id}/execution-ended`;
  const stale = await post(port, route, { expectedAgentMessageId: "another-message" });
  assert.equal(stale.status, 409);
  assert.equal(session.stopState, "unconfirmed");
  const done = await post(port, route, { expectedAgentMessageId: session.messages.at(-1).id });
  assert.equal(done.status, 200);
  assert.deepEqual([done.json.confirmed, done.json.by], [true, "runtime_closed"]);
  assert.equal(session.stopState, null);
  assert.equal((await post(port, route, {})).status, 409);
});
