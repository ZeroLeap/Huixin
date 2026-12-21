'use strict';
// Real v05 Settings UI + real local createAppServer + real Chrome Playwright.
// Verifies web-tools overflow fixes, Huixin toggle switches, dark-card CSS borders,
// all major Settings tabs layout containment, and persistent Settings shell tab switching.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const child = require('node:child_process');

const root = path.resolve(__dirname, '..');
const CHROME = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

const nativeSpawn = child.spawn;
child.spawn = function guardedSpawn(command, args, options) {
  assert.equal(path.resolve(command).toLowerCase(), path.resolve(CHROME).toLowerCase(), 'NO_CLI_OR_OTHER_PROCESS');
  return nativeSpawn.call(this, command, args, options);
};
for (const name of ['spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  child[name] = () => { throw Error('NO_NATIVE_PROCESS_' + name); };
}

const { chromium } = require('./node_modules/playwright-core');
const { createRelay } = require('../app/lib/relay');
const { createAppServer } = require('../app/lib/http');
const { createMemoryVault } = require('../app/lib/model-sources');

const browserOpts = { timeout: 60000, skip: !fs.existsSync(CHROME) && 'Chrome not found; set MH_CHROME_PATH' };

async function createSettingsFixture(t, { viewport = { width: 1120, height: 840 }, reducedMotion = 'no-preference' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-web-tools-settings-ux-'));
  const project = path.join(dir, 'project');
  fs.mkdirSync(project, { recursive: true });
  const rows = [
    { id: 'codex', name: 'Codex', found: true, versionText: '0.1.0', canSteer: true, auth: { status: 'ok', detail: 'tester@example.com' } },
    { id: 'claude', name: 'Claude Code', found: true, versionText: '1.0.0', canSteer: true, auth: { status: 'ok' } },
    { id: 'antigravity', name: 'Antigravity', found: true, versionText: '1.0.0', canSteer: true, auth: { status: 'ok' } }
  ];
  const scanner = {
    peek: () => rows,
    scan: async () => rows,
    scanHarnessesAsync: async () => rows,
    commandFor: async () => 'synthetic-never-executed',
    subscribe: () => () => {},
    status: () => ({ scanning: false }),
    async close() {}
  };
  const relay = createRelay({
    dataDir: path.join(dir, 'data'),
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
    skillRoots: [],
    mcpSources: [],
    libraryHome: path.join(dir, 'empty-home'),
    integrationEnv: {},
    nativeHistory: { home: path.join(dir, 'empty-home'), roots: { codex: [], grok: [], claude: [], kimi: [], pi: [], kimi2: [], dsh: [] } },
    modelSourceVault: createMemoryVault(),
    engineScanner: scanner,
    harnessScanner: scanner,
    git: { run: async () => ({ ok: false, stderr: 'synthetic' }) },
    resolveEngines: () => rows
  });
  relay.store.state.settings.autoCollectArtifacts = false;
  relay.createProject({ path: project, label: 'Layout Audit Project' });

  const server = createAppServer({ relay, publicDir: path.join(root, 'v05'), port: 0 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;

  const pageErrors = [];
  const externalRequests = [];
  const browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking']
  });
  const context = await browser.newContext({ viewport, reducedMotion });
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) {
      externalRequests.push(url.href);
      return route.abort();
    }
    if (/^\/api\/engines\/[^/]+\/models/.test(url.pathname)) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ models: [{ id: 'gpt-5.4', name: 'GPT-5.4', efforts: ['low', 'medium', 'high'] }], capabilities: { image: true, fsRead: true, fsWrite: true } })
      });
    }
    if (url.pathname === '/api/quota') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"accounts":[]}' });
    }
    if (url.pathname === '/api/cli/version-check') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"rows":[]}' });
    }
    return route.continue();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  page.on('pageerror', (err) => pageErrors.push(err.message));

  t.after(async () => {
    const errors = [];
    const safe = async (fn) => { try { await fn(); } catch (err) { errors.push(err); } };
    await safe(() => context.close());
    await safe(() => browser.close());
    server.closeAllConnections();
    await safe(() => new Promise((resolve) => server.close(resolve)));
    await safe(() => relay.close());
    const resolved = path.resolve(dir);
    if (resolved.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(resolved).startsWith('mh-web-tools-settings-ux-')) {
      fs.rmSync(resolved, { recursive: true, force: true });
    }
    if (errors.length) throw new AggregateError(errors, 'Settings UX fixture cleanup failed');
  });

  return { relay, server, origin, page, context, pageErrors, externalRequests };
}

test('settings.css preserves dark card top borders, defines Huixin web-tools switches, and avoids opacity:0 swap flashes', () => {
  const settingsCss = fs.readFileSync(path.join(root, 'v05/css/settings.css'), 'utf8');
  assert.doesNotMatch(settingsCss, /var\(--rim\),\s*inset\s+0\s+0\s+0/);
  assert.doesNotMatch(settingsCss, /inset\s+0\s+1px\s+0[^;]*inset\s+0\s+0\s+0/);
  assert.match(settingsCss, /\[data-web-tools-root\]\s+\.st-row\s+input\[type="checkbox"\]/);
  assert.match(settingsCss, /appearance:\s*none;/);
  assert.match(settingsCss, /\.st-page\.st-page-swap-a/);
  assert.match(settingsCss, /\.st-page\.st-page-swap-b/);
  assert.match(settingsCss, /@keyframes\s+mh-st-page-swap-a[\s\S]*?from\s*\{\s*opacity:\s*\.72;/);
  assert.match(settingsCss, /@keyframes\s+mh-st-content-in[\s\S]*?from\s*\{\s*opacity:\s*\.72;/);

  const viewSettingsJs = fs.readFileSync(path.join(root, 'v05/js/view-settings.js'), 'utf8');
  assert.match(viewSettingsJs, /canUpdate\s*\(/);
  assert.match(viewSettingsJs, /shellOffs/);
  assert.match(viewSettingsJs, /sectionOffs/);
  assert.match(viewSettingsJs, /st-page-swap-/);
});

test('Settings web-tools and all major tabs have zero horizontal overflow at 960px, 1120px, and 1366px, with sleek switches inside card bounds', browserOpts, async (t) => {
  const f = await createSettingsFixture(t, { viewport: { width: 1366, height: 860 }, reducedMotion: 'reduce' });
  await f.page.goto(f.origin + '/#/settings/web-tools');
  await f.page.waitForFunction(() => window.MH && MH.model && MH.model.ready);
  await f.page.locator('[data-web-tools-form]').waitFor();
  await f.page.locator('[data-web-tools-status]').filter({ hasText: '当前配置' }).waitFor();

  const widths = [960, 1120, 1366];
  const sections = ['general', 'agents', 'model-sources', 'web-tools', 'voice', 'collab', 'projects', 'files', 'revert-recovery', 'remote', 'environment', 'shortcuts', 'about'];

  for (const width of widths) {
    await f.page.setViewportSize({ width, height: 860 });
    for (const theme of ['light', 'dark']) {
      await f.page.evaluate((th) => { MH.setTheme(th); location.hash = '#/settings/web-tools'; }, theme);
      await f.page.locator('.st-page[data-section="web-tools"] [data-web-tools-form]').waitFor();

      const wtAudit = await f.page.evaluate(() => {
        const doc = document.documentElement;
        const shell = document.querySelector('.st-shell');
        const main = document.querySelector('.st-main');
        const page = document.querySelector('.st-page');
        const mainRect = main.getBoundingClientRect();
        const switches = Array.from(document.querySelectorAll('[data-web-tools-root] .st-row input[type="checkbox"]')).map((input) => {
          const card = input.closest('.st-card');
          const row = input.closest('.st-row');
          const label = row.querySelector('.st-label');
          const sr = input.getBoundingClientRect();
          const cr = card.getBoundingClientRect();
          const lr = label.getBoundingClientRect();
          const cs = getComputedStyle(input);
          return {
            field: input.dataset.webToolsField,
            appearance: cs.appearance,
            width: Math.round(sr.width),
            height: Math.round(sr.height),
            insideCardRight: sr.right <= cr.right - 8,
            insideCardLeft: sr.left >= cr.left,
            insideMainRight: sr.right <= mainRect.right - 8,
            onRightOfLabel: sr.left > lr.left,
            marginRight: Math.round(cr.right - sr.right)
          };
        });
        const clippedControls = [];
        for (const el of page.querySelectorAll('.st-card, input, textarea, select, button')) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          if (r.right > mainRect.right + 1) clippedControls.push({ tag: el.tagName, diff: Math.round(r.right - mainRect.right) });
          const card = el.closest('.st-card');
          if (card && el !== card) {
            const cr = card.getBoundingClientRect();
            if (r.right > cr.right + 1) clippedControls.push({ tag: el.tagName, cardDiff: Math.round(r.right - cr.right) });
          }
        }
        return {
          docOverflow: doc.scrollWidth - doc.clientWidth,
          shellOverflow: shell.scrollWidth - shell.clientWidth,
          mainOverflow: main.scrollWidth - main.clientWidth,
          pageOverflow: page.scrollWidth - page.clientWidth,
          switches,
          clippedControls
        };
      });

      assert.ok(wtAudit.docOverflow <= 1, `w=${width} ${theme} doc overflow ${wtAudit.docOverflow}`);
      assert.ok(wtAudit.shellOverflow <= 1, `w=${width} ${theme} shell overflow ${wtAudit.shellOverflow}`);
      assert.ok(wtAudit.mainOverflow <= 1, `w=${width} ${theme} main overflow ${wtAudit.mainOverflow}`);
      assert.ok(wtAudit.pageOverflow <= 1, `w=${width} ${theme} page overflow ${wtAudit.pageOverflow}`);
      assert.deepEqual(wtAudit.clippedControls, [], `w=${width} ${theme} clipped controls`);
      assert.equal(wtAudit.switches.length, 2);
      for (const sw of wtAudit.switches) {
        assert.equal(sw.appearance, 'none', `w=${width} ${theme} ${sw.field} should use appearance:none switch`);
        assert.ok(sw.width >= 32 && sw.height >= 18 && sw.width > sw.height, `w=${width} ${theme} ${sw.field} pill geometry ${sw.width}x${sw.height}`);
        assert.equal(sw.insideCardRight, true, `w=${width} ${theme} ${sw.field} switch right inside card (margin=${sw.marginRight})`);
        assert.equal(sw.insideCardLeft, true, `w=${width} ${theme} ${sw.field} switch left inside card`);
        assert.equal(sw.insideMainRight, true, `w=${width} ${theme} ${sw.field} switch inside main`);
        assert.equal(sw.onRightOfLabel, true, `w=${width} ${theme} ${sw.field} switch stays on right of label`);
      }
    }

    // Check ALL major Settings sections at this viewport width
    for (const sec of sections) {
      await f.page.evaluate((s) => { location.hash = '#/settings/' + s; }, sec);
      await f.page.locator(`.st-page[data-section="${sec}"]`).waitFor();
      const overflow = await f.page.evaluate(() => {
        const doc = document.documentElement;
        const main = document.querySelector('.st-main');
        const page = document.querySelector('.st-page');
        return {
          doc: doc.scrollWidth - doc.clientWidth,
          main: main ? main.scrollWidth - main.clientWidth : 0,
          page: page ? page.scrollWidth - page.clientWidth : 0
        };
      });
      assert.ok(overflow.doc <= 1 && overflow.main <= 1 && overflow.page <= 1, `w=${width} section=${sec} overflow=${JSON.stringify(overflow)}`);
    }
  }

  // Toggle both web-tools switches, save cleanly, and verify persistence
  await f.page.setViewportSize({ width: 1120, height: 860 });
  await f.page.evaluate(() => { location.hash = '#/settings/web-tools'; });
  await f.page.locator('[data-web-tools-form]').waitFor();
  await f.page.locator('[data-web-tools-status]').filter({ hasText: '当前配置' }).waitFor();

  const fetchSwitch = f.page.locator('[data-web-tools-field="fetch.enabled"]');
  const searchSwitch = f.page.locator('[data-web-tools-field="search.enabled"]');
  assert.equal(await fetchSwitch.isChecked(), false);
  assert.equal(await searchSwitch.isChecked(), true);

  await fetchSwitch.click();
  await searchSwitch.click();
  assert.equal(await fetchSwitch.isChecked(), true);
  assert.equal(await searchSwitch.isChecked(), false);
  await f.page.locator('[data-web-tools-status]').filter({ hasText: '尚未保存' }).waitFor();
  assert.equal(await f.page.locator('[data-web-tools-save]').isDisabled(), false);

  const patchDone = f.page.waitForResponse((res) => res.request().method() === 'PATCH' && new URL(res.url()).pathname === '/api/settings');
  await f.page.locator('[data-web-tools-save]').click();
  assert.equal((await patchDone).status(), 200);
  await f.page.locator('[data-web-tools-status]').filter({ hasText: '已保存并核对' }).waitFor();
  assert.equal(f.relay.getSettings().webTools.fetch.enabled, true);
  assert.equal(f.relay.getSettings().webTools.search.enabled, false);

  await f.page.reload();
  await f.page.locator('[data-web-tools-form]').waitFor();
  await f.page.locator('[data-web-tools-status]').filter({ hasText: '当前配置' }).waitFor();
  assert.equal(await fetchSwitch.isChecked(), true);
  assert.equal(await searchSwitch.isChecked(), false);

  assert.deepEqual(f.pageErrors, []);
  assert.deepEqual(f.externalRequests, []);
});

test('Switching Settings tabs keeps .st-nav mounted, preserves .st-nav-list.scrollTop, updates aria-current in place, and swaps .st-page smoothly', browserOpts, async (t) => {
  // Short viewport height (480px) ensures .st-nav-list has vertical scroll overflow so scrollTop preservation is truly tested!
  const f = await createSettingsFixture(t, { viewport: { width: 1120, height: 480 }, reducedMotion: 'no-preference' });
  await f.page.goto(f.origin + '/#/settings/general');
  await f.page.waitForFunction(() => window.MH && MH.model && MH.model.ready);
  await f.page.locator('.st-page[data-section="general"]').waitFor();
  // Wait for initial sidebar collapse and view-enter entry animation to settle so Playwright's click does not re-center during motion
  await f.page.waitForFunction(() => {
    const nav = document.querySelector('.st-nav');
    if (!nav || nav.getBoundingClientRect().left >= 90) return false;
    const anims = typeof document.getAnimations === 'function' ? document.getAnimations() : [];
    return anims.every((a) => {
      const target = a.effect && a.effect.target;
      return !target || (target.id !== 'view' && !target.classList?.contains('st-page') && target.id !== 'sidebar') || a.playState === 'finished';
    });
  });

  const initial = await f.page.evaluate(() => {
    const nav = document.querySelector('.st-nav');
    const navList = document.querySelector('[data-st-nav-list]');
    const navItem = document.querySelector('.st-nav-item[data-st-nav="collab"]');
    const main = document.querySelector('.st-main');
    window.__stPersistRefs = { nav, navList, navItem };
    // Scroll navList so collab/projects/files sit comfortably inside the visible viewport
    navList.scrollTop = 140;
    if (main) main.scrollTop = 180;
    return {
      canScrollNav: navList.scrollHeight > navList.clientHeight + 80,
      itemHeight: Math.round(navItem.getBoundingClientRect().height),
      navScrollTop: navList.scrollTop,
      mainScrollTop: main ? main.scrollTop : 0
    };
  });
  assert.equal(initial.canScrollNav, true, 'navList should overflow vertically at 480px viewport height');
  assert.ok(initial.itemHeight >= 32, `nav items must not flex-shrink when navList scrolls (got ${initial.itemHeight}px)`);
  assert.ok(initial.navScrollTop >= 120, 'navList scrollTop should be non-zero before switch');

  // Switch general -> collab via real click on nav item
  await f.page.locator('.st-nav-item[data-st-nav="collab"]').click();
  await f.page.locator('.st-page[data-section="collab"]').waitFor();

  const afterFirst = await f.page.evaluate(() => {
    const nav = document.querySelector('.st-nav');
    const navList = document.querySelector('[data-st-nav-list]');
    const navItem = document.querySelector('.st-nav-item[data-st-nav="collab"]');
    const page = document.querySelector('.st-page');
    const main = document.querySelector('.st-main');
    const currents = Array.from(document.querySelectorAll('.st-nav-item[aria-current="page"]')).map((el) => el.dataset.stNav);
    const swapClass = page.classList.contains('st-page-swap-a') ? 'a' : page.classList.contains('st-page-swap-b') ? 'b' : '';
    const opacity = parseFloat(getComputedStyle(page).opacity);
    return {
      sameNav: nav === window.__stPersistRefs.nav,
      sameNavList: navList === window.__stPersistRefs.navList,
      sameNavItem: navItem === window.__stPersistRefs.navItem,
      navScrollTop: navList.scrollTop,
      mainScrollTop: main ? main.scrollTop : -1,
      currents,
      swapClass,
      opacity,
      ghostCount: document.querySelectorAll('.view-leave-ghost').length
    };
  });

  assert.equal(afterFirst.sameNav, true, '.st-nav DOM node must stay identical across Settings tab switches');
  assert.equal(afterFirst.sameNavList, true, '.st-nav-list DOM node must stay identical');
  assert.equal(afterFirst.sameNavItem, true, '.st-nav-item DOM node must be updated in place');
  assert.ok(Math.abs(afterFirst.navScrollTop - initial.navScrollTop) <= 2, `navList.scrollTop must be preserved (before=${initial.navScrollTop}, after=${afterFirst.navScrollTop})`);
  assert.equal(afterFirst.mainScrollTop, 0, '.st-main.scrollTop should reset to 0 on section switch');
  assert.deepEqual(afterFirst.currents, ['collab']);
  assert.ok(afterFirst.swapClass === 'a' || afterFirst.swapClass === 'b', 'smooth swap class should be applied');
  assert.ok(afterFirst.opacity >= 0.7, `content swap must never drop to opacity 0 (got ${afterFirst.opacity})`);
  assert.equal(afterFirst.ghostCount, 0, 'in-place settings swap must not create full-view ghost overlays');

  // Switch collab -> files via click and verify alternating swap class & continued scrollTop preservation
  await f.page.locator('.st-nav-item[data-st-nav="files"]').click();
  await f.page.locator('.st-page[data-section="files"]').waitFor();
  const afterSecond = await f.page.evaluate(() => {
    const page = document.querySelector('.st-page');
    const navList = document.querySelector('[data-st-nav-list]');
    return {
      sameNav: document.querySelector('.st-nav') === window.__stPersistRefs.nav,
      navScrollTop: navList.scrollTop,
      swapClass: page.classList.contains('st-page-swap-a') ? 'a' : page.classList.contains('st-page-swap-b') ? 'b' : '',
      currents: Array.from(document.querySelectorAll('.st-nav-item[aria-current="page"]')).map((el) => el.dataset.stNav)
    };
  });
  assert.equal(afterSecond.sameNav, true);
  assert.ok(Math.abs(afterSecond.navScrollTop - initial.navScrollTop) <= 2, `navList.scrollTop preserved across second click (before=${initial.navScrollTop}, after=${afterSecond.navScrollTop})`);
  assert.notEqual(afterSecond.swapClass, afterFirst.swapClass, 'alternating swap classes trigger fresh GPU transition without reflow');
  assert.deepEqual(afterSecond.currents, ['files']);

  // Drill into agent detail and return to web-tools; verify web-tools still loads & saves cleanly after sectionOffs teardown/remount
  await f.page.evaluate(() => { location.hash = '#/settings/agents/codex'; });
  await f.page.locator('.st-page[data-section="agents"]').waitFor();
  assert.equal(await f.page.evaluate(() => document.querySelector('.st-nav') === window.__stPersistRefs.nav), true);

  await f.page.evaluate(() => { location.hash = '#/settings/web-tools'; });
  await f.page.locator('.st-page[data-section="web-tools"] [data-web-tools-form]').waitFor();
  await f.page.locator('[data-web-tools-status]').filter({ hasText: '当前配置' }).waitFor();
  assert.equal(await f.page.evaluate(() => document.querySelector('.st-nav') === window.__stPersistRefs.nav), true);

  await f.page.locator('[data-web-tools-field="fetch.enabled"]').click();
  await f.page.locator('[data-web-tools-status]').filter({ hasText: '尚未保存' }).waitFor();
  const savedAfterSwitch = f.page.waitForResponse((res) => res.request().method() === 'PATCH' && new URL(res.url()).pathname === '/api/settings');
  await f.page.locator('[data-web-tools-save]').click();
  assert.equal((await savedAfterSwitch).status(), 200);
  await f.page.locator('[data-web-tools-status]').filter({ hasText: '已保存并核对' }).waitFor();

  // Reduced-motion mode must suppress swap animation classes
  await f.page.evaluate(() => {
    document.documentElement.dataset.motion = 'reduced';
    location.hash = '#/settings/shortcuts';
  });
  await f.page.locator('.st-page[data-section="shortcuts"]').waitFor();
  const reducedSwap = await f.page.evaluate(() => {
    const page = document.querySelector('.st-page');
    return {
      sameNav: document.querySelector('.st-nav') === window.__stPersistRefs.nav,
      hasSwap: page.classList.contains('st-page-swap-a') || page.classList.contains('st-page-swap-b')
    };
  });
  assert.equal(reducedSwap.sameNav, true);
  assert.equal(reducedSwap.hasSwap, false, 'reduced motion must not attach swap animation class');

  // External alias (#/settings/library) still redirects out to #/integrations cleanly
  await f.page.evaluate(() => { location.hash = '#/settings/library'; });
  await f.page.waitForFunction(() => location.hash.startsWith('#/integrations'));

  assert.deepEqual(f.pageErrors, []);
  assert.deepEqual(f.externalRequests, []);
});
