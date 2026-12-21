"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");

const { createRelay } = require("../lib/relay");
const { createModelSources, createMemoryVault } = require("../lib/model-sources");
const { engineCapabilities } = require("../lib/engine-capabilities");
const { ClaudeSession } = require("../lib/claude-acp-shim");
const { executionFromEvents } = require("../lib/turn-view");
const { PiSdkAdapter, detectPiRuntime } = require("../../probes/adapters/pi-sdk");

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
  "base64",
);

function sseJson(obj) {
  return new Response(`data: ${JSON.stringify(obj)}\n\ndata: [DONE]\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

test("Stage 4A: same-source Pi large->small window native setModel + pre-compaction, broken old model capsule fallback, and Pi->Codex->Pi workspace stale-basis sync", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-stage4-handoff-"));
  const project = path.join(dir, "project");
  fs.mkdirSync(path.join(project, "src"), { recursive: true });
  const targetFile = path.join(project, "src", "config.js");
  fs.writeFileSync(targetFile, "module.exports = { port: 3000 };\n", "utf8");

  const sources = createModelSources({ dataDir: path.join(dir, "sources"), vault: createMemoryVault() });
  const sourceA = await sources.upsert({
    name: "Source A",
    kind: "openai-compatible",
    executionTopology: "unknown",
    api: "openai-completions",
    baseUrl: "https://source-a.invalid/v1",
    credential: "sk-test-a",
    models: [
      { id: "gpt-5.4", name: "GPT 5.4 Large", input: ["text", "image"], reasoning: { mode: "disabled" } },
      { id: "small-32k", name: "Small 32K", input: ["text", "image"], reasoning: { mode: "disabled" } },
    ],
  });
  const sourceB = await sources.upsert({
    name: "Source B",
    kind: "openai-compatible",
    executionTopology: "unknown",
    api: "openai-completions",
    baseUrl: "https://source-b.invalid/v1",
    credential: "sk-test-b",
    models: [
      { id: "rescue-model", name: "Rescue Model", input: ["text", "image"], reasoning: { mode: "disabled" } },
    ],
  });

  const piCalls = [];
  const codexTurns = [];
  let failCompaction = false;
  let failNextPiPrompt = false;

  const runtimePath = path.resolve(__dirname, "../../runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
  const detection = detectPiRuntime(runtimePath);
  assert.equal(detection.installed && detection.compatible, true, "Pi SDK 1.4.0 must be installed");

  const mockFetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}"));
    const allText = JSON.stringify(body.messages || []);
    const isCompaction = allText.includes("Context checkpoint") || allText.includes("Switching to a model with contextWindow=");
    piCalls.push({ model: body.model, isCompaction, body });
    if (isCompaction && failCompaction) {
      return new Response(JSON.stringify({ error: { message: "Old model 503 overloaded during compaction" } }), {
        status: 503,
        headers: { "content-type": "application/json" },
      });
    }
    if (!isCompaction && failNextPiPrompt) {
      return new Response(JSON.stringify({ error: { message: "Upstream model unavailable (500)" } }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    }
    if (isCompaction) {
      return sseJson({
        id: `cmp_${piCalls.length}`,
        object: "chat.completion.chunk",
        model: body.model,
        choices: [{
          index: 0,
          delta: { role: "assistant", content: "## Summary\nPreserved user goal, constraints, config.js port=3000, and pending verification." },
          finish_reason: "stop",
        }],
        usage: { prompt_tokens: 1800, completion_tokens: 120, total_tokens: 1920 },
      });
    }
    // On first turn of gpt-5.4, call mh_read_file("src/config.js") first so workspaceBasis records it!
    const hasToolResult = (body.messages || []).some(m => m.role === "tool");
    if (body.model === "gpt-5.4" && !hasToolResult && piCalls.filter(c => !c.isCompaction).length === 1) {
      return sseJson({
        id: `call_${piCalls.length}`,
        object: "chat.completion.chunk",
        model: body.model,
        choices: [{
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [{ index: 0, id: "tc_read_cfg", type: "function", function: { name: "mh_read_file", arguments: JSON.stringify({ path: "src/config.js" }) } }],
          },
          finish_reason: "tool_calls",
        }],
        usage: { prompt_tokens: 21000, completion_tokens: 80, total_tokens: 21080 },
      });
    }
    return sseJson({
      id: `ans_${piCalls.length}`,
      object: "chat.completion.chunk",
      model: body.model,
      choices: [{
        index: 0,
        delta: { role: "assistant", content: `Completed by ${body.model}.` },
        finish_reason: "stop",
      }],
      usage: { prompt_tokens: body.model === "gpt-5.4" ? 22500 : 2200, completion_tokens: 60, total_tokens: body.model === "gpt-5.4" ? 22560 : 2260 },
    });
  };

  let codexThreadSeq = 0;
  const relay = createRelay({
    dataDir: path.join(dir, "data"),
    modelSources: sources,
    schedules: { timer: false },
    artifactTimer: false,
    resolveEngines: () => [{ id: "codex", name: "Codex", found: true }],
    createPi: (opts) => new PiSdkAdapter({
      ...opts,
      runtimePath,
      sessionRoot: path.join(dir, "pi-sessions"),
      recoveryTransport: { fetch: mockFetch, sleep: async () => {}, random: () => 0 },
    }),
    createCodex: (opts) => ({
      async start() {},
      async initialize() {},
      async close() {},
      async threadStart() { return { thread: { id: `codex_thr_${++codexThreadSeq}` } }; },
      async threadResume(p) { return { thread: { id: p.threadId } }; },
      async runTurn(p) {
        codexTurns.push(p);
        const turnId = `cturn_${codexTurns.length}`;
        opts.onEvent({ type: "notification", method: "turn/started", params: { threadId: p.threadId, turn: { id: turnId, status: "inProgress" } } });
        // Codex modifies src/config.js on disk during Turn 2!
        fs.writeFileSync(targetFile, "module.exports = { port: 9090, tls: true };\n", "utf8");
        opts.onEvent({
          type: "notification",
          method: "item/completed",
          params: {
            threadId: p.threadId,
            turnId,
            item: { id: "fc_1", type: "fileChange", status: "completed", changes: [{ path: "src/config.js", kind: "update", diff: "-port: 3000\n+port: 9090, tls: true" }] },
          },
        });
        opts.onEvent({ type: "notification", method: "turn/completed", params: { threadId: p.threadId, turn: { id: turnId, status: "completed" } } });
        return { status: "completed", completed: { id: turnId, status: "completed" }, text: "Codex updated src/config.js to port 9090 with TLS.", turnId, executionEnded: true };
      },
    }),
  });
  relay.patchSettings({ autoCollectArtifacts: false });
  t.after(async () => {
    await relay.close().catch(() => {});
    await sources.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1. Start session on Pi gpt-5.4, attach an image + draft, run 2 turns so transcript has real multi-turn history (> keepRecentTokens)
  const session = relay.createSession({
    project,
    engine: "pi",
    sourceConnectionId: sourceA.id,
    sourceConnectionRevision: sourceA.revision,
    model: "gpt-5.4",
    executionMode: "project",
  });
  const imgAtt = relay.addAttachment(session.id, { name: "arch.png", mime: "image/png", data: PNG_1X1.toString("base64") });
  await relay.send(session.id, "请读取 src/config.js 并结合架构图记录主目标：端口必须安全配置。\n" + "历史背景补充：".repeat(6000), { attachments: [imgAtt.id] });
  await relay.send(session.id, "补充第二轮分析记录，准备后续切换到小窗口模型继续验证。");
  const firstNativePiId = relay.getSession(session.id).nativeIds.pi;
  assert.ok(firstNativePiId, "Pi native session ID created");
  assert.ok(relay.getSession(session.id).messages.at(-1).workspaceBasis?.files?.["src/config.js"]?.sha256, "workspaceBasis recorded sha256 of src/config.js");

  // Add an unsent draft + draft image attachment before switching models
  const draftImg = relay.addAttachment(session.id, { name: "draft-ref.png", mime: "image/png", data: PNG_1X1.toString("base64") });
  relay.patchSession(session.id, { draft: "切换模型后保留的未发送草稿" });

  // 2. Same-source switch from gpt-5.4 (used ~22.5k tokens) -> small-32k (32k window, trigger 16384):
  //    Should trigger pre-compaction on gpt-5.4 and native setModel("small-32k") on SAME session.id and SAME nativeId!
  const sw1 = await relay.switchExecutionBinding(session.id, {
    engine: "pi",
    sourceConnectionId: sourceA.id,
    sourceConnectionRevision: sourceA.revision,
    model: "small-32k",
    executionMode: "project",
  });
  assert.equal(sw1.switched, true);
  assert.equal(sw1.mode, "same_source_native_switch");
  assert.equal(sw1.preCompaction?.attempted, true);
  assert.ok(["completed", "already_compact"].includes(sw1.preCompaction?.status), `unexpected preCompaction status: ${sw1.preCompaction?.status}`);
  assert.equal(relay.getSession(session.id).nativeIds.pi, firstNativePiId, "same-source model switch keeps exact native Pi session");
  assert.equal(relay.getSession(session.id).draft, "切换模型后保留的未发送草稿", "draft preserved across in-window switch");
  assert.equal(relay.getSession(session.id).draftAttachments.some(a => a.id === draftImg.id), true, "draft image attachment preserved");

  await relay.send(session.id, "确认当前模型状态", { keepDraft: true });
  assert.equal(piCalls.at(-1).model, "small-32k");
  assert.equal(relay.getSession(session.id).messages.at(-1).confirmedModel, "small-32k");

  // 3. Pi -> Codex -> Pi round-trip: Codex modifies src/config.js on disk, then switch back to Pi and send bare "继续"
  const swToCodex = await relay.switchExecutionBinding(session.id, { engine: "codex", executionMode: "project" });
  assert.equal(swToCodex.mode, "new_native_binding");
  await relay.send(session.id, "把端口改成 9090 并开启 TLS", { keepDraft: true });
  assert.equal(codexTurns.length, 1);

  const swBackToPi = await relay.switchExecutionBinding(session.id, {
    engine: "pi",
    sourceConnectionId: sourceA.id,
    sourceConnectionRevision: sourceA.revision,
    model: "small-32k",
    executionMode: "project",
  });
  assert.equal(swBackToPi.switched, true);
  assert.equal(relay.getSession(session.id).nativeIds.pi, firstNativePiId, "returning to Pi restores its exact native session");

  await relay.send(session.id, "继续", { keepDraft: true });
  const piReturnPayload = JSON.stringify(piCalls.at(-1).body.messages);
  assert.match(piReturnPayload, /切回执行同步：离开期间的任务与工作区文件变化/, "returning to Pi injects interim workspace delta");
  assert.match(piReturnPayload, /src\/config\.js.*过时依据/, "flags src/config.js as stale basis requiring re-read");
  assert.match(piReturnPayload, /Codex updated src\/config\.js/, "includes interim Codex turn outcome");

  // 4. Old model fails (500) + compaction also fails -> switch to Source B rescue-model using checkpoints/evidence WITHOUT calling broken old model!
  failNextPiPrompt = true;
  await relay.send(session.id, "执行下一步验证", { keepDraft: true });
  failNextPiPrompt = false;
  const failedReply = relay.getSession(session.id).messages.at(-1);
  assert.equal(failedReply.status, "failed");
  assert.equal(failedReply.executionEnded, true);

  const callsBeforeRescueSwitch = piCalls.length;
  const swRescue = await relay.switchExecutionBinding(session.id, {
    engine: "pi",
    sourceConnectionId: sourceB.id,
    sourceConnectionRevision: sourceB.revision,
    model: "rescue-model",
    executionMode: "project",
    reason: "broken_model_fallback",
  });
  assert.equal(piCalls.length, callsBeforeRescueSwitch, "switching away from broken model does NOT call broken model to summarize");
  assert.equal(swRescue.mode, "new_pi_binding");
  assert.ok(swRescue.handoffCapsule?.id, "structured handoff capsule generated from checkpoints and evidence");
  assert.equal(swRescue.handoffCapsule.structured.unresolvedFailure?.status, "failed", "failed verification preserved as unresolved, never marked completed");

  await relay.send(session.id, "在救援模型上继续完成任务");
  assert.equal(piCalls.at(-1).model, "rescue-model");
  assert.notEqual(relay.getSession(session.id).nativeIds.pi, firstNativePiId, "cross-source switch creates a new native Pi session while keeping same MH session window");
  const rescuePayload = JSON.stringify(piCalls.at(-1).body.messages);
  assert.match(rescuePayload, /执行权交接包/, "rescue model receives structured handoff capsule");
  assert.match(rescuePayload, /端口必须安全配置/, "main goal preserved in capsule");
  assert.match(rescuePayload, /上一执行未完成项/, "broken turn failure context preserved accurately");
});

test("Stage 4B: unconfirmed write-lock guard + accepted/completed/unknown delivery reconciliation", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-stage4-locks-"));
  const sharedProject = path.join(dir, "shared-workspace");
  fs.mkdirSync(sharedProject, { recursive: true });

  let holdResolve;
  const relay = createRelay({
    dataDir: path.join(dir, "data"),
    schedules: { timer: false },
    artifactTimer: false,
    resolveEngines: () => [{ id: "codex", name: "Codex", found: true }, { id: "grok", name: "Grok", found: true }],
    createCodex: (opts) => ({
      async start() {},
      async initialize() {},
      async close() { return { closeRequested: true, exited: true, processExitConfirmed: true }; },
      async threadStart() { return { thread: { id: "codex_lock_1" } }; },
      async threadResume(p) { return { thread: { id: p.threadId } }; },
      async runTurn(p) {
        opts.onEvent({ type: "notification", method: "turn/started", params: { threadId: p.threadId, turn: { id: "t_unconf", status: "inProgress" } } });
        return await new Promise(resolve => { holdResolve = resolve; });
      },
    }),
    createGrok: () => ({
      async start() {},
      async initialize() {},
      async close() {},
      async sessionNew() { return { sessionId: "grok_1" }; },
      async sessionPrompt() { return { stopReason: "end_turn", text: "grok ok" }; },
    }),
  });
  relay.patchSettings({ autoCollectArtifacts: false, maxConcurrentTasks: 4, maxConcurrentPerEngine: 4 });
  t.after(async () => {
    await relay.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const s1 = relay.createSession({ project: sharedProject, engine: "codex", executionMode: "project" });
  const s2 = relay.createSession({ project: sharedProject, engine: "grok", executionMode: "read-only" });

  // Enqueue with explicit clientRequestId
  const task1 = relay.enqueueTask({ sessionId: s1.id, text: "修改共享目录文件", clientRequestId: "req_lock_1" });
  while (!holdResolve) await new Promise(r => setTimeout(r, 10));

  // While running after turn/started: deliveryState is "accepted"
  const liveCheck = relay.reconcileDelivery(s1.id, { clientRequestId: "req_lock_1" });
  assert.equal(liveCheck.deliveryState, "accepted");
  assert.equal(liveCheck.canReplaySafely, false);

  // Simulate transport loss without native terminal confirmation -> executionEnded: null -> stopState: "unconfirmed"
  holdResolve({ failed: true, waitError: "transport disconnected mid-write", executionEnded: null });
  while (relay.getSession(s1.id).stopState !== "unconfirmed") await new Promise(r => setTimeout(r, 10));

  // Delivery state is now "unknown", and replay / resume is refused!
  const unknownCheck = relay.reconcileDelivery(s1.id, { clientRequestId: "req_lock_1" });
  assert.equal(unknownCheck.deliveryState, "unknown");
  assert.equal(unknownCheck.canReplaySafely, false);
  assert.equal(unknownCheck.requiresConfirmation, true);
  assert.throws(() => relay.resumeTask(task1.id, {}), /尚未确认/);

  // Switching s1 to grok while s1 is unconfirmed is blocked (409 WRITE_LOCK_HELD_BY_UNCONFIRMED)
  await assert.rejects(
    relay.switchExecutionBinding(s1.id, { engine: "grok", executionMode: "project" }),
    (err) => err.statusCode === 409 && err.code === "WRITE_LOCK_HELD_BY_UNCONFIRMED",
  );

  // Another independent session s2 on the same project is not blocked by s1's lock
  const s2Switched = await relay.switchExecutionBinding(s2.id, { engine: "grok", executionMode: "project" });
  assert.equal(s2Switched.switched, true);
  await relay.send(s2.id, "同项目独立对话不受阻塞");
  assert.equal(relay.getSession(s2.id).messages.at(-1).deliveryState, "completed");

  // Once s1's execution end is explicitly confirmed, s1's own lock releases and deliveryState becomes "confirmed_ended"
  await relay.confirmExecutionEnded(s1.id);
  const settledCheck = relay.reconcileDelivery(s1.id, { clientRequestId: "req_lock_1" });
  assert.equal(settledCheck.deliveryState, "confirmed_ended");
  assert.equal(settledCheck.executionEnded, true);

  const s1Switched = await relay.switchExecutionBinding(s1.id, { engine: "grok", executionMode: "project" });
  assert.equal(s1Switched.switched, true);
});

test("Stage 4C: 4D subagentCapabilities + Claude Code native Task projection & idempotent reload without fabrication", async () => {
  const piCaps = engineCapabilities("pi-sdk", { capabilities: { managedSubagents: true, image: true } }, "pi");
  const codexCaps = engineCapabilities("codex", null, "codex");
  const claudeCaps = engineCapabilities("acp", { agentCapabilities: () => ({ loadSession: true }) }, "claude");
  const dshCaps = engineCapabilities("acp", { agentCapabilities: () => ({ sessionCapabilities: { resume: true } }) }, "dsh");

  assert.deepEqual(piCaps.subagentCapabilities, {
    supported: true, hostCreate: true, observable: true, controllable: true,
    provenance: "host", detailSource: "mh-managed", emptyStateNote: null,
  });
  assert.deepEqual(codexCaps.subagentCapabilities, {
    supported: true, hostCreate: false, observable: true, controllable: false,
    provenance: "native", detailSource: "codex-collab-events", emptyStateNote: null,
  });
  assert.deepEqual(claudeCaps.subagentCapabilities, {
    supported: true, hostCreate: false, observable: true, controllable: false,
    provenance: "native", detailSource: "claude-task-events", emptyStateNote: null,
  });
  assert.equal(dshCaps.nativeSubAgents, false);
  assert.deepEqual(dshCaps.subagentCapabilities, {
    supported: true, hostCreate: false, observable: false, controllable: false,
    provenance: "native", detailSource: "none", emptyStateNote: "该运行时未提供子任务明细",
  });

  // Verify ClaudeSession emits _meta.claudeSubagent ONLY for real Task/Agent tool_use and never fabricates from assistant prose
  const cid = "22e78199-5bef-488d-8c5e-4e52f309ba7a";
  const notifications = [];
  const writes = [];
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {};
  child.stdin.on("data", b => { for (const l of b.toString().trim().split("\n")) writes.push(JSON.parse(l)); });
  const claude = new ClaudeSession({ id: cid, command: "claude.exe", notify: e => notifications.push(e), spawn: () => child });
  const startP = claude.start();
  claude.receive({ type: "control_response", response: { subtype: "success", request_id: writes[0].request_id, response: { models: [] } } });
  await startP;

  const turnP = claude.prompt([{ type: "text", text: "Audit security" }]);
  // Prose mentioning subagents must NEVER fabricate a subagent item!
  claude.receive({
    type: "assistant",
    session_id: cid,
    message: {
      model: "claude-sonnet-4-5",
      content: [
        { type: "text", text: "我将派出一个子代理检查鉴权模块。" },
        { type: "tool_use", id: "toolu_sub_1", name: "Task", input: { description: "审计 auth 模块", subagent_type: "Explore", prompt: "Inspect auth.js", model: "haiku" } },
      ],
    },
  });
  // Child internal text with parent_tool_use_id must not leak into parent text
  claude.receive({
    type: "assistant",
    session_id: cid,
    parent_tool_use_id: "toolu_sub_1",
    message: { content: [{ type: "text", text: "Child internal monologue" }] },
  });
  // Subagent tool_result arrives
  claude.receive({
    type: "user",
    session_id: cid,
    message: {
      content: [{ type: "tool_result", tool_use_id: "toolu_sub_1", is_error: false, content: [{ type: "text", text: "Found 0 vulnerabilities in auth.js" }] }],
    },
  });
  claude.receive({ type: "result", session_id: cid, subtype: "success" });
  await turnP;
  claude.close();

  const wireEvents = notifications.map(n => ({ type: "notification", ...n }));
  const execOnce = executionFromEvents("claude", wireEvents, { sessionId: cid }, "acp");
  // Re-projecting (e.g. refresh / reconnect) with duplicated notifications is idempotent by toolCallId!
  const execReloaded = executionFromEvents("claude", [...wireEvents, ...wireEvents], { sessionId: cid }, "acp");
  assert.equal(execOnce.items.length, 1);
  assert.equal(execReloaded.items.length, 1, "refresh/reconnect never duplicates native subagent items");
  assert.equal(execReloaded.items[0].collaboration.source, "claude-native");
  assert.equal(execReloaded.items[0].collaboration.provenance, "native");
  assert.equal(execReloaded.items[0].collaboration.controllable, false);
  assert.equal(execReloaded.items[0].collaboration.description, "审计 auth 模块");
  assert.equal(execReloaded.items[0].collaboration.model, "haiku");
  assert.equal(execReloaded.items[0].collaboration.status, "completed");
  assert.equal(execReloaded.items[0].collaboration.message, "Found 0 vulnerabilities in auth.js");
});
