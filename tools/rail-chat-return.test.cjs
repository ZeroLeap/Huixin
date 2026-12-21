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

const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const webRoot = path.resolve(__dirname, '../v05');

function createBrowserRelay(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-rail-chat-return-'));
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
    createCodex: () => ({
      async start() {},
      async initialize() {},
      async threadStart() { return { thread: { id: 'thr-codex-1' } }; },
      async threadResume(req) { return { thread: { id: (req && req.threadId) || 'thr-codex-1' } }; },
      async runTurn() { return { status: 'completed', completed: { status: 'completed' }, text: 'ok', turnId: 'turn-1' }; },
      async turnInterrupt() { return { ok: true }; },
      async close() { return { exited: true, processExitConfirmed: true, cleanupVerified: true }; },
    }),
  });
  relay.patchSettings({ autoCollectArtifacts: false, executionMode: 'project' });

  const server = createAppServer({ relay, publicDir: webRoot, port: 0 });
  const state = { root, project, relay, server, browser: null, listening: false };
  t.after(async () => {
    if (state.browser) await state.browser.close().catch(() => {});
    if (state.listening) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
    relay.jobs.clear();
    await relay.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return state;
}

test('model.js initializes memoryPendingCount, handles SSE memory_updated, and fetches /api/memory/facts silently', async () => {
  const modelSrc = fs.readFileSync(path.join(webRoot, 'js/model.js'), 'utf8');
  const streams = [];
  const emitted = [];
  let factsReply = { layers: { L1: [{ id: 'f1', pending: { value: 'v1' } }, { id: 'f2', pending: null }, { id: 'f3', pending: { value: 'v3' } }] } };
  let shouldFailFacts = false;
  const listeners = new Map();
  const MH = {
    state: { route: { name: 'home', params: {} } },
    api: {
      get: async (u) => {
        if (u === '/api/memory/facts') {
          if (shouldFailFacts) throw new Error('memory endpoint unavailable');
          return factsReply;
        }
        return {};
      },
      stream: (u, handlers) => { streams.push({ u, handlers }); return () => {}; },
      qs: () => '',
    },
    on: (e, fn) => { const l = listeners.get(e) || []; l.push(fn); listeners.set(e, l); return () => {}; },
    emit: (e, v) => { emitted.push({ e, v }); for (const fn of listeners.get(e) || []) fn(v); },
    save: () => {},
  };
  vm.runInNewContext(modelSrc, {
    window: { MH },
    document: { addEventListener: () => {}, hidden: false },
    localStorage: { getItem: () => null },
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    console,
  });
  const M = MH.model;
  assert.equal(M.memoryPendingCount, 0);

  // Ready lightweight fetch updates memoryPendingCount and emits 'memory'
  M.ready = true;
  M.online = true;
  const count = await M.refreshMemoryPending();
  assert.equal(count, 2);
  assert.equal(M.memoryPendingCount, 2);
  assert.ok(emitted.some((x) => x.e === 'memory' && x.v && x.v.pendingCount === 2));

  // Errors are caught silently without resetting existing state or throwing
  shouldFailFacts = true;
  assert.equal(await M.refreshMemoryPending(), 2);
  assert.equal(M.memoryPendingCount, 2);

  // SSE memory_updated updates memoryPendingCount and emits 'memory'
  M.sessions.push({ id: 's1', rev: 1, messages: [], updatedAt: '2026-12-03T00:00:00Z' });
  M.watch('s1');
  assert.equal(streams.length, 1);
  assert.equal(typeof streams[0].handlers.memory_updated, 'function');
  emitted.length = 0;
  streams[0].handlers.memory_updated({ type: 'memory_updated', pendingCount: 7, approvedCount: 1, revision: 12 });
  assert.equal(M.memoryPendingCount, 7);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].e, 'memory');
  assert.equal(emitted[0].v.pendingCount, 7);
});

test('left rail [对话] returns to active conversation from util pages, stays on current task, falls back safely when deleted/trashed, keeps +新建对话 on #/home, and updates memory badge live', {
  timeout: 30000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const f = createBrowserRelay(t);
  const s1 = f.relay.createSession({ project: f.project, engine: 'codex', executionMode: 'project', title: '会话一' });
  const s2 = f.relay.createSession({ project: f.project, engine: 'codex', executionMode: 'project', title: '会话二' });

  await new Promise((resolve) => f.server.listen(0, '127.0.0.1', resolve));
  f.listening = true;
  const port = f.server.address().port;
  f.browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });

  const page = await f.browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  const s1Hash = `#/task/${s1.id}`;
  const s2Hash = `#/task/${s2.id}`;

  await page.goto(`http://127.0.0.1:${port}/${s1Hash}`);
  await page.waitForSelector('#view[data-view="task"]');
  await page.waitForFunction((expectedHash) => {
    const sp = window.MH && window.MH.spaces;
    if (!sp || !sp.known || !sp.known()) return false;
    if (sp.supported && sp.supported() && document.querySelector('#rail [data-rail-id="teams"]')) return false;
    const chat = document.querySelector('#rail a.rail-item[data-rail-id="chat"]');
    const pill = document.querySelector('#rail .rail-active-pill.is-ready');
    return Boolean(chat && pill && chat.getAttribute('href') === expectedHash);
  }, s1Hash);

  const chatRail = page.locator('#rail a.rail-item[data-rail-id="chat"]');
  const memRail = page.locator('#rail a.rail-item[data-rail-id="memory"]');
  const schedRail = page.locator('#rail a.rail-item[data-rail-id="schedules"]');
  const settingsRail = page.locator('#rail a.rail-item[data-rail-id="settings"]');

  // Track DOM node identity to guarantee patchRailItem patches in-place without recreating DOM
  await page.evaluate(() => {
    window.__railRefs = {
      chat: document.querySelector('#rail a.rail-item[data-rail-id="chat"]'),
      memory: document.querySelector('#rail a.rail-item[data-rail-id="memory"]'),
      pill: document.querySelector('#rail .rail-active-pill'),
    };
  });
  assert.equal(await chatRail.getAttribute('href'), s1Hash);

  // 1. Already in #/task/s1, clicking [对话] stays on #/task/s1 (does NOT reset to #/home)
  await chatRail.click();
  await page.waitForTimeout(80);
  assert.equal(await page.evaluate(() => location.hash), s1Hash);
  await page.waitForSelector('#view[data-view="task"]');

  // 2. In #/task/s1 -> click [记忆与知识库] -> #/memory -> click [对话] -> returns straight to #/task/s1
  await memRail.click();
  await page.waitForFunction(() => location.hash === '#/memory');
  await page.waitForSelector('#view[data-view="memory"]');
  assert.equal(await chatRail.getAttribute('href'), s1Hash);
  await chatRail.click();
  await page.waitForFunction((h) => location.hash === h, s1Hash);
  await page.waitForSelector('#view[data-view="task"]');

  // 3. In #/task/s1 -> click [定时任务] -> #/schedules -> click [对话] -> returns straight to #/task/s1
  await schedRail.click();
  await page.waitForFunction(() => location.hash === '#/schedules');
  await page.waitForSelector('#view[data-view="schedules"]');
  assert.equal(await chatRail.getAttribute('href'), s1Hash);
  await chatRail.click();
  await page.waitForFunction((h) => location.hash === h, s1Hash);
  await page.waitForSelector('#view[data-view="task"]');

  // 4. Multi-hop away (#/settings/general -> #/memory) -> click [对话] -> still returns to #/task/s1
  await settingsRail.click();
  await page.waitForFunction(() => location.hash === '#/settings/general');
  await memRail.click();
  await page.waitForFunction(() => location.hash === '#/memory');
  await chatRail.click();
  await page.waitForFunction((h) => location.hash === h, s1Hash);
  await page.waitForSelector('#view[data-view="task"]');

  // 5. Clicking + 新建对话 (data-action="new-task") still opens #/home
  const newTaskBtn = page.locator('#sidebar [data-action="new-task"]').first();
  await newTaskBtn.click();
  await page.waitForFunction(() => location.hash === '#/home');
  await page.waitForSelector('#view[data-view="home"]');

  // 6. Memory rail badge updates live via MH.emit('memory:pending', 2) and clears on 0, plus live SSE memory_updated
  await page.evaluate(() => window.MH.emit('memory:pending', 2));
  await memRail.locator('.rail-badge.is-wait').waitFor();
  assert.equal(await memRail.locator('.rail-badge.is-wait').textContent(), '2');
  assert.equal(await memRail.getAttribute('data-tip'), '记忆与知识库 · 2 条待审核');
  assert.equal(await memRail.getAttribute('aria-label'), '记忆与知识库 · 2 条待审核');
  assert.equal(await page.evaluate(() => window.MH.model.memoryPendingCount), 2);

  await page.evaluate(() => window.MH.emit('memory:pending', 0));
  await memRail.locator('.rail-badge.is-wait').waitFor({ state: 'detached' });
  assert.equal(await memRail.getAttribute('data-tip'), '记忆与知识库');

  // Verify live SSE memory_updated from backend updates left rail badge while on a task view
  await chatRail.click();
  await page.waitForFunction((h) => location.hash === h, s1Hash);
  await page.waitForFunction(() => Boolean(document.querySelector('#view[data-view="task"]')));
  // Wait briefly for session SSE stream to subscribe on the backend
  const sseDeadline = Date.now() + 4000;
  while (f.relay.listeners.size === 0 && Date.now() < sseDeadline) await new Promise((r) => setTimeout(r, 30));
  assert.ok(f.relay.listeners.size > 0, 'expected active session SSE listener');
  f.relay.emitGlobal('memory_updated', { pendingCount: 4, approvedCount: 1, revision: 9 });
  await page.waitForFunction(() => document.querySelector('#rail [data-rail-id="memory"] .rail-badge.is-wait')?.textContent === '4');
  assert.equal(await memRail.getAttribute('data-tip'), '记忆与知识库 · 4 条待审核');

  // 7a. If s1 is trashed while away on #/memory, clicking [对话] safely falls back to #/home
  await memRail.click();
  await page.waitForFunction(() => location.hash === '#/memory');
  await page.evaluate((id) => {
    const s = window.MH.model.session(id);
    if (s) s.trashedAt = new Date().toISOString();
    window.MH.renderRail();
  }, s1.id);
  assert.equal(await chatRail.getAttribute('href'), '#/home');
  await chatRail.click();
  await page.waitForFunction(() => location.hash === '#/home');
  await page.waitForSelector('#view[data-view="home"]');

  // 7b. If s2 is deleted via backend while away on #/memory, clicking [对话] safely falls back to #/home
  await page.evaluate((h) => window.MH.go(h), s2Hash);
  await page.waitForFunction((h) => location.hash === h, s2Hash);
  await memRail.click();
  await page.waitForFunction(() => location.hash === '#/memory');
  assert.equal(await chatRail.getAttribute('href'), s2Hash);
  await page.evaluate((id) => window.MH.model.deleteSession(id), s2.id);
  await page.waitForFunction(() => document.querySelector('#rail a.rail-item[data-rail-id="chat"]')?.getAttribute('href') === '#/home');
  await chatRail.click();
  await page.waitForFunction(() => location.hash === '#/home');
  await page.waitForSelector('#view[data-view="home"]');

  // Verify DOM stability: patchRailItem never recreated chat/memory/pill DOM nodes
  const stable = await page.evaluate(() => ({
    sameChat: document.querySelector('#rail a.rail-item[data-rail-id="chat"]') === window.__railRefs.chat,
    sameMemory: document.querySelector('#rail a.rail-item[data-rail-id="memory"]') === window.__railRefs.memory,
    samePill: document.querySelector('#rail .rail-active-pill') === window.__railRefs.pill,
  }));
  assert.deepEqual(stable, { sameChat: true, sameMemory: true, samePill: true });
  assert.deepEqual(errors, []);
});

test('boot hydrates lastTaskBySpace from saved tab and fetches initial /api/memory/facts pending badge, plus respects workspace isolation', {
  timeout: 30000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const f = createBrowserRelay(t);
  const personalSession = f.relay.createSession({ project: f.project, engine: 'codex', executionMode: 'project', title: '个人会话' });
  const space = f.relay.createSpace({
    name: '测试协作空间',
    mode: 'free',
    folders: [f.project],
    members: [
      { id: 'm_codex', name: 'Codex', role: '研发', engine: 'codex', model: 'gpt-5', executionMode: 'project', color: '#ff375f', shape: 'circle' },
    ],
  }).space;
  const teamSession = f.relay.createSession({ spaceId: space.id, project: f.project, engine: 'codex', executionMode: 'project', title: '团队会话' });

  // Seed one pending memory fact in backend before opening browser
  await f.relay.agentMemory.dispatch('POST', '/api/memory/facts/create', {
    key: '回复语言',
    value: '简体中文',
    scope: 'global',
  });

  await new Promise((resolve) => f.server.listen(0, '127.0.0.1', resolve));
  f.listening = true;
  const port = f.server.address().port;
  f.browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });

  const page = await f.browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  const personalHash = `#/task/${personalSession.id}`;
  const teamHash = `#/task/${teamSession.id}`;

  // Pre-seed saved tab pointing to personalSession while booting directly onto #/memory
  await page.addInitScript((hash) => {
    localStorage.setItem('mh-v05-prefs', JSON.stringify({
      tabs: [{ id: 'tab-saved', hash, used: Date.now() }],
      activeTab: 'tab-saved',
    }));
  }, personalHash);

  await page.goto(`http://127.0.0.1:${port}/#/memory`);
  await page.waitForSelector('#view[data-view="memory"]');

  const chatRail = page.locator('#rail a.rail-item[data-rail-id="chat"]');
  const memRail = page.locator('#rail a.rail-item[data-rail-id="memory"]');

  // Lightweight boot fetch populates pending memory badge automatically on left rail
  await page.waitForFunction(() => document.querySelector('#rail [data-rail-id="memory"] .rail-badge.is-wait')?.textContent === '1');
  assert.equal(await memRail.getAttribute('data-tip'), '记忆与知识库 · 1 条待审核');

  // Hydrated chat rail item returns straight to saved personal conversation
  assert.equal(await chatRail.getAttribute('href'), personalHash);
  await chatRail.click();
  await page.waitForFunction((h) => location.hash === h, personalHash);
  await page.waitForSelector('#view[data-view="task"]');

  // Workspace isolation: visit team conversation, leave to #/memory, return to team conversation; switching back to personal must not leak team conversation
  await page.waitForFunction(() => Boolean(window.MH.spaces && window.MH.spaces.supported && window.MH.spaces.supported()));
  await page.evaluate((h) => window.MH.go(h), teamHash);
  await page.waitForFunction((h) => location.hash === h, teamHash);
  await page.waitForFunction((sid) => window.MH.spaces.current()?.id === sid, space.id);
  await memRail.click();
  await page.waitForFunction(() => location.hash === '#/memory');
  assert.equal(await chatRail.getAttribute('href'), teamHash);
  await chatRail.click();
  await page.waitForFunction((id) => location.hash === `#/task/${id}` && window.MH.state.route.name === 'task' && window.MH.state.route.params.id === id, teamSession.id);
  await page.waitForSelector('#view[data-view="task"]');

  // Switch back to personal space -> restores personalHash straight away and chat rail href belongs to personal space, never teamSession
  await page.evaluate(() => window.MH.spaces.switchTo(null));
  await page.waitForFunction((id) => window.MH.spaces.current() === null && location.hash === `#/task/${id}` && window.MH.state.route.name === 'task' && window.MH.state.route.params.id === id, personalSession.id);
  await page.waitForSelector('#view[data-view="task"]');
  await memRail.click();
  await page.waitForFunction(() => location.hash === '#/memory' && window.MH.state.route.name === 'memory');
  assert.equal(await chatRail.getAttribute('href'), personalHash);
  await chatRail.click();
  await page.waitForFunction((h) => location.hash === h, personalHash);

  // When Personal has NO eligible session, switching Team -> Personal cleanly lands on #/home
  await page.evaluate((sid) => window.MH.spaces.switchTo(sid), space.id);
  await page.waitForFunction((id) => window.MH.spaces.current() !== null && location.hash === `#/task/${id}` && window.MH.state.route.name === 'task' && window.MH.state.route.params.id === id, teamSession.id);
  await page.evaluate((pid) => window.MH.model.deleteSession(pid), personalSession.id);
  await page.waitForFunction((pid) => !window.MH.model.session(pid), personalSession.id);
  await page.evaluate(() => window.MH.spaces.switchTo(null));
  await page.waitForFunction(() => window.MH.spaces.current() === null && location.hash === '#/home' && window.MH.state.route.name === 'home');
  await page.waitForSelector('#view[data-view="home"]');
  assert.equal(await chatRail.getAttribute('href'), '#/home');

  assert.deepEqual(errors, []);
});
