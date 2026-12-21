"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { createRelay } = require("../lib/relay");
const { migrateState } = require("../lib/store");
const { createRestrictedTools } = require("../../probes/adapters/pi-tools");
const { tmpDir, waitUntil } = require("./helpers");

// Minimal valid 2x2 PNG bytes
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAADklEQVR4nGP4z8DAwMAAAggB/1f3sAAAAABJRU5ErkJggg==",
  "base64"
);

test("Module 1: migrateState compacts bloated historical tool outputs >10x while keeping text, thoughts, diffs and collaboration", () => {
  const giantOutput = "LINE_START_" + "x".repeat(180000) + "_LINE_END";
  const raw = {
    version: 1,
    sessions: {
      s1: {
        id: "s1",
        engine: "pi",
        project: "D:/synthetic/project",
        messages: [
          { id: "u1", role: "user", text: "keep user prompt" },
          {
            id: "a1",
            role: "agent",
            engine: "pi",
            status: "completed",
            text: "keep final answer",
            execution: {
              thoughts: [{ id: "t1", text: "keep thought" }],
              items: [{
                id: "call_1",
                type: "read",
                title: "big.js",
                detail: giantOutput,
                output: giantOutput,
                files: [{ path: "big.js", diff: "@@ -1 +1 @@\n-old\n+new" }],
                collaboration: { source: "pi-managed", tool: "mh_delegate_tasks", children: [{ title: "Audit", status: "completed" }] },
                status: "done",
              }],
            },
            tools: [{ id: "call_1", kind: "read", summary: "big.js", detail: giantOutput, output: giantOutput, status: "done" }],
          },
        ],
      },
    },
  };
  const beforeBytes = Buffer.byteLength(JSON.stringify(raw));
  const migrated = migrateState(raw);
  const afterBytes = Buffer.byteLength(JSON.stringify(migrated.sessions.s1));
  assert.ok(beforeBytes > 700000);
  assert.ok(afterBytes < 25000, `expected <25KB after compaction, got ${afterBytes}`);
  const item = migrated.sessions.s1.messages[1].execution.items[0];
  assert.match(item.output, /^LINE_START_/);
  assert.match(item.output, /_LINE_END$/);
  assert.match(item.output, /已折叠/);
  assert.equal(item.files[0].diff, "@@ -1 +1 @@\n-old\n+new");
  assert.equal(item.collaboration.children[0].title, "Audit");
  assert.equal(migrated.sessions.s1.messages[1].text, "keep final answer");
});

test("Module 1 & 6: instant blob image preview during send + sessionStatus 正在发送 + clean left/right chat rendering", () => {
  const createdBlobs = [], revokedBlobs = [];
  const URL = {
    createObjectURL(file) { const u = "blob:mh-local-" + (createdBlobs.length + 1); createdBlobs.push({ file, u }); return u; },
    revokeObjectURL(u) { revokedBlobs.push(u); },
  };
  const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const MH = {
    esc, rich: esc, icon: name => `[ic:${name}]`, tile: () => "[tile]", sym: () => "[sym]",
    engineName: String, effortLabel: String, modeLabel: String, tokens: String, basename: String,
    duration: ms => Math.round(ms / 1000) + " 秒",
    api: { get: async () => ({}), post: async () => ({}), qs: () => "", stream: () => () => {} },
    emit() {}, on: () => () => {}, actions: {},
  };
  const env = {
    window: { MH }, MH, URL, CSS: { escape: String },
    document: { hidden: false, addEventListener() {} },
    localStorage: { getItem: () => null },
    setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    Number, Date, Set, Map, WeakMap, console,
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../../v05/js/icons.js"), "utf8"), env);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../../v05/js/model.js"), "utf8"), env);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../../v05/js/agent-view.js"), "utf8"), env);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../../v05/js/overview.js"), "utf8"), env);

  const M = MH.model;
  const session = { id: "s_fast", engine: "pi", messages: [], draftAttachments: [] };
  M.sessions = [session];

  // 1) Optimistic preview with pasted File (before upload completes)
  const rawFileObj = { name: "paste.png", type: "image/png", size: 2048 };
  const pendingEntry = { key: "k1", file: rawFileObj, name: "paste.png", kind: "image", size: 2048, status: "pending" };
  M.beginSubmissionPreview("s_fast", { text: "优化界面", attachments: [pendingEntry] });

  assert.equal(M.sessionStatus(session).key, "running");
  assert.equal(M.sessionStatus(session).label, "正在发送");
  assert.equal(Object.hasOwn(pendingEntry, "preview"), false, "composer file entry must not be mutated");

  const msgs = M.threadMessages(session);
  assert.equal(msgs.length, 1);
  const userHtmlWhileUploading = MH.msg.userHtml(msgs[0]);
  assert.match(userHtmlWhileUploading, /<img src="blob:mh-local-1"/);
  assert.doesNotMatch(userHtmlWhileUploading, /class="um-img um-image-missing"/);

  // 2) Once upload assigns canonical id, re-preview switches to /api/files/ and revokes temporary blob URL
  const uploadedEntry = { ...pendingEntry, id: "a_0123456789abcdef", status: "ready" };
  M.beginSubmissionPreview("s_fast", { text: "优化界面", attachments: [uploadedEntry] });
  assert.deepEqual(revokedBlobs, ["blob:mh-local-1"]);
  const userHtmlAfterUpload = MH.msg.userHtml(M.threadMessages(session)[0]);
  assert.match(userHtmlAfterUpload, /<img src="\/api\/files\/a_0123456789abcdef"/);

  // 3) Clean assistant reply: no .am-head / [tile], thought shows "思考了 12s", no 阶段说明/最终答复 labels, Screenshot 8 subagent card
  session.managedInvocations = {
    inv1: {
      id: "inv1",
      parentTurnId: "turn_1",
      toolCallId: "tc_1",
      children: [
        { index: 0, sessionId: "child_1", title: "子代理 #1: Claude runtime review", role: "explore", status: "completed" },
        { index: 1, sessionId: "child_2", title: "Pi context review", role: "verify", status: "running" },
      ],
    },
  };
  M.children.set("child_2", {
    id: "child_2",
    parentSessionId: "s_fast",
    engine: "pi",
    title: "Pi context review",
    rev: 3,
    busy: true,
    messages: [{ id: "cm1", role: "agent", engine: "pi", status: "streaming", text: "正在扫描上下文预算代码" }],
  });
  M.tasks = [
    { id: "t_parent", sessionId: "s_fast", status: "completed", input: { text: "主任务" } },
    { id: "t_child_1", sessionId: "child_1", status: "completed", input: { text: "子任务内部提示词不应出现在父最近任务" } },
    { id: "t_child_2", sessionId: "child_2", status: "running", input: { text: "正在运行的子任务提示词" } },
  ];

  const agentMsg = {
    id: "am_1",
    turnId: "turn_1",
    role: "agent",
    engine: "pi",
    model: "gemini-4-argon-high",
    status: "completed",
    startedAt: "2026-11-17T00:00:00.000Z",
    finishedAt: "2026-11-17T00:00:12.000Z",
    execution: {
      thoughts: [{ id: "th_1", text: "Checking subagents" }],
      activity: [
        { id: "act_th", type: "thought", text: "Checking subagents", sequence: 1 },
        { id: "act_c", type: "text", text: "先启动两个子代理。", phase: "commentary", sequence: 2 },
        { id: "act_f", type: "text", text: "全部核查完毕。", phase: "final", sequence: 3 },
      ],
      finalText: "全部核查完毕。",
      finalActivityIds: ["act_f"],
      items: [],
    },
  };
  const agentRendered = MH.msg.agentHtml(agentMsg, { session, ui: {} });
  assert.doesNotMatch(agentRendered, /class="am-head"/);
  assert.doesNotMatch(agentRendered, /阶段说明|已收到的部分内容|<div class="am-activity-label">/);
  assert.doesNotMatch(agentRendered, /sa-sec-out|暂无输出/);
  assert.match(agentRendered, /思考了 12s/);
  assert.match(agentRendered, /正在扫描上下文预算代码/);
  assert.match(agentRendered, /Claude runtime review/);
  assert.match(agentRendered, /sa-glyph/);
  assert.match(agentRendered, /class="am-info"/);
  assert.doesNotMatch(agentRendered, /class="am-info sr-only"/);
  assert.ok(agentRendered.indexOf("思考了 12s") < agentRendered.indexOf("data-subagents-card"));
  assert.ok(agentRendered.indexOf("data-subagents-card") < agentRendered.indexOf("全部核查完毕。"));

  // 3b) Structured 目标任务 card + single-file read deduplication
  session.managedPlan = {
    ownerTurnId: "turn_1",
    steps: [
      { id: "p1", title: "并行检查 10 个模块", status: "in_progress" },
      { id: "p2", title: "检查 package.json", status: "in_progress" },
    ],
  };
  agentMsg.execution.items = [{
    id: "read_img_1",
    type: "mh_read_file",
    status: "completed",
    locations: [{ path: ".artifacts/ui-fixture/before/thread-top.png" }],
    reads: [{ path: ".artifacts/ui-fixture/before/thread-top.png" }],
    texts: ["[已加载图片文件 .artifacts/ui-fixture/before/thread-top.png (image/png, 1440x900, 168272 字节, sha256=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)]"],
  }];
  const withPlanRendered = MH.msg.agentHtml(agentMsg, { session, ui: { "am_1:activity:unplaced": true, "am_1:it:read_img_1": true } });
  assert.match(withPlanRendered, /目标任务/);
  assert.match(withPlanRendered, /task-list-ic/);
  assert.doesNotMatch(withPlanRendered, /<ul class="pr-list/);
  assert.match(withPlanRendered, /pr-media-card/);
  assert.match(withPlanRendered, /1440 × 900/);
  assert.match(withPlanRendered, /164 KB/);
  assert.doesNotMatch(withPlanRendered, /<pre class="pr-out">.*sha256=/);
  assert.doesNotMatch(withPlanRendered, /data-action="th-open-file"[^>]*thread-top\.png/);
  assert.equal(MH.fileMeta("v05/js/agent-view.js").kind, "js");
  assert.equal(MH.fileMeta("v05/css/tokens.css").kind, "css");
  assert.equal(MH.fileMeta("tools/start-mh-app.ps1").kind, "sh");
  assert.equal(MH.fileMeta("scripts/run.py").kind, "py");
  assert.equal(MH.fileMeta(".artifacts/shot.png").kind, "img");

  // 4) Right-panel overview tasksHtml excludes child subagent prompts
  const queueHtml = MH.overview.tasksHtml(session);
  assert.match(queueHtml, /主任务/);
  assert.doesNotMatch(queueHtml, /子任务内部提示词不应出现在父最近任务/);
  assert.doesNotMatch(queueHtml, /正在运行的子任务提示词/);
});

test("Module 2: mh_read_file inspects PNG images inside .artifacts/ as multimodal content and protects unsupported models", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "mh-vision-read-"));
  const projectRoot = path.join(root, "project");
  const sessionRoot = path.join(root, "sessions");
  const screenshotDir = path.join(projectRoot, ".artifacts", "ui-fixture", "before");
  await fsp.mkdir(screenshotDir, { recursive: true });
  await fsp.mkdir(sessionRoot, { recursive: true });
  const pngPath = path.join(screenshotDir, "home.png");
  await fsp.writeFile(pngPath, TINY_PNG);

  t.after(async () => {
    await fsp.rm(root, { recursive: true, force: true });
  });

  const visionTools = await createRestrictedTools({
    projectRoot,
    sessionRoot,
    executionMode: "read-only",
    supportsImage: () => true,
  });
  const readRes = await visionTools.find(x => x.name === "mh_read_file").execute(
    "read-png",
    { path: ".artifacts/ui-fixture/before/home.png" }
  );
  assert.equal(readRes.content.length, 2);
  assert.equal(readRes.content[0].type, "text");
  assert.match(readRes.content[0].text, /image\/png.*2x2/);
  assert.equal(readRes.content[1].type, "image");
  assert.equal(readRes.content[1].mimeType, "image/png");
  assert.equal(readRes.content[1].data, TINY_PNG.toString("base64"));

  const textOnlyTools = await createRestrictedTools({
    projectRoot,
    sessionRoot,
    executionMode: "read-only",
    supportsImage: () => false,
  });
  await assert.rejects(
    textOnlyTools.find(x => x.name === "mh_read_file").execute(
      "read-png-denied",
      { path: ".artifacts/ui-fixture/before/home.png" }
    ),
    { code: "PI_IMAGE_UNSUPPORTED" }
  );
});

test("Module 3 & 5: personal space sync stays silent without toast spam, and context-meter keeps prior sample during streaming", async () => {
  // Module 3: Personal space sync error does not toast
  const toasts = [], timers = new Map();
  let tid = 0;
  const spHandlers = {};
  const MH_SP = {
    model: { ready: true, projects: [], settings: {}, sessions: [], agents: () => [], teams: () => [], projectByPath: () => null, nativeFolderPath: String, refreshSessions: async () => {}, capabilities: () => ({}) },
    api: { get: async () => { throw new Error("团队空间同步超时"); } },
    actions: {}, state: { space: null, route: { name: "home", params: {} } },
    esc: String, icon: () => "", tile: () => "", engineName: String, basename: String, save() {}, refreshShell() {}, views: {}, $: () => null,
    toast: msg => toasts.push(msg),
    on: (k, fn) => { (spHandlers[k] ||= []).push(fn); return () => {}; },
    emit: (k, v) => { for (const fn of spHandlers[k] || []) fn(v); },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../../v05/js/spaces.js"), "utf8"), {
    window: { MH: MH_SP, addEventListener() {} },
    document: { hidden: false, addEventListener() {} },
    setTimeout: (fn, delay) => { const id = ++tid; timers.set(id, { fn, delay }); return id; },
    clearTimeout: id => timers.delete(id),
    AbortController, console,
  });
  MH_SP.emit("model:ready");
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(MH_SP.spaces.state.syncError, "团队空间同步超时");
  assert.equal(toasts.length, 0, "personal space sync failure must never spam black toast");

  // Module 5: Context meter preserves prior turn sample during new streaming turn
  const MH_CM = { esc: String, engineName: String, model: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../../v05/js/context-meter.js"), "utf8"), {
    window: { MH: MH_CM }, Number, Date, Set, Map, console,
  });
  const session = {
    id: "s_cm",
    engine: "pi",
    model: "gemini-4-argon-high",
    project: "D:/Fixture/huixin",
    accountConnectionId: null,
    nativeIds: { pi: "native-pi-1" },
    messages: [
      {
        id: "m1",
        role: "agent",
        engine: "pi",
        model: "gemini-4-argon-high",
        sourceConnectionId: "cpa",
        sourceConnectionRevision: 1,
        status: "completed",
        contextUsage: {
          engine: "pi",
          nativeSessionId: "native-pi-1",
          model: "gemini-4-argon-high",
          sourceConnectionId: "cpa",
          sourceConnectionRevision: 1,
          accountConnectionId: null,
          project: "D:/Fixture/huixin",
          usedTokens: 12540,
          capacityTokens: 1048576,
          source: "pi_sdk_estimate",
          estimated: true,
          capacitySource: "model_catalog",
          observedAt: "2026-11-17T01:00:00.000Z",
        },
      },
      { id: "u2", role: "user", text: "继续创建任务" },
      { id: "m2", role: "agent", engine: "pi", model: "gemini-4-argon-high", status: "streaming" },
    ],
  };
  const projected = MH_CM.contextMeter.project({
    engine: "pi",
    model: "gemini-4-argon-high",
    sourceConnectionId: "cpa",
    sourceConnectionRevision: 1,
    project: "D:/Fixture/huixin",
    session,
    history: { engine: "pi", sourceId: "nh_x", sourceRevision: "rev_x", nativeSessionId: "native-pi-1", project: "D:/Fixture/huixin", loadedMessages: 0 },
  });
  assert.equal(projected.context.usedTokens, 12540);
  assert.equal(projected.context.capacityTokens, 1048576);
  assert.equal(projected.stale, true);
  const meterBody = MH_CM.contextMeter.body(projected);
  assert.doesNotMatch(meterBody, /历史已加载 0 条/);
});

test("Module 4: full-access parent delegates 10 writable subagents in one batch (up to 32 supported) and streams child-session SSE", async t => {
  const root = tmpDir("phase2-subagents-10");
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  const source = { id: "src", revision: 1, api: "openai-completions", baseUrl: "https://synthetic.invalid/v1", models: [{ id: "m1", input: ["text"], contextWindow: 128000 }] };
  const adapters = [];
  let maxConcurrentRunningChildren = 0, activeChildren = 0;

  const relay = createRelay({
    dataDir: root,
    resolveEngines: () => [],
    skillRoots: [],
    mcpSources: [],
    integrationEnv: {},
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
    nativeHistory: { home: path.join(root, "empty-home"), roots: { codex: [], grok: [], claude: [], kimi: [], pi: [] } },
    modelSources: { get: id => id === "src" ? source : null, resolve: async () => ({ ...source, apiKey: "k" }), getModels: async () => source.models, list: async () => [] },
    harnessScanner: { subscribe: () => () => {}, peek: () => [], status: () => ({ scanning: false }), async close() {} },
    createPi(opts) {
      let resolveHold;
      const held = new Promise(r => { resolveHold = r; });
      const adapter = {
        opts,
        model: { id: "m1", input: ["text"] },
        capabilities: { image: true },
        nativeId: "pi-10-" + adapters.length,
        turnId: "turn-10-" + adapters.length,
        setExecutionMode({ executionMode }) { return { executionMode }; },
        async start() {}, async initialize() {},
        async sessionNew() { return { sessionId: adapter.nativeId }; },
        async sessionLoad() { return { sessionId: adapter.nativeId }; },
        async sessionPrompt() {
          adapter.started = true;
          opts.onEvent({ type: "notification", method: "pi/event", params: { sessionId: adapter.nativeId, turnId: adapter.turnId, normalized: { kind: "turn_started", status: "running" } } });
          if (opts.managedOrigin) {
            activeChildren++;
            maxConcurrentRunningChildren = Math.max(maxConcurrentRunningChildren, activeChildren);
            opts.onEvent({ type: "notification", method: "pi/event", params: { sessionId: adapter.nativeId, turnId: adapter.turnId, normalized: { kind: "message_delta", messageIndex: 0, text: `LIVE_CHILD_${opts.managedOrigin.index}` } } });
            await new Promise(r => setTimeout(r, 35));
            activeChildren--;
            const finalOut = `DONE_${opts.managedOrigin.index}_${opts.executionMode}`;
            opts.onEvent({ type: "notification", method: "pi/event", params: { sessionId: adapter.nativeId, turnId: adapter.turnId, normalized: { kind: "message_snapshot", messageIndex: 0, text: finalOut, authoritative: true } } });
            return { status: "completed", text: finalOut, finalText: finalOut, executionEnded: true, turnId: adapter.turnId };
          }
          return held;
        },
        async sessionCancel() { resolveHold({ status: "interrupted", interrupted: true, text: "", executionEnded: true, turnId: adapter.turnId }); },
        async close() { await adapter.sessionCancel(); },
        finish() { resolveHold({ status: "completed", text: "parent done", executionEnded: true, turnId: adapter.turnId }); },
      };
      adapters.push(adapter);
      return adapter;
    },
  });

  t.after(async () => {
    for (const a of adapters) a.finish();
    await relay.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  relay.patchSettings({ autoCollectArtifacts: false, maxConcurrentTasks: 6, maxConcurrentPerEngine: 6 });
  const parent = relay.createSession({
    engine: "pi",
    project,
    model: "m1",
    sourceConnectionId: "src",
    sourceConnectionRevision: 1,
    executionMode: "full",
  });

  const parentSseChunks = [];
  const sseListener = { sessionId: parent.id, patch: true, res: { writableLength: 0, write: chunk => parentSseChunks.push(String(chunk)) } };
  relay.listeners.add(sseListener);

  const run = relay.send(parent.id, "spawn 10 full-access subagents");
  await waitUntil(() => adapters[0]?.started, 3000);

  const tenSpecs = Array.from({ length: 10 }, (_, i) => ({
    title: `Worker ${i + 1}`,
    role: i % 2 === 0 ? "implement" : "explore",
    mode: i === 9 ? "read-only" : "inherit",
    instruction: `Execute task ${i + 1}`,
  }));

  const res = await adapters[0].opts.managedTools.delegateTasks(
    { nativeSessionId: adapters[0].nativeId, turnId: adapters[0].turnId, toolCallId: "delegate-10" },
    { tasks: tenSpecs }
  );

  assert.equal(res.children.length, 10);
  assert.ok(res.children.every(c => c.status === "completed"));
  assert.equal(res.children[0].executionMode, "full");
  assert.equal(res.children[0].text, "DONE_0_full");
  assert.equal(res.children[9].executionMode, "read-only");
  assert.equal(res.children[9].text, "DONE_9_read-only");
  assert.ok(maxConcurrentRunningChildren >= 2, `expected parallel writable children without project-write deadlock, saw ${maxConcurrentRunningChildren}`);
  assert.ok(parentSseChunks.some(chunk => chunk.startsWith("event: child-session\n")), "parent SSE stream must receive live child-session updates");

  relay.listeners.delete(sseListener);
  adapters[0].finish();
  await run;
});

test("Stop UX & clean cancellation: 0ms optimistic M.stop + no HTTP 200 warning card or diagnostic button on user stop", async () => {
  let resolveStopPost;
  const MH = {
    esc: s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])),
    rich: s => String(s || ""),
    icon: name => `<i class="ic-${name}"></i>`,
    tile: id => `<span class="tile">${id}</span>`,
    sym: k => `<span class="sym-${k}"></span>`,
    engineName: id => id === "pi" ? "Pi" : id,
    effortLabel: e => e || "",
    modeLabel: m => m || "",
    duration: ms => `${Math.round(ms / 1000)} 秒`,
    tokens: n => String(n || 0),
    promptTokens: () => 0,
    basename: p => String(p || "").split(/[\\/]/).pop(),
    emit: () => {},
    on: () => () => {},
    state: { space: null },
    api: {
      get: async () => ({}),
      post: () => new Promise(r => { resolveStopPost = r; }),
      patch: async () => ({}),
      del: async () => ({}),
      qs: () => "",
    },
  };
  const ctx = {
    window: { MH },
    MH,
    document: { hidden: false, addEventListener: () => {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    URL: { createObjectURL: () => "blob:x", revokeObjectURL: () => {} },
    Number, Date, Set, Map, WeakMap, Math, Object, Array, String, Boolean, JSON, Promise, RegExp, Error,
    setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    performance: { now: () => 1000 },
    console,
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../../v05/js/model.js"), "utf8"), ctx);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../../v05/js/agent-view.js"), "utf8"), ctx);

  const M = MH.model;
  const session = {
    id: "s_stop",
    engine: "pi",
    busy: true,
    stopState: null,
    managedInvocations: {
      inv1: { id: "inv1", children: [{ sessionId: "child_q" }, { sessionId: "child_r" }] },
    },
    messages: [{ id: "m_live", role: "agent", engine: "pi", status: "streaming", text: "正在输出一半..." }],
  };
  M.sessions = [session];
  M.tasks = [
    { id: "t_parent", sessionId: "s_stop", status: "running" },
    { id: "t_cq", sessionId: "child_q", status: "queued" },
    { id: "t_cr", sessionId: "child_r", status: "running" },
  ];

  // 1) 0ms optimistic stop BEFORE HTTP resolves
  const stopPromise = M.stop("s_stop");
  assert.equal(M.stoppingInFlight("s_stop"), true);
  assert.equal(session.stopState, "stopping");
  assert.equal(session.messages[0].status, "stopping");
  assert.equal(M.tasks[0].status, "stopping");
  assert.equal(M.tasks[1].status, "cancelled");
  assert.equal(M.tasks[2].status, "stopping");
  resolveStopPost({ requested: true, confirmed: false });
  await stopPromise;
  assert.equal(M.stoppingInFlight("s_stop"), false);

  // 2) User-cancelled turn with HTTP 200 + attempts=2 renders quiet .am-endnote, NO warning card, NO 诊断详情
  session.stopState = null;
  session.busy = false;
  const cancelledMsg = {
    id: "m_cancelled",
    role: "agent",
    engine: "pi",
    status: "interrupted",
    text: "已输出的部分正文",
    error: "Pi turn cancelled",
    executionEnded: true,
    errorInfo: { category: "cancelled", abortSource: "user", httpStatus: 200, attempts: 2, retries: 0, executionEnded: true },
    execution: { items: [] },
  };
  const cancelHtml = MH.msg.agentHtml(cancelledMsg, { session, ui: {} });
  assert.match(cancelHtml, /class="am-endnote"/);
  assert.match(cancelHtml, /已停止/);
  assert.doesNotMatch(cancelHtml, /class="am-error/);
  assert.doesNotMatch(cancelHtml, /HTTP 200|模型请求 2 次|诊断详情/);

  // 3) Real HTTP 502 error STILL renders warning card + 诊断详情
  const errorMsg = {
    id: "m_502",
    role: "agent",
    engine: "pi",
    status: "failed",
    text: "",
    error: "Upstream gateway failed",
    executionEnded: true,
    errorInfo: { category: "provider", httpStatus: 502, attempts: 3, retries: 2, executionEnded: true },
    execution: { items: [] },
  };
  const errHtml = MH.msg.agentHtml(errorMsg, { session, ui: {} });
  assert.match(errHtml, /class="am-error/);
  assert.match(errHtml, /HTTP 502/);
  assert.match(errHtml, /诊断详情/);
});

test("Module 7: EasyCLIProxyAPI-style per-request 调用明细 expands cacheObservations, removes 任务/智能体 columns, and shows 2-decimal cache + TTFT + TPS", async (t) => {
  const dataDir = tmpDir("mh-req-detail-");
  const relay = createRelay({
    dataDir,
    registry: { engines: () => ["pi"], get: () => null, protocol: () => "pi-sdk" },
    modelSources: { get: id => (id === "src_cpa" ? { id, name: "CPA" } : null) },
  });
  t.after(async () => {
    await relay.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const now = new Date();
  const t1Start = new Date(now.getTime() - 60000).toISOString();
  const t1End = new Date(now.getTime() - 20000).toISOString();
  const parent = relay.createSession({ engine: "pi", project: dataDir, title: "DO_NOT_SHOW_DIALOG_TITLE" });
  parent.messages.push({
    id: "m_multi_req",
    role: "agent",
    engine: "pi",
    model: "claude-opus-5-5",
    confirmedModel: "claude-opus-5-5",
    effort: "xhigh",
    sourceConnectionId: "src_cpa",
    status: "completed",
    startedAt: t1Start,
    finishedAt: t1End,
    usage: {
      inputTokens: 6,
      outputTokens: 1537,
      totalTokens: 277357,
      cachedInputTokens: 136635,
      cacheWriteInputTokens: 139179,
      reasoningOutputTokens: 250,
      usageComplete: true,
      usageSource: "pi_turn",
      inputIncludesCached: false,
    },
    execution: {
      items: [],
      cacheObservations: [
        {
          version: 1,
          requestId: "req-seq-1",
          sequence: 1,
          startedAt: new Date(now.getTime() - 55000).toISOString(),
          httpStatus: 200,
          bodyState: "sdk_closed_after_terminal",
          identity: { sourceId: "src_cpa", api: "openai-completions", model: "claude-opus-5-5" },
          latency: { version: 1, basis: "actual_fetch", firstByteMs: 100, firstModelEventMs: 120,
            firstModelEventKind: "reasoning", firstOutputTextMs: 4650, totalMs: 5460 },
          usage: {
            reported: true,
            complete: true,
            counts: { prompt: 85000, fresh: 85000, read: 0, write: 0, output: 192 },
            reasoningTokens: 25,
          },
        },
        {
          version: 1,
          requestId: "req-seq-2",
          sequence: 2,
          startedAt: new Date(now.getTime() - 40000).toISOString(),
          httpStatus: 200,
          bodyState: "sdk_closed_after_terminal",
          identity: { sourceId: "src_cpa", api: "openai-completions", model: "claude-opus-5-5" },
          latency: { version: 1, basis: "actual_fetch", firstModelEventMs: 12650, totalMs: 18540 },
          usage: {
            reported: true,
            complete: true,
            counts: { prompt: 139181, fresh: 2, read: 136635, write: 2544, output: 605 },
            reasoningTokens: 225,
          },
        },
      ],
    },
  });

  const usageReport = relay.getUsage({});
  assert.equal(Array.isArray(usageReport.requests), true);
  assert.equal(usageReport.requests.length, 2, "1 turn with 2 HTTP requests expands into 2 request rows");
  assert.equal(usageReport.requests[0].id, "req-seq-2");
  assert.equal(usageReport.requests[0].tps, 32.6);
  assert.equal(usageReport.requests[0].ttftMs, null, "an unclassified model event is not evidence of output text");
  assert.equal(usageReport.requests[0].cachedReadTokens, 136635);
  assert.equal(usageReport.requests[1].id, "req-seq-1");
  assert.equal(usageReport.requests[1].tps, 35.2);
  assert.equal(usageReport.requests[1].ttftMs, 4650);
  assert.equal(usageReport.requests[1].cachedReadTokens, 0);
  assert.equal(usageReport.requests[1].reasoningTokens, 25);

  const listeners = new Map(), csvOut = [];
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const MH = {
    model: { sessions: [], tasks: [], children: new Map(), settings: {} },
    actions: {},
    views: {},
    esc,
    icon: () => "",
    tile: () => "[ENGINE_TILE_FORBIDDEN]",
    sym: () => "",
    engineName: () => "Pi_AGENT_FORBIDDEN",
    effortLabel: String,
    clockTime: String,
    toast() {},
    $: () => null,
    stKit: { compact: String, num: String, skeletonRows: () => "", empty: () => "", errorBlock: () => "" },
    on(evt, fn) { const l = listeners.get(evt) || []; l.push(fn); listeners.set(evt, l); return () => {}; },
    api: { get: async () => usageReport },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../../v05/js/view-usage.js"), "utf8"), {
    window: { MH, innerWidth: 1280 },
    URL: { createObjectURL: blob => { csvOut.push(blob.parts.join("")); return "blob:csv"; }, revokeObjectURL() {} },
    Blob: class { constructor(parts) { this.parts = parts; } },
    document: { addEventListener() {}, removeEventListener() {}, body: { appendChild() {} }, createElement: () => ({ click() {}, remove() {} }) },
    setTimeout: () => 1, clearTimeout() {}, requestAnimationFrame: () => 1, Intl, Date, Number, Math, Map, Set, Array, Object, String, Boolean, console,
  });
  for (const fn of listeners.get("usage:updated") || []) fn(usageReport);
  const html = MH.views.usage.render({ id: "detail" });

  // Strict EasyCLIProxyAPI reference alignment checks:
  assert.match(html, /us-req-tbl/);
  assert.match(html, /claude-opus-5-5/);
  assert.match(html, /<i class="us-r-effort">xhigh<\/i>/);
  assert.match(html, />CPA</);
  assert.match(html, /98\.17%/);
  assert.match(html, /136\.6K/);
  assert.match(html, /0\.00%/);
  assert.match(html, /首字/);
  assert.match(html, /4\.65 s/);
  assert.match(html, /5\.46 s/);
  assert.match(html, /35\.2 t\/s/);
  assert.match(html, /32\.6 t\/s/);
  assert.match(html, /未定价/);
  assert.doesNotMatch(html, /DO_NOT_SHOW_DIALOG_TITLE/);
  assert.doesNotMatch(html, /ENGINE_TILE_FORBIDDEN|Pi_AGENT_FORBIDDEN|智能体 · 模型|>任务<|读取.*个会话的明细/);

  MH.actions["us-csv"]();
  assert.equal(csvOut.length, 1);
  assert.match(csvOut[0], /时间,模型,推理强度,来源,结果,HTTP状态,总Token,输入Token,输出Token,推理Token,缓存命中率/);
  assert.match(csvOut[0], /98\.17%/);
  assert.match(csvOut[0], /35\.2/);
});

test("Module 8: Claude OpenAI-proxy <thinking> sanitizer + SDK stream close never triggers false 结束待核对 lock", async (t) => {
  const { splitInlineThinking, sanitizeAssistantContextMessages, sanitizeProviderPayload } = require("../../probes/lib/pi-thinking-sanitize");
  const { PiRequestRecovery } = require("../../probes/lib/pi-request-recovery");

  // 1) Exact unclosed <thinking> + CJK commentary split
  const leaked = '<thinking>\nThe user is writing in Chinese. Let me understand the request:\n"继续深度优化前端社交"\nLet me start by exploring the project structure to understand what we\'re working with.我先摸清项目结构和现有的前端社交模块，再看收件箱入口在哪里。';
  const split = splitInlineThinking(leaked);
  assert.equal(split.hasInlineThinking, true);
  assert.match(split.thought, /The user is writing in Chinese/);
  assert.doesNotMatch(split.thought, /我先摸清项目结构/);
  assert.equal(split.text, "我先摸清项目结构和现有的前端社交模块，再看收件箱入口在哪里。");

  // 2) Context + wire payload sanitization strips <thinking> and unsigned reasoning_content for Claude on openai-completions
  const ctxMsgs = [
    { role: "user", content: [{ type: "text", text: "你好" }] },
    { role: "assistant", content: [{ type: "text", text: leaked }, { type: "toolCall", id: "tc1", name: "mh_list_directory", arguments: { path: "." } }] },
  ];
  const cleanedCtx = sanitizeAssistantContextMessages(ctxMsgs);
  assert.equal(cleanedCtx[0], ctxMsgs[0]);
  assert.equal(cleanedCtx[1].content[0].text, "我先摸清项目结构和现有的前端社交模块，再看收件箱入口在哪里。");

  const wirePayload = {
    model: "claude-opus-5-5",
    messages: [
      { role: "user", content: "你好" },
      { role: "assistant", content: "<thinking>\npure internal reasoning", reasoning_content: "unsigned chain of thought", tool_calls: [{ id: "tc1" }] },
    ],
  };
  sanitizeProviderPayload(wirePayload, "claude-opus-5-5", "openai-completions");
  assert.equal(wirePayload.messages[1].content, null);
  assert.equal("reasoning_content" in wirePayload.messages[1], false);

  // 3) SDK aborting per-request init.signal after terminal SSE error confirms executionEnded: true immediately (even if underlying cancel hangs)
  const sdkAbort = new AbortController();
  const recovery = new PiRequestRecovery({
    fetch: async () => new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{},"finish_reason":"content_filter"}]}\n\n')); },
      cancel() { return new Promise(() => {}); },
    }), { status: 200, headers: { "content-type": "text/event-stream" } }),
  });
  t.after(() => recovery.close());
  const res = await recovery.options().fetch("https://synthetic.invalid", { signal: sdkAbort.signal });
  const reader = res.body.getReader();
  await reader.read();
  sdkAbort.abort();
  await recovery.settlePending();
  assert.equal(recovery.errorInfo.executionEnded, true, "SDK-initiated stream abort must never leave executionEnded false");

  // 4) UI folds leaked <thinking> into 思考过程 and explains reasoning_extraction without 结束待核对
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const MH = {
    esc, icon: () => "", tile: () => "", sym: () => "", engineName: String, effortLabel: String, modeLabel: String, rich: esc, tokens: String, basename: String,
    model: { settings: { autoCollapse: true }, task: () => ({ id: "t_refusal", status: "failed" }), modelInfo: () => null, modelSource: () => null },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../../v05/js/api.js"), "utf8"), { window: { MH }, console });
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../../v05/js/agent-view.js"), "utf8"), { window: { MH }, console });
  const html = MH.msg.agentHtml({
    id: "m_refusal",
    role: "agent",
    engine: "pi",
    taskId: "t_refusal",
    status: "failed",
    executionEnded: true,
    error: "claude refusal (reasoning_extraction): This request was blocked...",
    errorInfo: { category: "content_filter", retryable: true, attempts: 2, executionEnded: true },
    text: leaked,
    execution: {
      items: [],
      activity: [{ id: "text_1_0", type: "text", sequence: 1, text: leaked, phase: "commentary" }],
      activityCoverage: { complete: true },
    },
  }, { session: { id: "s_refusal", engine: "pi", stopState: null }, ui: {} });

  assert.doesNotMatch(html, /&lt;thinking&gt;|结束待核对/);
  assert.match(html, /am-thought/);
  assert.match(html, /我先摸清项目结构和现有的前端社交模块/);
  assert.match(html, /拦截了思考链回传/);
  assert.match(html, /续办/);
});
