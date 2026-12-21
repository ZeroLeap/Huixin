'use strict';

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
const browserOpts = { timeout: 60000, skip: !CHROME && 'Chrome unavailable' };

function readJs(name) {
  return fs.readFileSync(path.join(WEB, 'js', name), 'utf8');
}

function loadModelEnv() {
  const apiCalls = [];
  const storage = new Map();
  const events = [];
  const MH = {
    emit(name, data) { events.push([name, data]); },
    api: {
      get: async (url) => { apiCalls.push(['GET', url]); return {}; },
      post: async (url, body) => {
        apiCalls.push(['POST', url, body]);
        if (/\/api\/sessions\/([^/]+)\/fork$/.test(url)) {
          return {
            id: 's_forked_1',
            title: (body && body.title) || '原对话 · 分叉',
            project: 'D:/Synthetic/Proj',
            engine: 'codex',
            messages: [
              { id: 'mf_1', role: 'user', text: '第一问', createdAt: '2026-12-18T08:00:00.000Z' },
              { id: 'mf_2', role: 'agent', engine: 'codex', status: 'completed', text: '第一答', createdAt: '2026-12-18T08:00:05.000Z', finishedAt: '2026-12-18T08:00:08.000Z' },
            ],
            forkedFrom: { sessionId: 's_src', messageId: (body && body.messageId) || 'm2', at: '2026-12-18T08:05:00.000Z' },
            createdAt: '2026-12-18T08:05:00.000Z',
            updatedAt: '2026-12-18T08:05:00.000Z',
            rev: 1,
          };
        }
        return {};
      },
      patch: async (url, body) => {
        apiCalls.push(['PATCH', url, body]);
        const m = url.match(/^\/api\/sessions\/([^/?]+)/);
        if (m) {
          const sid = decodeURIComponent(m[1]);
          return {
            id: sid,
            rev: 2,
            updatedAt: '2026-12-18T08:10:00.000Z',
            unread: body && 'unread' in body ? body.unread : false,
            compact: url.includes('compact=1'),
          };
        }
        return { ok: true };
      },
      del: async (url) => { apiCalls.push(['DELETE', url]); return {}; },
      qs: () => '',
    },
  };
  const env = {
    window: { MH },
    MH,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    document: { hidden: false, addEventListener: () => {} },
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    Date,
    console,
    URL,
    URLSearchParams,
  };
  vm.runInNewContext(readJs('model.js'), env, { filename: 'model.js' });
  return { M: MH.model, MH, apiCalls, storage, events };
}

function loadAgentViewEnv({ tasks = [], models = {} } = {}) {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const taskMap = new Map(tasks.map((t) => [t.id, t]));
  const MH = {
    esc,
    rich: esc,
    icon: (k) => '<i data-ic="' + k + '"></i>',
    tile: (e) => '<i data-tile="' + e + '"></i>',
    engineName: (e) => ({ antigravity: 'Antigravity', codex: 'Codex', pi: 'Pi' }[e] || e),
    effortLabel: (e) => e,
    modeLabel: (m) => m,
    clockTime: () => '08:30',
    ago: () => '刚刚',
    duration: (ms) => Math.round(ms / 1000) + ' 秒',
    tokens: (n) => String(n),
    promptTokens: () => null,
    executionErrorInfo: (x) => x,
    model: {
      settings: {},
      task: (id) => taskMap.get(id) || null,
      modelInfo: (e, id) => models[id] || null,
      modelSource: () => null,
      isLiveMessage: (m) => m && (m.status === 'streaming' || m.status === 'stopping'),
    },
  };
  const env = {
    window: { MH },
    MH,
    document: { hidden: false },
    performance: { now: () => 1000 },
    Date,
    console,
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
  vm.runInNewContext(readJs('agent-view.js'), env, { filename: 'agent-view.js' });
  return { MH };
}

test('unit: M.forkSession posts to /api/sessions/:id/fork, merges returned session, and supports messageId/title', async () => {
  const { M, apiCalls } = loadModelEnv();
  M.sessions = [{ id: 's_src', title: '原对话', engine: 'codex', messages: [{ id: 'm1', role: 'user', text: 'hi' }], rev: 1 }];
  const forked = await M.forkSession('s_src', { messageId: 'm1', title: '自定义分叉' });
  assert.equal(forked.id, 's_forked_1');
  assert.equal(forked.title, '自定义分叉');
  assert.equal(M.session('s_forked_1').id, 's_forked_1');
  const postCall = apiCalls.find((c) => c[0] === 'POST' && c[1] === '/api/sessions/s_src/fork');
  assert.ok(postCall, 'must POST /api/sessions/s_src/fork');
  assert.deepEqual(JSON.parse(JSON.stringify(postCall[2])), { messageId: 'm1', title: '自定义分叉' });
});

test('unit: M.setSessionUnread toggles unread/read, deletes ui.seen via null PATCH, holds against passive markSeen, and clears cleanly', async () => {
  const { M, apiCalls, storage } = loadModelEnv();
  const s = {
    id: 's_u1',
    title: '未读测试',
    engine: 'codex',
    unread: false,
    rev: 1,
    updatedAt: '2026-12-18T08:00:00.000Z',
    messages: [
      { id: 'm1', role: 'user', text: '你好', createdAt: '2026-12-18T08:00:00.000Z' },
      { id: 'm2', role: 'agent', status: 'completed', text: '好的', createdAt: '2026-12-18T08:00:01.000Z', finishedAt: '2026-12-18T08:00:05.000Z' },
    ],
  };
  M.sessions = [s];
  M.ui.seen.s_u1 = '2026-12-18T08:01:00.000Z';
  assert.equal(M.isUnread(s), false);

  await M.setSessionUnread('s_u1', true);
  assert.equal(M.isUnread(s), true, 'session must immediately become unread');
  assert.equal(M.ui.seen.s_u1, undefined, 'ui.seen entry must be deleted');
  const uiPatch = apiCalls.find((c) => c[0] === 'PATCH' && c[1] === '/api/ui');
  assert.ok(uiPatch, 'must persist seen deletion via PATCH /api/ui');
  assert.deepEqual(JSON.parse(JSON.stringify(uiPatch[2])), { seen: { s_u1: null } }, 'PATCH /api/ui uses null so store.js deletes seen key');
  const sessPatch = apiCalls.find((c) => c[0] === 'PATCH' && c[1] === '/api/sessions/s_u1?compact=1');
  assert.ok(sessPatch && sessPatch[2].unread === true, 'must persist session.unread = true');
  assert.equal(JSON.parse(storage.get('mh-v05-seen') || '{}').s_u1, undefined, 'localStorage seen entry removed');

  // Passive markSeen (e.g. from view-thread poll while viewing) must NOT immediately wipe manual unread
  M.markSeen('s_u1');
  assert.equal(M.isUnread(s), true, 'passive markSeen must preserve manual unread while active');

  // Marking as read via setSessionUnread(id, false) clears unread cleanly
  await M.setSessionUnread('s_u1', false);
  assert.equal(M.isUnread(s), false, 'session must become read again');
  assert.ok(M.ui.seen.s_u1, 'ui.seen timestamp restored when marked read');
});

test('unit: agent-view renders unstarted restarted queued bubble as calm 待续办 without （未确认） or 结束待核对', () => {
  const pausedTask = {
    id: 't_unstarted',
    sessionId: 's_g1',
    status: 'paused',
    pausedReason: 'restart',
    startedAt: null,
    engine: 'antigravity',
    requestedModel: 'gemini-4-neon-xhigh',
  };
  const startedTask = {
    id: 't_started',
    sessionId: 's_g1',
    status: 'interrupted',
    startedAt: '2026-12-18T08:00:00.000Z',
    engine: 'antigravity',
    requestedModel: 'gemini-4-neon-xhigh',
    error: '服务已重启，任务未完成',
  };
  const { MH } = loadAgentViewEnv({
    tasks: [pausedTask, startedTask],
    models: { 'gemini-4-neon-xhigh': { id: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' } },
  });

  // Case 1: unstarted not_delivered + restart-paused queued bubble (even if legacy errorInfo had executionEnded: null)
  const unstartedMsg = {
    id: 'm_unstarted',
    role: 'agent',
    engine: 'antigravity',
    status: 'interrupted',
    taskId: 't_unstarted',
    startedAt: null,
    turnId: null,
    confirmedModel: null,
    requestedModel: 'gemini-4-neon-xhigh',
    deliveryState: 'not_delivered',
    error: '服务已重启，排队任务未执行',
    errorInfo: { executionEnded: null },
    text: '',
    createdAt: '2026-12-18T08:01:00.000Z',
  };
  const session = { id: 's_g1', engine: 'antigravity', stopState: 'unconfirmed', messages: [unstartedMsg] };
  const html = MH.msg.agentHtml(unstartedMsg, { session, ui: {} });

  assert.match(html, /<b>待续办<\/b>/, 'must render calm 待续办 title');
  assert.match(html, /服务重启前尚未开始执行/, 'must render concise unstarted restart message');
  assert.match(html, /data-action="th-retry" data-task="t_unstarted"[^>]*>.*续办/, 'must show crisp 续办 button');
  assert.match(html, /Gemini 4 Neon \(XHigh\)/, 'must show clean requested model name');
  assert.doesNotMatch(html, /（未确认）/, 'must NOT append ugly （未确认） when never started');
  assert.doesNotMatch(html, /已中断|结束待核对|诊断详情/, 'must NOT show alarming 已中断 / 结束待核对 / 诊断详情');

  // Case 2: unstarted bubble with status === 'paused' (via replyStatus from streaming + paused task)
  const pausedStreamingMsg = {
    ...unstartedMsg,
    id: 'm_paused_stream',
    status: 'streaming',
    deliveryState: 'queued',
    errorInfo: null,
  };
  const html2 = MH.msg.agentHtml(pausedStreamingMsg, { session: { id: 's_g1', engine: 'antigravity' }, ui: {} });
  assert.match(html2, /<b>待续办<\/b>/);
  assert.match(html2, /服务重启前尚未开始执行/);
  assert.doesNotMatch(html2, /（未确认）/);

  // Case 3: actually started interrupted turn retains normal 已中断 + （未确认） behavior
  const startedMsg = {
    id: 'm_started',
    role: 'agent',
    engine: 'antigravity',
    status: 'interrupted',
    taskId: 't_started',
    startedAt: '2026-12-18T08:00:00.000Z',
    turnId: 'turn_1',
    confirmedModel: null,
    requestedModel: 'gemini-4-neon-xhigh',
    error: '服务已重启，任务未完成',
    text: '做到一半…',
    createdAt: '2026-12-18T08:00:00.000Z',
  };
  const html3 = MH.msg.agentHtml(startedMsg, { session: { id: 's_g1', engine: 'antigravity', stopState: null }, ui: {} });
  assert.match(html3, /<b>已中断<\/b>/, 'started interrupted turn keeps normal 已中断 title');
  assert.match(html3, /Gemini 4 Neon \(XHigh\)（未确认）/, 'started turn without confirmed model keeps （未确认）');
});

async function createMenuE2E(t, opts = {}) {
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  t.after(() => browser.close().catch(() => {}));
  const context = await browser.newContext({ viewport: opts.viewport || { width: 1280, height: 800 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));

  // Mock clipboard writeText in page so Share -> Copy Markdown can be asserted deterministically
  await page.addInitScript(() => {
    window.__copiedTexts = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text) => {
          window.__copiedTexts.push(String(text));
        },
      },
    });
  });

  const origin = 'http://127.0.0.1:4199';
  const project = 'D:/Synthetic/MenuTest';
  const space = {
    id: 'sp_team',
    name: '前端精修组',
    mode: 'free',
    folders: [project],
    members: [
      { id: 'mem_codex', name: 'Codex 助手', role: '后端', engine: 'codex', model: 'gpt-5', executionMode: 'project', color: '#10a37f', shape: 'circle' },
      { id: 'mem_agy', name: 'Antigravity', role: '前端', engine: 'antigravity', model: 'gemini-4-neon-xhigh', executionMode: 'project', color: '#3b82f6', shape: 'squircle' },
    ],
  };

  const fullMessages = [
    { id: 'm_u1', role: 'user', text: '先帮我梳理菜单功能清单', createdAt: '2026-12-18T08:00:00.000Z' },
    { id: 'm_a1', role: 'agent', engine: 'codex', memberId: 'mem_codex', memberSnapshot: space.members[0], status: 'completed', text: '好的，已完成第一轮功能梳理与接口设计。', createdAt: '2026-12-18T08:00:02.000Z', finishedAt: '2026-12-18T08:00:09.000Z' },
    { id: 'm_u2', role: 'user', text: '再把分叉弹窗和分享菜单补齐', createdAt: '2026-12-18T08:01:00.000Z' },
    { id: 'm_a2', role: 'agent', engine: 'antigravity', memberId: 'mem_agy', memberSnapshot: space.members[1], status: 'completed', text: '第二轮前端交互与样式优化也已完成。', createdAt: '2026-12-18T08:01:03.000Z', finishedAt: '2026-12-18T08:01:12.000Z' },
  ];

  const sessions = {
    s1: {
      id: 's1',
      title: '任务菜单与分叉测试',
      engine: 'codex',
      model: 'gpt-5',
      project,
      spaceId: space.id,
      executionMode: 'project',
      busy: false,
      unread: false,
      rev: 1,
      createdAt: '2026-12-18T08:00:00.000Z',
      updatedAt: '2026-12-18T08:01:12.000Z',
      messages: fullMessages,
    },
    s_summary: {
      id: 's_summary',
      title: '摘要未水合对话',
      engine: 'codex',
      model: 'gpt-5',
      project,
      spaceId: space.id,
      executionMode: 'project',
      busy: false,
      unread: false,
      rev: 1,
      createdAt: '2026-12-18T08:00:00.000Z',
      updatedAt: '2026-12-18T08:01:12.000Z',
      _summary: true,
      _messageCount: 4,
      messages: [],
    },
    s_empty: {
      id: 's_empty',
      title: '空对话',
      engine: 'codex',
      project,
      executionMode: 'project',
      busy: false,
      unread: false,
      rev: 1,
      createdAt: '2026-12-18T07:50:00.000Z',
      updatedAt: '2026-12-18T07:50:00.000Z',
      messages: [],
    },
    s_paused: {
      id: 's_paused',
      title: '重启待续办测试',
      engine: 'antigravity',
      model: 'gemini-4-neon-xhigh',
      project,
      executionMode: 'project',
      busy: false,
      stopState: null,
      unread: false,
      rev: 1,
      createdAt: '2026-12-18T08:02:00.000Z',
      updatedAt: '2026-12-18T08:02:10.000Z',
      messages: [
        { id: 'mp_u1', role: 'user', text: '重启前排队的任务', createdAt: '2026-12-18T08:02:00.000Z' },
        {
          id: 'mp_a1',
          role: 'agent',
          engine: 'antigravity',
          status: 'interrupted',
          taskId: 'tk_paused_1',
          startedAt: null,
          turnId: null,
          confirmedModel: null,
          requestedModel: 'gemini-4-neon-xhigh',
          deliveryState: 'not_delivered',
          error: '服务已重启，排队任务未执行',
          text: '',
          createdAt: '2026-12-18T08:02:01.000Z',
        },
      ],
    },
  };

  const tasks = {
    tk_paused_1: {
      id: 'tk_paused_1',
      sessionId: 's_paused',
      status: 'paused',
      pausedReason: 'restart',
      startedAt: null,
      engine: 'antigravity',
      requestedModel: 'gemini-4-neon-xhigh',
      input: { text: '重启前排队的任务', engine: 'antigravity', model: 'gemini-4-neon-xhigh' },
      createdAt: '2026-12-18T08:02:00.000Z',
    },
  };

  const connections = [
    { id: 'codex', name: 'Codex', enabled: true, found: true, available: true, protocol: 'app-server', models: ['gpt-5'], capabilities: { skills: true, mcp: true, executionModes: ['read-only', 'project', 'full'] } },
    { id: 'antigravity', name: 'Antigravity', enabled: true, found: true, available: true, protocol: 'acp', models: ['gemini-4-neon-xhigh'], capabilities: { skills: true, mcp: true, executionModes: ['read-only', 'project', 'full'] } },
  ];

  const requests = [];
  const uiState = { seen: { s1: '2026-12-18T08:05:00.000Z', s_empty: '2026-12-18T08:05:00.000Z', s_paused: '2026-12-18T08:05:00.000Z' }, dismissed: {} };
  let forkSeq = 0;

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) {
      const file = path.resolve(WEB, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
      return file.startsWith(WEB + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()
        ? route.fulfill({ path: file })
        : route.fulfill({ status: 404 });
    }
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    const key = url.pathname.slice(5);
    const body = req.method() === 'POST' || req.method() === 'PATCH' ? (req.postDataJSON() || {}) : {};
    requests.push({ method: req.method(), key, query: url.search, body });

    if (key === 'health') return route.fulfill({ json: { ok: true, noModelCalls: true, bootId: 'b1' } });
    if (key === 'state') {
      return route.fulfill({
        json: {
          sessions,
          tasks,
          workflows: {},
          spaces: { [space.id]: space },
          ui: uiState,
          settings: { defaultEngine: 'codex', defaultProject: project, defaultExecutionMode: 'project' },
          projects: { p1: { id: 'p1', path: project, label: 'MenuTest' } },
          connections: Object.fromEntries(connections.map((c) => [c.id, c])),
          engines: connections,
          prompts: [],
        },
      });
    }
    if (key === 'sessions') return route.fulfill({ json: { sessions: Object.values(sessions) } });
    const sessGet = key.match(/^sessions\/([^/]+)$/);
    if (req.method() === 'GET' && sessGet && sessions[sessGet[1]]) {
      if (sessGet[1] === 's_summary') {
        const { _summary, _messageCount, ...rest } = sessions.s_summary;
        return route.fulfill({ json: { ...rest, messages: fullMessages } });
      }
      return route.fulfill({ json: sessions[sessGet[1]] });
    }
    if (req.method() === 'PATCH' && sessGet && sessions[sessGet[1]]) {
      const target = sessions[sessGet[1]];
      if ('unread' in body) target.unread = Boolean(body.unread);
      if ('pinned' in body) target.pinned = Boolean(body.pinned);
      target.rev = (target.rev || 1) + 1;
      target.updatedAt = new Date().toISOString();
      if (url.searchParams.get('compact') === '1') {
        return route.fulfill({ json: { id: target.id, rev: target.rev, updatedAt: target.updatedAt, unread: target.unread, pinned: !!target.pinned, compact: true } });
      }
      return route.fulfill({ json: target });
    }
    const forkMatch = key.match(/^sessions\/([^/]+)\/fork$/);
    if (req.method() === 'POST' && forkMatch && sessions[forkMatch[1]]) {
      const src = sessions[forkMatch[1]];
      const srcMsgs = src.id === 's_summary' ? fullMessages : src.messages;
      forkSeq++;
      const idx = body.messageId ? srcMsgs.findIndex((m) => m.id === body.messageId) : srcMsgs.length - 1;
      const sliced = idx >= 0 ? srcMsgs.slice(0, idx + 1) : srcMsgs.slice();
      const newId = 's_fork_' + forkSeq;
      const forked = {
        ...src,
        id: newId,
        _summary: false,
        title: (body.title || src.title + ' · 分叉'),
        rev: 1,
        createdAt: '2026-12-18T08:20:0' + forkSeq + '.000Z',
        updatedAt: '2026-12-18T08:20:0' + forkSeq + '.000Z',
        forkedFrom: { sessionId: src.id, messageId: body.messageId || (sliced.at(-1) && sliced.at(-1).id) || null, at: '2026-12-18T08:20:0' + forkSeq + '.000Z' },
        messages: sliced.map((m, i) => ({ ...m, id: 'mf_' + forkSeq + '_' + i })),
      };
      sessions[newId] = forked;
      return route.fulfill({ status: 201, json: forked });
    }
    if (req.method() === 'PATCH' && key === 'ui') {
      if (body && body.seen && typeof body.seen === 'object') {
        for (const [k, v] of Object.entries(body.seen)) {
          if (v === null) delete uiState.seen[k];
          else uiState.seen[k] = v;
        }
      }
      return route.fulfill({ json: { ui: uiState } });
    }
    if (key === 'runtimes') return route.fulfill({ json: { runtimes: [] } });
    if (key === 'connections') return route.fulfill({ json: { connections } });
    if (key === 'projects') return route.fulfill({ json: { projects: [{ id: 'p1', path: project, label: 'MenuTest' }] } });
    if (key === 'tasks') return route.fulfill({ json: { tasks: Object.values(tasks) } });
    if (key === 'workflows') return route.fulfill({ json: { workflows: [] } });
    if (key === 'spaces') return route.fulfill({ json: { spaces: [space] } });
    if (key === 'teams') return route.fulfill({ json: { teams: [] } });
    if (key === 'prompts') return route.fulfill({ json: { prompts: [] } });
    if (key === 'schedules') return route.fulfill({ json: { schedules: [] } });
    if (key === 'models') return route.fulfill({ json: { engine: url.searchParams.get('engine') || 'codex', status: 'ready', models: [] } });
    if (key === 'capability-catalog' || key === 'capability-catalog/prepare') {
      return route.fulfill({ json: { engine: url.searchParams.get('engine') || 'codex', project, status: 'ready', skills: [], mcp: [] } });
    }
    if (key === 'commands') return route.fulfill({ json: { engine: 'codex', commands: [] } });
    return route.fulfill({ json: {} });
  });

  await page.goto(origin + '/#/task/s1', { waitUntil: 'domcontentloaded' });
  await page.locator('.th-composer textarea.cmp-input').first().waitFor({ timeout: 10000 });
  await page.evaluate(() => document.fonts.ready);
  return { page, errors, requests, sessions, uiState };
}

test('Real Chrome E2E: task menu enables 分叉 / 分享 / 标记未读已读, drops dead 项目 stub, and avoids Ctrl+Alt+R clipping', browserOpts, async (t) => {
  const { page, errors, requests } = await createMenuE2E(t);

  // 1. Open thread '⋯' task menu and inspect geometry & enabled states
  const moreBtn = page.locator('[data-action="th-more"]').first();
  await moreBtn.waitFor();
  await moreBtn.click();

  const menu = page.locator('.menu.mh-task-menu:not(.is-leaving)');
  await menu.waitFor();
  await page.waitForTimeout(280);

  const layout = await page.evaluate(() => {
    const m = document.querySelector('.menu.mh-task-menu:not(.is-leaving)');
    const mr = m.getBoundingClientRect();
    const items = Array.from(m.querySelectorAll(':scope > .menu-list > .menu-item')).map((el) => {
      const shortEl = el.querySelector('.mi-short');
      const sr = shortEl ? shortEl.getBoundingClientRect() : null;
      return {
        title: el.querySelector('.mi-title')?.textContent?.trim() || '',
        disabled: el.getAttribute('aria-disabled') === 'true',
        sub: el.dataset.sub || '',
        shortText: shortEl ? shortEl.textContent.trim() : '',
        shortRight: sr ? sr.right : null,
        shortFits: sr ? sr.right <= mr.right - 2 : true,
      };
    });
    return {
      vw: window.innerWidth,
      offsetWidth: m.offsetWidth,
      menuWidth: mr.width,
      menuLeft: mr.left,
      menuRight: mr.right,
      items,
    };
  });

  assert.ok(layout.offsetWidth >= 244 && layout.menuWidth >= 244, `task menu width (offset=${layout.offsetWidth}, rect=${layout.menuWidth}) should be >= 244px`);
  assert.ok(layout.menuRight <= layout.vw, `task menu right (${layout.menuRight}) must fit viewport (${layout.vw})`);

  const rename = layout.items.find((i) => i.title === '重命名');
  const pin = layout.items.find((i) => i.title === '置顶');
  const unread = layout.items.find((i) => i.title === '标记为未读');
  const fork = layout.items.find((i) => i.title === '分叉');
  const share = layout.items.find((i) => i.title === '分享');
  const deadProject = layout.items.find((i) => i.title === '项目');

  assert.ok(rename && rename.shortText === 'Ctrl+Alt+R' && rename.shortFits, `Ctrl+Alt+R must not clip: ${JSON.stringify(rename)}`);
  assert.ok(pin && pin.shortText === 'Ctrl+Alt+P' && pin.shortFits, `Ctrl+Alt+P must not clip: ${JSON.stringify(pin)}`);
  assert.ok(unread && !unread.disabled, '标记为未读 must be enabled');
  assert.ok(fork && !fork.disabled && fork.sub === 'fork', '分叉 must be enabled with submenu');
  assert.ok(share && !share.disabled && share.sub === 'share', '分享 must be enabled with submenu');
  assert.equal(deadProject, undefined, 'dead disabled 项目 stub must be removed');

  // 2. Hover 分享 submenu -> verify all 3 items & click 复制完整对话（Markdown）
  await menu.locator('.menu-item[data-sub="share"]').hover();
  const shareSub = menu.locator('.mh-sub:not(.is-leaving)');
  await shareSub.waitFor();
  const shareItems = await shareSub.locator('.menu-item').allInnerTexts();
  assert.deepEqual(
    shareItems.map((x) => x.trim()),
    ['复制完整对话（Markdown）', '导出为 Markdown 文件', '复制任务链接']
  );
  await shareSub.locator('.menu-item', { hasText: '复制完整对话（Markdown）' }).click();
  await page.waitForFunction(() => window.__copiedTexts.length === 1);
  const copiedMd = await page.evaluate(() => window.__copiedTexts[0]);
  assert.match(copiedMd, /^# 任务菜单与分叉测试/);
  assert.match(copiedMd, /前端精修组/);
  assert.match(copiedMd, /### 用户/);
  assert.match(copiedMd, /### Codex 助手/);
  assert.match(copiedMd, /### Antigravity/);
  assert.match(copiedMd, /第二轮前端交互与样式优化也已完成/);

  // 2b. Reopen menu -> hover 复制 submenu -> verify 复制会话 ID is first, copies exact session ID s1 with toast, and enabled 复制项目路径 has no stale disabled tip
  await moreBtn.click();
  await menu.waitFor();
  await menu.locator('.menu-item[data-sub="copy"]').hover();
  const copySub = menu.locator('.mh-sub:not(.is-leaving)');
  await copySub.waitFor();
  const copySubMeta = await copySub.locator('.menu-item').evaluateAll((els) =>
    els.map((el) => ({
      title: el.textContent.trim(),
      disabled: el.getAttribute('aria-disabled') === 'true',
      tip: el.dataset.tip || '',
    }))
  );
  assert.deepEqual(copySubMeta, [
    { title: '复制会话 ID', disabled: false, tip: 's1' },
    { title: '复制标题', disabled: false, tip: '' },
    { title: '复制任务链接', disabled: false, tip: '' },
    { title: '复制项目路径', disabled: false, tip: '' },
  ]);
  await copySub.locator('.menu-item', { hasText: '复制会话 ID' }).click();
  await page.waitForFunction(() => window.__copiedTexts.length === 2);
  const copyIdCheck = await page.evaluate(() => ({
    copied: window.__copiedTexts[1],
    toast: Array.from(document.querySelectorAll('.toast-region .toast')).map((el) => el.textContent.trim()).at(-1) || '',
  }));
  assert.equal(copyIdCheck.copied, 's1');
  assert.match(copyIdCheck.toast, /已复制会话 ID：s1/);

  // 2c. Team menu exposes 复制团队 ID and copies exact space ID sp_team with toast
  await page.evaluate(() => {
    const anchor = document.querySelector('#sidebar') || document.body;
    MH.spaces.teamMenu(anchor, 'sp_team');
  });
  const teamMenuEl = page.locator('.menu:not(.is-leaving)').last();
  await teamMenuEl.waitFor();
  const teamCopyIdItem = teamMenuEl.locator('.menu-item', { hasText: '复制团队 ID' });
  await teamCopyIdItem.waitFor();
  assert.equal(await teamCopyIdItem.getAttribute('aria-disabled'), null);
  assert.equal(await teamCopyIdItem.getAttribute('data-tip'), 'sp_team');
  await teamCopyIdItem.click();
  await page.waitForFunction(() => window.__copiedTexts.length === 3);
  const teamIdCheck = await page.evaluate(() => ({
    copied: window.__copiedTexts[2],
    toast: Array.from(document.querySelectorAll('.toast-region .toast')).map((el) => el.textContent.trim()).at(-1) || '',
  }));
  assert.equal(teamIdCheck.copied, 'sp_team');
  assert.match(teamIdCheck.toast, /已复制团队 ID：sp_team/);

  // 3. Reopen menu -> click 标记为未读 -> verify unread state & toggle back to 标记为已读
  await moreBtn.click();
  await menu.waitFor();
  await menu.locator('.menu-item', { hasText: '标记为未读' }).click();
  await page.waitForFunction(() => MH.model.isUnread(MH.model.session('s1')) === true);
  assert.ok(requests.some((r) => r.method === 'PATCH' && r.key === 'ui' && r.body.seen && r.body.seen.s1 === null));

  await moreBtn.click();
  await menu.waitFor();
  const markReadItem = menu.locator('.menu-item', { hasText: '标记为已读' });
  await markReadItem.waitFor();
  await markReadItem.click();
  await page.waitForFunction(() => MH.model.isUnread(MH.model.session('s1')) === false);

  // 4. Open 分叉 -> 从某条回复分叉… -> modal lists turns with badges & 2-line preview -> click turn #2 (m_a1) -> navigates to forked session
  await moreBtn.click();
  await menu.waitFor();
  await menu.locator('.menu-item[data-sub="fork"]').hover();
  const forkSub = menu.locator('.mh-sub:not(.is-leaving)');
  await forkSub.waitFor();
  const forkSubStates = await forkSub.locator('.menu-item').evaluateAll((els) =>
    els.map((el) => ({ title: el.textContent.trim(), disabled: el.getAttribute('aria-disabled') === 'true' }))
  );
  assert.deepEqual(forkSubStates, [
    { title: '从最新回复分叉', disabled: false },
    { title: '从某条回复分叉…', disabled: false },
  ]);
  await forkSub.locator('.menu-item', { hasText: '从某条回复分叉…' }).click();

  const modal = page.locator('.modal:not(.is-leaving)');
  await modal.waitFor();
  const forkRows = modal.locator('.mh-fork-row');
  assert.equal(await forkRows.count(), 4);
  assert.match(await forkRows.nth(1).innerText(), /Codex 助手/);
  assert.match(await forkRows.nth(1).innerText(), /已完成第一轮功能梳理/);
  await forkRows.nth(1).click();

  await page.waitForFunction(() => MH.state.route?.name === 'task' && MH.state.route?.params?.id === 's_fork_1');
  const forkPickReq = requests.find((r) => r.method === 'POST' && r.key === 'sessions/s1/fork');
  assert.ok(forkPickReq, 'fork request dispatched');
  assert.equal(forkPickReq.body.messageId, 'm_a1', 'forks from exact chosen messageId');

  // 5. Fork from latest on s_fork_1 -> navigates to #/task/s_fork_2
  await page.locator('[data-action="th-more"]').first().click();
  await menu.waitFor();
  await menu.locator('.menu-item[data-sub="fork"]').hover();
  await menu.locator('.mh-sub:not(.is-leaving) .menu-item', { hasText: '从最新回复分叉' }).click();
  await page.waitForFunction(() => MH.state.route?.name === 'task' && MH.state.route?.params?.id === 's_fork_2');
  const forkLatestReq = requests.find((r) => r.method === 'POST' && r.key === 'sessions/s_fork_1/fork');
  assert.ok(forkLatestReq && !forkLatestReq.body.messageId);

  // 5b. Unhydrated summary session hydrates before fork picker, and keyboard ArrowUp + Enter forks exact selected row
  await page.locator('[data-action="th-more"]').first().waitFor();
  await page.evaluate(() => {
    const s = MH.model.session('s_summary');
    MH.sessionMenu(document.querySelector('#view [data-action="th-more"]'), s, { variant: 'thread' });
  });
  await menu.waitFor();
  await menu.locator('.menu-item[data-sub="fork"]').hover();
  await menu.locator('.mh-sub:not(.is-leaving) .menu-item', { hasText: '从某条回复分叉…' }).click();
  await modal.waitFor();
  await page.waitForFunction(() => document.querySelectorAll('.modal:not(.is-leaving) .mh-fork-row').length === 4);
  assert.ok(requests.some((r) => r.method === 'GET' && r.key === 'sessions/s_summary'), 'unhydrated session must hydrate before picking');
  // Default focus is on last agent message (index 3 = m_a2); press ArrowUp once -> index 2 (m_u2) -> Enter!
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => MH.state.route?.name === 'task' && MH.state.route?.params?.id === 's_fork_3');
  const forkKeyReq = requests.filter((r) => r.method === 'POST' && r.key === 'sessions/s_summary/fork').at(-1);
  assert.equal(forkKeyReq.body.messageId, 'm_u2', 'keyboard ArrowUp + Enter forks selected turn m_u2');

  // 5c. Sidebar session menu has enabled 标记为未读 / 分叉 / 分享, NO dead 项目 stub, and 归档 Ctrl+Shift+A fits cleanly
  await page.evaluate(() => {
    const s = MH.model.session('s1');
    const anchor = document.querySelector('#sidebar');
    MH.sessionMenu(anchor, s, {});
  });
  await menu.waitFor();
  await page.waitForTimeout(280);
  const sbLayout = await page.evaluate(() => {
    const m = document.querySelector('.menu.mh-task-menu:not(.is-leaving)');
    const mr = m.getBoundingClientRect();
    return Array.from(m.querySelectorAll(':scope > .menu-list > .menu-item')).map((el) => {
      const shortEl = el.querySelector('.mi-short');
      const sr = shortEl ? shortEl.getBoundingClientRect() : null;
      return {
        title: el.querySelector('.mi-title')?.textContent?.trim() || '',
        disabled: el.getAttribute('aria-disabled') === 'true',
        sub: el.dataset.sub || '',
        shortText: shortEl ? shortEl.textContent.trim() : '',
        shortFits: sr ? sr.right <= mr.right - 2 : true,
      };
    });
  });
  assert.equal(sbLayout.find((i) => i.title === '项目'), undefined, 'sidebar menu drops dead 项目 stub');
  assert.equal(sbLayout.find((i) => i.title === '标记为未读')?.disabled, false);
  assert.equal(sbLayout.find((i) => i.title === '分叉')?.sub, 'fork');
  assert.equal(sbLayout.find((i) => i.title === '分享')?.sub, 'share');
  const arch = sbLayout.find((i) => i.title === '归档');
  assert.ok(arch && arch.shortText === 'Ctrl+Shift+A' && arch.shortFits, `Ctrl+Shift+A must fit: ${JSON.stringify(arch)}`);
  await page.keyboard.press('Escape');

  // 6. Empty session disables fork items with clear tip '当前对话还没有消息可分叉'
  await page.evaluate(() => MH.go('#/task/s_empty'));
  await page.waitForFunction(() => MH.state.route?.name === 'task' && MH.state.route?.params?.id === 's_empty');
  await page.locator('[data-action="th-more"]').first().click();
  await menu.waitFor();
  await menu.locator('.menu-item[data-sub="fork"]').hover();
  const emptyForkSub = menu.locator('.mh-sub:not(.is-leaving)');
  await emptyForkSub.waitFor();
  const emptyForkStates = await emptyForkSub.locator('.menu-item').evaluateAll((els) =>
    els.map((el) => ({ title: el.textContent.trim(), disabled: el.getAttribute('aria-disabled') === 'true', tip: el.dataset.tip || '' }))
  );
  assert.deepEqual(emptyForkStates, [
    { title: '从最新回复分叉', disabled: true, tip: '当前对话还没有消息可分叉' },
    { title: '从某条回复分叉…', disabled: true, tip: '当前对话还没有消息可分叉' },
  ]);
  await page.keyboard.press('Escape');

  // 7. Navigate to s_paused and verify unstarted restarted queued bubble renders calm 待续办 without （未确认）
  await page.evaluate(() => MH.go('#/task/s_paused'));
  await page.waitForFunction(() => document.querySelector('#view .am[data-mid="mp_a1"]') != null);
  const pausedBubbleText = await page.locator('#view .am[data-mid="mp_a1"]').innerText();
  assert.match(pausedBubbleText, /待续办/);
  assert.match(pausedBubbleText, /服务重启前尚未开始执行/);
  assert.match(pausedBubbleText, /续办/);
  assert.doesNotMatch(pausedBubbleText, /（未确认）/);
  assert.doesNotMatch(pausedBubbleText, /已中断|结束待核对/);

  // 8. Verify composer '+' bottom-left bar stays clean even when tasks are queued
  await page.evaluate(() => {
    const s = MH.model.session('s_paused');
    s.busy = true;
    MH.model.tasks.push(
      { id: 'tk_live_x', sessionId: 's_paused', status: 'running', engine: 'antigravity', input: { text: '主任务' } },
      { id: 'tk_q_x', sessionId: 's_paused', status: 'queued', engine: 'antigravity', queueReason: { code: 'session-busy' }, input: { text: '排队任务' } }
    );
    MH.emit('tasks');
    MH.emit('session', 's_paused');
  });
  await page.waitForTimeout(100);
  assert.equal(await page.locator('#view .th-composer [data-cmp-queue-strip]').count(), 0);
  assert.doesNotMatch(await page.locator('#view .th-composer .cmp-left').innerText(), /条待发送/);

  assert.deepEqual(errors, []);
});

test('Real Relay + Real Chrome E2E: live POST /api/sessions/:id/fork and unread/read persistence across reload', browserOpts, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-fork-menu-live-'));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });

  const scanner = {
    peek: () => [],
    scanHarnessesAsync: async () => [],
    subscribe: () => () => {},
    status: () => ({ scanning: false }),
    readLocalAuthAsync: async () => { throw new Error('AUTH_FORBIDDEN'); },
    async close() {},
  };
  const vault = createMemoryVault();
  vault.get = async () => { throw new Error('CREDENTIAL_FORBIDDEN'); };

  const relay = createRelay({
    dataDir: path.join(root, 'data'),
    resolveEngines: () => [
      { id: 'codex', name: 'Codex', protocol: 'codex', found: true, enabled: true, command: 'never-run', args: [] },
    ],
    harnessScanner: scanner,
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
    libraryHome: home,
    skillRoots: [],
    mcpSources: [],
    integrationEnv: {},
    modelSourceVault: vault,
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    git: { run: async () => ({ ok: false }) },
  });
  relay.patchSettings({ autoCollectArtifacts: false, executionMode: 'project' });
  const server = createAppServer({ relay, publicDir: WEB, port: 0 });
  let browser = null;
  let listening = false;
  t.after(async () => {
    if (browser) await browser.close().catch(() => {});
    if (listening) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
    relay.jobs.clear();
    await relay.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });

  const srcSession = relay.createSession({ title: '真实后端分叉测试', engine: 'codex', project, executionMode: 'project' });
  const stored = relay.store.state.sessions[srcSession.id];
  stored.messages.push(
    { id: 'm_real_u1', role: 'user', text: '第一轮问题', createdAt: '2026-12-18T08:00:00.000Z' },
    { id: 'm_real_a1', role: 'agent', engine: 'codex', status: 'completed', text: '第一轮回答', createdAt: '2026-12-18T08:00:02.000Z', finishedAt: '2026-12-18T08:00:05.000Z' },
    { id: 'm_real_u2', role: 'user', text: '第二轮追问', createdAt: '2026-12-18T08:01:00.000Z' },
    { id: 'm_real_a2', role: 'agent', engine: 'codex', status: 'completed', text: '第二轮回答', createdAt: '2026-12-18T08:01:02.000Z', finishedAt: '2026-12-18T08:01:08.000Z' }
  );
  stored.rev = (stored.rev || 1) + 1;
  stored.updatedAt = '2026-12-18T08:01:08.000Z';
  if (typeof relay.store.save === 'function') relay.store.save();

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  listening = true;
  const port = server.address().port;
  browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--disable-background-networking'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto(`http://127.0.0.1:${port}/#/task/${srcSession.id}`);
  await page.locator('[data-action="th-more"]').first().waitFor({ timeout: 10000 });
  await page.waitForFunction((id) => MH.model.isUnread(MH.model.session(id)) === false, srcSession.id);

  // 1. Live fork from specific turn (m_real_a1 = 2nd turn) via real POST /api/sessions/:id/fork
  const menu = page.locator('.menu.mh-task-menu:not(.is-leaving)');
  await page.locator('[data-action="th-more"]').first().click();
  await menu.waitFor();
  await menu.locator('.menu-item[data-sub="fork"]').hover();
  await menu.locator('.mh-sub:not(.is-leaving) .menu-item', { hasText: '从某条回复分叉…' }).click();
  const modal = page.locator('.modal:not(.is-leaving)');
  await modal.waitFor();
  const rows = modal.locator('.mh-fork-row');
  await page.waitForFunction(() => document.querySelectorAll('.modal:not(.is-leaving) .mh-fork-row').length === 4);
  const [forkResp] = await Promise.all([
    page.waitForResponse((r) => r.url().includes(`/api/sessions/${srcSession.id}/fork`) && r.request().method() === 'POST'),
    rows.nth(1).click(),
  ]);
  assert.equal(forkResp.status(), 201, 'real backend fork returns HTTP 201');
  const forkedData = await forkResp.json();
  assert.equal(forkedData.messages.length, 2, 'real backend sliced exactly first 2 messages');
  assert.equal(forkedData.forkedFrom.sessionId, srcSession.id);
  assert.equal(forkedData.forkedFrom.messageId, 'm_real_a1');
  await page.waitForFunction((fid) => MH.state.route?.name === 'task' && MH.state.route?.params?.id === fid, forkedData.id);

  // 2. Mark source session as unread via live menu -> reload page -> still unread -> mark read -> reload -> read!
  await page.evaluate((id) => {
    const s = MH.model.session(id);
    MH.sessionMenu(document.querySelector('#sidebar'), s, {});
  }, srcSession.id);
  await menu.waitFor();
  await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/api/ui') && r.request().method() === 'PATCH'),
    menu.locator('.menu-item', { hasText: '标记为未读' }).click(),
  ]);
  await page.waitForFunction((id) => MH.model.isUnread(MH.model.session(id)) === true, srcSession.id);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('.th-composer textarea.cmp-input').first().waitFor({ timeout: 10000 });
  const unreadAfterReload = await page.evaluate((id) => MH.model.isUnread(MH.model.session(id)), srcSession.id);
  assert.equal(unreadAfterReload, true, 'manual unread persists across full reload on real backend');

  await page.evaluate((id) => {
    const s = MH.model.session(id);
    MH.sessionMenu(document.querySelector('#sidebar'), s, {});
  }, srcSession.id);
  await menu.waitFor();
  await menu.locator('.menu-item', { hasText: '标记为已读' }).click();
  await page.waitForFunction((id) => MH.model.isUnread(MH.model.session(id)) === false, srcSession.id);
  await page.waitForTimeout(700); // allow debounced seen sync to flush
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('.th-composer textarea.cmp-input').first().waitFor({ timeout: 10000 });
  const unreadAfterReadReload = await page.evaluate((id) => MH.model.isUnread(MH.model.session(id)), srcSession.id);
  assert.equal(unreadAfterReadReload, false, 'marked-read persists across full reload on real backend');

  assert.deepEqual(errors, []);
});
