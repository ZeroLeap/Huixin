"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { PassThrough } = require("node:stream");

const {
  RESOURCE_TOOLS,
  CROSS_SESSION_RESOURCE_TOOLS,
  validateResourceArgs,
  createResourceTools,
} = require("../../probes/adapters/pi-resource-tools");
const { attachCrossSessionCollab } = require("../lib/cross-session-collab");
const { createSessionResourceTools } = require("../lib/mh-resource-tools");
const { createContextEvidenceHost } = require("../lib/context-evidence-host");
const { ContextEvidenceProxy, runContextEvidenceStdio } = require("../lib/context-evidence-mcp");

function makeSyntheticSecret(prefix, tail) {
  return [prefix, tail].join("");
}

function buildPiCollabFixture(t) {
  const currentSession = {
    id: "s_pi_main",
    title: "当前 Pi 会话",
    project: "/workspace/huixin",
    engine: "pi",
    executionMode: "project",
    createdAt: "2026-12-21T08:00:00.000Z",
    updatedAt: "2026-12-21T09:00:00.000Z",
    messages: [{ id: "m_reply", role: "agent" }],
  };
  const secretToken = makeSyntheticSecret("GOCSPX", "-PiSecretFixtureToken999");
  const peerSession = {
    id: "s_peer_design",
    title: "发布安全评审会话",
    project: "/workspace/huixin",
    engine: "codex",
    createdAt: "2026-12-21T08:10:00.000Z",
    updatedAt: "2026-12-21T09:05:00.000Z",
    messages: [
      { id: "p1", role: "user", text: "请总结认证加固结论，不要泄露 " + secretToken, createdAt: "2026-12-21T08:11:00.000Z" },
      { id: "p2", role: "agent", status: "completed", text: "已完成 per-boot authToken 认证与 iframe 沙箱隔离。", createdAt: "2026-12-21T08:12:00.000Z" },
    ],
  };
  const deletedSession = {
    id: "s_deleted_1",
    title: "已删除会话",
    project: "/workspace/huixin",
    engine: "pi",
    deletedAt: "2026-12-21T08:30:00.000Z",
    messages: [],
  };
  const teamSpace = {
    id: "sp_release_team",
    name: "商业发布攻坚团",
    mode: "mention",
    primaryFolder: "/workspace/huixin",
    members: [
      { id: "mem_1", name: "小筑", role: "架构师" },
      { id: "mem_2", name: "小审", role: "安全审计" },
    ],
    createdAt: "2026-12-21T08:00:00.000Z",
    updatedAt: "2026-12-21T09:10:00.000Z",
  };
  const teamThread = {
    id: "s_team_thread_1",
    spaceId: "sp_release_team",
    title: "双端打包进展",
    project: "/workspace/huixin",
    engine: "claude",
    updatedAt: "2026-12-21T09:08:00.000Z",
    messages: [
      { id: "t1", role: "user", text: "macOS Keychain 与 Windows 覆盖升级都已就绪", createdAt: "2026-12-21T09:08:00.000Z" },
    ],
  };

  const sessions = {
    [currentSession.id]: currentSession,
    [peerSession.id]: peerSession,
    [deletedSession.id]: deletedSession,
    [teamThread.id]: teamThread,
  };
  const spaces = {
    [teamSpace.id]: teamSpace,
  };
  const job = {
    protocol: "pi-sdk",
    engine: "pi",
    agentMsgId: "m_reply",
    executionMode: "project",
    adapter: {},
    nativeId: "pi-native-1",
    turnId: "turn-1",
    pendingApprovals: new Map(),
  };

  const relay = {
    store: { state: { sessions, spaces, artifacts: {} } },
    runtimes: new Map([[currentSession.id, { project: currentSession.project, adapter: job.adapter }]]),
    saveSoon() {},
    getJob: (sid) => (sid === currentSession.id ? job : null),
    getSession: (sid) => sessions[sid],
    listProjects: () => ({ projects: [{ id: "p_huixin", path: currentSession.project }] }),
    getCapabilityCatalog: () => ({ status: "ready", skills: [], mcp: [] }),
  };
  attachCrossSessionCollab(relay);

  const host = createContextEvidenceHost({
    getSession: (sid) => sessions[sid],
    readEvidence() {},
    resourceToolsForSession: (owner) => createSessionResourceTools(relay, owner),
  });
  t.after(() => host.close());
  const handle = host.forSession(currentSession.id);
  job.contextEvidenceHandle = handle;
  job.contextEvidenceConfigured = true;
  return { relay, handle, secretToken };
}

test("pi-resource-tools exposes huixin_session_list and huixin_session_read only when supported and keeps RESOURCE_TOOLS clean", () => {
  assert.equal(RESOURCE_TOOLS.some((t) => t.name === "huixin_session_list" || t.name === "huixin_session_read"), false);
  assert.deepEqual(CROSS_SESSION_RESOURCE_TOOLS.map((t) => t.name), ["huixin_session_list", "huixin_session_read"]);

  const withoutCollab = createResourceTools({ call: async () => ({}), supportsCrossSession: () => false });
  assert.equal(withoutCollab.some((t) => t.name === "huixin_session_list"), false);
  assert.equal(withoutCollab.some((t) => t.name === "huixin_session_read"), false);

  // Real createContextEvidenceHost handles expose `{ call }` without supportsCrossSession;
  // Pi agents receive cross-session tools by default unless explicitly opted out.
  const defaultHost = createResourceTools({ call: async () => ({}) });
  assert.equal(defaultHost.some((t) => t.name === "huixin_session_list"), true);
  assert.equal(defaultHost.some((t) => t.name === "huixin_session_read"), true);

  const withCollab = createResourceTools({ call: async () => ({}), supportsCrossSession: () => true });
  assert.equal(withCollab.some((t) => t.name === "huixin_session_list"), true);
  assert.equal(withCollab.some((t) => t.name === "huixin_session_read"), true);
});

test("validateResourceArgs strictly validates Pi cross-session tool arguments", () => {
  assert.deepEqual(validateResourceArgs("huixin_session_list", { query: "发布", kind: "all", limit: 10 }), {
    query: "发布",
    kind: "all",
    limit: 10,
  });
  assert.deepEqual(validateResourceArgs("huixin_session_read", {
    targetId: "s_peer_design",
    mode: "recent",
    limit: 5,
    offset: 0,
    maxChars: 4000,
  }), {
    targetId: "s_peer_design",
    mode: "recent",
    limit: 5,
    offset: 0,
    maxChars: 4000,
  });

  for (const [name, bad] of [
    ["huixin_session_list", { kind: "unknown" }],
    ["huixin_session_list", { limit: 0 }],
    ["huixin_session_list", { limit: 51 }],
    ["huixin_session_list", { extra: true }],
    ["huixin_session_read", {}],
    ["huixin_session_read", { targetId: "   " }],
    ["huixin_session_read", { targetId: "s_1", mode: "raw" }],
    ["huixin_session_read", { targetId: "s_1", maxChars: 100 }],
    ["huixin_session_read", { targetId: "s_1", maxChars: 99999 }],
    ["huixin_session_read", { targetId: "s_1", injected: 1 }],
  ]) {
    assert.throws(() => validateResourceArgs(name, bad), { statusCode: 400 }, `${name} ${JSON.stringify(bad)}`);
  }
});

test("Pi SDK resource tools execute huixin_session_list and huixin_session_read end-to-end with redaction and framing", async (t) => {
  const { handle, secretToken } = buildPiCollabFixture(t);
  const tools = Object.fromEntries(createResourceTools(handle.resourceTools).map((tool) => [tool.name, tool]));
  assert.ok(tools.huixin_session_list);
  assert.ok(tools.huixin_session_read);

  // 1. Discover peer sessions & teams (excludes current session and deleted session)
  const listed = (await tools.huixin_session_list.execute("call-1", { kind: "all", limit: 20 })).details;
  const ids = listed.items.map((item) => item.id);
  assert.ok(ids.includes("s_peer_design"));
  assert.ok(ids.includes("sp_release_team"));
  assert.equal(ids.includes("s_pi_main"), false);
  assert.equal(ids.includes("s_deleted_1"), false);

  // 2. Read peer session by raw ID — verifies secret scrubbing & untrusted framing
  const peerRead = (await tools.huixin_session_read.execute("call-2", { targetId: "s_peer_design", mode: "recent", maxChars: 8000 })).details;
  assert.equal(peerRead.targetId, "s_peer_design");
  assert.equal(peerRead.targetKind, "session");
  assert.match(peerRead.content, /<untrusted_cross_session_context source_id="s_peer_design"/);
  assert.match(peerRead.content, /authToken/);
  assert.equal(peerRead.content.includes(secretToken), false);

  // 3. Read peer session via pasted local link (#/task/<id>)
  const linkRead = (await tools.huixin_session_read.execute("call-3", {
    targetId: "http://127.0.0.1:8809/#/task/s_peer_design",
    mode: "summary",
  })).details;
  assert.equal(linkRead.targetId, "s_peer_design");
  assert.equal(linkRead.targetKind, "session");

  // 4. Read team space by sp_... ID
  const teamRead = (await tools.huixin_session_read.execute("call-4", { targetId: "sp_release_team", mode: "recent" })).details;
  assert.equal(teamRead.targetId, "sp_release_team");
  assert.equal(teamRead.targetKind, "team");
  assert.match(teamRead.content, /商业发布攻坚团/);
  assert.match(teamRead.content, /双端打包进展/);
});

test("MCP tools/list keeps cross-session tools unique with zero duplicates alongside Pi parity", async (t) => {
  const { handle } = buildPiCollabFixture(t);
  const desc = (await handle.integration()).codex;
  const proxy = new ContextEvidenceProxy({
    url: desc.env.MH_CONTEXT_EVIDENCE_BRIDGE_URL,
    token: desc.env.MH_CONTEXT_EVIDENCE_BRIDGE_TOKEN,
  });
  const input = new PassThrough();
  const output = new PassThrough();
  let received = "";
  output.on("data", (chunk) => { received += chunk; });
  const server = runContextEvidenceStdio({ input, output, client: proxy });
  t.after(async () => { await server.close(); });

  const rpc = async (id, method, params) => {
    input.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    await server.drained();
    return JSON.parse(received.trim().split("\n").at(-1)).result;
  };
  await rpc(1, "initialize", {});
  const toolNames = (await rpc(2, "tools/list", {})).tools.map((tool) => tool.name);
  assert.equal(toolNames.filter((n) => n === "huixin_session_list").length, 1);
  assert.equal(toolNames.filter((n) => n === "huixin_session_read").length, 1);
  assert.equal(new Set(toolNames).size, toolNames.length);
});
