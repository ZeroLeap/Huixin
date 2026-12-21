'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');

const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const webRoot = path.resolve(__dirname, '../v05');
const origin = 'http://127.0.0.1:48475';

test('the group composer shows independent context samples and follows the selected recipient', {
  timeout: 30000, skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async t => {
  const project = 'C:/Synthetic/Context';
  const members = [
    { id: 'planner', name: '统筹成员', engine: 'codex', model: 'test-planner' },
    { id: 'reviewer', name: '审查成员', engine: 'antigravity', model: 'test-reviewer' },
  ];
  const space = { id: 'space_context', mode: 'free', name: '上下文测试', revision: 1, members, folders: [] };
  const group = { id: 'group_context', title: '群聊上下文', project, engine: 'codex', spaceId: space.id,
    rev: 2, messages: [], groupLanes: {} };
  const sessions = [group];
  for (const member of members) {
    const nativeId = 'native_' + member.id;
    const lane = { id: 'lane_' + member.id, engine: member.engine, model: member.model, nativeId,
      project, accountConnectionId: 'local-native', spaceId: space.id, messages: [], rev: 1,
      parentSessionId: group.id, memberId: member.id, groupLane: { memberId: member.id, parentSessionId: group.id } };
    if (member.engine === 'antigravity') {
      lane.messages.push({ id: 'reply', engine: member.engine, model: member.model, role: 'agent', text: '验收完成', status: 'completed',
        usage: { cachedInputTokens: 640, cacheWriteInputTokens: 0 },
        contextUsage: { engine: member.engine, model: member.model, nativeSessionId: nativeId, accountConnectionId: 'local-native',
          project, usedTokens: 5000, capacityTokens: 10000, source: 'acp_usage_update' } });
    }
    group.groupLanes[member.id] = lane.id;
    sessions.push(lane);
  }
  const byId = Object.fromEntries(sessions.map(session => [session.id, session]));
  const connections = members.map(m => ({ id: m.engine, name: m.engine, enabled: true, found: true }));
  const replies = {
    health: { noModelCalls: true }, capabilities: { spaces: { supported: true } }, spaces: { spaces: [space] },
    state: { sessions: byId, spaces: { [space.id]: space }, settings: {}, projects: {}, tasks: {}, workflows: {},
      connections: Object.fromEntries(connections.map(c => [c.id, c])) },
    sessions: { sessions }, connections: { connections }, tasks: { tasks: [] }, workflows: { workflows: [] },
    harnesses: { harnesses: [] }, projects: { projects: [] }, prompts: { prompts: [] },
  };
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ reducedMotion: 'reduce', serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  let deliverSample;
  const nextSample = new Promise(resolve => { deliverSample = resolve; });
  let sentSample = false;
  await page.route('**/*', async route => {
    const { pathname, origin: requestedOrigin } = new URL(route.request().url());
    if (requestedOrigin !== origin) return route.abort();
    if (pathname.startsWith('/api/')) {
      if (pathname === '/api/sessions/' + group.id + '/events' && !sentSample) {
        sentSample = true;
        const session = await nextSample;
        return route.fulfill({ contentType: 'text/event-stream', body: 'event: child-session\ndata: ' + JSON.stringify({ session }) + '\n\n' });
      }
      if (route.request().resourceType() === 'eventsource') return route.fulfill({ status: 204 });
      const id = pathname.match(/^\/api\/sessions\/([\w-]+)$/)?.[1];
      return route.fulfill({ json: byId[id] || replies[pathname.slice(5)] || {} });
    }
    const asset = path.resolve(webRoot, pathname === '/' ? 'index.html' : pathname.slice(1));
    return asset.startsWith(webRoot + path.sep) && fs.existsSync(asset) && fs.statSync(asset).isFile()
      ? route.fulfill({ path: asset }) : route.abort();
  });
  await page.goto(origin + '/#/task/' + group.id);
  const target = page.locator('[data-cmp="target"]');
  const meter = page.locator('.cmp-context-meter');
  const card = page.getByRole('dialog', { name: '上下文与用量' });
  async function choose(label) {
    await target.click();
    await page.locator('.menu-item').getByText(label, { exact: true }).click();
  }
  await target.filter({ hasText: '全体成员' }).waitFor();
  await meter.hover();
  await card.getByText('成员上下文窗口').waitFor();
  const row = name => card.locator(':scope > .cm-row').filter({ hasText: name });
  assert.match(await row('统筹成员').innerText(), /尚无采样/);
  assert.match(await row('审查成员').innerText(), /50%/);
  await card.getByText('查看各成员缓存用量').click();
  const cacheRow = name => card.locator('details .cm-row').filter({ hasText: name });
  assert.match(await cacheRow('审查成员').innerText(), /读 640 \/ 写 0/);
  assert.match(await cacheRow('统筹成员').innerText(), /读 未报告 \/ 写 未报告/);
  const updated = structuredClone(byId.lane_reviewer);
  updated.rev++;
  updated.messages[0].contextUsage.usedTokens = 7500;
  deliverSample(updated);
  await row('审查成员').filter({ hasText: '75%' }).waitFor();

  await choose('审查成员');
  await meter.hover();
  await card.getByText(/75%/).first().waitFor();
  assert.doesNotMatch(await card.innerText(), /统筹成员/);
  await choose('统筹成员');
  await meter.hover();
  await card.getByText(/未知/).first().waitFor();
  assert.doesNotMatch(await card.innerText(), /75%|审查成员/);
  assert.deepEqual(errors, []);
});
