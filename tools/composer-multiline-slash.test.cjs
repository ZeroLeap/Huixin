'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { chromium } = require('./node_modules/playwright-core');

const ROOT = path.resolve(__dirname, '..');
const WEB = path.join(ROOT, 'v05');
const COMPOSER_SRC = fs.readFileSync(path.join(WEB, 'js', 'composer.js'), 'utf8');

const CHROME = [
  process.env.MH_CHROME_PATH,
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => p && fs.existsSync(p));
const browserOpts = { timeout: 60000, skip: !CHROME && 'Chrome unavailable' };

function createMentionUnitEnv() {
  const start = COMPOSER_SRC.indexOf('    /* ---------- @、/ 与 $ 弹出菜单 ---------- */');
  const end = COMPOSER_SRC.indexOf('    // 同一段落里', start);
  assert.ok(start > 0 && end > start, 'extract mention detection and replacement block');
  const events = [];
  const input = {
    value: '',
    selectionStart: 0,
    selectionEnd: 0,
    setSelectionRange(a, b) {
      this.selectionStart = a;
      this.selectionEnd = b;
    },
    focus() {},
  };
  const st = { mention: null };
  const env = {
    input,
    st,
    local: false,
    settings: { slashShortcut: true },
    MH: { menu: { close: () => events.push(['close']) }, sshUi: {} },
    extRecords: new Map(),
    lastCatalogWarm: Date.now(),
    warmComposerCatalogs() {},
    spaceOf: () => null,
    memberMentionPattern: () => /@(\S+)/,
    openPromptMenu: (q) => events.push(['prompt', q, st.mention ? { ...st.mention } : null]),
    openSshSlashMenu: (q) => events.push(['ssh', q, st.mention ? { ...st.mention } : null]),
    openAtMenu: (q) => events.push(['at', q, st.mention ? { ...st.mention } : null]),
    syncSlashVisual: () => events.push(['hl']),
    syncSlashScroll: () => {},
    grow: () => {},
    saveDraft: () => {},
    renderBar: () => {},
    el: { isConnected: true },
  };
  vm.createContext(env);
  vm.runInContext(
    COMPOSER_SRC.slice(start, end) +
      '\nthis.detectMention = detectMention; this.replaceMention = replaceMention; this.closeMention = closeMention;',
    env
  );
  return { env, input, st, events };
}

function createHighlightUnitEnv(opts = {}) {
  const start = COMPOSER_SRC.indexOf('    const RECOGNIZED_SLASH_NAMES =');
  const end = COMPOSER_SRC.indexOf('    let lastSlashSbW =', start);
  assert.ok(start > 0 && end > start, 'extract highlight span collector');
  const env = {
    menuOpen: !!opts.menuOpen,
    st: { mention: opts.mention || null },
    M: { prompts: opts.prompts || [] },
    MH: { groupAddress: null, spaces: null },
    spaceOf: () => null,
    advertisedCommands: () => opts.natives || [],
    workflowCommands: () => opts.workflows || [],
    customPluginCommands: () => opts.plugins || [],
  };
  vm.createContext(env);
  vm.runInContext(
    COMPOSER_SRC.slice(start, end) + '\nthis.collect = collectHighlightSpans;',
    env
  );
  return env;
}

test('unit: detectMention detects slash on any line or after whitespace and rejects URLs/paths including >124-char slice boundaries', () => {
  const { env, input, st, events } = createMentionUnitEnv();
  const checkTrigger = (text, caret, expectedStart, expectedQuery) => {
    events.length = 0;
    input.value = text;
    input.selectionStart = input.selectionEnd = caret;
    env.detectMention();
    assert.ok(st.mention, `expected slash trigger for ${JSON.stringify(text)} at ${caret}`);
    assert.equal(st.mention.kind, '/');
    assert.equal(st.mention.start, expectedStart, `start mismatch for ${JSON.stringify(text)}`);
    assert.equal(st.mention.query, expectedQuery, `query mismatch for ${JSON.stringify(text)}`);
    assert.ok(events.some((e) => e[0] === 'prompt' && e[1] === expectedQuery));
  };
  const checkNoTrigger = (text, caret = text.length) => {
    events.length = 0;
    input.value = text;
    input.selectionStart = input.selectionEnd = caret;
    env.detectMention();
    assert.equal(st.mention, null, `must NOT trigger for ${JSON.stringify(text)} at ${caret}`);
  };

  checkTrigger('/pl', 3, 0, 'pl');
  checkTrigger('第一行内容\n/', 7, 6, '');
  checkTrigger('第一行内容\n/plan', 11, 6, 'plan');
  checkTrigger('第一行\n第二行\n  /rev', 14, 10, 'rev');
  checkTrigger('第一行\n请帮我 /pl 一下', 11, 8, 'pl');
  checkTrigger('line1\nline2\nword ／sw', 20, 17, 'sw');
  checkTrigger('https://example.com/foo /pl', 27, 24, 'pl');
  checkTrigger('a/b\n/goal', 9, 4, 'goal');

  checkNoTrigger('https://example.com/foo');
  checkNoTrigger('http://127.0.0.1:8080/plan');
  checkNoTrigger('a/b');
  checkNoTrigger('v05/js/composer.js');
  checkNoTrigger('C:/Users/admin/plan');
  // Long URL > 124 chars so the 124-char window starts right before '/plan'
  const longUrl = 'https://example.com/' + 'x'.repeat(130) + '/plan';
  checkNoTrigger(longUrl);
  // Boundary: right at 124-char window landing directly on '/'
  const exactBoundaryUrl = 'https://example.com/' + 'a'.repeat(40) + '/' + 'b'.repeat(123);
  checkNoTrigger(exactBoundaryUrl);
});

test('unit: replaceMention inserts strictly in-place on line 2/3 and mid-line without double spaces or line-1 overwrite', () => {
  const { env, input } = createMentionUnitEnv();

  // Line 2 start with line 3 preserved
  input.value = '第一行\n/pl\n第三行';
  input.selectionStart = input.selectionEnd = 7;
  env.detectMention();
  env.replaceMention('/plan ');
  assert.equal(input.value, '第一行\n/plan \n第三行');
  assert.equal(input.selectionStart, 10);
  assert.equal(input.selectionEnd, 10);

  // Mid-line on line 2 with existing trailing space -> reuses space cleanly
  input.value = '第一行\n请帮我 /rev 看看这段代码';
  input.selectionStart = input.selectionEnd = 12;
  env.detectMention();
  env.replaceMention('/review ');
  assert.equal(input.value, '第一行\n请帮我 /review 看看这段代码');
  assert.equal(input.selectionStart, 16);
  assert.equal(input.selectionEnd, 16);

  // Line 3 end
  input.value = 'line1\nline2\n/sw';
  input.selectionStart = input.selectionEnd = input.value.length;
  env.detectMention();
  env.replaceMention('/swarm ');
  assert.equal(input.value, 'line1\nline2\n/swarm ');
  assert.equal(input.selectionStart, input.value.length);
});

test('unit: collectHighlightSpans highlights slash tokens on any line and mid-line while skipping URLs, paths, and code spans', () => {
  const env = createHighlightUnitEnv({
    natives: [{ name: 'boost' }],
    plugins: [{ name: 'audit' }],
    prompts: [{ cmd: '/weekly' }],
  });
  const raw = [
    '第一行有 https://example.com/plan 和 a/review 路径以及 `/goal`',
    '/plan 第一步 并且 /review 第二步',
    '  请运行 /audit 和 /boost 以及 /swarm 加上 /ssh prod-01 还有 /weekly',
    '```',
    '/plan inside fenced code',
    '```',
  ].join('\n');
  const spans = env.collect(raw);
  assert.ok(spans && typeof spans.length === 'number');
  const tokens = Array.from(spans, (s) => ({ text: raw.slice(s.start, s.end), tone: s.tone }));
  assert.deepEqual(tokens, [
    { text: '/plan', tone: 'cmd' },
    { text: '/review', tone: 'cmd' },
    { text: '/audit', tone: 'cmd' },
    { text: '/boost', tone: 'cmd' },
    { text: '/swarm', tone: 'swarm' },
    { text: '/ssh prod-01', tone: 'ssh' },
    { text: '/weekly', tone: 'cmd' },
  ]);

  // Active typing mid-line on line 2 highlights while menuOpen is true
  const typingRaw = '第一行\n这里输入 /pl';
  const activeEnv = createHighlightUnitEnv({
    menuOpen: true,
    mention: { kind: '/', start: typingRaw.indexOf('/pl'), query: 'pl' },
  });
  const activeSpans = activeEnv.collect(typingRaw);
  assert.deepEqual(
    Array.from(activeSpans, (s) => typingRaw.slice(s.start, s.end)),
    ['/pl']
  );
});

async function createE2E(t, opts = {}) {
  const browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--disable-background-networking', '--no-first-run', '--no-default-browser-check'],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
    viewport: { width: 1440, height: 900 },
  });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.setDefaultTimeout(10000);

  const origin = 'http://127.0.0.1:48319';
  const project = 'D:/Synthetic/MultilineSlash';
  const engine = opts.engine || 'codex';
  const session = {
    id: 's1',
    project,
    title: '多行斜杠命令验收',
    engine,
    executionMode: 'project',
    nativeId: 'native_s1',
    nativeIds: { [engine]: 'native_s1', codex: 'native_s1', antigravity: 'native_ag1' },
    rev: 1,
    messages: [
      { id: 'm1', role: 'user', text: '初始消息' },
      { id: 'm2', role: 'agent', status: 'completed', engine, text: '已就绪' },
    ],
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
    {
      id: 'antigravity',
      name: 'Antigravity',
      enabled: true,
      found: true,
      available: true,
      protocol: 'acp',
      models: ['gemini-pro'],
      capabilities: { skills: true, mcp: true, executionModes: ['read-only', 'project', 'full'] },
    },
  ];
  const prompts = [
    { id: 'tpl1', name: '代码评审模板', cmd: '/tpl', desc: '插入带变量的评审模板', prompt: '请评审 {target} 的边界条件' },
    { id: 'tpl2', name: '纯文本模板', cmd: '/plain', desc: '插入无变量模板', prompt: '逐项核对回归风险' },
  ];
  const posts = [];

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
    if (req.method() === 'POST') posts.push({ key, body });

    if (key === 'state') {
      return route.fulfill({
        json: {
          sessions: { s1: session },
          tasks: {},
          workflows: {},
          ui: opts.theme ? { theme: opts.theme } : {},
          settings: { defaultEngine: engine, defaultProject: project, defaultExecutionMode: 'project' },
          projects: { p1: { id: 'p1', path: project, label: 'MultilineSlash' } },
          connections: Object.fromEntries(connections.map((c) => [c.id, c])),
          engines: connections,
          prompts,
        },
      });
    }
    if (key === 'sessions') return route.fulfill({ json: { sessions: [session] } });
    if (key === 'sessions/s1') return route.fulfill({ json: session });
    if (key === 'connections') return route.fulfill({ json: { connections } });
    if (key === 'projects') return route.fulfill({ json: { projects: [{ id: 'p1', path: project, label: 'MultilineSlash' }] } });
    if (key === 'tasks') return route.fulfill({ json: { tasks: [] } });
    if (key === 'workflows') return route.fulfill({ json: { workflows: [] } });
    if (key === 'spaces') return route.fulfill({ json: { spaces: [] } });
    if (key === 'teams') return route.fulfill({ json: { teams: [] } });
    if (key === 'prompts') return route.fulfill({ json: { prompts } });
    if (key === 'schedules') return route.fulfill({ json: { schedules: [] } });
    if (key === 'resource-profiles') return route.fulfill({ json: { roles: [], prompts: [] } });
    if (key === 'capability-catalog' || key === 'capability-catalog/prepare') {
      return route.fulfill({ json: { engine: url.searchParams.get('engine') || engine, project, status: 'ready', skills: [], mcp: [] } });
    }
    if (key === 'commands') {
      const reqEngine = url.searchParams.get('engine') || engine;
      const reqSid = url.searchParams.get('sessionId') || null;
      return route.fulfill({
        json: {
          engine: reqEngine,
          sessionId: reqSid,
          identity: reqEngine + '-id',
          binding: { nativeSessionId: session.nativeIds[reqEngine] || 'native_s1', project, accountConnectionId: 'local-native' },
          commands: [
            { name: 'compact', kind: 'native', supported: true, enabled: true },
            { name: 'plan', kind: 'configuration', execution: 'prompt-plan', supported: true, enabled: true, modes: ['plan', 'default'] },
            { name: 'review', kind: 'workflow', execution: 'prompt-review', supported: true, enabled: true, description: '请智能体审查当前变更' },
            { name: 'goal', kind: 'native', nativeRpc: true, supported: true, enabled: true, draftArgument: 'objective', description: '设置或查看目标' },
            { name: 'boost', kind: 'native', advertised: true, supported: true, enabled: true, description: '原生加速命令' },
            { name: 'audit', kind: 'workflow', source: 'custom-plugin', pluginName: '审计插件', supported: true, enabled: true, description: '执行插件安全审计' },
          ],
        },
      });
    }
    if (req.method() === 'POST' && key === 'sessions/s1/commands') {
      return route.fulfill({ json: { session, command: { name: body.command, status: 'completed' } } });
    }
    if (req.method() === 'POST' && key === 'sessions/s1/tasks') {
      const task = { id: 't_' + posts.length, sessionId: 's1', status: 'queued', engine: body.engine || engine, input: body };
      return route.fulfill({ json: { task, session } });
    }
    if (req.method() === 'POST' && /^tasks\/[\w-]+\/guide$/.test(key)) {
      return route.fulfill({ json: { mode: 'checkpoint', stopped: true, task: { id: key.split('/')[1], status: 'queued', guideContinuation: true } } });
    }
    return route.fulfill({ json: {} });
  });

  await page.goto(origin + '/#/task/s1', { waitUntil: 'domcontentloaded' });
  const input = page.locator('.th-composer textarea.cmp-input').first();
  await input.waitFor({ timeout: 10000 });
  await page.evaluate(() => document.fonts.ready);
  return { page, input, errors, posts };
}

test('Real Chrome E2E: multiline slash detection & in-place insertion via click, Enter, and Tab across all command types', browserOpts, async (t) => {
  const { page, input, errors } = await createE2E(t);
  const menu = page.locator('.cmp-menu:not(.is-leaving)');

  // 1. Type text on line 1, press Shift+Enter, type '/' on line 2 -> slash menu opens
  await input.click();
  await page.keyboard.type('第一行需求说明');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('/pl');
  await menu.getByText('/plan', { exact: true }).waitFor();

  // Select /plan via click -> inserts on line 2 right where caret was, line 1 untouched!
  await menu.getByText('/plan', { exact: true }).click();
  assert.equal(await input.inputValue(), '第一行需求说明\n/plan ');
  assert.deepEqual(
    await input.evaluate((el) => [el.selectionStart, el.selectionEnd]),
    ['第一行需求说明\n/plan '.length, '第一行需求说明\n/plan '.length]
  );

  // 2. Continue on line 2, Shift+Enter to line 3, type /rev and select via Enter!
  await page.keyboard.type('拆分架构');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('/rev');
  await menu.getByText('/review', { exact: true }).waitFor();
  await page.keyboard.press('Enter');
  const expectedAfterReview = '第一行需求说明\n/plan 拆分架构\n/review ';
  assert.equal(await input.inputValue(), expectedAfterReview);
  assert.deepEqual(
    await input.evaluate((el) => [el.selectionStart, el.selectionEnd]),
    [expectedAfterReview.length, expectedAfterReview.length]
  );

  // 3. Mid-line after space on line 2 (with line 3 below!) -> select /plan via Tab!
  await input.fill('第一行保留\n请帮我 /pl 一下\n第三行保留');
  await input.evaluate((el) => {
    el.focus();
    const pos = el.value.indexOf('/pl') + 3;
    el.setSelectionRange(pos, pos);
    el.dispatchEvent(new Event('click'));
  });
  await menu.getByText('/plan', { exact: true }).waitFor();
  await page.keyboard.press('Tab');
  assert.equal(await input.inputValue(), '第一行保留\n请帮我 /plan 一下\n第三行保留');
  const expectedCaretMid = '第一行保留\n请帮我 /plan '.length;
  assert.deepEqual(
    await input.evaluate((el) => [el.selectionStart, el.selectionEnd]),
    [expectedCaretMid, expectedCaretMid]
  );

  // 4. Mid-line on line 3 -> custom plugin /audit and native /goal & /boost insert strictly in-place!
  await input.fill('行1\n行2\n请运行 /aud 并继续');
  await input.evaluate((el) => {
    el.focus();
    const pos = el.value.indexOf('/aud') + 4;
    el.setSelectionRange(pos, pos);
    el.dispatchEvent(new Event('click'));
  });
  await menu.getByText('/audit', { exact: true }).waitFor();
  await page.keyboard.press('Enter');
  assert.equal(await input.inputValue(), '行1\n行2\n请运行 /audit 并继续');
  assert.equal(await input.evaluate((el) => el.selectionStart), '行1\n行2\n请运行 /audit '.length);

  await input.fill('行1\n/goa');
  await menu.getByText('/goal', { exact: true }).waitFor();
  await menu.getByText('/goal', { exact: true }).click();
  assert.equal(await input.inputValue(), '行1\n/goal ');
  assert.equal(await input.evaluate((el) => el.selectionStart), '行1\n/goal '.length);

  await input.fill('行1\n行2 /boo');
  await menu.getByText('/boost', { exact: true }).waitFor();
  await menu.getByText('/boost', { exact: true }).click();
  assert.equal(await input.inputValue(), '行1\n行2 /boost ');
  assert.equal(await input.evaluate((el) => el.selectionStart), '行1\n行2 /boost '.length);

  // 5. /swarm on line 2 inserts strictly in-place on line 2 (never jumps to line 1!)
  await input.fill('第一行保留内容\n/sw');
  await menu.getByText('/swarm · Antigravity', { exact: true }).waitFor();
  await menu.getByText('/swarm · Antigravity', { exact: true }).click();
  assert.equal(await input.inputValue(), '第一行保留内容\n/swarm ');
  assert.equal(await input.evaluate((el) => el.selectionStart), '第一行保留内容\n/swarm '.length);

  // 6. Prompt templates on line 2 keep line 1 & line 3 untouched and place caret/selection on line 2
  await input.fill('第一行 {keep}\n/tpl\n第三行保留');
  await input.evaluate((el) => {
    el.focus();
    const pos = el.value.indexOf('/tpl') + 4;
    el.setSelectionRange(pos, pos);
    el.dispatchEvent(new Event('click'));
  });
  await menu.getByText('代码评审模板', { exact: true }).waitFor();
  await menu.getByText('代码评审模板', { exact: true }).click();
  assert.equal(await input.inputValue(), '第一行 {keep}\n请评审 {target} 的边界条件\n第三行保留');
  assert.equal(
    await input.evaluate((el) => el.value.slice(el.selectionStart, el.selectionEnd)),
    '{target}',
    'must select {target} inside newly inserted line-2 template, not {keep} on line 1'
  );

  await input.fill('第一行保留\n/plain\n第三行保留');
  await input.evaluate((el) => {
    el.focus();
    const pos = el.value.indexOf('/plain') + 6;
    el.setSelectionRange(pos, pos);
    el.dispatchEvent(new Event('click'));
  });
  await menu.getByText('纯文本模板', { exact: true }).waitFor();
  await menu.getByText('纯文本模板', { exact: true }).click();
  assert.equal(await input.inputValue(), '第一行保留\n逐项核对回归风险\n第三行保留');
  const plainEnd = '第一行保留\n逐项核对回归风险'.length;
  assert.deepEqual(
    await input.evaluate((el) => [el.selectionStart, el.selectionEnd]),
    [plainEnd, plainEnd]
  );

  // 7. Leading /plan on line 1 + typing /rev on line 2: Enter picks /review from line 2 menu instead of prematurely submitting!
  await input.fill('/plan 先做设计\n/rev');
  await menu.getByText('/review', { exact: true }).waitFor();
  await page.keyboard.press('Enter');
  assert.equal(await input.inputValue(), '/plan 先做设计\n/review ');

  // 8. Pressing Shift+Enter while slash menu is open on line 2 inserts a newline cleanly instead of picking an item!
  await input.fill('第一行\n/pl');
  await menu.getByText('/plan', { exact: true }).waitFor();
  await page.keyboard.press('Shift+Enter');
  assert.equal(await input.inputValue(), '第一行\n/pl\n');
  assert.equal(await menu.count(), 0);

  assert.deepEqual(errors, []);
});

test('Real Chrome E2E: URLs and file paths never falsely trigger slash menu or slash highlights', browserOpts, async (t) => {
  const { page, input, errors } = await createE2E(t);
  const menu = page.locator('.cmp-menu:not(.is-leaving)');
  const marks = page.locator('.th-composer .cmp-slash-mark');

  for (const literal of [
    'https://example.com/foo',
    '参考链接 https://example.com/plan\n以及 a/b 和 v05/js/composer.js',
    '第一行\n路径 C:/Users/dev/review 正常文本',
  ]) {
    await input.fill('');
    await input.click();
    await page.keyboard.insertText(literal);
    assert.equal(await menu.count(), 0, `menu must stay closed for ${literal}`);
    assert.equal(await marks.count(), 0, `must not highlight URL/path in ${literal}`);
  }
  assert.deepEqual(errors, []);
});

test('Real Chrome E2E: multiline slash highlight alignment in light/dark themes and scrolled overflowing textarea', browserOpts, async (t) => {
  for (const theme of ['light', 'dark']) {
    const { page, input, errors } = await createE2E(t, { theme });
    const draft = '第一行普通说明文字\n/plan 制定实施计划\n第三行请帮我 /review 边界条件';
    await input.fill(draft);

    const marks = page.locator('.th-composer .cmp-slash-mark');
    const bgs = page.locator('.th-composer .cmp-slash-bg');
    assert.equal(await marks.count(), 2, `both line-2 and line-3 slash tokens highlighted (${theme})`);
    assert.equal(await bgs.count(), 2);
    assert.deepEqual(await marks.allTextContents(), ['/plan', '/review']);

    // Verify pixel geometry of line-2 /plan and line-3 mid-line /review against textarea layout
    const geom = await page.evaluate(() => {
      const ta = document.querySelector('.th-composer textarea.cmp-input');
      const style = getComputedStyle(ta);
      const rect = ta.getBoundingClientRect();
      const lh = parseFloat(style.lineHeight);
      const ctx = document.createElement('canvas').getContext('2d');
      ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      const prefixW = ctx.measureText('第三行请帮我 ').width;
      const markRects = Array.from(document.querySelectorAll('.th-composer .cmp-slash-mark'), (el) => {
        const r = el.getBoundingClientRect();
        return { text: el.textContent, x: r.left, y: r.top, w: r.width, h: r.height };
      });
      const bgRects = Array.from(document.querySelectorAll('.th-composer .cmp-slash-bg'), (el) => {
        const r = el.getBoundingClientRect();
        return { text: el.textContent, x: r.left, y: r.top, w: r.width, h: r.height };
      });
      return {
        taLeft: rect.left + parseFloat(style.paddingLeft),
        taTop: rect.top + parseFloat(style.paddingTop),
        lh,
        prefixW,
        markRects,
        bgRects,
      };
    });

    // Line 2 /plan sits on row 1 (y ≈ taTop + 1*lh) at left edge
    assert.ok(Math.abs(geom.markRects[0].x - geom.taLeft) <= 2, `line-2 /plan x aligned (${theme})`);
    assert.ok(Math.abs(geom.markRects[0].y - (geom.taTop + geom.lh)) <= 5, `line-2 /plan y aligned (${theme})`);
    // Line 3 /review sits on row 2 (y ≈ taTop + 2*lh) shifted right by '第三行请帮我 ' width
    assert.ok(Math.abs(geom.markRects[1].x - (geom.taLeft + geom.prefixW)) <= 4, `line-3 /review x aligned (${theme})`);
    assert.ok(Math.abs(geom.markRects[1].y - (geom.taTop + 2 * geom.lh)) <= 5, `line-3 /review y aligned (${theme})`);
    // Ink mark and background span align identically
    for (let i = 0; i < 2; i++) {
      assert.ok(Math.abs(geom.markRects[i].x - geom.bgRects[i].x) <= 1);
      assert.ok(Math.abs(geom.markRects[i].y - geom.bgRects[i].y) <= 1);
    }

    // Tall overflowing multi-line textarea: scroll down to line 18, verify scrollbar-width parity, highlight scroll sync, and menu anchoring near line 20!
    if (theme === 'light') {
      const filler = Array.from({ length: 18 }, (_, i) => `第${i + 1}行长段落内容用于验证多行滚动与对齐`).join('\n');
      const longDraft = filler + '\n/plan 底部计划任务\n第20行收尾内容';
      await input.fill(longDraft);
      const scrollCheck = await page.evaluate(async () => {
        const ta = document.querySelector('.th-composer textarea.cmp-input');
        const hl = document.querySelector('.th-composer .cmp-input-hl');
        ta.scrollTop = ta.scrollHeight;
        ta.dispatchEvent(new Event('scroll'));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const taRect = ta.getBoundingClientRect();
        const mark = document.querySelector('.th-composer .cmp-slash-mark');
        const markRect = mark.getBoundingClientRect();
        const sbW = Math.max(0, ta.offsetWidth - ta.clientWidth);
        return {
          scrollTop: ta.scrollTop,
          sbW,
          hlWidth: hl.getBoundingClientRect().width,
          taClientWidth: ta.clientWidth,
          markY: markRect.top,
          taTop: taRect.top,
          taBottom: taRect.bottom,
        };
      });
      assert.ok(scrollCheck.scrollTop > 50, 'textarea must actually scroll');
      assert.ok(
        Math.abs(scrollCheck.hlWidth - scrollCheck.taClientWidth) <= 1,
        `highlight layer width (${scrollCheck.hlWidth}) must match textarea clientWidth (${scrollCheck.taClientWidth})`
      );
      assert.ok(
        scrollCheck.markY >= scrollCheck.taTop - 2 && scrollCheck.markY <= scrollCheck.taBottom,
        `line-19 /plan highlight (${scrollCheck.markY}) must be visible inside scrolled textarea [${scrollCheck.taTop}, ${scrollCheck.taBottom}]`
      );

      // Type '/' on the last visible line and verify slash menu anchors near that line (not floating off screen or stuck at card top)
      await input.evaluate((el) => {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      });
      await page.keyboard.insertText('\n/pl');
      const menu = page.locator('.cmp-menu:not(.is-leaving)');
      await menu.getByText('/plan', { exact: true }).waitFor();
      const menuBox = await menu.boundingBox();
      const taBox = await input.boundingBox();
      assert.ok(menuBox && taBox);
      assert.ok(menuBox.y + menuBox.height <= taBox.y + taBox.height + 16, 'slash menu anchored cleanly above active bottom line');
    }
    assert.deepEqual(errors, []);
  }
});

test('Real Chrome E2E: line-1 slash commands keep 100% existing execution semantics while line-2+ drafts submit intact', browserOpts, async (t) => {
  const { page, input, errors, posts } = await createE2E(t);

  // 1. Line-1 /compact -> native command RPC
  await input.fill('/compact');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('.th-composer textarea.cmp-input')?.value === '');
  const compactCall = posts.find((p) => p.key === 'sessions/s1/commands' && p.body.command === 'compact');
  assert.ok(compactCall, 'line-1 /compact dispatches native command');

  // 2. Line-1 /plan <task> -> ordinary send with collaborationMode: 'plan' and stripped prefix
  await input.fill('/plan 设计多行命令架构');
  await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/api/sessions/s1/tasks')),
    page.keyboard.press('Enter'),
  ]);
  await page.waitForFunction(() => document.querySelector('.th-composer textarea.cmp-input')?.value === '');
  const planSend = posts.find((p) => p.key === 'sessions/s1/tasks' && p.body.collaborationMode === 'plan');
  assert.ok(planSend, 'line-1 /plan <task> submits with collaborationMode=plan');
  assert.equal(planSend.body.text, '设计多行命令架构');

  // 3. Line-1 /goal <objective> -> native RPC with exact argument
  await input.fill('/goal 保持第一行语义');
  await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/api/sessions/s1/commands')),
    page.keyboard.press('Enter'),
  ]);
  await page.waitForFunction(() => document.querySelector('.th-composer textarea.cmp-input')?.value === '');
  const goalCall = posts.find((p) => p.key === 'sessions/s1/commands' && p.body.command === 'goal');
  assert.ok(goalCall, 'line-1 /goal dispatches native command');
  assert.equal(goalCall.body.argument, '保持第一行语义');

  // 4. Multi-line draft with /plan on line 2 -> preserves exact multi-line text intact on submit (no stripping or relocating line 1!)
  const multilinePlan = '第一行背景说明\n/plan 拆解具体步骤\n第三行补充要求';
  await input.fill(multilinePlan);
  await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/api/sessions/s1/tasks')),
    page.locator('[data-cmp="send"]').click(),
  ]);
  await page.waitForFunction(() => document.querySelector('.th-composer textarea.cmp-input')?.value === '');
  const multiSend = posts.filter((p) => p.key === 'sessions/s1/tasks').at(-1);
  assert.ok(multiSend, 'line-2 /plan submits through ordinary send');
  assert.equal(multiSend.body.text, multilinePlan);

  // 5. Multi-line draft with mid-line /review on line 2 -> preserves exact multi-line text intact!
  const multilineReview = '先看下前文\n请帮我 /review 这段逻辑';
  await input.fill(multilineReview);
  await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/api/sessions/s1/tasks')),
    page.locator('[data-cmp="send"]').click(),
  ]);
  await page.waitForFunction(() => document.querySelector('.th-composer textarea.cmp-input')?.value === '');
  const reviewSend = posts.filter((p) => p.key === 'sessions/s1/tasks').at(-1);
  assert.equal(reviewSend.body.text, multilineReview);

  assert.deepEqual(errors, []);
});

test('Real Chrome E2E: active non-steerable Antigravity turn keeps composer + bar clean (no queue pill) while docked queue panel exposes direct 立即补充', browserOpts, async (t) => {
  const { page, errors, posts } = await createE2E(t, { engine: 'antigravity' });

  // Simulate an active Antigravity streaming turn + 1 queued follow-up message
  await page.evaluate(() => {
    const s = MH.model.session('s1');
    s.busy = true;
    s.engine = 'antigravity';
    s.messages.push({ id: 'm_live', role: 'agent', status: 'streaming', engine: 'antigravity', turnId: null, text: '正在分析…' });
    MH.model.tasks = [
      { id: 't_run', sessionId: 's1', status: 'running', engine: 'antigravity', input: { text: '主任务' } },
      { id: 't_follow', sessionId: 's1', status: 'queued', engine: 'antigravity', queueReason: { code: 'session-busy' }, input: { text: '顺便把暗色模式也一起修了' } },
    ];
    MH.emit('tasks');
    MH.emit('session', 's1');
  });

  // Bottom-left '+' bar must stay clean with NO bulky '[🕒 N 条待发送]' strip/pill next to '+'
  await page.waitForTimeout(100);
  assert.equal(await page.locator('.th-composer [data-cmp-queue-strip]').count(), 0, 'no queue strip pill next to +');
  assert.equal(await page.locator('.th-composer [data-cmp="queue-toggle"]').count(), 0, 'no queue-toggle pill next to +');
  assert.doesNotMatch(await page.locator('.th-composer .cmp-left').innerText(), /条待发送/);

  // Opening docked queue panel via '+' -> 待处理消息 reveals .cmp-queue-item with direct 立即补充 button
  await page.locator('.th-composer [data-cmp="add"]').click();
  const addQueueRow = page.locator('.cmp-add-sheet:not(.is-leaving) [data-add-id="queue"]');
  await addQueueRow.waitFor();
  assert.match(await addQueueRow.innerText(), /待处理消息/);
  await addQueueRow.click();

  const row = page.locator('.th-composer .cmp-queue-item[data-queue-task="t_follow"]');
  await row.waitFor();
  const rowGuide = row.locator('[data-cmp="queue-guide"]');
  await rowGuide.waitFor();
  assert.equal(await rowGuide.getAttribute('data-guide-mode'), 'checkpoint');
  assert.match(await rowGuide.innerText(), /立即补充/);

  // Clicking 立即补充 directly dispatches POST /api/tasks/t_follow/guide
  await rowGuide.click();
  await page.waitForTimeout(150);
  assert.ok(posts.some((p) => p.key === 'tasks/t_follow/guide'), 'direct 立即补充 button invokes checkpoint guide endpoint');
  assert.deepEqual(errors, []);
});

test('unit: composer parseSwarmTask matches backend 1:1, suppresses @ split/steer cues, and freezes rapid-submit queue without addressed/broadcast/liveTurnAtClick', async () => {
  const backendGroupChat = require('../app/lib/group-chat');
  const groupAddress = require('../v05/js/group-address');
  const slice = (startMark, endMark) => {
    const from = COMPOSER_SRC.indexOf(startMark);
    const to = COMPOSER_SRC.indexOf(endMark, from);
    assert.ok(from >= 0 && to > from, `missing composer slice ${startMark} .. ${endMark}`);
    return COMPOSER_SRC.slice(from, to);
  };

  const space = {
    id: 'sp_swarm',
    name: '蜂群协作组',
    mode: 'free',
    folders: ['D:/Synthetic/Swarm'],
    members: [
      { id: 'm_codex', name: 'Codex', engine: 'codex', executionMode: 'full', model: 'gpt-5' },
      { id: 'm_agy', name: 'Antigravity', engine: 'antigravity', executionMode: 'full', model: 'gemini-pro' },
    ],
  };
  const liveAgentMsg = { id: 'am_1', role: 'agent', status: 'streaming', engine: 'antigravity', memberId: 'm_agy', turnId: 'acp_turn_7', executionMode: 'full', model: 'gemini-pro' };
  const session = { id: 's_group', spaceId: space.id, project: 'D:/Synthetic/Swarm', busy: true, rev: 1, messages: [liveAgentMsg] };
  const input = { value: '' };
  const footEl = { innerHTML: '' };
  const errors = [];
  const sends = [];
  const steers = [];
  const noop = () => {};
  const st = {
    target: { kind: 'agent', id: 'antigravity' },
    project: 'D:/Synthetic/Swarm',
    memberId: 'm_agy',
    groupAll: false,
    model: 'gemini-pro',
    effort: null,
    mode: 'full',
    collaborationMode: null,
    sourceConnectionId: null,
    sourceConnectionRevision: null,
    literalBody: false,
    files: [],
    refs: [],
    folders: [],
    skillNames: [],
    mcpServerNames: [],
    sshHosts: [],
    mentionedMemberIds: [],
    mentionAll: false,
    addressNotice: '',
    sending: false,
    _pendingQueue: [],
    _activeSubmission: null,
    submissionCapture: null,
  };
  const SP = {
    memberMentionPattern: (sp) => groupAddress.memberMentionPattern(sp),
    addressPlan: (sp, text, def) => groupAddress.plan(sp, text, def),
    member: (sp, id) => sp?.members?.find((m) => m.id === id) || null,
    byId: (id) => (id === space.id ? space : null),
    engineInSpace: () => true,
    folderInSpace: () => true,
    folderLabel: (p) => String(p || '').split(/[\\/]/).pop() || '',
    teamGlyph: () => '<i></i>',
  };
  const M = {
    noModelCalls: false,
    agents: () => [
      { id: 'codex', name: 'Codex', state: 'ok' },
      { id: 'antigravity', name: 'Antigravity', state: 'ok' },
    ],
    session: (id) => (id === session.id ? session : null),
    sessionStatus: () => ({ key: session.busy ? 'running' : 'idle' }),
    activeMessageTarget: (_s, memberId, engine) =>
      engine === 'antigravity' && (!memberId || memberId === 'm_agy')
        ? { turnId: liveAgentMsg.turnId, message: liveAgentMsg, laneSessionId: 'lane_agy', taskId: 't_live' }
        : null,
    normPath: (p) => String(p || '').toLowerCase(),
    normalizeExecutionMode: (_e, mode) => mode || 'full',
    checkedExecutionMode: (_e, mode) => mode || 'full',
    send: async (sid, body) => {
      sends.push({ sid, body: JSON.parse(JSON.stringify(body)) });
      return { id: 'task_' + sends.length };
    },
    steer: async (sid, text, turnId) => {
      steers.push({ sid, text, turnId });
      return { delivery: { state: 'accepted' } };
    },
  };
  const MH = {
    MODE_INFO: { full: { label: '完全权限' }, project: { label: '项目权限' } },
    engineName: (id) => (id === 'antigravity' ? 'Antigravity' : id === 'codex' ? 'Codex' : String(id)),
  };

  const code =
    slice('    const memberMentionPattern =', '    /** 成员决定的设置') +
    '\n' +
    slice('    function sessionBusy()', '    /** 项目胶囊') +
    '\n' +
    slice('    function sendTip(delivery)', '    const attachmentPreviews =') +
    '\n' +
    slice('    function renderFoot()', '    function placeholder()') +
    '\n' +
    slice('    async function submit(sendOptions)', '    /* ---------- 事件 ---------- */') +
    '\nthis.parseSwarmTask = parseSwarmTask; this.draftAddress = draftAddress; this.resolveMentionMembers = resolveMentionMembers;' +
    '\nthis.syncMentionsFromInput = syncMentionsFromInput; this.steerable = steerable; this.groupDraftDelivery = groupDraftDelivery;' +
    '\nthis.sendTip = sendTip; this.renderFoot = renderFoot; this.submit = submit;';

  const env = {
    thread: true,
    local: null,
    opts: { sessionId: session.id },
    el: { isConnected: true },
    input,
    footEl,
    st,
    SP,
    M,
    MH,
    settings: { sendKey: 'enter' },
    esc: (v) => String(v ?? ''),
    getSession: () => session,
    spaceOf: () => space,
    curMember: () => space.members.find((m) => m.id === st.memberId) || null,
    historyCannotResume: () => false,
    teamById: () => null,
    isImageAttachment: () => false,
    imageProblem: () => '',
    spaceAllows: () => true,
    submissionContextKey: () => 'task:' + session.id,
    failedSubmissions: new Map(),
    attachmentUploads: new Map(),
    threadChoices: new Map(),
    draftTimer: null,
    clearTimeout,
    setError: (msg) => { if (msg) errors.push(msg); },
    warmComposerCatalogs: noop,
    renderFiles: noop,
    renderFoot: noop,
    renderBar: noop,
    renderAll: noop,
    grow: noop,
    closeMention: noop,
    saveDraft: noop,
    rememberDraft: () => ({}),
    persistDraft: noop,
    persistChoice: noop,
    applyMember: (m) => { st.memberId = m.id; st.groupAll = false; st.target = { kind: 'agent', id: m.engine }; },
    AbortController,
  };
  vm.runInNewContext(code, env);

  // 1. 1:1 parity with backend parseSwarmTask across positive & negative cases
  const vectors = [
    '摘录日志\n/swarm',
    'A  B\r\n  ／swarm \t\r\nC\r\n\r\nD',
    '\n/swarm  Run tests\nReview results',
    '/swarm',
    '\n/swarm\n',
    'board\n/swarm',
    '分析 @Codex 的输出\n/swarm\n按顺序检查',
    '示例\n~~~\n/swarm\n~~~\n/swarm\n执行',
    '@Codex /swarm 检查',
    '话题 /swarm',
    '讨论 /swarm 方案',
    '正文\n/swarm/path',
    '正文\n/swarming',
    '正文\n/swarm board',
    '正文\n/swarm @Codex',
    '正文\n/SWARM',
    '正文\n```\n/swarm\n```',
    '正文\n~~~\n/swarm\n~~~',
    '````txt\n```\n/swarm\n````',
    '正文\n> /swarm',
    '正文\n    /swarm',
    '正文\n\t/swarm',
    '正文\n`/swarm`',
    '正文\n/swarm `demo`',
  ];
  for (const sample of vectors) {
    assert.equal(env.parseSwarmTask(sample), backendGroupChat.parseSwarmTask(sample), `parity mismatch for ${JSON.stringify(sample)}`);
  }

  // 2. Non-standalone "@Codex /swarm 检查" returns null from parseSwarmTask and still triggers existing draftAddress error
  assert.equal(env.parseSwarmTask('@Codex /swarm 检查'), null);
  assert.match(env.draftAddress(space, '@Codex /swarm 检查')?.error || '', /swarm/);

  // 3. Multiline /swarm suppresses draftAddress, resolveMentionMembers, syncMentionsFromInput, steerable, split/broadcast footers
  input.value = '分析 @Codex 的输出\n/swarm\n按顺序检查';
  assert.equal(env.draftAddress(space, input.value), null);
  assert.deepEqual(Array.from(env.resolveMentionMembers(space, input.value)), []);
  st.mentionedMemberIds = ['m_codex'];
  st.addressNotice = 'split';
  env.syncMentionsFromInput();
  assert.deepEqual(Array.from(st.mentionedMemberIds), []);
  assert.equal(st.addressNotice, '');
  assert.equal(env.steerable(), false);
  const deliv = env.groupDraftDelivery(session);
  assert.equal(deliv.label, '发送给 Antigravity');
  assert.match(env.sendTip(deliv), /本轮完成后发送/);
  env.renderFoot();
  assert.doesNotMatch(footEl.innerHTML, /分段发给|同时发给|自由群聊/);
  assert.match(footEl.innerHTML, /蜂群模式/);

  // 4. False-positive fenced /swarm keeps steerable() live and @Codex split addressing intact
  input.value = '说明\n```\n/swarm\n```\n@Codex 检查';
  assert.equal(env.steerable().turnId, 'acp_turn_7');
  assert.equal(env.groupDraftDelivery(session).label, '分段发送给 Antigravity、Codex');
  assert.doesNotMatch(env.sendTip(env.groupDraftDelivery(session)), /本轮完成后发送/);

  // 5. Rapid-submit frozen queue capture with multiline /swarm: NO addressed, NO groupBroadcast, NO liveTurnAtClick
  let releaseActive;
  const activePromise = new Promise((resolve) => { releaseActive = resolve; });
  st._activeSubmission = activePromise;
  st.submissionCapture = { submissionId: 'sub_in_flight' };
  st._lastAccepted = true;
  input.value = '分析 @Codex 的输出\n/swarm\n按顺序检查';
  const queuedRun = env.submit();
  assert.equal(st._pendingQueue.length, 1);
  const frozenSingle = st._pendingQueue[0];
  assert.equal(frozenSingle.addressed, undefined);
  assert.equal(frozenSingle.groupBroadcast, undefined);
  assert.equal(frozenSingle.groupMembers, undefined);
  assert.equal(frozenSingle.liveTurnAtClick, null);
  assert.equal(frozenSingle.text, '分析 @Codex 的输出\n/swarm\n按顺序检查');

  // Queue a second rapid-submit while groupAll=true -> must NOT capture groupBroadcast or addressed, and must reject cleanly on drain
  st.groupAll = true;
  st.memberId = null;
  input.value = '分析 @Codex\n/swarm\n全员检查';
  env.submit();
  assert.equal(st._pendingQueue.length, 2);
  const frozenAll = st._pendingQueue[1];
  assert.equal(frozenAll.addressed, undefined);
  assert.equal(frozenAll.groupBroadcast, undefined);
  assert.equal(frozenAll.groupMembers, undefined);
  assert.equal(frozenAll.liveTurnAtClick, null);

  st._activeSubmission = null;
  st.submissionCapture = null;
  releaseActive();
  await queuedRun;

  // First frozen item dispatched as single Antigravity Swarm task (NOT steer, NOT broadcast, NOT split)
  assert.equal(steers.length, 0);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].body.engine, 'antigravity');
  assert.equal(sends[0].body.memberId, 'm_agy');
  assert.equal(sends[0].body.groupBroadcast, undefined);
  assert.equal(sends[0].body.groupMembers, undefined);
  assert.equal(sends[0].body.text, '分析 @Codex 的输出\n/swarm\n按顺序检查');
  // Second frozen item (captured under groupAll=true) rejected with Antigravity-member guidance
  assert.ok(errors.some((msg) => msg.includes('请在 /swarm 菜单选择一位 Antigravity 成员；草稿和附件已保留')), JSON.stringify(errors));
});
