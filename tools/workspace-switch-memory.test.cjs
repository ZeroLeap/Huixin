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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-ws-switch-memory-'));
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

async function switchModeViaMenu(page, labelRegex) {
  await page.locator('#sidebar [data-action="space-switcher"]').click();
  await page.locator('.ws-menu:not(.is-leaving) .menu-item').filter({ hasText: labelRegex }).click();
}

test('core.js loads sanitized lastChatBySpace capped at 32 entries and persists it in MH.save()', () => {
  const coreSrc = fs.readFileSync(path.join(webRoot, 'js/core.js'), 'utf8');
  const rawMap = {
    personal: 'p_keep',
    badNum: 123,
    badEmpty: '',
    '': 'empty_key',
    constructor: 'ignored_ctor',
  };
  for (let i = 1; i <= 35; i++) rawMap['sp_' + i] = 'sess_' + i;
  const store = new Map([['mh-v05-prefs', JSON.stringify({ lastChatBySpace: rawMap })]]);
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
  };
  const rootEl = { classList: { add() {}, remove() {}, toggle() {} }, dataset: {}, style: { setProperty() {}, removeProperty() {} } };
  const document = {
    documentElement: rootEl,
    body: { classList: { add() {}, remove() {}, toggle() {} }, appendChild() {} },
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, setAttribute() {}, addEventListener() {}, appendChild() {} }),
  };
  const windowObj = {
    location: { search: '', hash: '#/home', replace() {} },
    addEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    localStorage,
    document,
  };
  vm.runInNewContext(coreSrc, {
    window: windowObj,
    document,
    navigator: { platform: 'Win32' },
    localStorage,
    location: windowObj.location,
    URLSearchParams,
    console,
    setTimeout: () => 1,
    clearTimeout: () => {},
    requestAnimationFrame: () => 1,
  });

  const MH = windowObj.MH;
  assert.equal(typeof MH.state.lastChatBySpace, 'object');
  const loadedKeys = Object.keys(MH.state.lastChatBySpace);
  assert.equal(loadedKeys.length, 32, 'loaded lastChatBySpace is capped at 32 entries');
  assert.equal(MH.state.lastChatBySpace.badNum, undefined);
  assert.equal(MH.state.lastChatBySpace.badEmpty, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(MH.state.lastChatBySpace, 'constructor'), false);
  assert.equal(MH.state.lastChatBySpace.sp_35, 'sess_35');

  MH.state.lastChatBySpace.personal = 'p_saved';
  MH.state.lastChatBySpace.sp_extra = 999;
  MH.save();
  const saved = JSON.parse(store.get('mh-v05-prefs'));
  assert.equal(Object.keys(saved.lastChatBySpace).length, 32, 'saved lastChatBySpace remains capped at 32 entries');
  assert.equal(saved.lastChatBySpace.personal, 'p_saved');
  assert.equal(saved.lastChatBySpace.sp_extra, undefined);
});

test('Personal <-> Team A <-> Team B switch symmetrically restores each workspace conversation, survives reload in Team A, and keeps + 新任务 on #/home', {
  timeout: 45000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const f = createBrowserRelay(t);
  const p1 = f.relay.createSession({ project: f.project, engine: 'codex', executionMode: 'project', title: '个人对话 P1' });
  const p2 = f.relay.createSession({ project: f.project, engine: 'codex', executionMode: 'project', title: '个人对话 P2' });
  const teamA = f.relay.createSpace({
    name: '团队 Alpha',
    mode: 'free',
    folders: [f.project],
    members: [
      { id: 'm_a', name: 'Alpha Codex', role: '研发', engine: 'codex', model: 'gpt-5', executionMode: 'project', color: '#ff375f', shape: 'circle' },
    ],
  }).space;
  const teamB = f.relay.createSpace({
    name: '团队 Beta',
    mode: 'free',
    folders: [f.project],
    members: [
      { id: 'm_b', name: 'Beta Codex', role: '测试', engine: 'codex', model: 'gpt-5', executionMode: 'project', color: '#5e5ce6', shape: 'circle' },
    ],
  }).space;
  const t1 = f.relay.createSession({ spaceId: teamA.id, project: f.project, engine: 'codex', executionMode: 'project', title: '团队 A 对话 T1' });
  const t2 = f.relay.createSession({ spaceId: teamB.id, project: f.project, engine: 'codex', executionMode: 'project', title: '团队 B 对话 T2' });

  await new Promise((resolve) => f.server.listen(0, '127.0.0.1', resolve));
  f.listening = true;
  const port = f.server.address().port;
  f.browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });

  const page = await f.browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  const p1Hash = `#/task/${p1.id}`;
  const t1Hash = `#/task/${t1.id}`;
  const t2Hash = `#/task/${t2.id}`;

  // 1. Open Personal conversation p1 (even though p2 was created later, p1 is the one we opened!)
  await page.goto(`http://127.0.0.1:${port}/${p1Hash}`);
  await page.waitForSelector('#view[data-view="task"]');
  await page.waitForFunction((pid) => Boolean(
    window.MH &&
    window.MH.spaces &&
    window.MH.spaces.supported &&
    window.MH.spaces.supported() &&
    window.MH.spaces.list().length === 2 &&
    window.MH.state.lastChatBySpace &&
    window.MH.state.lastChatBySpace.personal === pid
  ), p1.id);
  assert.ok(p2.id && p2.id !== p1.id);

  // 2. Switch via sidebar [data-action="space-switcher"] -> Team (enters Team A and opens/remembers t1)
  await switchModeViaMenu(page, /^团队/);
  await page.waitForFunction(({ sid, tid }) => (
    window.MH.spaces.current()?.id === sid &&
    location.hash === `#/task/${tid}` &&
    window.MH.state.route.name === 'task' &&
    window.MH.state.route.params.id === tid
  ), { sid: teamA.id, tid: t1.id });
  await page.waitForSelector('#view[data-view="task"]');
  assert.equal(await page.evaluate((sid) => window.MH.state.lastChatBySpace[sid], teamA.id), t1.id);

  // 3. Switch back via [data-action="space-switcher"] -> Personal (`对话`) -> IMMEDIATELY restores #/task/p1 (NOT #/home!)
  await switchModeViaMenu(page, /^对话/);
  await page.waitForFunction((pid) => (
    window.MH.spaces.current() === null &&
    location.hash === `#/task/${pid}` &&
    window.MH.state.route.name === 'task' &&
    window.MH.state.route.params.id === pid
  ), p1.id);
  await page.waitForSelector('#view[data-view="task"]');
  assert.equal(await page.evaluate(() => document.documentElement.dataset.ws || ''), '');

  // 4. Switch Personal (p1) -> Team A (t1) -> Team B (t2) -> Team A (restores t1) -> Personal (restores p1)
  await switchModeViaMenu(page, /^团队/);
  await page.waitForFunction(({ sid, tid }) => window.MH.spaces.current()?.id === sid && location.hash === `#/task/${tid}`, { sid: teamA.id, tid: t1.id });

  await page.locator(`#sidebar [data-action="space-open"][data-id="${teamB.id}"]`).click();
  await page.waitForFunction(({ sid, tid }) => (
    window.MH.spaces.current()?.id === sid &&
    location.hash === `#/task/${tid}` &&
    window.MH.state.lastChatBySpace[sid] === tid
  ), { sid: teamB.id, tid: t2.id });

  await page.locator(`#sidebar [data-action="space-open"][data-id="${teamA.id}"]`).click();
  await page.waitForFunction(({ sid, tid }) => window.MH.spaces.current()?.id === sid && location.hash === `#/task/${tid}`, { sid: teamA.id, tid: t1.id });

  await switchModeViaMenu(page, /^对话/);
  await page.waitForFunction((pid) => window.MH.spaces.current() === null && location.hash === `#/task/${pid}`, p1.id);

  // 5. Switch to Team A (t1), RELOAD page, then switch to Personal (`对话`) -> STILL restores #/task/p1 from persisted MH.state.lastChatBySpace!
  await switchModeViaMenu(page, /^团队/);
  await page.waitForFunction(({ sid, tid }) => window.MH.spaces.current()?.id === sid && location.hash === `#/task/${tid}`, { sid: teamA.id, tid: t1.id });

  const persistedBeforeReload = await page.evaluate(() => JSON.parse(localStorage.getItem('mh-v05-prefs') || '{}').lastChatBySpace);
  assert.equal(persistedBeforeReload.personal, p1.id);
  assert.equal(persistedBeforeReload[teamA.id], t1.id);
  assert.equal(persistedBeforeReload[teamB.id], t2.id);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#view[data-view="task"]');
  await page.waitForFunction(({ sid, tid, pid }) => Boolean(
    window.MH &&
    window.MH.spaces &&
    window.MH.spaces.supported &&
    window.MH.spaces.supported() &&
    window.MH.spaces.current()?.id === sid &&
    location.hash === `#/task/${tid}` &&
    window.MH.state.lastChatBySpace?.personal === pid
  ), { sid: teamA.id, tid: t1.id, pid: p1.id });

  await switchModeViaMenu(page, /^对话/);
  await page.waitForFunction((pid) => (
    window.MH.spaces.current() === null &&
    location.hash === `#/task/${pid}` &&
    window.MH.state.route.name === 'task' &&
    window.MH.state.route.params.id === pid
  ), p1.id);
  await page.waitForSelector('#view[data-view="task"]');

  // 6. Clicking + 新任务 in Personal still opens #/home cleanly without hijacking
  await page.locator('#sidebar [data-action="new-task"]').first().click();
  await page.waitForFunction(() => location.hash === '#/home' && window.MH.state.route.name === 'home');
  await page.waitForSelector('#view[data-view="home"]');
  // Re-selecting Personal while already in Personal is a no-op and must not hijack #/home
  await switchModeViaMenu(page, /^对话/);
  await page.waitForTimeout(120);
  assert.equal(await page.evaluate(() => location.hash), '#/home');
  assert.equal(await page.evaluate(() => window.MH.state.route.name), 'home');
  assert.equal(t1Hash, `#/task/${t1.id}`);
  assert.equal(t2Hash, `#/task/${t2.id}`);

  assert.deepEqual(errors, []);
});

test('Switching Team -> Personal gracefully falls back to next eligible personal session when remembered is archived/trashed/deleted, and lands on #/home when only drafts or none remain', {
  timeout: 45000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const f = createBrowserRelay(t);
  const p1 = f.relay.createSession({ project: f.project, engine: 'codex', executionMode: 'project', title: '个人记忆会话' });
  const p2 = f.relay.createSession({ project: f.project, engine: 'codex', executionMode: 'project', title: '个人备用会话' });
  const pDraft = f.relay.createSession({ project: f.project, engine: 'codex', executionMode: 'project', title: '新会话' });
  const teamA = f.relay.createSpace({
    name: '团队 Fallback',
    mode: 'free',
    folders: [f.project],
    members: [
      { id: 'm_f', name: 'Codex', role: '研发', engine: 'codex', model: 'gpt-5', executionMode: 'project', color: '#ff375f', shape: 'circle' },
    ],
  }).space;
  const t1 = f.relay.createSession({ spaceId: teamA.id, project: f.project, engine: 'codex', executionMode: 'project', title: '团队会话' });

  await new Promise((resolve) => f.server.listen(0, '127.0.0.1', resolve));
  f.listening = true;
  const port = f.server.address().port;
  f.browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });

  const page = await f.browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  // Open p1 in Personal so lastChatBySpace.personal = p1.id
  await page.goto(`http://127.0.0.1:${port}/#/task/${p1.id}`);
  await page.waitForSelector('#view[data-view="task"]');
  await page.waitForFunction((pid) => Boolean(
    window.MH?.spaces?.supported?.() && window.MH.state.lastChatBySpace?.personal === pid
  ), p1.id);
  assert.equal(await page.evaluate((did) => window.MH.model.isDraftSession(window.MH.model.session(did)), pDraft.id), true);

  // Switch to Team A (t1)
  await switchModeViaMenu(page, /^团队/);
  await page.waitForFunction(({ sid, tid }) => window.MH.spaces.current()?.id === sid && location.hash === `#/task/${tid}`, { sid: teamA.id, tid: t1.id });

  // Archive remembered p1 -> switching Team -> Personal falls back to p2 (skipping archived p1 and draft pDraft)
  await page.evaluate((pid) => window.MH.model.patchSession(pid, { archived: true }), p1.id);
  await page.waitForFunction((pid) => Boolean(window.MH.model.session(pid)?.archived), p1.id);
  await switchModeViaMenu(page, /^对话/);
  await page.waitForFunction((pid) => window.MH.spaces.current() === null && location.hash === `#/task/${pid}`, p2.id);
  await page.waitForSelector('#view[data-view="task"]');

  // Switch back to Team A (t1), then trash p2 -> only draft pDraft remains -> lands cleanly on #/home
  await switchModeViaMenu(page, /^团队/);
  await page.waitForFunction(({ sid, tid }) => window.MH.spaces.current()?.id === sid && location.hash === `#/task/${tid}`, { sid: teamA.id, tid: t1.id });
  await page.evaluate((pid) => {
    const s = window.MH.model.session(pid);
    if (s) s.trashedAt = new Date().toISOString();
  }, p2.id);
  await switchModeViaMenu(page, /^对话/);
  await page.waitForFunction(() => window.MH.spaces.current() === null && location.hash === '#/home' && window.MH.state.route.name === 'home');
  await page.waitForSelector('#view[data-view="home"]');

  // Restore p2 (clear trashedAt) and visit p2, switch to Team A, hard-delete p2 -> lands cleanly on #/home
  await page.evaluate((pid) => {
    const s = window.MH.model.session(pid);
    if (s) delete s.trashedAt;
    window.MH.go(`#/task/${pid}`);
  }, p2.id);
  await page.waitForFunction((pid) => location.hash === `#/task/${pid}` && window.MH.state.lastChatBySpace?.personal === pid, p2.id);

  await switchModeViaMenu(page, /^团队/);
  await page.waitForFunction(({ sid, tid }) => window.MH.spaces.current()?.id === sid && location.hash === `#/task/${tid}`, { sid: teamA.id, tid: t1.id });

  await page.evaluate((pid) => window.MH.model.deleteSession(pid), p2.id);
  await page.waitForFunction((pid) => !window.MH.model.session(pid), p2.id);
  await switchModeViaMenu(page, /^对话/);
  await page.waitForFunction(() => window.MH.spaces.current() === null && location.hash === '#/home' && window.MH.state.route.name === 'home');
  await page.waitForSelector('#view[data-view="home"]');

  assert.deepEqual(errors, []);
});
