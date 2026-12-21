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

const repo = path.resolve(__dirname, '..');
const web = path.join(repo, 'v05');
const origin = 'http://huixin.invalid';
const chrome = process.env.HUIXIN_CHROME_PATH || process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

function createModelVm(apiGetImpl, extraEnv = {}) {
  const events = [];
  const streams = [];
  const MH = {
    emit(name, payload) { events.push({ name, payload }); },
    api: {
      get: apiGetImpl,
      qs: (v) => '?' + new URLSearchParams(v),
      stream: (route, handlers) => { streams.push({ route, handlers }); return () => {}; },
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(web, 'js/model.js'), 'utf8'), {
    window: { MH },
    document: { hidden: false, addEventListener() {} },
    localStorage: { getItem: () => null },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    AbortController,
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    console,
    ...extraEnv,
  });
  return { M: MH.model, MH, events, streams };
}

test('M.hydrateSession uses 8000ms stall threshold, aborts prior in-flight GET on retry without polluting sessionLoadErrors or clearing retry entry', async () => {
  const calls = [];
  let fakeNow = 1_000_000;
  const DateStub = class extends Date {
    constructor(...args) { super(...(args.length ? args : [fakeNow])); }
    static now() { return fakeNow; }
  };

  const { M } = createModelVm((route, opts) => new Promise((resolve, reject) => {
    const rec = { route, signal: opts && opts.signal, resolve, reject, aborted: false };
    calls.push(rec);
    if (rec.signal) {
      rec.signal.addEventListener('abort', () => {
        rec.aborted = true;
        const err = new Error('已取消本次等待');
        err.name = 'AbortError';
        err.code = 'LOCAL_REQUEST_CANCELLED';
        reject(err);
      }, { once: true });
    }
  }), { Date: DateStub });

  assert.equal(M.HYDRATE_STALL_MS, 8000, 'HYDRATE_STALL_MS raised to 8000ms');

  M.sessions = [{
    id: 's_big', title: '大群聊', project: 'D:/Proj', rev: 5,
    _summary: true, _messageCount: 180, messages: [],
  }];

  const first = M.hydrateSession('s_big');
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].route, '/api/sessions/s_big?tail=40');
  assert.ok(calls[0].signal, 'first GET receives AbortSignal');
  assert.equal(calls[0].aborted, false);

  // At 3163ms (real 4.75MB payload duration), must NOT be stalled!
  fakeNow += 3163;
  assert.equal(M.sessionLoadState('s_big').loading, true);
  assert.equal(M.sessionLoadState('s_big').stalled, false, '3163ms must not trigger stall');

  // Calling without retry is single-flight (no duplicate GET)
  const deduped = M.hydrateSession('s_big');
  assert.equal(deduped, first);
  assert.equal(calls.length, 1);

  // At 8000ms, stalled flips true
  fakeNow += 4837;
  assert.equal(M.sessionLoadState('s_big').stalled, true, '8000ms marks stalled');

  // Explicit retry aborts first request BEFORE starting second request
  const second = M.hydrateSession('s_big', { force: true, retry: true });
  await new Promise((r) => setImmediate(r));
  assert.equal(calls[0].aborted, true, 'first in-flight GET must be aborted on retry');
  assert.equal(calls.length, 2, 'second GET issued after aborting first');
  assert.equal(calls[1].aborted, false);

  // Await aborted first promise: must settle cleanly, never set sessionLoadErrors, never clear retry's entry
  await first;
  const midState = M.sessionLoadState('s_big');
  assert.equal(midState.loading, true, 'aborted first request must not clear newer retry entry');
  assert.equal(midState.error, null, 'AbortError must never pollute sessionLoadErrors');

  // Complete retry
  calls[1].resolve({
    id: 's_big', title: '大群聊', project: 'D:/Proj', rev: 5,
    messages: [{ id: 'm1', role: 'agent', status: 'completed', text: 'Hydrated OK' }],
  });
  const hydrated = await second;
  assert.equal(hydrated._summary, undefined);
  assert.equal(M.session('s_big')._summary, undefined);
  assert.equal(M.sessionLoadState('s_big').loading, false);
  assert.equal(M.sessionLoadState('s_big').error, null);
});

test('?tail=40 safety invariants: tail never overwrites full body (even at higher rev), equal-rev full replaces _tailWindow, 400 falls back cleanly, and SSE never skips full resync on _tailWindow', async () => {
  const routes = [];
  const pendingFull = [];
  let rejectTailWith400 = false;

  const fullMsgs = Array.from({ length: 100 }, (_, i) => ({
    id: 'm_' + i, role: i % 2 === 0 ? 'user' : 'agent', status: 'completed', text: 'msg-' + i,
  }));

  const { M, streams } = createModelVm((route) => {
    routes.push(route);
    if (route === '/api/sessions/s_tail?tail=40') {
      if (rejectTailWith400) {
        return Promise.reject(Object.assign(new Error('invalid_tail'), { status: 400, code: 'invalid_tail' }));
      }
      return Promise.resolve({
        id: 's_tail', title: '长会话', project: 'D:/Proj', rev: 5,
        messages: fullMsgs.slice(60),
        historyWindow: { total: 100, start: 60, hasMore: true },
      });
    }
    if (route === '/api/sessions/s_tail') {
      return new Promise((resolve) => { pendingFull.push(resolve); });
    }
    return Promise.resolve(null);
  });

  // 1. Cold summary load -> ?tail=40 first, sets _tailWindow, kicks background plain full GET, and watch() omits knownRev
  M.sessions = [{ id: 's_tail', title: '长会话', project: 'D:/Proj', rev: 5, _summary: true, _messageCount: 100, messages: [] }];
  await M.hydrateSession('s_tail');
  await new Promise((r) => setImmediate(r));
  assert.equal(routes[0], '/api/sessions/s_tail?tail=40');
  assert.equal(routes[1], '/api/sessions/s_tail', 'background full backfill starts immediately without ?tail=40');
  assert.equal(M.session('s_tail')._tailWindow, true);
  assert.equal(M.session('s_tail')._summary, undefined);
  assert.equal(M.session('s_tail').messages.length, 40);
  assert.deepEqual({ ...M.session('s_tail').historyWindow }, { total: 100, start: 60, hasMore: true });

  // While _tailWindow is active, watch() must NOT send knownRev so SSE full reconciliation is never skipped!
  M.watch('s_tail');
  // Background full is in-flight so wait on watch's reading -> release full backfill at EQUAL rev (5)
  assert.equal(pendingFull.length, 1);
  pendingFull[0]({
    id: 's_tail', title: '长会话', project: 'D:/Proj', rev: 5,
    messages: fullMsgs,
  });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(M.session('s_tail')._tailWindow, undefined, 'equal-rev full backfill MUST replace _tailWindow');
  assert.equal(M.session('s_tail').historyWindow, undefined);
  assert.equal(M.session('s_tail').messages.length, 100);
  assert.equal(streams.length, 1);

  // 2. A _tailWindow snapshot with HIGHER rev (rev 9) must NEVER overwrite an already-hydrated full session (rev 5)!
  M.upsertSession({
    id: 's_tail', title: '长会话', project: 'D:/Proj', rev: 9,
    _tailWindow: true,
    historyWindow: { total: 105, start: 65, hasMore: true },
    messages: fullMsgs.slice(60),
  });
  assert.equal(M.session('s_tail')._tailWindow, undefined, '_tailWindow must never overwrite full body');
  assert.equal(M.session('s_tail').messages.length, 100);
  assert.equal(M.session('s_tail').rev, 5);

  // 3. Older server returning 400 invalid_tail transparently falls back to plain /api/sessions/:id
  M.unwatch();
  routes.length = 0;
  pendingFull.length = 0;
  rejectTailWith400 = true;
  M.sessions = [{ id: 's_tail', title: '长会话', project: 'D:/Proj', rev: 6, _summary: true, _messageCount: 100, messages: [] }];
  const fallbackPromise = M.hydrateSession('s_tail');
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(routes, ['/api/sessions/s_tail?tail=40', '/api/sessions/s_tail']);
  pendingFull[0]({ id: 's_tail', title: '长会话', project: 'D:/Proj', rev: 6, messages: fullMsgs });
  const fb = await fallbackPromise;
  assert.equal(fb._tailWindow, undefined);
  assert.equal(fb.messages.length, 100);
});

test('Real-server Chrome E2E: 100-message cold load uses real app/lib/http.js ?tail=40 first, shows backfill banner + 40 tail messages + composer immediately, then silently backfills all 100', {
  timeout: 60000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-tail-hydrate-e2e-'));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  const scanner = {
    peek: () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {},
    status: () => ({ scanning: false }), readLocalAuthAsync: async () => { throw new Error('AUTH_FORBIDDEN'); },
    async close() {},
  };
  const vault = createMemoryVault();
  const relay = createRelay({
    dataDir: path.join(root, 'data'),
    resolveEngines: () => [{ id: 'codex', name: 'Codex', protocol: 'codex', found: true, enabled: true, command: 'never-run', args: [] }],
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
  const server = createAppServer({ relay, publicDir: web, port: 0 });
  let listening = false;
  let releaseFullBackfill = null;
  t.after(async () => {
    if (releaseFullBackfill) releaseFullBackfill();
    if (listening) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
    relay.jobs?.clear?.();
    await relay.close?.();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  listening = true;
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  // Seed a real 100-message session in relay store
  const now = Date.now();
  const messages = Array.from({ length: 100 }, (_, i) => ({
    id: `msg_${String(i + 1).padStart(3, '0')}`,
    role: i % 2 === 0 ? 'user' : 'agent',
    engine: 'codex',
    status: 'completed',
    text: `第 ${i + 1} 条历史消息内容`,
    createdAt: new Date(now - (100 - i) * 1000).toISOString(),
  }));
  const sid = 's_hundred';
  relay.store.state.sessions[sid] = {
    id: sid, title: '百条历史极速首屏测试', project, engine: 'codex', rev: 12, busy: false,
    createdAt: messages[0].createdAt, updatedAt: messages[99].createdAt, lastActivityAt: messages[99].createdAt,
    messages,
  };
  relay.saveNow();

  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));

  const seenSessionUrls = [];
  const fullBackfillGate = new Promise((r) => { releaseFullBackfill = r; });
  let fullBackfillRequested = false;

  // Pause ONLY the plain background full GET (and SSE initial event) briefly so we can assert the intermediate ?tail=40 UI!
  await page.route(`**/api/sessions/${sid}**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === `/api/sessions/${sid}/events`) {
      await fullBackfillGate;
      return route.continue();
    }
    if (url.pathname === `/api/sessions/${sid}`) {
      seenSessionUrls.push(url.pathname + url.search);
      if (!url.searchParams.has('tail')) {
        fullBackfillRequested = true;
        await fullBackfillGate;
      }
    }
    return route.continue();
  });

  await page.addInitScript(() => {
    localStorage.setItem('mh-v05-prefs', JSON.stringify({ theme: 'light', space: null }));
  });

  // Load home first so s_hundred arrives as _summary: true, then navigate to s_hundred
  await page.goto(baseUrl + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction((id) => window.MH?.model?.session(id)?._summary === true, sid);
  await page.evaluate((id) => window.MH.go('#/task/' + id), sid);

  // Immediately renders last 40 messages + active composer + calm top backfill bar!
  await page.locator('#view').getByText('第 100 条历史消息内容').waitFor({ state: 'visible' });
  await page.locator('#view .th-tail-backfill').waitFor({ state: 'visible' });
  assert.equal(seenSessionUrls[0], `/api/sessions/${sid}?tail=40`, 'first cold-load request uses ?tail=40');
  assert.equal(await page.locator('#view .th-empty[data-summary="1"]').count(), 0, 'no summary skeleton once tail arrives');
  assert.equal(await page.locator('#view .cmp.is-hydrating').count(), 0, 'composer immediately interactive');
  assert.equal(await page.locator('#view .th-composer textarea').count(), 1);
  assert.match(await page.locator('#view .th-tail-backfill').innerText(), /正在后台补齐更早的\s*60\s*条历史记录…/);
  await page.waitForFunction(() => true);
  assert.equal(fullBackfillRequested, true, 'background full GET started automatically');

  // Release background full GET -> silently backfills all 100 messages and removes banner
  releaseFullBackfill();
  await page.waitForFunction((id) => {
    const s = window.MH?.model?.session(id);
    return Boolean(s && !s._tailWindow && Array.isArray(s.messages) && s.messages.length === 100);
  }, sid);
  await page.waitForFunction(() => document.querySelectorAll('#view .th-tail-backfill').length === 0);
  assert.equal(await page.locator('#view').getByText('第 100 条历史消息内容').isVisible(), true);
  assert.deepEqual(errors, []);
});

test('Large summary hydration renders calm skeleton before stall, and staleBody refresh keeps composer + messages intact', {
  timeout: 60000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));

  const now = Date.now();
  const isoAgo = (sec) => new Date(now - sec * 1000).toISOString();
  const engines = [{ id: 'codex', found: true, enabled: true, protocol: 'codex' }];
  const projects = { p1: { id: 'p1', path: 'D:/Proj', label: '彗心' } };
  const summaryBig = {
    id: 's_big', title: '4.75MB 大会话', project: 'D:/Proj', engine: 'codex', rev: 10,
    _summary: true, _messageCount: 120, messages: [], updatedAt: isoAgo(10), lastActivityAt: isoAgo(10),
  };
  const fullBig = {
    id: 's_big', title: '4.75MB 大会话', project: 'D:/Proj', engine: 'codex', rev: 10,
    updatedAt: isoAgo(10), lastActivityAt: isoAgo(10),
    messages: [
      { id: 'u1', role: 'user', text: '排查会话加载慢问题', createdAt: isoAgo(20) },
      { id: 'a1', role: 'agent', engine: 'codex', status: 'completed', text: '完整历史正文已加载完成', createdAt: isoAgo(10) },
    ],
  };

  let holdBig = true;
  let bigGetCount = 0;
  let releaseBig = null;
  const pendingGate = new Promise((r) => { releaseBig = r; });

  await page.route('**/*', async (route) => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname.startsWith('/api/')) {
      const sub = url.pathname.slice(5);
      if (sub === 'health') return route.fulfill({ json: { ok: true, bootId: 'boot_hyd_1', noModelCalls: false } });
      if (sub === 'capabilities') return route.fulfill({ json: { spaces: { supported: true, enforced: [] } } });
      if (sub === 'spaces') return route.fulfill({ json: { spaces: [] } });
      if (sub === 'state') {
        return route.fulfill({
          json: {
            sessions: { s_big: summaryBig }, spaces: {}, tasks: {}, workflows: {},
            ui: { seen: {}, dismissed: {} }, settings: { defaultEngine: 'codex' }, projects,
            connections: { codex: engines[0] },
          },
        });
      }
      if (sub === 'sessions') return route.fulfill({ json: { sessions: [summaryBig], summaries: [summaryBig] } });
      if (sub === 'sessions/s_big') {
        bigGetCount++;
        if (holdBig) await pendingGate;
        return route.fulfill({ json: fullBig });
      }
      if (sub === 'tasks') return route.fulfill({ json: { tasks: [] } });
      if (sub === 'workflows') return route.fulfill({ json: { workflows: [] } });
      if (sub === 'connections') return route.fulfill({ json: { connections: engines } });
      if (sub === 'harnesses') return route.fulfill({ json: { harnesses: engines } });
      if (sub === 'projects') return route.fulfill({ json: { projects: Object.values(projects) } });
      if (sub === 'prompts') return route.fulfill({ json: { prompts: [] } });
      if (sub === 'schedules') return route.fulfill({ json: { schedules: [] } });
      return route.fulfill({ json: {} });
    }
    const file = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return file.startsWith(web + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
  });

  await page.addInitScript(() => {
    localStorage.setItem('mh-v05-prefs', JSON.stringify({ theme: 'light', space: null }));
  });

  await page.goto(origin + '/#/task/s_big', { waitUntil: 'domcontentloaded' });
  await page.locator('#view .th-empty[data-summary="1"][data-loading="1"] .th-skel').waitFor({ state: 'visible' });

  const loadText = await page.locator('#view .th-empty[data-summary="1"]').innerText();
  assert.match(loadText, /正在加载历史记录…/);
  assert.doesNotMatch(loadText, /读取会话较慢|读取会话失败/);
  assert.equal(await page.locator('#view [data-action="th-session-load-retry"]').count(), 0);

  holdBig = false;
  releaseBig();
  await page.locator('#view').getByText('完整历史正文已加载完成').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#view .th-empty[data-summary="1"]').count(), 0);
  assert.equal(await page.locator('#view .th-composer textarea').count(), 1);
  assert.equal(bigGetCount, 1);

  await page.evaluate(() => {
    const s = window.MH.model.session('s_big');
    s._staleBody = true;
    window.MH.emit('session', s);
  });
  await page.waitForTimeout(120);
  assert.equal(await page.locator('#view').getByText('完整历史正文已加载完成').isVisible(), true);
  assert.equal(await page.locator('#view .th-empty[data-summary="1"]').count(), 0);
  assert.equal(await page.locator('#view .cmp.is-hydrating').count(), 0);
  assert.equal(await page.locator('#view .th-composer textarea').count(), 1);
  assert.deepEqual(errors, []);
});

test('Post-restart recovery strictly gates bulkSafe vs reviewRequired (restartBlockedReason & safety flags), never bulk-resumes unsafe tasks, renders review-only mode without bulk button, and persists dismiss per bootId', {
  timeout: 60000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1480, height: 900 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));

  const now = Date.now();
  const isoAgo = (sec) => new Date(now - sec * 1000).toISOString();
  const engines = [
    { id: 'codex', found: true, enabled: true, protocol: 'codex' },
    { id: 'antigravity', found: true, enabled: true, protocol: 'acp' },
  ];
  const projects = { p1: { id: 'p1', path: 'D:/Proj', label: '彗心' } };
  const spaces = [
    {
      id: 'sp_a', name: '示例开发小组', color: '#3B74B8', revision: 1, order: 0,
      folders: ['D:/Proj'], primaryFolder: 'D:/Proj', mode: 'free',
      members: [
        { id: 'm_a_cx', name: 'Codex', engine: 'codex', color: '#2D9676', shape: 'circle' },
        { id: 'm_a_ag', name: 'Antigravity', engine: 'antigravity', color: '#5B6AD0', shape: 'squircle' },
      ],
    },
    {
      id: 'sp_b', name: '示例创作', color: '#C96A2B', revision: 1, order: 1,
      folders: ['D:/Proj'], primaryFolder: 'D:/Proj', mode: 'free',
      members: [{ id: 'm_b_cx', name: 'Codex', engine: 'codex', color: '#2D9676', shape: 'circle' }],
    },
  ];

  const sessionsMap = {
    // bulkSafe #1: Personal interrupted with executionEnded: true + safe retry code
    s_p_safe: {
      id: 's_p_safe', title: '个人联调重构', project: 'D:/Proj', engine: 'codex', rev: 3, busy: false,
      updatedAt: isoAgo(300), lastActivityAt: isoAgo(300),
      messages: [{ id: 'a_p1', role: 'agent', engine: 'codex', status: 'interrupted', text: '' }],
    },
    // bulkSafe #2: Team A child-lane paused(restart) with !startedAt
    s_ta_safe: {
      id: 's_ta_safe', title: '团队A接口压测', spaceId: 'sp_a', project: 'D:/Proj', engine: 'codex', rev: 4, busy: false,
      groupLanes: { m_a_cx: 'lane_ta_cx' }, updatedAt: isoAgo(480), lastActivityAt: isoAgo(480),
      messages: [{ id: 'a_ta_root', role: 'agent', engine: 'antigravity', status: 'completed', text: '前序完成' }],
    },
    lane_ta_cx: {
      id: 'lane_ta_cx', parentSessionId: 's_ta_safe', spaceId: 'sp_a', project: 'D:/Proj', engine: 'codex',
      memberId: 'm_a_cx', rev: 2, busy: false, updatedAt: isoAgo(480), lastActivityAt: isoAgo(480),
      messages: [{ id: 'a_ta_lane', role: 'agent', engine: 'codex', status: 'interrupted', text: '' }],
    },
    // bulkSafe #3: Team B interrupted with executionEnded: true (dedupes older interrupted task on same session)
    s_tb_safe: {
      id: 's_tb_safe', title: '视频字幕校对', spaceId: 'sp_b', project: 'D:/Proj', engine: 'codex', rev: 2, busy: false,
      updatedAt: isoAgo(180), lastActivityAt: isoAgo(180),
      messages: [{ id: 'a_tb1', role: 'agent', engine: 'codex', status: 'interrupted', text: '' }],
    },
    // reviewRequired #1: PROCESS_EXIT_UNVERIFIED
    s_rev_proc: {
      id: 's_rev_proc', title: '未核实进程任务', project: 'D:/Proj', engine: 'codex', rev: 2, busy: false,
      updatedAt: isoAgo(240), lastActivityAt: isoAgo(240),
      messages: [{ id: 'a_rp', role: 'agent', engine: 'codex', status: 'interrupted', text: '' }],
    },
    // reviewRequired #2: RESTART_APPROVAL_REQUIRED
    s_rev_appr: {
      id: 's_rev_appr', title: '待审批恢复任务', spaceId: 'sp_b', project: 'D:/Proj', engine: 'codex', rev: 2, busy: false,
      updatedAt: isoAgo(260), lastActivityAt: isoAgo(260),
      messages: [{ id: 'a_ra', role: 'agent', engine: 'codex', status: 'interrupted', text: '' }],
    },
    // reviewRequired #3: RESTART_PERMISSION_CHANGED + later safe task on same FIFO (must be FIFO-blocked!)
    s_rev_perm: {
      id: 's_rev_perm', title: '权限变化核对任务', project: 'D:/Proj', engine: 'codex', rev: 2, busy: false,
      updatedAt: isoAgo(280), lastActivityAt: isoAgo(280),
      messages: [{ id: 'a_rperm', role: 'agent', engine: 'codex', status: 'interrupted', text: '' }],
    },
    // reviewRequired #4: session.unverifiedRestartRecovery even without restartBlockedReason
    s_rev_unv: {
      id: 's_rev_unv', title: '会话未核实恢复', project: 'D:/Proj', engine: 'codex', rev: 2, busy: false,
      unverifiedRestartRecovery: { messageId: 'a_unv', at: isoAgo(200) },
      updatedAt: isoAgo(200), lastActivityAt: isoAgo(200),
      messages: [{ id: 'a_unv', role: 'agent', engine: 'codex', status: 'interrupted', text: '' }],
    },
    // Hard-excluded: RESTART_STOP_REQUESTED, TEAM_SPACE_DELETED, ancient >12h, cancelled, already resumed, busy, archived
    s_stopped: { id: 's_stopped', title: '已请求停止', project: 'D:/Proj', engine: 'codex', rev: 1, busy: false, updatedAt: isoAgo(120), lastActivityAt: isoAgo(120), messages: [] },
    s_deleted_sp: { id: 's_deleted_sp', title: '已删团队任务', project: 'D:/Proj', engine: 'codex', rev: 1, busy: false, updatedAt: isoAgo(120), lastActivityAt: isoAgo(120), messages: [] },
    s_ancient: { id: 's_ancient', title: '两天前旧中断', project: 'D:/Proj', engine: 'codex', rev: 1, busy: false, updatedAt: isoAgo(18 * 3600), lastActivityAt: isoAgo(18 * 3600), messages: [] },
    s_cancel: { id: 's_cancel', title: '手动取消', project: 'D:/Proj', engine: 'codex', rev: 1, busy: false, updatedAt: isoAgo(120), lastActivityAt: isoAgo(120), messages: [] },
    s_resumed: { id: 's_resumed', title: '已续办过', project: 'D:/Proj', engine: 'codex', rev: 1, busy: false, updatedAt: isoAgo(120), lastActivityAt: isoAgo(120), messages: [] },
    s_busy: { id: 's_busy', title: '正在运行', project: 'D:/Proj', engine: 'codex', rev: 1, busy: true, updatedAt: isoAgo(120), lastActivityAt: isoAgo(120), messages: [] },
    s_arch: { id: 's_arch', title: '已归档中断', project: 'D:/Proj', engine: 'codex', rev: 1, busy: false, archived: true, updatedAt: isoAgo(120), lastActivityAt: isoAgo(120), messages: [] },
  };

  let currentBootId = 'boot_v1';
  const tasks = [
    // bulkSafe
    { id: 't_p_safe', sessionId: 's_p_safe', status: 'interrupted', executionEnded: true, restartBlockedReason: 'RESTART_RESUME_FAILED', engine: 'codex', createdAt: isoAgo(320), finishedAt: isoAgo(300) },
    { id: 't_ta_safe', sessionId: 'lane_ta_cx', status: 'paused', pausedReason: 'restart', startedAt: null, engine: 'codex', createdAt: isoAgo(500), finishedAt: isoAgo(480) },
    { id: 't_tb_old', sessionId: 's_tb_safe', status: 'interrupted', executionEnded: true, engine: 'codex', createdAt: isoAgo(900), finishedAt: isoAgo(880) },
    { id: 't_tb_safe', sessionId: 's_tb_safe', status: 'interrupted', executionEnded: true, engine: 'codex', createdAt: isoAgo(200), finishedAt: isoAgo(180) },
    // reviewRequired
    { id: 't_rev_proc', sessionId: 's_rev_proc', status: 'interrupted', executionEnded: false, restartBlockedReason: 'PROCESS_EXIT_UNVERIFIED', engine: 'codex', createdAt: isoAgo(250), finishedAt: isoAgo(240) },
    { id: 't_rev_appr', sessionId: 's_rev_appr', status: 'interrupted', executionEnded: true, restartBlockedReason: 'RESTART_APPROVAL_REQUIRED', engine: 'codex', createdAt: isoAgo(270), finishedAt: isoAgo(260) },
    { id: 't_rev_perm', sessionId: 's_rev_perm', status: 'paused', pausedReason: 'restart', restartBlockedReason: 'RESTART_PERMISSION_CHANGED', engine: 'codex', createdAt: isoAgo(300), finishedAt: isoAgo(290) },
    { id: 't_rev_perm_tail', sessionId: 's_rev_perm', status: 'paused', pausedReason: 'restart', engine: 'codex', createdAt: isoAgo(285), finishedAt: isoAgo(280) },
    { id: 't_rev_unv', sessionId: 's_rev_unv', status: 'interrupted', executionEnded: true, engine: 'codex', createdAt: isoAgo(210), finishedAt: isoAgo(200) },
    // excluded
    { id: 't_stopped', sessionId: 's_stopped', status: 'interrupted', executionEnded: true, restartBlockedReason: 'RESTART_STOP_REQUESTED', engine: 'codex', createdAt: isoAgo(120), finishedAt: isoAgo(120) },
    { id: 't_del_sp', sessionId: 's_deleted_sp', status: 'interrupted', executionEnded: true, restartBlockedReason: 'TEAM_SPACE_DELETED', engine: 'codex', createdAt: isoAgo(120), finishedAt: isoAgo(120) },
    { id: 't_ancient', sessionId: 's_ancient', status: 'interrupted', executionEnded: true, engine: 'codex', createdAt: isoAgo(18 * 3600), finishedAt: isoAgo(18 * 3600) },
    { id: 't_cancel', sessionId: 's_cancel', status: 'interrupted', failureKind: 'cancelled', engine: 'codex', createdAt: isoAgo(120), finishedAt: isoAgo(120) },
    { id: 't_resumed', sessionId: 's_resumed', status: 'interrupted', executionEnded: true, resumedBy: 't_next_1', engine: 'codex', createdAt: isoAgo(120), finishedAt: isoAgo(120) },
    { id: 't_busy', sessionId: 's_busy', status: 'interrupted', executionEnded: true, engine: 'codex', createdAt: isoAgo(120), finishedAt: isoAgo(120) },
    { id: 't_arch', sessionId: 's_arch', status: 'interrupted', executionEnded: true, engine: 'codex', createdAt: isoAgo(120), finishedAt: isoAgo(120) },
  ];

  const resumedCalls = [];
  await page.route('**/*', async (route) => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname.startsWith('/api/')) {
      const sub = url.pathname.slice(5);
      if (sub === 'health') return route.fulfill({ json: { ok: true, bootId: currentBootId, noModelCalls: false } });
      if (sub === 'capabilities') return route.fulfill({ json: { spaces: { supported: true, enforced: [] } } });
      if (sub === 'spaces') return route.fulfill({ json: { spaces } });
      if (sub === 'state') {
        return route.fulfill({
          json: {
            sessions: sessionsMap,
            spaces: Object.fromEntries(spaces.map((sp) => [sp.id, sp])),
            tasks: Object.fromEntries(tasks.map((tk) => [tk.id, tk])),
            workflows: {}, ui: { seen: {}, dismissed: {} },
            settings: { defaultEngine: 'codex' }, projects,
            connections: Object.fromEntries(engines.map((e) => [e.id, e])),
          },
        });
      }
      if (sub === 'sessions') return route.fulfill({ json: { sessions: Object.values(sessionsMap) } });
      if (sub === 'tasks') return route.fulfill({ json: { tasks } });
      if (sub === 'workflows') return route.fulfill({ json: { workflows: [] } });
      if (sub === 'connections') return route.fulfill({ json: { connections: engines } });
      if (sub === 'harnesses') return route.fulfill({ json: { harnesses: engines } });
      if (sub === 'projects') return route.fulfill({ json: { projects: Object.values(projects) } });
      if (sub === 'prompts') return route.fulfill({ json: { prompts: [] } });
      if (sub === 'schedules') return route.fulfill({ json: { schedules: [] } });
      if (sub === 'settings' && req.method() === 'PATCH') return route.fulfill({ json: Object.assign({ defaultEngine: 'codex' }, req.postDataJSON()) });
      const rm = /^tasks\/([^/]+)\/resume$/.exec(sub);
      if (rm && req.method() === 'POST') {
        const tid = decodeURIComponent(rm[1]);
        resumedCalls.push(tid);
        const orig = tasks.find((x) => x.id === tid);
        const child = {
          id: 't_resumed_' + tid,
          sessionId: orig ? orig.sessionId : 's_p_safe',
          status: 'queued', engine: 'codex', resumedFrom: tid,
          createdAt: new Date().toISOString(),
        };
        if (orig) orig.resumedBy = child.id;
        tasks.push(child);
        return route.fulfill({ status: 202, json: { task: child } });
      }
      const sm = /^sessions\/([^/]+)$/.exec(sub);
      if (sm && sessionsMap[sm[1]]) return route.fulfill({ json: sessionsMap[sm[1]] });
      return route.fulfill({ json: {} });
    }
    const file = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return file.startsWith(web + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
  });

  await page.addInitScript(() => {
    if (!localStorage.getItem('mh-v05-prefs')) {
      localStorage.setItem('mh-v05-prefs', JSON.stringify({ theme: 'light', space: 'sp_a', lastSpace: 'sp_a' }));
    }
  });

  await page.goto(origin + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.locator('#sidebar').waitFor({ state: 'visible' });
  await page.waitForFunction(() => Boolean(window.MH && window.MH.model && window.MH.model.ready));

  // 1. Wave 19 contract: #restart-recover-bar NEVER renders even with interrupted/unverified tasks,
  //    and collectRestartRecoveryState returns reviewRequired: [] (zero manual-review nagging)!
  const recState = await page.evaluate(() => {
    window.MH.renderRestartRecoverBar();
    const st = window.MH.collectRestartRecoveryState();
    const stageText = document.getElementById('stage')?.innerText || '';
    return {
      barCount: document.querySelectorAll('#restart-recover-bar').length,
      safeIds: st.bulkSafe.map((x) => x.task.id).sort(),
      reviewIds: st.reviewRequired.map((x) => x.task.id),
      hasNaggingCopy: /需手动核对|查看并核对|未自动批量重发|进程退出未核实/.test(stageText),
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
  assert.equal(recState.barCount, 0, '#restart-recover-bar must NEVER render');
  assert.deepEqual(recState.reviewIds, [], 'reviewRequired is always empty');
  assert.equal(recState.hasNaggingCopy, false, 'zero manual-review nagging text in stage');
  assert.deepEqual(
    recState.safeIds,
    ['t_p_safe', 't_rev_appr', 't_rev_perm_tail', 't_rev_proc', 't_rev_unv', 't_ta_safe', 't_tb_safe'],
    'all valid recent interrupted/paused tasks are resumable without manual-review blocking, while cancelled/stopped/ancient/busy/archived stay excluded'
  );
  assert.equal(recState.overflowX, 0);

  // 2. Open `#notify-pop` via bell -> ZERO `核对` wall, quiet `已中断`/`已暂停` status + direct `继续` (`resume-interrupted-task`)!
  await page.locator('#sidebar .sb-notify-btn').click();
  const pop = page.locator('#notify-pop');
  await pop.waitFor({ state: 'visible' });
  await pop.locator('[data-notify-tab="action"]').click();
  await page.waitForFunction(() => document.querySelector('#notify-pop [data-notify-tab="action"]')?.getAttribute('aria-selected') === 'true');

  const popAudit = await page.evaluate(() => {
    const p = document.getElementById('notify-pop');
    const txt = p?.innerText || '';
    return {
      hasNaggingCopy: /需手动核对|查看并核对|未自动批量重发|进程退出未核实/.test(txt),
      reviewTagCount: p ? p.querySelectorAll('.np-review-tag').length : -1,
      procResumeBtn: p?.querySelector('.np-row[data-session="s_rev_proc"] [data-action="resume-interrupted-task"]')?.textContent.trim() || '',
      unvResumeBtn: p?.querySelector('.np-row[data-session="s_rev_unv"] [data-action="resume-interrupted-task"]')?.textContent.trim() || '',
      tbResumeBtn: p?.querySelector('.np-row[data-session="s_tb_safe"] [data-action="resume-interrupted-task"]')?.textContent.trim() || '',
    };
  });
  assert.equal(popAudit.hasNaggingCopy, false, 'notify popover contains ZERO manual-review nagging text');
  assert.equal(popAudit.reviewTagCount, 0, 'ZERO .np-review-tag blocking pills');
  assert.equal(popAudit.procResumeBtn, '继续', 'previously unverified task gets direct 继续 button');
  assert.equal(popAudit.unvResumeBtn, '继续', 'unverifiedRestartRecovery session gets direct 继续 button');
  assert.equal(popAudit.tbResumeBtn, '继续');

  // 3. Direct 1-click `继续` on both Team B (`t_tb_safe`) and previously unverified (`t_rev_proc`) works without navigating away
  const hashBefore = await page.evaluate(() => location.hash);
  await pop.locator('.np-row[data-session="s_tb_safe"] [data-action="resume-interrupted-task"][data-task="t_tb_safe"]').click();
  await page.waitForFunction(() => window.MH.collectResumableInterruptedTasks().length === 6);
  await pop.locator('.np-row[data-session="s_rev_proc"] [data-action="resume-interrupted-task"][data-task="t_rev_proc"]').click();
  await page.waitForFunction(() => window.MH.collectResumableInterruptedTasks().length === 5);
  assert.equal(await page.evaluate(() => location.hash), hashBefore);
  assert.deepEqual(resumedCalls, ['t_tb_safe', 't_rev_proc']);

  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.getElementById('notify-pop'));

  // 4. Reload & bootId change + Dark theme: #restart-recover-bar STILL NEVER renders
  await page.evaluate(() => window.MH.setTheme('dark'));
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0);

  currentBootId = 'boot_v2';
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('#sidebar').waitFor({ state: 'visible' });
  await page.waitForTimeout(200);
  assert.equal(await page.locator('#restart-recover-bar').count(), 0, 'never renders #restart-recover-bar after reload or new bootId');

  assert.deepEqual(errors, []);
});

test('M.restartApp defaults health-poll deadline to >=120s (survives 65s graceful shutdown) and supports configurable opts.timeoutMs', async () => {
  let fakeNow = 5_000_000;
  const DateStub = class extends Date {
    constructor(...args) { super(...(args.length ? args : [fakeNow])); }
    static now() { return fakeNow; }
  };
  let healthAttempts = 0;
  let bootedAtMs = fakeNow + 65_000; // comes back at 65s (> old 40s, < new 120s)
  let reloaded = false;
  const MH = {
    emit() {},
    api: {
      async post(route) {
        if (route === '/api/app/restart') return { ok: true, restarting: true, previousBootId: 'boot_old', recoveryManaged: true };
        return {};
      },
      get: async () => ({}),
      qs: (v) => '?' + new URLSearchParams(v),
      stream: () => () => {},
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(web, 'js/model.js'), 'utf8'), {
    window: { MH, location: { reload() { reloaded = true; } } },
    location: { reload() { reloaded = true; } },
    document: { hidden: false, addEventListener() {} },
    localStorage: { getItem: () => null },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    AbortController,
    Date: DateStub,
    setTimeout: (fn) => { fakeNow += 5000; queueMicrotask(fn); return 1; },
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    fetch: async (route) => {
      if (route === '/api/health') {
        healthAttempts++;
        if (fakeNow < bootedAtMs) throw new Error('still shutting down');
        return { ok: true, json: async () => ({ ok: true, bootId: 'boot_new' }) };
      }
      return { ok: false };
    },
    console,
  });

  const M = MH.model;
  assert.ok(M.RESTART_POLL_TIMEOUT_MS >= 120000, 'default restart poll timeout must be >= 120000ms');

  // Survives a 65-second graceful shutdown without prematurely timing out at 40s
  const res = await M.restartApp({ force: false, resumeAfterRestart: true });
  assert.equal(res.restarted, true);
  assert.equal(res.bootId, 'boot_new');
  assert.ok(healthAttempts >= 12, 'kept polling cleanly past 40s');
  assert.equal(reloaded, true);

  // Explicit opts.timeoutMs is honored for fast timeout tests
  bootedAtMs = fakeNow + 500_000;
  await assert.rejects(M.restartApp({ force: false, timeoutMs: 10_000 }), /重启超时/);
});

test('applyState recognizes tail-sliced boot preview session (historyWindow.hasMore), marks _tailWindow, and launches background full hydration', async () => {
  const getRoutes = [];
  const fullMsgs = Array.from({ length: 100 }, (_, i) => ({
    id: 'pm_' + i, role: i % 2 === 0 ? 'user' : 'agent', status: 'completed', text: 'preview-' + i,
  }));
  let releaseFull = null;
  const { M, streams } = createModelVm((route) => {
    getRoutes.push(route);
    if (route === '/api/health') return Promise.resolve({ ok: true, bootId: 'b_prev', noModelCalls: false });
    if (route.startsWith('/api/state')) {
      return Promise.resolve({
        sessions: {
          s_prev: {
            id: 's_prev', title: '大启动预览会话', project: 'D:/Proj', rev: 7,
            messages: fullMsgs.slice(60),
            historyWindow: { total: 100, start: 60, hasMore: true },
          },
          s_cold: {
            id: 's_cold', title: '冷摘要会话', project: 'D:/Proj', rev: 2,
            _summary: true, _messageCount: 5, messages: [],
          },
        },
        tasks: {}, workflows: {}, spaces: {}, projects: {}, connections: {}, prompts: [], ui: { seen: {}, dismissed: {} }, settings: {},
      });
    }
    if (route === '/api/prompts') return Promise.resolve({ prompts: [] });
    if (route === '/api/sessions/s_prev') {
      return new Promise((resolve) => { releaseFull = () => resolve({ id: 's_prev', title: '大启动预览会话', project: 'D:/Proj', rev: 7, messages: fullMsgs }); });
    }
    return Promise.resolve({});
  });

  await M.boot({ previewSessionId: 's_prev', deferBackground: true });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  const prev = M.session('s_prev');
  assert.equal(prev._tailWindow, true, 'boot preview with historyWindow.hasMore marked _tailWindow');
  assert.equal(prev._summary, undefined);
  assert.equal(prev.messages.length, 40);
  assert.deepEqual({ ...prev.historyWindow }, { total: 100, start: 60, hasMore: true });
  assert.ok(getRoutes.includes('/api/sessions/s_prev'), 'background plain full GET scheduled right after applyState');
  assert.equal(getRoutes.includes('/api/sessions/s_prev?tail=40'), false, 'must not re-fetch ?tail=40 for already-tailed preview');

  // Watching while _tailWindow awaits background full backfill -> releases at equal rev=7 and upgrades cleanly
  M.watch('s_prev');
  assert.ok(releaseFull);
  releaseFull();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(M.session('s_prev')._tailWindow, undefined);
  assert.equal(M.session('s_prev').historyWindow, undefined);
  assert.equal(M.session('s_prev').messages.length, 100);
  assert.equal(streams.length, 1);

  // Guard #4: re-running boot/applyState with a tail preview while holding a full body for the same owner
  // must NEVER downgrade the full body to _tailWindow; if preview has higher rev, keeps full messages with _staleBody
  // and schedules background full hydration.
  getRoutes.length = 0;
  let releaseStaleRefresh = null;
  const fullMsgsNew = fullMsgs.concat([{ id: 'pm_100', role: 'user', status: 'completed', text: 'preview-100' }]);
  const origGet = M.api?.get;
  // Re-boot with rev=9 tail preview on s_prev (currently full at rev=7)
  const { M: M2 } = createModelVm((route) => {
    if (route === '/api/health') return Promise.resolve({ ok: true, bootId: 'b_prev2', noModelCalls: false });
    if (route.startsWith('/api/state')) {
      return Promise.resolve({
        sessions: {
          s_prev: {
            id: 's_prev', title: '大启动预览会话', project: 'D:/Proj', rev: 9,
            messages: fullMsgsNew.slice(61),
            historyWindow: { total: 101, start: 61, hasMore: true },
          },
        },
        tasks: {}, workflows: {}, spaces: {}, projects: {}, connections: {}, prompts: [], ui: { seen: {}, dismissed: {} }, settings: {},
      });
    }
    if (route === '/api/prompts') return Promise.resolve({ prompts: [] });
    if (route === '/api/sessions/s_prev') {
      return new Promise((resolve) => {
        releaseStaleRefresh = () => resolve({ id: 's_prev', title: '大启动预览会话', project: 'D:/Proj', rev: 9, messages: fullMsgsNew });
      });
    }
    return Promise.resolve({});
  });
  M2.sessions = [{ id: 's_prev', title: '大启动预览会话', project: 'D:/Proj', rev: 7, messages: fullMsgs }];
  await M2.boot({ previewSessionId: 's_prev', deferBackground: true });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(M2.session('s_prev')._tailWindow, undefined, 'applyState must never downgrade existing full body to _tailWindow');
  assert.equal(M2.session('s_prev')._staleBody, true, 'newer tail preview marks held full body stale while preserving all messages');
  assert.equal(M2.session('s_prev').messages.length, 100);
  assert.ok(releaseStaleRefresh, 'background full hydration triggered for stale full body');
  releaseStaleRefresh();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(M2.session('s_prev')._staleBody, undefined);
  assert.equal(M2.session('s_prev').messages.length, 101);
});

test('collectRestartRecoveryState honors t.pausedAt, drops >12h stale restartBlockedReason, and clears acknowledged reviewRequired while preserving bulkSafe & FIFO blocking', {
  timeout: 30000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  const now = Date.now();
  const isoAgo = (sec) => new Date(now - sec * 1000).toISOString();

  const sessionsMap = {
    // 1. Created 20h ago, paused on restart 5m ago (pausedAt!) -> MUST be included in bulkSafe!
    s_paused_at: { id: 's_paused_at', title: '长排队重启暂停', project: 'D:/Proj', engine: 'codex', rev: 1, busy: false, updatedAt: isoAgo(300), lastActivityAt: isoAgo(300), messages: [] },
    // 2. Stale 13h (>12h) restartBlockedReason -> MUST be dropped by 12h cap (never in reviewRequired or bulkSafe)!
    s_stale_blocked: { id: 's_stale_blocked', title: '十三小时前未核实', project: 'D:/Proj', engine: 'codex', rev: 1, busy: false, updatedAt: isoAgo(13 * 3600), lastActivityAt: isoAgo(13 * 3600), messages: [] },
    // 3. Bug #1 repro: pre-restart seenAt (T0+5s) >= lastActivityAt (T0), post-restart task finishedAt = T0+5m!
    //    Also has a later bulkSafe task on the same session -> MUST stay FIFO-blocked even after opening thread!
    s_rev_ack: { id: 's_rev_ack', title: '已核对前序阻塞', project: 'D:/Proj', engine: 'codex', rev: 2, busy: false, updatedAt: isoAgo(6 * 3600), lastActivityAt: isoAgo(6 * 3600), messages: [{ id: 'a_ra', role: 'agent', engine: 'codex', status: 'interrupted', text: '' }] },
    // 4. Bug #2 repro: reviewRequired with pre-restart seenAt >= lastActivityAt AND root sessionStatus === 'done'
    //    (e.g., child lane paused/unverified) -> clicking `全部已读` MUST stay enabled and clear it!
    s_rev_allread: { id: 's_rev_allread', title: '全部已读清除核对项', project: 'D:/Proj', engine: 'codex', rev: 2, busy: false, updatedAt: isoAgo(4 * 3600), lastActivityAt: isoAgo(4 * 3600), messages: [{ id: 'a_done', role: 'agent', engine: 'codex', status: 'completed', text: 'prev done' }] },
    // 5. Recent 1h bulkSafe that user ALREADY opened (seenAt > at) -> MUST STAY in bulkSafe!
    s_safe_seen: { id: 's_safe_seen', title: '已看过但未续办', project: 'D:/Proj', engine: 'codex', rev: 2, busy: false, updatedAt: isoAgo(3600), lastActivityAt: isoAgo(3600), messages: [{ id: 'a_ss', role: 'agent', engine: 'codex', status: 'interrupted', text: '' }] },
  };
  const tasks = [
    { id: 't_paused_at', sessionId: 's_paused_at', status: 'paused', pausedReason: 'restart', startedAt: null, createdAt: isoAgo(20 * 3600), pausedAt: isoAgo(300) },
    { id: 't_stale_blocked', sessionId: 's_stale_blocked', status: 'interrupted', executionEnded: false, restartBlockedReason: 'PROCESS_EXIT_UNVERIFIED', createdAt: isoAgo(13 * 3600), finishedAt: isoAgo(13 * 3600) },
    // finishedAt = T0 + 5m (i.e. 6h - 300s ago), strictly AFTER pre-restart seenAt (6h - 5s ago)!
    { id: 't_rev_ack', sessionId: 's_rev_ack', status: 'interrupted', executionEnded: false, restartBlockedReason: 'PROCESS_EXIT_UNVERIFIED', createdAt: isoAgo(6 * 3600), finishedAt: isoAgo(6 * 3600 - 300) },
    { id: 't_rev_ack_tail', sessionId: 's_rev_ack', status: 'paused', pausedReason: 'restart', startedAt: null, createdAt: isoAgo(6 * 3600 - 10), pausedAt: isoAgo(5 * 3600) },
    { id: 't_rev_allread', sessionId: 's_rev_allread', status: 'paused', pausedReason: 'restart', startedAt: isoAgo(4 * 3600), restartBlockedReason: 'RESTART_PERMISSION_CHANGED', createdAt: isoAgo(4 * 3600), pausedAt: isoAgo(4 * 3600 - 300) },
    { id: 't_safe_seen', sessionId: 's_safe_seen', status: 'interrupted', executionEnded: true, createdAt: isoAgo(3700), finishedAt: isoAgo(3600) },
  ];
  const engines = [{ id: 'codex', found: true, enabled: true, protocol: 'codex' }];
  const projects = { p1: { id: 'p1', path: 'D:/Proj', label: '彗心' } };

  await page.route('**/*', (route) => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname.startsWith('/api/')) {
      const sub = url.pathname.slice(5);
      if (sub === 'health') return route.fulfill({ json: { ok: true, bootId: 'boot_ack', noModelCalls: false } });
      if (sub === 'capabilities') return route.fulfill({ json: { spaces: { supported: true, enforced: [] } } });
      if (sub === 'spaces') return route.fulfill({ json: { spaces: [] } });
      if (sub === 'state') {
        return route.fulfill({
          json: {
            sessions: sessionsMap, spaces: {}, tasks: Object.fromEntries(tasks.map((tk) => [tk.id, tk])),
            workflows: {},
            ui: {
              seen: {
                s_safe_seen: isoAgo(60),
                // Pre-restart seenAt >= lastActivityAt (T0 + 5s), while post-restart task at = T0 + 5m!
                s_rev_ack: isoAgo(6 * 3600 - 5),
                s_rev_allread: isoAgo(4 * 3600 - 5),
              },
              dismissed: {},
            },
            settings: { defaultEngine: 'codex' }, projects, connections: { codex: engines[0] },
          },
        });
      }
      if (sub === 'sessions') return route.fulfill({ json: { sessions: Object.values(sessionsMap) } });
      if (sub === 'tasks') return route.fulfill({ json: { tasks } });
      if (sub === 'workflows') return route.fulfill({ json: { workflows: [] } });
      if (sub === 'connections') return route.fulfill({ json: { connections: engines } });
      if (sub === 'harnesses') return route.fulfill({ json: { harnesses: engines } });
      if (sub === 'projects') return route.fulfill({ json: { projects: Object.values(projects) } });
      if (sub === 'prompts') return route.fulfill({ json: { prompts: [] } });
      if (sub === 'schedules') return route.fulfill({ json: { schedules: [] } });
      const sm = /^sessions\/([^/]+)$/.exec(sub);
      if (sm && sessionsMap[sm[1]]) return route.fulfill({ json: sessionsMap[sm[1]] });
      return route.fulfill({ json: {} });
    }
    const f = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return f.startsWith(web + path.sep) && fs.existsSync(f) ? route.fulfill({ path: f }) : route.abort();
  });

  await page.goto(origin + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.locator('#sidebar').waitFor({ state: 'visible' });
  await page.waitForFunction(() => Boolean(window.MH && window.MH.model && window.MH.model.ready));

  const stateCheck = await page.evaluate(() => {
    const st = window.MH.collectRestartRecoveryState();
    return {
      barCount: document.querySelectorAll('#restart-recover-bar').length,
      safeIds: st.bulkSafe.map((x) => x.task.id).sort(),
      reviewIds: st.reviewRequired.map((x) => x.task.id),
    };
  });
  assert.equal(stateCheck.barCount, 0, '#restart-recover-bar is completely removed');
  assert.deepEqual(stateCheck.reviewIds, [], 'reviewRequired stays empty');
  assert.deepEqual(
    stateCheck.safeIds,
    ['t_paused_at', 't_rev_ack_tail', 't_rev_allread', 't_safe_seen'],
    'pausedAt task & recent interrupted tasks are resumable without manual-review blocking; >12h stale task stays dropped'
  );

  // Opening #notify-pop and clicking `全部已读` works cleanly and keeps #restart-recover-bar absent
  await page.locator('#sidebar .sb-notify-btn').click();
  const pop = page.locator('#notify-pop');
  await pop.waitFor({ state: 'visible' });
  const readAllBtn = pop.locator('[data-action="notify-mark-all-read"]');
  assert.equal(await readAllBtn.isDisabled(), false);
  await readAllBtn.click();
  assert.equal(await page.locator('#restart-recover-bar').count(), 0);
});
