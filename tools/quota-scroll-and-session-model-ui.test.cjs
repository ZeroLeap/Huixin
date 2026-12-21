'use strict';

// Real-Chrome Playwright E2E tests for:
// 1. Antigravity quota popover scroll preservation during loading & updated refresh.
// 2. Per-conversation member model isolation in team conversations (no global space mutation).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');

const chrome = process.env.HUIXIN_CHROME_PATH || process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const web = path.resolve(__dirname, '../v05');
const origin = 'http://127.0.0.1:48391';

function staticOrAbort(route, url) {
  const file = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
  return file.startsWith(web + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
}

test('Antigravity credential popover preserves bottom scroll position across quota refresh loading and updated states', {
  timeout: 30000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const session = {
    id: 's_quota',
    title: '额度滚动回归',
    project: 'C:/synthetic/proj',
    engine: 'antigravity',
    model: 'gemini-4-carbon-high',
    rev: 1,
    messages: [
      { id: 'u1', role: 'user', text: '测试', createdAt: '2026-12-18T10:00:00Z' },
      { id: 'a1', role: 'agent', engine: 'antigravity', text: '好的', status: 'done', createdAt: '2026-12-18T10:00:05Z' },
    ],
  };
  const harness = {
    id: 'antigravity',
    name: 'Antigravity',
    found: true,
    enabled: true,
    version: '1.6.0',
    loginCmd: 'agy',
    auth: { status: 'ok', detail: 'alice@example.com · 钥匙串 gemini:antigravity' },
  };
  const agyAccounts = [
    { id: 'acc_1', email: 'acc1@example.com', active: false, hasCli: true, hasOAuth: true, quota: { gemini: 80, claude: 100 } },
    { id: 'acc_2', email: 'alice@example.com', active: true, hasCli: true, hasOAuth: true, quota: { gemini: 65, claude: 100 } },
    { id: 'acc_3', email: 'acc3@example.com', active: false, hasCli: false, hasOAuth: true, tierLabel: 'Ultra', quota: { gemini: 100, claude: 100 } },
    { id: 'acc_4', email: 'acc4@example.com', active: false, hasCli: true, hasOAuth: true, quota: { gemini: 92, claude: 95 } },
    { id: 'acc_5', email: 'acc5@example.com', active: false, hasCli: true, hasOAuth: true, quota: { gemini: 50, claude: 88 } },
  ];
  const makeQuota = (pct) => ({
    accounts: [{
      engine: 'antigravity',
      source: 'oauth',
      available: true,
      email: 'alice@example.com',
      windows: [
        { id: 'agy:g1', name: 'Gemini Models', kind: 'weekly', usedPercent: 100 - pct, remainingPercent: pct, resetsIn: '4 天后重置' },
        { id: 'agy:g2', name: 'Gemini Models', kind: '5h', usedPercent: 39.4, remainingPercent: 60.6, resetsIn: '2 小时后重置' },
        { id: 'agy:c1', name: 'Claude Models', kind: 'weekly', usedPercent: 12, remainingPercent: 88, resetsIn: '5 天后重置' },
      ],
      fetchedAt: '2026-12-18T10:00:00Z',
    }],
    fetchedAt: '2026-12-18T10:00:00Z',
  });

  let releaseRefresh = null;
  let refreshStartedResolve = null;
  const refreshStarted = new Promise((r) => { refreshStartedResolve = r; });

  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1280, height: 680 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) return staticOrAbort(route, url);
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname === '/api/quota') {
      if (url.searchParams.get('refresh') === '1') {
        refreshStartedResolve();
        await new Promise((r) => { releaseRefresh = r; });
        return route.fulfill({ json: makeQuota(42) });
      }
      return route.fulfill({ json: makeQuota(50) });
    }
    if (url.pathname === '/api/antigravity/accounts') {
      return route.fulfill({ json: { accounts: agyAccounts, activeId: 'acc_2' } });
    }
    const map = {
      '/api/health': {},
      '/api/capabilities': { spaces: { supported: true } },
      '/api/spaces': { spaces: [] },
      '/api/harnesses': { harnesses: [harness] },
      '/api/connections': { connections: [{ id: 'antigravity', enabled: true, found: true, protocol: 'acp', capabilities: { executionModes: ['full', 'project'] } }] },
      '/api/sessions': { sessions: [session] },
      '/api/sessions/s_quota': session,
      '/api/tasks': { tasks: [] },
      '/api/workflows': { workflows: [] },
      '/api/state': {
        sessions: { s_quota: session },
        spaces: {},
        tasks: {},
        workflows: {},
        ui: {},
        settings: {},
        projects: {},
        connections: { antigravity: { id: 'antigravity', enabled: true, found: true, protocol: 'acp' } },
      },
    };
    return route.fulfill({ json: map[url.pathname] || {} });
  });

  await page.goto(origin + '/#/task/s_quota');
  const chip = page.locator('[data-action="th-agent-cred"][data-engine="antigravity"]').first();
  await chip.waitFor({ state: 'visible' });
  await chip.click();

  const pop = page.locator('.th-cred-pop');
  await pop.waitFor({ state: 'visible' });
  await page.waitForFunction(() => {
    const el = document.querySelector('.th-cred-pop');
    return el && el.textContent.includes('剩余 50%') && el.scrollHeight > el.clientHeight + 40;
  });

  // Scroll the credential popover all the way down to the quota section
  const before = await page.evaluate(() => {
    const el = document.querySelector('.th-cred-pop');
    el.scrollTop = el.scrollHeight - el.clientHeight;
    return { scrollTop: el.scrollTop, maxScroll: el.scrollHeight - el.clientHeight };
  });
  assert.ok(before.scrollTop >= 40, `expected overflowing popover, got scrollTop=${before.scrollTop}`);

  // Click quota refresh button at the bottom
  const refreshBtn = pop.locator('[data-cp="quota-refresh"]');
  await refreshBtn.click();
  await refreshStarted;

  // 1) During loading state, scrollTop must stay near the bottom (never jump to 0!)
  await page.waitForTimeout(50);
  const duringLoading = await page.evaluate(() => {
    const el = document.querySelector('.th-cred-pop');
    const btn = el.querySelector('[data-cp="quota-refresh"]');
    return {
      scrollTop: el.scrollTop,
      hasSpinner: Boolean(btn && btn.querySelector('.spinner')),
    };
  });
  assert.equal(duringLoading.hasSpinner, true, 'quota refresh button shows compact spinner while loading');
  assert.ok(
    duringLoading.scrollTop >= before.scrollTop - 32,
    `scroll jumped to top during loading: before=${before.scrollTop}, during=${duringLoading.scrollTop}`,
  );

  // 2) After refresh resolves with updated quota (42%), scrollTop STILL stays at the bottom!
  releaseRefresh();
  await page.waitForFunction(() => {
    const el = document.querySelector('.th-cred-pop');
    return el && el.textContent.includes('剩余 42%');
  });
  await page.waitForTimeout(50);
  const afterUpdated = await page.evaluate(() => {
    const el = document.querySelector('.th-cred-pop');
    return { scrollTop: el.scrollTop, maxScroll: el.scrollHeight - el.clientHeight };
  });
  assert.ok(
    afterUpdated.scrollTop >= before.scrollTop - 32,
    `scroll jumped to top after quota updated: before=${before.scrollTop}, after=${afterUpdated.scrollTop}`,
  );
  assert.deepEqual(errors, []);
});

test('switching a team member model inside one conversation isolates it from sibling conversations without patching space defaults', {
  timeout: 30000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const space = {
    id: 'sp_team',
    name: '示例开发小组',
    mode: 'free',
    revision: 3,
    folders: ['C:/synthetic/team'],
    members: [
      { id: 'm_agy', name: 'Antigravity', role: '前端', engine: 'antigravity', model: 'gemini-4-carbon-high', effort: null, executionMode: 'full' },
      { id: 'm_codex', name: 'Codex', role: '后端', engine: 'codex', model: 'gpt-5.4', effort: 'high', executionMode: 'full' },
    ],
  };
  const sessions = {
    convA: {
      id: 'convA',
      title: '老对话 A',
      spaceId: space.id,
      project: 'C:/synthetic/team',
      engine: 'antigravity',
      memberId: 'm_agy',
      groupTargetMode: 'single',
      model: 'gemini-4-carbon-high',
      memberModels: { m_agy: { model: 'gemini-4-carbon-high', effort: null } },
      rev: 2,
      messages: [
        { id: 'a_u1', role: 'user', text: '旧任务 A', createdAt: '2026-12-18T09:00:00Z' },
        { id: 'a_r1', role: 'agent', engine: 'antigravity', memberId: 'm_agy', text: '收到 A', status: 'done', createdAt: '2026-12-18T09:00:05Z' },
      ],
    },
    convB: {
      id: 'convB',
      title: '新对话 B',
      spaceId: space.id,
      project: 'C:/synthetic/team',
      engine: 'antigravity',
      memberId: 'm_agy',
      groupTargetMode: 'single',
      model: 'gemini-4-carbon-high',
      memberModels: { m_agy: { model: 'gemini-4-carbon-high', effort: null } },
      rev: 2,
      messages: [
        { id: 'b_u1', role: 'user', text: '任务 B', createdAt: '2026-12-18T09:10:00Z' },
        { id: 'b_r1', role: 'agent', engine: 'antigravity', memberId: 'm_agy', text: '收到 B', status: 'done', createdAt: '2026-12-18T09:10:05Z' },
      ],
    },
  };
  const agyModels = [
    { id: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
    { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5' },
    { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
  ];
  const spacePatches = [];
  const sessionPatches = [];

  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) return staticOrAbort(route, url);
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });

    if (req.method() === 'PATCH' && url.pathname.startsWith('/api/spaces/')) {
      spacePatches.push({ url: req.url(), body: req.postDataJSON() });
      return route.fulfill({ json: { space } });
    }
    if (req.method() === 'PATCH' && url.pathname.startsWith('/api/sessions/')) {
      const sid = url.pathname.slice('/api/sessions/'.length);
      const body = req.postDataJSON();
      sessionPatches.push({ sid, compact: url.searchParams.get('compact') === '1', body });
      const target = sessions[sid];
      if (target && body.memberModels) {
        target.memberModels = { ...(target.memberModels || {}), ...body.memberModels };
        target.rev = (target.rev || 0) + 1;
      }
      if (url.searchParams.get('compact') === '1') {
        return route.fulfill({
          json: {
            id: target.id,
            rev: target.rev,
            updatedAt: '2026-12-18T10:00:00Z',
            model: target.model ?? null,
            effort: target.effort ?? null,
            memberModels: target.memberModels || null,
            compact: true,
          },
        });
      }
      return route.fulfill({ json: target });
    }
    if (/^\/api\/engines\/[^/]+\/models(\/(discover|refresh))?$/.test(url.pathname)) {
      const eng = url.pathname.split('/')[3];
      return route.fulfill({
        json: {
          project: 'C:/synthetic/team',
          discovery: { status: 'ready' },
          models: eng === 'antigravity' ? agyModels : [{ id: 'gpt-5.4', name: 'GPT-5.4' }],
        },
      });
    }
    if (url.pathname === '/api/sessions/convA') return route.fulfill({ json: sessions.convA });
    if (url.pathname === '/api/sessions/convB') return route.fulfill({ json: sessions.convB });

    const map = {
      '/api/health': {},
      '/api/capabilities': { spaces: { supported: true } },
      '/api/spaces': { spaces: [space] },
      '/api/connections': {
        connections: [
          { id: 'antigravity', enabled: true, found: true, protocol: 'acp', capabilities: { executionModes: ['full', 'project'] } },
          { id: 'codex', enabled: true, found: true, protocol: 'codex', capabilities: { executionModes: ['full', 'project'] } },
        ],
      },
      '/api/sessions': { sessions: Object.values(sessions) },
      '/api/tasks': { tasks: [] },
      '/api/workflows': { workflows: [] },
      '/api/state': {
        sessions,
        spaces: { [space.id]: space },
        tasks: {},
        workflows: {},
        ui: {},
        settings: {},
        projects: {},
        connections: {
          antigravity: { id: 'antigravity', enabled: true, found: true, protocol: 'acp' },
          codex: { id: 'codex', enabled: true, found: true, protocol: 'codex' },
        },
      },
    };
    return route.fulfill({ json: map[url.pathname] || {} });
  });

  // 1. Open Conversation B and verify Antigravity initially uses Gemini 4 Carbon
  await page.goto(origin + '/#/task/convB');
  const modelPill = page.locator('.th-composer [data-cmp="model"]').first();
  await modelPill.waitFor({ state: 'visible' });
  await page.waitForFunction(() => {
    const el = document.querySelector('.th-composer [data-cmp="model"]');
    return el && /Carbon/i.test(el.textContent || '');
  });

  // 2. Switch Antigravity's model in Conversation B to Claude Opus 5.5
  await modelPill.click();
  const menuItem = page.locator('.menu:not(.is-leaving)').getByText('Claude Opus 5.5', { exact: true });
  await menuItem.waitFor({ state: 'visible' });
  await menuItem.click();

  await page.waitForFunction(() => {
    const el = document.querySelector('.th-composer [data-cmp="model"]');
    return el && /Claude Opus 5\.5/i.test(el.textContent || '');
  });
  await page.waitForTimeout(80);

  // Must patch ONLY session convB (compact=1), NEVER mutate global space defaults!
  assert.equal(spacePatches.length, 0, `must not patch global space defaults, got: ${JSON.stringify(spacePatches)}`);
  assert.equal(sessionPatches.length, 1);
  assert.equal(sessionPatches[0].sid, 'convB');
  assert.equal(sessionPatches[0].compact, true);
  assert.equal(sessionPatches[0].body.memberModels?.m_agy?.model, 'claude-opus-5-5-high');

  // 3. Switch to Codex and back to Antigravity inside Conversation B -> still Claude Opus 5.5!
  await page.locator('.th-composer [data-cmp="target"]').click();
  await page.locator('.menu:not(.is-leaving)').getByText('Codex', { exact: true }).first().click();
  await page.locator('.th-composer [data-cmp="target"]').click();
  await page.locator('.menu:not(.is-leaving)').getByText('Antigravity', { exact: true }).first().click();
  await page.waitForFunction(() => {
    const el = document.querySelector('.th-composer [data-cmp="model"]');
    return el && /Claude Opus 5\.5/i.test(el.textContent || '');
  });

  // 4. Navigate to sibling Conversation A -> Antigravity MUST still keep Gemini 4 Carbon!
  await page.evaluate(() => { location.hash = '#/task/convA'; });
  await page.waitForFunction(() => {
    const el = document.querySelector('.th-composer [data-cmp="model"]');
    return el && /Carbon/i.test(el.textContent || '');
  });

  // 5. Simulate a live team space update changing default to gemini-4-neon-high -> Conversation A STILL stays Gemini 4 Carbon!
  await page.evaluate(() => {
    const sp = MH.spaces.byId('sp_team');
    if (sp) {
      sp.members[0].model = 'gemini-4-neon-high';
      MH.emit('spaces');
    }
  });
  await page.waitForTimeout(60);
  const convAModelText = await page.locator('.th-composer [data-cmp="model"]').first().textContent();
  assert.match(convAModelText || '', /Carbon/i, `Conversation A was hijacked by global space update: ${convAModelText}`);

  // 6. Navigate back to Conversation B -> STILL Claude Opus 5.5!
  await page.evaluate(() => { location.hash = '#/task/convB'; });
  await page.waitForFunction(() => {
    const el = document.querySelector('.th-composer [data-cmp="model"]');
    return el && /Claude Opus 5\.5/i.test(el.textContent || '');
  });

  assert.equal(spacePatches.length, 0);
  assert.deepEqual(errors, []);
});
