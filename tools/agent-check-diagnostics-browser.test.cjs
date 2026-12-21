'use strict';
// Production menu/model/settings in isolated Chrome. Mock API only; all network blocked and installer POSTs forbidden.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');
const root = path.resolve(__dirname, '..'), read = file => fs.readFileSync(path.join(root, 'v05', file), 'utf8');

test('Grok and Kimi failures show safe query causes and a retry without losing installed versions or invoking an installer', { timeout: 30000 }, async t => {
  const browser = await chromium.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true,
    args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1100, height: 800 }, reducedMotion: 'reduce' });
  await context.route('**/*', route => route.abort()); const page = await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message)); page.setDefaultTimeout(3000);
  await page.setContent('<button id="agents">Agents</button><main id="cards"></main>');
  for (const file of ['css/tokens.css', 'css/base.css', 'css/components.css', 'css/shell.css', 'css/settings.css']) await page.addStyleTag({ content: read(file) });
  await page.addStyleTag({ content: '#agents{position:fixed;left:20px;bottom:20px}#cards{padding:20px;max-width:700px;margin-left:auto}.menu{animation:none!important}.menu.is-leaving{visibility:hidden;animation:none!important}' });
  await page.addScriptTag({ content: read('js/core.js') }); await page.addScriptTag({ content: read('js/icons.js') });
  await page.evaluate(() => {
    window.checkCalls = []; window.checkToasts = []; window.checkMode = 'errors'; window.cleanupPosts = []; window.installCleaned = false;
    MH.toast = message => checkToasts.push(message); MH.refreshShell = () => {};
    MH.api = { get: async route => {
      checkCalls.push(route); if (!route.startsWith('/api/cli/version-check')) throw Error('NO_AUTH_OR_CONNECTION_SCAN');
      if (checkMode === 'http-error') throw Object.assign(Error('SYNTHETIC_PRIVATE_HTTP_ERROR'), { status: 503 });
      return { rows: ['grok', 'kimi'].map(id => ({ id, found: true, installed: id + ' 1.0.0', installedVer: [1, 0, 0],
        command: 'C:/synthetic/' + id + '.cmd', connectionCommand: 'C:/synthetic/' + id + '.cmd', matchesConnection: true,
        latest: null, updateAvailable: false, updateSupported: false, checkState: 'unknown', error: 'SYNTHETIC_PRIVATE_ERROR',
        checkErrorCode: id === 'grok' ? 'LATEST_TIMEOUT' : 'LATEST_REDIRECT_REJECTED', checkHttpStatus: id === 'kimi' ? 302 : null,
        ...(checkMode === 'available' ? { latest: '1.1.0', updateAvailable: true, updateSupported: true, checkState: 'available',
          error: null, checkErrorCode: null, checkHttpStatus: null, operation: id === 'grok' ? 'install' : null,
          needsCleanup: id === 'grok' && !installCleaned, updating: id === 'grok' && !installCleaned } : {}) })) };
    }, post: async (route, body) => {
      cleanupPosts.push([route, JSON.parse(JSON.stringify(body))]);
      if (route !== '/api/harnesses/grok/install' || Object.keys(body).length !== 1 || body.cleanupOnly !== true) throw Error('INSTALLER_MUST_NOT_RUN');
      installCleaned = true;
      return { ok: false, verified: false, operation: 'install', cleanupOnly: true, cleaned: true, needsCleanup: false, retryInstallRequired: true };
    }, qs: () => '' };
  });
  await page.addScriptTag({ content: read('js/model.js') });
  await page.evaluate(async () => {
    MH.model.connections = ['grok', 'kimi'].map(id => ({ id, command: 'C:/synthetic/' + id + '.cmd', enabled: true, found: true,
      versionText: id + ' 1.0.0', protocol: 'acp', auth: { status: 'unknown' } }));
    MH.model.harnessesLoaded = true; MH.model.harnesses = MH.model.connections.map(item => ({ id: item.id, found: true, versionText: item.versionText }));
    await MH.model.refreshCliVersions(true);
  });
  await page.addScriptTag({ content: read('js/view-settings.js').replace(/\}\)\(\);\s*$/, 'window.checkView={agentVersionCard};})();') });
  const shell = read('js/shell.js'), a = shell.indexOf('  let agentsMenuState = null;'), b = shell.indexOf('  /* ================= 订阅', a);
  assert.ok(a >= 0 && b > a);
  await page.addScriptTag({ content: '(function(){const MH=window.MH,M=MH.model,A=MH.actions,esc=MH.esc;' + shell.slice(a, b) + '})();' });
  await page.evaluate(() => { document.getElementById('agents').addEventListener('click', event => MH.actions['agents-menu'](event.currentTarget));
    document.getElementById('cards').innerHTML = ['grok', 'kimi'].map(id => checkView.agentVersionCard(id).html).join(''); });
  const evidence = path.join(root, '.artifacts/mh-agent-check-install-20261101/evidence/frontend'); fs.mkdirSync(evidence, { recursive: true });
  for (const [width, theme] of [[1100, 'light'], [390, 'dark']]) {
    await page.setViewportSize({ width, height: 800 }); await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
    await page.locator('#agents').click(); const menu = page.locator('.agents-version-menu:not(.is-leaving)'); await menu.waitFor();
    assert.match(await menu.locator('[data-agent-id="grok"]').innerText(), /1\.0\.0[\s\S]*超时/);
    assert.match(await menu.locator('[data-agent-id="kimi"]').innerText(), /1\.0\.0[\s\S]*重定向[\s\S]*302/);
    assert.equal(await menu.locator('[data-agent-update]').count(), 0);
    const allText = await page.locator('body').innerText(); assert.doesNotMatch(allText, /SYNTHETIC_PRIVATE_ERROR|已是最新|已最新/);
    assert.match(await page.locator('[data-agent-version="grok"]').innerText(), /超时/);
    assert.match(await page.locator('[data-agent-version="kimi"]').innerText(), /重定向/);
    const box = await menu.boundingBox(); assert.ok(box.x >= 0 && box.x + box.width <= width + 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.waitForFunction(() => !document.querySelector('.menu.is-leaving'));
    await page.screenshot({ path: path.join(evidence, 'query-errors-' + width + '-' + theme + '.png') });
    const rootElement = await menu.elementHandle();
    await menu.locator('[data-agent-check="grok"]').click();
    await page.waitForFunction(() => checkToasts.some(message => message.includes('部分版本尚未确认')));
    assert.doesNotMatch((await page.evaluate(() => checkToasts)).join(' '), /检测完成|^版本检查完成$/);
    assert.equal(await rootElement.evaluate(node => node.isConnected && !node.classList.contains('is-leaving')), true);
    await page.evaluate(() => MH.menu.close(true));
  }
  await page.evaluate(async () => { checkMode = 'available'; await MH.model.refreshCliVersions(true);
    checkMode = 'http-error'; try { await MH.model.refreshCliVersions(true); } catch {}
    document.getElementById('cards').innerHTML = ['grok', 'kimi'].map(id => checkView.agentVersionCard(id).html).join(''); });
  await page.locator('#agents').click(); const stale = page.locator('.agents-version-menu:not(.is-leaving)'); await stale.waitFor();
  assert.equal(await stale.locator('[data-agent-update="kimi"]').count(), 0);
  const cleanup = stale.locator('[data-agent-update="grok"]');
  assert.equal(await cleanup.getAttribute('aria-label'), '重试清理 Grok'); assert.equal(await cleanup.isEnabled(), true);
  assert.match(await stale.locator('[data-agent-id="kimi"]').innerText(), /1\.0\.0[\s\S]*503/);
  assert.equal(await page.evaluate(() => MH.model.cliVersionOf('kimi').checkStale), true);
  await page.waitForFunction(() => !document.querySelector('.menu.is-leaving'));
  await page.screenshot({ path: path.join(evidence, 'stale-query-cleanup-390-dark.png') });
  await cleanup.click(); const confirmation = page.locator('[role="dialog"].st-confirm'); await confirmation.waitFor();
  assert.match(await confirmation.innerText(), /安装清理/); assert.match(await confirmation.innerText(), /不会重新安装/);
  assert.equal(await page.evaluate(() => cleanupPosts.length), 0);
  await confirmation.locator('[data-ok]').click();
  await page.waitForFunction(() => cleanupPosts.length === 1 && MH.model.cliUpdateStates.grok && MH.model.cliUpdateStates.grok.cleaned === true);
  assert.deepEqual(await page.evaluate(() => cleanupPosts), [['/api/harnesses/grok/install', { cleanupOnly: true }]]);
  assert.match((await page.evaluate(() => checkToasts)).join(' '), /另行.*安装/);
  await page.evaluate(() => { document.getElementById('cards').innerHTML = ['grok', 'kimi'].map(id => checkView.agentVersionCard(id).html).join(''); });
  assert.match(await page.locator('[data-agent-version="grok"]').innerText(), /清理完成[\s\S]*另行.*安装/);
  assert.equal(await page.evaluate(() => MH.model.cliUpdateStates.grok.ok), false);
  assert.ok((await page.evaluate(() => checkCalls)).every(route => route.startsWith('/api/cli/version-check')));
  assert.deepEqual(errors, []);
});
