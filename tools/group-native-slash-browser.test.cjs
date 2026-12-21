'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');

const webRoot = path.resolve(__dirname, '../v05');
const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

test('free chat scopes slash commands and private resources to the selected member, including two Codex members', {
  timeout: 45000, skip: !fs.existsSync(chrome) && 'Set MH_CHROME_PATH to Chrome',
}, async t => {
  const project = 'C:/synthetic/group-slash';
  const space = { id: 'space_slash', name: '协作测试', mode: 'free', revision: 1, folders: [], members: [
    { id: 'design', name: '设计成员', engine: 'antigravity' },
    { id: 'backend', name: '后端成员', engine: 'codex' },
    { id: 'review', name: '评审成员', engine: 'codex' },
  ] };
  const group = { id: 'g_slash', project, title: '成员能力测试', spaceId: space.id, engine: 'antigravity', rev: 1, messages: [], groupLanes: {} };
  const sessions = { [group.id]: group };
  for (const member of space.members) {
    const id = 'lane_' + member.id;
    group.groupLanes[member.id] = id;
    sessions[id] = { id, project, rev: 1, engine: member.engine, executionMode: 'read-only', memberId: member.id,
      spaceId: space.id, nativeId: 'thread_' + member.id, nativeIds: { [member.engine]: 'thread_' + member.id },
      parentSessionId: group.id, groupLane: { memberId: member.id, parentSessionId: group.id }, messages: [] };
  }
  const connections = ['codex', 'antigravity'].map(id => ({ id, name: id, enabled: true, found: true,
    protocol: id === 'codex' ? 'codex' : 'acp', capabilities: { skills: true, mcp: true } }));
  const replies = {
    health: { noModelCalls: false }, capabilities: { spaces: { supported: true } }, spaces: { spaces: [space] },
    state: { sessions, spaces: { [space.id]: space }, settings: {}, projects: {}, tasks: {}, workflows: {},
      connections: Object.fromEntries(connections.map(c => [c.id, c])) },
    sessions: { sessions: Object.values(sessions) }, connections: { connections }, tasks: { tasks: [] }, workflows: { workflows: [] },
    harnesses: { harnesses: [] }, projects: { projects: [] }, prompts: { prompts: [] }, 'resource-profiles': { roles: [], prompts: [] },
  };
  const origin = 'http://127.0.0.1:41073';
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  t.diagnostic('Chromium ' + browser.version());
  const page = await browser.newPage({ serviceWorkers: 'block', reducedMotion: 'reduce' });
  page.setDefaultTimeout(6000);
  const errors = [], posts = [];
  let holdBackendDirectory;
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url()), key = url.pathname;
    if (url.origin !== origin) return route.abort();
    if (!key.startsWith('/api/')) {
      const file = path.resolve(webRoot, '.' + (key === '/' ? '/index.html' : key));
      return file.startsWith(webRoot + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()
        ? route.fulfill({ path: file }) : route.fulfill({ status: 404 });
    }
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    const params = req.method() === 'GET' ? Object.fromEntries(url.searchParams) : req.postDataJSON() || {};
    const lane = sessions[params.sessionId], owner = lane?.memberId;
    if (req.method() === 'POST') posts.push({ key, params });
    if (key.startsWith('/api/capability-catalog')) {
      const shared = { name: 'shared-kit', displayName: 'shared-kit', available: true };
      const privateRow = name => ({ name: 'mhcap_native_' + owner + '_' + name, displayName: owner + '-' + name,
        sessionOnly: true, runtimeSource: true, available: true, sourceLabel: '当前成员会话' });
      const hasPrivate = owner && lane.engine === 'codex';
      return route.fulfill({ json: { project, engine: params.engine, status: 'ready', skills: [shared,
        { name: 'index', displayName: 'index', available: true, description: 'Use when the main goal is design' },
        ...(hasPrivate ? [privateRow('skill')] : [])],
        mcp: hasPrivate ? [{ ...privateRow('server'), tools: [owner + '-read'], toolChoices: [privateRow('read')] }] : [] } });
    }
    if (key === '/api/commands') {
      if (owner === 'backend' && holdBackendDirectory) await holdBackendDirectory;
      return route.fulfill({ json: { engine: params.engine, sessionId: params.sessionId || null,
        identity: owner + '-commands', binding: owner ? { nativeSessionId: lane.nativeId, project } : null,
        commands: owner && lane.engine === 'codex' ? [{ name: 'goal', kind: 'native', nativeRpc: true, supported: true, enabled: true,
          description: '查看或设置目标 · ' + owner, argumentHint: '[目标]', draftArgument: 'objective' },
          { name: 'compact', kind: 'native', supported: true, enabled: true }]
          : owner && lane.engine === 'antigravity' ? ['boost', 'goal'].map(name => ({
            name, kind: 'native', advertised: true, supported: true, enabled: true, argumentHint: 'task'
          })) : [] } });
    }
    if (req.method() === 'POST' && key.endsWith('/commands')) return route.fulfill({ json: { command: { name: params.command, status: 'completed' } } });
    return route.fulfill({ json: sessions[key.match(/^\/api\/sessions\/([\w-]+)$/)?.[1]] || replies[key.slice(5)] || {} });
  });
  await page.goto(origin + '/#/task/' + group.id);
  const target = page.locator('[data-cmp="target"]'), input = page.locator('.th-composer textarea').first();
  const menu = page.locator('.menu:not(.is-leaving)');
  async function choose(label) {
    await input.fill('');
    await target.click();
    await menu.locator('.menu-item').getByText(label, { exact: true }).click();
  }
  const titles = () => menu.locator('.mi-title').allTextContents();
  await target.filter({ hasText: '全体成员' }).waitFor();
  await input.fill('/shared-kit');
  await menu.getByText('/shared-kit', { exact: true }).waitFor();
  await input.fill('保留草稿\n/goal');
  await menu.getByText(/没有匹配/).waitFor();
  assert.deepEqual(await titles(), []);

  // Selecting a recipient while writing a trailing command refreshes suggestions
  // for that recipient without editing the draft or dispatching the command.
  await target.click();
  await menu.getByText('后端成员', { exact: true }).click();
  await menu.getByText('/goal', { exact: true }).waitFor({ timeout: 5000 });
  assert.equal(await input.inputValue(), '保留草稿\n/goal');
  assert.ok(await input.evaluate(el => document.activeElement === el && el.selectionStart === el.value.length && el.selectionEnd === el.value.length));
  assert.equal(posts.some(p => p.key.endsWith('/commands') || p.key.endsWith('/send')), false);
  await input.fill('普通草稿');
  await target.click();
  const reviewer = menu.locator('.menu-item').filter({ hasText: '评审成员' });
  await reviewer.focus();
  await page.keyboard.press('Enter');
  await target.filter({ hasText: '评审成员' }).waitFor();
  assert.ok(await target.evaluate(el => document.activeElement === el));
  assert.equal(await menu.count(), 0);
  assert.equal(await input.inputValue(), '普通草稿');
  await input.fill('普通草稿\n/goal');
  await input.press('Control+Home');
  await target.click();
  await menu.getByText('后端成员', { exact: true }).click();
  assert.ok(await target.evaluate(el => document.activeElement === el));
  assert.equal(await menu.count(), 0);

  await choose('设计成员');
  for (const name of ['boost', 'goal']) {
    await input.fill('交付任务\n/' + name);
    const item = menu.locator('.menu-item').filter({ hasText: '/' + name });
    await item.waitFor();
    assert.notEqual(await item.getAttribute('aria-disabled'), 'true');
    await item.click();
    assert.equal(await input.inputValue(), '交付任务\n/' + name + ' ');
  }
  for (const [name, owner, other] of [['后端成员', 'backend', 'review'], ['评审成员', 'review', 'backend']]) {
    await choose(name);
    await input.fill('/' + owner);
    await menu.getByText('/' + owner + '-skill', { exact: true }).waitFor();
    assert.ok((await titles()).includes('/' + owner + '-read'));
    await input.fill('/' + other + '-skill');
    await menu.getByText(/没有匹配/).waitFor();
    const text = '第一段\n\t第二段';
    // Mid-line and line-2+ /goal insert strictly in-place without relocating line 1.
    await input.fill('文档中提到 /goal');
    const inlineGoal = menu.locator('.menu-item').filter({ hasText: '/goal' });
    assert.notEqual(await inlineGoal.getAttribute('aria-disabled'), 'true');
    await inlineGoal.click();
    assert.equal(await input.inputValue(), '文档中提到 /goal ');
    await input.fill(text + '\n/goal');
    const beforeSelection = posts.filter(p => p.key.endsWith('/commands')).length;
    await menu.getByText('/goal', { exact: true }).click();
    assert.equal(await input.inputValue(), text + '\n/goal ');
    assert.equal(posts.filter(p => p.key.endsWith('/commands')).length, beforeSelection);
    // Line-1 leading /goal preserves native command RPC execution with optional multiline argument.
    await input.fill('/goal');
    await menu.getByText('/goal', { exact: true }).click();
    assert.equal(await input.inputValue(), '/goal ');
    if (owner === 'review') await input.fill('/goal ' + text);
    assert.equal(posts.filter(p => p.key.endsWith('/commands')).length, beforeSelection);
    await page.locator('[data-cmp="send"]').click();
    await page.waitForFunction(() => document.querySelector('.th-composer textarea')?.value === '');
    const calls = posts.filter(p => p.key.endsWith('/commands'));
    assert.equal(calls.at(-1)?.key, '/api/sessions/lane_' + owner + '/commands');
    assert.equal(calls.at(-1).params.expectedBinding.nativeSessionId, 'thread_' + owner);
    assert.equal(calls.at(-1).params.command, 'goal');
    assert.equal(calls.at(-1).params.argument, owner === 'review' ? text : undefined);
  }
  await choose('全体成员（自由群聊）');
  await input.fill('/review-read');
  await menu.getByText(/没有匹配/).waitFor();

  // A previous member's slower directory response must not overwrite the new
  // selection, even when the two recipients run the same engine and model.
  let release;
  holdBackendDirectory = new Promise(resolve => { release = resolve; });
  const isHeld = request => {
    const url = new URL(request.url());
    return url.pathname === '/api/commands' && url.searchParams.get('sessionId') === 'lane_backend';
  };
  try {
    await Promise.all([page.waitForRequest(isHeld), choose('后端成员')]);
    await input.fill('/co');
    const compact = menu.locator('.menu-item').filter({ has: page.getByText('/compact', { exact: true }) });
    await compact.getByText('读取中', { exact: true }).waitFor();
    assert.equal((await titles())[0], '/compact');
    assert.doesNotMatch(await compact.innerText(), /不可用/);
    await input.fill('/context');
    assert.equal((await titles())[0], '/status');
    await choose('评审成员');
    await input.fill('/goal');
    await menu.getByText(/查看或设置目标 · review/).waitFor();
    const returned = page.waitForResponse(response => isHeld(response.request()));
    release();
    await (await returned).finished();
    await input.fill('/goa');
    await menu.getByText(/查看或设置目标 · review/).waitFor();
    assert.doesNotMatch(await menu.innerText(), /查看或设置目标 · backend/);
  } finally {
    release();
  }
  assert.equal(posts.filter(p => p.key.endsWith('/commands')).length, 2);
  assert.equal(posts.some(p => p.key.endsWith('/send')), false);
  assert.deepEqual(errors, []);
});
