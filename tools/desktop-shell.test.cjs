'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const { browseFolder } = require('../app/lib/system-dialogs.js');
const { createAppUpdateTracker } = require('../app/lib/app-updater.js');
const { createAppServer } = require('../app/lib/http.js');
const { createRelay } = require('../app/lib/relay.js');

const ROOT = path.resolve(__dirname, '..');
const MAIN_ENTRY = path.join(ROOT, 'desktop', 'main.cjs');
const ICON_PATH = path.join(ROOT, 'desktop', 'icon.png');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-desktop-shell-test-'));
process.on('exit', () => fs.rmSync(tmpRoot, { recursive: true, force: true }));
let seq = 0;
function freshDir() {
  const dir = path.join(tmpRoot, `case-${++seq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
}
function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

function createMockElectronHarness(options = {}) {
  const dataRoot = options.dataRoot || freshDir();
  const appUrl = options.appUrl || 'http://127.0.0.1:18809/';
  const ipcHandlers = new Map();
  const ipcMain = Object.assign(new EventEmitter(), {
    handle(channel, fn) { ipcHandlers.set(channel, fn); },
    invoke(channel, event, ...args) {
      const fn = ipcHandlers.get(channel);
      if (!fn) throw new Error('missing handler ' + channel);
      return fn(event, ...args);
    },
  });

  const state = {
    quits: 0,
    exits: [],
    relaunches: 0,
    releasedLock: false,
    appUserModelId: null,
    windows: [],
    trays: [],
    dialogOpenCalls: [],
    dialogMsgCalls: [],
    externalOpens: [],
  };

  class MockWebContents extends EventEmitter {
    constructor() {
      super();
      this.sent = [];
      this.url = '';
      this.reloaded = 0;
      this.reloadedHard = 0;
      this.focused = false;
      this.invalidations = 0;
      this.cacheCleared = 0;
      this.destroyed = false;
      this.session = {
        clearCache: () => { this.cacheCleared++; return Promise.resolve(); },
        webRequest: { onHeadersReceived(filter, fn) { this.receive = fn; } },
        setPermissionCheckHandler(fn) { this.checkPermission = fn; },
        setPermissionRequestHandler(fn) { this.requestPermission = fn; },
      };
    }
    isDestroyed() { return this.destroyed; }
    getURL() { return this.url; }
    send(channel, payload) { this.sent.push({ channel, payload }); }
    setWindowOpenHandler(fn) { this._openHandler = fn; }
    reload() { this.reloaded++; }
    reloadIgnoringCache() { this.reloadedHard++; }
    getZoomLevel() { return 0; }
    setZoomLevel() {}
    invalidate() { this.invalidations++; }
    isFocused() { return this.focused; }
    isDevToolsFocused() { return this.devToolsFocused === true; }
    executeJavaScript() { return Promise.resolve(true); }
  }

  class MockBrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this.webContents = new MockWebContents();
      this.visible = Boolean(opts.show);
      this.focused = false;
      this.minimized = false;
      this.maximized = false;
      this.destroyed = false;
      this.loads = [];
      this.bounds = { x: opts.x || 100, y: opts.y || 80, width: opts.width || 1440, height: opts.height || 900 };
      state.windows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    removeMenu() {}
    show() { this.visible = true; }
    hide() { this.visible = false; }
    focus() { this.focused = true; }
    isFocused() { return this.focused; }
    isVisible() { return this.visible; }
    isEnabled() { return this.enabled !== false; }
    focusOnWebView() {
      this.focusCalls = (this.focusCalls || 0) + 1;
      this.webContents.focused = true;
    }
    isMinimized() { return this.minimized; }
    restore() { this.minimized = false; }
    isMaximized() { return this.maximized; }
    maximize() { this.maximized = true; }
    getBounds() { return { ...this.bounds }; }
    getNormalBounds() { return { ...this.bounds }; }
    setTitleBarOverlay(opts) {
      this.overlayCalls = this.overlayCalls || [];
      this.overlayCalls.push({ ...opts });
    }
    setBackgroundColor(c) {
      this.bgCalls = this.bgCalls || [];
      this.bgCalls.push(c);
    }
    setFullScreen(value) {
      this.fullScreenCalls = this.fullScreenCalls || [];
      this.fullScreenCalls.push(value);
      this.fullScreen = value;
    }
    isFullScreen() { return Boolean(this.fullScreen); }
    loadURL(url) {
      this.loads.push(url);
      this.webContents.url = url;
      if (options.failFirstLoad && this.loads.length === 1) {
        return Promise.reject(new Error('ERR_CONNECTION_REFUSED'));
      }
      return Promise.resolve();
    }
    close() {
      const ev = { prevented: false, preventDefault() { this.prevented = true; } };
      this.emit('close', ev);
      if (!ev.prevented) {
        this.destroyed = true;
        this.webContents.destroyed = true;
        this.emit('closed');
      }
      return ev;
    }
  }

  class MockTray extends EventEmitter {
    constructor(icon) {
      super();
      this.icon = icon;
      this.tooltip = '';
      this.menu = null;
      this.balloons = [];
      this.destroyed = false;
      state.trays.push(this);
    }
    setToolTip(t) { this.tooltip = t; }
    setContextMenu(m) { this.menu = m; }
    displayBalloon(b) { this.balloons.push(b); }
    destroy() { this.destroyed = true; }
  }

  const app = Object.assign(new EventEmitter(), {
    isPackaged: true,
    setPath(name, value) { if (name === 'userData') state.userDataDir = value; },
    getPath: () => dataRoot,
    setAppUserModelId(id) { state.appUserModelId = id; },
    requestSingleInstanceLock: () => options.ownsWindow !== false,
    releaseSingleInstanceLock() { state.releasedLock = true; },
    relaunch() { state.relaunches++; },
    whenReady: () => Promise.resolve(),
    quit() { state.quits++; app.emit('before-quit'); },
    exit(code) { state.exits.push(code); },
  });

  const Menu = { buildFromTemplate: (tpl) => ({ template: tpl }) };
  const nativeImage = {
    createFromPath: (p) => ({ path: p, isEmpty: () => !fs.existsSync(p), resize: (sz) => ({ path: p, resized: sz }) }),
    createEmpty: () => ({ empty: true }),
  };
  const dialog = {
    showOpenDialog: async (_win, opts) => {
      state.dialogOpenCalls.push(opts);
      return options.openDialogResult || { canceled: false, filePaths: ['D:\\Project\\Demo'] };
    },
    showMessageBox: async (_win, opts) => {
      state.dialogMsgCalls.push(opts);
      return options.msgBoxResult || { response: 0, checkboxChecked: false };
    },
  };
  const shell = { openExternal: (u) => state.externalOpens.push(u) };
  const nativeTheme = { shouldUseDarkColors: false };

  const native = { app, BrowserWindow: MockBrowserWindow, ipcMain, shell, nativeTheme, Tray: MockTray, Menu, dialog, nativeImage };
  if (options.browserHost) native.WebContentsView = class {};
  const argv = ['Huixin.exe', `--url=${appUrl}`, `--data-root=${dataRoot}`, ...(options.extraArgv || [])];
  vm.runInNewContext(fs.readFileSync(MAIN_ENTRY, 'utf8'), {
    require: (name) => name === './browser-host.cjs' ? { createBrowserHost: options.browserHost }
      : (name === 'electron' ? native : require(name)),
    process: { argv, platform: 'win32' },
    __dirname: path.dirname(MAIN_ENTRY),
    URL,
    setTimeout,
    clearTimeout,
    console,
  }, { filename: MAIN_ENTRY });

  return { app, ipcMain, state, dataRoot, nativeTheme };
}

test('desktop/icon.png and desktop/icon.ico are valid flagship app icons', () => {
  assert.equal(fs.existsSync(ICON_PATH), true);
  const buf = fs.readFileSync(ICON_PATH);
  assert.deepEqual(buf.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  assert.equal(buf.readUInt32BE(16), 256);
  assert.equal(buf.readUInt32BE(20), 256);

  const icoPath = path.join(ROOT, 'desktop', 'icon.ico');
  assert.equal(fs.existsSync(icoPath), true);
  const ico = fs.readFileSync(icoPath);
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1);
  const count = ico.readUInt16LE(4);
  assert.ok(count >= 5, 'ICO should contain multi-resolution frames');
});

test('system-dialogs browseFolder hides PowerShell window completely on Windows', async () => {
  const calls = [];
  const fakeSpawn = (exe, args, opts) => {
    calls.push({ exe, args, opts });
    const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
    setImmediate(() => {
      proc.stdout.emit('data', Buffer.from('\uFEFFD:\\Project\\PickedFolder\r\n', 'utf8'));
      proc.emit('exit', 0);
    });
    return proc;
  };
  const result = await browseFolder({ platform: 'win32', spawn: fakeSpawn, env: { SystemRoot: 'C:\\Windows' } });
  assert.deepEqual(result, { path: 'D:\\Project\\PickedFolder', error: null });
  assert.equal(calls.length, 1);
  assert.match(calls[0].exe, /WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
  assert.equal(calls[0].opts.windowsHide, true);
  assert.equal(calls[0].opts.shell, false);
  const wsIdx = calls[0].args.indexOf('-WindowStyle');
  assert.ok(wsIdx >= 0 && calls[0].args[wsIdx + 1] === 'Hidden');
});

test('desktop bootstrap keeps the supplied profile and only accepts the local app origin', async () => {
  const dataRoot = freshDir();
  const { state } = createMockElectronHarness({ dataRoot, appUrl: 'http://127.0.0.1:18809/#/plugins' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.userDataDir, path.join(dataRoot, 'desktop-profile'));
  assert.equal(state.appUserModelId, 'com.huixin.desktop');
  assert.equal(state.windows[0].loads[0], 'http://127.0.0.1:18809/#/plugins');
  for (const appUrl of ['https://example.org/', 'http://127.0.0.1:0/', 'http://foo@127.0.0.1/', 'http://127.0.0.1/api/files/1']) {
    assert.throws(() => createMockElectronHarness({ dataRoot, appUrl }), /LOOPBACK_ORIGIN_REQUIRED/);
  }
});

test('desktop HTML fullscreen requires the app window and same-origin main frame in both permission handlers', async () => {
  const origin = 'http://127.0.0.1:18809';
  const { state } = createMockElectronHarness({ appUrl: origin + '/#/thread' });
  await new Promise(resolve => setImmediate(resolve));
  const wc = state.windows[0].webContents;
  const { checkPermission, requestPermission } = wc.session;
  const details = { requestingUrl: wc.getURL(), securityOrigin: origin, isMainFrame: true };
  function verify(sender, requestOrigin, info, allowed, permission = 'fullscreen') {
    const replies = [];
    requestPermission(sender, permission, granted => replies.push(granted), info);
    assert.deepEqual(replies, [allowed], permission + ' request should reply exactly once');
    assert.equal(checkPermission(sender, permission, requestOrigin, info), allowed, permission + ' check');
  }

  verify(wc, origin, details, true);
  assert.equal(checkPermission(wc, 'fullscreen', origin, {}), true);
  verify(wc, origin, { ...details, isMainFrame: false }, false);
  verify(null, origin, details, false);
  verify({ getURL: () => wc.getURL() }, origin, details, false);
  for (const foreign of ['http://127.0.0.1:18810', 'https://example.org']) {
    assert.equal(checkPermission(wc, 'fullscreen', foreign, details), false);
    for (const key of ['requestingUrl', 'securityOrigin', 'embeddingOrigin', 'requestingOrigin']) {
      verify(wc, origin, { ...details, [key]: foreign }, false);
    }
  }

  verify(wc, origin, details, false, 'pointerLock');
  verify(wc, origin, details, false, 'automatic-fullscreen');
  verify(wc, origin, details, true, 'notifications');
  for (const mediaType of ['audio', 'video']) {
    verify(wc, origin, { ...details, mediaType, mediaTypes: [mediaType] }, mediaType === 'audio', 'media');
  }
  wc.url = 'data:text/html,reconnecting';
  verify(wc, origin, details, false);
  wc.url = origin + '/';
  wc.destroyed = true;
  verify(wc, origin, details, false);
});

test('desktop HTML fullscreen policy is limited to same-origin subframes and preserves other headers', async () => {
  const { state } = createMockElectronHarness();
  await new Promise(resolve => setImmediate(resolve));
  const wc = state.windows[0].webContents;
  wc.id = 11;
  const headers = { 'permissions-policy': ['camera=()'], 'X-Frame-Options': ['SAMEORIGIN'] };
  function receive(patch = {}) {
    const replies = [];
    wc.session.webRequest.receive({
      webContentsId: wc.id, resourceType: 'subFrame', url: wc.url,
      responseHeaders: headers, ...patch,
    }, result => replies.push(result));
    assert.equal(replies.length, 1);
    return JSON.parse(JSON.stringify(replies[0]));
  }
  assert.deepEqual(receive().responseHeaders, { ...headers, 'permissions-policy': ['camera=()', 'fullscreen=()'] });
  assert.deepEqual(headers['permissions-policy'], ['camera=()']);
  for (const patch of [{ webContentsId: 22 }, { webContentsId: undefined }, { url: 'http://127.0.0.1:18810/' },
    { resourceType: 'mainFrame' }, { resourceType: 'media' }]) {
    assert.deepEqual(receive(patch), {});
  }
});

test('desktop main exposes native pick-folder dialog and rejects foreign senders', async () => {
  const { ipcMain, state } = createMockElectronHarness({
    openDialogResult: { canceled: false, filePaths: ['D:\\Project\\NativePicked'] },
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(state.windows.length, 1);
  const win = state.windows[0];
  assert.equal(state.appUserModelId, 'com.huixin.desktop');

  const ok = await ipcMain.invoke('mh-desktop:pick-folder', { sender: win.webContents }, { title: '选择测试目录' });
  assert.deepEqual({ ...ok }, { path: 'D:\\Project\\NativePicked', error: null });
  assert.equal(state.dialogOpenCalls.length, 1);
  assert.deepEqual(Array.from(state.dialogOpenCalls[0].properties), ['openDirectory']);

  const denied = await ipcMain.invoke('mh-desktop:pick-folder', { sender: {} }, {});
  assert.deepEqual({ ...denied }, { path: null, error: 'forbidden' });
});

test('desktop browser accepts layout only from the app frame, keeps guest focus and hides on navigation', async () => {
  const layouts = [];
  let notify, disposed = 0;
  const { app, ipcMain, state } = createMockElectronHarness({
    browserHost(opts) {
      notify = opts.notify;
      return { layout: box => layouts.push(box), isFocused: () => true, dispose() { disposed++; } };
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  const win = state.windows[0], wc = win.webContents;
  wc.mainFrame = { url: wc.url + '#/thread' };
  const box = { visible: true };
  const layout = (sender, senderFrame) => ipcMain.emit('mh-desktop:browser-layout', { sender, senderFrame }, box);
  layout(wc, { url: wc.url });
  layout({}, wc.mainFrame);
  wc.mainFrame.url = wc.url + 'api/files/example';
  layout(wc, wc.mainFrame);
  notify({ sessionId: 'ignored' });
  assert.equal(wc.sent.some(x => x.channel === 'mh-desktop:browser-state'), false);
  wc.mainFrame.url = wc.url;
  layout(wc, wc.mainFrame);
  notify({ sessionId: 'current' });
  assert.deepEqual(layouts, [box]);
  assert.equal(wc.sent.at(-1).payload.sessionId, 'current');
  win.focused = true;
  win.emit('focus');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(win.focusCalls, undefined);
  wc.emit('did-start-navigation', {}, wc.url, false, true);
  assert.equal(layouts.at(-1).visible, false);
  app.quit();
  win.emit('closed');
  assert.equal(disposed, 1);
});

test('desktop relaunch releases its browser host before the next instance can register', async () => {
  let complete;
  const { state, ipcMain } = createMockElectronHarness({
    browserHost: () => ({ dispose: () => new Promise(resolve => { complete = resolve; }) }),
  });
  await new Promise(resolve => setImmediate(resolve));
  ipcMain.emit('mh-desktop:relaunch', { sender: state.windows[0].webContents });
  assert.equal(state.releasedLock, false);
  assert.equal(state.relaunches, 0);
  complete();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.releasedLock, true);
  assert.equal(state.relaunches, 1);
  assert.deepEqual(state.exits, [0]);
});

test('desktop main falls back to native close dialog when renderer is not ready', async () => {
  const { state, dataRoot } = createMockElectronHarness({
    msgBoxResult: { response: 0, checkboxChecked: true },
  });
  await new Promise((r) => setImmediate(r));
  const win = state.windows[0];
  const ev = win.close();
  assert.equal(ev.prevented, true);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(state.dialogMsgCalls.length, 1);
  assert.equal(win.visible, false);
  const saved = JSON.parse(fs.readFileSync(path.join(dataRoot, 'desktop-profile', 'desktop-prefs.json'), 'utf8'));
  assert.equal(saved.closeBehavior, 'tray');
});

test('reactivation repaints once and repairs only a lost foreground WebView focus', async () => {
  const { state } = createMockElectronHarness();
  await new Promise(resolve => setImmediate(resolve));
  const win = state.windows[0], wc = win.webContents;
  const settle = () => new Promise(resolve => setTimeout(resolve, 40));
  win.focused = true;
  win.emit('restore');
  win.emit('show');
  win.emit('focus');
  await settle();
  assert.equal(wc.invalidations, 1);
  assert.equal(win.focusCalls, 1);
  win.emit('focus');
  await settle();
  assert.equal(win.focusCalls, 1);
  wc.focused = false;
  for (const [target, key, value] of [
    [win, 'visible', false], [win, 'minimized', true], [win, 'enabled', false],
    [win, 'focused', false], [wc, 'devToolsFocused', true], [wc, 'destroyed', true],
  ]) {
    const previous = target[key];
    win.emit('focus');
    target[key] = value;
    await settle();
    assert.equal(win.focusCalls, 1, key);
    target[key] = previous;
  }
  assert.equal(wc.reloadedHard + wc.reloaded, 0);
  assert.equal(win.loads.length, 1);
});

test('desktop tray, close confirmation, remember preference, restore and clean quit work end-to-end', async () => {
  const shutdownCalls = [];
  const backend = http.createServer((req, res) => {
    if (req.url === '/api/app/shutdown' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        shutdownCalls.push({ origin: req.headers.origin, body: JSON.parse(body || '{}') });
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, shuttingDown: true }));
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await listen(backend);
  const port = backend.address().port;
  const appUrl = `http://127.0.0.1:${port}/`;

  try {
    const { ipcMain, state, dataRoot } = createMockElectronHarness({ appUrl });
    await new Promise((r) => setImmediate(r));
    const win = state.windows[0];
    const tray = state.trays[0];
    assert.ok(tray, 'tray should be created');
    assert.ok(tray.menu && Array.isArray(tray.menu.template));
    assert.equal(tray.menu.template[0].label, '打开彗心主窗口');

    // Mark renderer ready and update live tray status
    ipcMain.emit('mh-desktop:ready', { sender: win.webContents });
    ipcMain.emit('mh-desktop:tray-status', { sender: win.webContents }, { running: 2, waiting: 1 });
    assert.equal(tray.tooltip, '彗心 · 2 个任务运行中 · 1 项待处理');

    // Close window -> prevented and prompts renderer
    const closeEv1 = win.close();
    assert.equal(closeEv1.prevented, true);
    assert.equal(win.webContents.sent.some((m) => m.channel === 'mh-desktop:close-prompt'), true);
    ipcMain.emit('mh-desktop:close-prompt-ack', { sender: win.webContents });

    // User picks "后台运行" + "记住我的选择"
    ipcMain.emit('mh-desktop:close-prompt-reply', { sender: win.webContents }, { action: 'tray', remember: true });
    assert.equal(win.visible, false);
    assert.equal(tray.balloons.length, 1);

    const saved = JSON.parse(fs.readFileSync(path.join(dataRoot, 'desktop-profile', 'desktop-prefs.json'), 'utf8'));
    assert.equal(saved.closeBehavior, 'tray');
    assert.equal(saved.trayNoticeShown, true);

    // Tray click restores window
    tray.emit('click');
    assert.equal(win.visible, true);
    assert.equal(win.focused, true);

    // Next close hides immediately without re-prompting or repeating first-time balloon
    const sentBefore = win.webContents.sent.length;
    const closeEv2 = win.close();
    assert.equal(closeEv2.prevented, true);
    assert.equal(win.visible, false);
    assert.equal(tray.balloons.length, 1);
    assert.equal(win.webContents.sent.slice(sentBefore).some((m) => m.channel === 'mh-desktop:close-prompt'), false);

    // Quitting the packaged UI asks the backend to exit only when idle.
    const quitItem = tray.menu.template.find((it) => it.label === '退出桌面端');
    assert.ok(quitItem);
    quitItem.click();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(shutdownCalls.length, 1);
    assert.equal(shutdownCalls[0].origin, `http://127.0.0.1:${port}`);
    assert.equal(shutdownCalls[0].body.force, false);
    assert.equal(tray.destroyed, true);
    assert.equal(state.quits, 1);
  } finally {
    await closeServer(backend);
  }
});

test('desktop main auto-recovers from did-fail-load when backend returns healthy', async () => {
  let healthy = false;
  const backend = http.createServer((req, res) => {
    if (req.url === '/api/health') {
      res.writeHead(healthy ? 200 : 503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: healthy }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><body><div id="app"></div></body></html>');
  });
  await listen(backend);
  const appUrl = `http://127.0.0.1:${backend.address().port}/`;

  try {
    const { state } = createMockElectronHarness({ appUrl });
    await new Promise((r) => setImmediate(r));
    const win = state.windows[0];
    assert.equal(win.loads.length, 1);

    // Simulate reload failing while backend is restarting
    win.webContents.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', appUrl, true);
    assert.equal(win.loads.length, 2);
    assert.ok(win.loads[1].startsWith('data:text/html;charset=utf-8,'));
    assert.match(decodeURIComponent(win.loads[1]), /正在重新连接本机彗心服务/);

    // Backend becomes healthy -> watchdog automatically clears cache & reloads appUrl
    healthy = true;
    await new Promise((r) => setTimeout(r, 650));
    assert.equal(win.loads.length, 3);
    assert.equal(win.loads[2], appUrl);
    assert.ok(win.webContents.cacheCleared >= 1);

    // Clean up timers
    const quitItem = state.trays[0].menu.template.find((it) => it.label === '退出桌面端');
    quitItem.click();
    await new Promise((r) => setTimeout(r, 40));
  } finally {
    await closeServer(backend);
  }
});

test('POST /api/app/shutdown enforces same-origin, 409 on running tasks, and triggers onShutdown when safe', async () => {
  const relay = createRelay({ dataDir: freshDir(), noModelCalls: true });
  let busy = [{ taskId: 't1', sessionId: 's1', engine: 'codex' }];
  relay.runningTasks = () => busy;
  let shutdownTriggered = [];
  const updater = createAppUpdateTracker({
    workspaceRoot: freshDir(),
    watch: false,
    onShutdown: (params) => shutdownTriggered.push(params),
  });
  const server = createAppServer({ relay, publicDir: path.join(ROOT, 'v05'), port: 0, noModelCalls: true, appUpdater: updater });
  await listen(server);
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  try {
    // Missing Origin -> 403
    const r403 = await fetch(`${origin}/api/app/shutdown`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(r403.status, 403);

    // Busy tasks without force -> 409
    const r409 = await fetch(`${origin}/api/app/shutdown`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ force: false }) });
    assert.equal(r409.status, 409);
    assert.equal(shutdownTriggered.length, 0);

    // Idle -> 202 and calls onShutdown
    busy = [];
    const r202 = await fetch(`${origin}/api/app/shutdown`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ force: false }) });
    assert.equal(r202.status, 202);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(shutdownTriggered.length, 1);
    assert.equal(shutdownTriggered[0].force, false);
  } finally {
    updater.close();
    await closeServer(server);
    await relay.close({ discardWrites: true });
  }
});

test('v05/js/app.js retries transient boot errors automatically and notifies desktop ready', async () => {
  const appSrc = fs.readFileSync(path.join(ROOT, 'v05', 'js', 'app.js'), 'utf8');
  let bootAttempts = 0;
  let desktopReadyCalls = 0;
  let routed = 0;
  const classes = new Set();
  const bootEl = { innerHTML: '' };
  const appEl = { classList: { add: (c) => classes.add(c), contains: (c) => classes.has(c) } };
  const fakeDoc = {
    readyState: 'complete',
    getElementById: (id) => (id === 'boot' ? bootEl : id === 'app' ? appEl : null),
    addEventListener() {},
  };
  const fakeWindow = {
    mhDesktop: { ready: () => { desktopReadyCalls++; } },
    MH: {
      state: { theme: 'light', tabs: [] },
      save() {},
      applyTheme() {},
      applySidebar() {},
      renderRail() {},
      renderChromeRight() {},
      tabs: { mount() {}, render() {}, load() {} },
      route: () => { routed++; },
      on() {},
      emit() {},
      esc: (s) => String(s || ''),
      icon: () => '',
      model: {
        settings: { theme: 'light' },
        tasks: [],
        boot: async () => {
          bootAttempts++;
          if (bootAttempts < 3) throw new TypeError('Failed to fetch');
        },
      },
    },
  };
  vm.runInNewContext(appSrc, {
    window: fakeWindow,
    document: fakeDoc,
    location: { hash: '#/home' },
    setTimeout: (fn) => setTimeout(fn, 5),
    clearTimeout,
    fetch: async () => ({ ok: true, json: async () => ({ ok: true }) }),
  }, { filename: 'v05/js/app.js' });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(bootAttempts, 3);
  assert.equal(routed, 1);
  assert.equal(classes.has('is-ready'), true);
  assert.equal(desktopReadyCalls, 1);
});

test('desktop HTML fullscreen defers caption repaint, preserves normal bounds and restores the latest overlay on exit', async (t) => {
  const { app, ipcMain, state } = createMockElectronHarness();
  t.after(() => app.quit());
  await new Promise(resolve => setImmediate(resolve));
  const win = state.windows[0], wc = win.webContents;
  const overlay = payload => ipcMain.emit('mh-desktop:overlay', { sender: wc }, payload);
  const prefs = () => JSON.parse(fs.readFileSync(path.join(state.userDataDir, 'desktop-prefs.json'), 'utf8'));
  const normal = { ...win.bounds, maximized: false };
  await ipcMain.invoke('mh-desktop:set-prefs', { sender: wc }, { bounds: normal });
  const dark = { color: '#101112', symbolColor: '#dedfe3', height: 40 };
  const temporary = { color: '#141516', symbolColor: '#ffffff', height: 44 };

  wc.emit('enter-html-full-screen');
  const atEntry = win.overlayCalls?.length || 0;
  win.bounds = { x: 0, y: 0, width: 1920, height: 1080 };
  win.emit('resize');
  win.emit('restore');
  win.emit('show');
  overlay({ ...dark, dark: true, themePref: 'dark' });
  overlay({ ...temporary, transient: true });
  ipcMain.emit('mh-desktop:cmd', { sender: wc }, 'hideToTray');
  assert.equal(win.overlayCalls?.length || 0, atEntry);
  assert.deepEqual(prefs().bounds, normal);
  assert.equal(prefs().overlay.color, dark.color);

  win.bounds = { ...normal };
  wc.emit('leave-html-full-screen');
  assert.deepEqual(win.overlayCalls.at(-2), { ...temporary, height: temporary.height - 1 });
  assert.deepEqual(win.overlayCalls.at(-1), temporary);
  assert.equal(win.bgCalls.at(-1), dark.color);
  assert.deepEqual(win.fullScreenCalls || [], [], 'HTML fullscreen must not toggle native window fullscreen');
  overlay({ ...dark, dark: true, themePref: 'dark' });
  assert.deepEqual(win.overlayCalls.at(-1), dark);
});

test('desktop HTML fullscreen leaves native F11 independent and recovers overlays after a missing exit event', async (t) => {
  const { app, ipcMain, state } = createMockElectronHarness();
  t.after(() => app.quit());
  await new Promise(resolve => setImmediate(resolve));
  const win = state.windows[0], wc = win.webContents;
  const toggle = () => ipcMain.emit('mh-desktop:cmd', { sender: wc }, 'fullscreen');
  toggle();
  wc.emit('enter-html-full-screen');
  wc.emit('leave-html-full-screen');
  assert.deepEqual(win.fullScreenCalls, [true]);
  toggle();
  assert.deepEqual(win.fullScreenCalls, [true, false]);

  wc.emit('enter-html-full-screen');
  const before = win.overlayCalls?.length || 0;
  wc.emit('did-start-navigation', {}, wc.url, true, true);
  wc.emit('did-start-navigation', {}, wc.url, false, false);
  win.emit('show');
  assert.equal(win.overlayCalls?.length || 0, before, 'in-place and subframe navigation must not end fullscreen');
  wc.emit('did-start-navigation', {}, wc.url, false, true);
  wc.emit('did-finish-load');
  assert.ok(win.overlayCalls.length > before);
  assert.deepEqual(win.overlayCalls.at(-1), { ...win.opts.titleBarOverlay });

  wc.emit('enter-html-full-screen');
  const beforeCrash = win.overlayCalls.length;
  wc.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.match(wc.url, /^data:text\/html/);
  win.emit('show');
  assert.ok(win.overlayCalls.length > beforeCrash, 'recovery must not leave caption updates suspended');
});

test('desktop main syncs exact titleBarOverlay color, height, nativeTheme, and persists across restarts', async () => {
  const dataRoot = freshDir();
  const h1 = createMockElectronHarness({ dataRoot });
  await new Promise((r) => setImmediate(r));
  const win1 = h1.state.windows[0];
  assert.equal(win1.opts.titleBarOverlay.height, 44);
  assert.equal(win1.opts.titleBarOverlay.color, '#dedfe3');

  // Rich payload from dark Cupertino chrome bar updates overlay, forces Win32 repaint cycle, sets nativeTheme, and persists
  h1.ipcMain.emit('mh-desktop:overlay', { sender: win1.webContents }, {
    dark: true,
    themePref: 'dark',
    color: '#0b0b0d',
    symbolColor: '#e4e4e8',
    height: 44,
  });
  assert.equal(h1.nativeTheme.themeSource, 'dark');
  assert.ok(win1.overlayCalls.length >= 2);
  assert.deepEqual(win1.overlayCalls[win1.overlayCalls.length - 2], { color: '#0b0b0d', symbolColor: '#e4e4e8', height: 43 });
  assert.deepEqual(win1.overlayCalls[win1.overlayCalls.length - 1], { color: '#0b0b0d', symbolColor: '#e4e4e8', height: 44 });
  assert.equal(win1.bgCalls[win1.bgCalls.length - 1], '#0b0b0d');

  // Re-applies overlay on maximize/unmaximize/show
  const beforeMax = win1.overlayCalls.length;
  win1.emit('maximize');
  assert.equal(win1.overlayCalls.length, beforeMax + 1);
  assert.deepEqual(win1.overlayCalls[win1.overlayCalls.length - 1], { color: '#0b0b0d', symbolColor: '#e4e4e8', height: 44 });

  // Rejects invalid CSS colors & out-of-range heights safely
  h1.ipcMain.emit('mh-desktop:overlay', { sender: win1.webContents }, {
    dark: false,
    themePref: 'system',
    color: 'javascript:alert(1)',
    symbolColor: 'red',
    height: 999,
  });
  assert.equal(h1.nativeTheme.themeSource, 'system');
  assert.deepEqual(win1.overlayCalls[win1.overlayCalls.length - 1], { color: '#dedfe3', symbolColor: '#1c1d20', height: 44 });

  // Switch back to dark Editorial (#0d0c0b, compact 40px) and verify next launch restores it immediately
  h1.ipcMain.emit('mh-desktop:overlay', { sender: win1.webContents }, {
    dark: true,
    themePref: 'dark',
    color: '#0d0c0b',
    symbolColor: '#e4e4e8',
    height: 40,
  });
  const h2 = createMockElectronHarness({ dataRoot });
  await new Promise((r) => setImmediate(r));
  const win2 = h2.state.windows[0];
  assert.deepEqual({ ...win2.opts.titleBarOverlay }, { color: '#0d0c0b', symbolColor: '#e4e4e8', height: 40 });
  assert.equal(win2.opts.backgroundColor, '#0d0c0b');
  assert.equal(h2.nativeTheme.themeSource, 'dark');
});

test('desktop main transient dark overlay repaints WCO without mutating nativeTheme or persisted light prefs', async () => {
  const dataRoot = freshDir();
  const h1 = createMockElectronHarness({ dataRoot });
  await new Promise((r) => setImmediate(r));
  const win1 = h1.state.windows[0];

  // Set user app theme to Light
  h1.ipcMain.emit('mh-desktop:overlay', { sender: win1.webContents }, {
    dark: false,
    themePref: 'light',
    color: '#dedfe3',
    symbolColor: '#1c1d20',
    height: 44,
  });
  assert.equal(h1.nativeTheme.themeSource, 'light');

  // Opening dark image annotator sends transient dark overlay
  h1.ipcMain.emit('mh-desktop:overlay', { sender: win1.webContents }, {
    transient: true,
    dark: true,
    color: '#111217',
    symbolColor: '#e4e4e8',
    height: 44,
  });
  assert.equal(h1.nativeTheme.themeSource, 'light', 'transient overlay must not flip OS nativeTheme');
  assert.deepEqual(win1.overlayCalls[win1.overlayCalls.length - 1], { color: '#111217', symbolColor: '#e4e4e8', height: 44 });
  assert.equal(win1.bgCalls[win1.bgCalls.length - 1], '#dedfe3', 'window background stays on real app theme');

  // Re-show while transient overlay is active preserves dark WCO
  win1.emit('show');
  assert.deepEqual(win1.overlayCalls[win1.overlayCalls.length - 1], { color: '#111217', symbolColor: '#e4e4e8', height: 44 });

  // Closing annotator sends normal Light overlay -> restores light WCO immediately
  h1.ipcMain.emit('mh-desktop:overlay', { sender: win1.webContents }, {
    dark: false,
    themePref: 'light',
    color: '#dedfe3',
    symbolColor: '#1c1d20',
    height: 44,
  });
  assert.deepEqual(win1.overlayCalls[win1.overlayCalls.length - 1], { color: '#dedfe3', symbolColor: '#1c1d20', height: 44 });

  // Restarting app while transient was previously used still launches with persisted Light prefs
  const h2 = createMockElectronHarness({ dataRoot });
  await new Promise((r) => setImmediate(r));
  const win2 = h2.state.windows[0];
  assert.deepEqual({ ...win2.opts.titleBarOverlay }, { color: '#dedfe3', symbolColor: '#1c1d20', height: 44 });
  assert.equal(h2.nativeTheme.themeSource, 'light');
});
