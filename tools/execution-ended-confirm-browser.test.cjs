'use strict';

// Real Chrome, the real page (all of v05/index.html) and the real backend
// (relay + HTTP server) on a random port with a temp data directory and a
// synthetic Codex engine. Nothing is spawned, no model is called, nothing is
// written to the repository.
//
// The situation: the service stopped while a turn was running. After the
// restart that conversation is "结束待核对", and with the default limit of one
// running task it also holds the only slot, so a message in ANY other
// conversation waits forever. The page must say which conversation is in the
// way, lead there, and offer the confirmation that releases it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');
const { createRelay } = require('../app/lib/relay');
const { createAppServer } = require('../app/lib/http');
const { fileOf } = require('../app/lib/store');

const CHROME = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const READ = [/^\/api\/state$/, /^\/api\/health$/, /^\/api\/sessions$/, /^\/api\/sessions\/[^/]+$/, /^\/api\/sessions\/[^/]+\/events$/,
  /^\/api\/tasks$/, /^\/api\/workflows$/, /^\/api\/prompts$/, /^\/api\/events$/];
const WRITE = [/^\/api\/sessions\/[^/]+\/execution-ended$/, /^\/api\/sessions\/[^/]+\/tasks$/, /^\/api\/sessions\/[^/]+\/stop$/, /^\/api\/tasks\/[^/]+\/resume$/, /^\/api\/sessions\/[^/]+$/];
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('timeout waiting for ' + fn); await new Promise((r) => setTimeout(r, 10)); } };

function boot(dataDir) {
  const adapters = [];
  const relay = createRelay({
    dataDir, artifactTimer: false, schedules: { timer: false }, skillRoots: [], mcpSources: [],
    resolveEngines: () => [{ id: 'codex', name: 'Codex', found: true, versionText: 'synthetic', canSteer: true }],
    createGrok: () => { throw new Error('NO_NATIVE_PROCESS'); },
    createCodex(factory) {
      const adapter = { resumed: [], turns: [],
        async start() {}, async initialize() {},
        async threadStart() { return { thread: { id: 'native-' + (adapters.indexOf(adapter) + 1) + '-' + path.basename(dataDir) } }; },
        async threadResume(p) { adapter.resumed.push(p.threadId); return { thread: { id: p.threadId } }; },
        async close() { adapter.end('interrupted'); },
        async turnInterrupt() { adapter.end('interrupted'); },
        runTurn(p) {
          const id = 'turn-' + (adapter.turns.length + 1);
          factory.onEvent({ type: 'notification', method: 'turn/started', params: { threadId: p.threadId, turn: { id, status: 'inProgress' } } });
          return new Promise((resolve) => { adapter.turns.push({ id, threadId: p.threadId, resolve }); });
        },
        end(status = 'completed', text = 'synthetic reply') {
          for (const turn of adapter.turns.splice(0)) {
            factory.onEvent({ type: 'notification', method: 'turn/completed', params: { threadId: turn.threadId, turn: { id: turn.id, status } } });
            turn.resolve({ status, text, turnId: turn.id, completed: { id: turn.id, status }, executionEnded: true });
          }
        } };
      adapters.push(adapter);
      return adapter;
    },
  });
  relay.store.state.settings.autoCollectArtifacts = false;
  return { relay, adapters };
}

test('abrupt restart settles mid-turn conversation as ended so Send runs immediately, while live unconfirmed confirmation still works', { timeout: 120000, skip: !fs.existsSync(CHROME) && 'Chrome not found (set MH_CHROME_PATH)' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-e2e-ended-'));
  const projectA = path.join(dir, 'proj-a'), projectB = path.join(dir, 'proj-b');
  fs.mkdirSync(projectA); fs.mkdirSync(projectB);

  // The service that stops abruptly mid-turn.
  const before = boot(path.join(dir, 'before'));
  const stuck = before.relay.createSession({ project: projectA, engine: 'codex', title: 'STUCK_CONVERSATION' });
  const other = before.relay.createSession({ project: projectB, engine: 'codex', title: 'OTHER_CONVERSATION' });
  const original = before.relay.enqueueTask({ sessionId: stuck.id, text: 'LONG_TASK' });
  await until(() => stuck.messages.at(-1) && stuck.messages.at(-1).turnId);
  const nativeId = before.relay.getJob(stuck.id).nativeId;
  fs.mkdirSync(path.join(dir, 'after'));
  fs.writeFileSync(fileOf(path.join(dir, 'after')), JSON.stringify(before.relay.store.state));
  for (const adapter of before.adapters) adapter.end('interrupted');
  await before.relay.close().catch(() => {});

  // The service after the restart, and the page talking to it.
  const { relay, adapters } = boot(path.join(dir, 'after'));
  assert.equal(relay.getSession(stuck.id).stopState, null);
  assert.equal(relay.getSession(stuck.id).busy, false);
  assert.equal(relay.getSession(stuck.id).messages.at(-1).status, 'interrupted');
  assert.equal(relay.getSession(stuck.id).messages.at(-1).executionEnded, true);
  const server = createAppServer({ relay, publicDir: path.join(__dirname, '..', 'v05'), port: 0 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser = null;
  t.after(async () => {
    if (browser) await browser.close().catch(() => {});
    for (const adapter of adapters) adapter.end('interrupted');
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await relay.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  });

  browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking'] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const pageErrors = [], external = [], writes = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await context.route('**/*', (route) => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) { external.push(url.href); return route.abort(); }
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const method = request.method();
    if (method === 'GET' && READ.some((pattern) => pattern.test(url.pathname))) return route.continue();
    if (method !== 'GET' && WRITE.some((pattern) => pattern.test(url.pathname))) { writes.push(method + ' ' + url.pathname.replace(stuck.id, ':stuck').replace(other.id, ':other')); return route.continue(); }
    return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'not available in this test' }) });
  });

  // 1. After an abrupt restart, the interrupted conversation shows as ended (已中断),
  //    has a normal Send button (no fake Stop button), and sends immediately without queuing.
  await page.goto(origin + '/#/task/' + encodeURIComponent(stuck.id), { waitUntil: 'load' });
  await page.waitForFunction((id) => window.MH && MH.model && MH.model.ready && !!MH.model.session(id), stuck.id);
  assert.equal(await page.locator('.th-bar [data-action="th-confirm-ended"]').count(), 0);
  assert.equal(await page.locator('.cmp-submit-slot [data-cmp="stop"]').count(), 0, 'no Stop button after restart');
  assert.equal(await page.locator('.cmp-submit-slot [data-cmp="send"]').count(), 1, 'normal Send button ready');
  const input = page.locator('textarea.cmp-input');
  await input.fill('CONTINUE_AFTER_RESTART');
  await input.press('Enter');
  await until(() => adapters.length === 1 && adapters[0].turns.length === 1);
  assert.deepEqual(adapters[0].resumed, [nativeId], 'continues in the same native conversation');
  adapters[0].end('completed', 'RESTART_CONTINUED_OK');
  await page.waitForFunction(() => document.body.innerText.includes('RESTART_CONTINUED_OK'));

  // 2. When a live runtime lock sets stopState='unconfirmed' under serial limit 1,
  //    the UI still names the blocking conversation and lets confirmation release it.
  relay.patchSettings({ maxConcurrentTasks: 1, maxConcurrentPerEngine: 1 });
  const liveSess = relay.getSession(stuck.id);
  liveSess.stopState = 'unconfirmed';
  liveSess.stopError = '没有收到引擎的结束确认';
  liveSess.messages.at(-1).executionEnded = null;
  relay.touchSession(liveSess);
  relay.emitSession(liveSess);

  await page.goto(origin + '/#/task/' + encodeURIComponent(other.id), { waitUntil: 'load' });
  await page.waitForFunction((id) => window.MH && MH.model && MH.model.ready && !!MH.model.session(id), other.id);
  await page.locator('textarea.cmp-input').fill('UNRELATED_QUESTION');
  await page.locator('textarea.cmp-input').press('Enter');
  const bar = page.locator('.th-bar');
  await page.waitForFunction(() => { const el = document.querySelector('.th-bar'); return !!el && /STUCK_CONVERSATION/.test(el.innerText); });
  assert.match(await bar.innerText(), /等「STUCK_CONVERSATION」确认上一轮已结束/);

  await bar.locator('a', { hasText: '去确认' }).click();
  await page.waitForFunction(() => { const el = document.querySelector('.th-bar'); return !!el && /上一轮是否结束待核对/.test(el.innerText); });
  assert.equal(await page.locator('.cmp-submit-slot [data-cmp="stop"]').count(), 0, 'unconfirmed idle session must not show fake Stop button');
  const confirm = page.locator('.th-bar [data-action="th-confirm-ended"]');
  await confirm.click();
  const dialog = page.locator('.modal-title', { hasText: '确认上一轮已经结束' });
  await dialog.waitFor();
  await page.locator('.modal-foot [data-ok]').click();
  await until(() => relay.getSession(stuck.id).stopState === null);
  assert.deepEqual(writes.filter((call) => /execution-ended/.test(call)), ['POST /api/sessions/:stuck/execution-ended']);
  await until(() => adapters.length === 2 && adapters[1].turns.length === 1);
  adapters[1].end('completed', 'ANSWER_FOR_OTHER');
  await until(() => relay.getSession(other.id).messages.at(-1).status === 'completed');

  assert.deepEqual(pageErrors, []);
  assert.deepEqual(external, []);
});
