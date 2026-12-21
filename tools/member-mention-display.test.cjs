'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');

const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const origin = 'http://127.0.0.1:48363';
const root = path.resolve(__dirname, '../v05');
const text = '请@Codex 和 @Antigravity 复核\n邮箱 x@Codex.dev、x@Antigravity 和 @Unknown 保持原样';

async function openGroup(t) {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  page.setDefaultTimeout(6000);
  const members = [
    { id: 'review', name: 'Codex', engine: 'codex', model: 'mock', color: '#e54062' },
    { id: 'design', name: 'Antigravity', engine: 'antigravity', model: 'mock', color: '#1671dc' },
  ];
  const connections = members.map(({ engine }) => ({ id: engine, enabled: true, found: true,
    protocol: engine === 'codex' ? 'codex' : 'acp', capabilities: { executionModes: ['project'] } }));
  const space = { id: 'team', name: '测试组', mode: 'free', folders: ['C:/synthetic/group'], members };
  const group = { id: 'g', spaceId: space.id, project: space.folders[0], engine: 'codex', title: '提及测试', busy: false,
    rev: 1, memberId: 'review', groupTargetMode: 'single', messages: [
      { role: 'user', id: 'u', text },
      { role: 'agent', engine: 'codex', id: 'a', status: 'completed', text: '与 `@Codex` 和 @Antigravity 共同核对。' },
    ] };
  const replies = { health: {}, capabilities: { spaces: { supported: true } }, spaces: { spaces: [space] },
    state: { sessions: { g: group }, spaces: { team: space }, tasks: {}, workflows: {}, settings: {}, projects: {}, ui: {},
      connections: Object.fromEntries(connections.map(row => [row.id, row])) },
    sessions: { sessions: [group] }, 'sessions/g': group, connections: { connections }, tasks: { tasks: [] }, workflows: { workflows: [] },
    'sessions/g/attachments': { sessionId: 'g', id: 'a_0123456789abcdef', kind: 'text', name: 'demo.txt' } };
  await page.route('**/*', route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith('/api/')) {
      if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
      return route.fulfill({ json: replies[url.pathname.slice(5)] || {} });
    }
    const file = path.resolve(root, url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
    return file.startsWith(root + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
  });
  await page.goto(origin + '/#/task/g');
  await page.locator('.um[data-mid="u"]').waitFor();
  await page.evaluate(() => document.fonts.ready);
  return page;
}

async function verifyPair(parent) {
  const marks = await parent.locator('[data-mention-id]').evaluateAll(nodes => nodes.map(node => {
    const css = getComputedStyle(node);
    return { id: node.dataset.mentionId, label: node.textContent, ink: css.color, fill: css.backgroundColor,
      memberColor: css.getPropertyValue('--mention-color').trim().toLowerCase(),
      shown: !!node.getClientRects().length && css.visibility !== 'hidden' };
  }));
  assert.deepEqual(marks.map(m => [m.id, m.label]), [['review', '@Codex'], ['design', '@Antigravity']]);
  assert.deepEqual(marks.map(m => m.memberColor), ['#e54062', '#1671dc']);
  assert.ok(marks.every(m => m.shown), 'member marks are visible');
  assert.ok(marks[0].fill !== marks[1].fill || marks[0].ink !== marks[1].ink, 'members have different rendered colors');
}

test('inline mentions distinguish members in drafts and messages without duplicating attachment chips', {
  timeout: 45000, skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async t => {
  const page = await openGroup(t);
  const bubble = page.locator('.um[data-mid="u"] .um-bubble');
  const composer = page.locator('.th-composer');
  const input = composer.locator('textarea.cmp-input');
  const mirror = composer.locator('.cmp-input-wrap');
  await composer.locator('input.cmp-file-input').setInputFiles({ name: 'demo.txt', mimeType: 'text/plain', buffer: Buffer.from('fixture') });
  const attachment = composer.locator('.cmp-file:not(.is-err) .cmp-file-name').filter({ hasText: /^demo\.txt$/ });
  await attachment.waitFor();
  await input.fill('请联系');
  await page.keyboard.insertText('@');
  await page.locator('.cmp-menu:not(.is-leaving)').getByText('Antigravity', { exact: true }).click();
  assert.equal((await input.inputValue()).trimEnd(), '请联系@Antigravity');
  assert.equal(await mirror.locator('[data-mention-id="design"]').count(), 1);
  assert.equal(await composer.locator('.cmp-file').count(), 1, 'picking a member keeps only the attachment');
  await input.fill(text);
  assert.equal(await input.inputValue(), text);
  assert.equal(await bubble.textContent(), text);
  for (const theme of ['light', 'dark']) {
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    await verifyPair(bubble);
    await verifyPair(page.locator('.am-body'));
    await verifyPair(mirror);
  }
  assert.equal(await composer.locator('.cmp-file.is-mention, [data-cmp="unmention"]').count(), 0);
  await input.fill('＠全体成员 请核对');
  assert.equal(await mirror.locator('[data-mention-id="all"]').count(), 1);
  assert.equal(await composer.locator('.cmp-file').count(), 1);
  await input.fill('邮箱 x@Codex.dev x@Antigravity 和 @Unknown');
  assert.equal(await mirror.locator('[data-mention-id]').count(), 0);
  await attachment.waitFor();
  assert.equal(await composer.locator('.cmp-file').count(), 1);
});
