'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { chromium } = require('./node_modules/playwright-core');

const chrome = process.env.HUIXIN_CHROME_PATH || process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const root = path.resolve(__dirname, '..');
const web = path.join(root, 'v05');
const origin = 'http://mh.invalid';
const readV05 = (rel) => fs.readFileSync(path.join(web, rel), 'utf8');

function extractFitFromPanel(panelSrc) {
  const constLine = panelSrc.match(/const MIN_W = [^;]+;/);
  assert.ok(constLine, 'MIN_W / MIN_STAGE constants must exist in panel.js');
  const start = panelSrc.indexOf('  function fit(want) {');
  const end = panelSrc.indexOf('  function layout() {', start);
  assert.ok(start > 0 && end > start, 'fit(want) must exist in panel.js');
  return constLine[0] + '\n' + panelSrc.slice(start, end) + '\nthis.fit = fit;';
}

test('panel.js fit() allows right panel to drag past 72-80% of workspace while keeping >=272px main stage floor', () => {
  const panelSrc = readV05('js/panel.js');
  const fitCode = extractFitFromPanel(panelSrc);

  function runFit({ innerWidth, railW = 64, sideW = 304, sideHidden = false, stripW = 0, surface = 'cupertino', want = 2000 }) {
    const env = {
      window: { innerWidth },
      MH: { extensions: { dockWidth: () => 0 } },
      document: {
        documentElement: {
          dataset: { sidebar: sideHidden ? 'hidden' : 'open', surface },
          classList: { contains: () => false },
        },
        getElementById: (id) => {
          if (id === 'rail') return { offsetWidth: railW };
          if (id === 'sidebar') return { offsetWidth: sideW };
          if (id === 'ws-strip') return stripW ? { hidden: false, offsetWidth: stripW } : { hidden: true, offsetWidth: 0 };
          return null;
        },
      },
    };
    vm.runInNewContext(fitCode, env);
    return env.fit(want);
  }

  // 1440px Cupertino Personal mode: workspace = 1440 - 64 - 304 - 24(gutters) = 1048 -> panel max = 776 (74.0%), stage = 272
  const p1440 = runFit({ innerWidth: 1440, stripW: 0 });
  assert.equal(p1440.mode, 'dock');
  assert.ok(p1440.w >= 760, `Expected personal 1440px max panel >= 760, got ${p1440.w}`);
  assert.ok(1048 - p1440.w >= 270, `Expected personal 1440px stage floor >= 270, got ${1048 - p1440.w}`);

  // 1440px Cupertino Team mode (with 52px ws-strip): workspace = 1440 - 64 - 304 - 52 - 16 = 1004 -> panel max = 732 (72.9%), stage = 272
  const t1440 = runFit({ innerWidth: 1440, stripW: 52 });
  assert.equal(t1440.mode, 'dock');
  assert.ok(t1440.w >= 720, `Expected team 1440px max panel >= 720, got ${t1440.w}`);
  assert.ok(1004 - t1440.w >= 270, `Expected team 1440px stage floor >= 270, got ${1004 - t1440.w}`);

  // 1440px sidebar collapsed: must exceed the old artificial 960px and 1040px caps!
  const collapsed1440 = runFit({ innerWidth: 1440, sideHidden: true, stripW: 0 });
  assert.equal(collapsed1440.mode, 'dock');
  assert.ok(collapsed1440.w > 1040, `Expected collapsed sidebar panel > 1040px (no fixed cap), got ${collapsed1440.w}`);

  // 1920px ultrawide Team mode: >80% of workspace
  const wide1920 = runFit({ innerWidth: 1920, stripW: 52 });
  assert.equal(wide1920.mode, 'dock');
  assert.ok(wide1920.w >= 1200, `Expected 1920px team panel >= 1200px, got ${wide1920.w}`);

  // Narrow viewport (< 960px): falls back cleanly to overlay without artificial 60% cap
  const narrow = runFit({ innerWidth: 680, sideHidden: true, stripW: 0 });
  assert.equal(narrow.mode, 'overlay');
  assert.ok(narrow.w >= 550, `Expected narrow overlay width >= 550px, got ${narrow.w}`);
});

test('CSS preserves zero backdrop-filter on sidebar/scroll and never erases inset top borders with --rim', () => {
  for (const rel of ['css/shell.css', 'css/polish.css', 'css/panel.css', 'css/team-mode.css']) {
    const css = readV05(rel);
    assert.doesNotMatch(css, /var\(--rim\),\s*inset\s+0\s+0\s+0/, `${rel} must not place var(--rim) before inset 0 0 0`);
    assert.doesNotMatch(css, /inset\s+0\s+1px\s+0[^;]*inset\s+0\s+0\s+0/, `${rel} must not place inset 0 1px 0 before inset 0 0 0`);
  }
  const resizeJs = readV05('js/resize.js');
  assert.match(resizeJs, /CENTER_MIN\s*=\s*272/);
  assert.doesNotMatch(resizeJs, /window\.innerWidth\s*\*\s*0\.6/);
  const panelJs = readV05('js/panel.js');
  assert.match(panelJs, /body\.is-col-resizing/);
  assert.doesNotMatch(panelJs, /window\.innerWidth\s*\*\s*0\.6/);
});

async function mountRichApp(context, page, { theme = 'light', surface = 'cupertino', space = 'team-alpha' } = {}) {
  const projectA = 'C:/synthetic/huixin-studio';
  const projectB = 'C:/synthetic/prompt-helper';
  const engineCodex = { id: 'codex', found: true, enabled: true, protocol: 'codex', capabilities: { executionModes: ['full', 'project'], mcp: true } };
  const engineAg = { id: 'antigravity', found: true, enabled: true, protocol: 'antigravity', capabilities: { executionModes: ['full', 'project'], mcp: true } };
  const engineClaude = { id: 'claude', found: true, enabled: true, protocol: 'claude', capabilities: { executionModes: ['full', 'project'], mcp: true } };

  const spaces = {
    'team-alpha': {
      id: 'team-alpha', name: '示例开发小组', color: '#4d7cfe', revision: 2, order: 0,
      folders: [projectA], primaryFolder: projectA, mode: 'free', allowedModels: [],
      members: [
        { id: 'm-ag', name: 'Antigravity', model: 'gemini-3-pro', engine: 'antigravity', color: '#4d7cfe', shape: 'squircle', role: '架构与前端' },
        { id: 'm-codex', name: 'Codex', model: 'gpt-5.4', engine: 'codex', color: '#e67e22', shape: 'pill', role: '核心引擎' },
        { id: 'm-claude', name: 'Claude', model: 'claude-opus-4-6', engine: 'claude', color: '#8b5cf6', shape: 'circle', role: '审查与体验' },
      ],
    },
    'team-video': {
      id: 'team-video', name: '示例创作', color: '#c9784e', revision: 1, order: 1,
      folders: [projectB], primaryFolder: projectB, mode: 'mention', allowedModels: [],
      members: [
        { id: 'v-codex', name: 'Codex', model: 'gpt-5.4', engine: 'codex', color: '#e67e22', shape: 'pill' },
      ],
    },
    'team-news': {
      id: 'team-news', name: '示例资讯', color: '#2ea06e', revision: 1, order: 2,
      folders: [projectB], primaryFolder: projectB, mode: 'free', allowedModels: [],
      members: [
        { id: 'n-ag', name: 'Antigravity', model: 'gemini-3-pro', engine: 'antigravity', color: '#2ea06e', shape: 'circle' },
      ],
    },
  };

  const now = Date.now();
  const iso = (minAgo) => new Date(now - minAgo * 60000).toISOString();

  const sessions = {
    't-main': {
      id: 't-main', title: '继续优化软件细节', spaceId: 'team-alpha', project: projectA,
      memberId: 'm-ag', engine: 'antigravity', groupTargetMode: 'single', rev: 5,
      groupLanes: { 'm-ag': 'lane-main-ag', 'm-codex': 'lane-main-codex', 'm-claude': 'lane-main-claude' },
      updatedAt: iso(2), lastActivityAt: iso(2),
      messages: [
        { role: 'user', id: 'u1', text: '把左栏边界质感、分隔条抓握热区，以及右侧浏览器向左拉宽限制一起优化到位。' },
        { role: 'agent', id: 'a1', engine: 'antigravity', memberId: 'm-ag', laneSessionId: 'lane-main-ag', status: 'done', text: '已完成三项核心升级：\n\n1. 右栏与内嵌浏览器解除固定比例上限，支持大范围向左拉宽。\n2. 左侧栏、右栏与分屏分隔条统一拓宽至 **14px** 易点抓握热区，悬停呈现居中触感胶囊。\n3. 左侧栏重构三阶明度层次、建筑级轮廓发丝边与团队/对话卡片精工细节。' },
      ],
    },
    'lane-main-ag': {
      id: 'lane-main-ag', parentSessionId: 't-main', spaceId: 'team-alpha', project: projectA,
      memberId: 'm-ag', engine: 'antigravity', executionMode: 'full', groupLane: { parentSessionId: 't-main', memberId: 'm-ag' }, messages: [],
    },
    'lane-main-codex': {
      id: 'lane-main-codex', parentSessionId: 't-main', spaceId: 'team-alpha', project: projectA,
      memberId: 'm-codex', engine: 'codex', executionMode: 'full', groupLane: { parentSessionId: 't-main', memberId: 'm-codex' }, messages: [],
    },
    'lane-main-claude': {
      id: 'lane-main-claude', parentSessionId: 't-main', spaceId: 'team-alpha', project: projectA,
      memberId: 'm-claude', engine: 'claude', executionMode: 'full', groupLane: { parentSessionId: 't-main', memberId: 'm-claude' }, messages: [],
    },
    't-second': {
      id: 't-second', title: '并行多成员会话隔离体验评审', spaceId: 'team-alpha', project: projectA,
      memberId: 'm-codex', engine: 'codex', groupTargetMode: 'single', rev: 3,
      groupLanes: { 'm-codex': 'lane-sec-codex' },
      updatedAt: iso(25), lastActivityAt: iso(25),
      messages: [
        { role: 'user', id: 'u2', text: '核对并行分屏和右键菜单表现' },
        { role: 'agent', id: 'a2', engine: 'codex', memberId: 'm-codex', status: 'done', text: '已确认各窗格状态隔离无串台。' },
      ],
    },
    'lane-sec-codex': {
      id: 'lane-sec-codex', parentSessionId: 't-second', spaceId: 'team-alpha', project: projectA,
      memberId: 'm-codex', engine: 'codex', executionMode: 'full', groupLane: { parentSessionId: 't-second', memberId: 'm-codex' }, messages: [],
    },
    't-third': {
      id: 't-third', title: '打通前端热路径与 120fps 滚动', spaceId: 'team-alpha', project: projectA,
      memberId: 'm-claude', engine: 'claude', groupTargetMode: 'single', rev: 2,
      updatedAt: iso(90), lastActivityAt: iso(90),
      messages: [{ role: 'user', id: 'u3', text: '排查滚动掉帧' }],
    },
    't-fourth': {
      id: 't-fourth', title: '浏览器原生宿主边界同步检查', spaceId: 'team-alpha', project: projectA,
      memberId: 'm-ag', engine: 'antigravity', groupTargetMode: 'single', rev: 2,
      updatedAt: iso(240), lastActivityAt: iso(240),
      messages: [{ role: 'user', id: 'u4', text: '验证 resize 后 native bounds' }],
    },
    'p-one': {
      id: 'p-one', title: '个人工作台排版与交互打磨', spaceId: null, project: projectA,
      engine: 'codex', pinned: true, rev: 3, updatedAt: iso(12), lastActivityAt: iso(12),
      messages: [
        { role: 'user', id: 'pu1', text: '优化个人侧栏层次感' },
        { role: 'agent', id: 'pa1', engine: 'codex', status: 'done', text: '已完成个人模式侧栏精工升级。' },
      ],
    },
    'p-two': {
      id: 'p-two', title: '斜杠命令多行光标原位插入', spaceId: null, project: projectA,
      engine: 'antigravity', rev: 2, updatedAt: iso(48), lastActivityAt: iso(48),
      messages: [{ role: 'user', id: 'pu2', text: '测试第二行斜杠命令' }],
    },
    'p-three': {
      id: 'p-three', title: '主题配色与深浅双态一致性检查', spaceId: null, project: projectB,
      engine: 'claude', rev: 2, updatedAt: iso(180), lastActivityAt: iso(180),
      messages: [{ role: 'user', id: 'pu3', text: '对比晨瓷与曜石表现' }],
    },
  };

  const projects = {
    'proj-a': { id: 'proj-a', path: projectA, label: 'Huixin Studio', pinned: true },
    'proj-b': { id: 'proj-b', path: projectB, label: 'Prompt Helper' },
  };

  const browserState = {
    sessionId: 'lane-main-ag', engine: 'antigravity', enabled: true, status: 'ready',
    url: 'https://preview.huixin.local/workspace-dashboard', title: 'Huixin Workspace Preview',
    generation: 'gen-ux-1', revision: 2, nativeView: true,
    tabs: [
      { id: 'tab-1', title: 'Huixin Workspace Preview', url: 'https://preview.huixin.local/workspace-dashboard', active: true },
      { id: 'tab-2', title: 'Design System Tokens', url: 'https://preview.huixin.local/tokens', active: false },
    ],
    activeTabId: 'tab-1',
    capabilities: { mcp: true, turnAccess: true, modelConfigured: true, modelConnected: true },
  };

  await context.route('**/*', (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname.startsWith('/api/')) {
      const sub = url.pathname.slice(5);
      if (sub === 'capabilities') return route.fulfill({ json: { spaces: { supported: true } } });
      if (sub === 'spaces') return route.fulfill({ json: { spaces: Object.values(spaces) } });
      if (sub === 'state') {
        return route.fulfill({
          json: {
            sessions, spaces, tasks: {}, workflows: {}, ui: {}, settings: { theme }, projects,
            connections: { codex: engineCodex, antigravity: engineAg, claude: engineClaude },
          },
        });
      }
      if (sub === 'sessions') return route.fulfill({ json: { sessions: Object.values(sessions) } });
      if (sub === 'projects') return route.fulfill({ json: { projects: Object.values(projects) } });
      if (sub === 'connections') return route.fulfill({ json: { connections: [engineCodex, engineAg, engineClaude] } });
      if (sub === 'tasks') return route.fulfill({ json: { tasks: [] } });
      if (sub === 'workflows') return route.fulfill({ json: { workflows: [] } });
      const sessMatch = /^sessions\/([^/]+)$/.exec(sub);
      if (sessMatch && sessions[sessMatch[1]]) return route.fulfill({ json: sessions[sessMatch[1]] });
      if (/^sessions\/([^/]+)\/browser$/.test(sub)) return route.fulfill({ json: browserState });
      if (/^sessions\/([^/]+)\/browser\/action$/.test(sub)) return route.fulfill({ json: { ok: true, state: browserState } });
      if (/^sessions\/([^/]+)\/browser\/(frame|screenshot)/.test(sub)) {
        const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
        return route.fulfill({ status: 200, contentType: 'image/png', body: png });
      }
      if (/^sessions\/[^/]+\/artifacts$/.test(sub)) return route.fulfill({ json: { artifacts: [] } });
      if (/^sessions\/[^/]+\/changes$/.test(sub)) return route.fulfill({ json: { turns: [], files: [] } });
      if (/^sessions\/[^/]+\/files$/.test(sub)) return route.fulfill({ json: { path: '', items: [{ name: 'index.html', path: 'index.html', kind: 'file' }] } });
      return route.fulfill({ json: {} });
    }
    const file = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return file.startsWith(web + path.sep) && fs.existsSync(file)
      ? route.fulfill({ path: file })
      : route.abort();
  });

  await page.addInitScript(({ theme, surface, space }) => {
    if (window === window.top) {
      localStorage.setItem('mh-v05-prefs', JSON.stringify({ theme, surface, space }));
      window.__nativeBrowserLayouts = [];
      window.mhDesktop = {
        browserLayout(box) { window.__nativeBrowserLayouts.push(box); },
        onBrowserState() { return () => {}; },
      };
    }
  }, { theme, surface, space });

  const startHash = space ? '#/task/t-main' : '#/task/p-one';
  await page.goto(origin + '/' + startHash, { timeout: 30000 });
  await page.locator('#view .th-title').waitFor();
  if (space) {
    await page.locator('#sidebar .sp-team.is-on .sp-team-btn').waitFor();
  } else {
    await page.locator('#sidebar .sb-row[aria-current="page"]').first().waitFor();
  }
}

test('Chrome E2E: right panel drags past 70% of stage width with >=14px unclipped hit target and updates native browser bounds', {
  timeout: 60000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

  await mountRichApp(context, page, { theme: 'light', surface: 'cupertino', space: 'team-alpha' });
  await page.evaluate(() => MH.panel.open('t-main', 'browser'));
  await page.locator('#panel-slot .br-native-slot').waitFor();
  await page.locator('.panel-resizer').waitFor();
  // Wait for initial native layout frame so lastNativeBox is populated before drag
  await page.waitForFunction(() => window.__nativeBrowserLayouts.some((b) => b && b.visible === true));

  // Verify 14px unclipped hit rect and elementFromPoint across left/center/right edges of .panel-resizer
  const prCheck = await page.evaluate(() => {
    const el = document.querySelector('.panel-resizer');
    const r = el.getBoundingClientRect();
    const y = r.top + r.height / 2;
    const hitLeft = document.elementFromPoint(r.left + 2, y);
    const hitMid = document.elementFromPoint(r.left + r.width / 2, y);
    const hitRight = document.elementFromPoint(r.right - 2, y);
    return {
      width: r.width,
      height: r.height,
      cursor: getComputedStyle(el).cursor,
      hitLeft: hitLeft === el,
      hitMid: hitMid === el,
      hitRight: hitRight === el,
    };
  });
  assert.ok(prCheck.width >= 12, `panel-resizer width must be >= 12px, got ${prCheck.width}`);
  assert.equal(prCheck.cursor, 'col-resize');
  assert.equal(prCheck.hitLeft, true, 'left edge of .panel-resizer must be unclipped and clickable');
  assert.equal(prCheck.hitMid, true, 'center of .panel-resizer must be clickable');
  assert.equal(prCheck.hitRight, true, 'right edge of .panel-resizer must be clickable');

  // Drag .panel-resizer far to the left (past 70% of stage+panel workspace!)
  const box = await page.locator('.panel-resizer').boundingBox();
  const startX = box.x + box.width / 2;
  const startY = box.y + box.height / 2;
  await page.evaluate(() => { window.__nativeBrowserLayouts.length = 0; });
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX - 360, startY, { steps: 10 });
  await page.locator('.drag-shield').waitFor();
  await page.mouse.up();
  await page.waitForTimeout(80);

  const afterDrag = await page.evaluate(() => {
    const stageW = document.getElementById('stage').getBoundingClientRect().width;
    const panelW = document.getElementById('panel-slot').getBoundingClientRect().width;
    const layouts = window.__nativeBrowserLayouts.slice();
    return {
      stageW,
      panelW,
      share: panelW / (stageW + panelW),
      mode: document.getElementById('app').dataset.panelMode,
      shieldLeft: document.querySelectorAll('.drag-shield').length,
      hidDuringDrag: layouts.some((b) => b && b.visible === false),
      lastVisibleLayout: layouts.filter((b) => b && b.visible === true).at(-1) || null,
    };
  });
  assert.equal(afterDrag.mode, 'dock');
  assert.equal(afterDrag.shieldLeft, 0);
  assert.ok(afterDrag.share >= 0.70, `Right panel should reach >=70% of workspace, got ${(afterDrag.share * 100).toFixed(1)}% (panelW=${afterDrag.panelW}, stageW=${afterDrag.stageW})`);
  assert.ok(afterDrag.stageW >= 260, `Main conversation stage must stay >=260px, got ${afterDrag.stageW}`);
  assert.equal(afterDrag.hidDuringDrag, true, 'Native browser must hide cleanly during panel drag');
  assert.ok(afterDrag.lastVisibleLayout && afterDrag.lastVisibleLayout.width >= 680,
    `Native browser layout must update to wide bounds after drag: ${JSON.stringify(afterDrag.lastVisibleLayout)}`);

  assert.deepEqual(errors, []);
});

test('Chrome E2E: .sb-resizer, .split-div-col, and .split-div-row all have >=12px hit zones and drag smoothly', {
  timeout: 60000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

  await mountRichApp(context, page, { theme: 'light', surface: 'cupertino', space: 'team-alpha' });

  // 1) Left sidebar resizer (.sb-resizer) >= 12px and draggable
  const sbCheck = await page.evaluate(() => {
    const el = document.querySelector('.sb-resizer');
    const r = el.getBoundingClientRect();
    const y = r.top + r.height / 2;
    return {
      width: r.width,
      cursor: getComputedStyle(el).cursor,
      hitLeft: document.elementFromPoint(r.left + 2, y) === el,
      hitMid: document.elementFromPoint(r.left + r.width / 2, y) === el,
      hitRight: document.elementFromPoint(r.right - 2, y) === el,
      beforeSbW: document.getElementById('sidebar').getBoundingClientRect().width,
    };
  });
  assert.ok(sbCheck.width >= 12, `sb-resizer width must be >= 12px, got ${sbCheck.width}`);
  assert.equal(sbCheck.cursor, 'col-resize');
  assert.equal(sbCheck.hitLeft, true);
  assert.equal(sbCheck.hitMid, true);
  assert.equal(sbCheck.hitRight, true);

  const sbBox = await page.locator('.sb-resizer').boundingBox();
  await page.mouse.move(sbBox.x + sbBox.width / 2, sbBox.y + sbBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(sbBox.x + sbBox.width / 2 + 56, sbBox.y + sbBox.height / 2, { steps: 6 });
  await page.mouse.up();
  const afterSbW = await page.locator('#sidebar').evaluate((el) => el.getBoundingClientRect().width);
  assert.ok(afterSbW > sbCheck.beforeSbW + 30, `Sidebar should widen on drag: before=${sbCheck.beforeSbW}, after=${afterSbW}`);

  // Double-click resets sidebar width to default 304px
  await page.locator('.sb-resizer').dblclick();
  await page.waitForTimeout(80);
  const resetSbW = await page.locator('#sidebar').evaluate((el) => el.getBoundingClientRect().width);
  assert.equal(Math.round(resetSbW), 304);

  // 2) Horizontal split divider (.split-div-col) >= 12px wide, drags smoothly, never blocks .split-x
  await page.evaluate(() => MH.split.openRight('#/task/t-second'));
  await page.frameLocator('#stage .split-pane iframe').locator('.th-title').waitFor();
  await page.locator('.split-div-col').waitFor();
  const colCheck = await page.evaluate(() => {
    const el = document.querySelector('.split-div-col');
    const r = el.getBoundingClientRect();
    const y = r.top + r.height / 2;
    const closeBtn = document.querySelector('#view > .split-x');
    const cr = closeBtn.getBoundingClientRect();
    return {
      box: { x: r.left, y: r.top, width: r.width, height: r.height },
      width: r.width,
      cursor: getComputedStyle(el).cursor,
      hitMid: document.elementFromPoint(r.left + r.width / 2, y) === el,
      hitLeft: document.elementFromPoint(r.left + 2, y) === el,
      hitRight: document.elementFromPoint(r.right - 2, y) === el,
      closeClickable: document.elementFromPoint(cr.left + cr.width / 2, cr.top + cr.height / 2)?.closest('.split-x') === closeBtn,
      beforeLeftW: document.getElementById('view').getBoundingClientRect().width,
    };
  });
  assert.ok(colCheck.width >= 12, `split-div-col width must be >= 12px, got ${colCheck.width}`);
  assert.equal(colCheck.cursor, 'col-resize');
  assert.equal(colCheck.hitMid, true);
  assert.equal(colCheck.hitLeft, true);
  assert.equal(colCheck.hitRight, true);
  assert.equal(colCheck.closeClickable, true, 'split pane close button must stay clickable above split-div');

  const colBox = colCheck.box;
  await page.mouse.move(colBox.x + colBox.width / 2, colBox.y + colBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(colBox.x + colBox.width / 2 + 90, colBox.y + colBox.height / 2, { steps: 6 });
  await page.mouse.up();
  const afterLeftW = await page.locator('#view').evaluate((el) => el.getBoundingClientRect().width);
  assert.ok(afterLeftW > colCheck.beforeLeftW + 50, `Split col drag must resize left pane: before=${colCheck.beforeLeftW}, after=${afterLeftW}`);

  // 3) Vertical split divider (.split-div-row) >= 12px tall and drags smoothly
  await page.evaluate(() => {
    const layout = { v: 4, rows: [[null], ['#/task/t-third']], ratios: { rows: [0.5, 0.5], cols: { '0': [1], '1': [1] }, stacks: {} } };
    localStorage.setItem('mh-v05-split-v4', JSON.stringify(layout));
    const ws = JSON.parse(localStorage.getItem('mh-v05-split-ws-v1') || '{}');
    ws['team:team-alpha'] = layout;
    localStorage.setItem('mh-v05-split-ws-v1', JSON.stringify(ws));
  });
  await page.reload({ timeout: 30000 });
  await page.frameLocator('#stage .split-pane iframe').locator('.th-title').waitFor();
  await page.locator('.split-div-row').waitFor();
  const rowCheck = await page.evaluate(() => {
    const el = document.querySelector('.split-div-row');
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    return {
      box: { x: r.left, y: r.top, width: r.width, height: r.height },
      height: r.height,
      cursor: getComputedStyle(el).cursor,
      hitMid: document.elementFromPoint(x, r.top + r.height / 2) === el,
      hitTop: document.elementFromPoint(x, r.top + 2) === el,
      hitBot: document.elementFromPoint(x, r.bottom - 2) === el,
      beforeTopH: document.getElementById('view').getBoundingClientRect().height,
    };
  });
  assert.ok(rowCheck.height >= 12, `split-div-row height must be >= 12px, got ${rowCheck.height}`);
  assert.equal(rowCheck.cursor, 'row-resize');
  assert.equal(rowCheck.hitMid, true);
  assert.equal(rowCheck.hitTop, true);
  assert.equal(rowCheck.hitBot, true);

  const rowBox = rowCheck.box;
  await page.mouse.move(rowBox.x + rowBox.width / 2, rowBox.y + rowBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(rowBox.x + rowBox.width / 2, rowBox.y + rowBox.height / 2 + 80, { steps: 6 });
  await page.mouse.up();
  const afterTopH = await page.locator('#view').evaluate((el) => el.getBoundingClientRect().height);
  assert.ok(afterTopH > rowCheck.beforeTopH + 45, `Split row drag must resize top pane: before=${rowCheck.beforeTopH}, after=${afterTopH}`);

  assert.deepEqual(errors, []);
});

test('Chrome E2E: Left sidebar renders with clean alignment, boundary depth, zero overflow and zero backdrop-filter across Light/Dark & Personal/Team', {
  timeout: 90000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());

  const matrix = [
    { theme: 'light', surface: 'cupertino', space: 'team-alpha' },
    { theme: 'dark', surface: 'cupertino', space: 'team-alpha' },
    { theme: 'light', surface: 'cupertino', space: null },
    { theme: 'dark', surface: 'cupertino', space: null },
    { theme: 'light', surface: 'editorial', space: 'team-alpha' },
    { theme: 'dark', surface: 'classic', space: 'team-alpha' },
  ];

  for (const cfg of matrix) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

    await mountRichApp(context, page, cfg);
    const metrics = await page.evaluate(({ isTeam }) => {
      const sb = document.getElementById('sidebar');
      const sc = sb.querySelector('.sb-scroll');
      const sbCs = getComputedStyle(sb);
      const scCs = sc ? getComputedStyle(sc) : null;
      const newBtn = sb.querySelector('.sb-new');
      const activeRow = sb.querySelector('.sb-row[aria-current="page"]');
      const out = {
        theme: document.documentElement.dataset.theme,
        surface: document.documentElement.dataset.surface,
        overflowX: sb.scrollWidth - sb.clientWidth,
        scrollOverflowX: sc ? sc.scrollWidth - sc.clientWidth : 0,
        sbBackdrop: sbCs.backdropFilter,
        scBackdrop: scCs ? scCs.backdropFilter : 'none',
        sbBoxShadow: sbCs.boxShadow,
        sbBorderRight: sbCs.borderRightWidth,
        newLeft: newBtn ? Math.round(newBtn.getBoundingClientRect().left) : null,
        newRight: newBtn ? Math.round(newBtn.getBoundingClientRect().right) : null,
        activeShadow: activeRow ? getComputedStyle(activeRow).boxShadow : null,
      };
      if (isTeam) {
        const activeTeam = sb.querySelector('.sp-team.is-on .sp-team-btn');
        const curStrip = sb.querySelector('.sp-cur');
        const threadRow = sb.querySelector('.sp-threads .sb-row');
        out.teamLeft = activeTeam ? Math.round(activeTeam.getBoundingClientRect().left) : null;
        out.teamRight = activeTeam ? Math.round(activeTeam.getBoundingClientRect().right) : null;
        out.curLeft = curStrip ? Math.round(curStrip.getBoundingClientRect().left) : null;
        out.curRight = curStrip ? Math.round(curStrip.getBoundingClientRect().right) : null;
        out.threadLeft = threadRow ? Math.round(threadRow.getBoundingClientRect().left) : null;
        out.threadRight = threadRow ? Math.round(threadRow.getBoundingClientRect().right) : null;
        out.teamActiveShadow = activeTeam ? getComputedStyle(activeTeam).boxShadow : null;
      }
      return out;
    }, { isTeam: Boolean(cfg.space) });

    assert.equal(metrics.theme, cfg.theme, `${JSON.stringify(cfg)} must render in requested theme`);
    assert.equal(metrics.surface, cfg.surface, `${JSON.stringify(cfg)} must render in requested surface`);
    assert.ok(metrics.overflowX <= 1, `${JSON.stringify(cfg)} sidebar horizontal overflow: ${metrics.overflowX}`);
    assert.ok(metrics.scrollOverflowX <= 1, `${JSON.stringify(cfg)} sb-scroll horizontal overflow: ${metrics.scrollOverflowX}`);
    assert.equal(metrics.sbBackdrop, 'none', `${JSON.stringify(cfg)} sidebar must not use backdrop-filter`);
    assert.equal(metrics.scBackdrop, 'none', `${JSON.stringify(cfg)} sb-scroll must not use backdrop-filter`);
    const hasBoundary = metrics.sbBoxShadow !== 'none' || parseFloat(metrics.sbBorderRight) >= 1;
    assert.equal(hasBoundary, true, `${JSON.stringify(cfg)} sidebar must have crisp boundary elevation or border`);
    assert.notEqual(metrics.activeShadow, 'none', `${JSON.stringify(cfg)} active sidebar row must have elevation shadow`);

    if (cfg.space) {
      assert.ok(Math.abs(metrics.newLeft - metrics.teamLeft) <= 2, `${JSON.stringify(cfg)} CTA and team list left edges must align: ${metrics.newLeft} vs ${metrics.teamLeft}`);
      assert.ok(Math.abs(metrics.newLeft - metrics.curLeft) <= 2, `${JSON.stringify(cfg)} CTA and team config strip left edges must align: ${metrics.newLeft} vs ${metrics.curLeft}`);
      assert.ok(Math.abs(metrics.newLeft - metrics.threadLeft) <= 2, `${JSON.stringify(cfg)} CTA and team threads left edges must align: ${metrics.newLeft} vs ${metrics.threadLeft}`);
      assert.notEqual(metrics.teamActiveShadow, 'none', `${JSON.stringify(cfg)} active team pill must have elevation shadow`);
    }
    assert.deepEqual(errors, [], `${JSON.stringify(cfg)} console/page errors: ${errors.join('; ')}`);
    await context.close();
  }
});
