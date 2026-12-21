'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { chromium } = require('./node_modules/playwright-core');

const ROOT = path.resolve(__dirname, '..');
const WEB = path.join(ROOT, 'v05');
const ONBOARDING_JS = fs.readFileSync(path.join(WEB, 'js', 'onboarding.js'), 'utf8');
const ONBOARDING_CSS = fs.readFileSync(path.join(WEB, 'css', 'onboarding.css'), 'utf8');
const ICONS_JS = fs.readFileSync(path.join(WEB, 'js', 'icons.js'), 'utf8');

const PREVIEW_DIR = 'C:\\Users\\Administrator\\.gemini\\antigravity-cli\\brain\\e8e92446-9ec8-404b-8956-e61c7d70d9f1\\onboarding-preview';

const CHROME = [
  process.env.MH_CHROME_PATH,
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => p && fs.existsSync(p));

const browserOpts = { timeout: 90000, skip: !CHROME && 'Chrome unavailable' };

function ensurePreviewDir() {
  fs.mkdirSync(PREVIEW_DIR, { recursive: true });
}

function tryTranscodeMp4(webmPath, mp4Path) {
  try {
    execFileSync('ffmpeg', [
      '-y',
      '-i', webmPath,
      '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      '-crf', '22',
      mp4Path,
    ], { stdio: 'ignore', timeout: 30000 });
    return fs.existsSync(mp4Path) && fs.statSync(mp4Path).size > 0;
  } catch (_) {
    return false;
  }
}

test('visual guardrails: onboarding assets have zero emoji, zero neon/blue-purple gradients, valid SVG icon names, and reduced-motion support', () => {
  const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
  assert.equal(emojiRe.test(ONBOARDING_JS), false, 'onboarding.js must contain zero emoji');
  assert.equal(emojiRe.test(ONBOARDING_CSS), false, 'onboarding.css must contain zero emoji');
  assert.equal(/linear-gradient|radial-gradient|conic-gradient/i.test(ONBOARDING_CSS), false, 'onboarding.css must avoid neon/blue-purple gradients');
  assert.match(ONBOARDING_CSS, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.match(ONBOARDING_CSS, /:root\[data-motion="reduced"\]/);

  // Verify every icon('...') referenced in onboarding.js exists in v05/js/icons.js
  const iconRe = /\bicon\(\s*'([a-z0-9-]+)'/g;
  const usedIcons = new Set();
  let m;
  while ((m = iconRe.exec(ONBOARDING_JS)) !== null) usedIcons.add(m[1]);
  assert.ok(usedIcons.size >= 8, 'expected multiple verified MH.icon(...) icons');
  for (const name of usedIcons) {
    const keyRe = new RegExp(`(?:^|\\s)(?:'${name}'|${name})\\s*:`, 'm');
    assert.match(ICONS_JS, keyRe, `icon '${name}' must exist in v05/js/icons.js`);
  }
});

async function createOnboardingFixture(t, opts = {}) {
  const theme = opts.theme || 'dark';
  const recordVideo = Boolean(opts.recordVideo);
  const browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--disable-background-networking', '--no-first-run', '--no-default-browser-check'],
  });
  t.after(() => browser.close());

  ensurePreviewDir();
  const context = await browser.newContext({
    serviceWorkers: 'block',
    reducedMotion: recordVideo ? 'no-preference' : 'reduce',
    viewport: { width: 1280, height: 800 },
    ...(recordVideo ? { recordVideo: { dir: PREVIEW_DIR, size: { width: 1280, height: 800 } } } : {}),
  });
  t.after(() => context.close());
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.setDefaultTimeout(12000);

  const origin = 'http://127.0.0.1:48351';
  const mockConnections = [
    {
      id: 'antigravity',
      name: 'Antigravity',
      enabled: true,
      found: true,
      available: true,
      protocol: 'acp',
      versionText: 'v1.4.2',
      auth: { status: 'authenticated', email: 'dev@huixin.local', source: '本机 Antigravity 登录态' },
    },
    {
      id: 'codex',
      name: 'Codex',
      enabled: true,
      found: true,
      available: true,
      protocol: 'codex',
      versionText: 'v0.42.0',
      auth: { status: 'authenticated', email: 'engineer@openai.local', source: 'ChatGPT Plus 本机凭证' },
    },
    {
      id: 'claude',
      name: 'Claude Code',
      enabled: true,
      found: true,
      available: true,
      protocol: 'acp',
      versionText: 'v2.1.8',
      auth: { status: 'authenticated', summary: 'Claude Pro · 本机登录已就绪' },
    },
    {
      id: 'grok',
      name: 'Grok',
      enabled: true,
      found: true,
      available: false,
      protocol: 'acp',
      versionText: 'v0.9.1',
      auth: { status: 'needs_login', summary: 'CLI 已安装，等待登录' },
    },
    {
      id: 'kimi',
      name: 'Kimi',
      enabled: false,
      found: false,
      available: false,
      protocol: 'acp',
      auth: null,
    },
    {
      id: 'gemini',
      name: 'Gemini CLI',
      enabled: false,
      found: false,
      available: false,
      protocol: 'acp',
      auth: null,
    },
  ];

  const nativeItems = [
    {
      id: 'nat_codex_1',
      engine: 'codex',
      title: '重构支付网关幂等校验与错误码规范',
      project: 'D:/Workspace/HuixinApp',
      projectKey: 'pk_huixin',
      updatedAt: '2026-12-20T14:20:00.000Z',
    },
    {
      id: 'nat_claude_1',
      engine: 'claude',
      title: '分析前端虚拟滚动帧率抖动原因',
      project: 'D:/Workspace/HuixinApp',
      projectKey: 'pk_huixin',
      updatedAt: '2026-12-20T13:10:00.000Z',
    },
    {
      id: 'nat_agy_1',
      engine: 'antigravity',
      title: '多端云同步架构与离线回放方案设计',
      project: 'D:/Workspace/SyncDesign',
      projectKey: 'pk_sync',
      updatedAt: '2026-12-20T11:45:00.000Z',
    },
    {
      id: 'nat_cursor_1',
      engine: 'cursor',
      title: '整理 macOS Keychain 封装单元测试',
      project: 'D:/Workspace/SyncDesign',
      projectKey: 'pk_sync',
      updatedAt: '2026-12-19T18:30:00.000Z',
    },
    {
      id: 'nat_codex_2',
      engine: 'codex',
      title: '优化打包脚本的签名与公证步骤',
      project: 'D:/Workspace/HuixinApp',
      projectKey: 'pk_huixin',
      updatedAt: '2026-12-19T10:15:00.000Z',
    },
  ];
  const nativeGroups = [
    { key: 'pk_huixin', project: 'D:/Workspace/HuixinApp', title: 'HuixinApp', count: 3, updatedAt: '2026-12-20T14:20:00.000Z' },
    { key: 'pk_sync', project: 'D:/Workspace/SyncDesign', title: 'SyncDesign', count: 2, updatedAt: '2026-12-20T11:45:00.000Z' },
  ];
  const nativeStatuses = [
    { engine: 'codex', status: 'ok', count: 2 },
    { engine: 'claude', status: 'ok', count: 1 },
    { engine: 'antigravity', status: 'ok', count: 1 },
    { engine: 'cursor', status: 'ok', count: 1 },
    { engine: 'gemini', status: 'ok', count: 0 },
  ];

  const projectsList = [];
  let settingsObj = { theme, defaultEngine: 'codex', defaultProject: null, executionMode: 'project' };
  const apiLog = [];

  await page.addInitScript((th) => {
    try {
      localStorage.setItem('mh-v05-prefs', JSON.stringify({ theme: th, surface: 'cupertino', accent: 'ember', sidebar: 'open' }));
    } catch (_) {}
  }, theme);

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) {
      const file = path.resolve(WEB, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
      return file.startsWith(WEB + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()
        ? route.fulfill({ path: file })
        : route.fulfill({ status: 404 });
    }
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    const key = url.pathname.slice(5);
    const body = ['POST', 'PATCH', 'PUT'].includes(req.method()) ? (req.postDataJSON() || {}) : {};
    apiLog.push({ method: req.method(), key, query: url.search, body });

    if (key === 'health') return route.fulfill({ json: { ok: true, listen: '127.0.0.1:48351', noModelCalls: false } });
    if (key === 'capabilities') return route.fulfill({ json: { spaces: { supported: true }, nativeCommands: { supported: false } } });
    if (key === 'state') {
      const connMap = {};
      mockConnections.forEach((c) => { connMap[c.id] = c; });
      const projMap = {};
      projectsList.forEach((p) => { projMap[p.id] = p; });
      return route.fulfill({
        json: {
          sessions: {},
          spaces: {},
          tasks: {},
          workflows: {},
          ui: {},
          settings: settingsObj,
          projects: projMap,
          connections: connMap,
          engines: mockConnections,
          modelSources: [],
          prompts: [],
        },
      });
    }
    if (key === 'connections') return route.fulfill({ json: { connections: mockConnections, scanning: false } });
    if (key.startsWith('connections/') && req.method() === 'PUT') {
      const id = decodeURIComponent(key.slice('connections/'.length));
      const target = mockConnections.find((c) => c.id === id);
      if (target && typeof body.enabled === 'boolean') target.enabled = body.enabled;
      return route.fulfill({ json: target || { id, enabled: body.enabled !== false } });
    }
    if (key === 'harnesses') return route.fulfill({ json: { harnesses: mockConnections, scanning: false } });
    if (key === 'native-sessions') {
      return route.fulfill({ json: { items: nativeItems, groups: nativeGroups, statuses: nativeStatuses, truncated: false, nextCursor: null } });
    }
    if (key === 'projects' && req.method() === 'GET') return route.fulfill({ json: { projects: projectsList } });
    if (key === 'projects' && req.method() === 'POST') {
      const added = { id: 'p_' + (projectsList.length + 1), path: body.path, label: path.basename(body.path || 'Project') };
      if (!projectsList.some((p) => p.path === added.path)) projectsList.push(added);
      return route.fulfill({ status: 201, json: added });
    }
    if (key === 'system/browse-folder' && req.method() === 'POST') {
      return route.fulfill({ json: { path: 'D:/Workspace/PickedRepo' } });
    }
    if (key === 'settings' && req.method() === 'PATCH') {
      settingsObj = { ...settingsObj, ...body };
      return route.fulfill({ json: settingsObj });
    }
    if (key === 'model-sources') return route.fulfill({ json: { sources: [] } });
    if (key === 'sessions') return route.fulfill({ json: { sessions: [] } });
    if (key === 'spaces') return route.fulfill({ json: { spaces: [] } });
    if (key === 'tasks') return route.fulfill({ json: { tasks: [] } });
    if (key === 'workflows') return route.fulfill({ json: { workflows: [] } });
    if (key === 'prompts') return route.fulfill({ json: { prompts: [] } });
    if (key === 'schedules') return route.fulfill({ json: { schedules: [] } });
    if (key === 'projects/default-workspace') {
      return route.fulfill({ json: { project: { id: 'p_def', path: 'D:/Workspace/Default', label: 'Default' }, configuredDefault: settingsObj.defaultProject } });
    }
    return route.fulfill({ json: {} });
  });

  return { context, page, origin, errors, apiLog, getSettings: () => settingsObj };
}

test('Chrome E2E + Walkthrough Video + Screenshots (Dark flagship): full 4-step onboarding flow, persistence, and Settings reopen', browserOpts, async (t) => {
  const { context, page, origin, errors, apiLog, getSettings } = await createOnboardingFixture(t, { theme: 'dark', recordVideo: true });
  const video = page.video();

  await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
  const dialog = page.locator('#mh-onboarding .ob-dialog');
  await dialog.waitFor({ state: 'visible' });

  // Step 1: Welcome & Local Privacy Promise
  await page.locator('[data-ob-pane="1"]').waitFor({ state: 'visible' });
  assert.match(await dialog.innerText(), /欢迎来到彗心/);
  assert.match(await dialog.innerText(), /本机隐私与凭证保护说明/);
  assert.match(await dialog.innerText(), /绝不上传到任何彗心服务器/);
  const overflow1 = await page.evaluate(() => {
    const el = document.querySelector('#mh-onboarding .ob-body');
    return el ? el.scrollWidth - el.clientWidth : 0;
  });
  assert.ok(overflow1 <= 1, `Step 1 horizontal overflow=${overflow1}`);
  await page.waitForTimeout(550);
  await page.screenshot({ path: path.join(PREVIEW_DIR, 'onboarding-step1.png') });

  // Advance to Step 2: Local AI Credentials Auto-Discovery
  await page.locator('[data-ob-action="next"]').click();
  await page.locator('[data-ob-pane="2"]').waitFor({ state: 'visible' });
  await page.waitForTimeout(550);

  // Verify all 6 ecosystems rendered and ready ones are checked by default
  for (const id of ['antigravity', 'codex', 'claude', 'grok', 'kimi', 'gemini']) {
    await page.locator(`[data-ob-engine="${id}"]`).waitFor({ state: 'visible' });
  }
  // Verify razor-sharp horizontal centerline alignment between icon badge, title/subtitle stack, and checkbox
  const alignDelta = await page.evaluate(() => {
    const card = document.querySelector('[data-ob-engine="antigravity"]');
    const ic = card.querySelector('.ob-engine-icon').getBoundingClientRect();
    const cp = card.querySelector('.ob-engine-copy').getBoundingClientRect();
    const ck = card.querySelector('.ob-check').getBoundingClientRect();
    const cy = (r) => r.top + r.height / 2;
    return {
      iconVsCopy: Math.abs(cy(ic) - cy(cp)),
      iconVsCheck: Math.abs(cy(ic) - cy(ck)),
    };
  });
  assert.ok(alignDelta.iconVsCopy <= 2.5, `icon and title/subtitle centerlines misaligned: ${alignDelta.iconVsCopy}px`);
  assert.ok(alignDelta.iconVsCheck <= 2.5, `icon and checkbox centerlines misaligned: ${alignDelta.iconVsCheck}px`);
  assert.equal(await page.locator('[data-ob-engine="antigravity"]').getAttribute('aria-checked'), 'true');
  assert.equal(await page.locator('[data-ob-engine="codex"]').getAttribute('aria-checked'), 'true');
  assert.equal(await page.locator('[data-ob-engine="claude"]').getAttribute('aria-checked'), 'true');
  assert.equal(await page.locator('[data-ob-engine="kimi"]').getAttribute('aria-checked'), 'false');

  // Interactive toggle: uncheck claude, ignore grok, expand third-party API drawer
  await page.locator('[data-ob-engine="claude"]').click();
  assert.equal(await page.locator('[data-ob-engine="claude"]').getAttribute('aria-checked'), 'false');
  await page.waitForTimeout(300);

  await page.locator('[data-ob-ignore="grok"]').click();
  assert.match(await page.locator('[data-ob-engine="grok"]').innerText(), /已忽略/);
  await page.waitForTimeout(300);

  await page.locator('[data-ob-action="toggle-third-party"]').click();
  await page.waitForTimeout(450);
  assert.equal(await page.locator('[data-ob-action="toggle-third-party"]').getAttribute('aria-expanded'), 'true');
  await page.screenshot({ path: path.join(PREVIEW_DIR, 'onboarding-step2.png') });

  // Advance to Step 3: Native Conversation History Sync
  await page.locator('[data-ob-action="next"]').click();
  await page.locator('[data-ob-pane="3"]').waitFor({ state: 'visible' });
  await page.waitForFunction(() => /已识别 5 条本机历史对话/.test(document.querySelector('[data-ob-history-stats]')?.textContent || ''));
  await page.waitForTimeout(550);

  // Verify PUT /api/connections/claude was sent with enabled:false
  const claudePut = apiLog.find((c) => c.method === 'PUT' && c.key === 'connections/claude');
  assert.ok(claudePut, 'expected PUT /api/connections/claude');
  assert.equal(claudePut.body.enabled, false);

  assert.match(await dialog.innerText(), /重构支付网关幂等校验与错误码规范/);
  assert.match(await dialog.innerText(), /Cursor/);
  await page.screenshot({ path: path.join(PREVIEW_DIR, 'onboarding-step3.png') });

  // Click Rescan native history & toggle sync switch cleanly
  await page.locator('[data-ob-action="rescan-history"]').click();
  await page.waitForTimeout(350);
  const refreshCall = apiLog.find((c) => c.key === 'native-sessions' && c.query.includes('refresh=1'));
  assert.ok(refreshCall, 'rescan-history should request refresh=1');

  const syncSwitch = page.locator('[data-ob-action="toggle-history-sync"]');
  assert.equal(await syncSwitch.getAttribute('aria-checked'), 'true');
  await syncSwitch.click();
  assert.equal(await syncSwitch.getAttribute('aria-checked'), 'false');
  await page.waitForTimeout(250);
  await syncSwitch.click();
  assert.equal(await syncSwitch.getAttribute('aria-checked'), 'true');

  // Advance to Step 4: Project selection & 30s Quick-Start Tips
  await page.locator('[data-ob-action="next"]').click();
  await page.locator('[data-ob-pane="4"]').waitFor({ state: 'visible' });
  await page.waitForTimeout(500);

  // Select detected project folder from native history
  const firstProj = page.locator('[data-ob-project="D:/Workspace/HuixinApp"]');
  await firstProj.waitFor({ state: 'visible' });
  await firstProj.click();
  await page.waitForTimeout(350);
  assert.match(await firstProj.getAttribute('class'), /is-selected/);
  await page.screenshot({ path: path.join(PREVIEW_DIR, 'onboarding-step4.png') });

  // Finish wizard -> persists mh.onboarding.v1.done & defaultProject
  await page.locator('[data-ob-action="finish"]').click();
  await page.locator('#mh-onboarding').waitFor({ state: 'detached' });
  await page.waitForTimeout(450);

  assert.equal(await page.evaluate(() => localStorage.getItem('mh.onboarding.v1.done')), '1');
  assert.equal(getSettings().defaultProject, 'D:/Workspace/HuixinApp');

  // Verify returning user reload does NOT auto-open onboarding
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#app.is-ready');
  await page.waitForTimeout(300);
  assert.equal(await page.locator('#mh-onboarding').count(), 0, 'must not auto-open after completion');

  // Verify Settings -> General -> 「重新打开新手引导」 reopens wizard
  await page.evaluate(() => window.MH.go('#/settings/general'));
  const reopenBtn = page.locator('[data-action="st-open-onboarding"]');
  await reopenBtn.waitFor({ state: 'visible' });
  await reopenBtn.click();
  await page.locator('#mh-onboarding [data-ob-pane="1"]').waitFor({ state: 'visible' });
  await page.waitForTimeout(350);

  // Verify direct jump to Third-Party Model Sources from Step 2
  await page.locator('[data-ob-step="2"]').click();
  await page.locator('[data-ob-action="toggle-third-party"]').click();
  await page.waitForTimeout(300);
  await page.locator('[data-ob-action="open-model-sources"]').click();
  await page.waitForFunction(() => location.hash === '#/settings/model-sources');
  await page.locator('#mh-onboarding').waitFor({ state: 'detached' });
  assert.deepEqual(errors, [], 'no uncaught page errors in dark walkthrough');

  // Finalize video file into onboarding-walkthrough.webm (and .mp4 if ffmpeg is present)
  await page.close();
  await context.close();
  if (video) {
    const rawVideoPath = await video.path();
    const targetWebm = path.join(PREVIEW_DIR, 'onboarding-walkthrough.webm');
    const targetMp4 = path.join(PREVIEW_DIR, 'onboarding-walkthrough.mp4');
    if (fs.existsSync(targetWebm)) fs.unlinkSync(targetWebm);
    fs.renameSync(rawVideoPath, targetWebm);
    assert.ok(fs.existsSync(targetWebm) && fs.statSync(targetWebm).size > 0, 'walkthrough webm must be saved');
    tryTranscodeMp4(targetWebm, targetMp4);
  }
});

test('Chrome E2E + Light Theme Screenshots: porcelain light aesthetic, browse-folder project picker, and Escape dismiss', browserOpts, async (t) => {
  const { page, origin, errors } = await createOnboardingFixture(t, { theme: 'light', recordVideo: false });

  await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
  await page.locator('#mh-onboarding [data-ob-pane="1"]').waitFor({ state: 'visible' });
  await page.screenshot({ path: path.join(PREVIEW_DIR, 'onboarding-step1-light.png') });

  await page.locator('[data-ob-action="next"]').click();
  await page.locator('#mh-onboarding [data-ob-pane="2"]').waitFor({ state: 'visible' });
  await page.locator('[data-ob-action="toggle-third-party"]').click();
  await page.screenshot({ path: path.join(PREVIEW_DIR, 'onboarding-step2-light.png') });

  // Jump to Step 4 and test browse-folder picker
  await page.locator('[data-ob-step="4"]').click();
  await page.locator('[data-ob-action="pick-project"]').click();
  const pickedCard = page.locator('[data-ob-project="D:/Workspace/PickedRepo"]');
  await pickedCard.waitFor({ state: 'visible' });
  assert.match(await pickedCard.getAttribute('class'), /is-selected/);

  // Escape closes cleanly and persists done flag
  await page.keyboard.press('Escape');
  await page.locator('#mh-onboarding').waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => localStorage.getItem('mh.onboarding.v1.done')), '1');
  assert.deepEqual(errors, [], 'no uncaught page errors in light theme');
});
