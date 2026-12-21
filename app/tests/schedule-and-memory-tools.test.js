"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");

const { RESOURCE_TOOLS, validateResourceArgs, createResourceTools } = require("../../probes/adapters/pi-resource-tools");
const { createSessionResourceTools, resourceCatalogHint } = require("../lib/mh-resource-tools");
const { ContextEvidenceProxy, runContextEvidenceStdio } = require("../lib/context-evidence-mcp");
const { createContextEvidenceHost } = require("../lib/context-evidence-host");
const { createAgentMemory } = require("../lib/agent-memory");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { GrokAcpAdapter } = require("../../probes/adapters/grok-acp");

function mkTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createTestRelay(t, extraOpts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-sch-mem-relay-"));
  const project = path.join(root, "project");
  fs.mkdirSync(project, { recursive: true });
  const nowMs = new Date(2026, 9, 12, 8, 0, 0, 0).getTime();
  const relay = createRelay({
    dataDir: path.join(root, "data"),
    libraryHome: root,
    noModelCalls: true,
    resolveEngines: () => [{ id: "codex", found: true }, { id: "grok", found: true }],
    artifactTimer: false,
    schedules: { timer: false, now: () => nowMs, osSync: false },
    projectMenu: { timer: false },
    integrationEnv: {},
    skillRoots: [],
    mcpSources: [],
    nativeHistory: { home: root, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    harnessScanner: { peek: () => [], status: () => ({}), subscribe: () => () => {}, async close() {} },
    ...extraOpts,
  });
  const cleanups = [];
  t.after(async () => {
    try {
      for (const fn of cleanups.reverse()) await fn();
      relay.jobs.clear();
      relay.runtimes.clear();
      await relay.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  return { root, project, relay, addCleanup: fn => cleanups.push(fn) };
}

function attachActiveTurn(relay, session, jobPatch = {}) {
  const adapter = {};
  const job = {
    protocol: "codex",
    engine: session.engine || "codex",
    agentMsgId: "agent-msg-1",
    executionMode: session.executionMode || "project",
    adapter,
    nativeId: "native-1",
    turnId: "turn-1",
    pendingApprovals: new Map(),
    ...jobPatch,
  };
  relay.jobs.set(session.id, job);
  relay.runtimes.set(session.id, { project: session.project, adapter, releasing: false });
  const tools = createSessionResourceTools(relay, session);
  return { job, tools };
}

test("validateResourceArgs validates huixin_schedule and huixin_memory strictly", () => {
  assert.ok(RESOURCE_TOOLS.some(t => t.name === "huixin_schedule"));
  assert.ok(RESOURCE_TOOLS.some(t => t.name === "huixin_memory"));

  assert.deepEqual(validateResourceArgs("huixin_schedule", { op: "list" }), { op: "list" });
  const created = validateResourceArgs("huixin_schedule", {
    op: "create",
    name: "每日 09:00 构建巡检",
    prompt: "检查最新构建日志并总结失败项",
    schedule: { kind: "daily", time: "09:00" },
    sessionMode: "new",
  });
  assert.equal(created.name, "每日 09:00 构建巡检");
  assert.deepEqual(validateResourceArgs("huixin_schedule", {
    op: "create",
    prompt: "每周汇总",
    schedule: { kind: "weekly", time: "18:30", days: [1, 3, 5] },
  }).schedule.days, [1, 3, 5]);
  assert.equal(validateResourceArgs("huixin_schedule", {
    op: "create",
    prompt: "定时巡检",
    schedule: { kind: "interval", everyMinutes: 30 },
  }).schedule.everyMinutes, 30);
  assert.equal(validateResourceArgs("huixin_schedule", { op: "toggle", id: "sch_1", enabled: false }).enabled, false);
  assert.equal(validateResourceArgs("huixin_schedule", { op: "update", id: "sch_1", schedule: { time: "10:15" } }).schedule.time, "10:15");
  assert.equal(validateResourceArgs("huixin_schedule", { op: "delete", id: "sch_1" }).id, "sch_1");
  assert.equal(validateResourceArgs("huixin_schedule", { op: "run", id: "sch_1" }).id, "sch_1");

  for (const bad of [
    {},
    { op: "unknown" },
    { op: "list", extra: 1 },
    { op: "create", prompt: "missing schedule" },
    { op: "create", schedule: { kind: "daily", time: "09:00" } },
    { op: "create", prompt: "x", schedule: { kind: "daily", time: "25:00" } },
    { op: "create", prompt: "x", schedule: { kind: "weekly", time: "09:00", days: [] } },
    { op: "create", prompt: "x", schedule: { kind: "weekly", time: "09:00", days: [7] } },
    { op: "create", prompt: "x", schedule: { kind: "interval", everyMinutes: 5 } },
    { op: "create", prompt: "x", schedule: { kind: "daily", time: "09:00", unknown: true } },
    { op: "create", prompt: "x", name: "a".repeat(81), schedule: { kind: "daily", time: "09:00" } },
    { op: "update", id: "sch_1" },
    { op: "update", name: "missing id" },
    { op: "toggle", id: "sch_1" },
    { op: "toggle", id: "sch_1", enabled: "yes" },
    { op: "delete" },
    { op: "run" },
    { op: "create", prompt: "x", executionMode: "admin", schedule: { kind: "daily", time: "09:00" } },
  ]) {
    assert.throws(() => validateResourceArgs("huixin_schedule", bad), { statusCode: 400, message: /彗心资源工具参数无效/ });
  }

  assert.deepEqual(validateResourceArgs("huixin_memory", { op: "list" }), { op: "list" });
  assert.deepEqual(validateResourceArgs("huixin_memory", { op: "remember", key: "包管理器", value: "统一使用 pnpm", scope: "project" }),
    { op: "remember", key: "包管理器", value: "统一使用 pnpm", scope: "project" });
  for (const bad of [
    {},
    { op: "delete" },
    { op: "list", unknown: true },
    { op: "remember", key: "only-key" },
    { op: "remember", value: "only-value" },
    { op: "remember", key: "k", value: "v", scope: "user" },
    { op: "remember", key: "k".repeat(49), value: "v" },
    { op: "remember", key: "k", value: "v".repeat(181) },
  ]) {
    assert.throws(() => validateResourceArgs("huixin_memory", bad), { statusCode: 400, message: /彗心资源工具参数无效/ });
  }
});

test("huixin_schedule supports read-only list, blocks read-only mutations, requires approval in project mode, and persists in full mode", async t => {
  const { relay, project } = createTestRelay(t);

  // Create one schedule with long prompt directly to test list clipping in read-only mode
  const longPrompt = "A".repeat(800);
  const seed = relay.createSchedule({
    name: "种子任务",
    project,
    prompt: longPrompt,
    schedule: { kind: "daily", time: "08:00" },
    target: { type: "agent", engine: "codex" },
  });

  // 1) Read-only session: list works, mutations 403
  const roSession = relay.createSession({ project, engine: "codex", executionMode: "read-only" });
  const ro = attachActiveTurn(relay, roSession, { executionMode: "read-only" });
  const listed = await ro.tools.call("huixin_schedule", { op: "list" });
  assert.equal(listed.count, 1);
  assert.equal(listed.schedules[0].id, seed.id);
  assert.equal(listed.schedules[0].prompt.length, 500);
  for (const args of [
    { op: "create", name: "测试", prompt: "hi", schedule: { kind: "daily", time: "09:00" } },
    { op: "update", id: seed.id, name: "新名字" },
    { op: "toggle", id: seed.id, enabled: false },
    { op: "run", id: seed.id },
    { op: "delete", id: seed.id },
  ]) {
    await assert.rejects(ro.tools.call("huixin_schedule", args), { statusCode: 403, message: /只读模式/ });
  }

  // 2) Project mode: requires 1 approval with name/time/op/prompt in reason; rejects declined & permissionRevision drift
  const projSession = relay.createSession({ project, engine: "codex", executionMode: "project" });
  const proj = attachActiveTurn(relay, projSession, { executionMode: "project" });
  let decision = "reject";
  const reasons = [];
  relay._waitApproval = async (_sid, _engine, req) => {
    reasons.push(req.params.reason);
    assert.deepEqual(req.decisions, ["allow_once", "reject"]);
    return decision;
  };
  await assert.rejects(proj.tools.call("huixin_schedule", {
    op: "create",
    name: "每日 09:30 日报",
    prompt: "生成今日工程进展摘要",
    schedule: { kind: "daily", time: "09:30" },
  }), { statusCode: 403 });
  assert.match(reasons[0], /每日 09:30 日报/);
  assert.match(reasons[0], /09:30/);
  assert.match(reasons[0], /create/);
  assert.match(reasons[0], /生成今日工程进展摘要/);
  assert.equal(relay.listSchedules().schedules.length, 1);

  // Permission revision change mid-approval rejects 409
  relay._waitApproval = async () => {
    projSession.permissionRevision = (projSession.permissionRevision || 0) + 1;
    return "allow_once";
  };
  await assert.rejects(proj.tools.call("huixin_schedule", {
    op: "toggle", id: seed.id, enabled: false,
  }), { statusCode: 409 });
  assert.equal(relay.getSchedule(seed.id).enabled, true);

  // Approved in project mode succeeds
  decision = "allow_once";
  relay._waitApproval = async (_sid, _engine, req) => { reasons.push(req.params.reason); return decision; };
  const createdInProj = await proj.tools.call("huixin_schedule", {
    op: "create",
    name: "项目定时检查",
    prompt: "检查依赖安全",
    schedule: { kind: "weekdays", time: "10:00" },
  });
  assert.equal(createdInProj.created, true);
  assert.equal(createdInProj.schedule.project, project);
  assert.equal(createdInProj.schedule.target.engine, "codex");
  assert.equal(createdInProj.schedule.target.executionMode, "project");

  // 3) Full mode: executes create/update/toggle/run/delete directly without approval
  const fullSession = relay.createSession({ project, engine: "codex", executionMode: "full", model: "gpt-5", effort: "high" });
  const full = attachActiveTurn(relay, fullSession, { executionMode: "full", engine: "codex" });
  relay._waitApproval = () => assert.fail("full mode must not request redundant schedule approval");

  const fullCreated = await full.tools.call("huixin_schedule", {
    op: "create",
    name: "全权限定时巡检",
    prompt: "扫描测试健康度",
    schedule: { kind: "interval", everyMinutes: 30 },
    sessionMode: "reuse",
  });
  assert.equal(fullCreated.created, true);
  assert.equal(fullCreated.schedule.sessionMode, "reuse");
  assert.equal(fullCreated.schedule.target.model, "gpt-5");
  assert.equal(fullCreated.schedule.target.effort, "high");
  assert.equal(fullCreated.schedule.target.executionMode, "full");
  const newId = fullCreated.schedule.id;

  const updated = await full.tools.call("huixin_schedule", {
    op: "update",
    id: newId,
    name: "巡检已更新",
    schedule: { kind: "daily", time: "11:15" },
    model: "gpt-5.1",
  });
  assert.equal(updated.updated, true);
  assert.equal(updated.schedule.name, "巡检已更新");
  assert.equal(updated.schedule.schedule.time, "11:15");
  assert.equal(updated.schedule.target.model, "gpt-5.1");

  const toggled = await full.tools.call("huixin_schedule", { op: "toggle", id: newId, enabled: false });
  assert.equal(toggled.updated, true);
  assert.equal(toggled.schedule.enabled, false);

  const triggered = await full.tools.call("huixin_schedule", { op: "run", id: newId });
  assert.equal(triggered.triggered, true);
  assert.equal(triggered.id, newId);
  assert.equal(triggered.run.trigger, "manual");
  assert.equal(triggered.run.status, "skipped"); // noModelCalls: true

  const deleted = await full.tools.call("huixin_schedule", { op: "delete", id: newId });
  assert.deepEqual(deleted, { deleted: true, id: newId });
  assert.ok(!relay.listSchedules().schedules.some(s => s.id === newId));
});

test("huixin_schedule supports teamId target and 501 when scheduler is unavailable", async t => {
  const { relay, project } = createTestRelay(t);
  relay.patchSettings({
    teams: [{
      id: "team-qa",
      name: "质量保障团队",
      steps: [{ name: "核对", engine: "codex", prompt: "{{goal}}" }],
    }],
  });
  const session = relay.createSession({ project, engine: "codex", executionMode: "full" });
  const { tools } = attachActiveTurn(relay, session, { executionMode: "full" });
  const res = await tools.call("huixin_schedule", {
    op: "create",
    name: "团队每日巡检",
    prompt: "运行完整验收",
    schedule: { kind: "daily", time: "07:30" },
    teamId: "team-qa",
  });
  assert.equal(res.created, true);
  assert.deepEqual(res.schedule.target, { type: "team", teamId: "team-qa" });

  // Detached scheduler returns 501
  const fakeSession = { id: "s1", project, executionMode: "full" };
  const fakeAdapter = {};
  const fakeJob = { protocol: "codex", engine: "codex", executionMode: "full", adapter: fakeAdapter };
  const bareTools = createSessionResourceTools({
    getSession: () => fakeSession,
    getJob: () => fakeJob,
    runtimes: new Map([["s1", { project, adapter: fakeAdapter }]]),
  }, fakeSession);
  await assert.rejects(bareTools.call("huixin_schedule", { op: "list" }), { statusCode: 501 });
  await assert.rejects(bareTools.call("huixin_memory", { op: "list" }), { statusCode: 501 });
});

test("huixin_memory reads approved memories, submits L1 pending proposals without auto-approving, rejects secrets, and works over MCP stdio", async t => {
  const { relay, project, root, addCleanup } = createTestRelay(t);
  const session = relay.createSession({ project, engine: "codex", executionMode: "read-only" });
  const { tools, job } = attachActiveTurn(relay, session, { executionMode: "read-only", engine: "codex" });

  // Initial list works in read-only mode
  assert.deepEqual(await tools.call("huixin_memory", { op: "list" }), { approved: [], pendingCount: 0 });

  // Rejects secrets
  await assert.rejects(tools.call("huixin_memory", { op: "remember", key: "API Token", value: "ghp_secret1234567890" }), { statusCode: 400 });
  await assert.rejects(tools.call("huixin_memory", { op: "remember", key: "密码", value: "hunter2" }), { statusCode: 400 });

  // Valid remember writes L1 pending only, never auto-approves
  const saved = await tools.call("huixin_memory", { op: "remember", key: "测试框架", value: "优先使用 node:test" });
  assert.equal(saved.saved, true);
  assert.equal(saved.status, "pending");
  assert.match(saved.note, /L1 待审核/);

  const beforeApprove = await tools.call("huixin_memory", { op: "list" });
  assert.deepEqual(beforeApprove.approved, []);
  assert.equal(beforeApprove.pendingCount, 1);

  // Reopening agentMemory from disk accepts source.kind === "agent"
  const reopened = createAgentMemory({ dataDir: path.join(root, "data") });
  const view = await reopened.dispatch("GET", "/api/memory/facts");
  assert.equal(view.layers.L1.length, 1);
  assert.equal(view.layers.L1[0].pending.source.kind, "agent");
  assert.equal(view.layers.L1[0].pending.source.sessionId, session.id);
  assert.equal(view.layers.L1[0].pending.source.engine, "codex");
  assert.equal(view.layers.L0.length, 1);

  // Approve via API and confirm huixin_memory list reflects approved entry
  await relay.agentMemory.dispatch("POST", "/api/memory/facts/approve", { id: saved.id, expectedRevision: saved.revision });
  const afterApprove = await tools.call("huixin_memory", { op: "list" });
  assert.equal(afterApprove.pendingCount, 0);
  assert.deepEqual(afterApprove.approved, [{ key: "测试框架", value: "优先使用 node:test" }]);

  // Also test Pi tool wrapper & MCP stdio transport advertising and executing huixin_schedule + huixin_memory
  const host = createContextEvidenceHost({
    getSession: () => session,
    readEvidence() {},
    resourceToolsForSession: owner => createSessionResourceTools(relay, owner),
  });
  addCleanup(() => host.close());
  const handle = host.forSession(session.id);
  job.contextEvidenceHandle = handle;
  const piTools = Object.fromEntries(createResourceTools(handle.resourceTools).map(tool => [tool.name, tool]));
  assert.equal((await piTools.huixin_memory.execute("call-1", { op: "list" })).details.approved[0].key, "测试框架");

  const desc = (await handle.integration()).codex;
  const proxy = new ContextEvidenceProxy({
    url: desc.env.MH_CONTEXT_EVIDENCE_BRIDGE_URL,
    token: desc.env.MH_CONTEXT_EVIDENCE_BRIDGE_TOKEN,
  });
  const input = new PassThrough(), output = new PassThrough();
  let received = "";
  output.on("data", chunk => { received += chunk; });
  const server = runContextEvidenceStdio({ input, output, client: proxy });
  addCleanup(async () => { await server.close(); });
  async function rpc(id, method, params) {
    input.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    await server.drained();
    return JSON.parse(received.trim().split("\n").at(-1)).result;
  }
  const init = await rpc(1, "initialize", {});
  assert.match(init.instructions, /huixin_schedule/);
  assert.match(init.instructions, /huixin_memory/);
  const toolList = (await rpc(2, "tools/list", {})).tools;
  assert.ok(toolList.some(item => item.name === "huixin_schedule"));
  assert.ok(toolList.some(item => item.name === "huixin_memory"));
  const memCall = await rpc(3, "tools/call", { name: "huixin_memory", arguments: { op: "list" } });
  assert.equal(memCall.isError, false);
  assert.equal(memCall.structuredContent.approved[0].value, "优先使用 node:test");
  const schCall = await rpc(4, "tools/call", { name: "huixin_schedule", arguments: { op: "list" } });
  assert.equal(schCall.isError, false);
  assert.equal(schCall.structuredContent.count, 0);
});

test("resourceCatalogHint advertises huixin_schedule & huixin_memory for non-Pi protocols while preserving pi-sdk and acp invariants", () => {
  const project = path.resolve("synthetic-hint-project");
  const baseRelay = {
    listProjects: () => ({ projects: [{ id: "p", path: project }] }),
    getCapabilityCatalog: () => ({ status: "cold", skills: [] }),
    listSchedules: () => ({ schedules: [] }),
    agentMemory: { recall: async () => [] },
  };
  const active = { contextEvidenceConfigured: true, contextEvidenceHandle: { resourceTools: {} } };

  const codexHint = resourceCatalogHint(baseRelay, { project }, { ...active, protocol: "codex" });
  assert.match(codexHint, /huixin_schedule/);
  assert.match(codexHint, /huixin_memory/);

  const acpHint = resourceCatalogHint(baseRelay, { project }, { ...active, protocol: "acp" });
  assert.match(acpHint, /huixin_schedule/);
  assert.match(acpHint, /huixin_memory/);
  assert.doesNotMatch(acpHint, /mcp__mh_context_evidence__/);

  assert.equal(resourceCatalogHint(baseRelay, { project }, { ...active, protocol: "pi-sdk" }), "");
  assert.equal(resourceCatalogHint(baseRelay, { project }, { ...active, protocol: "codex", contextEvidenceConfigured: false }), "");
});

test("Active Memory captures human groupLane turns (initial & broadcast), deduplicates broadcasts, and skips handoffs/managed/workflow sessions", async t => {
  const dataDir = mkTempDir(t, "mh-group-mem-");
  const project = path.join(dataDir, "repo");
  const memory = createAgentMemory({ dataDir });

  // 1) Initial human turn on groupLane
  const laneA = { id: "lane-a", parentSessionId: "group-1", groupLane: { parentSessionId: "group-1", memberId: "m1" }, project };
  await memory.observeTurn(
    laneA,
    { id: "lu1", role: "user", text: "以后都不要自动 push 代码", createdAt: "2026-10-12T08:00:00.000Z", groupTurn: { kind: "initial", triggerUserMessageId: "mu-1" } },
    { role: "agent", engine: "codex", status: "completed", deliveryState: "completed", groupTurn: { kind: "initial", triggerUserMessageId: "mu-1" } }
  );

  // 2) Parallel broadcast on 2 groupLanes (user.kind === "group_turn" with broadcast + triggerUserMessageId)
  const laneB = { id: "lane-b", parentSessionId: "group-1", groupLane: { parentSessionId: "group-1", memberId: "m2" }, project };
  await memory.observeTurn(
    laneA,
    { id: "lu2a", role: "user", kind: "group_turn", text: "本项目统一用 pnpm 管理依赖", createdAt: "2026-10-12T08:05:00.000Z", groupTurn: { kind: "broadcast", triggerUserMessageId: "mu-2" } },
    { role: "agent", engine: "codex", status: "completed", deliveryState: "completed", groupTurn: { kind: "broadcast", triggerUserMessageId: "mu-2" } }
  );
  await memory.observeTurn(
    laneB,
    { id: "lu2b", role: "user", kind: "group_turn", text: "本项目统一用 pnpm 管理依赖", createdAt: "2026-10-12T08:05:00.050Z", groupTurn: { kind: "broadcast", triggerUserMessageId: "mu-2" } },
    { role: "agent", engine: "claude", status: "completed", deliveryState: "completed", groupTurn: { kind: "broadcast", triggerUserMessageId: "mu-2" } }
  );

  // 3) Must skip: handoff, auto_mention, managedOrigin, workflowId, non-groupLane parentSessionId
  await memory.observeTurn(
    laneB,
    { id: "lu3", role: "user", kind: "group_turn", text: "我的编辑器是 Nano", createdAt: "2026-10-12T08:06:00.000Z", groupTurn: { kind: "handoff", triggerUserMessageId: "mu-2" } },
    { role: "agent", engine: "claude", status: "completed", deliveryState: "completed", groupTurn: { kind: "handoff", triggerUserMessageId: "mu-2" } }
  );
  await memory.observeTurn(
    laneB,
    { id: "lu4", role: "user", text: "我的时区是 UTC+9", createdAt: "2026-10-12T08:07:00.000Z" },
    { role: "agent", engine: "claude", status: "completed", deliveryState: "completed", groupTurn: { kind: "auto_mention" } }
  );
  await memory.observeTurn(
    { id: "child-1", parentSessionId: "group-1", project },
    { id: "cu1", role: "user", text: "我的称呼是子会话", createdAt: "2026-10-12T08:08:00.000Z" },
    { role: "agent", engine: "codex", status: "completed", deliveryState: "completed" }
  );
  await memory.observeTurn(
    { id: "sub-1", managedOrigin: { parentSessionId: "s1" }, project },
    { id: "su1", role: "user", text: "我的称呼是托管代理", createdAt: "2026-10-12T08:09:00.000Z" },
    { role: "agent", engine: "codex", status: "completed", deliveryState: "completed" }
  );
  await memory.observeTurn(
    { id: "wf-1", workflowId: "w1", project },
    { id: "wu1", role: "user", text: "我的称呼是工作流", createdAt: "2026-10-12T08:10:00.000Z" },
    { role: "agent", engine: "codex", status: "completed", deliveryState: "completed" }
  );

  const view = await memory.dispatch("GET", "/api/memory/facts");
  assert.equal(view.layers.L1.length, 2);
  assert.equal(view.layers.L0.length, 2);
  assert.ok(view.layers.L0.every(ev => ev.sessionId === "group-1"));
  assert.deepEqual(view.layers.L0.map(ev => ev.messageId).sort(), ["mu-1", "mu-2"]);
  const rule = view.layers.L1.find(r => r.key === "协作规则");
  const projConv = view.layers.L1.find(r => r.key === "项目约定");
  assert.ok(rule && rule.scope === "");
  assert.ok(projConv && projConv.scope !== "");
});

test("Active Memory extracts natural Chinese & English preferences while rejecting noise, questions, ephemeral asks and secrets", async t => {
  const dataDir = mkTempDir(t, "mh-natural-mem-");
  const project = path.join(dataDir, "app-repo");
  const memory = createAgentMemory({ dataDir });
  let seq = 0;
  const say = (text, proj = project) => {
    const n = ++seq;
    return memory.observeTurn(
      { id: "s" + n, project: proj },
      { id: "u" + n, role: "user", text, createdAt: new Date(1_700_000_000_000 + n * 1000).toISOString() },
      { role: "agent", engine: "claude", status: "completed", deliveryState: "completed" }
    );
  };

  // Noise / questions / ephemeral / secrets must write ZERO files
  for (const noise of [
    "今天下雨",
    "为什么以后都用中文回复",
    "我习惯用 Vim 吗",
    "平时默认先给结论呢",
    "记住刚才这次报错的原因",
    "我现在更喜欢看这张图",
    "帮我记住这条截图里的内容",
    "我希望你帮我改一下这个文件",
    "请记住密码是 supersecret123",
    "Remember my api_key is sk-1234567890",
    "> 以后都不要自动提交",
    "```md\n本项目使用 TypeScript\n```",
  ]) {
    await say(noise);
  }
  assert.equal((await memory.dispatch("GET", "/api/memory/facts")).revision, 0);
  assert.deepEqual(fs.readdirSync(dataDir), []);

  // Natural Chinese & English durable statements
  await say("请记住：回复尽量先给结论再展开细节");
  await say("帮我记住这个项目发版前必须运行全量单测");
  await say("以后都不要在提交信息里加 emoji");
  await say("平时默认优先用本仓库现有脚本");
  await say("我不喜欢过度封装和冗余注释");
  await say("我希望你以后先给修改计划再动手");
  await say("本项目禁止修改锁文件");
  await say("Please remember that I prefer concise TypeScript examples");

  const view = await memory.dispatch("GET", "/api/memory/facts");
  assert.equal(view.layers.L1.length, 8);
  assert.ok(view.layers.L1.some(r => r.key === "用户约定" && r.scope === "" && /先给结论/.test(r.value)));
  assert.ok(view.layers.L1.some(r => r.key === "项目约定" && r.scope !== "" && /全量单测/.test(r.value)));
  assert.ok(view.layers.L1.some(r => r.key === "协作规则" && r.scope === "" && /emoji/.test(r.value)));
  assert.ok(view.layers.L1.some(r => r.key === "协作规则" && r.scope !== "" && /本仓库现有脚本/.test(r.value)));
  assert.ok(view.layers.L1.some(r => r.key === "习惯" && /不喜欢过度封装/.test(r.value)));
  assert.ok(view.layers.L1.some(r => r.key === "习惯" && /先给修改计划/.test(r.value)));
  assert.ok(view.layers.L1.some(r => r.key === "项目约定" && r.scope !== "" && /禁止修改锁文件/.test(r.value)));
  assert.ok(view.layers.L1.some(r => r.key === "用户约定" && r.value === "I prefer concise TypeScript examples"));
});

test("POST /api/memory/facts/scan & approve-all work over workbench HTTP, respect watermarks, and emit memory_updated SSE", async t => {
  const { relay, project, addCleanup } = createTestRelay(t);
  const server = createAppServer({ relay, publicDir: project, port: 0, noModelCalls: true });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  addCleanup(async () => {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });
  const port = server.address().port;
  const req = (method, route, data) => new Promise((resolve, reject) => {
    const body = data === undefined ? undefined : Buffer.from(JSON.stringify(data));
    const headers = { origin: `http://127.0.0.1:${port}` };
    if (body) Object.assign(headers, { "content-type": "application/json", "content-length": body.length });
    const r = http.request({ hostname: "127.0.0.1", port, path: route, method, headers }, res => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode, json: text ? JSON.parse(text) : null });
      });
    });
    r.on("error", reject);
    r.end(body);
  });

  // Subscribe to global SSE to verify memory_updated events
  const events = [];
  const subSession = relay.createSession({ project, engine: "codex" });
  const off = relay.subscribe(subSession.id, { write(frame) { events.push(frame); } });
  addCleanup(off);

  // Seed historical sessions (normal 1:1, group parent + 2 parallel lanes, plus skipped sessions)
  const s1 = relay.createSession({ project, engine: "codex" });
  s1.messages = [
    { id: "u1", role: "user", text: "请记住：代码评审优先指出安全风险", createdAt: "2026-10-01T08:00:00.000Z" },
    { id: "a1", role: "agent", engine: "codex", status: "completed", deliveryState: "completed" },
    { id: "u-failed", role: "user", text: "我的编辑器是 AbandonedEditor", createdAt: "2026-10-01T08:01:00.000Z" },
    { id: "a-failed", role: "agent", engine: "codex", status: "failed", deliveryState: "confirmed_ended" },
  ];
  const group = relay.createSession({ project, engine: "codex" });
  const lane1 = relay.createSession({ project, engine: "codex", parentSessionId: group.id });
  const lane2 = relay.createSession({ project, engine: "grok", parentSessionId: group.id });
  group.groupLanes = { m1: lane1.id, m2: lane2.id };
  lane1.groupLane = { parentSessionId: group.id, memberId: "m1" };
  lane2.groupLane = { parentSessionId: group.id, memberId: "m2" };
  group.messages = [
    { id: "g-u1", role: "user", text: "本项目统一用 pnpm 跑脚本", createdAt: "2026-10-02T09:00:00.000Z" },
    { id: "g-a1", role: "agent", engine: "codex", status: "completed", deliveryState: "completed", groupTurn: { kind: "broadcast", triggerUserMessageId: "g-u1" } },
  ];
  lane1.messages = [
    { id: "l1-u1", role: "user", kind: "group_turn", text: "本项目统一用 pnpm 跑脚本", createdAt: "2026-10-02T09:00:01.000Z", groupTurn: { kind: "broadcast", triggerUserMessageId: "g-u1" } },
    { id: "l1-a1", role: "agent", engine: "codex", status: "completed", deliveryState: "completed", groupTurn: { kind: "broadcast", triggerUserMessageId: "g-u1" } },
  ];
  lane2.messages = [
    { id: "l2-u1", role: "user", kind: "group_turn", text: "本项目统一用 pnpm 跑脚本", createdAt: "2026-10-02T09:00:02.000Z", groupTurn: { kind: "broadcast", triggerUserMessageId: "g-u1" } },
    { id: "l2-a1", role: "agent", engine: "grok", status: "completed", deliveryState: "completed", groupTurn: { kind: "broadcast", triggerUserMessageId: "g-u1" } },
  ];
  const trashed = relay.createSession({ project, engine: "codex" });
  trashed.trashedAt = "2026-10-03T00:00:00.000Z";
  trashed.messages = [
    { id: "t-u1", role: "user", text: "我的时区是 UTC-12", createdAt: "2026-10-02T10:00:00.000Z" },
    { id: "t-a1", role: "agent", engine: "codex", status: "completed", deliveryState: "completed" },
  ];

  // Empty-body POST /api/memory/facts/scan works
  const scan1 = await req("POST", "/api/memory/facts/scan");
  assert.equal(scan1.status, 200);
  assert.equal(scan1.json.addedCount, 2);
  assert.equal(scan1.json.scannedMessages, 2); // u1 + deduplicated g-u1 (failed & trashed skipped)
  assert.equal(scan1.json.layers.L1.length, 2);
  assert.equal(scan1.json.layers.L0.length, 2);
  assert.ok(events.some(f => f.includes("event: memory_updated") && f.includes('"pendingCount":2')));

  // Re-scanning is idempotent and respects watermarks
  const scan2 = await req("POST", "/api/memory/facts/scan", {});
  assert.equal(scan2.status, 200);
  assert.equal(scan2.json.addedCount, 0);
  assert.equal(scan2.json.revision, scan1.json.revision);

  // Deleting one fact and re-scanning NEVER resurrects it
  const toDelete = scan1.json.layers.L1.find(r => r.key === "用户约定");
  const delRes = await req("POST", "/api/memory/facts/delete", { id: toDelete.id, expectedRevision: toDelete.revision });
  assert.equal(delRes.status, 200);
  const scan3 = await req("POST", "/api/memory/facts/scan");
  assert.equal(scan3.json.addedCount, 0);
  assert.equal(scan3.json.layers.L1.length, 1);

  // Batch approve-all promotes remaining pending facts into L2/L3 & recall()
  const approveAll = await req("POST", "/api/memory/facts/approve-all");
  assert.equal(approveAll.status, 200);
  assert.equal(approveAll.json.approvedCount, 1);
  assert.equal(approveAll.json.layers.L2.length, 1);
  assert.deepEqual(await relay.agentMemory.recall(project), [{ key: "项目约定", value: "本项目统一用 pnpm 跑脚本" }]);
  assert.ok(events.some(f => f.includes("event: memory_updated") && f.includes('"pendingCount":0') && f.includes('"approvedCount":1')));

  // Calling approve-all again when 0 pending is a clean no-op
  const approveAgain = await req("POST", "/api/memory/facts/approve-all", {});
  assert.equal(approveAgain.status, 200);
  assert.equal(approveAgain.json.approvedCount, 0);
  assert.equal(approveAgain.json.revision, approveAll.json.revision);
});

test("relay.send on a real groupLane turn observes human group messages and skips handoff turns", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-group-relay-send-"));
  const project = path.join(root, "project");
  fs.mkdirSync(project, { recursive: true });
  const relay = createRelay({
    dataDir: path.join(root, "data"),
    libraryHome: root,
    resolveEngines: () => [{ id: "grok", found: true }],
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
    integrationEnv: {},
    skillRoots: [],
    mcpSources: [],
    nativeHistory: { home: root, roots: {} },
    harnessScanner: { peek: () => [], status: () => ({}), subscribe: () => () => {}, async close() {} },
    createGrok(config) {
      const adapter = new GrokAcpAdapter({ ...config, fake: true });
      adapter.start = async () => {};
      adapter.initialize = async () => (adapter.initializeResult = { agentCapabilities: { loadSession: true } });
      adapter.authenticate = async () => ({});
      adapter.close = async () => ({ exited: true, processExitConfirmed: true });
      adapter.client = {
        async request(method, params) {
          if (method === "session/new" || method === "session/load") return { sessionId: "grok-lane-native" };
          adapter._record({
            type: "notification",
            method: "session/update",
            params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "收到" } } },
          });
          return { stopReason: "end_turn" };
        },
      };
      return adapter;
    },
  });
  t.after(async () => {
    try { await relay.close(); }
    finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  const parent = relay.createSession({ project, engine: "grok" });
  const lane = relay.createSession({ project, engine: "grok", parentSessionId: parent.id });
  parent.groupLanes = { m1: lane.id };
  lane.groupLane = { parentSessionId: parent.id, memberId: "m1" };

  // Human broadcast turn on lane -> captured under parent.id + triggerUserMessageId
  await relay.send(lane.id, "以后都不要修改构建脚本", {
    autoCollectArtifacts: false,
    groupTurn: { roundId: "r1", seq: 1, kind: "broadcast", triggerUserMessageId: "parent-msg-1" },
  });
  // Handoff turn on lane -> skipped
  await relay.send(lane.id, "我的编辑器是 HandoffEditor", {
    autoCollectArtifacts: false,
    groupTurn: { roundId: "r1", seq: 2, kind: "handoff", triggerUserMessageId: "parent-msg-1" },
  });
  await relay.agentMemory.flush();

  const view = await relay.agentMemory.dispatch("GET", "/api/memory/facts");
  assert.equal(view.layers.L1.length, 1);
  assert.equal(view.layers.L1[0].key, "协作规则");
  assert.equal(view.layers.L1[0].pending.source.sessionId, parent.id);
  assert.equal(view.layers.L1[0].pending.source.messageId, "parent-msg-1");
});
