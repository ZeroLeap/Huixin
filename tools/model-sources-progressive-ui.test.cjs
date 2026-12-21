'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { chromium } = require('./node_modules/playwright-core');

const repo = path.resolve(__dirname, '..');
const web = path.join(repo, 'v05');
const origin = 'http://huixin.invalid';
const chrome = process.env.HUIXIN_CHROME_PATH || process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const previewDir = process.env.HUIXIN_PREVIEW_DIR
  || 'C:\\Users\\Administrator\\.gemini\\antigravity-cli\\brain\\e8e92446-9ec8-404b-8956-e61c7d70d9f1\\onboarding-preview';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.json': 'application/json; charset=utf-8',
};

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

function findFfmpeg() {
  const probe = spawnSync('ffmpeg', ['-version'], { windowsHide: true, encoding: 'utf8', timeout: 5000 });
  return probe.status === 0 ? 'ffmpeg' : null;
}

test('Track R3 static guardrails: zero emoji, verified MH.icon keys, reduced-motion rules, no neon/blue-purple gradients', () => {
  const jsSrc = fs.readFileSync(path.join(web, 'js/view-model-sources.js'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(web, 'css/model-sources.css'), 'utf8');
  const iconsSrc = fs.readFileSync(path.join(web, 'js/icons.js'), 'utf8');

  // Load MH.icons to validate every icon key referenced in view-model-sources.js
  const iconCtx = vm.createContext({
    window: {},
    document: { addEventListener() {}, readyState: 'loading' },
  });
  vm.runInContext(iconsSrc, iconCtx);
  const validIcons = new Set(Object.keys(iconCtx.window.MH.icons || {}));

  for (const [label, src] of [['view-model-sources.js', jsSrc], ['model-sources.css', cssSrc]]) {
    assert.equal(/\p{Extended_Pictographic}/u.test(src), false, `${label} must not contain emoji`);
    assert.equal(/linear-gradient\([^)]*(?:#[6-9a-f][0-9a-f]{2,5}[^)]*(?:purple|violet|indigo|blue)|(?:purple|violet|indigo))/i.test(src), false, `${label} must not use blue-purple gradients`);
  }

  for (const match of jsSrc.matchAll(/safeIcon\(\s*'([^']+)'/g)) {
    assert.ok(validIcons.has(match[1]), `Unknown MH.icon name: ${match[1]}`);
  }
  for (const match of jsSrc.matchAll(/icon:\s*'([^']+)'/g)) {
    assert.ok(validIcons.has(match[1]), `Unknown preset MH.icon name: ${match[1]}`);
  }

  assert.match(cssSrc, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.match(cssSrc, /:root\[data-motion="reduced"\]/);
  assert.match(cssSrc, /grid-template-rows:\s*0fr/);
  assert.match(cssSrc, /grid-template-rows:\s*1fr/);
});

test('Chrome E2E + visual previews: 3-stage progressive disclosure, preset fill, auto-unlock, advanced accordion & expandable source cards', {
  timeout: 70000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  fs.mkdirSync(previewDir, { recursive: true });
  const tmpVideoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'huixin-ms-video-'));
  const browser = await chromium.launch({
    executablePath: chrome,
    headless: true,
    args: ['--disable-background-networking'],
  });
  let context = null;
  let contextClosed = false;
  try {
  context = await browser.newContext({
    viewport: { width: 1280, height: 820 },
    deviceScaleFactor: 1,
    serviceWorkers: 'block',
    reducedMotion: 'no-preference',
    recordVideo: { dir: tmpVideoDir, size: { width: 1280, height: 820 } },
  });

  const pageErrors = [];
  const savedPayloads = [];
  const deletedIds = [];
  let sources = [
    {
      id: 'src_openrouter',
      revision: 1,
      name: 'OpenRouter 聚合',
      kind: 'openai-compatible',
      api: 'openai-completions',
      baseUrl: 'https://openrouter.ai/api/v1',
      executionTopology: 'direct',
      hasCredential: true,
      credentialConfigured: true,
      credentialStorage: 'os-vault',
      models: [
        { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4', input: ['text', 'image'], inputSource: 'endpoint' },
        { id: 'deepseek/deepseek-r1', name: 'DeepSeek R1', input: ['text'], inputSource: 'endpoint' },
      ],
    },
    {
      id: 'src_kimi',
      revision: 1,
      name: 'Kimi Moonshot',
      kind: 'official',
      api: 'openai-completions',
      baseUrl: 'https://api.moonshot.cn/v1',
      executionTopology: 'direct',
      hasCredential: true,
      credentialConfigured: true,
      credentialStorage: 'os-vault',
      models: [
        { id: 'kimi-k2-0905-preview', name: 'Kimi K2 Preview', input: ['text', 'image'], inputSource: 'endpoint' },
      ],
    },
  ];
  let settings = {
    theme: 'light',
    defaultEngine: 'pi',
    sourceConcurrencyLimits: {},
  };

  const harnesses = [
    { id: 'pi', name: 'Pi SDK', provider: 'Huixin', found: true, enabled: true, state: 'ok', capabilities: { image: true } },
  ];

  await context.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    const pathname = url.pathname;
    const method = req.method();
    const json = (status, body) => route.fulfill({
      status,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(body),
    });

    if (pathname === '/api/health') return json(200, { ok: true, bootId: 'boot_ms_r3', noModelCalls: true, listen: '127.0.0.1:8787', runningTasks: [], cliUpdates: { runningCount: 0, ids: [] }, persistence: { status: 'healthy', writable: true } });
    if (pathname === '/api/persistence') return json(200, { status: 'healthy', writable: true });
    if (pathname === '/api/capabilities') return json(200, { spaces: { supported: true, enforced: [] } });
    if (pathname === '/api/bootstrap' || pathname === '/api/state') {
      return json(200, {
        sessions: {},
        tasks: {},
        workflows: {},
        projects: {},
        spaces: {},
        ui: { seen: {}, dismissed: {} },
        settings,
        connections: Object.fromEntries(harnesses.map(h => [h.id, h])),
        modelSources: sources,
      });
    }
    if (pathname === '/api/connections') return json(200, { connections: harnesses });
    if (pathname === '/api/harnesses') return json(200, { harnesses });
    if (pathname === '/api/engines') return json(200, { engines: harnesses });
    if (pathname === '/api/sessions') return json(200, { sessions: [] });
    if (pathname === '/api/tasks') return json(200, { tasks: [] });
    if (pathname === '/api/workflows') return json(200, { workflows: [] });
    if (pathname === '/api/projects') return json(200, { projects: [] });
    if (pathname === '/api/spaces') return json(200, { spaces: [] });
    if (pathname === '/api/prompts') return json(200, { prompts: [] });
    if (pathname === '/api/schedules') return json(200, { schedules: [] });
    if (pathname === '/api/extensions') return json(200, { extensions: [] });
    if (pathname === '/api/antigravity/accounts') return json(200, { accounts: [], activeAccountId: null, oauthExperimentalEnabled: false });
    if (pathname === '/api/settings') {
      if (method === 'PATCH') {
        const patch = JSON.parse(req.postData() || '{}');
        settings = { ...settings, ...patch };
      }
      return json(200, { settings });
    }
    if (pathname === '/api/model-sources' && method === 'GET') {
      return json(200, { sources });
    }
    if (pathname === '/api/model-sources/discover' && method === 'POST') {
      const body = JSON.parse(req.postData() || '{}');
      const isDeepSeek = /deepseek/i.test(body.baseUrl || '');
      return json(200, {
        catalogOnly: true,
        models: isDeepSeek
          ? [
              { id: 'deepseek-chat', name: 'DeepSeek V3 (Chat)', input: ['text'] },
              { id: 'deepseek-reasoner', name: 'DeepSeek R1 (Reasoner)', input: ['text'] },
              { id: 'deepseek-vl2', name: 'DeepSeek VL2', input: ['text', 'image'] },
            ]
          : [
              { id: 'custom-model-1', name: 'Custom Model 1', input: ['text'] },
            ],
      });
    }
    if (pathname === '/api/model-sources' && method === 'POST') {
      const body = JSON.parse(req.postData() || '{}');
      savedPayloads.push(body);
      const existingIdx = sources.findIndex(s => s.id === body.id);
      const id = body.id || ('src_' + (sources.length + 1));
      const record = {
        id,
        revision: (existingIdx >= 0 ? sources[existingIdx].revision : 0) + 1,
        name: body.name,
        kind: body.kind,
        api: body.api,
        baseUrl: body.baseUrl,
        executionTopology: body.executionTopology || 'unknown',
        hasCredential: body.credential === null ? false : (Boolean(body.credential) || (existingIdx >= 0 ? sources[existingIdx].hasCredential : false)),
        credentialConfigured: body.credential === null ? false : (Boolean(body.credential) || (existingIdx >= 0 ? sources[existingIdx].credentialConfigured : false)),
        credentialStorage: 'os-vault',
        models: body.models || [],
      };
      if (existingIdx >= 0) sources[existingIdx] = record;
      else sources.push(record);
      return json(200, { source: record });
    }
    if (pathname.startsWith('/api/model-sources/') && method === 'DELETE') {
      const id = decodeURIComponent(pathname.slice('/api/model-sources/'.length));
      deletedIds.push(id);
      sources = sources.filter(s => s.id !== id);
      return json(200, { ok: true });
    }
    if (pathname.startsWith('/api/')) return json(200, { ok: true });

    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const file = path.join(web, rel);
    if (fs.existsSync(file) && fs.statSync(file).isFile()) {
      const ext = path.extname(file).toLowerCase();
      return route.fulfill({ status: 200, contentType: MIME[ext] || 'application/octet-stream', body: fs.readFileSync(file) });
    }
    return route.fulfill({ status: 404, body: 'not found' });
  });

  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.addInitScript(() => {
    try {
      localStorage.setItem('mh-v05-prefs', JSON.stringify({ theme: 'light', surface: 'cupertino', accent: 'ember' }));
      localStorage.setItem('mh.onboarding.v1.done', '1');
    } catch {}
  });

  await page.goto(`${origin}/#/settings/model-sources`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-model-sources] [data-source-card="src_openrouter"]');
  await sleep(450);

  // 1. Saved source cards start compact/collapsed and expand smoothly on click
  assert.equal(await page.getAttribute('[data-source-card="src_openrouter"]', 'data-expanded'), 'false');
  await page.click('[data-source-card="src_openrouter"] [data-ms="toggle-source"]');
  await sleep(450);
  assert.equal(await page.getAttribute('[data-source-card="src_openrouter"]', 'data-expanded'), 'true');
  assert.equal(await page.getAttribute('[data-source-card="src_openrouter"] [data-ms="toggle-source"]', 'aria-expanded'), 'true');
  await page.waitForSelector('[data-source-card="src_openrouter"] .ms-model-chip');
  const listPng = path.join(previewDir, 'model-sources-list-expanded.png');
  await page.screenshot({ path: listPng, fullPage: false });
  // Collapse back before opening Add Source
  await page.click('[data-source-card="src_openrouter"] [data-ms="toggle-source"]');
  await sleep(380);
  assert.equal(await page.getAttribute('[data-source-card="src_openrouter"]', 'data-expanded'), 'false');

  // 2. Step 1: Open Add Source -> Step 1 expanded, Steps 2 & 3 locked/collapsed
  await page.click('[data-ms="new"]');
  await page.waitForSelector('[data-ms-editor]:not([hidden])');
  await sleep(480);

  assert.equal(await page.getAttribute('[data-ms-step="1"]', 'data-ms-step-open'), 'true');
  assert.equal(await page.getAttribute('[data-ms-step="2"]', 'data-ms-step-state'), 'locked');
  assert.equal(await page.getAttribute('[data-ms-step="2"]', 'data-ms-step-open'), 'false');
  assert.equal(await page.getAttribute('[data-ms-step="3"]', 'data-ms-step-state'), 'locked');
  assert.equal(await page.getAttribute('[data-ms-step="3"]', 'data-ms-step-open'), 'false');

  // Verify clicking locked Step 2 does not bypass Step 1
  await page.click('[data-ms-step="2"] [data-ms="toggle-step"]');
  assert.equal(await page.getAttribute('[data-ms-step="2"]', 'data-ms-step-open'), 'false');
  const lockMsg = await page.textContent('[data-ms-error]');
  assert.match(lockMsg || '', /第 1 步/);

  // Clear error cleanly by reopening new or hovering before Step 1 screenshot
  await page.click('[data-ms="new"]');
  await sleep(420);
  const step1Png = path.join(previewDir, 'model-sources-step1.png');
  await page.locator('[data-ms-editor]').scrollIntoViewIfNeeded();
  await sleep(220);
  await page.screenshot({ path: step1Png, fullPage: false });

  // 3. Step 1 -> Step 2: Select DeepSeek preset -> Step 1 collapses to summary, Step 2 smoothly unfolds
  await page.click('[data-ms="preset"][data-preset="deepseek"]');
  await sleep(520);

  assert.equal(await page.inputValue('#ms-name'), 'DeepSeek');
  assert.equal(await page.inputValue('#ms-baseUrl'), 'https://api.deepseek.com/v1');
  assert.equal(await page.inputValue('#ms-api'), 'openai-completions');
  assert.equal(await page.getAttribute('[data-ms-step="1"]', 'data-ms-step-state'), 'done');
  assert.equal(await page.getAttribute('[data-ms-step="1"]', 'data-ms-step-open'), 'false');
  assert.equal(await page.getAttribute('[data-ms-step="2"]', 'data-ms-step-open'), 'true');
  assert.equal(await page.getAttribute('[data-ms-step="3"]', 'data-ms-step-state'), 'locked');
  assert.equal(await page.getAttribute('[data-ms-step="3"]', 'data-ms-step-open'), 'false');
  assert.match((await page.textContent('.ms-trust-note')) || '', /钥匙串.*DPAPI/);

  const step2Png = path.join(previewDir, 'model-sources-step2.png');
  await page.locator('[data-ms-editor]').scrollIntoViewIfNeeded();
  await sleep(220);
  await page.screenshot({ path: step2Png, fullPage: false });

  // 4. Step 2 -> Step 3: Fill API Key -> Step 3 auto-expands, discover models, toggle advanced accordion
  await page.fill('#ms-credential', 'sk-demo-progressive-key-0001');
  await sleep(500);

  assert.equal(await page.getAttribute('[data-ms-step="2"]', 'data-ms-step-state'), 'done');
  assert.equal(await page.getAttribute('[data-ms-step="3"]', 'data-ms-step-open'), 'true');
  assert.equal(await page.getAttribute('[data-ms-advanced]', 'data-open'), 'false');

  // Toggle API key visibility eye button
  assert.equal(await page.getAttribute('#ms-credential', 'type'), 'password');
  await page.click('[data-ms="toggle-key"]');
  assert.equal(await page.getAttribute('#ms-credential', 'type'), 'text');
  await page.click('[data-ms="toggle-key"]');
  assert.equal(await page.getAttribute('#ms-credential', 'type'), 'password');

  // Discover catalog & select models
  await page.click('[data-ms="discover"]');
  await page.waitForSelector('[data-ms-catalog]:not([hidden]) [data-ms-catalog-model="deepseek-chat"]');
  await sleep(420);
  await page.check('[data-ms-catalog-model="deepseek-chat"]');
  await page.check('[data-ms-catalog-model="deepseek-reasoner"]');
  await sleep(320);

  assert.equal(await page.getAttribute('[data-ms-step="3"]', 'data-ms-step-state'), 'done');
  assert.equal(await page.textContent('[data-ms-selection-count]'), '已选 2 / 100');

  // Toggle secondary Advanced Parameters accordion open and inspect
  await page.click('[data-ms="toggle-advanced"]');
  await sleep(420);
  assert.equal(await page.getAttribute('[data-ms-advanced]', 'data-open'), 'true');
  assert.equal(await page.getAttribute('[data-ms="toggle-advanced"]', 'aria-expanded'), 'true');

  await page.locator('[data-ms-step="3"]').scrollIntoViewIfNeeded();
  await sleep(260);
  const step3Png = path.join(previewDir, 'model-sources-step3.png');
  await page.screenshot({ path: step3Png, fullPage: false });

  // Collapse advanced accordion again before saving
  await page.click('[data-ms="toggle-advanced"]');
  await sleep(320);
  assert.equal(await page.getAttribute('[data-ms-advanced]', 'data-open'), 'false');

  // 5. Save source -> appears in list, expand card, edit & clear API Key, then delete
  await page.click('[data-ms-save]');
  await page.waitForSelector('[data-source-card="src_3"]');
  await sleep(420);

  assert.equal(savedPayloads.length, 1);
  assert.equal(savedPayloads[0].name, 'DeepSeek');
  assert.equal(savedPayloads[0].models.length, 2);
  assert.equal(await page.getAttribute('[data-source-card="src_3"]', 'data-expanded'), 'false');

  // Expand the newly saved DeepSeek card
  await page.click('[data-source-card="src_3"] [data-ms="toggle-source"]');
  await sleep(420);
  assert.equal(await page.getAttribute('[data-source-card="src_3"]', 'data-expanded'), 'true');

  // Edit DeepSeek: all steps unlocked, Step 1 collapsed summary, Steps 2 & 3 open; clear saved key
  await page.click('[data-source-card="src_3"] [data-ms="edit"]');
  await page.waitForSelector('[data-ms-editor]:not([hidden])');
  await sleep(360);
  assert.equal(await page.getAttribute('[data-ms-step="1"]', 'data-ms-step-open'), 'false');
  assert.equal(await page.getAttribute('[data-ms-step="2"]', 'data-ms-step-open'), 'true');
  assert.equal(await page.getAttribute('[data-ms-step="3"]', 'data-ms-step-open'), 'true');

  // Verify free collapse/expand on edit
  await page.click('[data-ms-step="1"] [data-ms="toggle-step"]');
  await sleep(250);
  assert.equal(await page.getAttribute('[data-ms-step="1"]', 'data-ms-step-open'), 'true');

  await page.check('#ms-clear-credential');
  assert.equal(await page.isDisabled('#ms-credential'), true);
  await page.click('[data-ms-save]');
  await page.locator('[data-ms-editor]').waitFor({ state: 'hidden' });
  await sleep(300);
  assert.equal(savedPayloads.length, 2);
  assert.equal(savedPayloads[1].credential, null);

  // Dark theme smoke check
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await page.click('[data-ms="new"]');
  await page.waitForSelector('[data-ms-editor]:not([hidden])');
  await sleep(360);
  await page.click('[data-ms="preset"][data-preset="kimi"]');
  await sleep(420);
  assert.equal(await page.inputValue('#ms-baseUrl'), 'https://api.moonshot.cn/v1');

  // Close context cleanly so Playwright flushes video file
  const video = page.video();
  contextClosed = true;
  await context.close();
  const recordedWebm = await video.path();
  assert.ok(fs.existsSync(recordedWebm) && fs.statSync(recordedWebm).size > 10000, 'Playwright walkthrough video recorded');

  const outWebm = path.join(previewDir, 'model-sources-progressive.webm');
  fs.copyFileSync(recordedWebm, outWebm);

  const ffmpeg = findFfmpeg();
  if (ffmpeg) {
    const outMp4 = path.join(previewDir, 'model-sources-progressive.mp4');
    const conv = spawnSync(ffmpeg, [
      '-y', '-i', outWebm,
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
      '-crf', '22', '-preset', 'fast',
      outMp4,
    ], { windowsHide: true, encoding: 'utf8', timeout: 30000 });
    assert.equal(conv.status, 0, 'ffmpeg transcode failed: ' + conv.stderr);
    assert.ok(fs.existsSync(outMp4) && fs.statSync(outMp4).size > 10000, 'MP4 preview output generated');
  }

  for (const imgPath of [step1Png, step2Png, step3Png, outWebm]) {
    assert.ok(fs.existsSync(imgPath) && fs.statSync(imgPath).size > 5000, `Preview file missing or tiny: ${imgPath}`);
  }
  assert.deepEqual(pageErrors, [], 'Zero runtime pageerrors in Light & Dark Chrome E2E');
  } finally {
    if (context && !contextClosed) {
      contextClosed = true;
      await context.close().catch(() => {});
    }
    await browser.close().catch(() => {});
    fs.rmSync(tmpVideoDir, { recursive: true, force: true });
  }
});
