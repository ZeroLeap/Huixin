'use strict';
// Actual core router/menu + complete settings/model scripts in private Chrome.
// API metadata is synthetic and controlled; all browser network is aborted.
// No OS folder dialog, user history, model, native CLI or clipboard access.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { chromium } = require('./node_modules/playwright-core');
const root = path.resolve(__dirname, '..');
const evidence = path.join(root, '.artifacts/mh-default-workspace-live-20261101/browser', randomUUID());
const front = ['js/core.js', 'js/icons.js', 'js/model.js', 'js/view-settings.js'];
const read = name => fs.readFileSync(path.join(root, 'v05', name), 'utf8');
const hashes = () => Object.fromEntries(front.map(p => [p, createHash('sha256').update(read(p)).digest('hex')]));

test('default folder settings render metadata, keep the native selection entry and retire stale replies through real router lifecycle', { timeout: 45000 }, async () => {
  fs.mkdirSync(evidence, { recursive: true });
  const report = { passed: false, checks: [], sourceHashes: hashes(), errors: [], browserRequests: [], cleanup: {} };
  const check = name => { report.checks.push(name); process.stdout.write('CHECK ' + name + '\n'); };
  let browser, context, page;
  try {
    browser = await chromium.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true,
      args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-sync', '--proxy-server=http://127.0.0.1:9'] });
    context = await browser.newContext({ viewport: { width: 1100, height: 850 }, reducedMotion: 'reduce' });
    await context.route('**/*', route => { report.browserRequests.push(route.request().url()); return route.abort(); });
    page = await context.newPage(); page.setDefaultTimeout(2500);
    page.on('pageerror', error => report.errors.push(error.message));
    await page.setContent('<main id="view"></main><button id="outside">Outside</button>');
    for (const p of ['css/tokens.css', 'css/base.css', 'css/components.css', 'css/settings.css']) await page.addStyleTag({ content: read(p) });
    await page.addStyleTag({ content: '#view{height:100vh;overflow:auto}#outside{position:fixed;left:2px;bottom:2px}.menu{animation:none!important}.menu.is-leaving{animation:none!important;visibility:hidden}' });
    for (const p of front.slice(0, 2)) await page.addScriptTag({ content: read(p) });
    await page.evaluate(() => {
      window.folderFixture = { calls: [], pending: [], patches: [], posts: [], browseCalls: 0, toasts: [] };
      MH.toast = text => folderFixture.toasts.push(text);
      MH.api = {
        get: (route, options) => { folderFixture.calls.push({ route, hasSignal: !!options?.signal }); if (route !== '/api/projects/default-workspace') return Promise.reject(Error('UNEXPECTED_METADATA_' + route));
          return new Promise((resolve, reject) => folderFixture.pending.push({ resolve, reject })); },
        patch: async (route, body) => { if (route !== '/api/settings') throw Error('UNEXPECTED_PATCH'); folderFixture.patches.push(body); return { ...MH.model.settings, ...body }; },
        post: async (route, body) => { folderFixture.posts.push({ route, body }); throw Error('NO_POST_OR_ENGINE_ALLOWED'); }
      };
    });
    await page.addScriptTag({ content: read('js/model.js') });
    await page.evaluate(() => {
      const M = MH.model;
      M.ready = true; M.settings = { defaultProject: null, defaultEngine: 'codex', executionMode: 'project', theme: 'light' };
      M.projects = [{ id: 'synthetic-chosen', label: 'Chosen synthetic folder', path: 'D:/Synthetic/changed' }]; M.harnesses = []; M.connections = [];
      M.browseFolder = async () => { folderFixture.browseCalls++; throw Error('OS_DIALOG_NOT_ALLOWED'); };
      MH.views.home = { render: () => '<p id="home-fixture">Synthetic home</p>' };
    });
    await page.addScriptTag({ content: read('js/view-settings.js') });
    await page.evaluate(() => { location.hash = '#/settings/general'; });
    await page.waitForFunction(() => folderFixture.pending.length === 1);
    await page.evaluate(() => folderFixture.pending[0].resolve({ workingDirectory: 'D:/Synthetic/app-data/workspaces/default', configuredDefault: null }));
    await page.waitForFunction(() => document.querySelector('#ds-defproj')?.textContent.includes('D:/Synthetic/app-data/workspaces/default'));
    assert.match(await page.locator('#ds-defproj').innerText(), /首次使用自动创建/);
    assert.match(await page.locator('[data-k="pk-defproj"]').innerText(), /应用默认文件夹/);
    assert.equal(await page.evaluate(() => folderFixture.posts.length), 0);
    check('actualCoreMountThenRouteShowsCompleteDefaultPathWithoutCreatingAnything');

    await page.locator('[data-k="pk-defproj"]').click();
    const menu = page.locator('.menu:not(.is-leaving)'); await menu.waitFor();
    assert.equal(await menu.getByText('选择文件夹…', { exact: true }).isVisible(), true);
    assert.equal(await menu.getByText('应用默认文件夹', { exact: true }).isVisible(), true);
    assert.match(await menu.innerText(), /打开系统文件夹选择器/);
    await page.screenshot({ path: path.join(evidence, 'default-path-and-menu.png') });
    await page.evaluate(() => MH.menu.close(true));
    assert.equal(await page.evaluate(() => folderFixture.browseCalls), 0);
    check('defaultMenuOffersSystemFolderSelectionWithoutStartingTheDialog');

    await page.evaluate(() => MH.model.patchSettings({ defaultProject: 'D:/Synthetic/changed' }));
    await page.waitForFunction(() => folderFixture.pending.length === 2);
    await page.evaluate(() => folderFixture.pending[1].resolve({ workingDirectory: 'D:/Synthetic/changed', configuredDefault: 'D:/Synthetic/changed' }));
    await page.waitForFunction(() => document.querySelector('#ds-defproj')?.textContent.includes('D:/Synthetic/changed') && !document.querySelector('#ds-defproj')?.textContent.includes('首次使用'));
    assert.equal(await page.evaluate(() => MH.model.settings.defaultProject), 'D:/Synthetic/changed');
    assert.equal(await page.evaluate(() => folderFixture.patches.length), 1);
    check('settingsEventReloadsMetadataAndShowsTheChangedLocation');

    // Remount, leave while its GET is pending, then remount again. Resolve the
    // old request despite AbortSignal to prove ownership checks, not the stub.
    await page.evaluate(() => { location.hash = '#/home'; });
    await page.locator('#home-fixture').waitFor();
    await page.evaluate(() => { location.hash = '#/settings/general'; });
    await page.waitForFunction(() => folderFixture.pending.length === 3);
    await page.evaluate(() => { location.hash = '#/home'; }); await page.locator('#home-fixture').waitFor();
    await page.evaluate(() => { location.hash = '#/settings/general'; });
    await page.waitForFunction(() => folderFixture.pending.length === 4);
    await page.evaluate(() => {
      folderFixture.pending[3].resolve({ workingDirectory: 'D:/Synthetic/changed', configuredDefault: 'D:/Synthetic/changed' });
      folderFixture.pending[2].resolve({ workingDirectory: 'D:/Synthetic/stale-must-not-display', configuredDefault: 'D:/Synthetic/changed' });
    });
    await page.waitForFunction(() => document.querySelector('#ds-defproj')?.textContent.includes('D:/Synthetic/changed'));
    assert.doesNotMatch(await page.locator('#ds-defproj').innerText(), /stale-must-not-display|正在读取/);
    check('oldResponseFromUnmountedSettingsCannotOverwriteRemountedPage');

    // A same-view route refresh is the actual core fast path (no mount). It
    // must not strand a pending metadata record as loading forever.
    await page.evaluate(() => MH.model.patchSettings({ defaultProject: null }));
    await page.waitForFunction(() => folderFixture.pending.length === 5);
    await page.evaluate(() => folderFixture.pending[4].resolve({ workingDirectory: 'D:/Synthetic/app-data/workspaces/default', configuredDefault: null }));
    await page.waitForFunction(() => document.querySelector('#ds-defproj')?.textContent.includes('D:/Synthetic/app-data/workspaces/default'));
    await page.evaluate(() => { location.hash = '#/home'; }); await page.locator('#home-fixture').waitFor();
    await page.evaluate(() => { location.hash = '#/settings/general'; });
    await page.waitForFunction(() => folderFixture.pending.length === 6);
    await page.evaluate(() => MH.route());
    await page.evaluate(() => folderFixture.pending[5].resolve({ workingDirectory: 'D:/Synthetic/app-data/workspaces/default', configuredDefault: null }));
    await page.waitForFunction(() => document.querySelector('#ds-defproj')?.textContent.includes('D:/Synthetic/app-data/workspaces/default') && !document.querySelector('#ds-defproj')?.textContent.includes('正在读取'));
    await page.locator('[data-k="pk-defproj"]').click();
    await page.locator('.menu:not(.is-leaving)').waitFor();
    assert.equal(await page.locator('.menu:not(.is-leaving)').getByText('重新读取默认位置', { exact: true }).count(), 0);
    await page.evaluate(() => MH.menu.close(true));
    check('sameViewRefreshDoesNotLeaveDefaultMetadataPermanentlyLoading');

    await page.evaluate(() => { location.hash = '#/home'; }); await page.locator('#home-fixture').waitFor();
    await page.evaluate(() => { location.hash = '#/settings/general'; });
    await page.waitForFunction(() => folderFixture.pending.length === 7);
    await page.evaluate(() => folderFixture.pending[6].reject(Error('SYNTHETIC_METADATA_UNAVAILABLE')));
    await page.waitForFunction(() => document.querySelector('#ds-defproj')?.textContent.includes('暂未确认'));
    await page.locator('[data-k="pk-defproj"]').click();
    const retry = page.locator('.menu:not(.is-leaving)').getByText('重新读取默认位置', { exact: true });
    await retry.click(); await page.waitForFunction(() => folderFixture.pending.length === 8);
    await page.evaluate(() => folderFixture.pending[7].resolve({ workingDirectory: 'D:/Synthetic/app-data/workspaces/default', configuredDefault: null }));
    await page.waitForFunction(() => document.querySelector('#ds-defproj')?.textContent.includes('D:/Synthetic/app-data/workspaces/default'));
    assert.doesNotMatch(await page.locator('#ds-defproj').innerText(), /暂未确认|正在读取/);
    check('metadataFailureOffersRetryAndRecoversWithoutCreatingOrStartingAnything');

    assert.deepEqual(report.errors, []); assert.equal(await page.evaluate(() => folderFixture.posts.length), 0); assert.equal(await page.evaluate(() => folderFixture.browseCalls), 0);
    report.calls = await page.evaluate(() => ({ requests: folderFixture.calls, patches: folderFixture.patches, posts: folderFixture.posts, browseCalls: folderFixture.browseCalls }));
    report.completed = true;
  } catch (error) { report.error = { message: error.message, stack: error.stack }; throw error; }
  finally {
    if (context) { await context.close(); report.cleanup.contextClosed = true; }
    if (browser) { await browser.close(); report.cleanup.browserClosed = true; }
    report.sourceHashesAfter = hashes(); report.cleanup.sourcesUnchanged = JSON.stringify(report.sourceHashesAfter) === JSON.stringify(report.sourceHashes);
    report.passed = !!report.completed && !report.error && report.cleanup.contextClosed && report.cleanup.browserClosed && report.cleanup.sourcesUnchanged;
    fs.writeFileSync(path.join(evidence, 'result.json'), JSON.stringify(report, null, 2) + '\n');
    process.stdout.write(JSON.stringify({ passed: report.passed, checks: report.checks.length, evidence: path.join(evidence, 'result.json'), cleanup: report.cleanup, error: report.error?.message }) + '\n');
    assert.equal(report.cleanup.sourcesUnchanged, true);
  }
});
