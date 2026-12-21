'use strict';

// Real isolated Chrome, real production core/api/model/shell/app, synthetic GET
// endpoints only. No Relay server, native CLI, auth, prewarm, or model process.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { chromium } = require('./node_modules/playwright-core');

const root = path.resolve(__dirname, '..');
const publicRoot = path.join(root, 'v05');
const evidence = path.join(root, '.artifacts/mh-sidebar-project-refresh-20261101/evidence');
const STORAGE_KEY = 'mh-v05-sidebar-folders-v1';
const folders = [
  { project: 'D:\\Synthetic\\Registered A', title: '登记项目 A' },
  { project: 'D:\\Synthetic\\Native B', title: '原生目录 B' },
  { project: 'E:\\Synthetic\\Native C', title: '原生目录 C' },
  { project: 'F:\\Synthetic\\Native D', title: '原生目录 D' },
];
const keyOf = index => 'np_' + String(index).repeat(64);
const catalog = () => ({ items: folders.slice(1).map((folder, index) => ({ id: 'nh_synthetic_' + index,
  nativeId: 'PRIVATE_NATIVE_ID_' + index, engine: 'codex', project: folder.project, projectKey: keyOf(index + 1),
  title: 'PRIVATE_SESSION_TITLE_' + index, text: 'PRIVATE_MESSAGE_BODY_' + index })),
  groups: folders.slice(1).map((folder, index) => ({ ...folder, key: keyOf(index + 1), count: 120 + index,
    updatedAt: '2026-11-01T00:00:00Z' })), statuses: [{ engine: 'codex', status: 'ready' }], nextCursor: null });

function fixtureHtml() {
  const original = fs.readFileSync(path.join(publicRoot, 'index.html'), 'utf8');
  // Keep production HTML/CSS and its exact shell structure, selecting only the
  // actual boot/sidebar modules. The unrelated main view and scanners are inert.
  const withoutScripts = original.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  const modules = ['brand-marks', 'core', 'icons', 'api', 'model', 'shell'];
  const scripts = modules.map(name => '<script src="js/' + name + '.js"></script>').join('\n');
  return withoutScripts.replace('</body>', scripts + `<script>
    for (const name of ['refreshConnections','refreshHarnesses','refreshCliVersions','refreshSchedules']) MH.model[name] = async () => ({});
    MH.model.loadAllGit = () => {};
    MH.views.home = { title: () => '侧栏目录隔离验证', render: () => '<div class="page-scroll"><div class="page-wrap"><h1>侧栏目录刷新</h1><p>合成项目与目录；不连接真实服务或智能体。</p></div></div>' };
  </script><script src="js/app.js"></script></body>`);
}

async function serveFixture(theme) {
  const requests = [], unexpected = [], held = new Set();
  let mode = 'complete', closed = false;
  const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    requests.push({ method: req.method, path: url.pathname, query: url.search });
    if (req.method !== 'GET') { unexpected.push(req.method + ' ' + req.url); json(res, 405, { error: 'NO_MUTATIONS' }); return; }
    if (url.pathname === '/api/native-sessions') {
      if (url.searchParams.has('projectKey')) { json(res, 200, { items: [], nextCursor: null }); return; }
      if (mode === 'hold') { held.add(res); res.on('close', () => held.delete(res)); return; }
      if (mode === 'fail') { json(res, 503, { error: 'Synthetic native directory failure' }); return; }
      json(res, 200, catalog()); return;
    }
    if (url.pathname === '/api/health') { json(res, 200, { noModelCalls: true }); return; }
    if (url.pathname === '/api/state') {
      json(res, 200, { settings: { theme, defaultProject: folders[0].project },
        projects: { a: { id: 'synthetic-a', path: folders[0].project, label: folders[0].title } },
        sessions: {}, tasks: {}, workflows: {}, ui: { seen: {}, dismissed: {} } }); return;
    }
    const emptyEndpoints = { '/api/prompts': 'prompts', '/api/tasks': 'tasks', '/api/sessions': 'sessions', '/api/workflows': 'workflows' };
    if (emptyEndpoints[url.pathname]) { json(res, 200, { [emptyEndpoints[url.pathname]]: [] }); return; }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(fixtureHtml()); return;
    }
    const relative = decodeURIComponent(url.pathname).replace(/^\/+/, '');
    const target = path.resolve(publicRoot, relative);
    if (target.startsWith(publicRoot + path.sep) && /^(?:js|css|assets|fonts)\//.test(relative)
      && /\.(?:js|css|svg|png|woff2?)$/.test(relative) && fs.existsSync(target) && fs.statSync(target).isFile()) {
      const type = target.endsWith('.js') ? 'text/javascript' : target.endsWith('.css') ? 'text/css' : target.endsWith('.svg') ? 'image/svg+xml' : target.endsWith('.woff2') ? 'font/woff2' : 'application/octet-stream';
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }); res.end(fs.readFileSync(target)); return;
    }
    unexpected.push(req.method + ' ' + req.url); json(res, 404, { error: 'UNEXPECTED_FIXTURE_REQUEST' });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  return { origin, requests, unexpected, held,
    setMode(value) { mode = value; },
    release() { mode = 'complete'; for (const res of held) if (!res.destroyed) json(res, 200, catalog()); held.clear(); },
    async close() { if (closed) return; for (const res of held) res.destroy(); held.clear(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); closed = true; },
    isClosed: () => closed };
}

async function projectSnapshot(page) {
  return page.locator('#sidebar .sb-project > .sb-proj').evaluateAll(nodes => nodes.map(node => ({
    path: node.getAttribute('title'), title: node.querySelector('.label')?.textContent,
    pending: node.textContent.includes('待核对'), visible: !!(node.getBoundingClientRect().width && node.getBoundingClientRect().height),
  })));
}

async function assertFolders(page, pending) {
  // A complete cache already renders four rows. Wait for the throttled sidebar
  // paint to reflect the target verification state before taking the snapshot.
  await page.waitForFunction(({ folders, pending }) => {
    const rows = Array.from(document.querySelectorAll('#sidebar .sb-project > .sb-proj'));
    return rows.length === 4 && folders.every((folder, index) => {
      const row = rows.find(node => node.getAttribute('title') === folder.project);
      return row && row.textContent.includes('待核对') === (index > 0 && pending);
    });
  }, { folders, pending });
  const snapshot = await projectSnapshot(page);
  for (const [index, folder] of folders.entries()) {
    const row = snapshot.find(item => item.path === folder.project);
    assert.ok(row, 'missing ' + folder.title);
    assert.equal(row.title, folder.title);
    assert.equal(row.visible, true, folder.title + ' is hidden');
    assert.equal(row.pending, index > 0 && pending, folder.title + ' pending state');
  }
  return snapshot;
}

for (const [width, theme] of [[1440, 'light'], [1100, 'dark']]) {
  test(`same-tab reload preserves every native folder and truthful retry state at ${width} ${theme}`, { timeout: 45000 }, async t => {
    fs.mkdirSync(evidence, { recursive: true });
    const fixture = await serveFixture(theme);
    t.after(() => fixture.close()); // Also reap the listener if Chrome fails to launch.
    const browser = await chromium.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true,
      args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking'] });
    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce', colorScheme: theme });
    const page = await context.newPage(), errors = [], externalRequests = [], screenshots = [];
    const report = { width, theme, origin: fixture.origin, snapshots: {}, screenshots, cleanup: {} };
    t.after(async () => {
      await context.close(); await browser.close(); await fixture.close();
      report.cleanup = { contextClosed: page.isClosed(), browserClosed: !browser.isConnected(), serverClosed: fixture.isClosed(), pendingResponses: fixture.held.size };
      report.pageErrors = errors; report.unexpectedRequests = fixture.unexpected; report.externalRequests = externalRequests;
      fs.writeFileSync(path.join(evidence, 'browser-' + width + '-' + theme + '.json'), JSON.stringify(report, null, 2));
      assert.deepEqual(report.cleanup, { contextClosed: true, browserClosed: true, serverClosed: true, pendingResponses: 0 });
    });
    page.setDefaultTimeout(4000);
    page.on('pageerror', error => errors.push(error.message));
    await context.route('**/*', route => {
      if (new URL(route.request().url()).origin === fixture.origin) return route.continue();
      externalRequests.push(route.request().url()); return route.abort();
    });
    await page.addInitScript(({ theme, folders }) => {
      if (!localStorage.getItem('mh-v05-prefs')) localStorage.setItem('mh-v05-prefs', JSON.stringify({ theme, motion: 'reduced', sidebar: 'open',
        compose: { project: folders[1].project }, projOpen: Object.fromEntries(folders.map(folder => [folder.project.toLowerCase(), false])) }));
    }, { theme, folders });
    await page.clock.install({ time: new Date('2026-11-01T00:00:00.000Z') });
    const paint = () => page.clock.runFor(100);
    const shot = async name => { const file = path.join(evidence, name + '-' + width + '-' + theme + '.png'); await page.screenshot({ path: file }); screenshots.push(file); };

    await page.goto(fixture.origin + '/#/home', { waitUntil: 'load' }); await paint();
    await page.waitForFunction(() => MH.model.ready && MH.model.nativeSessionGroupsLoaded);
    await paint();
    report.snapshots.beforeReload = await assertFolders(page, false);
    await shot('catalog-confirmed');
    const stored = await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)), STORAGE_KEY);
    assert.equal(stored.version, 1);
    assert.equal(stored.rows.length, 3, 'all native folders, including unselected C and D, must be cached');
    for (const row of stored.rows) assert.deepEqual(Object.keys(row).sort(), ['project', 'title']);
    assert.doesNotMatch(JSON.stringify(stored), /PRIVATE_|nativeId|count|messages|text|np_/);
    report.cachedRows = stored.rows;
    assert.equal(await page.evaluate(() => MH.state.compose.project), folders[1].project);

    fixture.setMode('hold');
    await page.reload({ waitUntil: 'load' }); await paint();
    await page.waitForFunction(() => MH.model.ready && MH.model.nativeSessionsLoading);
    report.snapshots.whileCatalogHeld = await assertFolders(page, true);
    assert.equal(await page.evaluate(() => MH.model.projects.length), 1);
    await shot('reload-catalog-pending');
    fixture.release();
    await page.waitForFunction(() => MH.model.nativeSessionGroupsLoaded && !MH.model.nativeSessionsLoading);
    await paint(); report.snapshots.afterCatalogRelease = await assertFolders(page, false);
    await shot('reload-catalog-revalidated');

    fixture.setMode('hold');
    await page.reload({ waitUntil: 'load' }); await paint();
    await page.waitForFunction(() => MH.model.nativeSessionsLoading);
    await page.clock.runFor(20001); await paint();
    await page.waitForFunction(() => MH.model.nativeSessionsError && !MH.model.nativeSessionsLoading);
    await assertFolders(page, true);
    const retry = page.locator('#sidebar [data-action="native-sessions-refresh"]');
    assert.equal(await retry.isVisible(), true);
    assert.match(await page.locator('#sidebar').innerText(), /目录读取失败/);
    await shot('reload-timeout-retry');
    fixture.setMode('fail');
    await retry.click(); await paint();
    await page.waitForFunction(() => MH.model.nativeSessionsError && !MH.model.nativeSessionsLoading);
    report.snapshots.after503 = await assertFolders(page, true);
    assert.equal(await retry.isVisible(), true);
    await shot('reload-failure-retry');
    fixture.release();
    await retry.click(); await paint();
    await page.waitForFunction(() => MH.model.nativeSessionGroupsLoaded && !MH.model.nativeSessionsLoading);
    report.snapshots.afterRetry = await assertFolders(page, false);
    assert.equal(await retry.count(), 0);
    assert.equal(await page.evaluate(() => MH.model.projects.length), 1);
    assert.equal(fixture.requests.some(request => request.method !== 'GET'), false);
    assert.deepEqual(fixture.unexpected, []);
    assert.deepEqual(externalRequests, []);
    assert.deepEqual(errors, []);
  });
}
