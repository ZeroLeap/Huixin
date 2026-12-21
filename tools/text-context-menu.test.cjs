'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');

const ROOT = path.resolve(__dirname, '..');
const WEB = path.join(ROOT, 'v05');
const ORIGIN = 'http://127.0.0.1:4291';

const CHROME = [
  process.env.HUIXIN_CHROME_PATH,
  process.env.MH_CHROME_PATH,
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => p && fs.existsSync(p));

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAGXRFWHRTb2Z0d2FyZQBBZG9iZSBJbWFnZVJlYWR5ccllPAAAABhJREFUeNpi+M/AQATg+E80YGCgHAAEGAA7pQER/n53aQAAAABJRU5ErkJggg==',
  'base64'
);

function makeFixture() {
  const project = 'C:/synthetic/text-ctx-menu';
  const now = Date.now();
  const iso = (msAgo) => new Date(now - msAgo).toISOString();
  const engines = {
    codex: { id: 'codex', found: true, enabled: true, protocol: 'codex', capabilities: { executionModes: ['full'], mcp: true } },
    claude: { id: 'claude', found: true, enabled: true, protocol: 'claude', capabilities: { executionModes: ['full'], mcp: true } },
  };
  const space = {
    id: 'team-ctx',
    name: '右键体验小组',
    color: '#c06035',
    revision: 1,
    folders: [project],
    primaryFolder: project,
    mode: 'free',
    members: [
      { id: 'm-cx', name: '架构师', role: '架构', model: 'gpt-5.4', engine: 'codex', color: '#3b76f6' },
      { id: 'm-cl', name: '审查员', role: '审查', model: 'claude-opus-4-6', engine: 'claude', color: '#7c5cff' },
    ],
  };

  const replyText = [
    '第一行核查结论：右键菜单在选中文字时保持选区高亮不丢失。',
    '',
    '第二行补充细节：支持引用到输入框并自动附带发送者标识。',
    '',
    '参考文档见 [Huixin Docs](https://example.com/huixin-docs) 获取更多说明。',
    '',
    '```js',
    'const greeting = "hello huixin";',
    'console.log(greeting);',
    '```',
  ].join('\n');

  const sessions = {
    's-main': {
      id: 's-main',
      title: '文本右键菜单主线程',
      spaceId: null,
      project,
      engine: 'codex',
      busy: false,
      rev: 3,
      updatedAt: iso(10000),
      lastActivityAt: iso(10000),
      messages: [
        {
          id: 'u-1',
          role: 'user',
          text: '请帮我核查这段接口说明并给出示例代码。',
          attachments: [
            { id: 'a_0123456789abcdef', kind: 'image', name: 'spec-shot.png', mime: 'image/png', preview: '/api/files/a_0123456789abcdef' },
          ],
          createdAt: iso(40000),
        },
        {
          id: 'a-1',
          role: 'agent',
          engine: 'codex',
          model: 'gpt-5.4',
          status: 'completed',
          startedAt: iso(35000),
          finishedAt: iso(30000),
          createdAt: iso(35000),
          text: replyText,
        },
      ],
    },
    's-second': {
      id: 's-second',
      title: '侧栏对照会话',
      spaceId: null,
      project,
      engine: 'claude',
      busy: false,
      rev: 2,
      updatedAt: iso(50000),
      lastActivityAt: iso(50000),
      messages: [
        { id: 'u-2', role: 'user', text: '对照会话提问', createdAt: iso(55000) },
        { id: 'a-2', role: 'agent', engine: 'claude', status: 'completed', text: '对照会话回复', createdAt: iso(52000) },
      ],
    },
    's-group': {
      id: 's-group',
      title: '群聊引用验证',
      spaceId: space.id,
      project,
      memberId: 'm-cx',
      engine: 'codex',
      groupTargetMode: 'all',
      busy: false,
      rev: 4,
      groupLanes: { 'm-cx': 'lane-cx', 'm-cl': 'lane-cl' },
      updatedAt: iso(20000),
      lastActivityAt: iso(20000),
      messages: [
        { id: 'gu-1', role: 'user', text: '请分别给出建议', groupTargetMode: 'all', groupRoundId: 'gr1', createdAt: iso(30000) },
        {
          id: 'ga-1',
          role: 'agent',
          engine: 'codex',
          model: 'gpt-5.4',
          memberId: 'm-cx',
          laneSessionId: 'lane-cx',
          memberSnapshot: { memberId: 'm-cx', name: '架构师', engine: 'codex', role: '架构' },
          groupTurn: { roundId: 'gr1', triggerUserMessageId: 'gu-1', targetMemberId: 'm-cx' },
          status: 'completed',
          createdAt: iso(25000),
          finishedAt: iso(22000),
          text: '建议采用单事件委托与严格非干扰守卫。',
        },
      ],
    },
    'lane-cx': {
      id: 'lane-cx',
      parentSessionId: 's-group',
      spaceId: space.id,
      project,
      memberId: 'm-cx',
      engine: 'codex',
      busy: false,
      groupLane: { parentSessionId: 's-group', memberId: 'm-cx' },
      messages: [],
    },
    'lane-cl': {
      id: 'lane-cl',
      parentSessionId: 's-group',
      spaceId: space.id,
      project,
      memberId: 'm-cl',
      engine: 'claude',
      busy: false,
      groupLane: { parentSessionId: 's-group', memberId: 'm-cl' },
      messages: [],
    },
  };

  const projects = { 'p-ctx': { id: 'p-ctx', path: project, label: '彗心测试工程', pinned: true } };
  return { engines, space, sessions, projects, replyText };
}

async function mountApp(t, { hash = '#/task/s-main', space = null, viewport = { width: 1440, height: 900 } } = {}) {
  const fx = makeFixture();
  const browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--disable-background-networking'],
  });
  t.after(() => browser.close());
  const context = await browser.newContext({
    viewport,
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.addInitScript(({ initSpace }) => {
    localStorage.setItem('mh-v05-prefs', JSON.stringify({ theme: 'light', surface: 'cupertino', space: initSpace, sidebar: 'open', motion: 'reduced' }));
    window.__copiedTexts = [];
    window.__clipboardReadValue = 'PASTE_FROM_CLIPBOARD';
    window.__clipboardReadBlocked = false;
    window.__openedUrls = [];
    window.open = (url, target, features) => {
      window.__openedUrls.push({ url: String(url || ''), target, features });
      return null;
    };
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        async writeText(text) {
          window.__copiedTexts.push(String(text));
        },
        async readText() {
          if (window.__clipboardReadBlocked) throw new DOMException('Permission denied', 'NotAllowedError');
          return String(window.__clipboardReadValue);
        },
      },
    });
  }, { initSpace: space });

  await context.route('**/*', (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== ORIGIN) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname === '/api/files/a_0123456789abcdef') {
      return route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG });
    }
    if (url.pathname.startsWith('/api/')) {
      const sub = url.pathname.slice(5);
      if (sub === 'capabilities') return route.fulfill({ json: { spaces: { supported: true } } });
      if (sub === 'spaces') return route.fulfill({ json: { spaces: [fx.space] } });
      if (sub === 'state') {
        return route.fulfill({
          json: {
            sessions: fx.sessions,
            spaces: { [fx.space.id]: fx.space },
            tasks: {},
            workflows: {},
            ui: {},
            settings: { theme: 'light', defaultEngine: 'codex' },
            projects: fx.projects,
            connections: fx.engines,
          },
        });
      }
      if (sub === 'sessions') return route.fulfill({ json: { sessions: Object.values(fx.sessions) } });
      if (sub === 'projects') return route.fulfill({ json: { projects: Object.values(fx.projects) } });
      if (sub === 'connections') return route.fulfill({ json: { connections: Object.values(fx.engines) } });
      const sMatch = /^sessions\/([^/]+)$/.exec(sub);
      if (sMatch && fx.sessions[sMatch[1]]) return route.fulfill({ json: fx.sessions[sMatch[1]] });
      if (/^sessions\/[^/]+\/artifacts$/.test(sub)) return route.fulfill({ json: { artifacts: [] } });
      if (/^sessions\/[^/]+\/changes$/.test(sub)) return route.fulfill({ json: { turns: [], files: [] } });
      if (/^sessions\/[^/]+\/files$/.test(sub)) return route.fulfill({ json: { path: '', items: [] } });
      return route.fulfill({ json: {} });
    }
    const file = path.resolve(WEB, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return file.startsWith(WEB + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
  });

  await page.goto(ORIGIN + '/' + hash, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.MH && window.MH.model && window.MH.model.ready);
  return { page, errors, fx };
}

test('Real Chrome E2E: Selected multi-line text in chat message keeps selection, copies, quotes to composer, and selects block', {
  timeout: 60000,
  skip: !CHROME && 'Chrome unavailable',
}, async (t) => {
  const { page, errors } = await mountApp(t, { hash: '#/task/s-main' });
  await page.locator('.am[data-mid="a-1"] .am-text p').first().waitFor({ state: 'visible', timeout: 10000 });
  // Wait for attachment image above a-1 to finish loading so message layout is stable
  await page.waitForFunction(() => {
    const img = document.querySelector('.um[data-mid="u-1"] .um-img img');
    return img && img.complete && img.naturalWidth > 0;
  }, { timeout: 5000 });

  // Select multi-line text spanning the first two paragraphs of agent message a-1
  const selectedExpected = await page.evaluate(() => {
    const ps = document.querySelectorAll('.am[data-mid="a-1"] .am-text p');
    const range = document.createRange();
    range.setStart(ps[0].firstChild, 0);
    range.setEnd(ps[1].firstChild, ps[1].firstChild.nodeValue.length);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    return sel.toString();
  });
  assert.ok(selectedExpected.includes('第一行核查结论') && selectedExpected.includes('第二行补充细节'));

  // Right-click inside the first paragraph while selection is active
  const firstP = page.locator('.am[data-mid="a-1"] .am-text p').first();
  await firstP.click({ button: 'right', position: { x: 24, y: 12 } });
  await page.locator('.menu.mh-compact.mh-text-ctx-menu').waitFor({ state: 'visible', timeout: 3000 });

  const openInfo = await page.evaluate(() => {
    const menu = document.querySelector('.menu.mh-compact.mh-text-ctx-menu');
    const items = Array.from(menu.querySelectorAll('.menu-item')).map((row) => ({
      title: row.querySelector('.mi-title')?.textContent.trim() || '',
      short: row.querySelector('.mi-short')?.textContent.trim() || '',
      disabled: row.getAttribute('aria-disabled') === 'true',
    }));
    const sel = window.getSelection();
    return {
      items,
      selText: sel ? sel.toString() : '',
      selCollapsed: sel ? sel.isCollapsed : true,
      zIndex: parseInt(getComputedStyle(menu).zIndex, 10),
    };
  });

  assert.equal(openInfo.selCollapsed, false, 'opening text context menu must NOT clear active text selection highlight');
  assert.equal(openInfo.selText, selectedExpected, 'exact multi-line selection must stay intact while menu is open');
  assert.equal(openInfo.zIndex, 1200, 'text context menu z-index must be 1200');

  const titles = openInfo.items.map((x) => x.title);
  assert.deepEqual(titles, ['复制', '引用到输入框', '复制整条回复', '全选当前块']);
  assert.equal(openInfo.items[0].short, 'Ctrl+C');
  assert.equal(openInfo.items[3].short, 'Ctrl+A');

  // Click 复制 -> copies exact multi-line text and shows toast
  await page.locator('.menu.mh-text-ctx-menu .menu-item', { hasText: '复制' }).first().click();
  await page.waitForFunction(() => window.__copiedTexts.length === 1, { timeout: 3000 });
  assert.equal(await page.evaluate(() => window.__copiedTexts[0]), selectedExpected);
  assert.match(await page.locator('.toast').last().innerText(), /已复制选中内容/);

  // Re-open on same selection -> click 引用到输入框 -> inserts clean `> ...` quote & focuses composer
  await firstP.click({ button: 'right', position: { x: 24, y: 12 } });
  await page.locator('.menu.mh-text-ctx-menu').waitFor({ state: 'visible', timeout: 3000 });
  await page.locator('.menu.mh-text-ctx-menu .menu-item', { hasText: '引用到输入框' }).click();

  const quoteResult = await page.evaluate(() => {
    const inp = document.querySelector('.cmp-input');
    return {
      value: inp ? inp.value : '',
      focused: document.activeElement === inp,
    };
  });
  assert.equal(quoteResult.focused, true, 'quoting must focus .cmp-input');
  assert.match(quoteResult.value, /^> 第一行核查结论/m);
  assert.match(quoteResult.value, /^> 第二行补充细节/m);
  assert.match(await page.locator('.toast').last().innerText(), /已引用到输入框/);

  // Re-select a single word, right-click directly on the range, click 全选当前块 -> selects entire .am-text block
  const wordRect = await page.evaluate(() => {
    const p = document.querySelector('.am[data-mid="a-1"] .am-text p');
    p.scrollIntoView({ block: 'center' });
    const r = document.createRange();
    r.setStart(p.firstChild, 0);
    r.setEnd(p.firstChild, 4);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
    const b = r.getBoundingClientRect();
    return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
  });
  await page.mouse.click(wordRect.x, wordRect.y, { button: 'right' });
  await page.locator('.menu.mh-text-ctx-menu .menu-item', { hasText: '全选当前块' }).click();
  const blockSel = await page.evaluate(() => window.getSelection().toString());
  assert.ok(blockSel.includes('第一行核查结论') && blockSel.includes('Huixin Docs') && blockSel.includes('hello huixin'));

  // Group chat quoting detects team member name (架构师)
  await page.evaluate(() => { location.hash = '#/task/s-group'; });
  await page.locator('.am[data-mid="ga-1"] .am-text p').first().waitFor({ state: 'visible', timeout: 10000 });
  await page.evaluate(() => {
    const p = document.querySelector('.am[data-mid="ga-1"] .am-text p');
    const r = document.createRange();
    r.selectNodeContents(p);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
  });
  const gpBox = await page.locator('.am[data-mid="ga-1"] .am-text p').first().boundingBox();
  await page.mouse.click(gpBox.x + 20, gpBox.y + gpBox.height / 2, { button: 'right' });
  await page.locator('.menu.mh-text-ctx-menu .menu-item', { hasText: '引用到输入框' }).click();
  const groupQuote = await page.evaluate(() => document.querySelector('.cmp-input')?.value || '');
  assert.match(groupQuote, /> 引用 架构师：/);
  assert.match(groupQuote, /> 建议采用单事件委托与严格非干扰守卫。/);

  assert.deepEqual(errors, []);
});

test('Real Chrome E2E: Editable textarea (.cmp-input) cut, copy, paste, delete, select-all, undo/redo, password & macOS hints', {
  timeout: 60000,
  skip: !CHROME && 'Chrome unavailable',
}, async (t) => {
  const { page, errors } = await mountApp(t, { hash: '#/task/s-main' });
  const input = page.locator('.cmp-input');
  await input.waitFor({ state: 'visible', timeout: 10000 });

  await page.evaluate(() => {
    window.__inputEventCount = 0;
    document.querySelector('.cmp-input').addEventListener('input', () => { window.__inputEventCount++; });
  });

  // 1. Empty textarea -> cut/copy/del/select-all disabled, paste enabled
  await input.click({ button: 'right' });
  await page.locator('.menu.mh-text-ctx-menu').waitFor({ state: 'visible', timeout: 3000 });
  const emptyRows = await page.evaluate(() => Array.from(document.querySelectorAll('.menu.mh-text-ctx-menu .menu-item')).map((row) => ({
    title: row.querySelector('.mi-title')?.textContent.trim(),
    short: row.querySelector('.mi-short')?.textContent.trim(),
    disabled: row.getAttribute('aria-disabled') === 'true',
  })));
  assert.deepEqual(emptyRows, [
    { title: '剪切', short: 'Ctrl+X', disabled: true },
    { title: '复制', short: 'Ctrl+C', disabled: true },
    { title: '粘贴', short: 'Ctrl+V', disabled: false },
    { title: '删除', short: 'Del', disabled: true },
    { title: '全选', short: 'Ctrl+A', disabled: true },
    { title: '撤销', short: 'Ctrl+Z', disabled: false },
    { title: '重做', short: 'Ctrl+Y', disabled: false },
  ]);

  // Escape closes menu cleanly
  await page.keyboard.press('Escape');
  await page.locator('.menu.mh-text-ctx-menu').waitFor({ state: 'detached', timeout: 3000 });

  // 2. Fill text and select middle slice -> Cut removes slice, copies it, fires `input`
  await input.fill('Hello Huixin World');
  await page.evaluate(() => {
    const ta = document.querySelector('.cmp-input');
    ta.focus();
    ta.setSelectionRange(6, 12); // "Huixin"
    window.__inputEventCount = 0;
  });
  // Right-click directly over the selected word "Huixin" so Chromium preserves selection
  await input.click({ button: 'right', position: { x: 56, y: 14 } });
  await page.locator('.menu.mh-text-ctx-menu').waitFor({ state: 'visible', timeout: 3000 });
  await page.locator('.menu.mh-text-ctx-menu .menu-item', { hasText: '剪切' }).click();
  await page.waitForFunction(() => window.__copiedTexts.includes('Huixin'), { timeout: 3000 });

  const afterCut = await page.evaluate(() => ({
    value: document.querySelector('.cmp-input').value,
    inputEvents: window.__inputEventCount,
  }));
  assert.equal(afterCut.value, 'Hello  World');
  assert.ok(afterCut.inputEvents >= 1, 'cut must dispatch input event');

  // 3. Paste inserts clipboard text at caret and fires `input`
  await page.evaluate(() => {
    window.__clipboardReadValue = ' 彗心';
    window.__inputEventCount = 0;
  });
  await input.click({ button: 'right' });
  await page.locator('.menu.mh-text-ctx-menu .menu-item', { hasText: '粘贴' }).click();
  await page.waitForFunction(() => document.querySelector('.cmp-input').value === 'Hello  World 彗心', { timeout: 3000 });
  assert.ok(await page.evaluate(() => window.__inputEventCount >= 1), 'paste must dispatch input event');

  // 3b. Delete removes selected range and fires `input`
  await page.evaluate(() => {
    const ta = document.querySelector('.cmp-input');
    ta.focus();
    ta.setSelectionRange(0, 5); // "Hello"
    window.__inputEventCount = 0;
  });
  await input.click({ button: 'right', position: { x: 24, y: 14 } });
  await page.locator('.menu.mh-text-ctx-menu .menu-item', { hasText: '删除' }).click();
  await page.waitForFunction(() => document.querySelector('.cmp-input').value === '  World 彗心', { timeout: 3000 });
  assert.ok(await page.evaluate(() => window.__inputEventCount >= 1), 'delete must dispatch input event');

  // 4. Select-all selects entire textarea value
  await input.click({ button: 'right' });
  await page.locator('.menu.mh-text-ctx-menu .menu-item', { hasText: '全选' }).click();
  const selAllState = await page.evaluate(() => {
    const ta = document.querySelector('.cmp-input');
    return { start: ta.selectionStart, end: ta.selectionEnd, len: ta.value.length, focused: document.activeElement === ta };
  });
  assert.equal(selAllState.start, 0);
  assert.equal(selAllState.end, selAllState.len);
  assert.equal(selAllState.focused, true);

  // 5. Clipboard read permission denied -> graceful toast
  await page.evaluate(() => { window.__clipboardReadBlocked = true; });
  await input.click({ button: 'right' });
  await page.locator('.menu.mh-text-ctx-menu .menu-item', { hasText: '粘贴' }).click();
  await page.waitForFunction(
    () => Array.from(document.querySelectorAll('.toast')).some((n) => n.textContent.includes('请使用 Ctrl+V 粘贴（当前环境未授予剪贴板读取权限）')),
    { timeout: 3000 }
  );

  // 6. Password input disables cut & copy even when selected, and macOS shortcut hints render ⌘ / ⇧⌘Z
  await page.evaluate(() => {
    window.MH.isMac = true;
    const pwd = document.createElement('input');
    pwd.id = 'test-pwd';
    pwd.type = 'password';
    pwd.value = 'secret123';
    pwd.style.cssText = 'position:fixed;left:40px;top:40px;z-index:500;';
    document.body.appendChild(pwd);
    pwd.focus();
    pwd.select();
  });
  await page.locator('#test-pwd').click({ button: 'right' });
  await page.locator('.menu.mh-text-ctx-menu').waitFor({ state: 'visible', timeout: 3000 });
  const pwdRows = await page.evaluate(() => Array.from(document.querySelectorAll('.menu.mh-text-ctx-menu .menu-item')).map((row) => ({
    title: row.querySelector('.mi-title')?.textContent.trim(),
    short: row.querySelector('.mi-short')?.textContent.trim(),
    disabled: row.getAttribute('aria-disabled') === 'true',
  })));
  assert.equal(pwdRows[0].short, '⌘X');
  assert.equal(pwdRows[0].disabled, true, 'cut disabled on password');
  assert.equal(pwdRows[1].short, '⌘C');
  assert.equal(pwdRows[1].disabled, true, 'copy disabled on password');
  assert.equal(pwdRows[6].short, '⇧⌘Z');
  await page.keyboard.press('Escape');
  await page.evaluate(() => { window.MH.isMac = false; });

  // 7. contenteditable="true" supports cut/select-all and dispatches input
  await page.evaluate(() => {
    const ce = document.createElement('div');
    ce.id = 'test-ce';
    ce.contentEditable = 'true';
    ce.textContent = 'EditableRichText';
    ce.style.cssText = 'position:fixed;left:40px;top:110px;width:200px;height:32px;z-index:500;background:#fff;';
    document.body.appendChild(ce);
    window.__ceInputCount = 0;
    ce.addEventListener('input', () => { window.__ceInputCount++; });
    ce.focus();
    const r = document.createRange();
    r.setStart(ce.firstChild, 0);
    r.setEnd(ce.firstChild, 8); // "Editable"
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
  });
  await page.locator('#test-ce').click({ button: 'right', position: { x: 20, y: 12 } });
  await page.locator('.menu.mh-text-ctx-menu').waitFor({ state: 'visible', timeout: 3000 });
  // ArrowDown + Enter activates first enabled item (剪切) while focus:false
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.getElementById('test-ce').textContent === 'RichText', { timeout: 3000 });
  assert.ok(await page.evaluate(() => window.__ceInputCount >= 1), 'contenteditable cut dispatches input');

  assert.deepEqual(errors, []);
});

test('Real Chrome E2E: Mode C (code block, link, user bubble, right-panel preview), non-interference guards, and viewport clamping', {
  timeout: 60000,
  skip: !CHROME && 'Chrome unavailable',
}, async (t) => {
  const { page, errors } = await mountApp(t, { hash: '#/task/s-main' });
  await page.locator('.am[data-mid="a-1"] .code-block pre code').waitFor({ state: 'visible', timeout: 10000 });

  // 1. Code block right-click -> 复制整段代码 copies clean code
  await page.locator('.am[data-mid="a-1"] .code-block pre code').click({ button: 'right' });
  await page.locator('.menu.mh-text-ctx-menu').waitFor({ state: 'visible', timeout: 3000 });
  const codeTitles = await page.locator('.menu.mh-text-ctx-menu .mi-title').allInnerTexts();
  assert.ok(codeTitles.includes('复制整段代码') && codeTitles.includes('全选代码'));
  await page.locator('.menu.mh-text-ctx-menu .menu-item', { hasText: '复制整段代码' }).click();
  await page.waitForFunction(() => window.__copiedTexts.some((t) => t.includes('const greeting = "hello huixin";')), { timeout: 3000 });
  const copiedCode = await page.evaluate(() => window.__copiedTexts[window.__copiedTexts.length - 1]);
  assert.equal(copiedCode, 'const greeting = "hello huixin";\nconsole.log(greeting);');

  // 2. Link right-click -> 打开链接 & 复制链接
  await page.locator('.am[data-mid="a-1"] a[href="https://example.com/huixin-docs"]').click({ button: 'right' });
  await page.locator('.menu.mh-text-ctx-menu').waitFor({ state: 'visible', timeout: 3000 });
  const linkTitles = await page.locator('.menu.mh-text-ctx-menu .mi-title').allInnerTexts();
  assert.ok(linkTitles.includes('打开链接') && linkTitles.includes('复制链接'));
  await page.locator('.menu.mh-text-ctx-menu .menu-item', { hasText: '复制链接' }).click();
  await page.waitForFunction(() => window.__copiedTexts.includes('https://example.com/huixin-docs'), { timeout: 3000 });

  // 2b. Agent reply right-click (no selection) -> 复制整条回复 (no Ctrl+C hint), 引用追问, 全选消息内容
  await page.evaluate(() => window.getSelection().removeAllRanges());
  await page.locator('.am[data-mid="a-1"] .am-text p').first().click({ button: 'right', position: { x: 20, y: 10 } });
  await page.locator('.menu.mh-text-ctx-menu').waitFor({ state: 'visible', timeout: 3000 });
  const amRows = await page.evaluate(() => Array.from(document.querySelectorAll('.menu.mh-text-ctx-menu .menu-item')).map((row) => ({
    title: row.querySelector('.mi-title')?.textContent.trim(),
    short: row.querySelector('.mi-short')?.textContent.trim() || '',
  })));
  assert.deepEqual(amRows, [
    { title: '复制整条回复', short: '' },
    { title: '引用追问', short: '' },
    { title: '全选消息内容', short: '' },
  ]);
  await page.keyboard.press('Escape');
  await page.locator('.menu.mh-text-ctx-menu').waitFor({ state: 'detached', timeout: 3000 });

  // 2c. Random empty chrome with no selection stays quiet (defaultPrevented === false)
  const chromePrevented = await page.evaluate(() => {
    const ch = document.getElementById('chrome');
    const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 400, clientY: 16 });
    ch.dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  assert.equal(chromePrevented, false, 'empty chrome right-click must not be hijacked');

  // 3. User bubble right-click -> 填入输入框 populates composer
  await page.locator('.um[data-mid="u-1"] .um-bubble').click({ button: 'right' });
  await page.locator('.menu.mh-text-ctx-menu').waitFor({ state: 'visible', timeout: 3000 });
  const umTitles = await page.locator('.menu.mh-text-ctx-menu .mi-title').allInnerTexts();
  assert.deepEqual(umTitles, ['复制消息', '填入输入框', '全选消息内容']);
  await page.locator('.menu.mh-text-ctx-menu .menu-item', { hasText: '填入输入框' }).click();
  assert.equal(await page.locator('.cmp-input').inputValue(), '请帮我核查这段接口说明并给出示例代码。');

  // 4. Right-panel document preview (.pn-md) -> 复制全文 & 全选内容
  await page.evaluate(() => {
    const app = document.getElementById('app');
    if (app) app.dataset.panel = 'open';
    const slot = document.getElementById('panel-slot');
    slot.setAttribute('aria-hidden', 'false');
    slot.innerHTML =
      '<aside class="panel">' +
        '<div class="pn-body" style="padding:16px">' +
          '<div class="pn-md"><h3>文档预览标题</h3><p>右侧预览区正文内容。</p></div>' +
        '</div>' +
      '</aside>';
  });
  await page.locator('.panel .pn-md p').click({ button: 'right' });
  await page.locator('.menu.mh-text-ctx-menu').waitFor({ state: 'visible', timeout: 3000 });
  const pnTitles = await page.locator('.menu.mh-text-ctx-menu .mi-title').allInnerTexts();
  assert.deepEqual(pnTitles, ['复制全文', '全选内容']);
  await page.locator('.menu.mh-text-ctx-menu .menu-item', { hasText: '复制全文' }).click();
  await page.waitForFunction(() => window.__copiedTexts.some((t) => t.includes('右侧预览区正文内容')), { timeout: 3000 });

  // 5. Image right-click must still open .img-ctx-menu (NEVER overridden by .mh-text-ctx-menu)
  await page.locator('.um[data-mid="u-1"] .um-img').click({ button: 'right' });
  await page.locator('.menu.img-ctx-menu').waitFor({ state: 'visible', timeout: 3000 });
  assert.equal(await page.locator('.menu.mh-text-ctx-menu').count(), 0, 'image context menu must retain 100% precedence');
  await page.keyboard.press('Escape');
  await page.locator('.menu.img-ctx-menu').waitFor({ state: 'detached', timeout: 3000 });

  // 6. Sidebar session row right-click must still open .mh-task-menu (NEVER overridden)
  const sbRow = page.locator('#sidebar [data-session="s-second"]').first();
  await sbRow.waitFor({ state: 'visible', timeout: 5000 });
  await sbRow.click({ button: 'right' });
  await page.locator('.menu.mh-task-menu').waitFor({ state: 'visible', timeout: 3000 });
  assert.equal(await page.locator('.menu.mh-text-ctx-menu').count(), 0, 'sidebar session menu must retain 100% precedence');
  await page.keyboard.press('Escape');
  await page.locator('.menu.mh-task-menu').waitFor({ state: 'detached', timeout: 3000 });

  // 7. Shift+Right-Click escape hatch must NOT open .mh-text-ctx-menu or prevent default
  const shiftDefaultPrevented = await page.evaluate(() => {
    const ta = document.querySelector('.cmp-input');
    const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, shiftKey: true, clientX: 200, clientY: 200 });
    ta.dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  assert.equal(shiftDefaultPrevented, false, 'Shift+Right-Click must pass through to browser');
  assert.equal(await page.locator('.menu.mh-text-ctx-menu').count(), 0);

  // 8. Terminal (.xterm / .pn-term) guard must NOT open .mh-text-ctx-menu
  const termPrevented = await page.evaluate(() => {
    const term = document.createElement('div');
    term.className = 'xterm';
    term.textContent = '$ ls -la';
    term.style.cssText = 'position:fixed;left:40px;top:120px;width:200px;height:60px;';
    document.body.appendChild(term);
    const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 140 });
    term.dispatchEvent(ev);
    term.remove();
    return ev.defaultPrevented;
  });
  assert.equal(termPrevented, false, 'terminal right-click must not be hijacked');

  // 9. Bottom-right viewport edge clamping + zero shortcut clipping
  await page.evaluate(() => {
    const edgeTa = document.createElement('textarea');
    edgeTa.id = 'edge-ta';
    edgeTa.value = 'Bottom-right edge test';
    edgeTa.style.cssText = 'position:fixed;right:2px;bottom:2px;width:120px;height:40px;z-index:500;';
    document.body.appendChild(edgeTa);
    edgeTa.focus();
    edgeTa.setSelectionRange(0, 6);
  });
  const vw = 1440;
  const vh = 900;
  await page.mouse.click(vw - 5, vh - 5, { button: 'right' });
  await page.locator('.menu.mh-compact.mh-text-ctx-menu').waitFor({ state: 'visible', timeout: 3000 });

  const clampAudit = await page.evaluate(() => {
    const menu = document.querySelector('.menu.mh-compact.mh-text-ctx-menu');
    const r = menu.getBoundingClientRect();
    const shorts = Array.from(menu.querySelectorAll('.mi-short')).map((el) => {
      const sr = el.getBoundingClientRect();
      return { text: el.textContent.trim(), right: sr.right, left: sr.left, width: sr.width };
    });
    return {
      left: r.left,
      top: r.top,
      right: r.right,
      bottom: r.bottom,
      scrollWidth: menu.scrollWidth,
      clientWidth: menu.clientWidth,
      shorts,
    };
  });
  assert.ok(clampAudit.left >= 8, `left (${clampAudit.left}) >= 8`);
  assert.ok(clampAudit.top >= 8, `top (${clampAudit.top}) >= 8`);
  assert.ok(clampAudit.right <= vw - 8 + 1, `right (${clampAudit.right}) <= ${vw - 8}`);
  assert.ok(clampAudit.bottom <= vh - 8 + 1, `bottom (${clampAudit.bottom}) <= ${vh - 8}`);
  assert.ok(clampAudit.scrollWidth <= clampAudit.clientWidth + 1, 'no horizontal overflow inside menu');
  for (const s of clampAudit.shorts) {
    assert.ok(s.width > 0 && s.right <= clampAudit.right + 0.5, `shortcut "${s.text}" must not clip past menu right edge`);
  }

  assert.deepEqual(errors, []);
});
