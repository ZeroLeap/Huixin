"use strict";
// Current product HTTP/Relay/scheduler + pinned SDK. Only provider SSE is fake.
const { test } = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs/promises"), os = require("node:os"), path = require("node:path");
const { PiSdkAdapter, detectPiRuntime } = require("../adapters/pi-sdk");
const { createRelay } = require("../../app/lib/relay");
const { createAppServer } = require("../../app/lib/http");
const runtimePath = path.resolve(__dirname, "../../runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
const OLD = "ORIGINAL_EVIDENCE_ALPHA", NEW = "CURRENT_EVIDENCE_BETA", MODEL = "synthetic-immutable-evidence";
const delta = (value, finish_reason = null) => ({ id: "evidence", choices: [{ index: 0, delta: value, finish_reason }] });
const sse = rows => new Response(rows.map(row => `data: ${JSON.stringify(row)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
const answer = text => sse([delta({ content: text }), delta({}, "stop")]);
const tool = (name, args, id) => sse([delta({ tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }), delta({}, "tool_calls")]);

test("read A, write B, compact at turn four, retrieve A immutably and resume the same native owner", { skip: !detectPiRuntime(runtimePath).compatible }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-immutable-four-turn-")), project = path.join(root, "project"), dataDir = path.join(root, "data");
  await fs.mkdir(project); await fs.writeFile(path.join(project, "evidence.txt"), OLD + "\n" + "original data\n".repeat(300));
  const source = { id: "synthetic-source", revision: 1, api: "openai-completions", baseUrl: "https://synthetic.invalid/v1",
    models: [{ id: MODEL, input: ["text"], reasoning: { mode: "disabled" } }] };
  const modelSources = { get: id => id === source.id ? source : null, resolve: async () => ({ ...source, apiKey: "synthetic-evidence-key" }), getModels: async () => source.models, list: async () => [] };
  const scanner = { peek: () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), close: async () => {} };
  let relay, server, origin, turn = 0, stage = 0, reference;
  const payloads = [], adapters = [];
  const provider = async (_url, init) => {
    const payload = JSON.parse(init.body); payloads.push({ turn, stage, payload });
    assert.ok(payload.tools.some(item => item.function.name === "mh_read_tool_result"));
    if (turn === 1 && stage++ === 0) return tool("mh_read_file", { path: "evidence.txt" }, "read-original");
    if (turn === 2 && stage++ === 0) return tool("mh_write_file", { path: "evidence.txt", content: NEW + "\n" }, "replace-current");
    if (turn === 3) assert.ok(JSON.stringify(payload).includes(OLD), "normal recent-three-turn control keeps original evidence");
    if ([4, 5].includes(turn) && stage++ === 0) {
      const old = payload.messages.find(message => message.role === "tool" && message.tool_call_id === "read-original");
      assert.ok(old, "old tool identity stays in actual request");
      assert.equal(JSON.stringify(old).includes(OLD), false, "old content is compacted rather than resent without a bound");
      assert.match(String(old.content), /mh_read_tool_result/);
      const found = String(old.content).match(/ev_[a-f0-9]{64}/)?.[0];
      assert.ok(found, "turn four must carry an immutable reference rather than a mutable file path");
      if (reference) assert.equal(found, reference); else reference = found;
      return tool("mh_read_tool_result", { reference, offset: 0, limit: 1024 }, `recover-${turn}`);
    }
    if ([4, 5].includes(turn)) {
      const retrieved = payload.messages.find(message => message.role === "tool" && message.tool_call_id === `recover-${turn}`);
      assert.match(String(retrieved?.content), new RegExp(OLD));
      assert.equal(String(retrieved.content).includes(NEW), false);
      assert.ok(Buffer.byteLength(String(retrieved.content)) < 1800, "retrieval keeps the requested page budget");
    }
    return answer(`Synthetic turn ${turn} done without restating the source evidence.`);
  };
  const options = { dataDir, modelSources, resolveEngines: () => [], harnessScanner: scanner, engineScanner: scanner,
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false }, skillRoots: [], mcpSources: [], integrationEnv: {},
    nativeHistory: { home: path.join(root, "empty-home"), env: {}, roots: {} }, libraryHome: path.join(root, "empty-home"),
    createPi: opts => { const adapter = new PiSdkAdapter({ ...opts, runtimePath, toolResultProjection: "legacy-v1", recoveryTransport: { fetch: provider } }); adapters.push(adapter); return adapter; } };
  async function open() {
    relay = createRelay(options); relay.patchSettings({ autoCollectArtifacts: false, idleRuntimeTtlMs: 600000 });
    server = createAppServer({ relay, publicDir: path.resolve(__dirname, "../../v05"), port: 0 });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve)); assert.notEqual(server.address().port, 8787);
    origin = `http://127.0.0.1:${server.address().port}`;
  }
  async function close() { if (relay) { await relay.close(); relay = null; } if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); server = null; } }
  async function request(method, url, body) {
    const response = await fetch(origin + url, { method, headers: { origin, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const result = await response.json(); assert.equal(response.ok, true, JSON.stringify(result)); return result;
  }
  async function send(id) {
    stage = 0;
    const accepted = await request("POST", `/api/sessions/${id}/messages`, { text: `Synthetic user turn ${turn}: compare retained original evidence when requested.`, async: true });
    for (let i = 0; i < 600; i++) {
      const task = await request("GET", `/api/tasks/${accepted.task.id}`);
      if (["completed", "failed", "interrupted"].includes(task.status)) { assert.equal(task.status, "completed", task.error); return task; }
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail("isolated evidence task did not finish");
  }
  t.after(async () => { await close(); assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); assert.match(path.basename(root), /^mh-immutable-four-turn-/); await fs.rm(root, { recursive: true, force: true }); });
  await open();
  const session = await request("POST", "/api/sessions", { engine: "pi", project, model: MODEL, sourceConnectionId: source.id, executionMode: "full" });
  const tasks = [];
  for (turn = 1; turn <= 4; turn++) tasks.push(await send(session.id));
  assert.equal(await fs.readFile(path.join(project, "evidence.txt"), "utf8"), NEW + "\n");
  const first = await request("GET", `/api/sessions/${session.id}`), native = first.nativeIds.pi;
  const originalTool = adapters[0].session.messages.find(message => message.role === "toolResult" && message.toolCallId === "read-original");
  assert.equal(originalTool.details.toolEvidence.ownerSessionId, native);
  assert.equal(originalTool.details.toolEvidence.mhSessionId, session.id);
  assert.equal(originalTool.details.toolEvidence.taskId, tasks[0].id);
  assert.ok(JSON.stringify(originalTool.content).includes(OLD), "canonical SDK transcript stays intact");
  await close(); await open(); turn = 5; await send(session.id);
  const resumed = await request("GET", `/api/sessions/${session.id}`); assert.equal(resumed.nativeIds.pi, native);
  assert.equal(adapters.length, 2); assert.equal(adapters[1].sessionId, native);
  assert.equal(payloads.filter(item => item.turn === 4).length, 2);
});
