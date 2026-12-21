'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');

const source = file => fs.readFileSync(path.join(__dirname, '../v05', file), 'utf8');

// Local synthetic page only. Count work, not wall time or how fast Chrome gets CPU.
test('opening a long thread projects one window and only renders newly revealed rows during backfill', async t => {
  const browser = await chromium.launch({ headless: true, args: ['--disable-background-networking'],
    executablePath: process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 760 }, offline: true, reducedMotion: 'reduce' });
  await page.route('**/*', route => route.abort());
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setContent('<div id="view"></div>');
  for (const name of ['tokens', 'base', 'components', 'thread']) {
    await page.addStyleTag({ content: source('css/' + name + '.css') });
  }
  await page.addStyleTag({ content: '#view{height:720px;width:850px}.thread{height:100%}.th-head{min-height:44px}.th-foot{flex-shrink:0}' });
  for (const name of ['core', 'icons', 'markdown']) await page.addScriptTag({ content: source('js/' + name + '.js') });
  await page.evaluate(() => { MH.api = { get: async () => ({}), post: async () => ({}), qs: () => '' }; });
  for (const name of ['model', 'agent-view', 'view-thread']) await page.addScriptTag({ content: source('js/' + name + '.js') });

  const result = await page.evaluate(async () => {
    const M = MH.model, host = document.querySelector('#view');
    Object.assign(M, { ready: true, settings: {}, projects: [], tasks: [], workflows: [], git: {},
      connections: [{ id: 'codex', enabled: true, found: true }], watch() {}, unwatch() {}, loadGit() {}, markSeen() {} });
    MH.tabs = { render() {} };
    MH.panel = { changeCount: () => 0, turnStat: () => null };
    MH.composer = { create: () => ({ focus() {}, destroy() {} }) };
    const calls = { sig: 0, threadMessages: 0, isLiveMessage: 0 };
    for (const [obj, name] of [[MH.msg, 'sig'], [M, 'threadMessages'], [M, 'isLiveMessage']]) {
      const fn = obj[name];
      obj[name] = function (...args) { calls[name]++; return fn.apply(this, args); };
    }
    const mount = id => {
      const session = { id, rev: 1, engine: 'codex', title: 'Long history', project: '/synthetic',
        messages: Array.from({ length: 8000 }, (_, i) => ({ id: 'm' + i, role: i % 2 ? 'agent' : 'user',
          engine: 'codex', status: 'completed', text: 'Message ' + i + '\n' + 'Synthetic line\n'.repeat(5),
          createdAt: '2026-12-13T03:30:30Z' })) };
      M.sessions = [session];
      host.innerHTML = MH.views.task.render();
      MH.views.task.mount(host, { id });
      return session;
    };
    const frame = () => new Promise(requestAnimationFrame);
    let typing = false;
    const deferred = [];
    MH.typingActive = () => typing;
    MH.afterTyping = fn => deferred.push(fn);
    mount('first');
    const list = host.querySelector('.th-list'), scroll = host.querySelector('.th-scroll');
    const first = { ...calls, rows: list.childElementCount };
    typing = true;
    await frame();
    const paused = list.childElementCount;
    scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -200 }));
    scroll.scrollTop = 100;
    // Resolve the first rows' content-visibility estimates before recording
    // the reading position. History insertion is still paused for typing.
    await frame(); await frame();
    const anchor = [...list.children].find(el => el.getBoundingClientRect().bottom > scroll.getBoundingClientRect().top);
    const before = anchor.getBoundingClientRect().top;
    typing = false;
    deferred.splice(0).forEach(fn => fn());
    for (let i = 0; i < 10; i++) await frame();
    const total = { ...calls, rows: list.childElementCount, drift: Math.abs(anchor.getBoundingClientRect().top - before) };
    const keys = [...list.children].map(el => el.dataset.block);
    MH.views.task.unmount();

    const s = mount('second');
    // A newer revision replaces both a visible message and one still pending.
    const newer = { ...s, rev: 2, messages: s.messages.slice() };
    for (const i of [7978, 7998]) newer.messages[i] = { ...s.messages[i], text: 'New revision ' + i };
    M.sessions = [newer];
    MH.emit('session', newer);
    for (let i = 0; i < 10; i++) await frame();
    const updated = [7978, 7998].map(i => host.querySelector('[data-block="m' + i + '"]')?.textContent.includes('New revision ' + i));
    MH.views.task.unmount();
    let attempts = 0;
    MH.api.get = async route => {
      if (route.split('?')[0] === '/api/sessions/failed') {
        attempts++;
        throw new Error('synthetic read failure');
      }
      return {};
    };
    M.sessions = [{ id: 'failed', rev: 1, _summary: true, messages: [], title: 'Unavailable' }];
    host.innerHTML = MH.views.task.render();
    MH.views.task.mount(host, { id: 'failed' });
    for (let i = 0; i < 5; i++) await frame();
    const automatic = attempts;
    MH.actions['th-session-load-retry']();
    for (let i = 0; i < 3; i++) await frame();
    MH.views.task.unmount();
    return { first, paused, total, keys, updated, automatic, attempts };
  });
  assert.deepEqual(errors, []);
  const { first, paused, total, keys, updated } = result;
  t.diagnostic(JSON.stringify({ first, paused, total, updated }));
  assert.equal(first.rows, 16);
  assert.equal(paused, first.rows);
  assert.deepEqual(keys, ['history:earlier', ...Array.from({ length: 100 }, (_, i) => 'm' + (7900 + i))]);
  assert.ok(total.drift < 2, 'prepending must preserve the reading position');
  assert.deepEqual(updated, [true, true]);
  assert.equal(first.sig, 8, 'defer the other 42 reply signatures until their own frame');
  assert.equal(first.threadMessages, 1, 'the header, question dock and message list share one projection');
  assert.equal(total.sig, 50, 'each reply should be signed once');
  assert.equal(total.isLiveMessage, first.isLiveMessage, 'backfill must not rescan all live requests');
  assert.equal(total.threadMessages, first.threadMessages, 'backfill must use the existing projection');
  assert.equal(result.automatic, 1, 'a failed read cannot trigger a fetch on each render');
  assert.equal(result.attempts, 2, 'an explicit retry must still issue one fresh read');
});
