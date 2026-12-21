"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createMemoryVault } = require("../lib/model-sources");
const { tmpDir } = require("./helpers");

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";

function createFixture(t, extraOpts = {}) {
  const dataDir = tmpDir("session-fork");
  const project = path.join(dataDir, "project");
  const home = path.join(dataDir, "empty-home");
  fs.mkdirSync(project, { recursive: true });
  const prompts = [];
  const startedThreads = [];
  const resumedThreads = [];
  let seq = 0;

  function boot(opts = {}) {
    const relay = createRelay({
      dataDir,
      artifactTimer: false,
      schedules: { timer: false },
      projectMenu: { timer: false },
      modelSourceVault: createMemoryVault(),
      libraryHome: home,
      skillRoots: [],
      mcpSources: [],
      integrationEnv: {},
      resolveEngines: () => [],
      nativeHistory: { home, roots: { codex: [] } },
      harnessScanner: {
        peek: () => [],
        scanHarnessesAsync: async () => [],
        subscribe: () => () => {},
        status: () => ({ scanning: false }),
        async close() {},
      },
      createGrok() { throw new Error("unexpected grok"); },
      createCodex({ onEvent }) {
        return {
          async start() {},
          async initialize() {},
          async threadStart() {
            const id = `thr-fork-${++seq}`;
            startedThreads.push(id);
            return { thread: { id } };
          },
          async threadResume({ threadId }) {
            resumedThreads.push(threadId);
            return { thread: { id: threadId } };
          },
          async runTurn({ threadId, text }) {
            const turnId = `turn-${seq}-${prompts.length + 1}`;
            prompts.push({ threadId, text });
            onEvent({ type: "notification", method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });
            return {
              status: "completed",
              text: `reply:${prompts.length}`,
              turnId,
              completed: { id: turnId, status: "completed" },
              executionEnded: true,
            };
          },
          async close() {
            return { cleanupVerified: true, processExitConfirmed: true, exited: true };
          },
        };
      },
      ...extraOpts,
      ...opts,
    });
    relay.patchSettings({ autoCollectArtifacts: false });
    return relay;
  }

  let relay = boot();
  let server = null;
  let baseUrl = "";

  async function ensureServer() {
    if (server) return baseUrl;
    server = createAppServer({ relay, port: 0 });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    return baseUrl;
  }

  async function request(method, reqPath, body) {
    const url = new URL(reqPath, await ensureServer());
    const hasBody = body !== undefined;
    const payload = hasBody ? JSON.stringify(body) : null;
    const headers = {
      Origin: url.origin,
      ...(hasBody ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
    };
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method,
      headers,
    });
    if (payload !== null) req.write(payload);
    req.end();
    const [res] = await once(req, "response");
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const ct = String(res.headers["content-type"] || "");
    return {
      status: res.statusCode,
      headers: res.headers,
      raw,
      json: ct.includes("application/json") ? JSON.parse(raw.toString("utf8")) : null,
    };
  }

  t.after(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    await relay?.close();
    assert.equal(path.dirname(dataDir), path.resolve(os.tmpdir()));
    assert.match(path.basename(dataDir), /^agent-relay-app-session-fork-/);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  return {
    dataDir,
    project,
    get relay() { return relay; },
    async reboot() {
      if (server) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        server = null;
      }
      await relay.close();
      relay = boot();
      return relay;
    },
    request,
    prompts,
    startedThreads,
    resumedThreads,
  };
}

test("POST /api/sessions/:id/fork clones sliced history with fresh IDs, cleared live fields, and custom/default titles", async (t) => {
  const f = createFixture(t);
  const source = f.relay.createSession({
    project: f.project,
    engine: "codex",
    model: "gpt-5.3-codex",
    effort: "high",
    executionMode: "project",
    title: "核心重构讨论",
  });
  source.nativeId = "thr-parent-1";
  source.nativeIds = { codex: "thr-parent-1", grok: "grok-parent-1" };
  source.busy = true;
  source.stopState = "unconfirmed";
  source.unverifiedRestartRecovery = { state: "unverified_after_restart", messageId: "m_a2" };
  source.messages.push(
    { id: "m_u1", role: "user", text: "第一步做什么", status: "completed", createdAt: "2026-12-17T01:00:00.000Z" },
    {
      id: "m_a1", role: "agent", engine: "codex", model: "gpt-5.3-codex", effort: "high",
      text: "先梳理接口", status: "completed", executionEnded: true,
      createdAt: "2026-12-17T01:00:05.000Z", finishedAt: "2026-12-17T01:00:10.000Z",
      tools: [{ id: "t1", name: "read", status: "completed", summary: "读取 relay.js" }],
      execution: { items: [{ id: "i1", type: "read", status: "completed", title: "relay.js" }], cacheObservations: [{ secret: true }] },
    },
    { id: "m_u2", role: "user", text: "继续第二步", status: "completed", createdAt: "2026-12-17T01:01:00.000Z" },
    { id: "m_a2", role: "agent", engine: "codex", text: "第二步结果", status: "completed", executionEnded: true, createdAt: "2026-12-17T01:01:05.000Z" },
  );
  f.relay.saveNow();

  // Fork at explicit messageId (m_a1) with default title
  const res1 = await f.request("POST", `/api/sessions/${source.id}/fork`, { messageId: "m_a1" });
  assert.equal(res1.status, 201);
  const fork1 = res1.json;
  assert.match(fork1.id, /^s_/);
  assert.notEqual(fork1.id, source.id);
  assert.equal(f.relay.store.state.order[0], fork1.id);
  assert.equal(fork1.title, "核心重构讨论 · 分叉");
  assert.equal(fork1.project, f.project);
  assert.equal(fork1.engine, "codex");
  assert.equal(fork1.model, "gpt-5.3-codex");
  assert.equal(fork1.effort, "high");
  assert.equal(fork1.executionMode, "project");
  assert.equal(fork1.busy, false);
  assert.equal(fork1.stopState, null);
  assert.equal(fork1.nativeId, null);
  assert.deepEqual(fork1.nativeIds, {});
  assert.deepEqual(fork1.groupLanes, {});
  assert.equal(fork1.groupChat, null);
  assert.deepEqual(fork1.engineCursors, {});
  assert.equal(fork1.unverifiedRestartRecovery, undefined);
  assert.equal(fork1.forkedFrom.sessionId, source.id);
  assert.equal(fork1.forkedFrom.messageId, "m_a1");
  assert.ok(fork1.forkedFrom.at);

  assert.equal(fork1.messages.length, 2);
  assert.deepEqual(fork1.messages.map((m) => m.text), ["第一步做什么", "先梳理接口"]);
  assert.notEqual(fork1.messages[0].id, "m_u1");
  assert.notEqual(fork1.messages[1].id, "m_a1");
  assert.match(fork1.messages[0].id, /^m_/);
  assert.match(fork1.messages[1].id, /^m_/);
  assert.equal(fork1.messages[1].tools.length, 1);
  assert.equal(fork1.messages[1].execution.cacheObservations, undefined);

  // Fork with omitted messageId + custom title (>120 chars trimmed and capped)
  const longTitle = `   ${"分".repeat(140)}   `;
  const res2 = await f.request("POST", `/api/sessions/${source.id}/fork`, { title: longTitle });
  assert.equal(res2.status, 201);
  const fork2 = res2.json;
  assert.equal(fork2.title.length, 120);
  assert.equal(fork2.messages.length, 4);
  assert.equal(fork2.forkedFrom.messageId, "m_a2");

  // Fork with no body at all (no Content-Type)
  const res3 = await f.request("POST", `/api/sessions/${source.id}/fork`);
  assert.equal(res3.status, 201);
  assert.equal(res3.json.messages.length, 4);
});

test("forkSession normalizes live streaming/stopping messages and strips pending approvals/userInputs", async (t) => {
  const f = createFixture(t);
  const source = f.relay.createSession({ project: f.project, engine: "codex", title: "进行中会话" });
  source.messages.push(
    { id: "m_u1", role: "user", text: "帮我检查脚本", status: "completed", createdAt: "2026-12-17T01:00:00.000Z" },
    {
      id: "m_a1", role: "agent", engine: "codex", text: "正在执行...", status: "streaming", executionEnded: null,
      createdAt: "2026-12-17T01:00:05.000Z",
      tools: [{ id: "tool_1", name: "exec", status: "running" }],
      execution: { items: [{ id: "item_1", type: "execute", status: "in_progress" }] },
      approvals: [
        { id: "ap_done", status: "approved", summary: "ok" },
        { id: "ap_wait", status: "pending", summary: "wait" },
      ],
      userInputs: [
        { id: "ui_done", status: "answered" },
        { id: "ui_wait", status: "pending" },
      ],
      interactionRequests: [
        { id: "ir_wait", status: "pending" },
      ],
    },
  );
  f.relay.saveNow();

  // Explicit fork at the streaming message
  const res = await f.request("POST", `/api/sessions/${source.id}/fork`, { messageId: "m_a1" });
  assert.equal(res.status, 201);
  const msg = res.json.messages[1];
  assert.equal(msg.status, "interrupted");
  assert.equal(msg.executionEnded, true);
  assert.equal(msg.tools[0].status, "interrupted");
  assert.equal(msg.execution.items[0].status, "interrupted");
  assert.deepEqual(msg.approvals.map((a) => a.id), ["ap_done"]);
  assert.deepEqual(msg.userInputs.map((u) => u.id), ["ui_done"]);
  assert.deepEqual(msg.interactionRequests, []);

  // Omitted messageId skips trailing streaming message and picks the last settled non-empty message (m_u1)
  const resDefault = await f.request("POST", `/api/sessions/${source.id}/fork`, {});
  assert.equal(resDefault.status, 201);
  assert.equal(resDefault.json.forkedFrom.messageId, "m_u1");
  assert.equal(resDefault.json.messages.length, 1);
});

test("forkSession rejects missing session, missing messageId, empty session, managedOrigin, and workflow children", async (t) => {
  const f = createFixture(t);
  assert.equal((await f.request("POST", "/api/sessions/s_missing/fork", {})).status, 404);

  const empty = f.relay.createSession({ project: f.project, engine: "codex" });
  const resEmpty = await f.request("POST", `/api/sessions/${empty.id}/fork`, {});
  assert.equal(resEmpty.status, 400);
  assert.equal(resEmpty.json.error, "当前对话还没有可分叉的消息");

  empty.messages.push({ id: "m_1", role: "user", text: "hi", status: "completed", createdAt: "2026-12-17T01:00:00.000Z" });
  const resMissingMsg = await f.request("POST", `/api/sessions/${empty.id}/fork`, { messageId: "m_nope" });
  assert.equal(resMissingMsg.status, 404);

  const wfChild = f.relay.createSession({ project: f.project, engine: "codex", parentSessionId: empty.id, workflowId: "w_1", stepIndex: 0 });
  wfChild.messages.push({ id: "m_wf", role: "user", text: "step", status: "completed", createdAt: "2026-12-17T01:00:00.000Z" });
  assert.equal((await f.request("POST", `/api/sessions/${wfChild.id}/fork`, {})).status, 400);

  const managed = f.relay.createSession({ project: f.project, engine: "codex" });
  managed.managedOrigin = { parentSessionId: empty.id, kind: "subagent" };
  managed.messages.push({ id: "m_mg", role: "user", text: "sub", status: "completed", createdAt: "2026-12-17T01:00:00.000Z" });
  assert.equal((await f.request("POST", `/api/sessions/${managed.id}/fork`, {})).status, 400);
});

test("deleting a forked session never deletes the parent session's attachment files, and shared cleanup works both ways", async (t) => {
  const f = createFixture(t);
  const parent = f.relay.createSession({ project: f.project, engine: "codex", title: "带附件会话" });
  const att = f.relay.addAttachment(parent.id, { name: "pixel.png", mime: "image/png", data: PNG });
  const attPath = f.relay.files.absPath(att.id);
  assert.ok(fs.existsSync(attPath));
  parent.messages.push({
    id: "m_u1",
    role: "user",
    text: "看这张图",
    status: "completed",
    attachments: [att],
    createdAt: "2026-12-17T01:00:00.000Z",
  });
  parent.draftAttachments = [];
  f.relay.saveNow();

  const forkRes = await f.request("POST", `/api/sessions/${parent.id}/fork`, {});
  assert.equal(forkRes.status, 201);
  const fork = forkRes.json;
  assert.equal(fork.messages[0].attachments.length, 1);
  assert.equal(fork.messages[0].attachments[0].id, att.id);
  assert.equal(fork.messages[0].attachments[0].name, "pixel.png");

  // Delete the fork -> parent's attachment file MUST remain intact!
  const delFork = await f.request("DELETE", `/api/sessions/${fork.id}`);
  assert.equal(delFork.status, 200);
  assert.equal(fs.existsSync(attPath), true);
  assert.ok(f.relay.files.get(att.id));
  const fileGet = await f.request("GET", `/api/files/${att.id}`);
  assert.equal(fileGet.status, 200);

  // Fork again, then delete parent FIRST -> shared file retained while fork lives, then deleted when fork is deleted
  const fork2 = (await f.request("POST", `/api/sessions/${parent.id}/fork`, {})).json;
  const delParent = await f.request("DELETE", `/api/sessions/${parent.id}`);
  assert.equal(delParent.status, 200);
  assert.equal(delParent.json.sharedFilesRetained, 1);
  assert.equal(fs.existsSync(attPath), true);

  const delFork2 = await f.request("DELETE", `/api/sessions/${fork2.id}`);
  assert.equal(delFork2.status, 200);
  assert.equal(fs.existsSync(attPath), false);
});

test("forking hydrates a cold session, preserves space metadata when valid, and supports seamless follow-up send", async (t) => {
  const f = createFixture(t);
  const space = f.relay.createSpace({
    name: "分叉测试团队",
    folders: [f.project],
    mode: "free",
    members: [
      { name: "Codex", engine: "codex", executionMode: "project" },
    ],
  }).space;
  const memberId = space.members[0].id;
  const parent = f.relay.createSession({
    project: f.project,
    spaceId: space.id,
    memberId,
    engine: "codex",
    executionMode: "project",
    title: "冷存储源会话",
  });
  parent.groupParentMemberId = memberId;
  parent.groupLanes = { other: "s_lane_dummy" };
  parent.groupChat = { roundId: "gr_1", status: "completed", activeTaskIds: [], pending: [] };
  parent.messages.push(
    { id: "m_u1", role: "user", text: "设计方案 A", status: "completed", createdAt: "2020-01-01T00:00:00.000Z" },
    {
      id: "m_a1", role: "agent", engine: "codex", memberId,
      laneSessionId: "s_lane_dummy", laneMessageId: "m_lane_1", taskId: "t_1",
      text: "采用方案 A 的核心决策是分模块解耦", status: "completed", executionEnded: true,
      createdAt: "2020-01-01T00:00:05.000Z", finishedAt: "2020-01-01T00:00:10.000Z",
    },
  );
  parent.archived = true;
  parent.lastActivityAt = "2020-01-01T00:00:10.000Z";
  parent.updatedAt = "2020-01-01T00:00:10.000Z";
  f.relay.saveNow();

  // Reboot so archived session loads as a cold session (_bodyV1)
  await f.reboot();
  assert.notEqual(f.relay.store.sessionBodySize(f.relay.store.state.sessions[parent.id]), null);

  const forkRes = await f.request("POST", `/api/sessions/${parent.id}/fork`, {});
  assert.equal(forkRes.status, 201);
  const fork = forkRes.json;
  assert.equal(fork.spaceId, space.id);
  assert.equal(fork.memberId, memberId);
  assert.equal(fork.groupParentMemberId, memberId);
  assert.deepEqual(fork.groupLanes, {});
  assert.equal(fork.groupChat, null);
  assert.equal(fork.messages.length, 2);
  assert.equal(fork.messages[1].laneSessionId, undefined);
  assert.equal(fork.messages[1].laneMessageId, undefined);
  assert.equal(fork.messages[1].taskId, undefined);

  // Follow-up send in the fork opens a fresh native thread and carries forked context
  await f.relay.send(fork.id, "基于方案 A 试试备选实现 B");
  assert.equal(f.startedThreads.length, 1);
  assert.equal(f.resumedThreads.length, 0);
  assert.equal(f.prompts.length, 1);
  assert.match(f.prompts[0].text, /设计方案 A/);
  assert.match(f.prompts[0].text, /分模块解耦/);
  assert.match(f.prompts[0].text, /备选实现 B/);
  assert.equal(f.relay.getSession(fork.id).pendingHandoffCapsule, undefined);
});
