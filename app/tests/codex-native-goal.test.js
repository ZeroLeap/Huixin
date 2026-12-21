"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs/promises");
const { createRelay } = require("../lib/relay");
const { CodexAppServerAdapter } = require("../../probes/adapters/codex-app-server");

test("Codex goal requires an explicit set and the same native thread in its response", async () => {
  const adapter = new CodexAppServerAdapter({});
  adapter.currentThreadId = "bound";
  const requests = [];
  let reply = { goal: null };
  adapter.client = { request: async (method, params) => { requests.push([method, params]); return reply; } };
  const command = (argument = "", nativeId = "bound") => adapter.executeCommand({ name: "goal", nativeId, argument });
  await assert.rejects(command("set", "other"), { code: "COMMAND_BINDING_CHANGED" });
  for (const invalid of ["a\0b", "a\rb", "a\x1bb", "x".repeat(4001)])
    await assert.rejects(command(invalid), { code: "COMMAND_INVALID" });
  assert.equal(requests.length, 0);
  assert.match((await command()).text, /尚未设置/);
  assert.deepEqual(requests.pop(), ["thread/goal/get", { threadId: "bound" }]);
  reply = { goal: { threadId: "bound", objective: "整理测试", status: "active" } };
  assert.match((await command("整理测试")).text, /进行中[\s\S]*整理测试/);
  assert.deepEqual(requests.pop(), ["thread/goal/set", { threadId: "bound", origin: "user", objective: "整理测试" }]);
  await assert.rejects(command("另一个目标"), { code: "COMMAND_UNCONFIRMED" });
  reply.goal.threadId = "foreign";
  await assert.rejects(command(), { code: "COMMAND_UNCONFIRMED" });
  reply = { goal: null };
  await assert.rejects(command("目标"), { code: "COMMAND_UNCONFIRMED" });
  reply = {};
  await assert.rejects(command(), { code: "COMMAND_UNCONFIRMED" });
});

test("Codex goal reads and mutations stay session-bound; absent or lost receipts do not strand the session", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-goal-test-"));
  let unsupported = false, dropped = false, current = null;
  const methods = [];
  const relay = createRelay({ dataDir: path.join(root, "data"), libraryHome: root, integrationEnv: {}, skillRoots: [], mcpSources: [],
    resolveEngines: () => [], nativeHistory: { home: root, roots: {} }, artifactTimer: false, projectMenu: { timer: false }, schedules: { timer: false },
    createCodex: () => {
      const adapter = new CodexAppServerAdapter({});
      adapter.start = async () => {};
      adapter.initialize = async () => ({});
      adapter.close = async () => ({ exited: true, processExitConfirmed: true });
      adapter.client = { closed: false, request: async (method, params) => {
        methods.push(method);
        if (method === "thread/resume") return { thread: { id: params.threadId } };
        assert.ok(["thread/goal/set", "thread/goal/get"].includes(method), method);
        if (unsupported) throw Object.assign(new Error("method missing"), { rpcError: { code: -32601 } });
        if (dropped) return {};
        if (method === "thread/goal/set") current = { threadId: params.threadId, objective: params.objective, status: "active" };
        return { goal: current };
      } };
      return adapter;
    }
  });
  t.after(async () => { await relay.close(); await fs.rm(root, { recursive: true, force: true }); });
  const session = relay.createSession({ engine: "codex", project: root });
  const catalog = () => relay.listNativeCommands({ engine: "codex", sessionId: session.id });
  const row = () => catalog().commands.find(c => c.name === "goal");
  const send = (argument, overrides) => relay.executeNativeCommand(session.id, { engine: "codex", command: "goal",
    expectedBinding: catalog().binding, expectedCatalogIdentity: catalog().identity, argument, ...overrides });
  assert.equal(row().enabled, false);
  await assert.rejects(send("do not run"), { code: "COMMAND_NATIVE_SESSION_REQUIRED" });
  session.nativeId = "fake-thread";
  session.nativeIds = { codex: session.nativeId };
  assert.equal(row().enabled, true);
  assert.equal(row().nativeRpc, true);
  assert.equal(row().draftArgument, "objective");
  assert.equal(row().advertised, undefined);
  await assert.rejects(send("guard", { expectedCatalogIdentity: "old" }), { code: "COMMAND_BINDING_CHANGED" });
  assert.deepEqual(methods, []);
  const objective = "验收目标\n\t保留项目结构\r\n/plan 是正文";
  await assert.rejects(send("first\rsecret"), { code: "COMMAND_INVALID" });
  assert.ok((await send(objective)).command.text.endsWith(objective));
  assert.ok((await send()).command.text.endsWith(objective));
  assert.equal(session.messages.at(-1).usage, null);
  assert.equal(session.messages.at(-1).deliveryState, "completed");
  assert.equal(session.nativeCompactSeq || 0, 0);
  assert.deepEqual(methods.filter(m => m !== "thread/resume"), ["thread/goal/set", "thread/goal/get"]);
  dropped = true;
  assert.equal((await send()).command.code, "COMMAND_UNCONFIRMED");
  assert.equal(session.busy, false);
  assert.equal(session.messages.at(-1).deliveryState, "unknown");
  dropped = false;
  unsupported = true;
  await assert.rejects(send(), { code: "COMMAND_UNSUPPORTED" });
  assert.equal(row().enabled, false);
  const previousCount = methods.length;
  await assert.rejects(send(), { code: "COMMAND_UNSUPPORTED" });
  assert.equal(methods.length, previousCount);
  const usage = () => relay.getUsage(new URLSearchParams({ sessionId: session.id }));
  assert.equal(usage().totalRequests, 0);
  assert.equal(usage().totals.unknownTurns, 0);
  const receipt = session.messages.at(-1);
  session.messages.push({ ...receipt, id: "acp-goal", kind: "native_workflow", engine: "antigravity", protocol: "acp", usage: null });
  session.messages.push({ ...receipt, id: "billed-goal", usage: { totalTokens: 3 } });
  assert.equal(usage().totals.unknownTurns, 1);
  assert.equal(usage().totals.totalTokens, 3);
});
