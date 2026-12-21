'use strict';
// 回归测试：
// 1. 输入框默认隐藏常驻权限按钮，默认沿用全局访问权限；可在「设置 › 通用」配置全局默认权限与按钮开关；
// 2. 「+」菜单提供「访问权限」子菜单供单对话临时切换；
// 3. 语音听写改用工具栏内联实时声波胶囊（无顶部/上方横条，不推挤输入框），异常/未安装走输入卡下方错误槽。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function runComposerRenderFixture({ showPermButton = false, member = null, mode = 'full' } = {}) {
  const source = read('v05/js/composer.js');
  const section = (a, b) => {
    const start = source.indexOf(a);
    const end = source.indexOf(b, start);
    assert.ok(start >= 0 && end > start, a);
    return source.slice(start, end);
  };
  const noop = () => {};
  const menus = [];
  const submenus = [];
  const navigated = [];
  const st = {
    target: { kind: 'agent', id: 'codex' },
    model: 'gpt-5',
    sourceConnectionId: null,
    sourceConnectionRevision: null,
    project: 'C:/synthetic',
    effort: null,
    mode,
    files: [],
    refs: [],
    skillNames: [],
    mcpServerNames: [],
    sshHosts: [],
    sending: false
  };
  const MH = {
    state: { showComposerPermButton: showPermButton, showComposerSshButton: false },
    icon: (name) => '<i data-ic="' + name + '"></i>',
    tile: () => '',
    engineName: (id) => id,
    effortLabel: (id) => id,
    MODE_INFO: {
      'read-only': { label: '只读', icon: 'lock', desc: '只读' },
      project: { label: '请求批准', icon: 'shield', desc: '请求批准' },
      full: { label: '完全访问', icon: 'unlock', desc: '完全访问' }
    },
    contextMeter: {},
    go: (hash) => navigated.push(hash),
    confirmFullAccess: (ok) => ok(),
    menu: {
      open: (anchor, opts) => { menus.push({ anchor, opts }); },
      openSubmenu: (anchor, opts) => { submenus.push({ anchor, opts }); }
    }
  };
  const M = {
    settings: {},
    agents: () => [{ id: 'codex', state: 'ok' }],
    capabilities: () => ({ executionModes: ['project', 'full'] }),
    executionModes: () => ['project', 'full'],
    selectableModeOptions: () => ['project', 'full'],
    checkedExecutionMode: (_, m) => m,
    normalizeExecutionMode: (_, m) => m || 'project',
    modelCatalog: () => ({ status: 'ready', models: [{ id: 'gpt-5', name: 'GPT-5' }], currentModel: 'gpt-5' }),
    modelSource: () => null,
    piBindingLocked: () => false
  };
  const env = {
    MH, M, st,
    SP: { avatar: () => '' },
    curMember: () => member,
    spaceOf: () => (member ? { id: 'sp1', mode: 'mention', members: [member] } : null),
    spaceAllows: () => true,
    permissionForNextTurn: () => false,
    esc: (s) => String(s ?? ''),
    thread: false,
    local: null,
    opts: {},
    input: { value: '', focus: noop },
    getSession: () => null,
    selectedCatalog: () => M.modelCatalog(),
    sessionBusy: () => false,
    modelName: (_, id) => id,
    sendTip: () => '',
    steerable: () => false,
    leftEl: {},
    rightEl: {},
    sendEl: {},
    cardEl: {},
    fitBar: noop,
    contextMeter: { update: noop },
    teamById: () => null,
    stepLine: () => '',
    persistChoice: noop,
    renderAll: noop,
    setError: noop,
    sourceLocked: () => false,
    el: { isConnected: true, querySelector: () => null },
    fileInput: { click: noop },
    setQueuePanel: noop,
    openSshHostPicker: noop,
    memberInfoMenu: noop,
    integrationMenu: noop,
    insertTrigger: noop,
    setTimeout: (fn) => fn()
  };
  vm.runInNewContext(
    section('  function effortsOf(', '  function teamById(') +
    section('    function pill(', '    function sessionBusy(') +
    section('    function renderBar()', '    /** 控制条按实际宽度') +
    section('    function modeMenu(', '    function projectMenu(') +
    section('    function addMenu(', '    const enablingBrowsers =') +
    '\nthis.renderBar = renderBar; this.addMenu = addMenu; this.modeMenu = modeMenu;',
    env
  );
  return { env, MH, M, st, menus, submenus, navigated };
}

test('Composer hides [data-cmp="mode"] permission pill by default and shows it only when showComposerPermButton is enabled', () => {
  const off = runComposerRenderFixture({ showPermButton: false, mode: 'full' });
  off.env.renderBar();
  assert.doesNotMatch(off.env.leftEl.innerHTML, /data-cmp="mode"/, 'permission pill must be hidden by default');
  assert.match(off.env.leftEl.innerHTML, /data-cmp="add"/, '+ menu button stays visible');

  // Team space member also hides permanent permission pill by default
  const offMem = runComposerRenderFixture({
    showPermButton: false,
    member: { id: 'm1', name: 'Coder', engine: 'codex', executionMode: 'full' }
  });
  offMem.env.renderBar();
  assert.doesNotMatch(offMem.env.leftEl.innerHTML, /data-cmp="mode"/, 'member permission pill must also be hidden by default');

  // Toggling preference ON reveals [data-cmp="mode"] live
  off.MH.state.showComposerPermButton = true;
  off.env.renderBar();
  assert.match(off.env.leftEl.innerHTML, /data-cmp="mode"[\s\S]*完全访问/);

  offMem.MH.state.showComposerPermButton = true;
  offMem.env.renderBar();
  assert.match(offMem.env.leftEl.innerHTML, /data-cmp="mode"[\s\S]*完全访问/);
});

test('Composer "+" menu exposes 访问权限 cascading submenu with per-chat switch and global settings shortcut', async () => {
  const f = runComposerRenderFixture({ showPermButton: false, mode: 'project' });
  f.env.addMenu({ isConnected: true });
  assert.equal(f.menus.length, 1);
  const permItem = f.menus[0].opts.items.find((it) => it.id === 'perm');
  assert.ok(permItem, '+ menu must include 访问权限 entry');
  assert.equal(permItem.title, '访问权限');
  assert.match(permItem.meta, /请求批准/);
  assert.equal(typeof permItem.submenu, 'function');

  // Open cascading submenu
  permItem.submenu({ isConnected: true });
  assert.equal(f.submenus.length, 1);
  const subItems = f.submenus[0].opts.items;
  assert.deepEqual(subItems.filter((x) => x.id).map((x) => x.id), ['project', 'full', '__perm_settings']);
  await f.submenus[0].opts.onSelect(subItems.find((x) => x.id === 'full'));
  assert.equal(f.st.mode, 'full');

  f.submenus[0].opts.onSelect(subItems.find((x) => x.id === '__perm_settings'));
  assert.deepEqual(f.navigated, ['#/settings/general']);
});

test('Settings General section renders global default permission and composer permission toggle (default OFF)', () => {
  const coreSrc = read('v05/js/core.js');
  assert.match(coreSrc, /showComposerPermButton:\s*saved\.showComposerPermButton === true/);
  assert.match(coreSrc, /MH\.setShowComposerPermButton = function/);
  assert.match(coreSrc, /MH\.emit\('prefs:composer-perm', next\)/);

  const settingsSrc = read('v05/js/view-settings.js');
  assert.match(settingsSrc, /row\('defmode', '全局默认访问权限'/);
  assert.match(settingsSrc, /row\('showComposerPermButton', '输入框显示权限切换按钮'/);
  assert.match(settingsSrc, /关闭时隐藏输入框底栏的「完全访问 \/ 请求批准」按钮，默认沿用全局权限规则；仍可在「\+」菜单中临时切换本对话权限/);
  assert.match(settingsSrc, /MH\.setShowComposerPermButton\(next\)/);

  const composerSrc = read('v05/js/composer.js');
  assert.match(composerSrc, /MH\.on\('prefs:composer-perm',/);
  assert.match(composerSrc, /barHostEl:\s*el,\s*\r?\n\s*insertBeforeEl:\s*errEl/);
});

const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
test('Real browser E2E: hidden default perm pill, + submenu, Settings live toggle, and inline reactive voice wave pill with zero textarea jump',
  { skip: !fs.existsSync(chrome) && 'Chrome unavailable', timeout: 35000 }, async (t) => {
    const { chromium } = require('./node_modules/playwright-core');
    const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
    page.setDefaultTimeout(6000);
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    // Mock WebSocket + getUserMedia + AudioContext inside the browser page for deterministic real-DOM voice verification
    await page.addInitScript(() => {
      window.__voiceMocks = { wsList: [], sendAudio: null, failMic: false };
      window.WebSocket = class MockWebSocket {
        constructor(url) {
          this.url = url;
          this.readyState = 0;
          this.sent = [];
          window.__voiceMocks.wsList.push(this);
        }
        send(data) { this.sent.push(data); }
        close() { this.readyState = 3; if (this.onclose) this.onclose({ code: 1000 }); }
        _open() { this.readyState = 1; if (this.onopen) this.onopen(); }
        _msg(data) { if (this.onmessage) this.onmessage({ data }); }
      };
      window.WebSocket.CONNECTING = 0;
      window.WebSocket.OPEN = 1;
      window.WebSocket.CLOSED = 3;

      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: {
          getUserMedia: async () => {
            if (window.__voiceMocks.failMic) {
              const e = new Error('Permission denied');
              e.name = 'NotAllowedError';
              throw e;
            }
            return { getTracks: () => [{ stop() {} }] };
          }
        }
      });

      window.AudioContext = class MockAudioContext {
        constructor() { this.sampleRate = 16000; this.state = 'running'; }
        createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
        createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
        createScriptProcessor() {
          return {
            connect() {},
            disconnect() {},
            set onaudioprocess(fn) {
              window.__voiceMocks.sendAudio = (samples) => fn({ inputBuffer: { getChannelData: () => samples } });
            }
          };
        }
        close() { this.state = 'closed'; return Promise.resolve(); }
      };
    });

    const v05Root = path.resolve(ROOT, 'v05');
    const origin = 'http://127.0.0.1:48491';
    const codex = { id: 'codex', protocol: 'codex', enabled: true, found: true, capabilities: { executionModes: ['project', 'full'] } };
    const settings = { defaultEngine: 'codex', executionMode: 'full', sendKey: 'enter', agentDefaults: {} };

    await page.route('**/*', (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname.startsWith('/api/')) {
        if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
        if (url.pathname === '/api/health') return route.fulfill({ json: { ok: true, noModelCalls: false } });
        if (url.pathname === '/api/state') {
          return route.fulfill({ json: { sessions: {}, tasks: {}, projects: { p1: { id: 'p1', label: 'Demo', path: 'D:/demo' } }, settings, workflows: {}, connections: { codex } } });
        }
        if (url.pathname === '/api/prompts') return route.fulfill({ json: { prompts: [] } });
        if (url.pathname === '/api/harnesses') return route.fulfill({ json: { harnesses: [codex] } });
        if (url.pathname === '/api/connections') return route.fulfill({ json: { connections: [codex] } });
        if (url.pathname === '/api/voice/config') {
          return route.fulfill({
            json: {
              ok: true,
              config: { enabled: true, provider: 'sherpa-paraformer', triggerMode: 'toggle', shortcut: 'Alt+V', insertSpace: false },
              localStatus: { installed: true, runtimeInstalled: true, modelInstalled: true, running: true, port: 6006 }
            }
          });
        }
        if (url.pathname === '/api/engines/codex/models') {
          return route.fulfill({ json: { models: [{ id: 'gpt-5', name: 'GPT-5', efforts: ['low', 'high'] }], currentModel: 'gpt-5' } });
        }
        if (req.method() === 'PATCH' && url.pathname === '/api/settings') {
          Object.assign(settings, req.postDataJSON());
          return route.fulfill({ json: settings });
        }
        return route.fulfill({ json: {} });
      }
      const file = path.resolve(v05Root, url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
      return file.startsWith(v05Root + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
    });

    await page.goto(origin + '/#/home');
    await page.waitForSelector('.cmp-input');

    // 1. Default: [data-cmp="mode"] MUST NOT be rendered in composer bottom toolbar
    assert.equal(await page.locator('[data-cmp="mode"]').count(), 0, 'permission pill hidden by default');
    assert.equal(await page.locator('.cmp-card .cmp-voice-bar').count(), 0, 'no voice bar inside composer card');

    // 2. Clicking "+" opens composer-docked .cmp-add-sheet with 访问权限 entry -> opens permission menu with global shortcut
    await page.locator('[data-cmp="add"]').click();
    const permRow = page.locator('.cmp-add-sheet .cmp-add-row', { hasText: '访问权限' });
    await permRow.waitFor({ state: 'visible' });
    assert.match(await permRow.innerText(), /完全访问/);
    await permRow.click();
    const permMenu = page.locator('.menu.cmp-mode-menu');
    await permMenu.waitFor({ state: 'visible' });
    assert.match(await permMenu.innerText(), /请求批准/);
    assert.match(await permMenu.innerText(), /全局默认权限设置/);
    await page.keyboard.press('Escape');

    // 3. Voice dictation: inline reactive wave pill, zero top banner, zero textarea vertical shift
    const beforeRect = await page.locator('.cmp-input').boundingBox();
    await page.locator('[data-cmp="voice"]').click();
    await page.waitForSelector('.cmp-voice-btn.is-active');
    await page.evaluate(() => { window.__voiceMocks.wsList[0]._open(); });

    const voiceBtn = page.locator('.cmp-voice-btn.is-active');
    assert.equal(await voiceBtn.locator('.cmp-voice-wave i').count(), 5);
    assert.equal(await voiceBtn.locator('.cmp-voice-status').innerText(), '聆听中');
    assert.equal(await page.locator('.cmp-voice-bar:not([hidden])').count(), 0, 'no visible horizontal banner during dictation');

    const duringRect = await page.locator('.cmp-input').boundingBox();
    assert.ok(Math.abs(duringRect.y - beforeRect.y) <= 1, `textarea must not jump vertically (${beforeRect.y} -> ${duringRect.y})`);

    // Feed audio frame and confirm reactive bar scale + .is-speaking
    await page.evaluate(() => {
      const samples = new Float32Array(2048);
      for (let i = 0; i < samples.length; i++) samples[i] = Math.sin(i * 0.22) * 0.36;
      window.__voiceMocks.sendAudio(samples);
    });
    const speakingState = await page.evaluate(() => {
      const b = document.querySelector('.cmp-voice-btn');
      const bars = Array.from(b.querySelectorAll('.cmp-voice-wave i')).map((el) => el.style.transform);
      return { speaking: b.classList.contains('is-speaking'), level: Number(b.dataset.voiceLevel || 0), bars };
    });
    assert.equal(speakingState.speaking, true);
    assert.ok(speakingState.level > 0.2);
    assert.ok(speakingState.bars.some((t) => /scaleY\(0\.[5-9]|scaleY\(1/.test(t)), 'wave bars should expand reactively');

    // Live streaming text inserts directly into textarea and updates pill status to 识别中
    await page.evaluate(() => {
      window.__voiceMocks.wsList[0]._msg(JSON.stringify({ segment: 0, text: '你好世界' }));
    });
    assert.equal(await page.locator('.cmp-input').inputValue(), '你好世界');
    assert.equal(await voiceBtn.locator('.cmp-voice-status').innerText(), '识别中');
    assert.equal(await page.locator('.cmp-voice-bar:not([hidden])').count(), 0);

    // Finish dictation cleanly
    await voiceBtn.click();
    await page.evaluate(() => { window.__voiceMocks.wsList[0]._msg('Done!'); });
    await page.waitForSelector('.cmp-voice-btn:not(.is-active)');
    assert.equal(await page.locator('.cmp-input').inputValue(), '你好世界');

    // Error state (mic permission denied) appears in composer error slot below card with settings CTA
    await page.evaluate(() => { window.__voiceMocks.failMic = true; });
    await page.locator('[data-cmp="voice"]').click();
    const errNotice = page.locator('.cmp-voice-bar.is-error:not([hidden])');
    await errNotice.waitFor({ state: 'visible' });
    assert.match(await errNotice.innerText(), /麦克风权限被拒绝/);
    assert.match(await errNotice.innerText(), /前往设置配置语音/);
    const cardBox = await page.locator('.cmp-card').boundingBox();
    const errBox = await errNotice.boundingBox();
    assert.ok(errBox.y >= cardBox.y + cardBox.height - 1, 'error slot must sit below composer card, never above textarea');

    // 4. Settings -> General: verify global default permission & live toggle for composer perm button
    await page.goto(origin + '/#/settings/general');
    await page.waitForSelector('[data-k="pk-defmode"]');
    assert.match(await page.locator('#view').innerText(), /全局默认访问权限/);
    const permSwitch = page.locator('[data-pref="showComposerPermButton"]');
    await permSwitch.waitFor({ state: 'visible' });
    assert.equal(await permSwitch.getAttribute('aria-checked'), 'false');

    // Toggle ON -> navigate back to home -> [data-cmp="mode"] appears
    await permSwitch.click();
    assert.equal(await permSwitch.getAttribute('aria-checked'), 'true');
    await page.goto(origin + '/#/home');
    await page.waitForSelector('[data-cmp="mode"]');
    assert.match(await page.locator('[data-cmp="mode"]').innerText(), /完全访问/);

    // Toggle OFF via MH.setShowComposerPermButton -> disappears live without reload
    await page.evaluate(() => window.MH.setShowComposerPermButton(false));
    assert.equal(await page.locator('[data-cmp="mode"]').count(), 0);

    assert.deepEqual(pageErrors, []);
  });

test('Real browser E2E (#110): stale prefs & legacy Antigravity thread obey global full, Settings syncs overrides, and IMAGE_EXECUTION_MODE_UNSUPPORTED offers 1-click switch & resend',
  { skip: !fs.existsSync(chrome) && 'Chrome unavailable', timeout: 40000 }, async (t) => {
    const { chromium } = require('./node_modules/playwright-core');
    const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
    page.setDefaultTimeout(6000);
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    const v05Root = path.resolve(ROOT, 'v05');
    const origin = 'http://127.0.0.1:48492';
    const agy = {
      id: 'antigravity',
      protocol: 'acp',
      enabled: true,
      found: true,
      // Real /api/connections advertises ['project', 'full']; ACP imageCapabilities restricts image sends to ['full']
      capabilities: { image: true, imageUpload: true, imageRequiresNegotiation: true, executionModes: ['project', 'full'] }
    };
    const codex = {
      id: 'codex',
      protocol: 'codex',
      enabled: true,
      found: true,
      capabilities: { image: true, executionModes: ['read-only', 'project', 'full'] }
    };
    const settings = {
      defaultEngine: 'antigravity',
      executionMode: 'full',
      sendKey: 'enter',
      agentDefaults: { antigravity: { executionMode: 'project' } }
    };
    const projects = {
      p1: { id: 'p1', label: 'DemoApp', path: 'D:/demo', defaults: { engine: 'codex', executionMode: 'project' } }
    };
    const legacySession = {
      id: 's_agy_legacy',
      title: 'Legacy Antigravity',
      engine: 'antigravity',
      model: 'gemini-4-neon',
      effort: 'high',
      executionMode: 'project',
      // Matches real backend createSession auto-populated enginePrefs
      enginePrefs: { antigravity: { executionMode: 'project' } },
      project: 'D:/demo',
      messages: [{ id: 'm1', role: 'user', text: 'hi' }]
    };
    const sessions = { [legacySession.id]: legacySession };
    const sentTasks = [];
    const patchedSessions = [];
    const patchedProjects = [];
    let forceRejectFirstProjectSend = false;

    // Seed stale browser localStorage prefs with mode='project' and showComposerPermButton=false
    await page.addInitScript(() => {
      localStorage.setItem('mh-v05-prefs', JSON.stringify({
        showComposerPermButton: false,
        compose: {
          draft: '给我这个RT格式',
          target: { kind: 'agent', id: 'antigravity' },
          project: 'D:/demo',
          prefs: { antigravity: { model: 'gemini-4-neon', effort: 'high', mode: 'project' } }
        }
      }));
    });

    await page.route('**/*', (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname.startsWith('/api/')) {
        if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
        if (url.pathname === '/api/health') return route.fulfill({ json: { ok: true, noModelCalls: false } });
        if (url.pathname === '/api/state') {
          return route.fulfill({ json: { sessions, tasks: {}, projects, settings, workflows: {}, connections: { antigravity: agy, codex } } });
        }
        if (url.pathname === '/api/prompts') return route.fulfill({ json: { prompts: [] } });
        if (url.pathname === '/api/harnesses') return route.fulfill({ json: { harnesses: [agy, codex] } });
        if (url.pathname === '/api/connections') return route.fulfill({ json: { connections: [agy, codex] } });
        if (url.pathname === '/api/engines/antigravity/models') {
          return route.fulfill({ json: { models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', supportedEfforts: ['low', 'high'] }], currentModel: 'gemini-4-neon' } });
        }
        if (url.pathname === '/api/engines/codex/models') {
          return route.fulfill({ json: { models: [{ id: 'gpt-5', name: 'GPT-5', supportedEfforts: ['low', 'high'] }], currentModel: 'gpt-5' } });
        }
        if (req.method() === 'PATCH' && url.pathname === '/api/settings') {
          const body = req.postDataJSON();
          if (body.executionMode !== undefined) settings.executionMode = body.executionMode;
          if (body.agentDefaults) {
            settings.agentDefaults = settings.agentDefaults || {};
            for (const [k, v] of Object.entries(body.agentDefaults)) {
              settings.agentDefaults[k] = { ...(settings.agentDefaults[k] || {}), ...v };
            }
          }
          return route.fulfill({ json: settings });
        }
        if (req.method() === 'PATCH' && url.pathname === '/api/projects/p1') {
          const body = req.postDataJSON();
          patchedProjects.push(body);
          projects.p1.defaults = { ...projects.p1.defaults, ...(body.defaults || {}) };
          return route.fulfill({ json: projects.p1 });
        }
        if (req.method() === 'POST' && url.pathname === '/api/sessions') {
          const body = req.postDataJSON();
          const created = { id: 's_new_' + Object.keys(sessions).length, ...body, messages: [] };
          sessions[created.id] = created;
          return route.fulfill({ status: 201, json: created });
        }
        const sessPatchMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)$/);
        if (req.method() === 'PATCH' && sessPatchMatch) {
          const sid = decodeURIComponent(sessPatchMatch[1]);
          const body = req.postDataJSON();
          patchedSessions.push({ sid, body });
          if (sessions[sid]) Object.assign(sessions[sid], body);
          return route.fulfill({ json: sessions[sid] || {} });
        }
        const taskMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/tasks$/);
        if (req.method() === 'POST' && taskMatch) {
          const sid = decodeURIComponent(taskMatch[1]);
          const body = req.postDataJSON();
          sentTasks.push({ sid, body });
          if (forceRejectFirstProjectSend && body.executionMode !== 'full') {
            forceRejectFirstProjectSend = false;
            return route.fulfill({
              status: 400,
              json: {
                error: '当前原生接入无法保证所选执行权限；未发送，请选择受支持的权限模式',
                code: 'IMAGE_EXECUTION_MODE_UNSUPPORTED'
              }
            });
          }
          return route.fulfill({ status: 201, json: { task: { id: 't_' + sentTasks.length, sessionId: sid, status: 'queued', input: body } } });
        }
        return route.fulfill({ json: {} });
      }
      const file = path.resolve(v05Root, url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
      return file.startsWith(v05Root + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
    });

    // Scenario 3: Settings -> General surfaces conflicting Antigravity + project overrides and syncs them in 1 click
    await page.goto(origin + '/#/settings/general');
    const overrideRow = page.locator('[data-k="perm-overrides"]');
    await overrideRow.waitFor({ state: 'visible' });
    const overrideText = await overrideRow.innerText();
    assert.match(overrideText, /Antigravity（请求批准）/);
    assert.match(overrideText, /DemoApp.*请求批准/);
    await page.locator('[data-k="sync-global-perm"]').click();
    await overrideRow.waitFor({ state: 'detached' });
    assert.equal(settings.agentDefaults.antigravity.executionMode, null);
    assert.equal(projects.p1.defaults.executionMode, null);
    assert.equal(patchedProjects.length, 1);
    assert.deepEqual(patchedProjects[0], { defaults: { executionMode: null } });

    // Scenario 1: Home composer with stale cs.prefs.antigravity.mode='project' + global full + hidden perm button -> sends executionMode: 'full'
    await page.goto(origin + '/#/home');
    await page.waitForSelector('.cmp-input');
    assert.equal(await page.locator('[data-cmp="mode"]').count(), 0, 'perm pill stays hidden when resolved full is supported');
    await page.locator('.cmp-input').fill('给我这个RT格式');
    await page.locator('[data-cmp="send"]').click();
    await page.waitForFunction(() => location.hash.includes('#/task/'));
    assert.equal(sentTasks.length, 1);
    assert.equal(sentTasks[0].body.engine, 'antigravity');
    assert.equal(sentTasks[0].body.executionMode, 'full');

    // Scenario 2: Existing legacy Antigravity thread (session.executionMode='project') + global full + hidden perm button -> sends executionMode: 'full'
    await page.goto(origin + '/#/task/' + legacySession.id);
    await page.waitForSelector('.cmp-input');
    assert.equal(await page.locator('[data-cmp="mode"]').count(), 0);
    await page.locator('.cmp-input').fill('第二条发给旧Antigravity会话');
    await page.locator('[data-cmp="send"]').click();
    await page.waitForTimeout(150);
    assert.equal(sentTasks.length, 2);
    assert.equal(sentTasks[1].sid, legacySession.id);
    assert.equal(sentTasks[1].body.executionMode, 'full');

    // Scenario 4: Global IS 'project', backend rejects with IMAGE_EXECUTION_MODE_UNSUPPORTED -> reveals [data-cmp="mode"] + 1-click switch & resend succeeds
    agy.capabilities.executionModes = ['project', 'full']; // let request reach backend image-input rejection to test backend code path
    settings.executionMode = 'project';
    legacySession.executionMode = 'project';
    forceRejectFirstProjectSend = true;
    await page.goto(origin + '/#/home');
    await page.waitForSelector('.cmp-input');
    // Update settings in running model to 'project' and navigate to legacy thread
    await page.evaluate(() => {
      window.MH.model.settings.executionMode = 'project';
      window.MH.model.connections.find((c) => c.id === 'antigravity').capabilities.executionModes = ['project', 'full'];
      window.MH.emit('prefs:global-perm', 'project');
    });
    await page.goto(origin + '/#/task/' + legacySession.id);
    await page.waitForSelector('.cmp-input');
    await page.locator('.cmp-input').fill('测试一键切换完全访问并重发');
    await page.locator('[data-cmp="send"]').click();

    const resendBtn = page.locator('[data-cmp="perm-switch-resend"]');
    await resendBtn.waitFor({ state: 'visible' });
    assert.match(await resendBtn.innerText(), /切换为「完全访问」并重发/);
    // Permission pill MUST automatically reveal in the toolbar even though showComposerPermButton is false
    assert.equal(await page.locator('[data-cmp="mode"]').count(), 1);
    assert.equal(await page.locator('.cmp-input').inputValue(), '测试一键切换完全访问并重发');

    // Click 1-click recovery -> patches session to 'full' & resends cleanly!
    const beforeCount = sentTasks.length;
    await resendBtn.click();
    await page.waitForFunction(() => document.querySelector('.cmp-input').value === '' && document.querySelectorAll('.cmp-error:not([hidden])').length === 0);
    await page.waitForTimeout(80);
    assert.equal(sentTasks.length, beforeCount + 1);
    const lastTask = sentTasks.at(-1);
    assert.equal(lastTask.body.executionMode, 'full');
    assert.equal(lastTask.body.text, '测试一键切换完全访问并重发');
    assert.ok(patchedSessions.some((p) => p.sid === legacySession.id && p.body.executionMode === 'full'));
    assert.equal(await page.locator('.cmp-error:not([hidden])').count(), 0);

    assert.deepEqual(pageErrors, []);
  });
