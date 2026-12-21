'use strict';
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
const PRELOAD_ENTRY = path.join(ROOT, 'desktop', 'preload.cjs');
const MAIN_ENTRY = path.join(ROOT, 'desktop', 'main.cjs');

const CHROME = [
  process.env.MH_CHROME_PATH,
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => p && fs.existsSync(p));

// Valid 8x8 PNG
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAGXRFWHRTb2Z0d2FyZQBBZG9iZSBJbWFnZVJlYWR5ccllPAAAABhJREFUeNpi+M/AQATg+E80YGCgHAAEGAA7pQER/n53aQAAAABJRU5ErkJggg==',
  'base64'
);

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-img-ctx-test-'));
process.on('exit', () => fs.rmSync(tmpRoot, { recursive: true, force: true }));

function createDesktopMainHarness(appUrl = 'http://127.0.0.1:18829/') {
  const dataRoot = fs.mkdtempSync(path.join(tmpRoot, 'case-'));
  const ipcHandlers = new Map();
  const ipcMain = Object.assign(new EventEmitter(), {
    handle(channel, fn) { ipcHandlers.set(channel, fn); },
    invoke(channel, event, ...args) {
      const fn = ipcHandlers.get(channel);
      if (!fn) throw new Error('missing handler ' + channel);
      return fn(event, ...args);
    },
  });
  const writtenImages = [];
  let forceEmptyDecoded = false;

  class MockWebContents extends EventEmitter {
    constructor() {
      super();
      this.url = '';
      this.destroyed = false;
      this.session = { clearCache: () => Promise.resolve() };
    }
    isDestroyed() { return this.destroyed; }
    getURL() { return this.url; }
    send() {}
    setWindowOpenHandler() {}
    invalidate() {}
    isFocused() { return true; }
    isDevToolsFocused() { return false; }
  }
  const windows = [];
  class MockBrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this.webContents = new MockWebContents();
      this.destroyed = false;
      windows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    removeMenu() {}
    show() {}
    hide() {}
    focus() {}
    isFocused() { return true; }
    isVisible() { return true; }
    isEnabled() { return true; }
    isMinimized() { return false; }
    isMaximized() { return false; }
    getBounds() { return { x: 0, y: 0, width: 1280, height: 800 }; }
    getNormalBounds() { return { x: 0, y: 0, width: 1280, height: 800 }; }
    setTitleBarOverlay() {}
    setBackgroundColor() {}
    loadURL(url) { this.webContents.url = url; return Promise.resolve(); }
  }
  class MockTray extends EventEmitter {
    setToolTip() {}
    setContextMenu() {}
    destroy() {}
  }
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true,
    setPath() {},
    getPath: () => dataRoot,
    setAppUserModelId() {},
    requestSingleInstanceLock: () => true,
    whenReady: () => Promise.resolve(),
    quit() { app.emit('before-quit'); },
    exit() {},
  });
  const nativeImage = {
    createFromPath: () => ({ isEmpty: () => true }),
    createEmpty: () => ({ isEmpty: () => true }),
    createFromBuffer: (buf) => ({
      buf: Buffer.from(buf),
      isEmpty: () => forceEmptyDecoded || !buf || buf.length < 8,
    }),
  };
  const clipboard = {
    writeImage: (img) => { writtenImages.push(img); },
  };
  const native = {
    app,
    BrowserWindow: MockBrowserWindow,
    ipcMain,
    shell: { openExternal() {} },
    nativeTheme: { shouldUseDarkColors: false },
    Tray: MockTray,
    Menu: { buildFromTemplate: () => ({}) },
    dialog: { showOpenDialog: async () => ({ canceled: true }), showMessageBox: async () => ({ response: 0 }) },
    nativeImage,
    clipboard,
  };
  vm.runInNewContext(fs.readFileSync(MAIN_ENTRY, 'utf8'), {
    require: (name) => (name === 'electron' ? native : require(name)),
    process: { argv: ['Huixin.exe', `--url=${appUrl}`, `--data-root=${dataRoot}`], platform: 'win32' },
    __dirname: path.dirname(MAIN_ENTRY),
    URL,
    Buffer,
    ArrayBuffer,
    Uint8Array,
    setTimeout,
    clearTimeout,
    console,
  }, { filename: MAIN_ENTRY });

  return {
    ipcMain,
    windows,
    writtenImages,
    setForceEmptyDecoded(v) { forceEmptyDecoded = !!v; },
  };
}

test('Electron preload.cjs exposes copyImage only on loopback app page and validates payload bounds', async () => {
  const invoked = [];
  const ipcRenderer = Object.assign(new EventEmitter(), {
    send() {},
    invoke: (channel, payload) => {
      invoked.push({ channel, payload });
      return Promise.resolve({ ok: true });
    },
  });
  function loadPreload(url, isMainFrame = true) {
    let api;
    const contextBridge = { exposeInMainWorld(_name, value) { api = value; } };
    vm.runInNewContext(fs.readFileSync(PRELOAD_ENTRY, 'utf8'), {
      require: () => ({ contextBridge, ipcRenderer, webUtils: {} }),
      location: new URL(url),
      process: { platform: 'win32', isMainFrame },
      ArrayBuffer,
      Uint8Array,
    });
    return api;
  }

  assert.equal(loadPreload('https://example.org/').copyImage, undefined);
  assert.equal(loadPreload('http://127.0.0.1:8809/api/files/1').copyImage, undefined);
  assert.equal(loadPreload('http://localhost:8809/').copyImage, undefined);

  const api = loadPreload('http://127.0.0.1:8809/#/home');
  assert.equal(typeof api.copyImage, 'function');
  assert.deepEqual(Object.keys(api).filter((k) => /browser/i.test(k)), ['browserLayout', 'onBrowserState']);

  assert.deepEqual({ ...(await api.copyImage(null)) }, { ok: false, kind: 'invalid' });
  assert.deepEqual({ ...(await api.copyImage('raw-string')) }, { ok: false, kind: 'invalid' });
  assert.deepEqual({ ...(await api.copyImage(new Uint8Array(0))) }, { ok: false, kind: 'empty' });
  const oversized = new Uint8Array(25 * 1024 * 1024 + 1);
  const tooLarge = await api.copyImage(oversized);
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.kind, 'too-large');
  assert.equal(invoked.length, 0, 'invalid payloads must be rejected before IPC');

  const ok = await api.copyImage(new Uint8Array(TINY_PNG));
  assert.equal(ok.ok, true);
  assert.equal(invoked.length, 1);
  assert.equal(invoked[0].channel, 'mh-desktop:copy-image');
  assert.equal(Buffer.from(invoked[0].payload).equals(TINY_PNG), true);
});

test('Electron main.cjs mh-desktop:copy-image enforces sender/origin/PNG/size checks and writes to clipboard', async () => {
  const harness = createDesktopMainHarness('http://127.0.0.1:18829/');
  await new Promise((r) => setImmediate(r));
  assert.equal(harness.windows.length, 1);
  const wc = harness.windows[0].webContents;
  const trustedEvent = { sender: wc, senderFrame: { url: 'http://127.0.0.1:18829/#/home' } };

  // Valid loopback PNG succeeds
  const resOk = await harness.ipcMain.invoke('mh-desktop:copy-image', trustedEvent, new Uint8Array(TINY_PNG));
  assert.deepEqual({ ...resOk }, { ok: true });
  assert.equal(harness.writtenImages.length, 1);
  assert.equal(harness.writtenImages[0].buf.equals(TINY_PNG), true);

  // Rejects foreign sender
  const foreignSender = await harness.ipcMain.invoke('mh-desktop:copy-image', { sender: {}, senderFrame: { url: 'http://127.0.0.1:18829/' } }, new Uint8Array(TINY_PNG));
  assert.deepEqual({ ...foreignSender }, { ok: false, kind: 'forbidden' });

  // Rejects foreign origin and non-root pathname
  const foreignOrigin = await harness.ipcMain.invoke('mh-desktop:copy-image', { sender: wc, senderFrame: { url: 'https://evil.invalid/' } }, new Uint8Array(TINY_PNG));
  assert.deepEqual({ ...foreignOrigin }, { ok: false, kind: 'forbidden' });
  const nonRootPath = await harness.ipcMain.invoke('mh-desktop:copy-image', { sender: wc, senderFrame: { url: 'http://127.0.0.1:18829/api/files/a_0123456789abcdef' } }, new Uint8Array(TINY_PNG));
  assert.deepEqual({ ...nonRootPath }, { ok: false, kind: 'forbidden' });

  // Rejects empty, non-PNG, and oversized (>25MB) payloads
  assert.deepEqual({ ...(await harness.ipcMain.invoke('mh-desktop:copy-image', trustedEvent, new Uint8Array(0))) }, { ok: false, kind: 'empty' });
  assert.deepEqual({ ...(await harness.ipcMain.invoke('mh-desktop:copy-image', trustedEvent, Buffer.from('JPEG-NOT-PNG-DATA'))) }, { ok: false, kind: 'invalid-format' });
  const big = Buffer.alloc(25 * 1024 * 1024 + 1);
  TINY_PNG.copy(big, 0, 0, 8);
  const resBig = await harness.ipcMain.invoke('mh-desktop:copy-image', trustedEvent, big);
  assert.equal(resBig.ok, false);
  assert.equal(resBig.kind, 'too-large');

  // Rejects undecodable nativeImage
  harness.setForceEmptyDecoded(true);
  const resDecodeFail = await harness.ipcMain.invoke('mh-desktop:copy-image', trustedEvent, new Uint8Array(TINY_PNG));
  assert.deepEqual({ ...resDecodeFail }, { ok: false, kind: 'decode-failed' });
  assert.equal(harness.writtenImages.length, 1, 'clipboard must not be written on rejected calls');
});

async function setupAppPage(t, options = {}) {
  const browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--disable-background-networking'],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: options.viewport || { width: 1440, height: 900 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const origin = options.origin || 'http://127.0.0.1:4197';

  if (options.initScript) {
    await page.addInitScript(options.initScript);
  }

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname === '/api/files/a_0123456789abcdef') {
      return route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG });
    }
    if (url.pathname === '/api/files/a_2222222222222222') {
      return route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG });
    }
    if (url.pathname.startsWith('/api/')) {
      const k = url.pathname.slice(5);
      const map = {
        state: { engines: [{ id: 'codex', name: 'Codex', available: true, models: ['gpt-5'] }], settings: { defaultEngine: 'codex', defaultProject: ROOT } },
        spaces: { spaces: [] },
        sessions: { sessions: [] },
        projects: { projects: [{ id: 'p1', path: ROOT, label: '彗心工作台' }] },
        tasks: { tasks: [] }, teams: { teams: [] }, workflows: { workflows: [] }, schedules: { schedules: [] }, prompts: { prompts: [] },
      };
      return route.fulfill({ json: map[k] || {} });
    }
    const file = path.resolve(WEB, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return file.startsWith(WEB + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
  });

  await page.goto(origin + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.locator('.home-composer input[type="file"]').waitFor({ state: 'attached', timeout: 10000 });
  return { browser, page, errors, origin };
}

test('Real Chrome E2E: Composer modal, Message/Tool modal, Annotator canvas, and Panel image context menus + Ctrl+C', {
  timeout: 60000,
  skip: !CHROME && 'Chrome unavailable',
}, async (t) => {
  const { page, errors } = await setupAppPage(t, {
    initScript: () => {
      window.__desktopCopyCalls = [];
      window.__clipboardTextCalls = [];
      window.mhDesktop = {
        platform: 'win32',
        setOverlay() {},
        setDark() {},
        cmd() {},
        ready() {},
        setTrayStatus() {},
        onState() { return () => {}; },
        onAction() { return () => {}; },
        onPrefs() { return () => {}; },
        onClosePrompt() { return () => {}; },
        async copyImage(bytes) {
          const arr = Array.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
          window.__desktopCopyCalls.push({
            length: arr.length,
            magic: arr.slice(0, 8),
            raw: arr,
          });
          return { ok: true };
        },
      };
      // Stub writeText so copy-name / copy-path work reliably in headless Chrome
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          async writeText(text) { window.__clipboardTextCalls.push(String(text)); },
          async write(items) {
            window.__webClipboardCalls = window.__webClipboardCalls || [];
            for (const item of items) {
              const blob = await item.getType('image/png');
              const buf = new Uint8Array(await blob.arrayBuffer());
              window.__webClipboardCalls.push({
                types: item.types,
                length: buf.length,
                magic: Array.from(buf.slice(0, 8)),
              });
            }
          },
        },
      });
    },
  });

  // 1. Composer Image Modal (.cmp-image-modal): right-click menu + copy + Ctrl+C + download + Escape behavior
  await page.locator('.home-composer input[type="file"]').setInputFiles({
    name: 'composer-shot.png',
    mimeType: 'image/png',
    buffer: TINY_PNG,
  });
  await page.locator('.cmp-image-preview').waitFor({ timeout: 5000 });
  await page.locator('.cmp-image-preview').click();
  await page.locator('.modal.cmp-image-modal .cmp-image-full').waitFor({ timeout: 5000 });

  // Quick footer Copy & Download buttons exist alongside existing selectors
  assert.equal(await page.locator('.modal.cmp-image-modal [data-img-copy]').count(), 1);
  assert.equal(await page.locator('.modal.cmp-image-modal [data-img-download]').count(), 1);
  assert.equal(await page.locator('.modal.cmp-image-modal [data-cmp-annotate-open]').count(), 1);
  assert.equal(await page.locator('.modal.cmp-image-modal [data-image-modal-close]').count(), 1);

  // Right-click on opened composer image modal
  await page.locator('.modal.cmp-image-modal .cmp-image-full').click({ button: 'right' });
  await page.locator('.menu.img-ctx-menu').waitFor({ timeout: 3000 });
  const cmpMenuInfo = await page.evaluate(() => {
    const menu = document.querySelector('.menu.img-ctx-menu');
    const modal = document.querySelector('.modal.cmp-image-modal');
    const titles = Array.from(menu.querySelectorAll('.mi-title')).map((el) => el.textContent.trim());
    return {
      menuZ: parseInt(getComputedStyle(menu).zIndex, 10),
      modalZ: parseInt(getComputedStyle(modal).zIndex, 10),
      titles,
    };
  });
  assert.ok(cmpMenuInfo.menuZ > 1200 && cmpMenuInfo.menuZ > cmpMenuInfo.modalZ, 'context menu floats cleanly above modal & annotator');
  assert.deepEqual(cmpMenuInfo.titles, ['复制图片', '下载图片', '圈注 / 旋转 / 打码', '复制文件名']);

  // Click 复制图片 in context menu
  await page.locator('.menu.img-ctx-menu .menu-item', { hasText: '复制图片' }).click();
  await page.waitForFunction(() => window.__desktopCopyCalls.length === 1, { timeout: 5000 });
  const firstCopy = await page.evaluate(() => window.__desktopCopyCalls[0]);
  assert.deepEqual(firstCopy.magic, [137, 80, 78, 71, 13, 10, 26, 10], 'Electron copyImage receives valid PNG magic header');
  assert.match(await page.locator('.toast').last().innerText(), /已复制图片到剪贴板/);

  // Ctrl+C shortcut inside .cmp-image-modal
  await page.keyboard.press('Control+c');
  await page.waitForFunction(() => window.__desktopCopyCalls.length === 2, { timeout: 5000 });

  // Download image via footer button
  await page.locator('.modal.cmp-image-modal [data-img-download]').click();
  await page.waitForFunction(() => Array.from(document.querySelectorAll('.toast')).some((n) => /已保存图片/.test(n.textContent)), { timeout: 5000 });

  // Escape closes ONLY context menu first, then second Escape closes modal
  await page.locator('.modal.cmp-image-modal .cmp-image-full').click({ button: 'right' });
  await page.locator('.menu.img-ctx-menu').waitFor({ timeout: 3000 });
  await page.keyboard.press('Escape');
  await page.locator('.menu.img-ctx-menu').waitFor({ state: 'detached', timeout: 3000 });
  assert.equal(await page.locator('.modal.cmp-image-modal').count(), 1, 'first Escape closes only context menu');
  await page.keyboard.press('Escape');
  await page.locator('.modal.cmp-image-modal').waitFor({ state: 'detached', timeout: 3000 });

  // 2. Message Image Modal (.message-image-modal) + browser clipboard fallback + 附带到输入框 + Tool image panel action
  await page.evaluate(() => {
    // Disable mhDesktop.copyImage temporarily to verify browser navigator.clipboard.write fallback
    window.__savedDesktopCopy = window.mhDesktop.copyImage;
    window.mhDesktop.copyImage = undefined;
    MH.actions['msg-image-preview']({
      dataset: {
        imageId: 'a_0123456789abcdef',
        imageName: 'chat-preview.png',
        imageMime: 'image/png',
        imageSrc: '/api/files/a_0123456789abcdef',
      },
    });
  });
  await page.locator('.modal.message-image-modal img').waitFor({ timeout: 5000 });
  await page.locator('.modal.message-image-modal img').click({ button: 'right' });
  await page.locator('.menu.img-ctx-menu').waitFor({ timeout: 3000 });
  const msgMenuTitles = await page.locator('.menu.img-ctx-menu .mi-title').allInnerTexts();
  assert.deepEqual(msgMenuTitles, ['复制图片', '下载图片', '圈注 / 旋转 / 打码', '附带到输入框', '复制文件名']);

  // Click 复制图片 -> falls back to navigator.clipboard.write with image/png Blob
  await page.locator('.menu.img-ctx-menu .menu-item', { hasText: '复制图片' }).click();
  await page.waitForFunction(() => (window.__webClipboardCalls || []).length === 1, { timeout: 5000 });
  const webCopy = await page.evaluate(() => window.__webClipboardCalls[0]);
  assert.deepEqual(webCopy.magic, [137, 80, 78, 71, 13, 10, 26, 10]);

  // Right-click -> 附带到输入框 -> attaches image into composer
  await page.locator('.modal.message-image-modal img').click({ button: 'right' });
  await page.locator('.menu.img-ctx-menu .menu-item', { hasText: '附带到输入框' }).click();
  await page.locator('.modal.message-image-modal').waitFor({ state: 'detached', timeout: 5000 });
  await page.waitForFunction(() => document.querySelectorAll('.cmp-file.is-image').length === 2, { timeout: 5000 });

  // Restore mhDesktop.copyImage and test Tool Image Modal (with 在右栏打开原文件)
  await page.evaluate(() => {
    window.mhDesktop.copyImage = window.__savedDesktopCopy;
    window.__panelOpenCalls = [];
    MH.panel = Object.assign(MH.panel || {}, {
      openFile(req, opts) { window.__panelOpenCalls.push({ req, opts }); },
    });
    const holder = document.createElement('div');
    holder.dataset.fileOwner = 'sess-1';
    holder.dataset.fileProject = 'D:\\Project\\Demo';
    const btn = document.createElement('button');
    btn.dataset.src = '/api/files/a_0123456789abcdef';
    btn.dataset.name = 'tool-diagram.png';
    btn.dataset.path = 'docs/tool-diagram.png';
    holder.appendChild(btn);
    MH.actions['th-preview-tool-image'](btn);
  });
  await page.locator('.modal.message-image-modal img').waitFor({ timeout: 5000 });
  await page.locator('.modal.message-image-modal img').click({ button: 'right' });
  await page.locator('.menu.img-ctx-menu').waitFor({ timeout: 3000 });
  const toolTitles = await page.locator('.menu.img-ctx-menu .mi-title').allInnerTexts();
  assert.ok(toolTitles.includes('在右栏打开原文件'), 'tool image menu includes open-in-panel action');
  assert.ok(toolTitles.includes('复制文件路径'), 'tool image menu includes copy-path action');
  await page.locator('.menu.img-ctx-menu .menu-item', { hasText: '在右栏打开原文件' }).click();
  await page.locator('.modal.message-image-modal').waitFor({ state: 'detached', timeout: 5000 });
  const panelOpenCount = await page.evaluate(() => window.__panelOpenCalls.length);
  assert.equal(panelOpenCount, 1);

  // 3. Full-Screen Image Annotator (.imga-overlay): right-click menu above z-index 1200, rotate 90°, copy live canvas, Ctrl+C guard
  await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 120;
    c.height = 240;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 120, 240);
    ctx.fillStyle = '#ff3b30';
    ctx.fillRect(0, 0, 40, 40);
    MH.imageAnnotator.open({ src: c.toDataURL('image/png'), name: 'annotator-test.png' });
  });
  await page.locator('.imga-canvas-draw').waitFor({ timeout: 5000 });
  assert.equal(await page.locator('[data-imga-dim]').innerText(), '120 × 240');

  const drawBox = await page.locator('.imga-canvas-draw').boundingBox();
  await page.mouse.click(drawBox.x + drawBox.width / 2, drawBox.y + drawBox.height / 2, { button: 'right' });
  await page.locator('.menu.img-ctx-menu').waitFor({ timeout: 3000 });

  const imgaMenuInfo = await page.evaluate(() => {
    const menu = document.querySelector('.menu.img-ctx-menu');
    const overlay = document.querySelector('.imga-overlay');
    return {
      menuZ: parseInt(getComputedStyle(menu).zIndex, 10),
      overlayZ: parseInt(getComputedStyle(overlay).zIndex, 10),
      titles: Array.from(menu.querySelectorAll('.mi-title')).map((el) => el.textContent.trim()),
    };
  });
  assert.ok(imgaMenuInfo.menuZ > imgaMenuInfo.overlayZ, 'annotator context menu z-index > .imga-overlay (1200)');
  assert.deepEqual(imgaMenuInfo.titles, ['复制当前图片', '下载当前图片', '向左旋转 90°', '向右旋转 90°', '适配窗口']);

  // Click 向右旋转 90° from context menu -> 120x240 becomes 240x120
  await page.locator('.menu.img-ctx-menu .menu-item', { hasText: '向右旋转 90°' }).click();
  assert.equal(await page.locator('[data-imga-dim]').innerText(), '240 × 120');

  // Right-click again -> undo/redo now shown because edits exist; Escape closes only menu!
  const rotBox = await page.locator('.imga-canvas-draw').boundingBox();
  await page.mouse.click(rotBox.x + rotBox.width / 2, rotBox.y + rotBox.height / 2, { button: 'right' });
  await page.locator('.menu.img-ctx-menu').waitFor({ timeout: 3000 });
  const afterEditTitles = await page.locator('.menu.img-ctx-menu .mi-title').allInnerTexts();
  assert.ok(afterEditTitles.includes('撤销') && afterEditTitles.includes('重做'), 'undo/redo appear after edits');
  await page.keyboard.press('Escape');
  await page.locator('.menu.img-ctx-menu').waitFor({ state: 'detached', timeout: 3000 });
  assert.equal(await page.locator('.imga-overlay').count(), 1, 'Escape closes only context menu inside annotator');

  // Copy live rotated canvas from context menu -> verify exported PNG dimensions are 240x120
  const callsBeforeAnnotCopy = await page.evaluate(() => window.__desktopCopyCalls.length);
  await page.mouse.click(rotBox.x + rotBox.width / 2, rotBox.y + rotBox.height / 2, { button: 'right' });
  await page.locator('.menu.img-ctx-menu .menu-item', { hasText: '复制当前图片' }).click();
  await page.waitForFunction((n) => window.__desktopCopyCalls.length === n + 1, callsBeforeAnnotCopy, { timeout: 5000 });
  const copiedDims = await page.evaluate(async () => {
    const last = window.__desktopCopyCalls[window.__desktopCopyCalls.length - 1];
    const blob = new Blob([new Uint8Array(last.raw)], { type: 'image/png' });
    const bmp = await createImageBitmap(blob);
    const dims = { w: bmp.width, h: bmp.height };
    bmp.close();
    const toastRegion = document.querySelector('.toast-region');
    return { dims, toastZ: toastRegion ? parseInt(getComputedStyle(toastRegion).zIndex, 10) : 0 };
  });
  assert.deepEqual(copiedDims.dims, { w: 240, h: 120 }, 'copied annotator PNG reflects live 90° rotation');
  assert.ok(copiedDims.toastZ > 1200, 'toast-region floats above .imga-overlay');

  // Ctrl+C inside prompt input must NOT copy canvas; Ctrl+C outside input DOES copy canvas
  await page.locator('.imga-prompt-input').fill('hello note');
  await page.locator('.imga-prompt-input').focus();
  const countInInputBefore = await page.evaluate(() => window.__desktopCopyCalls.length);
  await page.keyboard.press('Control+c');
  await page.waitForTimeout(120);
  assert.equal(await page.evaluate(() => window.__desktopCopyCalls.length), countInInputBefore, 'Ctrl+C inside text input is not intercepted');

  await page.locator('.imga-prompt-input').blur();
  await page.keyboard.press('Control+c');
  await page.waitForFunction((n) => window.__desktopCopyCalls.length === n + 1, countInInputBefore, { timeout: 5000 });

  await page.locator('[data-imga="close"]').click();
  await page.locator('.imga-overlay').waitFor({ state: 'detached', timeout: 5000 });

  // 4. Right-Panel Image Preview (.panel .pn-img): right-click menu + copy + open annotator
  await page.evaluate(() => {
    const app = document.getElementById('app');
    if (app) app.dataset.panel = 'open';
    const slot = document.getElementById('panel-slot');
    slot.setAttribute('aria-hidden', 'false');
    slot.innerHTML =
      '<aside class="panel">' +
        '<div class="pn-body" style="flex:1;display:flex;flex-direction:column;min-height:0;">' +
          '<div class="pv"><div class="pv-stage is-image"><div class="art-img">' +
            '<img class="pn-img" src="/api/files/a_0123456789abcdef" alt="design.png" data-pn-img-name="design.png" data-pn-img-path="assets/design.png" style="min-width:120px;min-height:120px;">' +
          '</div></div></div>' +
        '</div>' +
      '</aside>';
  });
  await page.locator('.panel .pn-img').waitFor({ state: 'visible', timeout: 5000 });
  const callsBeforePanelCopy = await page.evaluate(() => window.__desktopCopyCalls.length);
  await page.locator('.panel .pn-img').click({ button: 'right' });
  await page.locator('.menu.img-ctx-menu').waitFor({ timeout: 3000 });
  const panelTitles = await page.locator('.menu.img-ctx-menu .mi-title').allInnerTexts();
  assert.ok(panelTitles.includes('复制图片'));
  assert.ok(panelTitles.includes('下载图片'));
  assert.ok(panelTitles.includes('圈注 / 旋转 / 打码'));
  assert.ok(panelTitles.includes('复制文件路径'));
  assert.ok(panelTitles.includes('复制文件名'));

  await page.locator('.menu.img-ctx-menu .menu-item', { hasText: '复制图片' }).click();
  await page.waitForFunction((n) => window.__desktopCopyCalls.length === n + 1, callsBeforePanelCopy, { timeout: 5000 });

  await page.locator('.panel .pn-img').click({ button: 'right' });
  await page.locator('.menu.img-ctx-menu').waitFor({ timeout: 3000 });
  await page.locator('.menu.img-ctx-menu .menu-item', { hasText: '圈注 / 旋转 / 打码' }).click();
  await page.locator('.imga-overlay .imga-canvas-draw').waitFor({ timeout: 5000 });
  await page.locator('[data-imga="close"]').click();
  await page.locator('.imga-overlay').waitFor({ state: 'detached', timeout: 5000 });

  assert.deepEqual(errors, []);
});
