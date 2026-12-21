"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { createNativeAgentActivity } = require("../lib/native-agent-activity");
const { createAppServer } = require("../lib/http");
const { createRelay } = require("../lib/relay");

function writeJsonl(filePath, rows) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
}

function request(port, reqPath, { method = "GET", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: reqPath, method, headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(body); } catch (_) {}
        resolve({ status: res.statusCode, body, json });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

test("Codex subagent reader skips forked parent preamble, extracts thinking/tools/messages/usage, and enforces parent ownership", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-native-act-codex-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const codexRoot = path.join(root, ".codex", "sessions");
  const childId = "01a2395f-f30e-7d21-ae2c-ae89bb692c5a";
  const parentId = "01a2395f-86ca-77b2-a756-b9de74398fa8";
  const rollout = path.join(codexRoot, "2026", "12", "03", `rollout-2026-12-03T08-48-39-${childId}.jsonl`);
  writeJsonl(rollout, [
    { timestamp: "2026-12-03T00:48:39.000Z", type: "session_meta", payload: { id: childId, parent_thread_id: parentId, model: "gpt-6.2-astra" } },
    { timestamp: "2026-12-03T00:48:39.100Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "PARENT_PREAMBLE_MUST_BE_SKIPPED" }] } },
    { timestamp: "2026-12-03T00:48:40.000Z", type: "response_item", payload: { type: "agent_message", author: "/root", recipient: "/root/context", content: [{ type: "input_text", text: "Message Type: NEW_TASK\nTask name: /root/context" }] } },
    { timestamp: "2026-12-03T00:48:41.000Z", type: "response_item", payload: { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "**Inspecting context-meter.js**" }] } },
    { timestamp: "2026-12-03T00:48:42.000Z", type: "response_item", payload: { type: "custom_tool_call", id: "ctc_1", call_id: "call_1", name: "exec", status: "completed", input: 'tools.exec_command({cmd:"node --test tools/context-meter-ui.test.cjs"})' } },
    { timestamp: "2026-12-03T00:48:43.000Z", type: "response_item", payload: { type: "custom_tool_call_output", call_id: "call_1", output: [{ type: "input_text", text: "pass 24 fail 0" }] } },
    { timestamp: "2026-12-03T00:48:44.000Z", type: "response_item", payload: { type: "function_call", id: "fc_1", call_id: "call_2", name: "send_message", status: "completed", arguments: JSON.stringify({ target: "/root/regression", message: "gAAAAABrELzKFLJYyBwkCHUYWtk8VBxaauMr2JqbLBzJfXln3Q" }) } },
    { timestamp: "2026-12-03T00:48:45.000Z", type: "response_item", payload: { type: "message", id: "m_1", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "上下文圆环已修复，全部测试通过。" }] } },
    { timestamp: "2026-12-03T00:48:46.000Z", type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { total_tokens: 117478 }, total_token_usage: { total_tokens: 5539909, cached_input_tokens: 5471872 }, model_context_window: 258400 } } },
  ]);

  const reader = createNativeAgentActivity({ codexRoots: [codexRoot], antigravityRoots: [] });
  const relayFor = (recordedParent) => ({
    getSession: (id) => id === "s-1" ? {
      id: "s-1", engine: "codex",
      messages: [{ role: "agent", engine: "codex", execution: { items: [{ collaboration: { source: "codex-native", threadId: recordedParent, receiverThreadIds: [childId], agentsStates: { [childId]: { status: "completed" } } } }] } }],
    } : null,
  });

  const ok = await reader.readForSession(relayFor(parentId), "s-1", childId);
  assert.equal(ok.available, true);
  assert.equal(ok.model, "gpt-6.2-astra");
  assert.equal(ok.counts.thoughts, 1);
  assert.equal(ok.counts.tools, 2);
  assert.equal(ok.counts.messages, 1);
  assert.equal(ok.usage.lastTotalTokens, 117478);
  assert.equal(ok.usage.capacityTokens, 258400);
  assert.doesNotMatch(JSON.stringify(ok.timeline), /PARENT_PREAMBLE_MUST_BE_SKIPPED|gAAAAAB/);
  assert.match(ok.timeline.find((x) => x.kind === "thought").title, /Inspecting context-meter\.js/);
  const execStep = ok.timeline.find((x) => x.kind === "tool" && x.toolName === "exec");
  assert.match(execStep.title, /context-meter-ui\.test\.cjs/);
  assert.equal(execStep.output, "pass 24 fail 0");
  const finalMsg = ok.timeline.find((x) => x.kind === "message");
  assert.equal(finalMsg.isFinal, true);
  assert.match(finalMsg.text, /上下文圆环已修复/);

  const wrongParent = await reader.readForSession(relayFor("different-parent-id"), "s-1", childId);
  assert.equal(wrongParent.available, false);
  assert.equal(wrongParent.reason, "parent_mismatch");
});

test("Antigravity swarm reader resolves member conversation_id via members.json and combines transcript + board posts", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-native-act-agy-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const agyRoot = path.join(root, "antigravity-cli");
  const parentId = "fc8d6f5c-fd81-456b-b464-f17bfb93d3ea";
  const workerConv = "a0bbe996-57c5-4c2a-a3f7-6b5608eb8fb2";
  const swarmDir = path.join(agyRoot, "brain", parentId, ".system_generated", "swarm");
  fs.mkdirSync(swarmDir, { recursive: true });
  fs.writeFileSync(path.join(swarmDir, "members.json"), JSON.stringify({
    title: "Test Swarm",
    members: { "model-bridge": { conversation_id: workerConv, role: "worker" } },
  }), "utf8");
  writeJsonl(path.join(swarmDir, "board.jsonl"), [
    { seq: 1, agent: "coordinator", text: "@model-bridge Fix allowlist in v05/js/model.js", time: "2026-12-03 08:38:57" },
    { seq: 2, agent: "model-bridge", text: "@verifier [done] Allowlist updated and 25/25 tests passed.", time: "2026-12-03 08:44:32" },
  ]);
  writeJsonl(path.join(agyRoot, "brain", workerConv, ".system_generated", "logs", "transcript.jsonl"), [
    {
      step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-03T00:40:00Z",
      model: "gemini-4-neon-xhigh", input_tokens: 4000, cache_read_tokens: 60000, output_tokens: 450,
      thinking: "Allowlist at line 1825 omits swarm tool.\nAdding swarm fixes right-sidebar projection.",
      tool_calls: [{ name: "edit_file", args: { Path: "\"D:\\\\repo\\\\v05\\\\js\\\\model.js\"" } }],
    },
    { step_index: 2, type: "GENERIC", status: "DONE", created_at: "2026-12-03T00:40:05Z", content: "Created At: x\nCompleted At: y\nMade 1 replacement in model.js" },
  ]);

  const reader = createNativeAgentActivity({ codexRoots: [], antigravityRoots: [agyRoot] });
  const relay = {
    getSession: (id) => id === "s-agy" ? {
      id: "s-agy", engine: "antigravity",
      messages: [{ role: "agent", engine: "antigravity", execution: { items: [{ collaboration: { source: "antigravity-native", threadId: parentId, tool: "swarm", receiverThreadIds: ["swarm:model-bridge"], agentsStates: { "swarm:model-bridge": { status: "killed", title: "model-bridge" } } } }] } }],
    } : null,
  };

  const res = await reader.readForSession(relay, "s-agy", "swarm:model-bridge");
  assert.equal(res.available, true);
  assert.equal(res.conversationId, workerConv);
  assert.equal(res.model, "gemini-4-neon-xhigh");
  assert.match(res.prompt, /Fix allowlist/);
  assert.equal(res.counts.thoughts, 1);
  assert.equal(res.counts.tools, 1);
  assert.equal(res.counts.messages, 1);
  assert.equal(res.timeline.find((x) => x.kind === "tool").output, "Made 1 replacement in model.js");
  assert.equal(res.timeline.find((x) => x.kind === "board").isFinal, true);
});

test("HTTP route enforces same-origin and observed-child scoping including group lanes", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-native-act-http-"));
  const codexRoot = path.join(root, ".codex", "sessions");
  const childId = "01a2395f-f30e-7d21-ae2c-111111111111";
  const otherChildId = "01a2395f-f30e-7d21-ae2c-222222222222";
  const parentId = "01a2395f-86ca-77b2-a756-000000000001";
  for (const cid of [childId, otherChildId]) {
    writeJsonl(path.join(codexRoot, "2026", "12", "03", `rollout-${cid}.jsonl`), [
      { timestamp: "2026-12-03T00:00:00Z", type: "session_meta", payload: { id: cid, parent_thread_id: parentId } },
      { timestamp: "2026-12-03T00:00:01Z", type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "DONE_" + cid }] } },
    ]);
  }
  const relay = createRelay({
    dataDir: path.join(root, "data"),
    noModelCalls: true,
    resolveEngines: () => [],
    integrationEnv: {},
    skillRoots: [],
    mcpSources: [],
    nativeHistory: { roots: { codex: [], grok: [], claude: [], kimi: [], pi: [] }, home: path.join(root, "home") },
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
  });
  relay.nativeAgentActivity = createNativeAgentActivity({ codexRoots: [codexRoot], antigravityRoots: [] });
  const parentSession = relay.createSession({ engine: "codex", project: root });
  const laneSession = relay.createSession({ engine: "codex", project: root });
  laneSession.parentSessionId = parentSession.id;
  laneSession.messages.push({
    id: "m-lane", role: "agent", engine: "codex", status: "completed", text: "ok",
    execution: { items: [{ id: "it-1", type: "subAgentActivity", status: "completed", collaboration: { source: "codex-native", threadId: parentId, receiverThreadIds: [childId], agentsStates: { [childId]: { status: "completed" } } } }] },
  });
  parentSession.groupLanes = { codex: laneSession.id };

  const server = createAppServer({ relay, publicDir: path.join(__dirname, "../../v05"), port: 0 });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await relay.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const ok = await request(port, `/api/sessions/${parentSession.id}/native-agents/${childId}/activity`, { headers: { host: `127.0.0.1:${port}` } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.available, true);
  assert.equal(ok.json.timeline[0].text, "DONE_" + childId);

  const unobserved = await request(port, `/api/sessions/${parentSession.id}/native-agents/${otherChildId}/activity`, { headers: { host: `127.0.0.1:${port}` } });
  assert.equal(unobserved.status, 404);

  const crossOrigin = await request(port, `/api/sessions/${parentSession.id}/native-agents/${childId}/activity`, { headers: { host: `127.0.0.1:${port}`, origin: "https://evil.example" } });
  assert.equal(crossOrigin.status, 403);

  const wrongMethod = await request(port, `/api/sessions/${parentSession.id}/native-agents/${childId}/activity`, { method: "POST", headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}` } });
  assert.equal(wrongMethod.status, 405);
});

test("HTTP /api/sessions/:id/swarm exposes scoped swarm snapshot, plan, board posts, and enables activity fallback without collaboration metadata", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-swarm-http-"));
  const agyRoot = path.join(root, "antigravity-cli");
  const parentId = "d18df11b-fc56-406c-b1e2-a1b2f1f351bb";
  const workerConv = "48913314-edb6-4177-9e33-9a7ac8dbc690";
  const swarmDir = path.join(agyRoot, "brain", parentId, ".system_generated", "swarm");
  fs.mkdirSync(swarmDir, { recursive: true });
  fs.writeFileSync(path.join(swarmDir, "swarm.json"), JSON.stringify({ version: 1, backend: "local", swarm_id: parentId, created_at: "2026-12-03T09:40:41Z" }), "utf8");
  fs.writeFileSync(path.join(swarmDir, "members.json"), JSON.stringify({
    title: "MH Swarm Demo",
    members: {
      coordinator: { conversation_id: parentId, role: "coordinator", wake_mode: "working", phase: "RUNNING", killed: false, model: "gemini-4-neon-xhigh" },
      "frontend-audit": { conversation_id: workerConv, role: "worker", wake_mode: "mentions", phase: "RUNNING", killed: false, model: "gemini-4-neon-xhigh", last_read_seq: 6 },
      monitor: { conversation_id: "dc466981-e8fa-47e5-8ca1-5a387a6b11c8", role: "worker", wake_mode: "anything", phase: "RUNNING", killed: false, model: "gemini-4-neon-xhigh" },
    },
  }), "utf8");
  fs.writeFileSync(path.join(swarmDir, "plan.json"), JSON.stringify({
    goal: { title: "Audit workspace", line: "Inspect frontend and backend in parallel." },
    tasks: { "frontend-audit": "Audit v05 UI", monitor: "Watch for stalls" },
    threads: [{ id: "t-1", title: "Audit", goal: "Check UI", tasks: ["frontend-audit"] }],
  }), "utf8");
  writeJsonl(path.join(swarmDir, "board.jsonl"), [
    { seq: 1, agent: "coordinator", text: "@frontend-audit Please audit UI and reply with @coordinator [done] summary.", time: "2026-12-03 17:41:00" },
    { seq: 2, agent: "frontend-audit", text: "@coordinator [done] Audited v05 UI.", time: "2026-12-03 17:45:00" },
    { seq: 3, agent: "coordinator", text: "[done] All finished.", time: "2026-12-03 17:46:00" },
  ]);
  writeJsonl(path.join(agyRoot, "brain", workerConv, ".system_generated", "logs", "transcript.jsonl"), [
    { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-03T09:42:00Z", model: "gemini-4-neon-xhigh", thinking: "Inspecting v05.", tool_calls: [{ name: "read_file", args: { Path: "\"D:\\\\repo\\\\v05\\\\js\\\\model.js\"" } }] },
  ]);

  const relay = createRelay({
    dataDir: path.join(root, "data"),
    noModelCalls: true,
    resolveEngines: () => [],
    integrationEnv: {},
    skillRoots: [],
    mcpSources: [],
    nativeHistory: { roots: { codex: [], grok: [], claude: [], kimi: [], pi: [] }, home: path.join(root, "home") },
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
  });
  relay.nativeAgentActivity = createNativeAgentActivity({ codexRoots: [], antigravityRoots: [agyRoot] });

  const parentSession = relay.createSession({ engine: "antigravity", project: root });
  const laneSession = relay.createSession({ engine: "antigravity", project: root });
  laneSession.parentSessionId = parentSession.id;
  laneSession.nativeId = parentId;
  laneSession.nativeIds = { antigravity: parentId };
  // Persisted Run swarm item WITHOUT collaboration (simulating pre-fix state.json)
  laneSession.messages.push({
    id: "m-swarm", role: "agent", engine: "antigravity", status: "completed", text: "done",
    nativeRun: { engine: "antigravity", protocol: "acp", nativeId: parentId },
    execution: { items: [{ id: "call-1", type: "other", title: "Run swarm", status: "completed" }] },
  });
  parentSession.groupLanes = { agy: laneSession.id };
  const otherSession = relay.createSession({ engine: "codex", project: root });

  const server = createAppServer({ relay, publicDir: path.join(__dirname, "../../v05"), port: 0 });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await relay.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const sw = await request(port, `/api/sessions/${parentSession.id}/swarm`, { headers: { host: `127.0.0.1:${port}` } });
  assert.equal(sw.status, 200);
  assert.equal(sw.json.available, true);
  assert.equal(sw.json.title, "MH Swarm Demo");
  assert.equal(sw.json.status, "completed");
  assert.equal(sw.json.members.length, 2);
  const fe = sw.json.members.find((m) => m.name === "frontend-audit");
  assert.equal(fe.state, "done");
  assert.equal(fe.task, "Audit v05 UI");
  assert.equal(sw.json.posts[0].isDone, false, "brief mentioning [done] mid-text must not be flagged isDone");
  assert.equal(sw.json.posts[1].isDone, true);
  assert.equal(sw.json.posts[2].isDone, true);

  // Worker activity works via members.json fallback even without persisted collaboration metadata
  const act = await request(port, `/api/sessions/${parentSession.id}/native-agents/${encodeURIComponent("swarm:frontend-audit")}/activity`, { headers: { host: `127.0.0.1:${port}` } });
  assert.equal(act.status, 200);
  assert.equal(act.json.available, true);
  assert.equal(act.json.counts.thoughts, 1);

  // Unrelated session cannot read another session's swarm
  const none = await request(port, `/api/sessions/${otherSession.id}/swarm`, { headers: { host: `127.0.0.1:${port}` } });
  assert.equal(none.status, 200);
  assert.equal(none.json.available, false);

  const crossOrigin = await request(port, `/api/sessions/${parentSession.id}/swarm`, { headers: { host: `127.0.0.1:${port}`, origin: "https://evil.example" } });
  assert.equal(crossOrigin.status, 403);

  const wrongMethod = await request(port, `/api/sessions/${parentSession.id}/swarm`, { method: "POST", headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}` } });
  assert.equal(wrongMethod.status, 405);
});
