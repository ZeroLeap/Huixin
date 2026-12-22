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
  const jsSrc = fs.readFileSync(path.join(V05_ROOT, 'js/storage-settings-ui.js'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(V05_ROOT, 'css/storage-settings.css'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(V05_ROOT, 'index.html'), 'utf8');
  const iconsSrc = fs.readFileSync(path.join(V05_ROOT, 'js/icons.js'), 'utf8');

  const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
  assert.equal(emojiRe.test(jsSrc), false, 'storage-settings-ui.js must contain zero emoji');
  assert.equal(emojiRe.test(cssSrc), false, 'storage-settings.css must contain zero emoji');

  const iconNames = new Set();
  for (const m of jsSrc.matchAll(/MH\.icon\(\s*['"]([a-z0-9-]+)['"]/g)) iconNames.add(m[1]);
  // Also check dynamic icons passed via ternary (trash / archive)
  for (const name of ['trash', 'archive']) iconNames.add(name);
  assert.ok(iconNames.size >= 6, 'expected verified MH.icon references');
  for (const name of iconNames) {
    const defRe = new RegExp(`(?:^|[\\s,{])(?:'${name}'|"${name}"|${name})\\s*:`);
    assert.ok(defRe.test(iconsSrc), `icon "${name}" must exist in v05/js/icons.js`);
  }

  assert.doesNotMatch(cssSrc, /(?:linear|radial|conic)-gradient\s*\(/i, 'no gradients in storage-settings.css');
  assert.doesNotMatch(cssSrc, /box-shadow\s*:/i, 'no neon/box-shadow glow in storage-settings.css');
  assert.match(cssSrc, /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/, 'prefers-reduced-motion must be honored');

  assert.match(htmlSrc, /<link\s+rel="stylesheet"\s+href="css\/storage-settings\.css">/);
  assert.match(htmlSrc, /<script\s+src="js\/storage-settings-ui\.js"\s+defer><\/script>/);
});

test('Real Chrome E2E: Settings -> 文件 renders storage breakdown, runs safe cleanup, and relocates data root', browserOpts, async (t) => {
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 }, reducedMotion: 'reduce' });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.setDefaultTimeout(10000);

  const origin = 'http://127.0.0.1:46293';
  const settings = {
    theme: 'dark',
    autoCheckReleaseUpdates: false,
    autoCollectArtifacts: true,
    respectGitignore: true,
    confirmExternalFileOpen: false,
  };
  const apiLog = {
    cleanups: [],
    relocates: [],
  };

  let storageInfo = {
    ok: true,
    currentDataDir: 'C:\\Users\\demo\\AppData\\Local\\Huixin\\standalone\\data',
    currentDataRoot: 'C:\\Users\\demo\\AppData\\Local\\Huixin\\standalone',
    customDataRoot: null,
    defaultDataRoot: 'C:\\Users\\demo\\AppData\\Local\\Huixin\\standalone',
    isCustom: false,
    canRelocate: true,
    totalBytes: 3521873182,
    freeBytes: 193273528320,
    categories: [
      { id: 'artifacts', label: '改动快照与产物', bytes: 2748779069, fileCount: 15420, cleanable: true, hint: '可按时间清理超期旧快照，不影响聊天文字' },
      { id: 'files', label: '上传图片与附件', bytes: 387973120, fileCount: 806, cleanable: false, hint: '对话中附带的图片与文件' },
      { id: 'voice', label: '离线语音模型', bytes: 264241152, fileCount: 12, cleanable: false, hint: '本机离线语音识别模型' },
      { id: 'sessions', label: '对话与引擎记录', bytes: 80740352, fileCount: 412, cleanable: false, hint: '包含 sessions、pi-sessions、state.json 与主动记忆' },
      { id: 'cache', label: '临时缓存', bytes: 25165824, fileCount: 84, cleanable: true, hint: '可安全清理，需要时自动重建' },
      { id: 'trash', label: '已删除会话回收站', bytes: 10485760, fileCount: 18, cleanable: true, hint: '已删除会话的历史残留' },
      { id: 'other', label: '其他配置与凭据', bytes: 4487905, fileCount: 31, cleanable: false, hint: '凭据保险箱、工作区与导入索引' },
    ],
  };

  function recomputeTotal(info) {
    info.totalBytes = info.categories.reduce((acc, c) => acc + c.bytes, 0);
  }

  await page.addInitScript(() => {
    localStorage.setItem('mh.onboarding.v1.done', '1');
    window.mhDesktop = {
      pickFolder: async () => ({ path: 'H:\\HuixinData' }),
    };
  });

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });

    if (url.pathname === '/api/storage/info' && req.method() === 'GET') {
      return route.fulfill({ json: storageInfo });
    }
    if (url.pathname === '/api/storage/cleanup' && req.method() === 'POST') {
      const body = req.postDataJSON() || {};
      apiLog.cleanups.push(body);
      let freedBytes = 0;
      let removedFiles = 0;
      for (const target of body.targets || []) {
        if (target === 'cache' || target === 'trash') {
          const cat = storageInfo.categories.find((c) => c.id === target);
          if (cat) {
            freedBytes += cat.bytes;
            removedFiles += cat.fileCount;
            cat.bytes = 0;
            cat.fileCount = 0;
          }
        } else if (target === 'artifacts_old') {
          const cat = storageInfo.categories.find((c) => c.id === 'artifacts');
          if (cat) {
            const prune = Math.floor(cat.bytes * 0.4);
            freedBytes += prune;
            removedFiles += 4200;
            cat.bytes -= prune;
            cat.fileCount -= 4200;
          }
        }
      }
      recomputeTotal(storageInfo);
      return route.fulfill({ json: { ok: true, freedBytes, removedFiles, info: storageInfo } });
    }
    if (url.pathname === '/api/storage/relocate' && req.method() === 'POST') {
      const body = req.postDataJSON() || {};
      apiLog.relocates.push(body);
      const oldDataRoot = storageInfo.currentDataRoot;
      storageInfo = {
        ...storageInfo,
        customDataRoot: body.targetDataRoot,
        isCustom: true,
        freeBytes: 858993459200,
      };
      return route.fulfill({
        json: {
          ok: true,
          targetDataRoot: body.targetDataRoot,
          targetDataDir: body.targetDataRoot + '\\data',
          copiedFiles: 12540,
          copiedBytes: storageInfo.totalBytes,
          rewrittenRefs: 145,
          requiresRestart: true,
          oldDataRoot,
        },
      });
    }
    if (url.pathname.startsWith('/api/')) {
      const k = url.pathname.slice(5);
      const map = {
        health: { ok: true, listen: '127.0.0.1:46293', noModelCalls: true },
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

  await page.goto(origin + '/#/settings/files', { waitUntil: 'domcontentloaded' });

  // 1. Storage card renders segmented bar, current path, free space, and all 7 categories
  const card = page.locator('[data-g="storage-settings"]');
  await card.locator('.stg-bar .stg-seg').first().waitFor({ timeout: 8000 });
  assert.equal(await card.locator('.stg-bar .stg-seg').count(), 7);
  assert.equal(await card.locator('.stg-cat-row').count(), 7);
  const text1 = await card.textContent();
  assert.match(text1, /C:\\Users\\demo\\AppData\\Local\\Huixin\\standalone\\data/);
  assert.match(text1, /默认位置/);
  assert.match(text1, /3\.28 GB/);
  assert.match(text1, /180\.00 GB/);

  // 2. Cleanup temporary cache -> updates UI & disables cache button
  const cacheBtn = card.locator('[data-action="stg-cleanup"][data-target="cache"]');
  await cacheBtn.click();
  await page.waitForFunction(() => document.querySelector('[data-action="stg-cleanup"][data-target="cache"]')?.disabled === true);
  assert.deepEqual(apiLog.cleanups[0], { targets: ['cache'] });

  // 3. Cleanup session trash -> updates UI & disables trash button
  const trashBtn = card.locator('[data-action="stg-cleanup"][data-target="trash"]');
  await trashBtn.click();
  await page.waitForFunction(() => document.querySelector('[data-action="stg-cleanup"][data-target="trash"]')?.disabled === true);
  assert.deepEqual(apiLog.cleanups[1], { targets: ['trash'] });

  // 4. Prune 30-day-old artifacts -> requires confirmation modal first
  const artBtn = card.locator('[data-action="stg-cleanup"][data-target="artifacts_old"]');
  await artBtn.click();
  const confirmModal = page.locator('.stg-confirm-modal');
  await confirmModal.waitFor({ timeout: 5000 });
  assert.equal(apiLog.cleanups.length, 2, 'must wait for user confirmation before pruning old artifacts');
  await confirmModal.locator('[data-stg-confirm-prune]').click();
  await confirmModal.waitFor({ state: 'detached' });
  await page.waitForFunction(() => {
    const row = document.querySelector('[data-stg-cat="artifacts"]');
    return row && /1\.54 GB/.test(row.textContent || '');
  });
  assert.deepEqual(apiLog.cleanups[2], { targets: ['artifacts_old'], artifactsMaxAgeDays: 30 });

  // 5. Relocate data directory via browse button + submit -> renders restart confirmation banner
  await card.locator('[data-action="stg-relocate-open"]').click();
  const relocModal = page.locator('.stg-relocate-modal');
  await relocModal.waitFor({ timeout: 5000 });
  await relocModal.locator('[data-stg-browse]').click();
  await page.waitForFunction(() => document.querySelector('[data-stg-target-input]')?.value === 'H:\\HuixinData');
  await relocModal.locator('[data-stg-reloc-submit]').click();
  await relocModal.waitFor({ state: 'detached', timeout: 8000 });

  const restartBanner = card.locator('[data-stg-restart-banner]');
  await restartBanner.waitFor({ timeout: 6000 });
  const bannerText = await restartBanner.textContent();
  assert.match(bannerText, /H:\\HuixinData/);
  assert.match(bannerText, /重启应用后生效/);
  assert.deepEqual(apiLog.relocates, [{ targetDataRoot: 'H:\\HuixinData' }]);
  assert.match(await card.textContent(), /自定义数据盘/);

  assert.deepEqual(errors, []);
});
