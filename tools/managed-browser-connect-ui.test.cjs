'use strict';
// Real v05 UI in a fresh Chrome profile. Fulfil every request in memory or
// from the static UI tree. No MH server, MCP process or model is started.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');
const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const options = { timeout: 60000, skip: !fs.existsSync(chrome) && 'Chrome unavailable' };
const web = path.resolve(__dirname, '../v05');
const origin = 'http://127.0.0.1:48051';

async function fixture(t, group = false) {
  const browser = await chromium.launch({ executablePath: chrome, headless: true,
    args: ['--disable-background-networking', '--no-first-run', '--no-default-browser-check'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block', reducedMotion: 'reduce', viewport: { width: 1440, height: 900 } });
  const errors = [], actions = [], sent = [];
  page.on('pageerror', err => errors.push(err.message));
  page.setDefaultTimeout(12000);
  const project = 'C:/synthetic/browser';
  const connections = ['codex', 'pi'].map(id => ({ id, enabled: true, found: true,
    capabilities: { mcp: id !== 'pi', executionModes: ['project'] } }));
  const sessions = {}, states = {};
  for (const id of ['a', 'b', 'pi']) {
    const engine = id === 'pi' ? 'pi' : 'codex';
    sessions[id] = { id, project, title: 'Synthetic ' + id, engine, rev: 1, messages: [] };
    states[id] = { sessionId: id, engine, status: 'idle', enabled: true, generation: 'gen-' + id,
      revision: 1, url: '', capabilities: { mcp: engine !== 'pi', modelConfigured: false, modelConnected: false } };
  }
  const replies = { state: { sessions, tasks: {}, workflows: {}, ui: {}, settings: {}, projects: {},
    connections: Object.fromEntries(connections.map(c => [c.id, c])) }, sessions: { sessions: Object.values(sessions) },
    connections: { connections }, tasks: { tasks: [] }, workflows: { workflows: [] } };
  const controls = {};
  if (group) {
    const space = { id: 'testing', name: '成员浏览器测试', mode: 'free', revision: 1, folders: [],
      members: ['a','b','c'].map(id => ({ id, name: '成员' + id, engine: 'codex' })) };
    const parent = sessions.g = { id: 'g', project, title: 'Synthetic group', engine: 'codex', rev: 1,
      spaceId: space.id, messages: [], groupLanes: { a: 'a', b: 'b' } };
    for (const id of ['a','b']) Object.assign(sessions[id], { parentSessionId: parent.id, memberId: id,
      spaceId: space.id, groupLane: { memberId: id, parentSessionId: parent.id } });
    replies.state.spaces = { [space.id]: space };
    replies.spaces = { spaces: [space] };
    replies.capabilities = { spaces: { supported: true } };
    replies.sessions.sessions = Object.values(sessions);
  }
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) {
      const file = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
      return file.startsWith(web + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
    }
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    const key = url.pathname.slice(5);
    if (key === 'capability-catalog' || key === 'capability-catalog/prepare') {
      const { engine } = req.method() === 'POST' ? req.postDataJSON() : Object.fromEntries(url.searchParams);
      return route.fulfill({ json: { engine, project, status: 'ready', skills: [],
        mcp: engine === 'pi' ? [] : [{ name: 'mh_browser', source: 'mh' }, { name: 'fixture_tools' }] } });
    }
    const [, sid, operation] = key.match(/^sessions\/(a|b|pi|g)(?:\/(.*))?$/) || [];
    if (sid === 'g' && operation?.startsWith('browser')) {
      errors.push('accessed group parent browser'); return route.abort();
    }
    if (sid && !operation) return route.fulfill({ json: sessions[sid] });
    if (operation === 'browser') return route.fulfill({ json: states[sid] });
    if (operation === 'browser/action') {
      const body = req.postDataJSON();
      actions.push({ sid, ...body });
      if (body.op === 'enable' && controls.enable) return controls.enable(route, sid);
      if (body.op === 'enable' && !states[sid].enabled)
        Object.assign(states[sid], { status: 'idle', enabled: true, generation: 'fresh-' + actions.length });
      if (body.op === 'close') {
        if (controls.conflict || !body.expectedGeneration || body.expectedGeneration !== states[sid].generation)
          return route.fulfill({ status: 409, json: { error: 'Page generation mismatch' } });
        Object.assign(states[sid], { status: 'closed', enabled: false });
      }
      return route.fulfill({ json: { state: states[sid], result: {} } });
    }
    if (operation === 'tasks' && req.method() === 'POST') {
      sent.push({ sid, ...req.postDataJSON() });
      return route.fulfill({ json: { task: { id: 'synthetic', sessionId: sid, status: 'queued' } } });
    }
    return route.fulfill({ json: replies[key] || {} });
  });
  const input = page.locator('.th-composer textarea').first();
  const open = async sid => {
    await page.goto(origin + '/#/task/' + sid);
    await input.waitFor();
    await page.waitForFunction(id => !!MH.composer.browserControl(id), sid);
    await page.evaluate(id => MH.panel.open(id, 'browser'), sid);
    if (sid === 'g') return;
    await page.locator('.br[data-browser-sid="' + sid + '"][data-generation="' + (states[sid].generation || '') + '"]').waitFor();
  };
  const chip = name => page.locator('[data-cmp="un-integration"][data-field="mcpServerNames"][data-name="' + name + '"]');
  return { open, page, input, chip, states, controls, errors, actions, sent,
    connect: page.locator('[data-action="pn-br-connect"]'), status: page.locator('.br-note[role=status]') };
}

async function openGroup(f) {
  const { page } = f;
  const choose = async id => {
    await page.locator('[data-cmp="target"]').click();
    await page.locator('.menu:not(.is-leaving) .menu-item').getByText('成员' + id, { exact: true }).click();
    if (id !== 'c') await page.locator('.br[data-browser-sid="' + id + '"][data-generation="gen-' + id + '"]').waitFor();
  };
  await f.open('g');
  await page.locator('.pn-body [role=status]').filter({ hasText: '选择一位成员' }).waitFor();
  return choose;
}

test('group browser follows one recipient and never reuses the parent page or another member of the same engine', options, async t => {
  const f = await fixture(t, true);
  const { page } = f;
  const choose = await openGroup(f);
  await choose('c');
  await page.locator('.pn-body [role=status]').filter({ hasText: '建立成员会话' }).waitFor();
  assert.equal(await f.connect.count(), 0);
  await choose('a');
  await f.status.filter({ hasText: '成员a' }).waitFor();
  await f.connect.click();
  await f.chip('mh_browser').waitFor();
  await page.locator('.br-url').fill('https://a.example/');
  await choose('b');
  await f.status.filter({ hasText: '成员b' }).waitFor();
  await f.chip('mh_browser').waitFor({ state: 'detached' });
  assert.equal(await page.locator('.br-url').inputValue(), '');
  await f.connect.click();
  await f.chip('mh_browser').waitFor();
  await f.chip('mh_browser').click();
  await f.chip('mh_browser').waitFor({ state: 'detached' });
  await choose('a');
  assert.equal(await page.locator('.br-url').inputValue(), 'https://a.example/');
  await page.locator('[data-action="pn-br"][data-op="close"]').click();
  await f.status.filter({ hasText: '已关闭' }).waitFor();
  await choose('c');
  await page.locator('.pn-body [role=status]').filter({ hasText: '建立成员会话' }).waitFor();
  assert.equal(await f.connect.count(), 0);
  assert.deepEqual(f.actions.map(a => [a.sid, a.op, a.expectedGeneration]), [
    ['a', 'enable', 'gen-a'], ['b', 'enable', 'gen-b'], ['b', 'close', 'gen-b'], ['a', 'close', 'gen-a'] ]);
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.errors, []);
});

test('live actions follow the acting member until a page is pinned, without retargeting chat or accepting an old stop', options, async t => {
  const f = await fixture(t, true);
  const { page } = f;
  await page.addInitScript(() => {
    window.mhDesktop = { browserLayout() {}, onBrowserState(fn) { window.notifyBrowser = fn; } };
  });
  const choose = await openGroup(f);
  const active = sid => page.locator('.br[data-browser-sid="' + sid + '"][data-generation="gen-' + sid + '"]');
  const move = sid => page.evaluate(id => MH.model.browserActivity('g', {
    sessionId: id, generation: 'gen-' + id, revision: 2, at: Date.now(), op: 'clickAt'
  }), sid);
  await move('b');
  await active('b').waitFor({ timeout: 5000 });
  assert.equal(await page.evaluate(() => MH.composer.browserControl('g').sessionId), null);
  await choose('a');
  await move('b');
  await active('b').waitFor({ timeout: 5000 });
  assert.equal(await page.evaluate(() => MH.composer.browserControl('g').sessionId), 'a');
  await page.locator('.br-mem-pill[data-member-id="a"]').click();
  await active('a').waitFor();
  await move('b');
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await active('a').count(), 1);
  const stopped = page.waitForResponse(r => r.url().endsWith('/sessions/b/browser/action') && r.request().method() === 'POST',
    { timeout: 4000 });
  await page.evaluate(() => {
    window.notifyBrowser({ sessionId: 'b', stopRequested: true, generation: 'obsolete' });
    window.notifyBrowser({ sessionId: 'b', stopRequested: true, generation: 'gen-b' });
  });
  await stopped;
  assert.deepEqual(f.actions.map(({ sid, op, expectedGeneration }) => [sid, op, expectedGeneration]), [['b', 'stopAI', 'gen-b']]);
  assert.equal(await active('a').count(), 1);
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.errors, []);
});

test('a slow group connection cannot block or replace a second member’s selection', options, async t => {
  const f = await fixture(t, true);
  const { page } = f;
  const choose = await openGroup(f);
  await choose('a');
  let hold;
  const inflight = new Promise(resolve => { f.controls.enable = route => { hold = route; resolve(); }; });
  await Promise.all([inflight, f.connect.click()]);
  f.controls.enable = null;
  await choose('b');
  await f.connect.click();
  await f.chip('mh_browser').waitFor();
  const response = page.waitForResponse(r => r.url().endsWith('/sessions/a/browser/action'));
  await hold.fulfill({ json: { state: f.states.a } });
  await response;
  await f.chip('mh_browser').click();
  await f.chip('mh_browser').waitFor({ state: 'detached' });
  assert.deepEqual(f.actions.map(a => [a.sid, a.op, a.expectedGeneration]), [
    ['a', 'enable', 'gen-a'], ['b', 'enable', 'gen-b'], ['b', 'close', 'gen-b'] ]);
  assert.deepEqual(f.errors, []);
});

test('right panel adds only the browser to the current draft and waits for an explicit send', options, async t => {
  const f = await fixture(t);
  await f.open('a');
  await f.input.fill('Synthetic unsent draft');
  await f.page.locator('[data-cmp="add"]').click();
  const sheet = f.page.locator('.cmp-add-sheet:not(.is-leaving) .cmp-add-row');
  await sheet.filter({ hasText: 'fixture_tools' }).click();
  await f.chip('fixture_tools').waitFor();
  await f.page.keyboard.press('Escape');
  assert.deepEqual(f.actions, []);
  await f.connect.click();
  await f.chip('mh_browser').waitFor();
  assert.equal(await f.chip('mh_browser').count(), 1);
  assert.equal(await f.chip('fixture_tools').count(), 1);
  assert.match(await f.status.innerText(), /已选中.*下次发送/);
  assert.equal(await f.connect.count(), 0);
  assert.equal(await f.input.inputValue(), 'Synthetic unsent draft');
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.actions, [{ sid: 'a', op: 'enable', args: {}, expectedGeneration: 'gen-a' }]);
  await Promise.all([f.page.waitForResponse(r => r.url().endsWith('/sessions/a/tasks') && r.request().method() === 'POST'),
    f.page.locator('[data-cmp="send"]').click()]);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].text, 'Synthetic unsent draft');
  assert.deepEqual(f.sent[0].mcpServerNames.sort(), ['fixture_tools', 'mh_browser']);
  assert.deepEqual(f.errors, []);
});

test('per-turn browser access is visible without a persistent MCP selection', options, async t => {
  const f = await fixture(t);
  f.states.a.capabilities.turnAccess = true;
  f.states.pi.capabilities.turnAccess = false;
  await f.open('a');
  assert.match(await f.status.innerText(), /本轮已允许/);
  assert.equal(await f.connect.count(), 0);
  f.states.a.capabilities.turnAccess = false;
  await f.status.filter({ hasText: '可直接让智能体浏览' }).waitFor();
  assert.match(await f.connect.innerText(), /选用 MCP/);
  assert.equal(await f.chip('mh_browser').count(), 0);
  await f.open('pi');
  assert.match(await f.status.innerText(), /按轮申请/);
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.errors, []);
});

test('older Pi hosts stay manual and configuration alone is not labelled as an active connection', options, async t => {
  const f = await fixture(t);
  f.states.a.capabilities.modelConfigured = true;
  Object.assign(f.states.b.capabilities, { modelConfigured: true, modelConnected: true });
  await f.open('pi');
  assert.match(await f.status.innerText(), /仅可手动查看/);
  assert.equal(await f.connect.count(), 0);
  await f.open('a');
  assert.match(await f.status.innerText(), /已配置.*连接未确认/);
  assert.equal(await f.connect.count(), 0);
  await f.open('b');
  assert.match(await f.status.innerText(), /连接活跃/);
  assert.equal(await f.connect.count(), 0);
  assert.deepEqual(f.actions, []);
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.errors, []);
});

test('first selection before navigation, closing the page and reselecting via the composer stay in sync', options, async t => {
  const f = await fixture(t);
  Object.assign(f.states.a, { enabled: false, status: 'closed', generation: undefined });
  await f.open('a');
  await f.connect.click();
  await f.chip('mh_browser').waitFor();
  assert.deepEqual(f.actions, [{ sid: 'a', op: 'enable', args: {} }]);
  await f.page.locator('.br [data-op="close"]').click();
  await f.chip('mh_browser').waitFor({ state: 'detached' });
  await f.connect.waitFor();
  assert.deepEqual(f.actions[1], { sid: 'a', op: 'close', args: {}, expectedGeneration: 'fresh-1' });
  await f.page.locator('[data-cmp="add"]').click();
  const sheet = f.page.locator('.cmp-add-sheet:not(.is-leaving) .cmp-add-row');
  await f.page.locator('.cmp-add-sheet:not(.is-leaving) .cmp-add-row[data-slug="mh_browser"]').or(sheet.filter({ hasText: /彗心内置浏览器|mh_browser/ })).first().click();
  await f.chip('mh_browser').waitFor();
  await f.status.filter({ hasText: /已选中.*下次发送/ }).waitFor();
  assert.equal(await f.chip('mh_browser').count(), 1);
  assert.equal(await f.connect.count(), 0);
  assert.deepEqual(f.actions.map(a => a.op), ['enable', 'close', 'enable']);
  await f.page.keyboard.press('Escape');
  await f.open('b');
  assert.equal(await f.chip('mh_browser').count(), 0);
  await f.open('a');
  await f.chip('mh_browser').waitFor();
  await f.input.fill('Keep this draft');
  await f.chip('mh_browser').click();
  await f.chip('mh_browser').waitFor({ state: 'detached' });
  assert.deepEqual(f.actions[3], { sid: 'a', op: 'close', args: {}, expectedGeneration: 'fresh-3' });
  assert.equal(await f.input.inputValue(), 'Keep this draft');
  await f.connect.waitFor();
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.errors, []);
});

test('a replaced page and a late enable response after switching threads cannot select an MCP', options, async t => {
  const f = await fixture(t);
  await f.open('a');
  f.controls.enable = (route, sid) => route.fulfill({ json: { state: { ...f.states[sid], generation: 'replaced' } } });
  await f.connect.click();
  await f.page.locator('.br-note[role=alert]').waitFor();
  assert.equal(await f.chip('mh_browser').count(), 0);
  let hold;
  const inFlight = new Promise(resolve => { f.controls.enable = route => { hold = route; resolve(); }; });
  await Promise.all([inFlight, f.connect.click()]);
  await f.open('b');
  await f.input.fill('B only');
  const response = f.page.waitForResponse(r => r.url().endsWith('/sessions/a/browser/action'));
  await hold.fulfill({ json: { state: f.states.a } });
  await response;
  await f.connect.waitFor();
  assert.equal(await f.chip('mh_browser').count(), 0);
  assert.equal(await f.input.inputValue(), 'B only');
  await f.open('a');
  await f.connect.waitFor();
  assert.equal(await f.chip('mh_browser').count(), 0);
  assert.deepEqual(f.actions.map(a => [a.sid, a.op]), [['a', 'enable'], ['a', 'enable']]);
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.errors, []);
});

test('a close conflict keeps the draft and selection for retry, but a replacement page needs fresh consent', options, async t => {
  const f = await fixture(t);
  await f.open('a');
  await f.input.fill('Unsubmitted');
  await f.connect.click();
  const chip = f.chip('mh_browser');
  await chip.waitFor();
  f.controls.conflict = true;
  await chip.click();
  await f.page.locator('.th-composer .cmp-error').waitFor();
  assert.equal(await chip.count(), 1);
  assert.equal(await f.input.inputValue(), 'Unsubmitted');
  f.controls.conflict = false;
  await chip.click();
  await chip.waitFor({ state: 'detached' });
  assert.deepEqual(f.actions.filter(a => a.op === 'close').map(a => a.expectedGeneration), ['gen-a', 'gen-a']);
  await f.connect.click();
  await chip.waitFor();
  f.states.a.generation = 'replacement';
  await f.page.locator('.br[data-generation="replacement"]').waitFor();
  await chip.waitFor({ state: 'detached' });
  await f.connect.waitFor();
  assert.equal(f.actions.filter(a => a.op === 'close').length, 2);
  assert.equal(await f.input.inputValue(), 'Unsubmitted');
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.errors, []);
});
