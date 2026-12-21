'use strict';
// Run the actual entrypoints in a small Electron double. No device, profile,
// socket or login discovery is involved. Native menu rendering needs a Mac.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const desktop = path.resolve(__dirname, '../desktop');
const origin = 'http://127.0.0.1:29774/';

async function shell({ ownsWindow = true, shot = false, packaged = true, platform = 'darwin', statusCode = 501 } = {}) {
  const state = { windows: [], trayCount: 0, quits: 0, shutdown: [], actions: [] };
  const ipcMain = new EventEmitter();
  const app = Object.assign(new EventEmitter(), {
    isPackaged: packaged, setPath() {}, requestSingleInstanceLock: () => ownsWindow,
    whenReady: async () => {}, quit() { state.quits++; app.emit('before-quit'); },
  });
  class BrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      state.windows.push(this);
      this.opts = opts;
      this.visible = opts.show;
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: {}, getURL: () => this.url, send: (channel, value) => state.actions.push([channel, value]),
        reload: () => { this.reloaded = 'normal'; }, reloadIgnoringCache: () => { this.reloaded = 'hard'; },
      });
    }
    async loadURL(url) { this.url = url; }
    show() { this.visible = true; }
    hide() { this.visible = false; }
    focus() { this.focused = true; }
    removeMenu() { this.menuRemoved = true; }
    setBackgroundColor(color) { this.bg = color; }
    setTitleBarOverlay() { this.overlay = true; }
    isFullScreen() { return !!this.fullScreen; }
    setFullScreen(value) { this.fullScreen = value; }
    close() {
      let prevented = false;
      this.emit('close', { preventDefault() { prevented = true; } });
      if (!prevented) this.emit('closed');
      return prevented;
    }
  }
  const electron = {
    app, ipcMain, BrowserWindow,
    Tray: class { constructor() { state.trayCount++; } },
    Menu: { buildFromTemplate: items => items, setApplicationMenu(items) { state.menu = items; } },
  };
  const http = {
    request(options, callback) {
      const request = new EventEmitter();
      request.end = body => {
        state.shutdown.push([options.path, JSON.parse(body)]);
        const response = Object.assign(new EventEmitter(), { resume() {}, statusCode });
        callback(response);
        response.emit('end');
      };
      return request;
    },
  };
  const argv = ['Huixin', '--data-root=/synthetic', '--url=' + origin];
  if (shot) argv.push('--shot=/synthetic/shot.png');
  const modules = new Map([
    ['electron', electron], ['node:path', path.posix], ['node:buffer', require('node:buffer')],
    ['node:http', http], ['node:fs', { existsSync: () => false, readFileSync: () => '{}' }],
  ]);
  vm.runInNewContext(readFileSync(path.join(desktop, 'main.cjs'), 'utf8'), {
    __dirname: '/synthetic/desktop', process: { platform, argv }, URL,
    require(name) { assert.ok(modules.has(name), name); return modules.get(name); },
    setTimeout() {}, clearTimeout() {},
  });
  await Promise.resolve();
  const win = state.windows[0];
  const byKey = key => state.menu.flatMap(group => group.submenu || []).find(m => m.accelerator === 'Command+' + key);
  const ready = (frame = win.webContents.mainFrame) =>
    ipcMain.emit('mh-desktop:ready', { sender: win.webContents, senderFrame: frame });
  return { state, app, win, ipcMain, byKey, ready };
}

test('Mac uses a standard caption, native menus and the same isolated renderer', async () => {
  const { state, win, byKey } = await shell();
  assert.equal(win.opts.titleBarStyle, 'default');
  assert.equal(win.opts.titleBarOverlay, undefined);
  assert.equal(win.menuRemoved, undefined);
  assert.equal(state.trayCount, 0);
  assert.equal(win.opts.webPreferences.contextIsolation, true);
  assert.equal(win.opts.webPreferences.sandbox, true);
  assert.equal(win.opts.webPreferences.nodeIntegration, false);
  win.emit('ready-to-show');
  assert.equal(win.overlay, undefined);
  assert.ok(win.bg);
  assert.ok(state.menu.some(item => item.role === 'editMenu'));
  assert.ok(state.menu.some(item => item.role === 'windowMenu'));
  assert.equal(byKey('W').role, 'close');
  byKey('R').click();
  assert.equal(win.reloaded, 'normal');
  byKey('Shift+R').click();
  assert.equal(win.reloaded, 'hard');
});

test('workspace menu commands wait for the main page and keyboard actions run only once', async () => {
  const { state, win, ready, byKey } = await shell();
  byKey('N').click();
  ready({});
  assert.equal(state.actions.length, 0);
  ready();
  ready();
  assert.deepEqual(state.actions, [['mh-desktop:action', 'new-task']]);
  function press(key, extra = {}) {
    let count = 0;
    win.webContents.emit('before-input-event', { preventDefault() { count++; } },
      { type: 'keyDown', meta: true, key, ...extra });
    return count;
  }
  for (const [key, action] of [['b', 'toggle-sidebar'], ['k', 'palette'], [',', 'settings']]) {
    assert.ok(byKey(key.toUpperCase()));
    assert.equal(press(key), 1);
    assert.deepEqual(state.actions.at(-1), ['mh-desktop:action', action]);
  }
  assert.equal(press('n', { isAutoRepeat: true }), 1);
  for (const extra of [{ type: 'keyUp' }, { isComposing: true }, { meta: false, control: true }, { alt: true }, { shift: true }]) {
    assert.equal(press('n', extra), 0);
  }
  assert.equal(press('r'), 0);
  win.url = origin + 'other';
  byKey('N').click();
  win.url = 'https://example.invalid/';
  byKey('N').click();
  assert.equal(state.actions.length, 4);
});

test('red button hides the existing window, Dock activation restores it or recreates a destroyed window', async () => {
  const { state, win, app } = await shell();
  assert.equal(win.close(), true);
  win.emit('ready-to-show');
  assert.equal(win.visible, false);
  assert.equal(state.quits, 0);
  assert.equal(state.shutdown.length, 0);
  app.emit('activate');
  assert.equal(win.visible, true);
  assert.equal(win.focused, true);
  assert.equal(state.windows.length, 1);
  win.emit('closed');
  app.emit('window-all-closed');
  assert.equal(state.quits, 0);
  app.emit('activate');
  assert.equal(state.windows.length, 2);
  assert.equal(state.windows[1].url, origin);
});

test('an in-flight fullscreen exit cannot hide the window again after Dock activation', async () => {
  const { win, app } = await shell();
  win.fullScreen = true;
  win.close();
  assert.equal(win.fullScreen, false);
  app.emit('activate');
  win.emit('leave-full-screen');
  assert.equal(win.visible, true);
  win.fullScreen = true;
  win.close();
  win.emit('leave-full-screen');
  assert.equal(win.visible, false);
});

test('Command+Q quits the UI even if independent services reject idle shutdown and never requests force', async () => {
  const { state, app, win, byKey } = await shell();
  await byKey('Q').click();
  app.emit('activate');
  assert.equal(state.quits, 1);
  assert.equal(win.visible, false);
  assert.equal(win.close(), false);
  assert.deepEqual(state.shutdown, [['/api/app/shutdown', { force: false }]]);
});

test('the Dock and Command+Q request idle-only shutdown with either busy or idle tasks', async () => {
  for (const statusCode of [409, 202]) {
    const dock = await shell({ statusCode });
    let prevented = false;
    dock.app.emit('before-quit', { preventDefault() { prevented = true; } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(prevented, true);
    assert.equal(dock.state.quits, 1);
    assert.deepEqual(dock.state.shutdown, [['/api/app/shutdown', { force: false }]]);
    const menu = await shell({ statusCode });
    await menu.byKey('Q').click();
    assert.equal(menu.state.quits, 1);
    assert.deepEqual(menu.state.shutdown, dock.state.shutdown);
  }
});

test('Windows standalone refuses a forged force reply and the development confirmation remains available', async () => {
  for (const packaged of [true, false]) {
    const { win, ipcMain, state } = await shell({ platform: 'win32', packaged });
    const flags = Array.from(win.opts.webPreferences.additionalArguments);
    assert.deepEqual(flags, packaged ? ['--huixin-packaged'] : []);
    ipcMain.emit('mh-desktop:close-prompt-reply', { sender: win.webContents }, { action: 'quit', stopBackend: 'force' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(state.quits, 1);
    assert.deepEqual(state.shutdown, [['/api/app/shutdown', { force: !packaged }]]);
  }
});

test('a secondary launch and screenshot mode do not open on Dock activation', async () => {
  const other = await shell({ ownsWindow: false });
  other.app.emit('activate');
  assert.equal(other.state.windows.length, 0);
  const shot = await shell({ shot: true });
  shot.app.emit('activate');
  assert.equal(shot.win.visible, false);
  assert.equal(shot.state.menu, undefined);
});

test('macOS preload omits tray settings and retains local workspace actions', () => {
  for (const platform of ['darwin', 'win32']) {
    let api;
    const contextBridge = { exposeInMainWorld(name, value) { api = value; } };
    for (const packaged of [true, false]) {
      vm.runInNewContext(readFileSync(path.join(desktop, 'preload.cjs'), 'utf8'), {
        process: { platform, isMainFrame: true, argv: packaged ? ['--huixin-packaged'] : [] }, location: new URL(origin),
        require: () => ({ contextBridge, ipcRenderer: new EventEmitter() }),
      });
      assert.equal(api.isPackaged, packaged);
    }
    assert.equal(api.platform, platform);
    for (const name of ['pickFolder', 'onAction', 'browserLayout', 'ready']) assert.equal(typeof api[name], 'function');
    for (const name of ['getPrefs', 'setPrefs', 'onPrefs', 'onClosePrompt', 'setTrayStatus']) {
      assert.equal(typeof api[name], platform === 'darwin' ? 'undefined' : 'function');
    }
  }
});
