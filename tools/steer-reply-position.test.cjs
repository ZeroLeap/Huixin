'use strict';
// Only synthetic sessions. No requests are allowed outside the fixture.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { chromium } = require('./node_modules/playwright-core');
const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const root = path.resolve(__dirname, '../v05');
const origin = 'http://127.0.0.1:39017';

test('live follow-ups split one native turn into chronological replies and retain lane-specific copy and controls', {
  timeout: 45000, skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async t => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ reducedMotion: 'reduce', serviceWorkers: 'block' });
  const errors = [], submissions = [];
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(8000);
  const a = { id: 'a', role: 'agent', status: 'streaming', turnId: 'same', memberId: 'a', engine: 'codex',
    laneSessionId: 'lane-a', laneMessageId: 'native-a', memberSnapshot: { memberId: 'a', name: '甲' }, text: 'A1' };
  const b = { ...a, id: 'b', memberId: 'b', engine: 'pi', memberSnapshot: { memberId: 'b', name: '乙' },
    laneSessionId: 'lane-b', laneMessageId: 'native-b', text: 'B1',
    execution: { items: [], activity: [{ id: 'row', type: 'text', text: 'B1', sequence: 0 }] } };
  const delivery = (m, id) => ({ steer: true, steerRequestId: id, expectedTurnId: m.turnId, steerReplyId: m.laneMessageId,
    memberId: m.memberId, laneSessionId: m.laneSessionId, steerReplyChars: m.text.length,
    steerReplyBoundary: { itemCount: 0, activityId: m.execution ? 'row' : null, activityChars: m.execution ? m.text.length : 0, finalChars: 0 } });
  const group = { id: 'g', title: '追加', engine: 'codex', project: 'C:/synthetic', busy: true, rev: 1,
    groupLanes: { a: 'lane-a', b: 'lane-b' }, messages: [{ id: 'u', role: 'user', text: '问题' }, a, b,
      { id: 'both', role: 'user', text: '广播', steer: true, groupSteerDeliveries: { a: delivery(a, 'r1'), b: delivery(b, 'r2') } }] };
  const api = { state: { sessions: { g: group }, tasks: {}, workflows: {}, settings: {}, projects: {}, connections: {}, ui: {} },
    sessions: { sessions: [group] }, 'sessions/g': group, tasks: { tasks: [] }, workflows: { workflows: [] } };
  await page.route('**/*', route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname.startsWith('/api/')) {
      if (req.method() === 'POST' && /\/(tasks|steer)$/.test(url.pathname)) submissions.push(url.pathname);
      return route.fulfill({ json: api[url.pathname.slice(5)] || {} });
    }
    const asset = path.resolve(root, url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
    return asset.startsWith(root + path.sep) && fs.existsSync(asset) ? route.fulfill({ path: asset }) : route.abort();
  });
  await page.goto(origin + '/#/task/g');
  const refresh = async () => { group.rev++; await page.evaluate(() => MH.model.hydrateSession('g', { force: true })); };
  const order = async expected => {
    const actual = await page.locator('.th-scroll .am, .th-scroll .um').evaluateAll(rows => rows.map(row =>
      row.matches('.um') ? row.dataset.mid : row.querySelector('.am-text')?.textContent));
    assert.deepEqual(actual, expected);
  };
  await page.locator('.um[data-mid="both"]').waitFor();
  await order(['u', 'A1', 'B1', 'both', undefined, undefined]);
  a.text += 'A2';
  b.text = b.execution.activity[0].text = 'B1B2';
  await refresh();
  await page.locator('.am[data-mid="b"]').getByText('B2', { exact: true }).waitFor();
  await order(['u', 'A1', 'B1', 'both', 'A2', 'B2']);
  group.messages.push({ id: 'follow', role: 'user', text: '继续', ...delivery(a, 'r3') });
  a.text += 'A3';
  await refresh();
  await page.locator('.am[data-mid="a"]').getByText('A3', { exact: true }).waitFor();
  const expected = ['u', 'A1', 'B1', 'both', 'A2', 'B2', 'follow', 'A3'];
  await order(expected);
  assert.equal(await page.locator('.am.is-live').count(), 2);
  group.busy = false;
  a.status = b.status = 'completed';
  await refresh();
  await page.locator('.am.is-live').first().waitFor({ state: 'detached' });
  await order(expected);
  assert.equal(await page.evaluate(() => MH.model.session('g').messages.find(m => m.id === 'a').text), 'A1A2A3');
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText: async s => { window.copied = s; } } }));
  for (const text of ['A1', 'A2', 'A3']) {
    const row = page.locator('.am').filter({ has: page.getByText(text, { exact: true }) });
    await row.locator('[data-action="th-copy"]').first().evaluate(b => b.click());
    await page.waitForFunction(value => window.copied === value, text);
  }
  await page.reload();
  await page.locator('.am[data-mid="a"]').getByText('A3', { exact: true }).waitFor();
  await order(expected);
  assert.deepEqual(errors, []);
  assert.deepEqual(submissions, []);
});
