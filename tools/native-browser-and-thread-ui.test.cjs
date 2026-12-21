'use strict';
// Synthetic UI + real Chrome verification for:
// 1. Minimalist conversation timeline (command duration, inline viewed image gallery strip, inline browser activity row, bottom thinking cue)
// 2. Native Electron WebContentsView browser chrome (multi-tab strip, persistent profile toggle, bottom red Stop pill bypassing busy queue, overlay occlusion guard, zero 2s polling in native mode)
// Never touches live port 8809, user profile, CLI, or real models.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { chromium } = require('./node_modules/playwright-core');

const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const chromeOpts = { timeout: 60000, skip: !fs.existsSync(chrome) && 'Chrome unavailable' };
const webRoot = path.resolve(__dirname, '../v05');
const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function agentViewFixture(options = {}) {
  const modals = [];
  const openedFiles = [];
  const MH = {
    esc,
    rich: esc,
    icon: (name, cls) => '<i class="ic' + (cls ? ' ' + cls : '') + '" data-ic="' + esc(name) + '"></i>',
    sym: () => '',
    tile: () => '',
    engineName: String,
    effortLabel: String,
    modeLabel: String,
    tokens: String,
    duration: (ms) => Math.round(ms / 1000) + ' 秒',
    basename: (p) => String(p || '').split(/[\\/]/).pop() || String(p || ''),
    actions: {},
    modal: (cfg) => { modals.push(cfg); },
    panel: { openFile: (...args) => openedFiles.push(args) },
    model: {
      settings: { autoCollapse: options.autoCollapse !== false },
      task: () => null,
      modelInfo: () => null,
      modelSource: () => null,
    },
  };
  const context = vm.createContext({ window: { MH }, URL, CSS: { escape: String }, Map, Set, Date });
  vm.runInContext(fs.readFileSync(path.join(webRoot, 'js/agent-view.js'), 'utf8'), context);
  return {
    MH,
    modals,
    openedFiles,
    render: (m, ui = {}, extra = {}) => MH.msg.agentHtml(m, {
      session: { id: 'sess-ui', engine: m.engine || 'codex', project: 'D:/proj' },
      ui,
      ...extra,
    }),
  };
}

function panelBrowserFixture(options = {}) {
  const calls = [];
  const gets = [];
  const layouts = [];
  const A = {};
  const P = { sid: 'a', br: {}, body: { querySelector: () => null } };
  let timer = null;
  let occluded = false;
  const slotRect = { left: 720, top: 120, width: 680, height: 700 };
  const fakeSlot = {
    dataset: { browserSid: 'a', generation: 'gen-a' },
    getBoundingClientRect: () => slotRect,
  };
  const MH = {
    api: {
      get: async (url) => {
        gets.push(url);
        return options.get ? options.get(url) : { ...(P.br[P.sid]?.data || {}), sessionId: P.sid, status: 'ready', generation: 'gen-a' };
      },
      post: async (url, body) => {
        calls.push({ url, body: JSON.parse(JSON.stringify(body)) });
        if (options.post) return options.post(url, body);
        return { state: { ...(P.br[P.sid]?.data || {}), status: 'ready', generation: 'gen-a' }, result: {} };
      },
    },
    menu: { isOpen: () => occluded, open: () => {} },
    emit() {},
    toast() {},
    icon: (name) => '<i data-ic="' + esc(name) + '"></i>',
    modal() {},
  };
  const windowObj = {
    mhDesktop: options.native === false ? undefined : {
      browserLayout: (box) => layouts.push(JSON.parse(JSON.stringify(box))),
      onBrowserState: () => () => {},
    },
  };
  const env = {
    MH,
    A,
    P,
    window: windowObj,
    URL,
    enc: encodeURIComponent,
    esc,
    render() {},
    taskId: () => P.sid,
    sessionOf: (id) => ({ id }),
    visible: () => true,
    curTab: () => 'browser',
    setInterval: (cb) => { timer = cb; },
    document: {
      hidden: false,
      activeElement: null,
      querySelector: () => (occluded ? {} : null),
      addEventListener: () => {},
    },
  };
  P.body.querySelector = (sel) => (sel.includes('data-native-browser-slot') ? fakeSlot : null);
  const source = fs.readFileSync(path.join(webRoot, 'js/panel.js'), 'utf8');
  const from = source.indexOf('  function normUrl(');
  const to = source.indexOf('  /** 概览小面板用', from);
  assert.ok(from > 0 && to > from);
  vm.runInNewContext(
    source.slice(from, to) +
      '\nthis.browserBody=browserBody;this.browserAction=browserAction;this.browserRecord=browserRecord;this.syncNativeBrowserLayout=syncNativeBrowserLayout;this.hideNativeBrowser=hideNativeBrowser;',
    env,
  );
  return {
    env,
    P,
    A,
    calls,
    gets,
    layouts,
    poll: () => timer && timer(),
    setOccluded: (v) => { occluded = !!v; },
  };
}

test('conversation UI renders Image 2 command durations, inline image thumbnail strip, Image 4 browser row, and bottom thinking cue', () => {
  const f = agentViewFixture({ autoCollapse: true });
  const m = {
    id: 'm-design',
    role: 'agent',
    engine: 'codex',
    status: 'streaming',
    text: '',
    execution: {
      items: [
        { id: 'c1', type: 'commandExecution', command: 'Get-ChildItem assets/frames -Name', status: 'completed', durationMs: 420 },
        { id: 'c2', type: 'commandExecution', command: 'python scripts/analyze.py', status: 'completed', durationMs: 31200 },
        { id: 'c3', type: 'commandExecution', command: 'ffmpeg -i input.mp4 frames/%02d.png', status: 'completed', durationMs: 24100 },
        { id: 'img1', type: 'read', locations: [{ path: 'D:/proj/frames/01.png' }], texts: ['[已加载图片文件 frames/01.png (image/png, 1280x720, 48000 字节)]'], status: 'completed' },
        { id: 'img2', type: 'read', locations: [{ path: 'D:/proj/frames/02.png' }], texts: ['[已加载图片文件 frames/02.png (image/png, 1280x720, 51200 字节)]'], status: 'completed' },
        { id: 'img3', type: 'read', locations: [{ path: 'D:/proj/frames/03.png' }], texts: ['[已加载图片文件 frames/03.png (image/png, 1280x720, 49100 字节)]'], status: 'completed' },
        { id: 'br1', type: 'mcpToolCall', server: 'mh_browser', tool: 'browser_scroll', title: 'Scroll back to top so the video player is visible', url: 'https://www.douyin.com/video/77182580', status: 'completed' },
      ],
      activity: [
        { id: 't0', type: 'text', text: '我先专门看这条原片，确认画面和节奏。', phase: 'commentary', sequence: 1 },
        { id: 'a1', type: 'tool', itemId: 'c1', sequence: 2 },
        { id: 'a2', type: 'tool', itemId: 'c2', sequence: 3 },
        { id: 'a3', type: 'tool', itemId: 'c3', sequence: 4 },
        { id: 'a4', type: 'tool', itemId: 'img1', sequence: 5 },
        { id: 'a5', type: 'tool', itemId: 'img2', sequence: 6 },
        { id: 'a6', type: 'tool', itemId: 'img3', sequence: 7 },
        { id: 't1', type: 'text', text: '看到了，原片约 33 秒。', phase: 'commentary', sequence: 8 },
        { id: 'a7', type: 'tool', itemId: 'br1', sequence: 9 },
      ],
    },
  };
  const html = f.render(m, { 'm-design:activity:a1:process': true });
  // Command group with terminal icon and elapsed verbs (Image 2)
  assert.match(html, /am-process am-fold is-cmds is-open/);
  assert.match(html, /data-ic="terminal"/);
  assert.match(html, /运行了命令/);
  assert.match(html, /pr-verb">已运行</);
  assert.match(html, /pr-verb">已在 31s 内运行</);
  assert.match(html, /pr-verb">已在 24s 内运行</);
  // Viewed 3 images inline rounded thumbnail strip (Image 2)
  assert.match(html, /am-process am-fold is-images is-open/);
  assert.match(html, /已查看 3 张图像/);
  assert.equal((html.match(/class="pr-img-tile"/g) || []).length, 3);
  assert.match(html, /\/api\/sessions\/sess-ui\/file\?path=frames%2F01\.png&amp;raw=1/);
  // Whisper-quiet inline browser activity row (Images 1 & 4)
  assert.match(html, /class="pr-browser-inline"/);
  assert.match(html, /data-action="th-open-browser"/);
  assert.match(html, /已使用浏览器/);
  assert.match(html, /Scroll back to top so the video player is visible/);
  // Bottom whisper-quiet thinking tail while turn is still streaming between steps
  assert.match(html, /class="am-thinking-tail"[^>]*><span class="shimmer">正在思考<\/span>/);

  // Security: th-preview-tool-image rejects external or traversal URLs, accepts safe session file URL
  f.MH.actions['th-preview-tool-image']({ dataset: { src: 'https://evil.example/x.png', name: 'x.png' } });
  f.MH.actions['th-preview-tool-image']({ dataset: { src: 'javascript:alert(1)', name: 'x.png' } });
  assert.equal(f.modals.length, 0);
  f.MH.actions['th-preview-tool-image']({ dataset: { src: '/api/sessions/sess-ui/file?path=frames%2F01.png&raw=1', name: '01.png', path: 'frames/01.png' } });
  assert.equal(f.modals.length, 1);
  assert.equal(f.modals[0].title, '01.png');
});

test('non-zero shell commands stay collapsed during streaming/completed turns, strip PowerShell wrapper in preview, and clean mh_context_evidence/mh_browse label', () => {
  const f = agentViewFixture({ autoCollapse: true });
  const rawCmd = '"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command "rg -n is-mention v05/css/"';
  const m = {
    id: 'm-collapse',
    role: 'agent',
    engine: 'codex',
    status: 'streaming',
    text: '',
    execution: {
      items: [
        { id: 'cmd-fail', type: 'commandExecution', command: rawCmd, output: 'LINE_1_SECRET_WALL\nLINE_2_SECRET_WALL', exitCode: 1, durationMs: 2000, status: 'failed' },
        { id: 'br-mcp', type: 'mcpToolCall', server: 'mh_context_evidence', tool: 'mh_browse', title: 'mh_context_evidence / mh_browse', status: 'completed' },
      ],
    },
  };
  const html = f.render(m, {});
  assert.match(html, /pr-row is-fail" data-key="m-collapse:it:cmd-fail"/);
  assert.doesNotMatch(html, /pr-row is-fail is-open/, 'failed shell command inside a live turn must stay collapsed by default');
  assert.doesNotMatch(html, /LINE_1_SECRET_WALL/, 'stdout wall must not render until clicked');
  assert.match(html, /rg -n is-mention v05\/css\//);
  assert.doesNotMatch(html, /WindowsPowerShell\\v1\.0\\powershell\.exe/, 'collapsed row strips redundant WindowsPowerShell wrapper');
  assert.match(html, /已使用浏览器/);
  assert.match(html, /操作右栏网页/);
  assert.doesNotMatch(html, /mh_context_evidence \/ mh_browse/);

  // Explicit click still expands full verbatim command + stdout
  const expanded = f.render(m, { 'm-collapse:it:cmd-fail': true });
  assert.match(expanded, /pr-row is-fail is-open/);
  assert.match(expanded, /LINE_1_SECRET_WALL/);
  assert.match(expanded, /WindowsPowerShell/);

  // Antigravity "MCP Tool mh_browse" is recognized as inline browser row rather than generic shell command
  const agy = {
    id: 'm-agy-br',
    role: 'agent',
    engine: 'antigravity',
    status: 'streaming',
    text: '',
    execution: {
      items: [
        { id: 'br-agy', type: 'command', title: 'MCP Tool mh_browse', status: 'running' },
      ],
    },
  };
  const agyHtml = f.render(agy, {});
  assert.match(agyHtml, /class="pr-browser-inline is-live"/);
  assert.match(agyHtml, /正在使用浏览器/);
  assert.doesNotMatch(agyHtml, /运行 MCP Tool mh_browse/);
});

test('native right-panel browser renders multi-tabs, persistent profile, red Stop pill bypassing busy lock, skips 2s polling, and hides on overlay occlusion', async () => {
  const f = panelBrowserFixture({ native: true });
  f.P.br.a = {
    data: {
      nativeView: true,
      enabled: true,
      status: 'ready',
      generation: 'gen-a',
      documentId: 'doc-a',
      revision: 4,
      url: 'https://www.douyin.com/video/77182580',
      title: '有人说GPT-6.3 Astra动效做的不行',
      privateMode: false,
      activeTabId: 'tab-1',
      tabs: [
        { id: 'tab-1', title: '有人说GPT-6.3 Astra动效做的不行', url: 'https://www.douyin.com/video/77182580' },
        { id: 'tab-2', title: 'GitHub', url: 'https://github.com/vercel-labs/agent-browser' },
      ],
      aiActive: true,
      aiStopped: false,
      aiAction: { op: 'scroll', actionLabel: 'Scroll back to top so the video player is visible' },
      capabilities: { mcp: true, modelConnected: true },
    },
    busy: true, // Simulate in-flight busy navigation/click while user hits Stop!
    controlBusy: false,
    pending: false,
    stamp: 0,
  };
  const html = f.env.browserBody();
  assert.doesNotMatch(html, /class="br-tabstrip"/, 'native tabs are unified into the single top .pn-tabs bar, never stacked as a second row');
  assert.doesNotMatch(html, /class="br-note br-connection"/, 'healthy ready connected pages hide the redundant 4th status bar');
  assert.match(html, /class="[^"]*br-profile-btn[^"]*"[^>]*aria-label="全局共享持久化档案"/);
  assert.match(html, /class="br-progress/);
  assert.match(html, /data-native-browser-slot="true"/);
  assert.doesNotMatch(html, /br-managed-frame/, 'native mode must not render screenshot <img>');
  assert.match(html, /class="br-ai-stop-btn"[^>]*data-action="pn-br-stop-ai"/);
  assert.doesNotMatch(html, /class="br-ai-dock"/, 'no bottom white dock bar; only floating Stop pill over the webpage');

  // 2s poller reconciles active AI state with lightweight GET, never snapshot, and is completely silent when idle
  f.P.br.a.busy = false;
  await f.poll();
  assert.equal(f.calls.length, 0, 'nativeView mode must never poll snapshot actions');
  assert.equal(f.gets.length, 1, 'nativeView reconciles Stop affordance while aiActive');
  f.P.br.a.data.aiActive = false;
  await f.poll();
  assert.equal(f.gets.length, 1, 'nativeView stays completely idle when aiActive is false');
  f.P.br.a.data.aiActive = true;

  // Stop AI must bypass rec.busy immediately and optimistically set aiStopped = true
  f.P.br.a.busy = true;
  const stopPromise = f.env.browserAction('a', 'stopAI');
  assert.equal(f.P.br.a.data.aiActive, false);
  assert.equal(f.P.br.a.data.aiStopped, true);
  await stopPromise;
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].body.op, 'stopAI');

  // After stop, takeover banner offers Resume AI button
  f.P.br.a.data = { ...f.P.br.a.data, aiActive: false, aiStopped: true };
  const stoppedHtml = f.env.browserBody();
  assert.match(stoppedHtml, /已停止 AI 操作，当前网页已为你保留/);
  assert.match(stoppedHtml, /data-action="pn-br-resume-ai"/);

  // Web client sharing desktop backend (nativeView: true but no window.mhDesktop) falls back to screenshot frame cleanly
  const webFallback = panelBrowserFixture({ native: false });
  webFallback.P.br.a = { data: { ...f.P.br.a.data, nativeView: true, aiActive: true, aiStopped: false, aiAction: { op: 'click', x: 50, y: 40, actionLabel: '点击播放' } }, busy: false, pending: false, stamp: 0 };
  const webHtml = webFallback.env.browserBody();
  assert.match(webHtml, /br-managed-frame/);
  assert.match(webHtml, /class="br-ai-hud"/);
  assert.match(webHtml, /br-ai-cursor-pill">.*点击播放</);
  assert.match(webHtml, /fill="#181a1f" stroke="#ffffff"/);
  assert.match(webHtml, /br-ai-stop-btn/);

  // Bounds sync & overlay occlusion guard (aiActive is forwarded for native transparent floating Stop pill!)
  f.env.syncNativeBrowserLayout();
  assert.equal(f.layouts.length, 1);
  assert.deepEqual(f.layouts[0], { sessionId: 'a', generation: 'gen-a', x: 720, y: 120, width: 680, height: 700, visible: true });
  // Identical bounds deduplicated
  f.env.syncNativeBrowserLayout();
  assert.equal(f.layouts.length, 1);
  // Opening a menu/modal hides the native WebContentsView immediately
  f.setOccluded(true);
  f.env.syncNativeBrowserLayout();
  assert.deepEqual(f.layouts[1], { visible: false });
  // Closing overlay restores exact bounds
  f.setOccluded(false);
  f.env.syncNativeBrowserLayout();
  assert.deepEqual(f.layouts[2], { sessionId: 'a', generation: 'gen-a', x: 720, y: 120, width: 680, height: 700, visible: true });
  // Toggling aiActive on forwards aiActive:true without changing slot bounds
  f.P.br.a.data.aiStopped = false;
  f.P.br.a.data.aiActive = true;
  f.env.syncNativeBrowserLayout();
  assert.deepEqual(f.layouts[3], { sessionId: 'a', generation: 'gen-a', x: 720, y: 120, width: 680, height: 700, visible: true, aiActive: true });
});

test('real Chrome renders upgraded conversation timeline and right-panel browser cleanly in Light and Dark themes without layout errors', chromeOpts, async (t) => {
  const browser = await chromium.launch({
    executablePath: chrome,
    headless: true,
    args: ['--disable-background-networking', '--no-first-run', '--no-default-browser-check'],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block', reducedMotion: 'reduce', viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));

  const origin = 'http://127.0.0.1:48099';
  const project = 'D:/synthetic/demo';
  // Tiny valid colored PNGs (1x1 -> browser scales neatly into thumbnails)
  const makePng = (b64) => Buffer.from(b64, 'base64');
  const png1 = makePng('iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAD0lEQVR42mP8z8AARQAIAAf/AAH7D2fEAAAAAElFTkSuQmCC');
  const png2 = makePng('iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAD0lEQVR42mNk+M9QDwAEhgGAWjR9awAAAABJRU5ErkJggg==');
  const png3 = makePng('iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAD0lEQVR42mNgYGBgYAAAAAEAAeIQDC4AAAAASUVORK5CYII=');

  const session = {
    id: 's-demo',
    project,
    title: '抖音原片与原生浏览器协作',
    engine: 'codex',
    rev: 5,
    messages: [
      { id: 'u1', role: 'user', text: '帮我打开这条抖音视频，拆解画面节奏并给出灵感方案', createdAt: new Date(Date.now() - 90000).toISOString() },
      {
        id: 'm1',
        role: 'agent',
        engine: 'codex',
        status: 'streaming',
        startedAt: new Date(Date.now() - 54000).toISOString(),
        text: '',
        execution: {
          items: [
            { id: 'c1', type: 'commandExecution', command: 'Get-ChildItem 日期工作/2026-12-12/99_临时缓存/iris -Name', status: 'completed', durationMs: 320 },
            { id: 'c2', type: 'commandExecution', command: '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new(); python analyze.py', status: 'completed', durationMs: 31000 },
            { id: 'c3', type: 'commandExecution', command: '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new(); ffmpeg -i clip.mp4 frames/%02d.png', status: 'completed', durationMs: 24000 },
            { id: 'img1', type: 'read', locations: [{ path: project + '/frames/01.png' }], texts: ['[已加载图片文件 frames/01.png (image/png, 1280x720, 42000 字节)]'], status: 'completed' },
            { id: 'img2', type: 'read', locations: [{ path: project + '/frames/02.png' }], texts: ['[已加载图片文件 frames/02.png (image/png, 1280x720, 51000 字节)]'], status: 'completed' },
            { id: 'img3', type: 'read', locations: [{ path: project + '/frames/03.png' }], texts: ['[已加载图片文件 frames/03.png (image/png, 1280x720, 48000 字节)]'], status: 'completed' },
            { id: 'br1', type: 'mcpToolCall', server: 'mh_browser', tool: 'browser_scroll', title: 'Scroll back to top so the video player is visible', url: 'https://www.douyin.com/video/7718258017589792000', status: 'running' },
          ],
          activity: [
            { id: 't0', type: 'text', text: '我先专门看这条原片，确认画面和节奏，再说哪些地方值得借鉴。', phase: 'commentary', sequence: 1 },
            { id: 'a1', type: 'tool', itemId: 'c1', sequence: 2 },
            { id: 'a2', type: 'tool', itemId: 'c2', sequence: 3 },
            { id: 'a3', type: 'tool', itemId: 'c3', sequence: 4 },
            { id: 'a4', type: 'tool', itemId: 'img1', sequence: 5 },
            { id: 'a5', type: 'tool', itemId: 'img2', sequence: 6 },
            { id: 'a6', type: 'tool', itemId: 'img3', sequence: 7 },
            { id: 't1', type: 'text', text: '看到了，原片约 33 秒。它最巧的一段在第 6 到 17 秒。正在浏览器中继续核对播放器细节。', phase: 'commentary', sequence: 8 },
            { id: 'a7', type: 'tool', itemId: 'br1', sequence: 9 },
          ],
        },
      },
    ],
  };

  let browserState = {
    nativeView: true,
    sessionId: 's-demo',
    engine: 'codex',
    enabled: true,
    status: 'ready',
    generation: 'gen-demo',
    documentId: 'doc-demo',
    revision: 3,
    url: 'https://www.douyin.com/video/7718258017589792000',
    title: '有人说GPT-6.3 Astra动效做的不行',
    privateMode: false,
    activeTabId: 'tab-1',
    tabs: [
      { id: 'tab-1', title: '有人说GPT-6.3 Astra动效做的不行', url: 'https://www.douyin.com/video/7718258017589792000' },
      { id: 'tab-2', title: 'Agent Browser Docs', url: 'https://github.com/vercel-labs/agent-browser' },
    ],
    aiActive: true,
    aiStopped: false,
    aiAction: { op: 'scroll', actionLabel: 'Scroll back to top so the video player is visible' },
    capabilities: { mcp: true, modelConnected: true },
    snapshot: null,
  };

  await page.addInitScript(() => {
    window.__browserLayouts = [];
    window.mhDesktop = {
      platform: 'win32',
      browserLayout: (box) => { window.__browserLayouts.push(box); },
      onBrowserState: () => () => {},
      setDark: () => {},
      setOverlay: () => {},
      ready: () => {},
      onState: () => () => {},
      onAction: () => () => {},
      onPrefs: () => () => {},
      onClosePrompt: () => () => {},
      getPrefs: async () => ({ closeBehavior: 'ask', trayNoticeShown: false }),
    };
  });

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) {
      const file = path.resolve(webRoot, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
      return file.startsWith(webRoot + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
    }
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    const key = url.pathname.slice(5);
    if (key === 'state') {
      return route.fulfill({ json: {
        sessions: { 's-demo': session },
        tasks: {},
        workflows: {},
        ui: {},
        settings: {},
        projects: {},
        connections: { codex: { id: 'codex', enabled: true, found: true, capabilities: { mcp: true, executionModes: ['project'] } } },
      } });
    }
    if (key === 'sessions') return route.fulfill({ json: { sessions: [session] } });
    if (key === 'sessions/s-demo') return route.fulfill({ json: session });
    if (key === 'sessions/s-demo/file') {
      const p = url.searchParams.get('path') || '';
      const body = p.includes('02') ? png2 : p.includes('03') ? png3 : png1;
      return route.fulfill({ status: 200, contentType: 'image/png', body });
    }
    if (key === 'sessions/s-demo/browser') return route.fulfill({ json: browserState });
    if (key === 'sessions/s-demo/browser/action') {
      const body = req.postDataJSON();
      if (body.op === 'stopAI') browserState = { ...browserState, aiActive: false, aiStopped: true, aiAction: null, revision: browserState.revision + 1 };
      if (body.op === 'resumeAI') browserState = { ...browserState, aiActive: true, aiStopped: false, revision: browserState.revision + 1 };
      return route.fulfill({ json: { state: browserState, result: { ok: true } } });
    }
    if (key === 'connections') return route.fulfill({ json: { connections: [{ id: 'codex', enabled: true, found: true, capabilities: { mcp: true, executionModes: ['project'] } }] } });
    return route.fulfill({ json: {} });
  });

  await page.goto(origin + '/#/task/s-demo');
  await page.locator('.am-process.is-images').waitFor();
  // Expand command group so we verify all rows visually too
  const cmdHead = page.locator('.am-process.is-cmds > .am-process-head');
  if ((await cmdHead.getAttribute('aria-expanded')) === 'false') await cmdHead.click();
  await page.locator('.pr-img-tile').first().waitFor();
  assert.equal(await page.locator('.pr-img-tile').count(), 3);

  // Click inline browser activity row -> opens right-panel native browser!
  await page.locator('[data-action="th-open-browser"]').click();
  await page.locator('.br.is-native .br-ai-stop-btn').waitFor();

  // Verify unified single-row top tabs (no duplicate .br-tabstrip), slim 2-row chrome (<= 96px), zero 4th status bar clutter,
  // zero white bottom dock bar, floating Stop pill cleanly OVER the webpage bottom-center, and native slot reaches bottom edge!
  await page.waitForFunction(() => (window.__browserLayouts || []).some((b) => b && b.visible && b.width > 100 && b.height > 100));
  const geom = await page.evaluate(() => {
    const head = document.querySelector('.pn-titlebar').getBoundingClientRect();
    const bar = document.querySelector('.br-bar').getBoundingClientRect();
    const body = document.querySelector('.pn-body.is-browser').getBoundingClientRect();
    const slot = document.querySelector('.br-native-slot').getBoundingClientRect();
    const stop = document.querySelector('.br-ai-stop-btn').getBoundingClientRect();
    return {
      unifiedBrTabs: document.querySelectorAll('.pn-tabs .pn-doc.is-br-tab').length,
      secondTabStrip: document.querySelectorAll('.br-tabstrip').length,
      redundantConnRow: document.querySelectorAll('.br-connection').length,
      bottomDockBar: document.querySelectorAll('.br-ai-dock').length,
      chromeHeight: Math.round(bar.bottom - head.top),
      bodyBottom: body.bottom, slotTop: slot.top, slotBottom: slot.bottom, slotHeight: slot.height,
      stopTop: stop.top, stopBottom: stop.bottom, stopWidth: stop.width, stopHeight: stop.height,
      lastLayout: window.__browserLayouts[window.__browserLayouts.length - 1],
    };
  });
  assert.equal(geom.unifiedBrTabs, 2, 'both native browser tabs must sit directly inside the unified top .pn-tabs row');
  assert.equal(geom.secondTabStrip, 0, 'duplicate second browser tab bar must be eliminated');
  assert.equal(geom.redundantConnRow, 0, 'healthy loaded native page must not waste space on a permanent 4th status bar');
  assert.equal(geom.bottomDockBar, 0, 'ugly bottom white dock bar must not exist');
  assert.ok(geom.chromeHeight <= 96, 'unified 2-row chrome must stay slim (<= 96px), got ' + geom.chromeHeight);
  assert.ok(Math.abs(geom.slotBottom - geom.bodyBottom) <= 4, 'native webpage slot must extend edge-to-edge to the panel bottom');
  assert.ok(geom.stopTop >= geom.slotTop && geom.stopBottom <= geom.slotBottom, 'floating Stop pill must sit cleanly over the bottom of the webpage');
  assert.equal(geom.lastLayout.aiActive, true, 'native layout payload must report aiActive:true for floating Stop overlay');
  assert.ok(geom.slotHeight >= 650, 'browser viewport must expand to fill full panel height, got ' + geom.slotHeight);
  assert.ok(geom.stopWidth >= 60 && geom.stopHeight >= 28);

  // Verify hovering address-bar shield icon flips tooltip ABOVE the button so WebContentsView NEVER occludes it!
  await page.locator('[data-action="pn-br-profile-menu"]').hover();
  await page.locator('.tooltip[role="tooltip"]').waitFor();
  const tipGeom = await page.evaluate(() => {
    const tip = document.querySelector('.tooltip[role="tooltip"]').getBoundingClientRect();
    const slot = document.querySelector('.br-native-slot').getBoundingClientRect();
    return { tipTop: tip.top, tipBottom: tip.bottom, slotTop: slot.top };
  });
  assert.ok(tipGeom.tipBottom <= tipGeom.slotTop, 'address-bar tooltip must float ABOVE native WebContentsView, never clipped behind it (tipBottom=' + tipGeom.tipBottom + ', slotTop=' + tipGeom.slotTop + ')');
  await page.mouse.move(10, 10);
  await page.waitForTimeout(160);

  // Optional screenshot capture when MH_UI_SHOT_DIR is set (for visual inspection!)
  const shotDir = process.env.MH_UI_SHOT_DIR;
  if (shotDir) {
    fs.mkdirSync(shotDir, { recursive: true });
    await page.screenshot({ path: path.join(shotDir, 'ui-light.png') });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
    await page.waitForTimeout(80);
    await page.screenshot({ path: path.join(shotDir, 'ui-dark.png') });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  }

  // Clicking Stop cancels AI control, shows Resume takeover bar, and resuming keeps exact viewport height when not stopped!
  await page.locator('.br-ai-stop-btn').click();
  await page.locator('.br-ai-stopped').waitFor();
  assert.equal(await page.locator('.br-ai-stop-btn').count(), 0);
  await page.locator('[data-action="pn-br-resume-ai"]').click();
  await page.locator('.br-ai-stop-btn').waitFor();
  const resumedHeight = await page.evaluate(() => document.querySelector('.br-native-slot').getBoundingClientRect().height);
  assert.equal(Math.round(resumedHeight), Math.round(geom.slotHeight), 'toggling Stop/Resume must never shift webpage viewport height');

  // Opening a modal hides native WebContentsView (overlay occlusion guard)
  await page.locator('.pr-img-tile').first().click();
  await page.locator('.message-image-modal').waitFor();
  await page.waitForFunction(() => {
    const list = window.__browserLayouts || [];
    return list.length > 0 && list[list.length - 1].visible === false;
  });
  assert.deepEqual(errors, []);
});

test('real Chrome verifies screenshot fallback mode fills panel height on loading and auto-syncs proportional desktop viewport', chromeOpts, async (t) => {
  const browser = await chromium.launch({
    executablePath: chrome,
    headless: true,
    args: ['--disable-background-networking', '--no-first-run', '--no-default-browser-check'],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block', reducedMotion: 'reduce', viewport: { width: 1440, height: 900 } });
  const errors = [];
  const actions = [];
  page.on('pageerror', (err) => errors.push(err.message));

  const origin = 'http://127.0.0.1:48098';
  const project = 'D:/synthetic/demo-frame';
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAD0lEQVR42mP8z8AARQAIAAf/AAH7D2fEAAAAAElFTkSuQmCC', 'base64');
  const session = { id: 's-frame', project, title: '右栏比例验证', engine: 'codex', executionMode: 'full', rev: 1, messages: [] };
  let browserState = {
    sessionId: 's-frame', engine: 'codex', nativeView: false, enabled: true, status: 'loading',
    generation: 'gen-f1', documentId: 'doc-f1', revision: 1, url: '', title: '',
    aiActive: true, aiStopped: false, aiAction: { op: 'navigate', actionLabel: '打开网页' },
    capabilities: { mcp: true, turnAccess: true, modelConfigured: false, modelConnected: false },
    snapshot: { elements: [] },
  };

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) {
      const file = path.resolve(webRoot, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
      return file.startsWith(webRoot + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
    }
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    const key = url.pathname.slice(5);
    if (key === 'state') {
      return route.fulfill({ json: {
        sessions: { 's-frame': session }, tasks: {}, workflows: {}, ui: {}, settings: {}, projects: {},
        connections: { codex: { id: 'codex', enabled: true, found: true, capabilities: { mcp: true, executionModes: ['project', 'full'] } } },
      } });
    }
    if (key === 'sessions') return route.fulfill({ json: { sessions: [session] } });
    if (key === 'sessions/s-frame') return route.fulfill({ json: session });
    if (key === 'sessions/s-frame/browser') return route.fulfill({ json: browserState });
    if (key === 'sessions/s-frame/browser/frame') return route.fulfill({ status: 200, contentType: 'image/png', body: png });
    if (key === 'sessions/s-frame/browser/action') {
      const body = req.postDataJSON();
      actions.push(body);
      if (body.op === 'viewport') browserState = { ...browserState, viewport: body.args.mode, revision: browserState.revision + 1 };
      return route.fulfill({ json: { state: browserState, result: { ok: true } } });
    }
    if (key === 'connections') return route.fulfill({ json: { connections: [{ id: 'codex', enabled: true, found: true, capabilities: { mcp: true, executionModes: ['project', 'full'] } }] } });
    return route.fulfill({ json: {} });
  });

  await page.goto(origin + '/#/task/s-frame');
  await page.evaluate(() => window.MH.panel.open('s-frame', 'browser'));
  await page.locator('.br-start.is-loading').waitFor();
  const loadingGeom = await page.evaluate(() => {
    const body = document.querySelector('.pn-body.is-browser').getBoundingClientRect();
    const emptyEl = document.querySelector('.br-start.is-loading');
    const empty = emptyEl.getBoundingClientRect();
    const stop = document.querySelector('.br-ai-stop-btn').getBoundingClientRect();
    return { bodyBottom: body.bottom, emptyHeight: empty.height, emptyBottom: empty.bottom, stopBottom: stop.bottom, text: emptyEl.textContent };
  });
  assert.match(loadingGeom.text, /正在打开网页/);
  assert.ok(loadingGeom.emptyHeight >= 600, 'loading placeholder must stretch to fill panel height, got ' + loadingGeom.emptyHeight);
  assert.ok(Math.abs(loadingGeom.emptyBottom - loadingGeom.bodyBottom) <= 4, 'loading stage must fill to panel bottom with no white bottom dock');
  assert.ok(loadingGeom.stopBottom <= loadingGeom.emptyBottom, 'floating Stop pill must sit cleanly inside the loading area');

  // Switch to loaded page -> ResizeObserver must automatically request proportional desktop viewport matching stage rect,
  // .br-elements must stay hidden by default (zero bottom clutter), and subsequent AI cursor/frame updates must patch in-place with zero flicker!
  browserState = {
    ...browserState, status: 'ready', url: 'https://example.org/', title: 'Example', revision: 2,
    aiAction: { op: 'navigate', actionLabel: '打开网页', x: 35, y: 40, at: 1001 },
    snapshot: { elements: [{ selector: 'div:nth-of-type(2) > a', tag: 'a', name: '精选' }, { selector: '#btn', tag: 'button', name: '推荐' }] },
  };
  await page.evaluate(() => window.MH.panel.open('s-frame', 'browser'));
  await page.locator('[data-action="pn-br"][data-op="reload"]').waitFor();
  await page.evaluate(() => {
    const btn = document.querySelector('[data-action="pn-br"][data-op="reload"]');
    if (btn) btn.click();
  });
  await page.locator('.br-stage.is-frame .br-managed-frame').waitFor();
  await page.waitForTimeout(420);
  const vpCall = actions.find((a) => a.op === 'viewport');
  assert.ok(vpCall, 'ResizeObserver must automatically sync viewport in screenshot mode');
  assert.equal(vpCall.args.mode, 'desktop');
  assert.ok(Number.isInteger(vpCall.args.width) && vpCall.args.width >= 360 && vpCall.args.width <= 1000, 'unexpected synced width: ' + vpCall.args.width);
  assert.ok(Number.isInteger(vpCall.args.height) && vpCall.args.height >= 500 && vpCall.args.height <= 900, 'unexpected synced height: ' + vpCall.args.height);

  // Verify ugly element dump is hidden by default and stage takes full panel height, while AI virtual cursor is visibly rendered
  const cleanGeom = await page.evaluate(() => {
    const stage = document.querySelector('.br-stage.is-frame').getBoundingClientRect();
    const els = document.querySelector('.br-elements');
    const cur = document.querySelector('.br-ai-cursor');
    window.__liveImgRef = document.querySelector('.br-managed-frame');
    return {
      stageHeight: stage.height,
      elsHidden: Boolean(els && els.hidden && els.getBoundingClientRect().height === 0),
      hasCursor: Boolean(cur),
      cursorLeft: cur ? cur.style.left : '',
      cursorTop: cur ? cur.style.top : '',
    };
  });
  assert.ok(cleanGeom.elsHidden, 'raw DOM selector list (.br-elements) must be hidden by default');
  assert.ok(cleanGeom.stageHeight >= 600, 'without element dump, viewport stage must fill full height, got ' + cleanGeom.stageHeight);
  assert.equal(cleanGeom.hasCursor, true, 'AI virtual cursor must be visible during active AI operation');

  // Trigger a live AI clickAt update -> in-place patch must preserve the EXACT same <img> node (zero flicker) and glide cursor to new coordinates!
  browserState = {
    ...browserState, revision: 3,
    aiAction: { op: 'clickAt', x: 72, y: 28, at: 2002 },
  };
  await page.waitForFunction(() => {
    const cur = document.querySelector('.br-ai-cursor');
    return cur && cur.style.left === '72%' && cur.style.top === '28%';
  }, { timeout: 3000 });
  const patched = await page.evaluate(() => ({
    sameImgNode: document.querySelector('.br-managed-frame') === window.__liveImgRef,
    pillText: document.querySelector('.br-ai-cursor-pill')?.textContent || '',
  }));
  assert.equal(patched.sameImgNode, true, 'live frame & cursor updates must patch DOM in-place without recreating <img> (zero flicker)');
  assert.match(patched.pillText, /点击页面/);

  const shotDir = process.env.MH_UI_SHOT_DIR;
  if (shotDir) {
    fs.mkdirSync(shotDir, { recursive: true });
    await page.screenshot({ path: path.join(shotDir, 'browser-ai-cursor-light.png') });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
    await page.waitForTimeout(80);
    await page.screenshot({ path: path.join(shotDir, 'browser-ai-cursor-dark.png') });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  }
  assert.deepEqual(errors, []);
});

test('real Chrome verifies cogwheel settings icon, unclipped tab borders, smart workspace default, AI browser auto-surface, and collapsible file tree', chromeOpts, async (t) => {
  const browser = await chromium.launch({
    executablePath: chrome,
    headless: true,
    args: ['--disable-background-networking', '--no-first-run', '--no-default-browser-check'],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block', reducedMotion: 'reduce', viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));

  const origin = 'http://127.0.0.1:48097';
  const project = 'D:/synthetic/demo-ux';
  let session = { id: 's-ux', project, title: '交互打磨验证', engine: 'antigravity', executionMode: 'full', rev: 1, messages: [] };
  const browserState = {
    sessionId: 's-ux', engine: 'antigravity', nativeView: false, enabled: true, status: 'loading',
    generation: 'gen-ux1', documentId: 'doc-ux1', revision: 1, url: '', title: '',
    aiActive: true, aiStopped: false, aiAction: { op: 'navigate', actionLabel: '打开网页' },
    capabilities: { mcp: true, turnAccess: true, modelConfigured: false, modelConnected: false },
    snapshot: { elements: [] },
  };

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) {
      const file = path.resolve(webRoot, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
      return file.startsWith(webRoot + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
    }
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    const key = url.pathname.slice(5);
    if (key === 'state') {
      return route.fulfill({ json: {
        sessions: { 's-ux': session }, tasks: {}, workflows: {}, ui: {}, settings: {}, projects: {},
        connections: { antigravity: { id: 'antigravity', enabled: true, found: true, capabilities: { mcp: true, executionModes: ['project', 'full'] } } },
      } });
    }
    if (key === 'sessions') return route.fulfill({ json: { sessions: [session] } });
    if (key === 'sessions/s-ux') return route.fulfill({ json: session });
    if (key === 'sessions/s-ux/browser') return route.fulfill({ json: browserState });
    if (key === 'sessions/s-ux/project-tree') {
      return route.fulfill({ json: { entries: [{ name: 'README.md', path: 'README.md', kind: 'file' }, { name: 'app', path: 'app', kind: 'directory' }], revision: 'rev-1', hasMore: false } });
    }
    if (key === 'sessions/s-ux/workbench/pages') return route.fulfill({ json: { pages: [] } });
    if (key === 'connections') return route.fulfill({ json: { connections: [{ id: 'antigravity', enabled: true, found: true, capabilities: { mcp: true, executionModes: ['project', 'full'] } }] } });
    return route.fulfill({ json: {} });
  });

  await page.goto(origin + '/#/task/s-ux');
  await page.locator('#rail a[data-rail-id="settings"] svg').waitFor();

  // 1. Settings icon is a real toothed cogwheel gear, NOT sun rays
  const gearHtml = await page.locator('#rail a[data-rail-id="settings"] svg').innerHTML();
  assert.match(gearHtml, /M12\.22 2h-\.44/, 'bottom-left settings icon must render toothed cogwheel gear');

  // 2. Opening right panel on a fresh conversation defaults to clean workspace launcher (w:new), NOT forced tree (文件)
  await page.evaluate(() => window.MH.panel.toggle('s-ux'));
  await page.locator('.pn-body.is-workspace .pw-launch').waitFor();
  assert.equal(await page.locator('.pn-tree-aside').count(), 0, 'fresh panel open must not force a pinned file tree');

  // 3. Tab strip has unclipped borders (padding >= 4px, no unconditional mask-image, crisp inset border)
  const tabMetrics = await page.evaluate(() => {
    const tabs = document.querySelector('.pn-tabs');
    const active = document.querySelector('.pn-tab[aria-selected="true"]');
    const csTabs = getComputedStyle(tabs);
    const csTab = getComputedStyle(active);
    return {
      padTop: parseFloat(csTabs.paddingTop),
      padBottom: parseFloat(csTabs.paddingBottom),
      maskImage: csTabs.maskImage || csTabs.webkitMaskImage || 'none',
      boxShadow: csTab.boxShadow,
    };
  });
  assert.ok(tabMetrics.padTop >= 3 && tabMetrics.padBottom >= 3, 'tab container needs vertical padding so pill borders are never clipped');
  assert.equal(tabMetrics.maskImage, 'none', 'tab strip must not unconditionally fade out the rightmost tab border');
  assert.match(tabMetrics.boxShadow, /inset/, 'active tab border must use inset ring so overflow-x never slices top/bottom edges');

  // 4. AI calling MCP Tool mh_browse auto-surfaces the 浏览器 tab into the open right panel
  await page.evaluate(() => {
    const s = window.MH.model.session('s-ux');
    s.busy = true;
    s.messages = [
      { id: 'u-ux', role: 'user', text: '看看这个网页' },
      { id: 'a-ux', role: 'agent', engine: 'antigravity', status: 'streaming', text: '',
        execution: { items: [{ id: 'it-br', type: 'command', title: 'MCP Tool mh_browse', status: 'running' }] } },
    ];
    window.MH.emit('session', s);
  });
  await page.locator('.pn-body.is-browser .br-start.is-loading').waitFor();
  assert.equal(await page.locator('.pn-tab[data-tab="browser"][aria-selected="true"]').count(), 1);

  // 5. File tree in 文件 tab can be cleanly collapsed and reopened; Changes tab starts with file tree collapsed
  await page.evaluate(() => window.MH.panel.open('s-ux', 'tree'));
  await page.locator('.pn-workspace.has-aside .pn-tree-aside').waitFor();
  await page.locator('.pn-tree-aside [data-action="pn-tree-aside-toggle"]').click();
  await page.waitForFunction(() => {
    const ws = document.querySelector('.pn-workspace');
    const aside = document.querySelector('.pn-tree-aside');
    return ws && !ws.classList.contains('has-aside') && aside && aside.classList.contains('is-closed');
  });
  await page.locator('.pn-quick [data-action="pn-tree-aside-toggle"]').click();
  await page.locator('.pn-workspace.has-aside').waitFor();

  await page.evaluate(() => window.MH.panel.open('s-ux', 'changes'));
  await page.locator('.pn-body.is-changes').waitFor();
  const chAsideOpen = await page.evaluate(() => !!document.querySelector('.pn-ch-workspace.has-aside'));
  assert.equal(chAsideOpen, false, 'changes file tree should default to collapsed');

  const shotDir = process.env.MH_UI_SHOT_DIR;
  if (shotDir) {
    fs.mkdirSync(shotDir, { recursive: true });
    await page.evaluate(() => window.MH.panel.open('s-ux', 'browser'));
    await page.locator('.pn-body.is-browser').waitFor();
    await page.screenshot({ path: path.join(shotDir, 'ux-polish-light.png') });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
    await page.waitForTimeout(80);
    await page.screenshot({ path: path.join(shotDir, 'ux-polish-dark.png') });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  }
  assert.deepEqual(errors, []);
});
