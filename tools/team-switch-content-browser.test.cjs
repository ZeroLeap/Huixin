'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');

const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const origin = 'http://mh.invalid';
const web = path.resolve(__dirname, '../v05');

async function openTeam(page) {
  const engine = { id: 'codex', found: true, enabled: true, protocol: 'codex', capabilities: { executionModes: ['full'] } };
  const spaces = {}, sessions = {};
  for (const id of ['alpha', 'video', 'empty']) {
    const project = 'C:/synthetic/' + id;
    spaces[id] = { id, name: '团队-' + id, revision: 1, folders: [project], mode: 'free',
      members: ['a', 'b'].map(id => ({ id, name: id, model: 'synthetic', engine: 'codex' })) };
    if (id === 'empty') continue;
    const sid = 'group-' + id;
    sessions[sid] = { id: sid, title: '会话-' + id, spaceId: id, project, memberId: 'a', engine: 'codex',
      groupTargetMode: 'single', rev: 3, busy: id === 'video',
      messages: [{ role: 'user', id: 'u-' + id, text: '正文-' + id }] };
  }
  sessions['group-other'] = { ...sessions['group-video'], id: 'group-other', title: '会话-other', busy: false,
    updatedAt: '2026-12-01T10:00:00Z', messages: [{ role: 'user', id: 'u-other', text: '正文-other' }] };
  // The task list can identify a busy conversation before its body is hydrated.
  const summaries = { ...sessions, 'group-video': {
    ...sessions['group-video'], _summary: true, _messageCount: 1, messages: [],
  } };
  const replies = {
    capabilities: { spaces: { supported: true } }, spaces: { spaces: Object.values(spaces) },
    state: { sessions: summaries, spaces, tasks: {}, workflows: {}, ui: {}, settings: {}, projects: {}, connections: { codex: engine } },
    sessions: { sessions: Object.values(summaries) }, connections: { connections: [engine] },
    tasks: { tasks: [] }, workflows: { workflows: [] },
  };
  for (const [id, session] of Object.entries(sessions)) replies['sessions/' + id] = session;
  await page.route('**/*', route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (req.method() === 'PATCH' && url.pathname.startsWith('/api/sessions/')) {
      const id = url.pathname.slice('/api/sessions/'.length);
      const session = sessions[id];
      if (!session) return route.fulfill({ status: 404 });
      const patch = req.postDataJSON();
      Object.assign(session, patch, { rev: session.rev + 1 });
      return route.fulfill({ json: url.searchParams.has('compact') ? { id, compact: true, rev: session.rev, ...patch } : session });
    }
    if (url.pathname.startsWith('/api/')) return route.fulfill({ json: replies[url.pathname.slice(5)] || {} });
    const file = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return file.startsWith(web + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
  });
  await page.addInitScript(() => localStorage.setItem('mh-v05-prefs', JSON.stringify({ space: 'alpha' })));
  await page.goto(origin + '/#/task/group-alpha', { timeout: 30000 });
}

test('switching teams opens the selected conversation with its title and messages', {
  timeout: 60000, skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async t => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1920, height: 1050 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await openTeam(page);
  const team = id => page.locator('#sidebar [data-action="space-open"][data-id="' + id + '"]');
  async function verify(id, teamId = id) {
    await page.locator('#view').getByText('正文-' + id, { exact: true }).first().waitFor();
    assert.equal(new URL(page.url()).hash, '#/task/group-' + id);
    assert.equal(await page.locator('#view .th-title').textContent(), '会话-' + id);
    assert.equal(await team(teamId).getAttribute('aria-current'), 'true');
    assert.equal(await page.locator('#sidebar .sb-row[aria-current="page"][data-session]').getAttribute('data-session'), 'group-' + id);
    assert.deepEqual(errors, []);
  }
  async function verifyHome(id) {
    await page.locator('#view').getByText('团队-' + id + '，今天交给谁？').first().waitFor();
    assert.equal(new URL(page.url()).hash, '#/home');
    assert.equal(await team(id).getAttribute('aria-current'), 'true');
    assert.equal(await page.locator('#sidebar .sb-row[aria-current="page"][data-session]').count(), 0);
    assert.equal(await page.locator('#view .th-title').count(), 0);
    assert.deepEqual(errors, []);
  }
  await verify('alpha');
  const input = page.locator('#view .th-composer textarea').first();
  await input.fill('Alpha 未发送草稿');
  await team('video').click();
  await verify('video');
  assert.equal(await input.inputValue(), '');
  await page.locator('[data-action="tab-back"]').click();
  await verify('alpha');
  assert.equal(await input.inputValue(), 'Alpha 未发送草稿');
  await page.locator('[data-action="tab-forward"]').click();
  await verify('video');
  assert.equal(await input.inputValue(), '');
  await team('alpha').click();
  await verify('alpha');
  assert.equal(await input.inputValue(), 'Alpha 未发送草稿');
  await team('empty').click();
  await verifyHome('empty');
  await team('video').click();
  await verify('video');
  await page.locator('#sidebar [data-session="group-other"]').click();
  await verify('other', 'video');
  await team('alpha').click();
  await verify('alpha');
  await team('video').click();
  await verify('other', 'video');
  await page.locator('#sidebar .sb-new[data-action="new-task"]').click();
  await verifyHome('video');
});

test('switching back to a previously opened streaming team thread renders cached messages immediately without blank spinner or composer lockout', {
  timeout: 60000, skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async t => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1480, height: 900 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

  const engineAg = { id: 'antigravity', found: true, enabled: true, protocol: 'antigravity', capabilities: { executionModes: ['full'] } };
  const engineCx = { id: 'codex', found: true, enabled: true, protocol: 'codex', capabilities: { executionModes: ['full'] } };
  const spaces = {
    alpha: {
      id: 'alpha', name: '团队-Alpha', revision: 1, folders: ['C:/synthetic/alpha'], mode: 'free',
      members: [
        { id: 'm-cx', name: 'Codex', model: 'gpt-5', engine: 'codex' },
        { id: 'm-ag', name: 'Antigravity', model: 'gemini', engine: 'antigravity' },
      ],
    },
    beta: {
      id: 'beta', name: '团队-Beta', revision: 1, folders: ['C:/synthetic/beta'], mode: 'free',
      members: [
        { id: 'b-cx', name: 'Codex', model: 'gpt-5', engine: 'codex' },
        { id: 'b-ag', name: 'Antigravity', model: 'gemini', engine: 'antigravity' },
      ],
    },
  };
  const sessions = {
    'grp-alpha': {
      id: 'grp-alpha', title: '视频审核与优化', spaceId: 'alpha', project: 'C:/synthetic/alpha',
      memberId: 'm-ag', engine: 'antigravity', groupTargetMode: 'all', rev: 10, busy: true,
      groupLanes: { 'm-cx': 'lane-a-cx', 'm-ag': 'lane-a-ag' },
      messages: [
        { id: 'ua1', role: 'user', text: '看看最新视频有什么问题' },
        { id: 'aa1', role: 'agent', engine: 'antigravity', memberId: 'm-ag', laneSessionId: 'lane-a-ag', status: 'streaming', text: 'Alpha 初始已缓存正文' },
      ],
    },
    'lane-a-ag': {
      id: 'lane-a-ag', parentSessionId: 'grp-alpha', spaceId: 'alpha', project: 'C:/synthetic/alpha',
      memberId: 'm-ag', engine: 'antigravity', rev: 10, busy: true,
      groupLane: { parentSessionId: 'grp-alpha', memberId: 'm-ag' },
      messages: [{ id: 'la1', role: 'agent', engine: 'antigravity', status: 'streaming', text: 'lane cached' }],
    },
    'grp-beta': {
      id: 'grp-beta', title: '游戏美术优化', spaceId: 'beta', project: 'C:/synthetic/beta',
      memberId: 'b-ag', engine: 'antigravity', groupTargetMode: 'all', rev: 5, busy: true,
      groupLanes: { 'b-ag': 'lane-b-ag' },
      messages: [
        { id: 'ub1', role: 'user', text: '优化地形场景' },
        { id: 'ab1', role: 'agent', engine: 'antigravity', memberId: 'b-ag', laneSessionId: 'lane-b-ag', status: 'streaming', text: 'Beta 初始已缓存正文' },
      ],
    },
  };
  let holdAlphaFetch = null;
  let releaseAlphaFetch = null;
  const lightPayload = () => ({
    sessions: Object.values(sessions).map(s => ({ id: s.id, rev: s.rev, updatedAt: s.updatedAt || '2026-12-15T06:00:00Z', parentSessionId: s.parentSessionId || null, light: true })),
    summaries: Object.values(sessions).map(({ messages, groupLanes, ...rest }) => {
      const last = [...messages].reverse().find(m => m.role === 'agent');
      return {
        ...rest, _summary: true, messages: [], _messageCount: messages.length, _hasDraft: false,
        _lastAgent: last ? { id: last.id, role: 'agent', status: last.status, engine: last.engine, text: '' } : null,
        _pending: { approvals: 0, inputs: 0, blockingInputs: 0, interactions: 0, blockingInteractions: 0 },
      };
    }),
  });
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname.startsWith('/api/')) {
      const sub = url.pathname.slice(5);
      if (sub === 'capabilities') return route.fulfill({ json: { spaces: { supported: true } } });
      if (sub === 'spaces') return route.fulfill({ json: { spaces: Object.values(spaces) } });
      if (sub === 'state') return route.fulfill({ json: { sessions, spaces, tasks: {}, workflows: {}, ui: {}, settings: {}, projects: {}, connections: { antigravity: engineAg, codex: engineCx } } });
      if (sub === 'sessions') return route.fulfill({ json: lightPayload() });
      if (sub === 'connections') return route.fulfill({ json: { connections: [engineAg, engineCx] } });
      if (sub === 'tasks') return route.fulfill({ json: { tasks: [] } });
      if (sub === 'workflows') return route.fulfill({ json: { workflows: [] } });
      if (sub === 'sessions/grp-alpha' && holdAlphaFetch) await holdAlphaFetch;
      const m = /^sessions\/([^/]+)$/.exec(sub);
      if (m && sessions[m[1]]) return route.fulfill({ json: sessions[m[1]] });
      return route.fulfill({ json: {} });
    }
    const file = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return file.startsWith(web + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
  });
  await page.addInitScript(() => localStorage.setItem('mh-v05-prefs', JSON.stringify({ space: 'alpha' })));
  await page.goto(origin + '/#/task/grp-alpha', { timeout: 30000 });
  await page.locator('#view').getByText('Alpha 初始已缓存正文').waitFor();

  // Switch to Beta
  await page.locator('#sidebar [data-action="space-open"][data-id="beta"]').click();
  await page.locator('#view').getByText('Beta 初始已缓存正文').waitFor();

  // While user is in Beta, Alpha keeps streaming in the background and directory polls tick multiple times.
  sessions['grp-alpha'].rev = 14;
  sessions['grp-alpha'].messages[1].text = 'Alpha 后台流式新增进展';
  sessions['lane-a-ag'].rev = 14;
  await page.evaluate(async () => { await MH.model.refreshSessions(); await MH.model.refreshSessions(); });

  // Hold the upcoming background refresh of Alpha so we verify the 0ms instant state BEFORE network returns!
  holdAlphaFetch = new Promise(resolve => { releaseAlphaFetch = resolve; });
  await page.locator('#sidebar [data-action="space-open"][data-id="alpha"]').click();

  // Must render cached messages and real composer IMMEDIATELY (zero blank spinner, zero "正在加载对话").
  await page.locator('#view').getByText('Alpha 初始已缓存正文').waitFor();
  assert.equal(await page.locator('#view .th-empty[data-summary="1"]').count(), 0, 'must never show summary loading spinner when switching back');
  assert.equal(await page.locator('#view .cmp.is-hydrating').count(), 0, 'composer must stay interactive, never locked on 正在加载对话');
  assert.equal(await page.locator('#view .th-composer textarea').count(), 1);

  // Release background refresh and confirm live text silently catches up.
  releaseAlphaFetch();
  holdAlphaFetch = null;
  await page.locator('#view').getByText('Alpha 后台流式新增进展').waitFor();
  assert.deepEqual(errors, []);
});
