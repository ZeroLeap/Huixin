'use strict';
// Real Chrome regression test for:
// 1. Team home member cards never crushed/overlapped by presence bar or tall composer draft (Image 2 bug).
// 2. Unified Huixin Plugin Center & Marketplace (4 tabs, browse catalog, inline toggle PATCH, add menu, zero MH leak).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');

const chrome = process.env.HUIXIN_CHROME_PATH || process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const web = path.resolve(__dirname, '../v05');
const origin = 'http://huixin.invalid';

function createFixtures() {
  const space = {
    id: 's1', name: '全栈协作组', mode: 'mention', color: '#0d9488',
    folders: ['D:/Project/demo'],
    members: [
      { id: 'm1', name: 'Codex', role: '后端 · 排障审查', engine: 'codex', model: 'gpt-5.4', avatarColor: '#f43f5e', avatarShape: 'circle' },
      { id: 'm2', name: 'Antigravity', role: '前端 · 交互架构', engine: 'antigravity', model: 'gemini-4', avatarColor: '#2563eb', avatarShape: 'squircle' },
    ],
  };
  const project = { id: 'p1', path: 'D:/Project/demo', label: '彗心前端工作台', git: { branch: 'refactor/hot-path-20261112', dirty: true } };
  const engines = [
    { id: 'codex', found: true, enabled: true, protocol: 'codex', capabilities: { executionModes: ['project', 'full'] } },
    { id: 'antigravity', found: true, enabled: true, protocol: 'acp', capabilities: { executionModes: ['project', 'full'] } },
  ];
  const libraryData = {
    skills: {
      groups: [
        { id: 'sk-gmail', name: 'gmail', displayName: 'Gmail', description: 'Read, search, send, and manage Gmail messages', enabled: true, available: true, sources: [{ source: 'antigravity-plugin', sourceLabel: 'Antigravity 已安装插件 · gmail', path: 'C:/synthetic/plugins/gmail/skills/gmail' }] },
        { id: 'sk-canvas', name: 'canvas', displayName: 'Canvas', description: 'Live React canvas beside conversation', enabled: true, available: true, sources: [{ source: 'agents', sourceLabel: '共享 .agents', path: 'C:/synthetic/skills/canvas' }] },
      ],
      roots: [],
      summary: { total: 2, enabled: 2, duplicates: 0, conflicts: 0, missing: 0 },
    },
    mcp: {
      groups: [
        { id: 'mcp-browser', name: 'mh_browser', displayName: '彗心内置浏览器', description: '右栏受管浏览器', transport: 'stdio', builtin: true, source: 'mh', enabled: true, available: true, sources: [{ source: 'mh', sourceLabel: '彗心内置', path: 'builtin' }] },
        { id: 'mcp-github', name: 'github', displayName: 'GitHub', description: 'Triage PRs, issues, CI, and publish flows', transport: 'http', url: 'https://api.githubcopilot.com/mcp/', enabled: true, available: true, sources: [{ source: 'codex', sourceLabel: 'Codex', path: '~/.codex/config.toml' }] },
      ],
      sources: [],
      summary: { total: 2, enabled: 2, duplicates: 0, conflicts: 0, missing: 0 },
    },
    scannedAt: '2026-12-13T12:00:00.000Z',
    partial: false,
  };
  return { space, project, engines, libraryData };
}

test('team home prevents member card overlap on long drafts and unified Plugin Center works end-to-end', {
  timeout: 120000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());

  const fx = createFixtures();
  const patches = [];
  const managed = [], pluginId = 'a'.repeat(24), revision = 'b'.repeat(64);
  const context = await browser.newContext({ viewport: { width: 1280, height: 760 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));

  const replies = {
    capabilities: { spaces: { supported: true }, schedules: { supported: true }, memory: { supported: true }, ssh: { supported: true } },
    health: { ok: true, listen: '127.0.0.1:8809', noModelCalls: false },
    spaces: { spaces: [fx.space] },
    state: {
      sessions: {}, spaces: { s1: fx.space }, tasks: {}, workflows: {}, ui: {},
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
    if (url.pathname.startsWith('/api/library/')) {
      const m = url.pathname.match(/^\/api\/library\/(skills|mcp)\/([^/]+)$/);
      if (m && req.method() === 'PATCH') {
        const body = req.postDataJSON();
        patches.push({ kind: m[1], id: decodeURIComponent(m[2]), body });
        const item = fx.libraryData[m[1]].groups.find(g => g.id === decodeURIComponent(m[2]));
        if (item) item.enabled = body.enabled;
        return route.fulfill({ json: { ok: true } });
      }
      if (url.pathname === '/api/library/sync') return route.fulfill({ json: fx.libraryData });
    }
    if (url.pathname === '/api/library') return route.fulfill({ json: fx.libraryData });
    if (url.pathname.startsWith('/api/plugins/') || url.pathname.endsWith('/probe')) {
      const body = req.postDataJSON();
      managed.push([req.method(),url.pathname,body]);
      if (url.pathname === '/api/plugins/install') {
        fx.libraryData.mcp.groups.push({ ...body, id: pluginId, revision, source:'mh', manual:true, enabled:true, available:true });
      }
      if (req.method() === 'DELETE') fx.libraryData.mcp.groups = fx.libraryData.mcp.groups.filter(g => g.id !== pluginId);
      if (url.pathname.endsWith('/probe')) return route.fulfill({ json: { id:pluginId,revision,version:'2025-11-25',elapsedMs:12,supportsTools:true,tools:['fixture_read'] } });
      return route.fulfill({ json: { ok:true } });
    }
    if (url.pathname.startsWith('/api/')) return route.fulfill({ json: replies[url.pathname.slice(5)] || {} });
    const file = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return file.startsWith(web + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
  });

  await page.addInitScript(() => {
    localStorage.setItem('mh-v05-prefs', JSON.stringify({ theme: 'light', space: 's1', lastSpace: 's1' }));
  });

  // 1. Verify Team Home member cards never overlap presence bar or composer even with tall draft
  await page.goto(origin + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.locator('.home-starts.home-team .ht-card').first().waitFor({ timeout: 10000 });
  await page.locator('.ws-presence:not([hidden])').first().waitFor({ timeout: 10000 });
  const input = page.locator('.home-composer textarea').first();
  await input.fill('第一行\n\n第二行\n\n第三行\n\n第四行\n\n第五行\n\n第六行\n\n第七行\n\n第八行\n\n第九行\n\n第十行');
  await page.waitForTimeout(150);

  const layout = await page.evaluate(() => {
    const starts = document.querySelector('.home-starts.home-team').getBoundingClientRect();
    const card = document.querySelector('.ht-card').getBoundingClientRect();
    const presence = document.querySelector('.ws-presence').getBoundingClientRect();
    const composer = document.querySelector('.home-composer').getBoundingClientRect();
    const home = document.querySelector('.home');
    return {
      startsHeight: Math.round(starts.height),
      cardBottom: Math.round(card.bottom),
      presenceTop: Math.round(presence.top),
      composerTop: Math.round(composer.top),
      gap: Math.round(presence.top - card.bottom),
      scrollable: home.scrollHeight > home.clientHeight,
      hasHuixinGlobal: typeof window.Huixin === 'object' && window.Huixin === window.MH,
    };
  });
  assert.ok(layout.startsHeight >= 100, 'member cards container must not shrink to 40px');
  assert.ok(layout.gap >= 10, `member cards must stay clearly above presence bar (got gap ${layout.gap}px)`);
  assert.ok(layout.presenceTop < layout.composerTop, 'presence bar stays above composer');
  assert.equal(layout.scrollable, true, 'home container expands and scrolls cleanly');
  assert.equal(layout.hasHuixinGlobal, true, 'window.Huixin alias is exposed');

  // 2. Navigate via #/plugins alias to unified Plugin Center
  await page.goto(origin + '/#/plugins', { waitUntil: 'domcontentloaded' });
  await page.locator('.plg-head .plg-h1').waitFor({ timeout: 10000 });
  assert.equal((await page.locator('.plg-head .plg-h1').textContent()).trim(), '插件');
  assert.equal(await page.locator('.plg-tab').count(), 4);

  // Installed plugins tab renders Gmail, GitHub, Canvas, Huixin Browser
  await page.locator('.plg-row-title').first().waitFor({ timeout: 10000 });
  const pluginTitles = await page.locator('.plg-row-title').allTextContents();
  assert.ok(pluginTitles.includes('Gmail'), 'Gmail plugin aggregated');
  assert.ok(pluginTitles.includes('GitHub'), 'GitHub MCP plugin shown');
  assert.ok(pluginTitles.includes('Canvas 实时画布'), 'Canvas skill plugin shown');
  assert.ok(pluginTitles.includes('彗心内置浏览器'), 'Built-in browser shown with Huixin name');

  // Toggle switch dispatches real PATCH /api/library/skills/sk-gmail
  await page.locator('.plg-row', { hasText: 'Gmail' }).locator('.plg-switch').click();
  await page.waitForTimeout(150);
  assert.equal(patches.length, 1);
  assert.equal(patches[0].kind, 'skills');
  assert.equal(patches[0].id, 'sk-gmail');
  assert.equal(patches[0].body.enabled, false);

  // Browse Catalog (Plugin Marketplace)
  await page.locator('[data-action="ig-market-toggle"]').click();
  await page.locator('.plg-grid .plg-card').first().waitFor({ timeout: 5000 });
  assert.equal((await page.locator('.plg-head .plg-h1').textContent()).trim(), '插件市场');
  assert.ok((await page.locator('.plg-card').count()) >= 12, 'marketplace displays rich ecosystem apps');

  // Return to plugins and switch to Apps tab
  await page.locator('[data-action="ig-market-toggle"]').click();
  await page.locator('#ig-tab-apps').click();
  await page.waitForTimeout(100);
  const appText = await page.locator('.plg-list').textContent();
  assert.match(appText, /Cloudflare/);
  assert.match(appText, /Figma/);
  assert.match(appText, /Gmail/);

  // Add dropdown menu opens cleanly
  await page.locator('[data-action="ig-add-menu"]').click();
  await page.locator('.menu .menu-item', { hasText: '粘贴 JSON 快速导入 MCP' }).waitFor({ timeout: 5000 });
  await page.locator('.menu .menu-item', { hasText: '粘贴 JSON 快速导入 MCP' }).click();
  const endpoint = 'https://fixture.invalid/' + 'x'.repeat(160);
  await page.locator('#plg-json-input').fill(JSON.stringify({mcpServers:{demo:{url:endpoint,headers:{Authorization:'Bearer raw-synthetic'}}}}));
  await page.locator('[data-json-next]').click();
  assert.equal(await page.locator('[data-config=headerRefs]').inputValue(), JSON.stringify({Authorization:'DEMO_AUTHORIZATION'},null,2));
  await page.locator('[data-config-save]').click();
  await page.locator('#ig-tab-mcp').click();
  const entry = page.locator('.plg-row').filter({ has: page.locator('.plg-row-title', { hasText:'demo' }) });
  await entry.locator('.plg-row-trigger').click({timeout:5000});
  await entry.locator('[data-action=ig-probe]').click({timeout:5000});
  assert.deepEqual(managed,[['POST','/api/plugins/install',{name:'demo',transport:'http',url:endpoint,headerRefs:{Authorization:'DEMO_AUTHORIZATION'}}]]);
  await page.setViewportSize({width:390,height:720});
  const modal = page.locator('.modal');
  assert.ok(await modal.locator('.modal-body').evaluate(e => e.scrollWidth <= e.clientWidth + 1));
  await modal.locator('[data-probe-go]').click();
  await modal.locator('[data-probe-result]', {hasText:'fixture_read'}).waitFor({timeout:5000});
  assert.deepEqual(managed[1],['POST','/api/mcp/'+pluginId+'/probe',{revision,confirm:true}]);
  await modal.locator('.modal-foot [data-close]').click();
  await entry.locator('[data-action=ig-uninstall]').click({timeout:5000});
  assert.equal(managed.length,2);
  await modal.locator('[data-ok]').click();
  await entry.waitFor({state:'detached',timeout:5000});
  assert.deepEqual(managed[2],['DELETE','/api/plugins/'+pluginId,{revision}]);

  assert.deepEqual(pageErrors, []);
});

test('SSH host cards clip long hostnames, explain sftp_channel_closed, and Trash/Workbench handle empty payloads cleanly', {
  timeout: 45000,
  skip: !chrome && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));

  const origin = 'http://127.0.0.1:4196';
  const replies = {
    state: { engines: [{ id: 'codex', name: 'Codex', available: true, models: ['gpt-5'] }], settings: { defaultEngine: 'codex' } },
    spaces: { spaces: [] },
    sessions: { sessions: [] },
    projects: { projects: [] },
    tasks: { tasks: [] },
    teams: { teams: [] },
    workflows: { workflows: [] },
    schedules: { schedules: [] },
    prompts: { prompts: [] },
    'projects/trash': { items: [] },
    usage: { days: [], totals: {} },
    'ssh/discovery': {
      hosts: [
        { id: 'hostinger-31', host: '31.220.57.138', user: 'root', port: 22, identity: 'id_ed25519' },
        { id: 'vip.menghuaxunying.com', host: '43.156.134.15', user: 'ubuntu', port: 22, identity: 'image-site' },
        { id: 'very-long-production-cluster-node-01.example.org', host: '10.0.0.9', user: 'ops', port: 33102, identity: 'id_ed25519' },
        { id: 'cpacli', host: '107.172.204.38', user: 'root', port: 22, identity: 'id_ed25519' },
      ],
      keys: [{ id: 'id_ed25519', label: 'id_ed25519' }],
      sessions: [],
    },
    'ssh/connect': { id: 'c1', host: '31.220.57.138', user: 'root', port: 22, status: 'connected' },
    'ssh/metrics': { sampledAt: new Date().toISOString(), cpu: { percent: 12.7 }, memory: { usedBytes: 1e9, totalBytes: 8e9 }, disk: { usedBytes: 1e10, totalBytes: 8e10 }, network: { rxBytesPerSecond: 1024, txBytesPerSecond: 512 } },
    'ssh/terminal/open': { status: 'running', output: 'ready\r\n' },
    'ssh/terminal/output': { status: 'running', output: 'ready\r\n' },
  };

  await page.route('**/*', async (route) => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname === '/api/ssh/files/list') return route.fulfill({ status: 502, json: { error: 'sftp_channel_closed' } });
    if (url.pathname.startsWith('/api/')) return route.fulfill({ json: replies[url.pathname.slice(5)] || {} });
    const file = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return file.startsWith(web + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
  });

  await page.goto(origin + '/#/ssh', { waitUntil: 'domcontentloaded' });
  await page.locator('.ssh-preset-card').first().waitFor({ timeout: 10000 });
  const clipOk = await page.evaluate(() => {
    const cards = Array.from(document.querySelectorAll('.ssh-preset-card'));
    return cards.every((card) => {
      const cr = card.getBoundingClientRect();
      const port = card.querySelector('.ssh-preset-port').getBoundingClientRect();
      const id = card.querySelector('.ssh-preset-id').getBoundingClientRect();
      return port.right <= cr.right + 1 && id.right <= port.left + 1;
    });
  });
  assert.equal(clipOk, true, 'SSH host IDs and ports must never overflow outside preset cards');

  await page.locator('[data-pick-host="0"]').click();
  await page.locator('form.ssh-connect button[type="submit"]').click();
  await page.locator('.ssh-tab[data-ssh="files"]').waitFor({ timeout: 5000 });
  await page.locator('.ssh-tab[data-ssh="files"]').click();
  await page.locator('.ssh-error-box').waitFor({ timeout: 5000 });
  const errText = await page.locator('.ssh-error-box').innerText();
  assert.match(errText, /SFTP 文件通道已关闭或未能建立/);
  assert.match(errText, /切到终端排查/);

  await page.goto(origin + '/#/trash', { waitUntil: 'domcontentloaded' });
  await page.locator('.trash-empty').waitFor({ timeout: 5000 });
  assert.equal(await page.locator('[data-trash-error]').isVisible(), false, 'Trash tolerates missing settings object without raw JS error');

  await page.goto(origin + '/#/workbench', { waitUntil: 'domcontentloaded' });
  await page.locator('.wb-cap-bar.is-empty').waitFor({ timeout: 5000 });
  assert.equal(await page.locator('.wb-bar-fill.is-idle').count(), 4, 'Workbench zero-data chart shows uniform idle slots instead of fake colored bars');

  assert.deepEqual(pageErrors, []);
});
