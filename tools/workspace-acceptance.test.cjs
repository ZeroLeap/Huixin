'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');
const { createRelay } = require('../app/lib/relay');
const { createAppServer } = require('../app/lib/http');

const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const options = { timeout: 60000, skip: !fs.existsSync(chrome) && 'Set MH_CHROME_PATH to an installed Chromium browser' };

async function fixture(t, width, { group = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-browser-workspace-'));
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  const relay = createRelay({
    dataDir: path.join(root, 'state'), libraryHome: root, noModelCalls: true,
    resolveEngines: () => [], integrationEnv: {}, skillRoots: [], mcpSources: [],
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    nativeHistory: { home: root, roots: { codex: [], pi: [], grok: [], claude: [], kimi: [], kimi2: [], dsh: [] } },
    sshOptions: { sshDir: path.join(root, '.ssh'), spawnProcess: () => { throw Error('unexpected SSH process'); } },
  });
  const session = relay.createSession({ project, engine: 'codex', title: 'Browser fixture' });
  const server = createAppServer({ relay, publicDir: path.resolve(__dirname, '../v05'), port: 0, noModelCalls: true });
  let browser;
  t.after(async () => {
    await browser?.close();
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await relay.close();
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('mh-browser-workspace-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ executablePath: chrome, headless: true,
    args: ['--disable-background-networking', '--no-first-run', '--no-default-browser-check'] });
  const context = await browser.newContext({ viewport: { width, height: 850 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
  const errors = [], ssh = [];
  const members = ['codex', 'antigravity'].map((engine, index) => ({
    id: 'member_' + engine, engine, name: index ? 'Antigravity' : 'Codex', executionMode: 'project',
  }));
  const space = { id: 'space_fixture', name: '合成群聊', mode: 'free', revision: 1, members, folders: [] };
  const connections = group ? members.map(({ engine, name }) => ({ id: engine, name, found: true, enabled: true })) : [];
  const lanes = group ? members.map(({ id, engine, name }) => ({
    id: 'lane_' + engine, memberId: id, title: name, engine, parentSessionId: session.id, spaceId: space.id,
    project, messages: [], rev: 1,
  })) : [];
  if (group) Object.assign(session, { spaceId: space.id, groupLanes: Object.fromEntries(lanes.map(l => [l.memberId, l.id])) });
  const sessions = [session, ...lanes];
  const responses = {
    state: { sessions: Object.fromEntries(sessions.map(s => [s.id, s])), projects: {}, settings: {}, tasks: {}, workflows: {},
      connections: Object.fromEntries(connections.map(c => [c.id, c])), spaces: group ? { [space.id]: space } : {} },
    capabilities: { spaces: { supported: group } }, spaces: { spaces: group ? [space] : [] },
    sessions: { sessions }, health: { noModelCalls: true }, prompts: { prompts: [] },
    connections: { connections }, harnesses: { harnesses: [] }, schedules: { schedules: [] },
    tasks: { tasks: [] }, workflows: { workflows: [] }, projects: { projects: [] },
  };
  await context.route('**/*', route => {
    const req = route.request(), url = new URL(req.url()), p = url.pathname;
    if (url.origin !== origin) { errors.push('external request: ' + url.origin); return route.abort(); }
    if (!p.startsWith('/api/')) return route.continue();
    if (group && (p === '/api/capability-catalog' || p === '/api/capability-catalog/prepare')) {
      const binding = req.method() === 'GET' ? Object.fromEntries(url.searchParams) : req.postDataJSON();
      return route.fulfill({ json: { ...binding, skills: [{ name: 'synthetic-linter', description: '语法检查' }], mcp: [] } });
    }
    if (p.startsWith('/api/ssh/')) ssh.push(req.method() + ' ' + p);
    if (p === '/api/ssh/discovery' || /^\/api\/(memory\/|system-prompts$)/.test(p)
        || p === '/api/sessions/' + session.id + '/ssh' || p.startsWith('/api/sessions/' + session.id + '/panel/pages')) return route.continue();
    if (p.startsWith('/api/ssh/') || p.includes('/panel/') || p.includes('/browser/action')) {
      errors.push('unexpected workspace request: ' + req.method() + ' ' + p);
      return route.fulfill({ status: 403, json: {} });
    }
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    return route.fulfill({ json: p === '/api/sessions/' + session.id ? session : responses[p.slice(5)] || {} });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  page.on('pageerror', err => errors.push(err.message));
  page.on('console', msg => {
    if (msg.type() === 'error') errors.push(msg.text() + ' ' + msg.location().url);
  });
  await page.goto(origin + '/#/ssh');
  await page.getByRole('button', { name: '连接主机', exact: true }).waitFor();
  assert.deepEqual(ssh, ['GET /api/ssh/discovery']);
  return { page, session, origin, errors };
}

async function newMarkdown(page, name, content, scope) {
  await page.locator('[data-mem="new"]').click();
  await page.locator('[role="dialog"] input[name="name"]').fill(name);
  await page.locator('[role="dialog"] [data-accept]').click();
  if (scope) await page.locator('[data-field="scope"]').selectOption(scope);
  await page.getByRole('textbox', { name: 'Markdown 正文' }).fill(content);
  await page.locator('[data-mem="save"]').click();
  await page.locator('.mem-tree [data-mem="open"]').filter({ hasText: name }).waitFor();
}

test('desktop rail opens idle SSH and saves real Markdown notes and scoped prompts across reloads', options, async t => {
  const { page, errors } = await fixture(t, 1440);
  await page.locator('#rail a[href="#/memory"]').click();
  await newMarkdown(page, 'Review.md', '检查桌面条目 [[API]]');
  await newMarkdown(page, 'API.md', '协议说明');
  await page.locator('[data-mem="links"]').click();
  await page.locator('.mem-links [data-value="Review.md"]').waitFor();
  await page.locator('[data-mem="graph"]').click();
  await page.getByRole('button', { name: '打开 Review.md', exact: true }).click();
  assert.equal(await page.locator('[data-field="content"]').inputValue(), '检查桌面条目 [[API]]');
  await page.locator('[data-mem="section"][data-value="prompts"]').click();
  await newMarkdown(page, 'Style.md', '采用简明句子。', 'global');
  await page.reload();
  await page.locator('[data-mem="open"][data-value="Review.md"]').click();
  assert.equal(await page.locator('[data-field="content"]').inputValue(), '检查桌面条目 [[API]]');
  await page.locator('[data-mem="section"][data-value="prompts"]').click();
  await page.locator('[data-mem="open"][data-value="Style.md"]').click();
  assert.equal(await page.locator('[data-field="scope"]').inputValue(), 'global');
  assert.equal(await page.locator('[data-field="content"]').inputValue(), '采用简明句子。');
  assert.deepEqual(errors, []);
});

test('390px rail navigation provides usable SSH and memory pages without horizontal overflow', options, async t => {
  const { page, errors } = await fixture(t, 390);
  const openNav = page.locator('[data-action="toggle-sidebar"]').first();
  await openNav.click();
  await page.locator('#rail a[href="#/memory"]').click();
  await page.getByRole('heading', { name: '记忆与知识库' }).waitFor();
  await newMarkdown(page, 'Mobile.md', '手机正文');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await openNav.click();
  await page.locator('#rail a[href="#/ssh"]').click();
  await page.getByRole('button', { name: '连接主机', exact: true }).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.deepEqual(errors, []);
});

test('task panel launcher opens a weekly template, saves an edit and shows it after reopening', options, async t => {
  const { page, origin, session, errors } = await fixture(t, 1440);
  await page.goto(origin + '/#/task/' + session.id);
  await page.locator('[data-action="th-panel"]').click();
  await page.locator('[data-action="pn-add"]').click();
  for (const card of ['side-new','changes','terminals','pages']) {
    assert.ok(await page.locator('[data-pw="' + card + '"]').isVisible(), card);
  }
  await page.locator('[data-pw="pages"]').click();
  await page.locator('[data-pw="create-page"][data-template="weekly"]').click();
  const content = page.locator('.pw-paper');
  await content.waitFor();
  assert.match(await content.inputValue(), /本周进展/);
  await page.locator('.pw-title').fill('Release Notes');
  await content.fill('确认模板保存回归');
  const [saved] = await Promise.all([
    page.waitForResponse(response => response.request().method() === 'PUT' && response.url().includes('/panel/pages/')),
    page.locator('[data-pw="save"]').click()
  ]);
  const savedPage = await saved.json();
  assert.equal(saved.status(), 200, JSON.stringify(savedPage));
  assert.equal(savedPage.title, 'Release Notes');
  await page.locator('.pw-status').filter({ hasText: '已保存' }).waitFor();
  await page.locator('[data-action="pn-add"]').click();
  await page.locator('[data-pw="pages"]').click();
  const listItem = page.locator('[data-pw="open-doc"]').filter({ hasText: 'Release Notes' });
  try { await listItem.click(); } catch (err) {
    throw Error(err.message + '\nPanel: ' + await page.locator('#panel-slot').innerText() + '\n' + errors.join('\n'));
  }
  assert.equal(await content.inputValue(), '确认模板保存回归');
  assert.deepEqual(errors, []);
});

test('unbound free group keeps its toolbar quiet and selects Antigravity for multiline /sw without counting members', options, async t => {
  const { page, session, origin, errors } = await fixture(t, 1440, { group: true });
  await page.goto(origin + '/#/task/' + session.id);
  const target = page.locator('[data-cmp="target"]');
  await target.filter({ hasText: '全体成员' }).waitFor();
  assert.equal(await page.locator('[data-cmp="ssh"]:visible').count(), 0);
  await page.waitForFunction(() => MH.model.children.size === 2 && MH.model.agents().some(a => a.id === 'antigravity'));
  const input = page.locator('textarea.cmp-input');
  const menu = page.getByRole('listbox', { name: '建议' });
  // First confirm this capability really belongs to the currently loaded catalog.
  await input.fill('/synthetic-linter');
  await menu.getByText('/synthetic-linter', { exact: true }).waitFor();
  await input.press('Escape');
  const draft = '保留这个已经输入的任务';
  await input.fill(draft + '\n/sw');
  const swarm = menu.getByText('/swarm · Antigravity', { exact: true });
  await swarm.waitFor();
  assert.equal(await menu.getByText('/synthetic-linter', { exact: true }).count(), 0);
  await swarm.click();
  assert.equal(await input.inputValue(), draft + '\n/swarm ');
  await target.filter({ hasText: 'Antigravity' }).waitFor();
  assert.equal(await page.locator('[data-cmp="groupcfg"]').count(), 0);
  assert.equal(await page.evaluate(id => MH.model.agentProjection(MH.model.session(id)).total, session.id), 0);
  assert.equal(await page.locator('[data-cmp="ssh"]:visible').count(), 0);
  await page.locator('#rail a[href="#/ssh"]').click();
  await page.getByRole('button', { name: '连接主机', exact: true }).waitFor();
  assert.deepEqual(errors, []);
});

test('unbound personal chat can open the SSH picker explicitly from the add menu', options, async t => {
  const { page, session, origin, errors } = await fixture(t, 1440);
  await page.goto(origin + '/#/task/' + session.id);
  const input = page.locator('textarea.cmp-input');
  await input.fill('保留选择主机前的草稿');
  assert.equal(await page.locator('[data-cmp="ssh"]:visible').count(), 0);
  await page.locator('[data-cmp="add"]').click();
  await page.getByRole('menuitem', { name: /SSH/ }).click();
  await page.getByRole('dialog').getByText('SSH 模式', { exact: true }).waitFor();
  assert.equal(await input.inputValue(), '保留选择主机前的草稿');
  assert.deepEqual(errors, []);
});
