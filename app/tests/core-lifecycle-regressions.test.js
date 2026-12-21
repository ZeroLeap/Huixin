"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const childProcess = require("node:child_process");
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  childProcess[name] = () => { throw Error("CORE_LIFECYCLE_FIXTURE_NO_REAL_PROCESS:" + name); };
}
globalThis.fetch = () => { throw Error("CORE_LIFECYCLE_FIXTURE_NO_EXTERNAL_FETCH"); };
const { createRelay } = require("../lib/relay");
const { createTaskScheduler, queueReason } = require("../lib/tasks");
const { emptyState, MAX_CONCURRENT_TASKS } = require("../lib/store");
const { tmpDir, waitUntil } = require("./helpers");
const { createMemoryVault } = require("../lib/model-sources");

function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
function fixture(t, options = {}) {
  const adapters = [];
  const cleanups = [];
  const dataDir = tmpDir("core-lifecycle");
  const home = path.join(dataDir, "empty-home"), vault = createMemoryVault();
  vault.get = async () => { throw Error("CORE_LIFECYCLE_FIXTURE_NO_CREDENTIAL_READ"); };
  const relay = createRelay({ dataDir, resolveEngines: () => [], stopReceiptTimeoutMs: 10,
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false }, libraryHome: home,
    skillRoots: [], mcpSources: [], integrationEnv: {}, modelSourceVault: vault,
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    harnessScanner: { subscribe: () => () => {}, peek: () => null, status: () => ({}), async close() {} },
    createCodex(opts) {
      const turn = deferred();
      const adapter = { async start() {}, async initialize() {},
        async threadStart() { return { thread: { id: "native-fixture" } }; },
        async runTurn() {
          opts.onEvent({ type: "notification", method: "turn/started", params: { threadId: "native-fixture", turn: { id: "active-turn" } } });
          adapter.started = true;
          return turn.promise;
        },
        async turnInterrupt(target) {
          assert.deepEqual(target, { threadId: "native-fixture", turnId: "active-turn" });
          adapter.interrupts = (adapter.interrupts || 0) + 1;
          if (options.stopGate) await options.stopGate.promise;
        },
        async close() { turn.resolve({ status: "interrupted", text: "", completed: { status: "interrupted" } }); },
        finish() { turn.resolve({ status: "interrupted", text: "", completed: { status: "interrupted" } }); },
      };
      adapters.push(adapter); return adapter;
    },
  });
  relay.patchSettings({ autoCollectArtifacts: false, maxConcurrentTasks: 4, maxConcurrentPerEngine: 4 });
  t.after(async () => { for (const adapter of adapters) adapter.finish();
    for (const cleanup of cleanups.slice().reverse()) await cleanup();
    await relay.close();
    const absolute = path.resolve(dataDir);
    assert.equal(path.dirname(absolute), path.resolve(require("node:os").tmpdir()));
    assert.match(path.basename(absolute), /^agent-relay-app-core-lifecycle-/);
    fs.rmSync(absolute, { recursive: true, force: true }); });
  const session = relay.createSession({ engine: "codex", project: path.join(dataDir, "project") });
  return { relay, session, adapters, beforeRelayClose: cleanup => cleanups.push(cleanup) };
}

test("direct stop during metadata preparation prevents adapter creation and future sends remain possible", async t => {
  const gate = deferred(); t.after(() => gate.resolve());
  const { relay, session, adapters } = fixture(t);
  let preparedSignal;
  relay.preparePiModelMetadata = async (_id, input, options) => { preparedSignal = options.signal; await gate.promise; return input; };
  const send = relay.send(session.id, "synthetic input");
  assert.equal(relay.getJob(session.id), null);
  const receipt = await relay.stop(session.id);
  assert.equal(receipt.requested, true);
  assert.equal(receipt.phase, "preparing");
  assert.equal(preparedSignal.aborted, true);
  await assert.rejects(relay.send(session.id, "overlap"), /准备请求/);
  gate.resolve();
  await assert.rejects(send, error => error.code === "PREPARATION_CANCELLED");
  assert.equal(adapters.length, 0);
  assert.equal(session.busy, false);
  assert.equal(session.stopState, null);
  assert.equal(session.messages.length, 0);
  relay.preparePiModelMetadata = async (_id, input) => input;
  const second = relay.send(session.id, "second attempt");
  await waitUntil(() => adapters[0]?.started);
  adapters[0].finish(); await second;
});

test("scheduler cancellation during preparation settles interrupted without starting a native turn", async t => {
  const gate = deferred(); t.after(() => gate.resolve());
  const { relay, session, adapters, beforeRelayClose } = fixture(t);
  const scheduler = createTaskScheduler(relay, { stopReceiptTimeoutMs: 10 });
  beforeRelayClose(() => scheduler.close());
  let preparing = false;
  relay.preparePiModelMetadata = async (_id, input) => { preparing = true; await gate.promise; return input; };
  const task = scheduler.enqueue({ sessionId: session.id, text: "synthetic", engine: "codex" });
  await waitUntil(() => preparing);
  const receipt = await scheduler.cancel(task.id);
  assert.equal(receipt.status, "stopping");
  gate.resolve();
  await waitUntil(() => scheduler.get(task.id).status === "interrupted");
  assert.equal(scheduler.get(task.id).executionEnded, true);
  assert.equal(adapters.length, 0);
});

test("stop and task cancel return bounded receipts while native interrupt stays pending", async t => {
  const stopGate = deferred();
  const { relay, session, adapters, beforeRelayClose } = fixture(t, { stopGate });
  const scheduler = createTaskScheduler(relay, { stopReceiptTimeoutMs: 10 });
  beforeRelayClose(() => scheduler.close());
  const task = scheduler.enqueue({ sessionId: session.id, text: "synthetic", engine: "codex" });
  await waitUntil(() => adapters[0]?.started);
  const receipt = await scheduler.cancel(task.id);
  assert.equal(receipt.status, "stopping");
  assert.equal(session.busy, true);
  assert.equal(session.stopState, "stopping");
  assert.ok(relay.getJob(session.id));
  await relay.stop(session.id);
  assert.equal(adapters[0].interrupts, 1, "duplicate stop never sends a second pending interrupt");
  stopGate.resolve(); adapters[0].finish();
  await waitUntil(() => scheduler.get(task.id).status === "interrupted");
});

const limits = { maxConcurrentTasks: 1, maxConcurrentPerEngine: 1 };
const input = { engine: "codex", executionMode: "read-only" };
function tree() { return { parent: { id: "parent", project: "C:/project" }, child: { id: "child", parentSessionId: "parent", project: "C:/project" } }; }
const parentJob = () => ({ sessionId: "parent", engine: "codex", executionMode: "project", project: "C:/project", sourceConnectionId: "source", accountConnectionId: "account" });

test("ancestry alone cannot bypass any slot, and stopped or unknown parents never yield", () => {
  const sessions = tree(); const job = parentJob();
  assert.equal(queueReason(input, "child", limits, [job], sessions).code, "global-limit");
  job.waitingForChildren = new Set(["child"]);
  assert.equal(queueReason(input, "child", limits, [job], sessions), null);
  for (const flag of ["stopRequested", "awaitingConfirmation"]) {
    job[flag] = true;
    assert.equal(queueReason(input, "child", limits, [job], sessions).code, "global-limit");
    delete job[flag];
  }
  sessions.parent.stopState = "unconfirmed";
  assert.equal(queueReason(input, "child", limits, [job], sessions).unconfirmedSessionId, "parent");
});

test("explicit parent wait never releases source/account quotas while allowing same-directory writes", () => {
  const sessions = tree(); const job = { ...parentJob(), waitingForChildren: new Set(["child"]) };
  assert.equal(queueReason({ ...input, sourceConnectionId: "source" }, "child", { ...limits, sourceConcurrencyLimits: { source: 1 } }, [job], sessions).code, "source-limit");
  assert.equal(queueReason({ ...input, accountConnectionId: "account" }, "child", { ...limits, accountConcurrencyLimits: { account: 1 } }, [job], sessions).code, "account-limit");
  assert.equal(queueReason({ ...input, executionMode: "project" }, "child", limits, [job], sessions), null);
});

test("capacity borrowing has a physical bound even with explicit waiting parents", () => {
  const sessions = tree();
  const jobs = Array.from({ length: MAX_CONCURRENT_TASKS }, (_, i) => ({ ...parentJob(), sessionId: i ? `other-${i}` : "parent", waitingForChildren: new Set(["child"]) }));
  const result = queueReason(input, "child", { maxConcurrentTasks: MAX_CONCURRENT_TASKS, maxConcurrentPerEngine: MAX_CONCURRENT_TASKS }, jobs, sessions);
  assert.equal(result.code, "global-limit"); assert.equal(result.limit, MAX_CONCURRENT_TASKS);
});

test("legacy explicit serial limits remain intact until a user adopts new limits", () => {
  const { normalizeSettings } = require("../lib/store");
  const settings = normalizeSettings({ maxConcurrentTasks: 1, maxConcurrentPerEngine: 1 });
  assert.equal(settings.maxConcurrentTasks, 1); assert.equal(settings.maxConcurrentPerEngine, 1);
  assert.equal(emptyState().settings.maxConcurrentTasks, 4);
});

function localJson(port, method, route, body) {
  const http = require("node:http");
  return new Promise((resolve, reject) => {
    const bytes = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({ hostname: "127.0.0.1", port, path: route, method,
      headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`,
        ...(bytes ? { "Content-Type": "application/json", "Content-Length": bytes.length } : {}) } }, res => {
      const chunks = []; res.on("data", c => chunks.push(c)); res.on("error", reject);
      res.on("end", () => { try { resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); } catch (err) { reject(err); } });
    });
    req.on("error", reject); req.setTimeout(1500, () => req.destroy(new Error("fixture HTTP timeout")));
    req.end(bytes);
  });
}

test("isolated HTTP preparation stop ACK and refreshed task state agree without native startup", async t => {
  const gate = deferred(); t.after(() => gate.resolve());
  const { relay, session, adapters, beforeRelayClose } = fixture(t);
  const { createAppServer } = require("../lib/http");
  const server = createAppServer({ relay, port: 0, publicDir: path.join(__dirname, "..", "public") });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  beforeRelayClose(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const port = server.address().port; assert.notEqual(port, 8787);
  let preparing = false;
  relay.preparePiModelMetadata = async (_id, input) => { preparing = true; await gate.promise; return input; };
  const task = relay.enqueueTask({ sessionId: session.id, text: "synthetic HTTP preparation", engine: "codex" });
  await waitUntil(() => preparing);
  const receipt = await localJson(port, "POST", `/api/tasks/${task.id}/cancel`, {});
  assert.equal(receipt.status, 200);
  assert.equal(receipt.json.status, "stopping");
  gate.resolve();
  await waitUntil(() => relay.getTask(task.id).status === "interrupted");
  const refreshed = await localJson(port, "GET", "/api/state");
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.json.tasks[task.id].status, "interrupted");
  assert.equal(refreshed.json.tasks[task.id].executionEnded, true);
  assert.equal(adapters.length, 0);
});
