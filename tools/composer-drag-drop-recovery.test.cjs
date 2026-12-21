'use strict';
// Verification for:
// 1. Full-pane drag-and-drop recognition zone across Thread (#/task/:id) & Home (#/home) views
// 2. Reliable dropped/pasted file capture & recovery (Electron webUtils/main-process disk retry,
//    browser FileSystemFileEntry fresh-snapshot retry, directory drop -> local folder chip,
//    and clean Chinese error reporting without raw NotFoundError or double punctuation)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { chromium } = require('./node_modules/playwright-core');

const ROOT = path.resolve(__dirname, '..');
const WEB = path.join(ROOT, 'v05');
const MAIN_ENTRY = path.join(ROOT, 'desktop', 'main.cjs');
const PRELOAD_ENTRY = path.join(ROOT, 'desktop', 'preload.cjs');

const CHROME = [
  process.env.MH_CHROME_PATH,
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => p && fs.existsSync(p));
const browserOpts = { timeout: 60000, skip: !CHROME && 'Chrome unavailable' };

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAGXRFWHRTb2Z0d2FyZQBBZG9iZSBJbWFnZVJlYWR5ccllPAAAABhJREFUeNpi+M/AQATg+E80YGCgHAAEGAA7pQER/n53aQAAAABJRU5ErkJggg==',
  'base64'
);
const TINY_JPG = Buffer.concat([
  Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]),
  Buffer.from([0xFF, 0xD9]),
]);

test('preload exposes readDroppedFile only on loopback app pages and never passes forged paths without webUtils', async () => {
  const src = fs.readFileSync(PRELOAD_ENTRY, 'utf8');
  const invoked = [];
  const ipcRenderer = Object.assign(new EventEmitter(), {
    send() {},
    invoke(ch, payload) { invoked.push({ ch, payload }); return Promise.resolve({ ok: true, kind: 'file' }); },
  });
  function load(url, isMainFrame, pathMap) {
    let exposed;
    const contextBridge = { exposeInMainWorld(_n, v) { exposed = v; } };
    const webUtils = { getPathForFile: (f) => pathMap.get(f) || '' };
    vm.runInNewContext(src, {
      require: () => ({ contextBridge, ipcRenderer, webUtils }),
      location: new URL(url),
      process: { isMainFrame, platform: 'win32' },
    });
    return exposed;
  }

  const map = new WeakMap();
  assert.equal(load('https://example.org/', true, map).readDroppedFile, undefined);
  assert.equal(load('http://127.0.0.1:8809/other', true, map).readDroppedFile, undefined);

  const mainApi = load('http://127.0.0.1:8809/#/task/s1', true, map);
  const iframeApi = load('http://127.0.0.1:8809/?embed=1#/task/s2', false, map);
  assert.equal(typeof mainApi.readDroppedFile, 'function');
  assert.equal(typeof iframeApi.readDroppedFile, 'function');
  assert.equal(iframeApi.browserLayout, undefined, 'split iframe still must not receive browserLayout');

  // Forged JS object not mapped by webUtils must never trigger IPC
  const forged = { name: 'secret.txt', path: 'C:\\Windows\\win.ini', type: 'text/plain' };
  const forgedRes = await mainApi.readDroppedFile(forged);
  assert.deepEqual({ ...forgedRes }, { ok: false, kind: 'no-path' });
  assert.equal(invoked.length, 0);

  // Genuine webUtils-mapped File invokes IPC with resolved path
  const genuine = { name: 'd3c6fac0cbc548b4742474c419898951.jpg', type: 'image/jpeg' };
  map.set(genuine, 'C:\\Temp\\d3c6fac0cbc548b4742474c419898951.jpg');
  const okRes = await mainApi.readDroppedFile(genuine);
  assert.equal(okRes.ok, true);
  assert.equal(invoked.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(invoked[0])), {
    ch: 'mh-desktop:read-dropped-file',
    payload: {
      path: 'C:\\Temp\\d3c6fac0cbc548b4742474c419898951.jpg',
      name: 'd3c6fac0cbc548b4742474c419898951.jpg',
      type: 'image/jpeg',
    },
  });
});

test('desktop main mh-desktop:read-dropped-file recovers delayed/0-byte WeChat-style files, detects directories, and enforces guards', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-dropped-file-test-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const ipcHandlers = new Map();
  const ipcMain = Object.assign(new EventEmitter(), {
    handle(channel, fn) { ipcHandlers.set(channel, fn); },
  });
  let createdWin = null;
  class MockWebContents extends EventEmitter {
    constructor() { super(); this.url = 'http://127.0.0.1:18899/'; this.session = { clearCache: () => Promise.resolve() }; }
    isDestroyed() { return false; }
    getURL() { return this.url; }
    send() {}
    setWindowOpenHandler() {}
    getZoomLevel() { return 0; }
    setZoomLevel() {}
    invalidate() {}
    isFocused() { return true; }
    isDevToolsFocused() { return false; }
    executeJavaScript() { return Promise.resolve(true); }
  }
  class MockBrowserWindow extends EventEmitter {
    constructor() { super(); this.webContents = new MockWebContents(); createdWin = this; }
    isDestroyed() { return false; }
    removeMenu() {}
    show() {}
    hide() {}
    focus() {}
    isFocused() { return true; }
    isVisible() { return true; }
    isEnabled() { return true; }
    isMinimized() { return false; }
    isMaximized() { return false; }
    getBounds() { return { x: 0, y: 0, width: 1200, height: 800 }; }
    getNormalBounds() { return { x: 0, y: 0, width: 1200, height: 800 }; }
    setTitleBarOverlay() {}
    setBackgroundColor() {}
    loadURL(u) { this.webContents.url = u; return Promise.resolve(); }
  }
  const app = Object.assign(new EventEmitter(), {
    isPackaged: false,
    setPath() {},
    setAppUserModelId() {},
    requestSingleInstanceLock: () => true,
    releaseSingleInstanceLock() {},
    whenReady: () => Promise.resolve(),
    quit() {},
    exit() {},
    isReady: () => true,
  });
  const electronMock = {
    app,
    BrowserWindow: MockBrowserWindow,
    ipcMain,
    shell: { openExternal() {} },
    nativeTheme: Object.assign(new EventEmitter(), { shouldUseDarkColors: false }),
    Tray: class { setToolTip() {} setContextMenu() {} on() {} destroy() {} },
    Menu: { buildFromTemplate: () => ({}) },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    nativeImage: { createFromPath: () => ({ isEmpty: () => false, resize: () => ({}) }), createEmpty: () => ({}) },
    screen: { getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }] },
  };
  const savedArgv = process.argv.slice();
  process.argv = [process.execPath, MAIN_ENTRY, '--url=http://127.0.0.1:18899/', `--data-root=${tmpDir}`];
  const src = fs.readFileSync(MAIN_ENTRY, 'utf8');
  const wrapped = `(function(exports, require, module, __filename, __dirname) {\n${src}\n})`;
  const compiled = vm.runInThisContext(wrapped, { filename: MAIN_ENTRY });
  const mod = { exports: {} };
  try {
    compiled(mod.exports, (id) => (id === 'electron' ? electronMock : require(id)), mod, MAIN_ENTRY, path.dirname(MAIN_ENTRY));
    await new Promise((r) => setTimeout(r, 40));
  } finally {
    process.argv = savedArgv;
  }

  const handler = ipcHandlers.get('mh-desktop:read-dropped-file');
  assert.equal(typeof handler, 'function');
  assert.ok(createdWin, 'mock BrowserWindow should be created');
  const validEvent = { sender: createdWin.webContents, senderFrame: { url: 'http://127.0.0.1:18899/' } };

  // 1. Forbidden sender / foreign origin rejected
  const foreignRes = await handler({ sender: {}, senderFrame: { url: 'http://127.0.0.1:18899/' } }, { path: tmpDir });
  assert.deepEqual(foreignRes, { ok: false, kind: 'forbidden' });
  const badOriginRes = await handler({ sender: createdWin.webContents, senderFrame: { url: 'https://evil.example/' } }, { path: tmpDir });
  assert.deepEqual(badOriginRes, { ok: false, kind: 'forbidden' });

  // 2. Device path rejected
  const devRes = await handler(validEvent, { path: '\\\\.\\NUL', name: 'NUL' });
  assert.equal(devRes.ok, false);
  assert.equal(devRes.kind, 'invalid');

  // 3. Directory drop returns directory metadata
  const subDir = path.join(tmpDir, 'DroppedFolder');
  fs.mkdirSync(subDir);
  const dirRes = await handler(validEvent, { path: subDir, name: 'DroppedFolder' });
  assert.deepEqual(dirRes, { ok: true, kind: 'directory', path: subDir, name: 'DroppedFolder' });

  // 4. Delayed 0-byte -> populated file (WeChat decrypting/flushing image after drop)
  const delayedZero = path.join(tmpDir, 'd3c6fac0cbc548b4742474c419898951.jpg');
  fs.writeFileSync(delayedZero, Buffer.alloc(0));
  setTimeout(() => fs.writeFileSync(delayedZero, TINY_JPG), 70);
  const zeroRecovered = await handler(validEvent, { path: delayedZero, name: 'd3c6fac0cbc548b4742474c419898951.jpg', type: 'image/jpeg' });
  assert.equal(zeroRecovered.ok, true);
  assert.equal(zeroRecovered.kind, 'file');
  assert.equal(zeroRecovered.size, TINY_JPG.length);
  assert.deepEqual(Buffer.from(zeroRecovered.bytes), TINY_JPG);

  // 5. Initially missing (ENOENT) -> created shortly after drop
  const delayedMissing = path.join(tmpDir, 'late-flush.png');
  setTimeout(() => fs.writeFileSync(delayedMissing, TINY_PNG), 80);
  const lateRecovered = await handler(validEvent, { path: delayedMissing, name: 'late-flush.png', type: 'image/png' });
  assert.equal(lateRecovered.ok, true);
  assert.equal(lateRecovered.kind, 'file');
  assert.deepEqual(Buffer.from(lateRecovered.bytes), TINY_PNG);

  // 6. Permanently missing file fails cleanly without throwing
  const goneRes = await handler(validEvent, { path: path.join(tmpDir, 'never-exists.jpg'), name: 'never-exists.jpg' });
  assert.equal(goneRes.ok, false);
  assert.equal(goneRes.kind, 'missing');
});

test('api.js normalizes Chromium NotFoundError and NotReadableError to actionable Chinese messages', async () => {
  const apiSrc = fs.readFileSync(path.join(WEB, 'js', 'api.js'), 'utf8');
  let nextErr = null;
  class FailingReader {
    readAsDataURL() {
      this.error = nextErr;
      setTimeout(() => this.onerror && this.onerror(), 0);
    }
    abort() {}
  }
  const MH = { emit() {} };
  vm.runInNewContext(apiSrc, { window: { MH }, fetch: () => new Promise(() => {}), FileReader: FailingReader, AbortController, setTimeout, clearTimeout });

  nextErr = Object.assign(new Error('A requested file or directory could not be found at the time an operation was processed.'), { name: 'NotFoundError' });
  await assert.rejects(MH.api.fileToBase64({ name: 'd3c6fac0cbc548b4742474c419898951.jpg' }), (err) => {
    assert.equal(err.code, 'FILE_READ_NOT_FOUND');
    assert.doesNotMatch(err.message, /could not be found/i);
    assert.match(err.message, /Ctrl\+V/);
    return true;
  });

  nextErr = Object.assign(new Error('The requested file could not be read.'), { name: 'NotReadableError' });
  await assert.rejects(MH.api.fileToBase64({ name: 'locked.jpg' }), (err) => {
    assert.equal(err.code, 'FILE_READ_NOT_READABLE');
    assert.match(err.message, /占用|权限|下载/);
    return true;
  });
});

async function createE2E(t, startRoute = '/#/task/s1') {
  const browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--disable-background-networking', '--no-first-run', '--no-default-browser-check'],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
    viewport: { width: 1440, height: 900 },
  });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.setDefaultTimeout(12000);

  const origin = 'http://127.0.0.1:48219';
  const project = 'D:/Synthetic/Workspace';
  const session = {
    id: 's1',
    project,
    title: '拖拽识别区与异常恢复验证',
    engine: 'codex',
    executionMode: 'project',
    rev: 1,
    messages: [
      { id: 'm1', role: 'user', text: '先聊聊架构方案' },
      { id: 'm2', role: 'assistant', engine: 'codex', text: '好的，请发截图或日志。' },
    ],
  };
  const connections = [{
    id: 'codex',
    name: 'Codex',
    enabled: true,
    found: true,
    available: true,
    models: ['gpt-5'],
    capabilities: { mcp: true, image: true, executionModes: ['read-only', 'project', 'full'] },
  }];
  const uploads = [];
  let attSeq = 0;

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) {
      const file = path.resolve(WEB, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
      return file.startsWith(WEB + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
    }
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    const key = url.pathname.slice(5);
    if (key === 'state') {
      return route.fulfill({
        json: {
          sessions: { s1: session },
          tasks: {},
          workflows: {},
          ui: {},
          settings: { defaultEngine: 'codex', defaultProject: project, defaultExecutionMode: 'project' },
          projects: { p1: { id: 'p1', path: project, label: 'Workspace' } },
          connections: { codex: connections[0] },
          engines: connections,
        },
      });
    }
    if (key === 'sessions') return route.fulfill({ json: { sessions: [session] } });
    if (key === 'sessions/s1') return route.fulfill({ json: session });
    if (key === 'connections') return route.fulfill({ json: { connections } });
    if (key === 'projects') return route.fulfill({ json: { projects: [{ id: 'p1', path: project, label: 'Workspace' }] } });
    if (key === 'tasks') return route.fulfill({ json: { tasks: [] } });
    if (key === 'workflows') return route.fulfill({ json: { workflows: [] } });
    if (key === 'spaces') return route.fulfill({ json: { spaces: [] } });
    if (key === 'teams') return route.fulfill({ json: { teams: [] } });
    if (key === 'prompts') return route.fulfill({ json: { prompts: [] } });
    if (key === 'schedules') return route.fulfill({ json: { schedules: [] } });
    if (key === 'capability-catalog' || key === 'capability-catalog/prepare') {
      return route.fulfill({ json: { engine: 'codex', project, status: 'ready', skills: [], mcp: [] } });
    }
    if (key.startsWith('files/')) {
      return route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG });
    }
    if (key === 'sessions/s1/attachments' && req.method() === 'POST') {
      const body = req.postDataJSON();
      attSeq += 1;
      const bytes = Buffer.from(body.data || '', 'base64');
      const isImg = /^image\/(png|jpeg|webp)$/i.test(body.mime || '') || /\.(png|jpe?g|webp)$/i.test(body.name || '');
      const meta = {
        id: 'a_' + attSeq.toString(16).padStart(16, '0'),
        sessionId: 's1',
        name: body.name,
        mime: body.mime,
        kind: isImg ? 'image' : 'file',
        size: bytes.length,
        bytesBase64: body.data,
      };
      uploads.push(meta);
      return route.fulfill({ json: meta });
    }
    if (key.startsWith('sessions/s1/attachments/') && req.method() === 'DELETE') {
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({ json: {} });
  });

  await page.goto(origin + startRoute, { waitUntil: 'domcontentloaded' });
  const sel = startRoute === '/#/home' ? '.home-composer textarea' : '.th-composer textarea';
  await page.locator(sel).first().waitFor({ timeout: 10000 });
  return { page, errors, uploads };
}

test('Real Chrome E2E: full-pane drop recognition covers entire Thread & Home views, ignores internal tab drags', browserOpts, async (t) => {
  const f = await createE2E(t, '/#/task/s1');
  const pngB64 = TINY_PNG.toString('base64');

  // 1. Internal tab drag (text/x-mh-tab) must NOT activate file drop overlay
  const internalActive = await f.page.evaluate(() => {
    const scroll = document.querySelector('.th-scroll');
    const dt = new DataTransfer();
    dt.setData('text/x-mh-tab', '#/task/s1');
    scroll.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
    scroll.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
    return document.querySelector('.cmp-drop-overlay')?.classList.contains('is-active') || false;
  });
  assert.equal(internalActive, false, 'internal tab drag must not show file drop overlay');

  // 2. External file drag over the UPPER chat scroll area (.th-scroll, far above .cmp) activates full-pane overlay
  const dragMetrics = await f.page.evaluate((b64) => {
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    const file = new File([arr], 'screen-shot.png', { type: 'image/png' });
    const dt = new DataTransfer();
    dt.items.add(file);
    const scroll = document.querySelector('.th-scroll');
    const view = document.querySelector('#view');
    const cmp = document.querySelector('.th-composer .cmp');
    scroll.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
    const overEv = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt });
    scroll.dispatchEvent(overEv);
    const overlay = document.querySelector('.cmp-drop-overlay');
    const vr = view.getBoundingClientRect();
    const or = overlay.getBoundingClientRect();
    const cr = cmp.getBoundingClientRect();
    const result = {
      overPrevented: overEv.defaultPrevented,
      overlayHidden: overlay.hidden,
      overlayActive: overlay.classList.contains('is-active'),
      overlayText: overlay.textContent.trim(),
      cmpHasDrop: cmp.classList.contains('is-drop'),
      cmpHasPaneClass: cmp.classList.contains('is-drop-pane'),
      overlayArea: or.width * or.height,
      viewArea: vr.width * vr.height,
      cmpArea: cr.width * cr.height,
    };
    scroll.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    return result;
  }, pngB64);

  assert.equal(dragMetrics.overPrevented, true, 'dragover on .th-scroll must call preventDefault');
  assert.equal(dragMetrics.overlayHidden, false);
  assert.equal(dragMetrics.overlayActive, true);
  assert.match(dragMetrics.overlayText, /松开即可添加到当前对话/);
  assert.equal(dragMetrics.cmpHasDrop, true);
  assert.equal(dragMetrics.cmpHasPaneClass, true);
  assert.ok(dragMetrics.overlayArea >= dragMetrics.viewArea * 0.95, 'drop overlay must cover the full conversation view');
  assert.ok(dragMetrics.overlayArea > dragMetrics.cmpArea * 3, 'drop zone must be dramatically larger than the composer box');

  // After drop, overlay closes and image uploads cleanly
  await f.page.waitForFunction(() => {
    const ov = document.querySelector('.cmp-drop-overlay');
    const ready = document.querySelectorAll('.th-composer .cmp-file.is-image:not(.is-uploading)').length;
    return ov && ov.hidden && ready === 1;
  }, { timeout: 10000 });
  assert.equal(f.uploads.length, 1);
  assert.equal(f.uploads[0].name, 'screen-shot.png');
  assert.equal(f.uploads[0].size, TINY_PNG.length);

  // 3. Home view (#/home): dropping onto .home-hero (far above .home-composer) also activates full-pane overlay & attaches file
  await f.page.evaluate(() => MH.go('#/home'));
  await f.page.locator('.home-composer textarea').first().waitFor({ timeout: 10000 });
  const homeDrop = await f.page.evaluate((b64) => {
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    const file = new File([arr], 'home-hero-drop.png', { type: 'image/png' });
    const dt = new DataTransfer();
    dt.items.add(file);
    const hero = document.querySelector('.home-hero');
    hero.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
    hero.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
    const overlay = document.querySelector('.cmp-drop-overlay');
    const state = {
      active: overlay && overlay.classList.contains('is-active'),
      title: overlay ? overlay.textContent.trim() : '',
    };
    hero.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    return state;
  }, pngB64);
  assert.equal(homeDrop.active, true);
  assert.match(homeDrop.title, /松开即可添加到新对话/);
  await f.page.locator('.home-composer .cmp-file.is-image').waitFor({ timeout: 10000 });
  assert.deepEqual(f.errors, []);
});

test('Real Chrome E2E: recovers 0-byte WeChat drop via desktop bridge, entry.file() retry in browser, folder drop, and clean Chinese errors', browserOpts, async (t) => {
  const f = await createE2E(t, '/#/task/s1');
  const jpgB64 = TINY_JPG.toString('base64');
  const pngB64 = TINY_PNG.toString('base64');

  // 1. WeChat-style 0-byte File recovered via desktop readDroppedFile -> renders thumbnail & uploads real JPEG bytes!
  await f.page.evaluate((b64) => {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    window.mhDesktop = {
      readDroppedFile: async (file) => {
        await new Promise((r) => setTimeout(r, 60));
        if (file.name === 'd3c6fac0cbc548b4742474c419898951.jpg') {
          return { ok: true, kind: 'file', name: file.name, type: 'image/jpeg', size: bytes.length, bytes };
        }
        if (file.name === 'DraggedProjectDir') {
          return { ok: true, kind: 'directory', path: 'D:\\Datasets\\DraggedProjectDir', name: 'DraggedProjectDir' };
        }
        return { ok: false, kind: 'missing', name: file.name };
      },
    };
    const zeroJpg = new File([], 'd3c6fac0cbc548b4742474c419898951.jpg', { type: 'image/jpeg' });
    const dt = new DataTransfer();
    dt.items.add(zeroJpg);
    document.querySelector('.th-scroll').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
  }, jpgB64);

  await f.page.waitForFunction(() => document.querySelectorAll('.th-composer .cmp-file.is-image:not(.is-uploading)').length === 1, { timeout: 10000 });
  assert.equal(f.uploads.length, 1);
  assert.equal(f.uploads[0].name, 'd3c6fac0cbc548b4742474c419898951.jpg');
  assert.equal(f.uploads[0].size, TINY_JPG.length);
  assert.equal(f.uploads[0].bytesBase64, jpgB64);

  // 2. Dropping a folder in desktop mode attaches it as a local folder chip instead of failing with NotFoundError
  await f.page.evaluate(() => {
    const dirPlaceholder = new File([], 'DraggedProjectDir', { type: '' });
    const dt = new DataTransfer();
    dt.items.add(dirPlaceholder);
    document.querySelector('.th-scroll').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  await f.page.locator('.th-composer .cmp-file.is-folder').waitFor({ timeout: 5000 });
  assert.equal(await f.page.locator('.th-composer .cmp-file.is-folder .cmp-file-name').innerText(), 'DraggedProjectDir');

  // 3. Plain browser (no mhDesktop): stale File throwing NotFoundError recovers via webkitGetAsEntry().file() retry!
  await f.page.evaluate((b64) => {
    delete window.mhDesktop;
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const brokenFile = new File([], 'wechat-entry-recover.png', { type: 'image/png' });
    brokenFile.arrayBuffer = () => Promise.reject(
      new DOMException('A requested file or directory could not be found at the time an operation was processed.', 'NotFoundError')
    );
    let calls = 0;
    const fakeEntry = {
      isFile: true,
      isDirectory: false,
      name: 'wechat-entry-recover.png',
      file(ok, err) {
        calls++;
        if (calls === 1) err(new DOMException('A requested file or directory could not be found at the time an operation was processed.', 'NotFoundError'));
        else ok(new File([bytes], 'wechat-entry-recover.png', { type: 'image/png' }));
      },
    };
    const ev = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'dataTransfer', {
      value: {
        types: ['Files'],
        files: [brokenFile],
        items: [{ kind: 'file', getAsFile: () => brokenFile, webkitGetAsEntry: () => fakeEntry }],
        getData: () => '',
      },
    });
    document.querySelector('.th-scroll').dispatchEvent(ev);
  }, pngB64);

  await f.page.waitForFunction(() => document.querySelectorAll('.th-composer .cmp-file.is-image:not(.is-uploading)').length === 2, { timeout: 10000 });
  assert.equal(f.uploads.length, 2);
  assert.equal(f.uploads[1].name, 'wechat-entry-recover.png');
  assert.equal(f.uploads[1].bytesBase64, pngB64);

  // 4. Permanently missing file in plain browser shows clean Chinese guidance without raw NotFoundError or '.。'
  await f.page.evaluate(() => {
    const goneFile = new File([], 'gone-temp.jpg', { type: 'image/jpeg' });
    goneFile.arrayBuffer = () => Promise.reject(
      new DOMException('A requested file or directory could not be found at the time an operation was processed.', 'NotFoundError')
    );
    const ev = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'dataTransfer', {
      value: {
        types: ['Files'],
        files: [goneFile],
        items: [{ kind: 'file', getAsFile: () => goneFile, webkitGetAsEntry: () => null }],
        getData: () => '',
      },
    });
    document.querySelector('.th-scroll').dispatchEvent(ev);
  });
  await f.page.locator('.th-composer .cmp-error:not([hidden])').waitFor({ timeout: 5000 });
  const errBanner = await f.page.locator('.th-composer .cmp-error').innerText();
  assert.doesNotMatch(errBanner, /could not be found/i, 'raw English NotFoundError must not leak to UI');
  assert.doesNotMatch(errBanner, /\.。|。。/, 'must not emit double punctuation');
  assert.match(errBanner, /Ctrl\+V|保存到本地/);

  // 5. Plain browser directory drop shows clear folder guidance instead of NotFoundError
  await f.page.evaluate(() => {
    const dirFile = new File([], 'BrowserFolder', { type: '' });
    const ev = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'dataTransfer', {
      value: {
        types: ['Files'],
        files: [dirFile],
        items: [{ kind: 'file', getAsFile: () => dirFile, webkitGetAsEntry: () => ({ isDirectory: true, isFile: false, name: 'BrowserFolder' }) }],
        getData: () => '',
      },
    });
    document.querySelector('.th-scroll').dispatchEvent(ev);
  });
  await f.page.waitForFunction(() => /BrowserFolder.*附带本地文件夹/.test(document.querySelector('.th-composer .cmp-error')?.innerText || ''), { timeout: 5000 });

  // 6. Dragging files over an open modal must NOT trigger the background composer drop overlay
  const modalBlocked = await f.page.evaluate(() => {
    const modal = document.createElement('div');
    modal.className = 'modal';
    document.body.appendChild(modal);
    const dt = new DataTransfer();
    dt.items.add(new File(['x'], 'modal.txt', { type: 'text/plain' }));
    modal.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
    modal.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
    const active = document.querySelector('.cmp-drop-overlay')?.classList.contains('is-active') || false;
    modal.remove();
    return active;
  });
  assert.equal(modalBlocked, false, 'file drag over modal must not trigger composer drop overlay');
  assert.deepEqual(f.errors, []);
});
