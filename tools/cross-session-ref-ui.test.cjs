'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { chromium } = require('./node_modules/playwright-core');

const ROOT = path.resolve(__dirname, '..');
const WEB = path.join(ROOT, 'v05');
const XREF_JS = fs.readFileSync(path.join(WEB, 'js', 'cross-session-ref.js'), 'utf8');
const XREF_CSS = fs.readFileSync(path.join(WEB, 'css', 'cross-session-ref.css'), 'utf8');

const CHROME = [
  process.env.MH_CHROME_PATH,
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => p && fs.existsSync(p));
const browserOpts = { timeout: 60000, skip: !CHROME && 'Chrome unavailable' };

function createCrossRefVm({ sessions = [], spaces = [] } = {}) {
  const MH = {
    esc: (s) => String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    icon: (name, cls) => `<svg class="ic ${cls || ''}" data-ic="${name}"></svg>`,
    engineName: (id) => ({ codex: 'Codex', grok: 'Grok', claude: 'Claude Code', pi: 'Pi' }[id] || id),
    model: {
      sessions,
      session: (id) => sessions.find((s) => s && s.id === id) || null,
      projectLabel: (p) => String(p || '').replace(/\\/g, '/').split('/').filter(Boolean).pop() || '',
    },
    spaces: {
      list: () => spaces,
      byId: (id) => spaces.find((sp) => sp && sp.id === id) || null,
    },
  };
  const sandbox = { window: { MH }, MH, console };
  vm.runInNewContext(XREF_JS, sandbox);
  return MH.crossSessionRef;
}

test('unit: crossSessionRef extracts pasted IDs & URLs, ignores code identifiers, formats submission prefix idempotently, and renders clean emoji-free pills', () => {
  const sessions = [
    { id: 's_m8x3k2_a1b2c3', title: '后端鉴权接口设计', engine: 'grok', project: 'D:/Work/backend', updatedAt: '2026-12-20T10:00:00.000Z' },
    { id: 's_current_111111', title: '当前前端会话', engine: 'codex', project: 'D:/Work/frontend', updatedAt: '2026-12-20T11:00:00.000Z' },
    { id: 's_deleted_000000', title: '已删会话', engine: 'codex', project: 'D:/Work/old', deletedAt: '2026-12-20T09:00:00.000Z' },
  ];
  const spaces = [
    { id: 'sp_m8x3k2_d4e5f6a7', name: '全栈架构组', primaryFolder: 'D:/Work/backend', members: [{ id: 'm1', name: '架构师' }, { id: 'm2', name: '实现手' }], updatedAt: '2026-12-20T12:00:00.000Z' },
  ];
  const xref = createCrossRefVm({ sessions, spaces });

  // Extracts URL, bare ID, team ID, and excludes current session
  const pasted = '请对比 http://127.0.0.1:4321/#/task/s_m8x3k2_a1b2c3 和 sp_m8x3k2_d4e5f6a7 以及自身 s_current_111111';
  const refs = xref.extractRefsFromText(pasted, { excludeSessionId: 's_current_111111' });
  assert.equal(refs.length, 2);
  assert.equal(refs[0].id, 's_m8x3k2_a1b2c3');
  assert.equal(refs[0].kind, 'session');
  assert.equal(refs[0].title, '后端鉴权接口设计');
  assert.equal(refs[1].id, 'sp_m8x3k2_d4e5f6a7');
  assert.equal(refs[1].kind, 'team');
  assert.equal(refs[1].title, '全栈架构组');

  // Does not false-trigger on C/JS identifiers like s_addr or s_len
  assert.equal(xref.extractRefsFromText('struct sockaddr_in { int s_addr; size_t s_len; };').length, 0);

  // Candidate listing excludes current & deleted
  const cand = xref.listCandidates({ currentSessionId: 's_current_111111', query: '' });
  assert.equal(cand.teams.length, 1);
  assert.equal(cand.sessions.length, 1);
  assert.equal(cand.sessions[0].id, 's_m8x3k2_a1b2c3');

  // Formatted submission prefix is unambiguous and idempotent
  const submitted = xref.applySubmissionPrefix('请按对方规范实现前端拦截器', refs);
  assert.match(submitted, /^\[跨会话引用 · 可调用 huixin_session_read 查看\] 会话「后端鉴权接口设计」\(ID: s_m8x3k2_a1b2c3\)/);
  assert.match(submitted, /\[跨会话引用 · 可调用 huixin_session_read 查看\] 团队「全栈架构组」\(ID: sp_m8x3k2_d4e5f6a7\)/);
  assert.ok(submitted.endsWith('\n\n请按对方规范实现前端拦截器'));
  assert.equal(xref.applySubmissionPrefix(submitted, refs), submitted, 'must not double-prepend on retry');

  // Pill HTML contains title, monospace id, remove button, and zero emoji
  const pillHtml = xref.renderPillHtml(refs[0], { sending: false });
  assert.match(pillHtml, /data-cross-ref="s_m8x3k2_a1b2c3"/);
  assert.match(pillHtml, /data-cmp="un-cross-ref"/);
  assert.match(pillHtml, /后端鉴权接口设计/);
  assert.match(pillHtml, /<code class="cmp-xref-id">/);

  // splitPrefix & renderMessageChipsHtml convert sent boilerplate prefix into clean inline chips
  const split = xref.splitPrefix(submitted);
  assert.equal(split.refs.length, 2);
  assert.equal(split.refs[0].kind, 'session');
  assert.equal(split.refs[0].id, 's_m8x3k2_a1b2c3');
  assert.equal(split.refs[1].kind, 'team');
  assert.equal(split.refs[1].id, 'sp_m8x3k2_d4e5f6a7');
  assert.equal(split.body, '请按对方规范实现前端拦截器');
  const chipHtml = xref.renderMessageChipsHtml(split.refs);
  assert.match(chipHtml, /data-um-xref="s_m8x3k2_a1b2c3"/);
  assert.match(chipHtml, /data-um-xref="sp_m8x3k2_d4e5f6a7"/);
  assert.equal(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(chipHtml), false, 'no emoji in message chip html');
  const plainSplit = xref.splitPrefix('普通消息没有任何前缀');
  assert.equal(plainSplit.refs.length, 0);
  assert.equal(plainSplit.body, '普通消息没有任何前缀');
});

test('visual guardrails: cross-session-ref assets contain zero emoji, zero neon/blue-purple gradients, and honor reduced motion', () => {
  const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
  assert.equal(emojiRe.test(XREF_JS), false, 'cross-session-ref.js must not contain emoji');
  assert.equal(emojiRe.test(XREF_CSS), false, 'cross-session-ref.css must not contain emoji');
  assert.equal(/linear-gradient|radial-gradient|conic-gradient|neon|blur\(\d+px\)/i.test(XREF_CSS), false, 'no cheap gradients or glow blur');
  assert.match(XREF_CSS, /prefers-reduced-motion:\s*reduce/);
  assert.match(XREF_CSS, /data-motion="reduced"/);
});

async function createComposerE2E(t, { theme = 'dark' } = {}) {
  const browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--disable-background-networking', '--no-first-run', '--no-default-browser-check'],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
    viewport: { width: 1280, height: 800 },
  });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.setDefaultTimeout(10000);

  const origin = 'http://127.0.0.1:48337';
  const project = 'D:/Synthetic/CrossRefDemo';
  const currentSession = {
    id: 's_cur_a1b2c3',
    project,
    title: '前端登录重构',
    engine: 'codex',
    model: 'gpt-5',
    effort: 'high',
    executionMode: 'project',
    nativeId: 'native_cur',
    nativeIds: { codex: 'native_cur' },
    rev: 1,
    updatedAt: '2026-12-20T12:00:00.000Z',
    lastActivityAt: '2026-12-20T12:00:00.000Z',
    messages: [
      { id: 'm1', role: 'user', text: '[跨会话引用 · 可调用 huixin_session_read 查看] 会话「后端鉴权错误码规范」(ID: s_peer_d4e5f6)\n\n准备开始重构前端鉴权并核对错误码' },
      { id: 'm2', role: 'agent', status: 'completed', engine: 'codex', text: '好的，已读取后端鉴权错误码规范。' },
    ],
  };
  const peerSession = {
    id: 's_peer_d4e5f6',
    project: 'D:/Synthetic/BackendApi',
    title: '后端鉴权错误码规范',
    engine: 'grok',
    executionMode: 'project',
    rev: 2,
    updatedAt: '2026-12-20T11:30:00.000Z',
    lastActivityAt: '2026-12-20T11:30:00.000Z',
    messages: [],
  };
  const teamSpace = {
    id: 'sp_team_112233',
    name: '全栈协作组',
    color: '#5B63B7',
    mode: 'free',
    folders: [project],
    primaryFolder: project,
    allowedModels: [],
    members: [
      { id: 'm_arch01', name: '架构师', role: '设计', engine: 'codex', executionMode: 'project', color: '#2D9676', shape: 'circle', brief: '' },
    ],
    revision: 1,
    order: 0,
    createdAt: '2026-12-20T10:00:00.000Z',
    updatedAt: '2026-12-20T11:45:00.000Z',
  };
  const connections = [
    {
      id: 'codex',
      name: 'Codex',
      enabled: true,
      found: true,
      available: true,
      protocol: 'codex',
      models: ['gpt-5'],
      capabilities: { skills: true, mcp: true, executionModes: ['read-only', 'project', 'full'] },
    },
  ];
  const submittedMessages = [];

  await page.addInitScript((th) => {
    try {
      localStorage.setItem('mh-v05-prefs', JSON.stringify({ theme: th, surface: 'cupertino', accent: 'ember', sidebar: 'open' }));
    } catch (_) {}
  }, theme);

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) {
      const file = path.resolve(WEB, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
      return file.startsWith(WEB + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()
        ? route.fulfill({ path: file })
        : route.fulfill({ status: 404 });
    }
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    const key = url.pathname.slice(5);
    const body = req.method() === 'POST' || req.method() === 'PATCH' ? (req.postDataJSON() || {}) : {};
    if (key === 'capabilities') {
      return route.fulfill({ json: { spaces: { supported: true, enforced: [] }, nativeCommands: { supported: false } } });
    }
    if (key === 'state') {
      return route.fulfill({
        json: {
          sessions: { [currentSession.id]: currentSession, [peerSession.id]: peerSession },
          spaces: { [teamSpace.id]: teamSpace },
          tasks: {},
          workflows: {},
          ui: {},
          settings: { defaultEngine: 'codex', defaultProject: project, defaultExecutionMode: 'project' },
          projects: { p1: { id: 'p1', path: project, label: 'CrossRefDemo' } },
          connections: { codex: connections[0] },
          engines: connections,
          modelCatalogs: [
            {
              engineId: 'codex',
              project,
              catalogScope: 'engine',
              status: 'ready',
              currentModel: 'gpt-5',
              models: [{ id: 'gpt-5', name: 'GPT-5', supportedEfforts: ['low', 'medium', 'high'] }],
            },
          ],
          prompts: [],
        },
      });
    }
    if (key === 'sessions') return route.fulfill({ json: { sessions: [currentSession, peerSession] } });
    if (key === `sessions/${currentSession.id}` && req.method() === 'GET') return route.fulfill({ json: currentSession });
    if (key === `sessions/${currentSession.id}` && req.method() === 'PATCH') return route.fulfill({ json: { ...currentSession, ...body } });
    if (key === `sessions/${currentSession.id}/tasks` && req.method() === 'POST') {
      submittedMessages.push(body);
      return route.fulfill({
        status: 202,
        json: { task: { id: 't_sent_1', sessionId: currentSession.id, status: 'queued', input: { text: body.text } } },
      });
    }
    if (key === 'spaces') return route.fulfill({ json: { spaces: [teamSpace] } });
    if (key === 'connections') return route.fulfill({ json: { connections } });
    if (key === 'engines') return route.fulfill({ json: { engines: connections } });
    if (key === 'projects') return route.fulfill({ json: { projects: [{ id: 'p1', path: project, label: 'CrossRefDemo' }] } });
    if (key === 'engines/codex/models' || key === 'models') {
      return route.fulfill({
        json: { engine: 'codex', status: 'ready', currentModel: 'gpt-5', models: [{ id: 'gpt-5', name: 'GPT-5', supportedEfforts: ['low', 'medium', 'high'] }] },
      });
    }
    if (key === 'tasks') return route.fulfill({ json: { tasks: [] } });
    if (key === 'workflows') return route.fulfill({ json: { workflows: [] } });
    if (key === 'prompts') return route.fulfill({ json: { prompts: [] } });
    if (key === 'schedules') return route.fulfill({ json: { schedules: [] } });
    if (key === 'capability-catalog' || key === 'capability-catalog/prepare') {
      return route.fulfill({ json: { engine: 'codex', project, status: 'ready', skills: [], mcp: [] } });
    }
    if (key === 'commands') return route.fulfill({ json: { engine: 'codex', sessionId: currentSession.id, commands: [] } });
    return route.fulfill({ json: {} });
  });

  await page.goto(`${origin}/#/task/${currentSession.id}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.cmp-input', { state: 'visible' });
  await page.waitForFunction(() => Boolean(window.MH && window.MH.crossSessionRef && window.MH.spaces && window.MH.spaces.list().length === 1));
  return { page, errors, submittedMessages, currentSession, peerSession, teamSpace };
}

for (const theme of ['dark', 'light']) {
  test(`Chrome E2E (${theme}): paste URL pill attach & remove, @ref: picker selection, and formatted cross-session submission`, browserOpts, async (t) => {
    const { page, errors, submittedMessages, peerSession, teamSpace } = await createComposerE2E(t, { theme });

    // 0. Sent user message renders cross-session prefix as clean inline chip instead of raw bracket boilerplate
    const sentChip = page.locator('.um[data-mid="m1"] .um-xref-chip[data-um-xref="s_peer_d4e5f6"]');
    await sentChip.waitFor({ state: 'visible' });
    assert.match(await sentChip.textContent(), /后端鉴权错误码规范/);
    const sentBubbleText = await page.locator('.um[data-mid="m1"] .um-bubble').textContent();
    assert.equal(sentBubbleText.includes('[跨会话引用'), false, 'raw prefix boilerplate must not appear in user bubble');
    assert.match(sentBubbleText, /准备开始重构前端鉴权并核对错误码/);

    // 1. Paste a local #/task/<id> URL into composer -> pill appears, toast is non-error/coalesced, textarea text stays intact
    const pastedText = `请对齐 http://127.0.0.1:48337/#/task/${peerSession.id} 的鉴权错误码`;
    await page.evaluate((text) => {
      const input = document.querySelector('.cmp-input');
      input.focus();
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
      input.dispatchEvent(ev);
      if (!ev.defaultPrevented) {
        input.value = text;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }, pastedText);

    const peerPill = page.locator(`.cmp-file.is-cross-ref[data-cross-ref="${peerSession.id}"]`);
    await peerPill.waitFor({ state: 'visible' });
    assert.match(await peerPill.textContent(), /后端鉴权错误码规范/);
    assert.equal(await page.locator('.cmp-input').inputValue(), pastedText, 'pasted user text must stay intact');

    // Verify toast uses calm ok/link tone even though session title contains '错误', and coalesces without stacking
    const toastInfo = await page.evaluate(() => {
      const toasts = [...document.querySelectorAll('.toast[data-toast-key="cross-session-ref"]')];
      return {
        count: toasts.length,
        isErr: toasts.some((el) => el.classList.contains('is-err') || el.classList.contains('is-warn')),
      };
    });
    assert.equal(toastInfo.count, 1, 'single coalesced cross-session toast');
    assert.equal(toastInfo.isErr, false, 'toast must not use error/warning tone when session title contains 错误');

    // Remove pill via X button
    await peerPill.locator('[data-cmp="un-cross-ref"]').click();
    await peerPill.waitFor({ state: 'detached' });

    // 2. Open '+' add menu -> '引用其他会话或团队' inserts '@ref:' and opens the picker menu
    await page.locator('.cmp-input').fill('');
    await page.locator('[data-cmp="add"]').click();
    const addRow = page.locator('[data-add-id="cross-ref"]');
    await addRow.waitFor({ state: 'visible' });
    await addRow.click();

    const teamOption = page.locator('.menu .menu-item', { hasText: teamSpace.name }).first();
    await teamOption.waitFor({ state: 'visible' });
    await page.keyboard.type('全栈');
    await teamOption.waitFor({ state: 'visible' });
    await teamOption.click();

    const teamPill = page.locator(`.cmp-file.is-cross-ref.is-kind-team[data-cross-ref="${teamSpace.id}"]`);
    await teamPill.waitFor({ state: 'visible' });
    assert.equal(await page.locator('.cmp-input').inputValue(), '', '@ref: query token cleanly replaced');

    // 3. Direct keyboard typing of @ref: while a pill is already attached -> menu sits cleanly ABOVE .cmp-files with zero overlap!
    await page.locator('.cmp-input').focus();
    await page.keyboard.type('@ref:错误码');
    const peerOption = page.locator('.menu .menu-item', { hasText: peerSession.title }).first();
    await peerOption.waitFor({ state: 'visible' });
    const menuClearance = await page.evaluate(() => {
      const menu = document.querySelector('.menu.cmp-menu-xref');
      const files = document.querySelector('.cmp-files');
      if (!menu || !files) return null;
      const mr = menu.getBoundingClientRect();
      const fr = files.getBoundingClientRect();
      return { gap: fr.top - mr.bottom };
    });
    assert.ok(menuClearance && menuClearance.gap >= 4, `@ref: menu must sit cleanly above attached pills, got gap=${menuClearance?.gap}`);
    await peerOption.click();
    await peerPill.waitFor({ state: 'visible' });
    assert.equal(await page.locator('.cmp-input').inputValue(), '', 'typed @ref: query replaced cleanly');

    // Remove peer pill and re-attach via bare ID paste to verify paste bare ID too
    await peerPill.locator('[data-cmp="un-cross-ref"]').click();
    await peerPill.waitFor({ state: 'detached' });

    // Paste bare session ID and type instruction
    await page.evaluate((text) => {
      const input = document.querySelector('.cmp-input');
      input.focus();
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      input.value = '请综合参考以上会话和团队的接口结论';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }, peerSession.id);
    await peerPill.waitFor({ state: 'visible' });

    // Click Send and verify formatted prompt payload
    await page.locator('[data-cmp="send"]').click();
    await page.waitForFunction(() => document.querySelectorAll('.cmp-file.is-cross-ref').length === 0);
    assert.equal(submittedMessages.length, 1);
    const sentText = submittedMessages[0].text;
    assert.match(sentText, /\[跨会话引用 · 可调用 huixin_session_read 查看\] 团队「全栈协作组」\(ID: sp_team_112233\)/);
    assert.match(sentText, /\[跨会话引用 · 可调用 huixin_session_read 查看\] 会话「后端鉴权错误码规范」\(ID: s_peer_d4e5f6\)/);
    assert.match(sentText, /请综合参考以上会话和团队的接口结论/);
    assert.deepEqual(errors, [], 'no uncaught page errors');
  });
}
