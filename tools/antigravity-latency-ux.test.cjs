'use strict';

// Unit + real-relay + real-Chrome Playwright verification for Antigravity
// heavy-context latency UX fixes:
// 1. agent-view.js: latestContextTokensFor + countSessionImages + stage text/tooltip
// 2. relay.js: immediate SSE boundary flush on first agent_thought_chunk / tool_call
// 3. context-meter.js + composer.css: 1-click heavy-context recovery popover actions
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { chromium } = require('./node_modules/playwright-core');
const { createRelay } = require('../app/lib/relay');
const { createAppServer } = require('../app/lib/http');
const { createMemoryVault } = require('../app/lib/model-sources');

const ROOT = path.resolve(__dirname, '..');
const WEB = path.join(ROOT, 'v05');
const CHROME = [
  process.env.MH_CHROME_PATH,
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => p && fs.existsSync(p));

function escHtml(s) {
  return String(s == null ? '' : s)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function loadAgentView() {
  const MH = {
    esc: escHtml,
    rich: escHtml,
    icon: (name) => `<i data-ic="${name}"></i>`,
    tile: (engine) => `<i data-tile="${engine}"></i>`,
    engineName: (e) => ({ antigravity: 'Antigravity', codex: 'Codex', pi: 'Pi' }[e] || e),
    tokens: (n) => (n == null ? '未知' : n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n)),
    duration: (ms) => Math.max(0, Math.round(ms / 1000)) + ' 秒',
    clockTime: () => '08:30',
    ago: () => '刚刚',
    effortLabel: (e) => e || '',
    modeLabel: (m) => m || '',
    promptTokens: () => null,
    executionErrorInfo: (x) => x,
    md: { render: (s) => '<div class="md">' + escHtml(s) + '</div>' },
    model: {
      tasks: {},
      sessions: {},
      settings: {},
      children: new Map(),
      task: () => null,
      modelInfo: () => null,
      modelSource: () => null,
      isLiveMessage: (m) => !!(m && (m.status === 'streaming' || m.status === 'stopping')),
      models: {},
    },
    actions: {},
  };
  const src = fs.readFileSync(path.join(WEB, 'js/agent-view.js'), 'utf8');
  vm.runInNewContext(src, {
    window: { MH },
    MH,
    document: { hidden: false },
    performance: { now: () => 1000 },
    setTimeout: () => 1,
    clearTimeout: () => {},
    Number,
    Date,
    Set,
    Map,
    WeakMap,
    Promise,
    console,
  });
  return MH.msg;
}

function loadContextMeter(modelOverrides = {}) {
  const MH = {
    esc: escHtml,
    engineName: (e) => ({ antigravity: 'Antigravity', codex: 'Codex', pi: 'Pi' }[e] || e),
    model: { ...modelOverrides },
  };
  const src = fs.readFileSync(path.join(WEB, 'js/context-meter.js'), 'utf8');
  vm.runInNewContext(src, { window: { MH }, Number, Date, Set, Map, console });
  return MH.contextMeter;
}

function makeImages(count, prefix = 'img') {
  return Array.from({ length: count }, (_, i) => ({
    id: `a_${prefix}_${String(i).padStart(12, '0')}`,
    kind: 'image',
    mime: 'image/png',
    name: `shot-${i + 1}.png`,
  }));
}

test('unit: agent-view reads usedTokens from prior message contextUsage and renders heavy prefill stage + tooltip', () => {
  const msgApi = loadAgentView();
  const prevAgent = {
    id: 'm-prev',
    role: 'agent',
    engine: 'antigravity',
    model: 'gemini-3-pro',
    status: 'completed',
    text: '第一轮翻译完成。',
    contextUsage: {
      engine: 'antigravity',
      nativeSessionId: 'agy-heavy',
      usedTokens: 500335,
      capacityTokens: 1048576,
      source: 'acp_usage_update',
    },
  };
  const liveAgent = {
    id: 'm-live',
    role: 'agent',
    engine: 'antigravity',
    model: 'gemini-3-pro',
    status: 'streaming',
    deliveryState: 'accepted',
    turnId: 'acp_turn_12',
    startedAt: new Date(Date.now() - 8000).toISOString(),
    text: '',
    execution: { items: [], thoughts: [] },
  };
  const session = {
    id: 's-translate',
    engine: 'antigravity',
    model: 'gemini-3-pro',
    project: 'C:/synthetic/translate',
    nativeIds: { antigravity: 'agy-heavy' },
    messages: [
      { id: 'u-1', role: 'user', text: '翻译这些截图', attachments: [...makeImages(6, 'a'), { id: 'f1', kind: 'file', name: 'notes.txt' }] },
      prevAgent,
      { id: 'u-2', role: 'user', text: '继续翻译', attachments: makeImages(6, 'b') },
      liveAgent,
    ],
  };

  assert.equal(msgApi.latestContextTokensFor(session, liveAgent), 500335);
  assert.equal(msgApi.countSessionImages(session, liveAgent), 12);

  const html = msgApi.agentHtml(liveAgent, { session, ui: {} });
  assert.match(html, /class="am-stage" data-tip="([^"]+)"/);
  assert.match(html, /引擎处理中 · 上下文 500\.3k · 12 图/);
  assert.match(html, /当前原生会话已累积 500\.3k tokens（含 12 张历史图片），冷启动预填充耗时较长；本轮结束后可在右下角用量环点击「新开轻会话交接」或「压缩原生会话」提速/);

  // Precedence: direct m.contextUsage > s.contextUsage > prior messages
  const directLive = { ...liveAgent, contextUsage: { usedTokens: 612000 } };
  assert.equal(msgApi.latestContextTokensFor(session, directLive), 612000);
  const sessionFallback = { ...session, contextUsage: { totalTokens: 280000 }, messages: [liveAgent] };
  assert.equal(msgApi.latestContextTokensFor(sessionFallback, liveAgent), 280000);

  // Heavy context with < 4 images omits image count suffix
  const fewImgSession = {
    ...session,
    messages: [
      { id: 'u-1', role: 'user', text: 'hi', attachments: makeImages(3, 'c') },
      { ...prevAgent, contextUsage: { ...prevAgent.contextUsage, usedTokens: 200000 } },
      liveAgent,
    ],
  };
  const fewImgHtml = msgApi.agentHtml(liveAgent, { session: fewImgSession, ui: {} });
  assert.match(fewImgHtml, /引擎处理中 · 上下文 200\.0k<\/span>/);
  assert.doesNotMatch(fewImgHtml, /图/);

  // Normal context (< 150k) stays clean with no context suffix or tooltip
  const lightSession = {
    ...session,
    messages: [
      { id: 'u-1', role: 'user', text: 'hi', attachments: makeImages(12, 'd') },
      { ...prevAgent, contextUsage: { ...prevAgent.contextUsage, usedTokens: 90000 } },
      liveAgent,
    ],
  };
  const lightHtml = msgApi.agentHtml(liveAgent, { session: lightSession, ui: {} });
  assert.match(lightHtml, /<span class="am-stage"><span class="spinner spinner-sm" aria-hidden="true"><\/span>引擎处理中<\/span>/);
  assert.doesNotMatch(lightHtml, /上下文|冷启动预填充/);

  // Engine, memberId, and post-handoff nativeId isolation
  const otherEngineLive = { ...liveAgent, engine: 'codex' };
  assert.equal(msgApi.latestContextTokensFor(session, otherEngineLive), 0);
  const memberSession = {
    ...session,
    messages: [
      { ...prevAgent, memberId: 'member-a' },
      { ...liveAgent, memberId: 'member-b' },
    ],
  };
  assert.equal(msgApi.latestContextTokensFor(memberSession, { ...liveAgent, memberId: 'member-b' }), 0);
  assert.equal(msgApi.latestContextTokensFor(memberSession, { ...liveAgent, memberId: 'member-a' }), 500335);
  const handedOffSession = { ...session, nativeIds: { antigravity: null } };
  assert.equal(msgApi.latestContextTokensFor(handedOffSession, liveAgent), 0);
});

function heldAcpEngine() {
  const engine = {
    kind: 'antigravity',
    onEvent: null,
    release: null,
    started: null,
    async start() {},
    async initialize() {},
    async close() {},
    pickAuthMethod() { return null; },
    async sessionNew() { return { sessionId: 'native_agy_1' }; },
    async sessionLoad() {},
    sessionPrompt() {
      return new Promise((resolve) => {
        engine.release = () => resolve({ stopReason: 'end_turn' });
        engine.started();
      });
    },
  };
  engine.ready = new Promise((resolve) => { engine.started = resolve; });
  return engine;
}

function subscribeFrames(relay, sessionId) {
  const frames = [];
  const res = {
    writableLength: 0,
    write(raw) {
      const event = /^event: (.+)$/m.exec(raw)[1];
      frames.push({ event, data: JSON.parse(/^data: (.+)$/m.exec(raw)[1]) });
      return true;
    },
  };
  const off = relay.subscribe(sessionId, res, { patch: true });
  return { frames, off };
}

function createHeldRelay(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const project = path.join(root, 'proj');
  const home = path.join(root, 'empty-home');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const engine = heldAcpEngine();
  const scanner = { peek: () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), async close() {} };
  const relay = createRelay({
    dataDir: path.join(root, 'data'),
    resolveEngines: () => [{ id: 'antigravity', name: 'Antigravity', found: true, enabled: true, protocol: 'acp' }],
    createGrok: (opts) => { engine.onEvent = opts.onEvent; return engine; },
    modelSourceVault: createMemoryVault(),
    antigravityAccountVault: createMemoryVault(),
    harnessScanner: scanner,
    libraryHome: home,
    nativeHistory: { home },
    integrationEnv: {},
    git: { run: async () => ({ ok: false }) },
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
    skillRoots: [],
    mcpSources: [],
  });
  relay.store.state.connections.antigravity = {
    id: 'antigravity',
    name: 'Antigravity',
    enabled: true,
    protocol: 'acp',
    command: path.join(root, 'agy.exe'),
    args: [],
  };
  t.after(async () => {
    if (engine.release) engine.release();
    await relay.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { relay, engine, project };
}

test('unit: relay pushes immediately (now:true) on first agent_thought_chunk before any text while coalescing subsequent chunks', { timeout: 10000 }, async (t) => {
  const { relay, engine, project } = createHeldRelay(t, 'mh-first-thought-');
  const session = relay.createSession({ project, engine: 'antigravity' });
  const sending = relay.send(session.id, 'translate this');
  await Promise.race([engine.ready, sending.then(() => { throw new Error('send ended before prompt'); })]);
  const sub = subscribeFrames(relay, session.id);
  t.after(() => sub.off());
  relay.emitSession(session);
  sub.frames.length = 0;

  const job = relay.getJob(session.id);
  const msg = session.messages.at(-1);
  assert.equal(Boolean(job.emittedFirstProgress), false);

  // First thought chunk flushes SYNCHRONOUSLY before any text arrives
  engine.onEvent({
    type: 'notification',
    method: 'session/update',
    params: {
      sessionId: 'native_agy_1',
      update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Inspecting prompt images' } },
    },
  });
  assert.equal(job.emittedFirstProgress, true);
  assert.equal(Object.hasOwn(msg, 'emittedFirstProgress'), false, 'emittedFirstProgress must stay in-memory on job only');
  assert.equal(sub.frames.length, 1, 'first thought must flush immediately without debounce');
  assert.equal(sub.frames[0].event, 'session-patch');
  const patchedMsg = sub.frames[0].data.messages[0] || sub.frames[0].data.deltas?.[0];
  assert.ok(patchedMsg);
  assert.match(JSON.stringify(sub.frames[0].data), /Inspecting prompt images/);

  // Second thought chunk stays coalesced (no immediate synchronous frame)
  const afterFirst = sub.frames.length;
  engine.onEvent({
    type: 'notification',
    method: 'session/update',
    params: {
      sessionId: 'native_agy_1',
      update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: ' and preparing translation' } },
    },
  });
  assert.equal(sub.frames.length, afterFirst, 'subsequent thought chunks must stay coalesced');

  // First visible text still flushes immediately as its own boundary
  engine.onEvent({
    type: 'notification',
    method: 'session/update',
    params: {
      sessionId: 'native_agy_1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '翻译结果：' } },
    },
  });
  assert.ok(sub.frames.length > afterFirst, 'first visible text must still flush immediately');
  assert.match(JSON.stringify(sub.frames.at(-1).data), /翻译结果/);

  engine.release();
  await sending;
  assert.equal(Object.hasOwn(msg, 'emittedFirstProgress'), false);
});

test('unit: relay pushes immediately (now:true) on first tool_call before any thought or text', { timeout: 10000 }, async (t) => {
  const { relay, engine, project } = createHeldRelay(t, 'mh-first-tool-');
  const session = relay.createSession({ project, engine: 'antigravity' });
  const sending = relay.send(session.id, 'inspect file');
  await Promise.race([engine.ready, sending.then(() => { throw new Error('send ended before prompt'); })]);
  const sub = subscribeFrames(relay, session.id);
  t.after(() => sub.off());
  relay.emitSession(session);
  sub.frames.length = 0;

  const job = relay.getJob(session.id);
  const msg = session.messages.at(-1);

  engine.onEvent({
    type: 'notification',
    method: 'session/update',
    params: {
      sessionId: 'native_agy_1',
      update: { sessionUpdate: 'tool_call', toolCallId: 'tc_first', title: 'Read README.md', kind: 'read', status: 'in_progress' },
    },
  });
  assert.equal(job.emittedFirstProgress, true);
  assert.equal(Object.hasOwn(msg, 'emittedFirstProgress'), false);
  assert.equal(sub.frames.length, 1, 'first tool_call must flush immediately');
  assert.match(JSON.stringify(sub.frames[0].data), /Read README\.md/);

  // Second tool_call stays coalesced synchronously
  const afterFirst = sub.frames.length;
  engine.onEvent({
    type: 'notification',
    method: 'session/update',
    params: {
      sessionId: 'native_agy_1',
      update: { sessionUpdate: 'tool_call', toolCallId: 'tc_second', title: 'List dir', kind: 'read', status: 'in_progress' },
    },
  });
  assert.equal(sub.frames.length, afterFirst, 'second tool_call must remain coalesced');

  engine.release();
  await sending;
});

test('unit: context-meter projects heavy Antigravity recovery actions, hides on light/streaming/readOnly/other engines, and respects CSS guardrails', () => {
  const meter = loadContextMeter();
  const base = {
    engine: 'antigravity',
    nativeSessionId: 'agy-heavy-1',
    model: 'gemini-3-pro',
    sourceConnectionId: null,
    sourceConnectionRevision: null,
    accountConnectionId: 'local-native',
    project: 'C:/synthetic/translate',
  };
  const doneMsg = {
    id: 'm-1',
    role: 'agent',
    engine: 'antigravity',
    model: 'gemini-3-pro',
    status: 'completed',
    contextUsage: {
      ...base,
      usedTokens: 500335,
      capacityTokens: 1048576,
      source: 'acp_usage_update',
      estimated: false,
      capacitySource: 'engine_reported',
      observedAt: '2026-12-18T04:00:00.000Z',
    },
  };
  const heavySession = {
    id: 's-heavy',
    engine: 'antigravity',
    model: 'gemini-3-pro',
    project: base.project,
    accountConnectionId: 'local-native',
    nativeIds: { antigravity: 'agy-heavy-1' },
    messages: [
      { id: 'u-1', role: 'user', text: 'batch 1', attachments: makeImages(12, 'cm') },
      doneMsg,
    ],
  };

  const heavy = meter.project({ engine: 'antigravity', model: 'gemini-3-pro', project: base.project, session: heavySession });
  assert.equal(heavy.sessionId, 's-heavy');
  assert.equal(heavy.nativeId, 'agy-heavy-1');
  assert.equal(heavy.readOnly, false);
  assert.equal(heavy.histImages, 12);
  const heavyHtml = meter.body(heavy);
  assert.match(heavyHtml, /cm-heavy-tip/);
  assert.match(heavyHtml, /当前原生会话已累积 500\.3k tokens（含 12 张图片），冷启动首包会明显变慢。/);
  assert.match(heavyHtml, /data-action="th-recover-native" data-mode="fresh-handoff" data-engine="antigravity" data-member="" data-native-id="agy-heavy-1">新开轻会话交接<\/button>/);
  assert.match(heavyHtml, /data-action="th-recover-native" data-mode="compact" data-engine="antigravity" data-member="" data-native-id="agy-heavy-1">压缩原生会话<\/button>/);
  assert.ok(heavyHtml.indexOf('cm-heavy-tip') < heavyHtml.indexOf('<details class="cm-details">'), 'heavy tip must render right above <details class="cm-details">');

  // While streaming (even when rewound from a streaming turn with undefined contextUsage!) -> omitted
  const prefillSession = {
    ...heavySession,
    messages: [
      ...heavySession.messages,
      { id: 'u-2', role: 'user', text: 'next' },
      { id: 'm-2', role: 'agent', engine: 'antigravity', model: 'gemini-3-pro', status: 'streaming' },
    ],
  };
  const prefill = meter.project({ engine: 'antigravity', model: 'gemini-3-pro', project: base.project, session: prefillSession });
  assert.equal(prefill.streaming, true);
  assert.doesNotMatch(meter.body(prefill), /cm-heavy-tip|新开轻会话交接/);

  // Light session (< 200k) -> omitted
  const lightSession = {
    ...heavySession,
    messages: [{ ...doneMsg, contextUsage: { ...doneMsg.contextUsage, usedTokens: 120000 } }],
  };
  const light = meter.project({ engine: 'antigravity', model: 'gemini-3-pro', project: base.project, session: lightSession });
  assert.doesNotMatch(meter.body(light), /cm-heavy-tip|新开轻会话交接/);

  // Read-only session -> omitted
  const roMeter = loadContextMeter({ nativeHistoryReadOnly: () => true });
  const ro = roMeter.project({ engine: 'antigravity', model: 'gemini-3-pro', project: base.project, session: heavySession });
  assert.equal(ro.readOnly, true);
  assert.doesNotMatch(roMeter.body(ro), /cm-heavy-tip|新开轻会话交接/);

  // Non-Antigravity heavy session -> omitted
  const codexBase = { ...base, engine: 'codex', nativeSessionId: 'codex-1', model: 'gpt-5.4' };
  const codexSession = {
    id: 's-codex',
    engine: 'codex',
    model: 'gpt-5.4',
    project: base.project,
    accountConnectionId: 'local-native',
    nativeIds: { codex: 'codex-1' },
    messages: [{ id: 'm-c', role: 'agent', engine: 'codex', model: 'gpt-5.4', status: 'completed', contextUsage: { ...codexBase, usedTokens: 240000, capacityTokens: 258400, source: 'codex_last_usage' } }],
  };
  const codexRes = meter.project({ engine: 'codex', model: 'gpt-5.4', project: base.project, session: codexSession });
  assert.doesNotMatch(meter.body(codexRes), /cm-heavy-tip|新开轻会话交接/);

  // CSS guardrails check
  const css = fs.readFileSync(path.join(WEB, 'css/composer.css'), 'utf8');
  assert.match(css, /\.cm-heavy-tip\s*\{/);
  assert.match(css, /:root\[data-contrast="high"\]\s+\.cm-heavy-tip\s*\{/);
  assert.doesNotMatch(css, /var\(--rim\),\s*inset\s+0\s+0\s+0/);
  assert.doesNotMatch(css, /inset\s+0\s+1px\s+0[^;]*inset\s+0\s+0\s+0/);
});

test('Real Chrome + real Relay: heavy Antigravity prefill indicator, popover 1-click recovery buttons across themes, and popover close on click', {
  timeout: 45000,
  skip: !CHROME && 'Chrome unavailable',
}, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-agy-latency-ux-'));
  const project = path.join(root, 'project');
  const home = path.join(root, 'empty-home');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  const relay = createRelay({
    dataDir: path.join(root, 'data'),
    noModelCalls: true,
    resolveEngines: () => [{ id: 'antigravity', name: 'Antigravity', found: true, enabled: true, protocol: 'acp' }],
    modelSourceVault: createMemoryVault(),
    antigravityAccountVault: createMemoryVault(),
    integrationEnv: {},
    skillRoots: [],
    mcpSources: [],
    libraryHome: home,
    nativeHistory: { roots: { codex: [], grok: [], claude: [], kimi: [], pi: [], antigravity: [] }, home },
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
  });
  relay.store.state.connections.antigravity = {
    id: 'antigravity',
    name: 'Antigravity',
    enabled: true,
    protocol: 'acp',
    command: path.join(root, 'agy.exe'),
    args: [],
  };

  // Session A: heavy idle Antigravity (500,335 tokens + 12 images)
  const heavyIdle = relay.createSession({ engine: 'antigravity', project, model: 'gemini-3-pro', title: '翻译重会话' });
  heavyIdle.nativeId = 'agy-heavy-idle';
  heavyIdle.nativeIds = { antigravity: 'agy-heavy-idle' };
  heavyIdle.accountConnectionId = 'local-native';
  heavyIdle.messages.push(
    { id: 'u-a1', role: 'user', text: '翻译第一批截图', attachments: makeImages(6, 'a1'), createdAt: '2026-12-18T03:00:00.000Z' },
    {
      id: 'm-a1', role: 'agent', engine: 'antigravity', model: 'gemini-3-pro', status: 'completed',
      text: '第一批翻译已完成。',
      createdAt: '2026-12-18T03:00:05.000Z', finishedAt: '2026-12-18T03:01:00.000Z',
      contextUsage: {
        engine: 'antigravity', nativeSessionId: 'agy-heavy-idle', model: 'gemini-3-pro',
        project, accountConnectionId: 'local-native',
        usedTokens: 500335, capacityTokens: 1048576, source: 'acp_usage_update',
        estimated: false, capacitySource: 'engine_reported', observedAt: '2026-12-18T03:01:00.000Z',
      },
      usage: { inputTokens: 120000, outputTokens: 2000, cachedInputTokens: 380000, totalTokens: 502000, inputIncludesCached: false, usageComplete: true, usageSource: 'native_result' },
    },
    { id: 'u-a2', role: 'user', text: '补充截图', attachments: makeImages(6, 'a2'), createdAt: '2026-12-18T03:02:00.000Z' },
    {
      id: 'm-a2', role: 'agent', engine: 'antigravity', model: 'gemini-3-pro', status: 'completed',
      text: '第二批翻译已完成。',
      createdAt: '2026-12-18T03:02:05.000Z', finishedAt: '2026-12-18T03:03:00.000Z',
      contextUsage: {
        engine: 'antigravity', nativeSessionId: 'agy-heavy-idle', model: 'gemini-3-pro',
        project, accountConnectionId: 'local-native',
        usedTokens: 500335, capacityTokens: 1048576, source: 'acp_usage_update',
        estimated: false, capacitySource: 'engine_reported', observedAt: '2026-12-18T03:03:00.000Z',
      },
    },
  );

  // Session B: heavy streaming/prefilling Antigravity (prior 500,335 tokens + 12 images, current turn accepted & prefilling)
  const heavyStreaming = relay.createSession({ engine: 'antigravity', project, model: 'gemini-3-pro', title: '翻译预填充中' });
  heavyStreaming.nativeId = 'agy-heavy-live';
  heavyStreaming.nativeIds = { antigravity: 'agy-heavy-live' };
  heavyStreaming.accountConnectionId = 'local-native';
  heavyStreaming.busy = true;
  heavyStreaming.messages.push(
    { id: 'u-b1', role: 'user', text: '历史截图', attachments: makeImages(12, 'b1'), createdAt: '2026-12-18T03:10:00.000Z' },
    {
      id: 'm-b1', role: 'agent', engine: 'antigravity', model: 'gemini-3-pro', status: 'completed',
      text: '上一轮已完成。',
      createdAt: '2026-12-18T03:10:05.000Z', finishedAt: '2026-12-18T03:11:00.000Z',
      contextUsage: {
        engine: 'antigravity', nativeSessionId: 'agy-heavy-live', model: 'gemini-3-pro',
        project, accountConnectionId: 'local-native',
        usedTokens: 500335, capacityTokens: 1048576, source: 'acp_usage_update',
        estimated: false, capacitySource: 'engine_reported', observedAt: '2026-12-18T03:11:00.000Z',
      },
    },
    { id: 'u-b2', role: 'user', text: '再翻译一段', createdAt: '2026-12-18T03:12:00.000Z' },
    {
      id: 'm-b2', role: 'agent', engine: 'antigravity', model: 'gemini-3-pro', status: 'streaming',
      deliveryState: 'accepted', turnId: 'acp_turn_42',
      startedAt: new Date(Date.now() - 12000).toISOString(),
      createdAt: new Date(Date.now() - 12000).toISOString(),
      text: '',
      execution: { items: [], thoughts: [] },
    },
  );

  // Session C: light idle Antigravity (45,000 tokens)
  const lightIdle = relay.createSession({ engine: 'antigravity', project, model: 'gemini-3-pro', title: '轻会话' });
  lightIdle.nativeId = 'agy-light-idle';
  lightIdle.nativeIds = { antigravity: 'agy-light-idle' };
  lightIdle.accountConnectionId = 'local-native';
  lightIdle.messages.push(
    { id: 'u-c1', role: 'user', text: 'hello', createdAt: '2026-12-18T03:20:00.000Z' },
    {
      id: 'm-c1', role: 'agent', engine: 'antigravity', model: 'gemini-3-pro', status: 'completed',
      text: '你好！',
      createdAt: '2026-12-18T03:20:02.000Z', finishedAt: '2026-12-18T03:20:04.000Z',
      contextUsage: {
        engine: 'antigravity', nativeSessionId: 'agy-light-idle', model: 'gemini-3-pro',
        project, accountConnectionId: 'local-native',
        usedTokens: 45000, capacityTokens: 1048576, source: 'acp_usage_update',
        estimated: false, capacitySource: 'engine_reported', observedAt: '2026-12-18T03:20:04.000Z',
      },
    },
  );

  // Session D: second heavy idle Antigravity session to test clicking "压缩原生会话"
  const heavyCompact = relay.createSession({ engine: 'antigravity', project, model: 'gemini-3-pro', title: '压缩测试重会话' });
  heavyCompact.nativeId = 'agy-heavy-compact';
  heavyCompact.nativeIds = { antigravity: 'agy-heavy-compact' };
  heavyCompact.accountConnectionId = 'local-native';
  heavyCompact.messages.push(
    { id: 'u-d1', role: 'user', text: 'batch', attachments: makeImages(4, 'd1'), createdAt: '2026-12-18T03:30:00.000Z' },
    {
      id: 'm-d1', role: 'agent', engine: 'antigravity', model: 'gemini-3-pro', status: 'completed',
      text: '已完成。',
      createdAt: '2026-12-18T03:30:05.000Z', finishedAt: '2026-12-18T03:31:00.000Z',
      contextUsage: {
        engine: 'antigravity', nativeSessionId: 'agy-heavy-compact', model: 'gemini-3-pro',
        project, accountConnectionId: 'local-native',
        usedTokens: 250000, capacityTokens: 1048576, source: 'acp_usage_update',
        estimated: false, capacitySource: 'engine_reported', observedAt: '2026-12-18T03:31:00.000Z',
      },
    },
  );

  const server = createAppServer({ relay, publicDir: WEB, port: 0 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--disable-background-networking'] });
  t.after(async () => {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
    await relay.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const page = await browser.newPage({ viewport: { width: 1366, height: 860 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(10000);
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));

  // 1. Heavy streaming session: stage shows 500.3k + 12 图 + helpful tooltip, popover hides recovery buttons while streaming
  await page.goto(`http://127.0.0.1:${port}/#/task/${heavyStreaming.id}`);
  const stageEl = page.locator('.am-stage');
  await stageEl.waitFor();
  const stageText = (await stageEl.textContent()).trim();
  const stageTip = await stageEl.getAttribute('data-tip');
  assert.equal(stageText, '引擎处理中 · 上下文 500.3k · 12 图');
  assert.ok(stageTip && stageTip.includes('500.3k tokens（含 12 张历史图片）') && stageTip.includes('新开轻会话交接'));

  const meterBtn = page.locator('.cmp-context-meter');
  await meterBtn.waitFor();
  await meterBtn.click();
  const card = page.locator('.cm-card:not(.is-leaving)');
  await card.waitFor();
  assert.match(await card.textContent(), /500\.3k/);
  assert.equal(await card.locator('.cm-heavy-tip').count(), 0, 'recovery buttons must be hidden while streaming');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.cm-card:not(.is-leaving)'));

  // 2. Light idle session: popover omits heavy-context box
  await page.goto(`http://127.0.0.1:${port}/#/task/${lightIdle.id}`);
  await page.waitForFunction(() => {
    const meters = document.querySelectorAll('.cmp-context-meter');
    return meters.length === 1 && Math.round(Number(meters[0].dataset.percent || 0)) === 4;
  });
  await meterBtn.click();
  await card.waitFor();
  assert.match(await card.textContent(), /45k/);
  assert.equal(await card.locator('.cm-heavy-tip').count(), 0, 'recovery buttons must be omitted on light sessions');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.cm-card:not(.is-leaving)'));

  // 3. Heavy idle session: popover renders 1-click buttons across light/dark/high-contrast, and click triggers real recovery + closes popover
  await page.goto(`http://127.0.0.1:${port}/#/task/${heavyIdle.id}`);
  await page.waitForFunction(() => {
    const meters = document.querySelectorAll('.cmp-context-meter');
    return meters.length === 1 && Math.round(Number(meters[0].dataset.percent || 0)) === 48;
  });
  await meterBtn.click();
  await card.waitFor();
  const heavyBox = card.locator('.cm-heavy-tip');
  await heavyBox.waitFor();
  assert.match(await heavyBox.textContent(), /当前原生会话已累积 500\.3k tokens（含 12 张图片），冷启动首包会明显变慢。/);

  const handoffBtn = heavyBox.locator('button[data-action="th-recover-native"][data-mode="fresh-handoff"]');
  const compactBtn = heavyBox.locator('button[data-action="th-recover-native"][data-mode="compact"]');
  assert.equal(await handoffBtn.textContent(), '新开轻会话交接');
  assert.equal(await compactBtn.textContent(), '压缩原生会话');
  assert.equal(await handoffBtn.getAttribute('data-native-id'), 'agy-heavy-idle');
  assert.equal(await compactBtn.getAttribute('data-native-id'), 'agy-heavy-idle');

  // Verify layout & theme rendering in light, dark, and high-contrast modes
  for (const [theme, contrast] of [['light', 'normal'], ['dark', 'normal'], ['dark', 'high']]) {
    await page.evaluate(([th, ct]) => {
      document.documentElement.dataset.theme = th;
      if (ct === 'high') document.documentElement.dataset.contrast = 'high';
      else delete document.documentElement.dataset.contrast;
    }, [theme, contrast]);
    const geom = await page.evaluate(() => {
      const c = document.querySelector('.cm-card:not(.is-leaving)');
      const box = c.querySelector('.cm-heavy-tip');
      const det = c.querySelector('.cm-details');
      const btns = Array.from(box.querySelectorAll('button'));
      const cRect = c.getBoundingClientRect();
      const bRect = box.getBoundingClientRect();
      const dRect = det.getBoundingClientRect();
      return {
        aboveDetails: bRect.bottom <= dRect.top + 2,
        fitsInsideCard: bRect.left >= cRect.left && bRect.right <= cRect.right + 1,
        btnHeights: btns.map((b) => Math.round(b.getBoundingClientRect().height)),
        borderColor: getComputedStyle(box).borderTopColor,
      };
    });
    assert.equal(geom.aboveDetails, true, `heavy tip must sit above details (${theme}/${contrast})`);
    assert.equal(geom.fitsInsideCard, true, `heavy tip must fit inside card (${theme}/${contrast})`);
    assert.ok(geom.btnHeights.every((h) => h >= 22), `buttons must have visible height (${theme}/${contrast})`);
    assert.ok(geom.borderColor && geom.borderColor !== 'rgba(0, 0, 0, 0)', `border must be styled (${theme}/${contrast})`);
  }

  // Click "新开轻会话交接": popover must close immediately and real backend recovery must succeed
  const recoverPromise = page.waitForResponse((r) => r.url().includes(`/api/sessions/${heavyIdle.id}/recover-native`) && r.request().method() === 'POST');
  await handoffBtn.click();
  await page.waitForFunction(() => !document.querySelector('.cm-card:not(.is-leaving)'));
  assert.equal(await meterBtn.getAttribute('aria-expanded'), 'false');

  const recoverRes = await recoverPromise;
  assert.equal(recoverRes.status(), 200);
  const recoverJson = await recoverRes.json();
  assert.equal(recoverJson.ok, true);
  assert.equal(recoverJson.mode, 'fresh-handoff');
  assert.equal(recoverJson.previousNativeId, 'agy-heavy-idle');

  // Verify real relay state rotated nativeId, archived old nativeId, and prepared handoff capsule
  const updated = relay.getSession(heavyIdle.id);
  assert.equal(updated.nativeIds.antigravity, null);
  assert.ok(Array.isArray(updated.archivedNativeIds) && updated.archivedNativeIds.some((e) => e.nativeId === 'agy-heavy-idle'));
  assert.ok(updated.pendingHandoffCapsule && updated.pendingHandoffCapsule.fromBinding?.engine === 'antigravity');

  // Toast feedback appears unobstructed
  await page.waitForFunction(() => (document.body.textContent || '').includes('已准备好文字摘要'));

  // 4. Verify clicking "压缩原生会话" also closes popover immediately and posts mode=compact
  const compactBodies = [];
  await page.route(`**/api/sessions/${heavyCompact.id}/recover-native`, async (route) => {
    compactBodies.push(JSON.parse(route.request().postData() || '{}'));
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, mode: 'compact', engine: 'antigravity', sessionId: heavyCompact.id, nativeId: 'agy-heavy-compact', skippedRecent: false }),
    });
  });
  await page.goto(`http://127.0.0.1:${port}/#/task/${heavyCompact.id}`);
  await page.waitForFunction(() => {
    const meters = document.querySelectorAll('.cmp-context-meter');
    return meters.length === 1 && Math.round(Number(meters[0].dataset.percent || 0)) === 24;
  });
  await meterBtn.click();
  await card.waitFor();
  const compactBtnD = card.locator('button[data-action="th-recover-native"][data-mode="compact"]');
  await compactBtnD.waitFor();
  await compactBtnD.click();
  await page.waitForFunction(() => !document.querySelector('.cm-card:not(.is-leaving)'));
  assert.equal(await meterBtn.getAttribute('aria-expanded'), 'false');
  await page.waitForFunction(() => (document.body.textContent || '').includes('已完成原生会话磁盘压缩'));
  assert.equal(compactBodies.length, 1);
  assert.equal(compactBodies[0].mode, 'compact');
  assert.equal(compactBodies[0].engine, 'antigravity');
  assert.equal(compactBodies[0].expectedNativeId, 'agy-heavy-compact');

  assert.deepEqual(pageErrors, []);
});
