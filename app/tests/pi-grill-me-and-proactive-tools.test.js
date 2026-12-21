"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { PiSdkAdapter } = require("../../probes/adapters/pi-sdk");
const { PI_WORK_GUIDANCE, buildPiWorkInstructions } = require("../../probes/lib/pi-work-guidance");

function stubPiSdk() {
  const state = { sessions: [], loaders: [], persisted: new Map() };
  function manager(cwd, root, id = "pi_native_" + Math.random().toString(36).slice(2, 10), file = path.join(root, `${id}.jsonl`)) {
    return { getSessionId: () => id, getSessionFile: () => file, getCwd: () => cwd };
  }
  const sdk = {
    ModelRuntime: {
      async create(opts) {
        const config = JSON.parse(fs.readFileSync(opts.modelsPath, "utf8"));
        return {
          async setRuntimeApiKey() {},
          getModel(provider, id) { return config.providers[provider].models.find((m) => m.id === id); },
        };
      },
    },
    SettingsManager: { inMemory: (options) => options },
    createExtensionRuntime: () => ({}),
    SessionManager: {
      create: (cwd, root) => manager(cwd, root),
      open(file, root) {
        const m = state.persisted.get(file);
        return manager(m.cwd, root, m.id, file);
      },
    },
    async createAgentSession(options) {
      state.loaders.push(options.resourceLoader);
      const m = options.sessionManager;
      fs.mkdirSync(path.dirname(m.getSessionFile()), { recursive: true });
      fs.writeFileSync(m.getSessionFile(), JSON.stringify({ id: m.getSessionId(), cwd: m.getCwd() }));
      state.persisted.set(m.getSessionFile(), { id: m.getSessionId(), cwd: m.getCwd() });
      const toolMap = new Map((options.customTools || []).map((t) => [t.name, t]));
      const session = {
        options,
        toolMap,
        thinkingLevel: options.thinkingLevel,
        setThinkingLevel(level) { session.thinkingLevel = level; },
        listener: () => {},
        async prompt(text) {
          if (session.onPrompt) return session.onPrompt(text, toolMap, session);
          session.listener({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "ok" } });
          session.listener({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", usage: { input: 1, output: 1 } } });
        },
        subscribe(fn) { session.listener = fn; return () => { session.listener = () => {}; }; },
        clearQueue() {},
        async abort() { session.aborted = true; },
        async steer() {},
        dispose() { session.disposed = true; },
      };
      state.sessions.push(session);
      return { session };
    },
    AgentSessionRuntime: class {
      constructor(session) { this.session = session; }
      async dispose() { this.session.dispose(); }
    },
  };
  return { sdk, state };
}

async function setupFixture(t, onPromptFactory) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-pi-grill-proactive-"));
  const dataDir = path.join(dir, "data");
  const projectDir = path.join(dir, "project");
  const skillRoot = path.join(dir, "claude-skills");
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(path.join(skillRoot, "grill-me"), { recursive: true });
  fs.mkdirSync(path.join(skillRoot, "grilling"), { recursive: true });

  fs.writeFileSync(
    path.join(skillRoot, "grill-me", "SKILL.md"),
    "---\nname: grill-me\ndescription: 用连续追问把方案或设计问清楚。\n---\n\nLoad and follow the `grilling` skill. Stress-test the current plan or idea. Do not start building until `grilling` reaches a shared understanding.\n"
  );
  fs.writeFileSync(
    path.join(skillRoot, "grilling", "SKILL.md"),
    "---\nname: grilling\ndescription: Stress-test a plan before building.\n---\n\nInterview in frontier rounds using `AskUserQuestion` (put recommended option first with `(Recommended)` and set `multiSelect: true` when combinable).\n"
  );

  const { sdk, state: sdkState } = stubPiSdk();
  const source = {
    id: "source-pi-test",
    name: "Local Test Source",
    revision: 1,
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:9/v1",
    models: [{ id: "claude-opus-5-5", name: "Claude Opus 5.5", contextWindow: 200000, maxTokens: 16384, input: ["text", "image"] }],
    apiKey: "sk-test-secret",
  };
  const modelSources = {
    get: (id) => (id === source.id ? { ...source, apiKey: undefined } : null),
    listMetadata: () => [{ ...source, apiKey: undefined }],
    resolve: async (id) => (id === source.id ? { ...source } : null),
    getModels: async () => source.models,
    list: async () => [{ ...source, apiKey: undefined }],
    modelMetadata: async () => ({ status: "unavailable" }),
  };
  const relay = createRelay({
    dataDir,
    modelSources,
    artifactTimer: false,
    schedules: { timer: false },
    skillRoots: [{ source: "claude", label: "Claude", dir: () => skillRoot }],
    mcpSources: [],
    harnessOptions: { readLocalAuth: false },
    engineOptions: { resolverOptions: { readLoginStatus: false } },
    resolveEngines: () => [{ id: "pi", name: "Pi", protocol: "pi-sdk", found: true, enabled: true }],
    createPi: (createOpts) => {
      const adapter = new PiSdkAdapter({
        ...createOpts,
        sdkLoader: async () => sdk,
      });
      return adapter;
    },
  });
  relay.store.state.settings.autoCollectArtifacts = false;

  relay.syncLibrary({});
  const server = createAppServer({ relay, port: 0 });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise((r) => server.close(r));
    await relay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  if (onPromptFactory) {
    const origCreateAgentSession = sdk.createAgentSession;
    sdk.createAgentSession = async (options) => {
      const res = await origCreateAgentSession(options);
      res.session.onPrompt = onPromptFactory(res.session);
      return res;
    };
  }

  return { relay, server, baseUrl, projectDir, source, sdkState, dataDir };
}

test("PI_WORK_GUIDANCE instructs proactive AskUserQuestion / grill-me requirement interviews and unrestricted 32-child subagent delegation", () => {
  const fullInstructions = buildPiWorkInstructions();
  assert.match(PI_WORK_GUIDANCE, /Interactive requirement confirmation & grill-me/);
  assert.match(PI_WORK_GUIDANCE, /AskUserQuestion/);
  assert.match(PI_WORK_GUIDANCE, /mh_load_skill\(\{\s*name:\s*'grill-me'\s*\}\)/);
  assert.match(PI_WORK_GUIDANCE, /proactively call AskUserQuestion/);
  assert.match(PI_WORK_GUIDANCE, /Subagent delegation \(proactive parallel AI collaboration\)/);
  assert.match(PI_WORK_GUIDANCE, /up to 32 concurrent children per turn/);
  assert.doesNotMatch(PI_WORK_GUIDANCE, /use delegation selectively/);
  assert.ok(fullInstructions.includes(PI_WORK_GUIDANCE));
});

test("Pi supports explicit /grill-me skill selection (auto-bundling companion grilling) while keeping warm runtime and rejecting MCP", async (t) => {
  const seenPrompts = [];
  const f = await setupFixture(t, () => async (promptText, _toolMap, session) => {
    seenPrompts.push(promptText);
    const answer = "已根据 grill-me 与 grilling 进入需求追问模式";
    session.listener({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: answer } });
    session.listener({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: answer }], stopReason: "stop", usage: { input: 10, output: 10 } } });
  });

  const session = f.relay.createSession({
    project: f.projectDir,
    engine: "pi",
    model: "claude-opus-5-5",
    sourceConnectionId: f.source.id,
    executionMode: "full",
  });

  await assert.rejects(
    f.relay.send(session.id, "try mcp", {
      engine: "pi",
      model: "claude-opus-5-5",
      sourceConnectionId: f.source.id,
      mcpServerNames: ["mh_browser"],
    }),
    (err) => err.statusCode === 400 && /尚不支持 MCP/.test(err.message)
  );

  await f.relay.send(session.id, "我想加一套自动化发布流程，先拷问我的需求", {
    engine: "pi",
    model: "claude-opus-5-5",
    sourceConnectionId: f.source.id,
    skillNames: ["grill-me"],
  });

  assert.equal(seenPrompts.length, 1);
  assert.match(seenPrompts[0], /用户本次明确选择的技能：grill-me/);
  assert.match(seenPrompts[0], /关联技能（由 grill-me 引用自动附带）：grilling/);
  assert.match(seenPrompts[0], /Interview in frontier rounds using `AskUserQuestion`/);
  assert.equal(f.sdkState.sessions.length, 1, "created one Pi agent session");

  // Second turn without skillNames reuses the exact warm Pi runtime without recreating AgentSession
  await f.relay.send(session.id, "继续下一步", {
    engine: "pi",
    model: "claude-opus-5-5",
    sourceConnectionId: f.source.id,
  });
  assert.equal(f.sdkState.sessions.length, 1, "reused warm Pi runtime across skill/non-skill turns");
});

test("Pi proactively loads grill-me via mh_load_skill and round-trips AskUserQuestion (single + multiSelect + custom) over HTTP without leaking answers", async (t) => {
  let observedToolResultByModel = null;
  let observedSkillByModel = null;

  const f = await setupFixture(t, () => async (_promptText, toolMap, session) => {
    const loadSkillTool = toolMap.get("mh_load_skill");
    const askTool = toolMap.get("AskUserQuestion");
    assert.ok(loadSkillTool, "mh_load_skill is registered in Pi");
    assert.ok(askTool, "AskUserQuestion is registered in Pi");

    session.listener({ type: "tool_execution_start", toolCallId: "tc_skill_1", toolName: "mh_load_skill", args: { name: "grill-me" } });
    const skillRes = await loadSkillTool.execute("tc_skill_1", { name: "grill-me" }, new AbortController().signal);
    session.listener({ type: "tool_execution_end", toolCallId: "tc_skill_1", toolName: "mh_load_skill", result: skillRes, isError: false });
    observedSkillByModel = skillRes.content[0].text;

    const askArgs = {
      questions: [
        {
          header: "架构模式",
          question: "你希望采用哪种持久化方式？",
          options: [
            { label: "SQLite 本地库 (Recommended)", description: "零外部依赖，事务安全" },
            { label: "JSON 文件存储", description: "结构最简单" },
          ],
        },
        {
          id: "channels",
          header: "通知渠道",
          question: "发布完成后需要通知哪些渠道？",
          multiSelect: true,
          options: [
            { label: "桌面弹窗 (Recommended)", description: "本机即时提示" },
            { label: "Webhook 回调", description: "推送给外部系统" },
          ],
        },
      ],
    };
    session.listener({ type: "tool_execution_start", toolCallId: "tc_ask_1", toolName: "AskUserQuestion", args: askArgs });
    const askRes = await askTool.execute("tc_ask_1", askArgs, new AbortController().signal);
    session.listener({ type: "tool_execution_end", toolCallId: "tc_ask_1", toolName: "AskUserQuestion", result: askRes, isError: false });
    observedToolResultByModel = JSON.parse(askRes.content[0].text);

    const finalReply = "需求已确认，准备按 SQLite + 多渠道通知方案实施。";
    session.listener({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: finalReply } });
    session.listener({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: finalReply }], stopReason: "stop", usage: { input: 20, output: 15 } } });
  });

  const session = f.relay.createSession({
    project: f.projectDir,
    engine: "pi",
    model: "claude-opus-5-5",
    sourceConnectionId: f.source.id,
    executionMode: "full",
  });

  const sendPromise = f.relay.send(session.id, "帮我规划发布系统，先用 grill me 问清楚我的需求", {
    engine: "pi",
    model: "claude-opus-5-5",
    sourceConnectionId: f.source.id,
  });

  let pendingCard = null;
  for (let i = 0; i < 100; i++) {
    const liveMsg = session.messages.find((m) => m.role === "agent" && Array.isArray(m.userInputs) && m.userInputs.length);
    if (liveMsg && liveMsg.userInputs[0].status === "pending") {
      pendingCard = liveMsg.userInputs[0];
      break;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(pendingCard, "AskUserQuestion created a pending userInput card on the Pi message");
  assert.equal(pendingCard.questions.length, 2);
  assert.equal(pendingCard.questions[0].id, "q1");
  assert.equal(pendingCard.questions[0].multiSelect, false);
  assert.equal(pendingCard.questions[0].isOther, true);
  assert.equal(pendingCard.questions[1].id, "channels");
  assert.equal(pendingCard.questions[1].multiSelect, true);
  assert.equal(f.relay.runtimeStatus().runtimes[0].state, "waiting_user");

  // Submit answers over real HTTP endpoint (including multiSelect + custom write-in)
  const postRes = await fetch(`${f.baseUrl}/api/sessions/${encodeURIComponent(session.id)}/user-inputs/${encodeURIComponent(pendingCard.id)}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: f.baseUrl,
    },
    body: JSON.stringify({
      answers: {
        q1: { answers: ["SQLite 本地库 (Recommended)"] },
        channels: { answers: ["桌面弹窗 (Recommended)", "Webhook 回调", "PRIVATE_CUSTOM_WEBHOOK_NOTE"] },
      },
    }),
  });
  assert.equal(postRes.status, 200);

  await sendPromise;

  // 1) Model received both grill-me + companion grilling instructions from mh_load_skill
  assert.match(observedSkillByModel, /grill-me/);
  assert.match(observedSkillByModel, /grilling/);
  assert.match(observedSkillByModel, /AskUserQuestion/);

  // 2) Model received structured single + multiSelect answers from AskUserQuestion
  assert.equal(observedToolResultByModel.answered, true);
  assert.equal(observedToolResultByModel.responses.q1.answer, "SQLite 本地库 (Recommended)");
  assert.deepEqual(observedToolResultByModel.responses.channels.answers, [
    "桌面弹窗 (Recommended)",
    "Webhook 回调",
    "PRIVATE_CUSTOM_WEBHOOK_NOTE",
  ]);

  // 3) Zero-leakage privacy check: persisted state.json and snapshot never echo PRIVATE_CUSTOM_WEBHOOK_NOTE
  const snapshotJson = JSON.stringify(f.relay.snapshot());
  assert.ok(!snapshotJson.includes("PRIVATE_CUSTOM_WEBHOOK_NOTE"), "user input answers must not leak into snapshot/execution items");
  const diskState = fs.readFileSync(path.join(f.dataDir, "state.json"), "utf8");
  assert.ok(!diskState.includes("PRIVATE_CUSTOM_WEBHOOK_NOTE"), "user input answers must not leak into persisted state.json");

  // 4) Managed child subagents do NOT expose AskUserQuestion so background subagents never stall waiting on user input
  const childSession = f.relay.createSession({
    project: f.projectDir,
    engine: "pi",
    model: "claude-opus-5-5",
    sourceConnectionId: f.source.id,
    executionMode: "read-only",
  });
  childSession.parentSessionId = session.id;
  childSession.managedOrigin = {
    invocationId: "inv_test",
    parentSessionId: session.id,
    parentTurnId: "turn_parent",
    parentPermissionRevision: 0,
    binding: {
      engine: "pi",
      model: "claude-opus-5-5",
      effort: null,
      sourceConnectionId: f.source.id,
      sourceConnectionRevision: f.source.revision,
      accountConnectionId: null,
      project: f.projectDir,
      spaceId: null,
      memberId: null,
      executionMode: "read-only",
    },
  };
  f.relay.managedAgents.assertChildBinding = () => {};
  await f.relay.send(childSession.id, "background explore", {
    engine: "pi",
    model: "claude-opus-5-5",
    sourceConnectionId: f.source.id,
    executionMode: "read-only",
  });
  const childSdkSession = f.sdkState.sessions.at(-1);
  assert.equal(childSdkSession.toolMap.has("AskUserQuestion"), false, "managed child subagent must not register AskUserQuestion");
});

test("managed subagent automatically self-heals and resumes from checkpoint when interrupted by Cloudflare HTTP 520", async (t) => {
  let childTurnCount = 0;
  let delegatedOutcome = null;

  const f = await setupFixture(t, () => async (promptText, toolMap, session) => {
    if (toolMap.has("mh_delegate_tasks")) {
      const delegateTool = toolMap.get("mh_delegate_tasks");
      session.listener({ type: "tool_execution_start", toolCallId: "tc_del_520", toolName: "mh_delegate_tasks", args: { tasks: [{ title: "图标盘点", instruction: "盘点 icons.js 与 brand-marks.js", role: "explore", mode: "read-only" }] } });
      const delRes = await delegateTool.execute("tc_del_520", {
        tasks: [{ title: "图标盘点", instruction: "盘点 icons.js 与 brand-marks.js", role: "explore", mode: "read-only" }],
      }, new AbortController().signal);
      session.listener({ type: "tool_execution_end", toolCallId: "tc_del_520", toolName: "mh_delegate_tasks", result: delRes, isError: false });
      delegatedOutcome = JSON.parse(delRes.content[0].text);
      const doneText = "子代理已在 520 闪断后自动续跑完成汇总";
      session.listener({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: doneText } });
      session.listener({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: doneText }], stopReason: "stop", usage: { input: 10, output: 10 } } });
      return;
    }
    childTurnCount++;
    if (childTurnCount === 1) {
      // Simulate child failing mid-task with HTTP 520
      const errMsg = '520 {"status":520,"zone":"cpacli.menghuaxunying.com","cloudflare_error":true}';
      session.listener({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "已读完 icons.js，准备读 brand-marks.js" }], stopReason: "error", errorMessage: errMsg, usage: { input: 5, output: 5 } },
      });
      throw Object.assign(new Error(errMsg), {
        errorInfo: { category: "transient", httpStatus: 520, retryable: true, attempts: 5, retries: 4, executionEnded: true },
      });
    }
    assert.match(promptText, /衔接当前对话已完成的工具读取与分析进展继续完成原定任务/);
    const recoveredText = "## 结论\n已完成 icons.js 与 brand-marks.js 全量盘点。";
    session.listener({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: recoveredText } });
    session.listener({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: recoveredText }], stopReason: "stop", usage: { input: 8, output: 12 } } });
  });

  f.relay.managedSubagentResumeDelayMs = 20;
  f.relay.store.state.settings.maxConcurrentTasks = 8;
  f.relay.store.state.settings.maxConcurrentPerEngine = 8;

  const parentSession = f.relay.createSession({
    project: f.projectDir,
    engine: "pi",
    model: "claude-opus-5-5",
    sourceConnectionId: f.source.id,
    executionMode: "full",
  });

  await f.relay.send(parentSession.id, "派子代理盘点图标", {
    engine: "pi",
    model: "claude-opus-5-5",
    sourceConnectionId: f.source.id,
    executionMode: "full",
  });

  assert.equal(childTurnCount, 2, "child subagent automatically resumed once after HTTP 520");
  assert.ok(delegatedOutcome, "parent received delegateTasks result");
  assert.equal(delegatedOutcome.state, "completed");
  assert.equal(delegatedOutcome.children[0].status, "completed");
  assert.match(delegatedOutcome.children[0].text, /已完成 icons\.js 与 brand-marks\.js 全量盘点/);
});
