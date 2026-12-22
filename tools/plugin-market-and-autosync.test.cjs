'use strict';
// Real Chrome E2E + static visual/boundary guards for:
// 1. Unified Plugin Center "发现市场" (curated Skill / MCP / web-ext marketplace, 0 Emoji, 0 blue-purple gradient, 0 Intelligent UI).
// 2. Skill one-click install to ~/.huixin/skills + installed state + confirm uninstall.
// 3. MCP transparent config preview modal + confirm install; web-ext install + open; "侧栏扩展管理" entry bridge.
// 4. Automatic incremental sync on window focus (POST /api/library/check-changes -> library:changed -> silent UI refresh + throttle).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');
const { createRelay } = require('../app/lib/relay');
const { createAppServer } = require('../app/lib/http');
const { createExtensionsHost } = require('../app/lib/extensions-host');
const { BUILTIN_ITEMS } = require('../app/lib/plugin-market');

const chrome = process.env.HUIXIN_CHROME_PATH || process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const web = path.resolve(__dirname, '../v05');
const origin = 'http://huixin.invalid';

function readText(rel) {
  return fs.readFileSync(path.resolve(__dirname, '..', rel), 'utf8');
}

test('static guards: 0 Emoji in market UI, 0 blue-purple gradients, 0 Intelligent UI entries, .huixin paths & reduced-motion', () => {
  const apiJs = readText('v05/js/api.js');
  const modelJs = readText('v05/js/model.js');
  const viewJs = readText('v05/js/view-integrations.js');
  const css = readText('v05/css/plugins.css');

  // API contract wiring
  assert.match(apiJs, /marketCatalog\s*:/);
  assert.match(apiJs, /marketInstall\s*:/);
  assert.match(apiJs, /marketUninstall\s*:/);
  assert.match(apiJs, /checkLibraryChanges\s*:/);
  assert.match(apiJs, /\/api\/market\/catalog/);
  assert.match(apiJs, /\/api\/market\/install/);
  assert.match(apiJs, /\/api\/market\/uninstall/);
  assert.match(apiJs, /\/api\/library\/check-changes/);

  // Model auto-sync wiring
  assert.match(modelJs, /LIBRARY_CHECK_MIN_INTERVAL_MS\s*=\s*15000/);
  assert.match(modelJs, /addEventListener\(['"]focus['"]/);
  assert.match(modelJs, /'library:changed'\s*\(/);
  assert.match(modelJs, /emit\(['"]integrations:changed['"]/);
  assert.match(modelJs, /emit\(['"]library:changed['"]/);

  // Zero blue-purple gradients in plugins.css and BRAND_ICONS
  const bluePurpleRe = /#6366f1|#8b5cf6|#a855f7|#a259ff|rgba\(\s*(?:99,\s*102,\s*241|139,\s*92,\s*246|129,\s*140,\s*248|167,\s*139,\s*250)/i;
  assert.doesNotMatch(css, bluePurpleRe, 'plugins.css must not contain blue-purple gradients');

  // Extract market implementation slice from view-integrations.js and enforce 0 Emoji & 0 blue-purple gradients
  const mktStart = viewJs.indexOf('/* ---------- 精选开源市场视图');
  const mktEnd = viewJs.indexOf('function importedServers()');
  assert.ok(mktStart > 0 && mktEnd > mktStart, 'marketTabView section located');
  const mktSlice = viewJs.slice(mktStart, mktEnd);
  assert.doesNotMatch(mktSlice, /\p{Extended_Pictographic}/u, 'market view must contain zero Emoji');
  assert.doesNotMatch(mktSlice, bluePurpleRe, 'market view must contain zero blue-purple gradients');

  const actStart = viewJs.indexOf("A['ig-open-extensions']");
  const actEnd = viewJs.indexOf("A['ig-cat']");
  assert.ok(actStart > 0 && actEnd > actStart, 'market actions section located');
  const actSlice = viewJs.slice(actStart, actEnd);
  assert.doesNotMatch(actSlice, /\p{Extended_Pictographic}/u, 'market actions/modals must contain zero Emoji');

  // Zero Intelligent UI category or display entries in MARKET_CATEGORIES
  const catsStart = viewJs.indexOf('const MARKET_CATEGORIES');
  const catsEnd = viewJs.indexOf('const UI =', catsStart);
  assert.ok(catsStart > 0 && catsEnd > catsStart);
  assert.doesNotMatch(viewJs.slice(catsStart, catsEnd), /intelligent/i, 'must not expose Intelligent UI category');

  // .huixin path upgrade & reduced-motion rules
  assert.match(viewJs, /~\/\.huixin\/skills/);
  assert.match(viewJs, /旧 \.mh 兼容/);
  assert.match(css, /prefers-reduced-motion:\s*reduce[\s\S]*plg-mkt-card/);
});

function createMarketFixtures() {
  const engines = [
    { id: 'codex', found: true, enabled: true, protocol: 'codex', capabilities: { executionModes: ['project', 'full'] } },
    { id: 'antigravity', found: true, enabled: true, protocol: 'acp', capabilities: { executionModes: ['project', 'full'] } },
  ];
  const project = { id: 'p1', path: 'D:/Project/demo', label: '彗心前端工作台' };
  const libraryData = {
    skills: {
      groups: [
        {
          id: 'sk-legacy',
          name: 'legacy-note',
          displayName: 'Legacy Note',
          description: '旧目录兼容测试技能',
          enabled: true,
          available: true,
          sources: [{ source: 'mh', sourceLabel: '彗心用户技能（旧 .mh 兼容）', path: 'C:/Users/tester/.mh/skills/legacy-note/SKILL.md' }],
        },
      ],
      roots: [],
      summary: { total: 1, enabled: 1, duplicates: 0, conflicts: 0, missing: 0 },
    },
    mcp: {
      groups: [
        {
          id: 'mcp-browser',
          name: 'mh_browser',
          displayName: '彗心内置浏览器',
          description: '右栏受管浏览器',
          transport: 'stdio',
          builtin: true,
          source: 'huixin',
          enabled: true,
          available: true,
          sources: [{ source: 'huixin', sourceLabel: '彗心内置', path: 'builtin' }],
        },
      ],
      sources: [],
      summary: { total: 1, enabled: 1, duplicates: 0, conflicts: 0, missing: 0 },
    },
    scannedAt: '2026-12-22T02:00:00.000Z',
    partial: false,
  };

  const marketItems = [
    {
      id: 'code-review-pro',
      kind: 'skill',
      name: '代码审查专家',
      publisher: 'Huixin 开源精选',
      category: 'dev',
      summary: '按架构、边界条件、安全与性能四维度给出可执行代码审查建议。',
      description: '结构化代码审查工作流技能。',
      version: '1.2.0',
      homepage: 'https://github.com/huixin-community/code-review-pro',
      tags: ['代码审查', '工程质量'],
      trust: 'official',
      permissions: ['仅写入本地 SKILL.md', '无自动命令执行'],
      installTarget: '~/.huixin/skills/code-review-pro',
      installed: false,
      installedSource: null,
      mcpPreview: null,
      webPreview: null,
    },
    {
      id: 'git-release-craft',
      kind: 'skill',
      name: 'Git 发布与 PR 规范',
      publisher: 'Huixin 开源精选',
      category: 'dev',
      summary: '统一 Conventional Commits、变更日志整理与 PR 审查清单。',
      description: '规范提交与发布节奏。',
      version: '1.0.4',
      homepage: 'https://github.com/huixin-community/git-release-craft',
      tags: ['Git', '发布'],
      trust: 'curated',
      permissions: ['仅本地提示词规范'],
      installTarget: '~/.huixin/skills/git-release-craft',
      installed: false,
      installedSource: null,
      mcpPreview: null,
      webPreview: null,
    },
    {
      id: 'tech-docs-writer',
      kind: 'skill',
      name: '技术文档与 README 撰写',
      publisher: 'Huixin 开源精选',
      category: 'office',
      summary: '将代码库架构与接口快速整理为清晰可读的中文技术文档。',
      description: '适用于接口文档、架构说明与发布日志。',
      version: '1.1.0',
      homepage: 'https://github.com/huixin-community/tech-docs-writer',
      tags: ['文档', '协作'],
      trust: 'official',
      permissions: ['仅写入本地 SKILL.md'],
      installTarget: '~/.huixin/skills/tech-docs-writer',
      installed: false,
      installedSource: null,
      mcpPreview: null,
      webPreview: null,
    },
    {
      id: 'github-mcp',
      kind: 'mcp',
      name: 'GitHub 官方 MCP',
      publisher: 'GitHub',
      category: 'dev',
      summary: '直连 GitHub 官方远程 HTTP MCP，处理 PR、Issue 与 Actions 排障。',
      description: '使用环境变量注入授权头，绝不保存明文密钥。',
      version: '2.0.0',
      homepage: 'https://github.com/github/github-mcp-server',
      tags: ['GitHub', 'PR'],
      trust: 'official',
      permissions: ['读取仓库与 PR', '通过 GITHUB_MCP_AUTH 引用鉴权'],
      installTarget: '~/.huixin/mcp.json',
      installed: false,
      installedSource: null,
      mcpPreview: {
        name: 'github',
        transport: 'http',
        url: 'https://api.githubcopilot.com/mcp/',
        headerRefs: { Authorization: 'GITHUB_MCP_AUTH' },
      },
      webPreview: null,
    },
    {
      id: 'figma-mcp',
      kind: 'mcp',
      name: 'Figma 官方 MCP',
      publisher: 'Figma',
      category: 'design',
      summary: '读取画板、图层树与 Design Tokens，辅助精准还原高保真前端界面。',
      description: '设计稿到代码协同工作流。',
      version: '1.5.0',
      homepage: 'https://www.figma.com',
      tags: ['Figma', '设计令牌'],
      trust: 'official',
      permissions: ['只读画板与变量', '通过 FIGMA_MCP_AUTH 引用鉴权'],
      installTarget: '~/.huixin/mcp.json',
      installed: false,
      installedSource: null,
      mcpPreview: {
        name: 'figma',
        transport: 'http',
        url: 'https://mcp.figma.com/mcp',
        headerRefs: { Authorization: 'FIGMA_MCP_AUTH' },
      },
      webPreview: null,
    },
    {
      id: 'mdn-docs',
      kind: 'web-ext',
      name: 'MDN Web Docs',
      publisher: 'Mozilla',
      category: 'design',
      summary: '在工作台右侧栏停靠权威 Web API、CSS 与 HTML 实时速查文档。',
      description: '纯 HTTPS 公开文档站，独立沙箱 iframe 加载。',
      version: 'web',
      homepage: 'https://developer.mozilla.org',
      tags: ['文档', '前端'],
      trust: 'curated',
      permissions: ['独立沙箱 iframe', '仅访问公开 HTTPS 文档'],
      installTarget: '右侧拓展插件栏',
      installed: false,
      installedSource: null,
      mcpPreview: null,
      webPreview: { url: 'https://developer.mozilla.org/zh-CN/' },
    },
  ];

  const extensions = [
    {
      id: 'huixin-notes',
      displayName: '工作台速记',
      shortTitle: '速记',
      description: '右侧栏内置速记工具',
      kind: 'web',
      source: 'bundled',
      enabled: true,
      removable: false,
      status: 'ready',
      entryUrl: 'about:blank',
      icon: 'file-text',
    },
  ];

  return { engines, project, libraryData, marketItems, extensions };
}

test('Plugin Market E2E: catalog, filters, Skill/MCP/WebExt install & uninstall, extensions manager bridge, and focus auto-sync', {
  timeout: 120000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());

  const fx = createMarketFixtures();
  const context = await browser.newContext({ viewport: { width: 1360, height: 920 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));

  let catalogSource = 'builtin';
  let offlineReason = '离线模式或未配置远端清单';
  let refreshCount = 0;
  let externalSkillReady = false;
  const installCalls = [];
  const uninstallCalls = [];
  const checkChangesCalls = [];

  const replies = {
    capabilities: { spaces: { supported: true }, schedules: { supported: true }, memory: { supported: true }, ssh: { supported: true } },
    health: { ok: true, listen: '127.0.0.1:8809', noModelCalls: false },
    spaces: { spaces: [] },
    state: {
      sessions: {}, spaces: {}, tasks: {}, workflows: {}, ui: {},
      settings: { defaultEngine: 'antigravity' }, projects: { p1: fx.project },
      connections: { codex: fx.engines[0], antigravity: fx.engines[1] },
    },
    sessions: { sessions: [] },
    connections: { connections: fx.engines },
    harnesses: { harnesses: fx.engines },
    projects: { projects: [fx.project] },
    tasks: { tasks: [] },
    workflows: { workflows: [] },
    schedules: { schedules: [] },
    prompts: { prompts: [] },
    'skill-folders': { folders: [] },
    'capability-catalog': { engine: 'antigravity', skills: [], mcp: [] },
    'capability-catalog/prepare': { engine: 'antigravity', skills: [], mcp: [] },
    usage: { days: [], totals: {} },
  };

  await page.route('**/*', async (route) => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });

    if (url.pathname === '/api/market/catalog' && req.method() === 'GET') {
      if (url.searchParams.get('refresh') === '1') {
        refreshCount++;
        catalogSource = 'remote';
        offlineReason = '';
      }
      return route.fulfill({
        json: {
          ok: true,
          source: catalogSource,
          manifestUrl: catalogSource === 'remote' ? 'https://raw.githubusercontent.com/huixin-community/market/main/catalog.json' : '',
          updatedAt: '2026-12-22T02:30:00.000Z',
          offlineReason,
          items: fx.marketItems,
        },
      });
    }

    if (url.pathname === '/api/market/install' && req.method() === 'POST') {
      const body = req.postDataJSON();
      installCalls.push(body);
      const item = fx.marketItems.find((x) => x.id === body.id);
      assert.ok(item, 'install item exists');
      item.installed = true;
      item.installedSource = 'huixin';
      if (item.kind === 'skill') {
        fx.libraryData.skills.groups.push({
          id: 'sk-' + item.id,
          name: item.id,
          displayName: item.name,
          description: item.summary,
          enabled: true,
          available: true,
          sources: [{ source: 'huixin', sourceLabel: '彗心用户技能', path: '~/.huixin/skills/' + item.id + '/SKILL.md' }],
        });
        fx.libraryData.skills.summary.total = fx.libraryData.skills.groups.length;
        return route.fulfill({ json: { ok: true, item, installedPath: '~/.huixin/skills/' + item.id + '/SKILL.md' } });
      }
      if (item.kind === 'mcp') {
        fx.libraryData.mcp.groups.push({
          id: 'mcp-' + item.id,
          name: item.mcpPreview.name,
          displayName: item.name,
          description: item.summary,
          transport: item.mcpPreview.transport,
          url: item.mcpPreview.url,
          headerRefs: item.mcpPreview.headerRefs,
          source: 'huixin',
          enabled: true,
          available: true,
          sources: [{ source: 'huixin', sourceLabel: '彗心 MCP', path: '~/.huixin/mcp.json' }],
        });
        fx.libraryData.mcp.summary.total = fx.libraryData.mcp.groups.length;
        return route.fulfill({ json: { ok: true, item, mcpName: item.mcpPreview.name } });
      }
      if (item.kind === 'web-ext') {
        const ext = {
          id: item.id,
          displayName: item.name,
          shortTitle: 'MDN',
          description: item.summary,
          kind: 'web',
          source: 'custom-web',
          enabled: true,
          removable: true,
          status: 'ready',
          entryUrl: 'about:blank',
          url: item.webPreview.url,
          icon: 'globe',
        };
        if (!fx.extensions.some((x) => x.id === ext.id)) fx.extensions.push(ext);
        return route.fulfill({ json: { ok: true, item, extension: ext } });
      }
    }

    if (url.pathname === '/api/market/uninstall' && req.method() === 'POST') {
      const body = req.postDataJSON();
      uninstallCalls.push(body);
      const item = fx.marketItems.find((x) => x.id === body.id);
      if (item) {
        item.installed = false;
        item.installedSource = null;
      }
      fx.libraryData.skills.groups = fx.libraryData.skills.groups.filter((g) => g.id !== 'sk-' + body.id);
      fx.libraryData.skills.summary.total = fx.libraryData.skills.groups.length;
      fx.libraryData.mcp.groups = fx.libraryData.mcp.groups.filter((g) => g.id !== 'mcp-' + body.id);
      fx.libraryData.mcp.summary.total = fx.libraryData.mcp.groups.length;
      return route.fulfill({ json: { ok: true, id: body.id } });
    }

    if (url.pathname === '/api/library/check-changes' && req.method() === 'POST') {
      checkChangesCalls.push(req.postDataJSON() || {});
      if (externalSkillReady) {
        externalSkillReady = false;
        fx.libraryData.skills.groups.push({
          id: 'sk-ext-fresh',
          name: 'ext-fresh-skill',
          displayName: '终端新装技能',
          description: '在外部终端写入 ~/.huixin/skills/ext-fresh-skill/SKILL.md 后自动感知',
          enabled: true,
          available: true,
          sources: [{ source: 'huixin', sourceLabel: '彗心用户技能', path: '~/.huixin/skills/ext-fresh-skill/SKILL.md' }],
        });
        fx.libraryData.skills.summary.total = fx.libraryData.skills.groups.length;
        fx.libraryData.scannedAt = '2026-12-22T02:45:00.000Z';
        return route.fulfill({
          json: { ok: true, changed: true, synced: true, scannedAt: fx.libraryData.scannedAt, summary: fx.libraryData.skills.summary },
        });
      }
      return route.fulfill({ json: { ok: true, changed: false, synced: false, scannedAt: fx.libraryData.scannedAt, summary: fx.libraryData.skills.summary } });
    }

    if (url.pathname === '/api/library' || url.pathname === '/api/library/sync') {
      return route.fulfill({ json: fx.libraryData });
    }
    if (url.pathname === '/api/extensions') {
      return route.fulfill({ json: { extensions: fx.extensions, huixinExtensionsDir: '~/.huixin/extensions', scanDirs: [] } });
    }
    if (url.pathname.startsWith('/api/')) return route.fulfill({ json: replies[url.pathname.slice(5)] || {} });
    const file = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return file.startsWith(web + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
  });

  await page.addInitScript(() => {
    try {
      if (window === window.top) localStorage.setItem('mh-v05-prefs', JSON.stringify({ theme: 'dark' }));
    } catch (_) {}
  });

  // 1. Open Plugin Center and verify header bridge + Discover Market tab
  await page.goto(origin + '/#/integrations', { waitUntil: 'domcontentloaded' });
  await page.locator('.plg-head .plg-h1').waitFor({ timeout: 10000 });
  await page.locator('[data-action="ig-open-extensions"]').waitFor({ timeout: 5000 });
  await page.locator('#ig-tab-market').waitFor({ timeout: 5000 });

  // Verify "侧栏扩展管理" button opens MH.extensions.openManager()
  await page.locator('[data-action="ig-open-extensions"]').click();
  await page.locator('#extMgrRoot').waitFor({ timeout: 5000 });
  await page.locator('.modal [data-close]').first().click();
  await page.locator('#extMgrRoot').waitFor({ state: 'detached', timeout: 5000 });

  // 2. Switch to "发现市场" tab and verify catalog rendering, badges, 0 Emoji, and multi-column grid
  await page.locator('#ig-tab-market').click();
  await page.locator('.plg-mkt-card[data-mkt-id]').first().waitFor({ timeout: 5000 });
  assert.equal(await page.locator('.plg-mkt-card[data-mkt-id]').count(), 6);
  assert.match(await page.locator('.plg-mkt-source').innerText(), /内置精选目录/);
  assert.match(await page.locator('.plg-mkt-offline').innerText(), /温和回退/);
  assert.equal(await page.locator('.plg-mkt-cat').count(), 7);

  // Runtime guard: 0 Emoji, 0 Intelligent UI text, 2~3 columns grid, 0 horizontal overflow
  const marketAudit = await page.evaluate(() => {
    const panel = document.querySelector('#ig-panel');
    const text = panel ? panel.innerText : '';
    const cards = Array.from(document.querySelectorAll('.plg-mkt-card[data-mkt-id]'));
    const tops = new Set(cards.slice(0, 3).map((c) => Math.round(c.getBoundingClientRect().top)));
    const grid = document.querySelector('.plg-mkt-grid');
    return {
      hasEmoji: /\p{Extended_Pictographic}/u.test(text),
      hasIntelligentUi: /intelligent\s*ui/i.test(text),
      firstRowCols: cards.filter((c) => Math.abs(c.getBoundingClientRect().top - cards[0].getBoundingClientRect().top) < 6).length,
      overflow: grid ? grid.scrollWidth > grid.clientWidth + 1 : true,
      topCount: tops.size,
    };
  });
  assert.equal(marketAudit.hasEmoji, false, 'rendered market panel has 0 Emoji');
  assert.equal(marketAudit.hasIntelligentUi, false, 'rendered market panel has 0 Intelligent UI entries');
  assert.ok(marketAudit.firstRowCols >= 2 && marketAudit.firstRowCols <= 3, `expected 2-3 columns at 1360px, got ${marketAudit.firstRowCols}`);
  assert.equal(marketAudit.overflow, false, 'market grid has zero horizontal overflow');

  // 3. Refresh manifest -> upgrades source badge to 在线清单已同步
  await page.locator('[data-action="ig-market-refresh"]').click();
  await page.locator('.plg-mkt-source.is-remote').waitFor({ timeout: 5000 });
  assert.equal(refreshCount, 1);
  assert.match(await page.locator('.plg-mkt-source').innerText(), /在线清单已同步/);

  // 4. Category pills & live search filtering
  await page.locator('.plg-mkt-cat[data-cat="skill"]').click();
  assert.equal(await page.locator('.plg-mkt-card[data-mkt-id]').count(), 3);
  await page.locator('.plg-mkt-cat[data-cat="mcp"]').click();
  assert.equal(await page.locator('.plg-mkt-card[data-mkt-id]').count(), 2);
  await page.locator('.plg-mkt-cat[data-cat="web-ext"]').click();
  assert.equal(await page.locator('.plg-mkt-card[data-mkt-id]').count(), 1);
  await page.locator('.plg-mkt-cat[data-cat="office"]').click();
  assert.equal(await page.locator('.plg-mkt-card[data-mkt-id]').count(), 1);
  await page.locator('.plg-mkt-cat[data-cat="all"]').click();
  assert.equal(await page.locator('.plg-mkt-card[data-mkt-id]').count(), 6);

  const searchInput = page.locator('[data-ig-q]');
  await searchInput.fill('代码审查');
  await page.waitForTimeout(200);
  assert.equal(await page.locator('.plg-mkt-card[data-mkt-id]').count(), 1);
  assert.match(await page.locator('.plg-mkt-card[data-mkt-id]').first().innerText(), /代码审查专家/);
  await page.locator('[data-action="ig-clear-q"]').click();
  await page.waitForTimeout(150);
  assert.equal(await page.locator('.plg-mkt-card[data-mkt-id]').count(), 6);

  // 5. Skill one-click install -> ~/.huixin/skills/<id> + installed state + confirm uninstall
  const skillCard = page.locator('.plg-mkt-card[data-mkt-id="code-review-pro"]');
  assert.match(await skillCard.innerText(), /~\/\.huixin\/skills\/code-review-pro/);
  await skillCard.locator('[data-action="ig-mkt-install"]').click();
  await skillCard.locator('.plg-mkt-installed-pill').waitFor({ timeout: 5000 });
  assert.deepEqual(installCalls[0], { id: 'code-review-pro', confirm: true });

  await skillCard.locator('[data-action="ig-mkt-uninstall"]').click();
  await page.locator('.modal [data-ok]').waitFor({ timeout: 5000 });
  await page.locator('.modal [data-ok]').click();
  await skillCard.locator('[data-action="ig-mkt-install"]').waitFor({ timeout: 5000 });
  assert.deepEqual(uninstallCalls[0], { id: 'code-review-pro' });

  // 6. MCP preview confirm modal -> shows URL + headerRefs + permissions -> confirm install
  const mcpCard = page.locator('.plg-mkt-card[data-mkt-id="github-mcp"]');
  await mcpCard.locator('[data-action="ig-mkt-mcp-preview"]').click();
  const pvModal = page.locator('.modal .plg-mkt-pv');
  await pvModal.waitFor({ timeout: 5000 });
  const pvText = await pvModal.innerText();
  assert.match(pvText, /https:\/\/api\.githubcopilot\.com\/mcp\//);
  assert.match(pvText, /GITHUB_MCP_AUTH/);
  assert.match(pvText, /~\/\.huixin\/mcp\.json/);
  await page.locator('[data-mkt-mcp-confirm]').click();
  await mcpCard.locator('.plg-mkt-installed-pill').waitFor({ timeout: 5000 });
  assert.deepEqual(installCalls[1], { id: 'github-mcp', confirm: true });

  // 7. Web-ext install + "立即打开" opens right-hand extensions dock
  const webCard = page.locator('.plg-mkt-card[data-mkt-id="mdn-docs"]');
  await webCard.locator('[data-action="ig-mkt-install"]').click();
  await webCard.locator('[data-action="ig-mkt-open-ext"]').waitFor({ timeout: 5000 });
  await webCard.locator('[data-action="ig-mkt-open-ext"]').click();
  await page.locator('#app[data-ext="open"]').waitFor({ timeout: 5000 });
  await page.locator('[data-ext-act="close"]').click();

  // 8. Focus auto-incremental sync: external skill added -> window focus triggers POST /api/library/check-changes -> refreshes UI silently
  await page.locator('#ig-tab-skills').click();
  await page.locator('.plg-row-title', { hasText: 'Legacy Note' }).waitFor({ timeout: 5000 });
  assert.equal(await page.locator('.plg-row-title', { hasText: '终端新装技能' }).count(), 0);

  externalSkillReady = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.locator('.plg-row-title', { hasText: '终端新装技能' }).waitFor({ timeout: 5000 });
  assert.equal(checkChangesCalls.length, 1, 'focus triggered exactly one check-changes call');

  // Verify 15s throttle blocks immediate duplicate focus requests
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForTimeout(350);
  assert.equal(checkChangesCalls.length, 1, '15s throttle prevented redundant check-changes request');

  assert.deepEqual(pageErrors, []);
});

test('Full-stack real backend Chrome E2E: real ~/.huixin install/uninstall, MCP preview confirm, extensions bridge, and external skill focus auto-sync', {
  timeout: 120000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'huixin-ui-real-e2e-'));
  const home = path.join(root, 'home');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const relay = createRelay({
    dataDir,
    libraryHome: home,
    integrationEnv: {},
    noModelCalls: true,
    resolveEngines: () => [],
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], dsh: [], pi: [] } },
    harnessScanner: { peek: () => [], subscribe: () => () => {}, status: () => ({}), async close() {} },
    libraryWatchMinIntervalMs: 0,
  });

  const extensionsHost = createExtensionsHost({
    workspaceRoot: root,
    bundledDir: path.join(root, 'bundled-ext'),
    dataDir,
    huixinExtensionsDir: path.join(home, '.huixin', 'extensions'),
    huixinPluginsDir: path.join(home, '.huixin', 'plugins'),
    antigravityPluginsDir: path.join(home, '.gemini', 'config', 'plugins'),
    claudePluginsDir: path.join(home, '.claude', 'plugins', 'cache'),
    codexPluginsDir: path.join(home, '.codex', 'plugins', 'cache'),
  });

  const server = createAppServer({
    relay,
    extensionsHost,
    publicDir: web,
    port: 0,
    noModelCalls: true,
    marketOptions: { offline: true },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(async () => {
    await browser.close();
    server.closeAllConnections();
    if (server.listening) await new Promise((done) => server.close(done));
    await extensionsHost.dispose();
    await relay.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const realOrigin = `http://127.0.0.1:${server.address().port}`;
  const context = await browser.newContext({ viewport: { width: 1360, height: 920 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));

  await page.goto(realOrigin + '/#/integrations/market', { waitUntil: 'domcontentloaded' });
  await page.locator('.plg-mkt-card[data-mkt-id]').first().waitFor({ timeout: 15000 });
  assert.equal(await page.locator('.plg-mkt-card[data-mkt-id]').count(), BUILTIN_ITEMS.length, 'renders all real builtin market items');

  // 1) Real Skill install writes ~/.huixin/skills/code-review-pro/SKILL.md and uninstall deletes it
  const skillCard = page.locator('.plg-mkt-card[data-mkt-id="code-review-pro"]');
  await skillCard.locator('[data-action="ig-mkt-install"]').click();
  await skillCard.locator('.plg-mkt-installed-pill').waitFor({ timeout: 10000 });
  const installedSkillFile = path.join(home, '.huixin', 'skills', 'code-review-pro', 'SKILL.md');
  assert.equal(fs.existsSync(installedSkillFile), true, 'real SKILL.md written to ~/.huixin/skills/code-review-pro');

  await skillCard.locator('[data-action="ig-mkt-uninstall"]').click();
  await page.locator('.modal [data-ok]').waitFor({ timeout: 5000 });
  await page.locator('.modal [data-ok]').click();
  await skillCard.locator('[data-action="ig-mkt-install"]').waitFor({ timeout: 10000 });
  assert.equal(fs.existsSync(installedSkillFile), false, 'real SKILL.md removed after uninstall');

  // 2) Real MCP preview confirm modal installs into real backend
  const mcpCard = page.locator('.plg-mkt-card[data-mkt-id="github-mcp"]');
  await mcpCard.locator('[data-action="ig-mkt-mcp-preview"]').click();
  await page.locator('.modal .plg-mkt-pv').waitFor({ timeout: 5000 });
  assert.match(await page.locator('.modal .plg-mkt-pv').innerText(), /GITHUB_MCP_AUTHORIZATION/);
  await page.locator('[data-mkt-mcp-confirm]').click();
  await mcpCard.locator('.plg-mkt-installed-pill').waitFor({ timeout: 10000 });

  // 3) Real Web-Ext install registers into real extensionsHost & shows inside "侧栏扩展管理"
  const webCard = page.locator('.plg-mkt-card[data-mkt-id="mdn-web-docs"]');
  await webCard.locator('[data-action="ig-mkt-install"]').click();
  await webCard.locator('[data-action="ig-mkt-open-ext"]').waitFor({ timeout: 10000 });
  assert.ok(extensionsHost.list().extensions.some((ext) => ext.id === 'mdn-web-docs'));

  await page.locator('[data-action="ig-open-extensions"]').click();
  await page.locator('#extMgrRoot', { hasText: 'MDN Web Docs' }).waitFor({ timeout: 5000 });
  await page.locator('.modal [data-close]').first().click();
  await page.locator('#extMgrRoot').waitFor({ state: 'detached', timeout: 5000 });

  // 4) Real external Skill creation on disk -> window focus -> real POST /api/library/check-changes -> auto UI update
  await page.locator('#ig-tab-skills').click();
  await page.waitForTimeout(200);
  const extSkillDir = path.join(home, '.huixin', 'skills', 'ext-live-terminal-skill');
  fs.mkdirSync(extSkillDir, { recursive: true });
  fs.writeFileSync(
    path.join(extSkillDir, 'SKILL.md'),
    '---\nname: ext-live-terminal-skill\ndescription: 外部终端新装技能自动同步验证\n---\n\n# External Skill\n',
    'utf8'
  );
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.locator('.plg-row-title', { hasText: 'ext-live-terminal-skill' }).waitFor({ timeout: 10000 });

  assert.deepEqual(pageErrors, []);
});
