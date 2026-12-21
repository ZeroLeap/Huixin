'use strict';

// Exercise the actual recipient selector, composer, model and message renderer.
// Only the POST body reaches this in-memory echo. No service or engine is started.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { chromium } = require('./node_modules/playwright-core');
const { resolveGroupTargets } = require('../app/lib/group-chat');

const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const root = path.resolve(__dirname, '../v05');
const origin = 'http://127.0.0.1:48394';

for (const mode of ['free', 'mention']) test(mode + ' chat delivers each part once while keeping Codex selected', {
  timeout: 45000, skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async t => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ reducedMotion: 'reduce', serviceWorkers: 'block' });
  page.setDefaultTimeout(9000);
  const errors = [], sent = [];
  page.on('pageerror', e => errors.push(e.message));
  const members = [
    { id: 'writer', name: 'Codex', engine: 'codex', model: 'mock-codex' },
    { id: 'reviewer', name: 'Antigravity', engine: 'antigravity', model: 'mock-agy' },
  ];
  const connections = members.map(({ engine }) => ({ id: engine, enabled: true, found: true,
    protocol: engine === 'codex' ? 'codex' : 'acp', capabilities: { executionModes: ['project'] } }));
  const space = { id: 'team', name: '测试组', mode, folders: ['C:/synthetic/group'], members };
  const group = { id: 'g', spaceId: space.id, project: space.folders[0], title: '提及与收件人',
    busy: false, rev: 1, memberId: 'reviewer', engine: 'antigravity', groupTargetMode: 'single', messages: [] };
  const replies = { health: {}, capabilities: { spaces: { supported: true } }, spaces: { spaces: [space] },
    state: { sessions: { g: group }, spaces: { team: space }, tasks: {}, workflows: {}, settings: {}, projects: {}, ui: {},
      connections: Object.fromEntries(connections.map(row => [row.id, row])) },
    sessions: { sessions: [group] }, 'sessions/g': group, connections: { connections }, tasks: { tasks: [] }, workflows: { workflows: [] } };
  await page.route('**/*', route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) {
      const file = path.resolve(root, url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
      return file.startsWith(root + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
    }
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (req.method() === 'POST' && url.pathname === '/api/sessions/g/tasks') {
      const body = req.postDataJSON();
      sent.push(body);
      group.messages.push({ id: sent.length === 1 ? 'posted' : 'posted' + sent.length, role: 'user', text: body.text, memberId: body.memberId });
      group.rev++;
      return route.fulfill({ json: { task: { id: 'next', sessionId: 'g', status: 'queued' } } });
    }
    return route.fulfill({ json: replies[url.pathname.slice(5)] || {} });
  });

  await page.goto(origin + '/#/task/g');
  const composer = page.locator('.th-composer');
  const input = composer.locator('textarea.cmp-input'), send = composer.locator('[data-cmp="send"]');
  await composer.locator('[data-cmp="target"]').click();
  await page.locator('.menu:not(.is-leaving)').getByText('Codex', { exact: true }).click();
  assert.match(await composer.locator('[data-cmp="target"]').innerText(), /Codex/);
  const prefix = (mode === 'free' ? '1.东亚彩绘\n2.可以\n\n' : '') + 'GPT做完后你让';
  const text = prefix + '@Antigravity 审查，继续优化监工';
  const draft = mode === 'free' ? text : '@Codex ' + text;
  if (mode === 'free') {
    await input.fill(prefix);
    await page.keyboard.insertText('@');
    await page.locator('.cmp-menu:not(.is-leaving)').getByText('Antigravity', { exact: true }).click();
    await page.keyboard.insertText('审查，继续优化监工');
  } else await input.fill(draft);
  assert.equal(await input.inputValue(), draft);
  await composer.locator('[data-mention-id="reviewer"]').waitFor();
  assert.match(await composer.locator('[data-cmp="target"]').innerText(), /Codex/, 'inline @ leaves the recipient unchanged');
  assert.equal(await send.getAttribute('aria-label'), '分段发送给 Codex、Antigravity');
  await Promise.all([
    page.waitForResponse(res => res.request().method() === 'POST' && res.url().endsWith('/sessions/g/tasks')),
    mode === 'free' ? send.click() : input.press('Enter'),
  ]);
  await page.waitForFunction(() => !MH.model.submissionInFlight('g'));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, draft);
  assert.equal(sent[0].memberId, 'writer');
  assert.equal(sent[0].engine, 'codex');
  assert.equal(sent[0].model, 'mock-codex');
  assert.equal(sent[0].groupBroadcast, undefined);
  const plan = resolveGroupTargets(space, sent[0]);
  assert.deepEqual(plan.targets.map(m => m.id), ['writer', 'reviewer']);
  assert.equal(plan.memberTexts.get('writer'), prefix);
  assert.equal(plan.memberTexts.get('reviewer'), '审查，继续优化监工');
  assert.equal(plan.defaultMemberId, 'writer');
  assert.match(await composer.locator('[data-cmp="target"]').innerText(), /Codex/);
  await page.reload();
  const bubble = page.locator('.um[data-mid="posted"] .um-bubble');
  assert.equal(await bubble.locator('[data-mention-id="reviewer"]').textContent(), '@Antigravity');
  assert.match(await bubble.innerText(), /GPT做完后你让@Antigravity 审查/);
  // Choosing a leading mention from the menu is also a one-off address.
  await composer.locator('[data-cmp="target"]').click();
  await page.locator('.menu:not(.is-leaving)').getByText('Codex', { exact: true }).click();
  await input.fill('@');
  await page.locator('.cmp-menu:not(.is-leaving)').getByText('Antigravity', { exact: true }).click();
  await page.keyboard.insertText('复核这一项');
  assert.match(await composer.locator('[data-cmp="target"]').innerText(), /Codex/);
  assert.equal(await send.getAttribute('aria-label'), '发送给 Antigravity');
  await Promise.all([page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/sessions/g/tasks')), send.click()]);
  await page.waitForFunction(() => !MH.model.submissionInFlight('g'));
  assert.deepEqual([...resolveGroupTargets(space, sent[1]).memberTexts], [['reviewer', '复核这一项']]);
  assert.match(await composer.locator('[data-cmp="target"]').innerText(), /Codex/);
  assert.deepEqual(errors, []);
});
