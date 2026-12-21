'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');

const CHROME = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const V05_ROOT = path.resolve(__dirname, '../v05');
const browserOpts = { timeout: 45000, skip: !fs.existsSync(CHROME) && 'Chrome unavailable' };

test('Static UI guardrails: zero emoji, verified MH.icon names, no gradients/neon, reduced-motion, and index.html wired', () => {
  const jsSrc = fs.readFileSync(path.join(V05_ROOT, 'js/release-updates-ui.js'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(V05_ROOT, 'css/release-updates.css'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(V05_ROOT, 'index.html'), 'utf8');
  const iconsSrc = fs.readFileSync(path.join(V05_ROOT, 'js/icons.js'), 'utf8');

  // 1. Zero emoji in JS and CSS
  const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
  assert.equal(emojiRe.test(jsSrc), false, 'release-updates-ui.js must contain zero emoji');
  assert.equal(emojiRe.test(cssSrc), false, 'release-updates.css must contain zero emoji');

  // 2. Every MH.icon(...) name referenced exists in icons.js
  const iconNames = new Set();
  for (const m of jsSrc.matchAll(/MH\.icon\(\s*['"]([a-z0-9-]+)['"]/g)) iconNames.add(m[1]);
  assert.ok(iconNames.size >= 4, 'expected multiple verified MH.icon calls');
  for (const name of iconNames) {
    const defRe = new RegExp(`(?:^|[\\s,{])(?:'${name}'|"${name}"|${name})\\s*:`);
    assert.ok(defRe.test(iconsSrc), `icon "${name}" must exist in v05/js/icons.js`);
  }

  // 3. No gradients or neon glows in CSS; prefers-reduced-motion honored
  assert.doesNotMatch(cssSrc, /(?:linear|radial|conic)-gradient\s*\(/i, 'no gradients in release-updates.css');
  assert.doesNotMatch(cssSrc, /box-shadow\s*:/i, 'no glow/box-shadow in release-updates.css');
  assert.match(cssSrc, /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/, 'prefers-reduced-motion must be honored');

  // 4. index.html includes both CSS and deferred JS
  assert.match(htmlSrc, /<link\s+rel="stylesheet"\s+href="css\/release-updates\.css">/);
  assert.match(htmlSrc, /<script\s+src="js\/release-updates-ui\.js"\s+defer><\/script>/);
});

test('Real Chrome E2E: silent boot check -> chrome pill -> modal download & skip -> Settings About manual check & toggle', browserOpts, async (t) => {
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 860 }, reducedMotion: 'reduce' });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.setDefaultTimeout(10000);

  const origin = 'http://127.0.0.1:46289';
  const settings = {
    theme: 'dark',
    autoCheckReleaseUpdates: true,
    dismissedReleaseTag: '',
    autoCollectArtifacts: true,
    respectGitignore: true,
    confirmExternalFileOpen: false,
  };
  const apiLog = {
    latestChecks: [],
    manualChecks: [],
    settingsPatches: [],
  };

  const updatePayload = {
    ok: true,
    currentVersion: '0.5.2',
    checkedAt: '2026-12-21T10:00:00.000Z',
    status: 'update_available',
    hasUpdate: true,
    updateKind: 'minor',
    repoUrl: 'https://github.com/ZeroLeap/Huixin/releases',
    latest: {
      tag: 'v0.6.0',
      version: '0.6.0',
      name: '彗心 Huixin v0.6.0',
      body: '- 新增远程更新提醒\n- 修复 360 安装拦截\n- 提供免安装绿色便携包',
      summaryLines: [
        '内置 GitHub Releases 新版本检查与跳过此版本',
        '移除安装器隐藏 PowerShell 调用，避免杀软误报拦截',
        '同步提供 Windows 免安装便携 ZIP 包，解压即用',
      ],
      publishedAt: '2026-12-21T09:30:00.000Z',
      htmlUrl: 'https://github.com/ZeroLeap/Huixin/releases/tag/v0.6.0',
      recommendedAsset: {
        name: 'Huixin-0.6.0-Setup-x64.exe',
        url: 'https://github.com/ZeroLeap/Huixin/releases/download/v0.6.0/Huixin-0.6.0-Setup-x64.exe',
        size: 151094980,
      },
      alternateAsset: {
        name: 'Huixin-0.6.0-win-x64.zip',
        url: 'https://github.com/ZeroLeap/Huixin/releases/download/v0.6.0/Huixin-0.6.0-win-x64.zip',
        size: 192413696,
      },
      assets: [],
    },
    error: null,
  };

  let currentPayload = updatePayload;

  await page.addInitScript(() => {
    localStorage.setItem('mh.onboarding.v1.done', '1');
    window.__MH_RELEASE_BOOT_DELAY_MS = 40;
    window.__openedExternal = [];
    window.open = (url, target, features) => {
      window.__openedExternal.push({ url, target, features });
      return null;
    };
  });

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });

    if (url.pathname === '/api/release/latest' && req.method() === 'GET') {
      apiLog.latestChecks.push(url.search);
      return route.fulfill({ json: currentPayload });
    }
    if (url.pathname === '/api/release/check' && req.method() === 'POST') {
      const body = req.postDataJSON() || {};
      apiLog.manualChecks.push(body);
      currentPayload = {
        ok: true,
        currentVersion: '0.5.2',
        checkedAt: '2026-12-21T10:05:00.000Z',
        status: 'up_to_date',
        hasUpdate: false,
        updateKind: null,
        repoUrl: 'https://github.com/ZeroLeap/Huixin/releases',
        latest: {
          tag: 'v0.5.2',
          version: '0.5.2',
          name: '彗心 Huixin v0.5.2',
          body: '',
          summaryLines: [],
          publishedAt: '2026-12-21T09:00:00.000Z',
          htmlUrl: 'https://github.com/ZeroLeap/Huixin/releases/tag/v0.5.2',
          recommendedAsset: null,
          alternateAsset: null,
          assets: [],
        },
        error: null,
      };
      return route.fulfill({ json: currentPayload });
    }
    if (url.pathname === '/api/settings' && req.method() === 'PATCH') {
      const patch = req.postDataJSON() || {};
      apiLog.settingsPatches.push(patch);
      Object.assign(settings, patch);
      return route.fulfill({ json: settings });
    }
    if (url.pathname.startsWith('/api/')) {
      const k = url.pathname.slice(5);
      const map = {
        health: { ok: true, listen: '127.0.0.1:46289', noModelCalls: true },
        capabilities: { spaces: { supported: true } },
        'open-targets': { targets: [] },
        settings,
        state: {
          sessions: {},
          spaces: {},
          settings,
          projects: {},
          tasks: {},
          workflows: {},
          connections: {},
          prompts: [],
        },
        sessions: { sessions: [] },
        spaces: { spaces: [] },
        projects: { projects: [] },
        connections: { connections: [] },
        harnesses: { harnesses: [] },
        tasks: { tasks: [] },
        workflows: { workflows: [] },
        prompts: { prompts: [] },
        'resource-profiles': { roles: [], prompts: [] },
        'app-update': { supported: false, available: false },
      };
      return route.fulfill({ json: map[k] || {} });
    }
    const file = path.resolve(V05_ROOT, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return file.startsWith(V05_ROOT + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()
      ? route.fulfill({ path: file })
      : route.fulfill({ status: 404 });
  });

  await page.goto(origin + '/#/home', { waitUntil: 'domcontentloaded' });

  // 1. Silent boot check fires GET /api/release/latest?check=1 and shows unobtrusive update pill
  const pill = page.locator('#chrome-right .rel-update-pill');
  await pill.waitFor({ timeout: 8000 });
  assert.ok(apiLog.latestChecks.includes('?check=1'), 'silent boot check must request ?check=1');
  assert.match(await pill.textContent(), /新版本\s*v0\.6\.0/);

  // 2. Click pill -> opens clean update details modal with highlights and dual Windows download buttons
  await pill.click();
  const modal = page.locator('.rel-modal');
  await modal.waitFor({ timeout: 5000 });
  const modalText = await modal.textContent();
  assert.match(modalText, /v0\.5\.2/);
  assert.match(modalText, /v0\.6\.0/);
  assert.match(modalText, /功能更新/);
  assert.match(modalText, /内置 GitHub Releases 新版本检查与跳过此版本/);
  assert.match(modalText, /免安装便携包/);
  assert.match(modalText, /下载安装包/);

  // Clicking download buttons opens exact safe GitHub URLs with noopener,noreferrer
  await modal.getByRole('button', { name: /下载安装包/ }).click();
  await modal.getByRole('button', { name: /免安装便携包/ }).click();
  await modal.getByRole('button', { name: /查看完整更新日志/ }).click();
  const opened = await page.evaluate(() => window.__openedExternal);
  assert.deepEqual(
    opened.map((x) => [x.url, x.target, x.features]),
    [
      ['https://github.com/ZeroLeap/Huixin/releases/download/v0.6.0/Huixin-0.6.0-Setup-x64.exe', '_blank', 'noopener,noreferrer'],
      ['https://github.com/ZeroLeap/Huixin/releases/download/v0.6.0/Huixin-0.6.0-win-x64.zip', '_blank', 'noopener,noreferrer'],
      ['https://github.com/ZeroLeap/Huixin/releases/tag/v0.6.0', '_blank', 'noopener,noreferrer'],
    ]
  );

  // 3. Click "跳过此版本" -> persists dismissedReleaseTag and hides top chrome pill
  await modal.getByRole('button', { name: '跳过此版本' }).click();
  await modal.waitFor({ state: 'detached', timeout: 5000 });
  await pill.waitFor({ state: 'detached', timeout: 5000 });
  assert.deepEqual(apiLog.settingsPatches.at(-1), { dismissedReleaseTag: 'v0.6.0' });
  assert.equal(settings.dismissedReleaseTag, 'v0.6.0');

  // 4. Open Settings -> About: card shows dismissed update inline, manual check updates to up_to_date, and toggle persists
  await page.evaluate(() => { window.MH.go('#/settings/about'); });
  const card = page.locator('[data-g="release-updates"]');
  await card.waitFor({ timeout: 6000 });
  assert.match(await page.locator('.st-about-ver').textContent(), /v0\.5\.2/);
  assert.match(await card.textContent(), /发现新版本\s*v0\.6\.0（已跳过顶栏提醒）/);
  assert.ok((await card.locator('.rel-about-banner').count()) === 1, 'inline banner remains accessible in About even after dismiss');

  await card.locator('[data-action="rel-check-now"]').click();
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-g="release-updates"]');
    return el && /已是最新版本/.test(el.textContent || '');
  });
  assert.deepEqual(apiLog.manualChecks, [{ force: true }]);
  assert.equal(await card.locator('.rel-about-banner').count(), 0);

  const autoSw = card.locator('[data-setting="autoCheckReleaseUpdates"]');
  assert.equal(await autoSw.getAttribute('aria-checked'), 'true');
  await autoSw.click();
  await page.waitForFunction(() => document.querySelector('[data-setting="autoCheckReleaseUpdates"]')?.getAttribute('aria-checked') === 'false');
  assert.deepEqual(apiLog.settingsPatches.at(-1), { autoCheckReleaseUpdates: false });
  assert.equal(settings.autoCheckReleaseUpdates, false);

  assert.deepEqual(errors, []);
});
