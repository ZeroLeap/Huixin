"use strict";

// Synthetic-only backend tests: per-conversation member model isolation in team spaces.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { resolveSessionMemberModel } = require("../lib/spaces");
const { localSessionSummary } = require("../lib/session-summary");
const { waitUntil } = require("./helpers");

const scanner = () => ({
  peek: () => [],
  scanHarnessesAsync: async () => [],
  subscribe: () => () => {},
  status: () => ({ scanning: false }),
  async close() {},
});

function request(port, method, route, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: route,
      method,
      headers: payload ? { "content-type": "application/json", "content-length": payload.length } : {},
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("error", reject);
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        let json;
        try { json = JSON.parse(text); } catch (_) {}
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(new Error("synthetic HTTP timeout")));
    req.end(payload);
  });
}

function makeCodexAdapter(calls) {
  let seq = 0;
  return {
    async start() {},
    async initialize() {},
    async threadStart() { return { thread: { id: `codex_thread_${++seq}` } }; },
    async threadResume(req) { return { thread: { id: (req && req.threadId) || `codex_thread_${++seq}` } }; },
    async runTurn(req) {
      const idx = calls.length + 1;
      calls.push({
        engine: "codex",
        model: req.model || null,
        effort: req.effort || null,
        prompt: String(req.text || ""),
      });
      return { status: "completed", completed: { status: "completed" }, text: `codex replied ${idx}`, turnId: `turn-c-${idx}` };
    },
    async turnInterrupt() { return { ok: true }; },
    async close() { return { exited: true, processExitConfirmed: true, cleanupVerified: true }; },
  };
}

function makeAcpAdapter(conn, calls) {
  let seq = 0;
  const eng = conn.engineId || conn.engine || conn.id || "antigravity";
  let activeModel = conn.model || null;
  const sessionModels = new Map();
  return {
    initializeResult: { agentCapabilities: { promptCapabilities: { image: true }, loadSession: true } },
    async start() {},
    async initialize() {},
    async sessionNew() {
      const id = `acp_${eng}_${++seq}`;
      sessionModels.set(id, activeModel);
      return { sessionId: id };
    },
    async sessionLoad(req) {
      const id = (req && req.sessionId) || `acp_${eng}_${++seq}`;
      if (!sessionModels.has(id)) sessionModels.set(id, activeModel);
      return { sessionId: id };
    },
    async setModel(req) {
      activeModel = req && req.model ? req.model : null;
      if (req && req.sessionId) sessionModels.set(req.sessionId, activeModel);
      return { ok: true };
    },
    async sessionPrompt(req) {
      const idx = calls.length + 1;
      const model = (req && req.sessionId && sessionModels.has(req.sessionId)) ? sessionModels.get(req.sessionId) : activeModel;
      calls.push({
        engine: eng,
        model: model || null,
        effort: null,
        sessionId: req && req.sessionId,
      });
      return { stopReason: "end_turn", text: `${eng} replied ${idx}` };
    },
    async sessionCancel() { return { ok: true }; },
    async close() { return { exited: true, processExitConfirmed: true, cleanupVerified: true }; },
  };
}

async function createFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-session-member-models-"));
  const project = path.join(root, "project");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(project, { recursive: true });
  const calls = [];
  const relays = [];
  const servers = [];

  const start = async () => {
    const relay = createRelay({
      dataDir,
      resolveEngines: () => [],
      harnessScanner: scanner(),
      integrationEnv: {},
      skillRoots: [],
      mcpSources: [],
      nativeHistory: { roots: { codex: [], grok: [], claude: [], kimi: [], pi: [], dsh: [] }, home: path.join(root, "empty-home") },
      artifactTimer: false,
      schedules: { timer: false },
      projectMenu: { timer: false },
      createCodex: () => makeCodexAdapter(calls),
      createGrok: (conn) => makeAcpAdapter(conn, calls),
    });
    relay.store.state.connections.codex = {
      id: "codex", name: "Codex", protocol: "codex", enabled: true, command: "never",
    };
    relay.store.state.connections.antigravity = {
      id: "antigravity", name: "Antigravity", protocol: "acp", enabled: true, command: "never",
    };
    relay.store.state.settings.autoCollectArtifacts = false;
    relays.push(relay);
    const server = createAppServer({ relay, publicDir: project, port: 0 });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    return { relay, server, port: server.address().port };
  };

  t.after(async () => {
    for (const s of servers) {
      s.closeAllConnections();
      if (s.listening) await new Promise((r) => s.close(r));
    }
    for (const r of relays) {
      r.jobs.clear();
      await r.close();
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  const boot = await start();
  return { ...boot, root, project, dataDir, calls, start };
}

test("team conversations isolate per-member models without mutating space defaults or hijacking sibling conversations", async (t) => {
  const h = await createFixture(t);

  const spRes = await request(h.port, "POST", "/api/spaces", {
    name: "模型隔离测试组",
    mode: "free",
    folders: [h.project],
    members: [
      { id: "m_agy", name: "Antigravity", role: "前端", engine: "antigravity", model: "gemini-4-carbon-high", effort: null, executionMode: "full" },
      { id: "m_codex", name: "Codex", role: "后端", engine: "codex", model: "gpt-5.4", effort: "high", executionMode: "full" },
    ],
  });
  assert.equal(spRes.status, 201, spRes.text);
  const sp = spRes.json.space;
  const agyId = sp.members.find((m) => m.engine === "antigravity").id;
  assert.ok(agyId);

  // Create two conversations in the same space
  const sARes = await request(h.port, "POST", "/api/sessions", {
    title: "会话 A", project: h.project, engine: "antigravity", spaceId: sp.id, memberId: agyId,
  });
  const sBRes = await request(h.port, "POST", "/api/sessions", {
    title: "会话 B", project: h.project, engine: "antigravity", spaceId: sp.id, memberId: agyId,
  });
  assert.equal(sARes.status, 201, sARes.text);
  assert.equal(sBRes.status, 201, sBRes.text);
  const sidA = sARes.json.id;
  const sidB = sBRes.json.id;

  // Turn 1 in Conversation A runs on gemini-4-carbon-high and pins it on session A
  const sendA1 = await request(h.port, "POST", `/api/sessions/${sidA}/tasks`, {
    text: "A 首轮任务", memberId: agyId,
  });
  assert.equal(sendA1.status, 202, sendA1.text);
  await waitUntil(() => h.calls.length === 1 && !h.relay.store.state.sessions[sidA].busy, 3000);
  assert.equal(h.calls[0].model, "gemini-4-carbon-high");
  assert.equal(h.relay.store.state.sessions[sidA].memberModels?.[agyId]?.model, "gemini-4-carbon-high");

  // Switch Antigravity's model ONLY in Conversation B via compact PATCH
  const patchB = await request(h.port, "PATCH", `/api/sessions/${sidB}?compact=1`, {
    memberModels: { [agyId]: { model: "claude-opus-5-5-high", effort: null } },
  });
  assert.equal(patchB.status, 200, patchB.text);
  assert.equal(patchB.json.compact, true);
  assert.equal(patchB.json.memberModels?.[agyId]?.model, "claude-opus-5-5-high");

  // Space default must remain untouched!
  assert.equal(
    h.relay.store.state.spaces[sp.id].members.find((m) => m.id === agyId).model,
    "gemini-4-carbon-high",
  );

  // Conversation B sends on claude-opus-5-5-high
  const sendB1 = await request(h.port, "POST", `/api/sessions/${sidB}/tasks`, {
    text: "B 切模型后任务", memberId: agyId,
  });
  assert.equal(sendB1.status, 202, sendB1.text);
  await waitUntil(() => h.calls.length === 2 && !h.relay.store.state.sessions[sidB].busy, 3000);
  assert.equal(h.calls[1].model, "claude-opus-5-5-high");

  // Conversation A STILL sends on gemini-4-carbon-high
  const sendA2 = await request(h.port, "POST", `/api/sessions/${sidA}/tasks`, {
    text: "A 续发任务", memberId: agyId,
  });
  assert.equal(sendA2.status, 202, sendA2.text);
  await waitUntil(() => h.calls.length === 3 && !h.relay.store.state.sessions[sidA].busy, 3000);
  assert.equal(h.calls[2].model, "gemini-4-carbon-high");

  // Even when the user later changes the team space's default model to gemini-4-neon-high,
  // existing Conversations A & B keep their own models, while brand-new Conversation C gets the new default!
  const nextMembers = h.relay.store.state.spaces[sp.id].members.map((m) =>
    m.id === agyId ? { ...m, model: "gemini-4-neon-high" } : m,
  );
  const spPatch = await request(h.port, "PATCH", `/api/spaces/${sp.id}`, {
    members: nextMembers,
    expectedRevision: h.relay.store.state.spaces[sp.id].revision,
  });
  assert.equal(spPatch.status, 200, spPatch.text);

  // Broadcast @全体成员 in Conversation A still uses A's pinned Antigravity model (gemini-4-carbon-high)
  const sendAAll = await request(h.port, "POST", `/api/sessions/${sidA}/tasks`, {
    text: "群发核对", groupBroadcast: true,
  });
  assert.equal(sendAAll.status, 202, sendAAll.text);
  await waitUntil(() => h.calls.length === 5 && !h.relay.store.state.sessions[sidA].busy, 3000);
  const broadcastCalls = h.calls.slice(3, 5);
  assert.equal(broadcastCalls.find((c) => c.engine === "antigravity").model, "gemini-4-carbon-high");
  assert.equal(broadcastCalls.find((c) => c.engine === "codex").model, "gpt-5.4");
  assert.equal(broadcastCalls.find((c) => c.engine === "codex").effort, "high");

  // Conversation B still runs on claude-opus-5-5-high
  const sendB2 = await request(h.port, "POST", `/api/sessions/${sidB}/tasks`, {
    text: "B 再次确认", memberId: agyId,
  });
  assert.equal(sendB2.status, 202, sendB2.text);
  await waitUntil(() => h.calls.length === 6 && !h.relay.store.state.sessions[sidB].busy, 3000);
  assert.equal(h.calls[5].model, "claude-opus-5-5-high");

  // Brand-new Conversation C inherits the new team default gemini-4-neon-high
  const sCRes = await request(h.port, "POST", "/api/sessions", {
    title: "新会话 C", project: h.project, engine: "antigravity", spaceId: sp.id, memberId: agyId,
  });
  assert.equal(sCRes.status, 201, sCRes.text);
  const sidC = sCRes.json.id;
  const sendC1 = await request(h.port, "POST", `/api/sessions/${sidC}/tasks`, {
    text: "C 使用新默认", memberId: agyId,
  });
  assert.equal(sendC1.status, 202, sendC1.text);
  await waitUntil(() => h.calls.length === 7 && !h.relay.store.state.sessions[sidC].busy, 3000);
  assert.equal(h.calls[6].model, "gemini-4-neon-high");

  // localSessionSummary exposes memberModels & groupLanes for cold boot hydration
  const sumB = localSessionSummary(h.relay.store.state.sessions[sidB]);
  assert.equal(sumB.memberModels?.[agyId]?.model, "claude-opus-5-5-high");
  assert.ok(sumB.groupLanes?.[agyId]);

  // Survives full restart
  h.server.closeAllConnections();
  if (h.server.listening) await new Promise((r) => h.server.close(r));
  await h.relay.close();
  const boot2 = await h.start();
  assert.equal(boot2.relay.store.state.sessions[sidA].memberModels?.[agyId]?.model, "gemini-4-carbon-high");
  assert.equal(boot2.relay.store.state.sessions[sidB].memberModels?.[agyId]?.model, "claude-opus-5-5-high");
  assert.equal(boot2.relay.store.state.sessions[sidC].memberModels?.[agyId]?.model, "gemini-4-neon-high");
});

test("legacy team conversations without memberModels retain their existing lane model and enforce space allowlist", async (t) => {
  const h = await createFixture(t);

  const spRes = await request(h.port, "POST", "/api/spaces", {
    name: "严格白名单小组",
    mode: "free",
    folders: [h.project],
    allowedModels: [
      { engine: "antigravity", model: "gemini-4-carbon-high" },
      { engine: "antigravity", model: "gemini-4-neon-high" },
    ],
    members: [
      { id: "m_agy", name: "Antigravity", role: "前端", engine: "antigravity", model: "gemini-4-carbon-high", effort: null, executionMode: "full" },
    ],
  });
  assert.equal(spRes.status, 201, spRes.text);
  const sp = spRes.json.space;
  const agyId = sp.members[0].id;

  const sRes = await request(h.port, "POST", "/api/sessions", {
    title: "旧会话", project: h.project, engine: "antigravity", spaceId: sp.id, memberId: agyId,
  });
  assert.equal(sRes.status, 201, sRes.text);
  const sid = sRes.json.id;

  // Run one turn, then delete memberModels to simulate a pre-upgrade legacy session on disk
  const send1 = await request(h.port, "POST", `/api/sessions/${sid}/tasks`, {
    text: "旧会话第一轮", memberId: agyId,
  });
  assert.equal(send1.status, 202, send1.text);
  await waitUntil(() => h.calls.length === 1 && !h.relay.store.state.sessions[sid].busy, 3000);
  const sess = h.relay.store.state.sessions[sid];
  delete sess.memberModels;

  // Change team default to gemini-4-neon-high
  const nextMembers = h.relay.store.state.spaces[sp.id].members.map((m) => ({ ...m, model: "gemini-4-neon-high" }));
  const spPatch = await request(h.port, "PATCH", `/api/spaces/${sp.id}`, {
    members: nextMembers,
    expectedRevision: h.relay.store.state.spaces[sp.id].revision,
  });
  assert.equal(spPatch.status, 200, spPatch.text);

  const liveMember = h.relay.store.state.spaces[sp.id].members[0];
  const resolved = resolveSessionMemberModel(h.relay, sess, liveMember);
  assert.equal(resolved.model, "gemini-4-carbon-high", "legacy session keeps its pinned lane model");

  // Sending next turn on legacy session keeps gemini-4-carbon-high and backfills memberModels
  const send2 = await request(h.port, "POST", `/api/sessions/${sid}/tasks`, {
    text: "旧会话续发", memberId: agyId,
  });
  assert.equal(send2.status, 202, send2.text);
  await waitUntil(() => h.calls.length === 2 && !h.relay.store.state.sessions[sid].busy, 3000);
  assert.equal(h.calls[1].model, "gemini-4-carbon-high");
  assert.equal(h.relay.store.state.sessions[sid].memberModels?.[agyId]?.model, "gemini-4-carbon-high");

  // Disallowed model outside space.allowedModels must be rejected
  const badPatch = await request(h.port, "PATCH", `/api/sessions/${sid}?compact=1`, {
    memberModels: { [agyId]: { model: "disallowed-model-x", effort: null } },
  });
  assert.equal(badPatch.status, 400);
  assert.match(badPatch.text, /不在团队空间允许的范围/);
});
