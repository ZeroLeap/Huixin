'use strict';

// Exercise both menu scripts with a synthetic desktop bridge and an empty catalog.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture(platform, isPackaged = false) {
  const classes = new Set(), bars = [], routes = [], calls = [];
  let dispatch, popup, requestClose, dialog;
  const nav = {
    querySelector: selector => selector === '.dk-menus' && bars.find(bar => bar.className === 'dk-menus'),
    appendChild: bar => bars.push(bar),
  };
  const document = {
    readyState: 'complete',
    documentElement: { classList: classes, dataset: {} },
    querySelector: selector => selector === '.chrome-nav' ? nav : null,
    querySelectorAll: () => [],
    getElementById: () => null,
    createElement: () => ({
      setAttribute() {},
      addEventListener(type, fn) { this[type] = fn; },
    }),
  };
  const MH = {
    state: { theme: 'system' },
    on(name, fn) { if (name === 'route') routes.push(fn); },
    actions: Object.fromEntries(['new-task', 'new-project', 'toggle-sidebar', 'unlisted'].map(name => [name, () => calls.push(name)])),
    menu: { open(_anchor, options) { popup = options; }, anchor: () => null },
    modal(options) { dialog = options; },
    palette: { open: () => calls.push('palette') },
    go: hash => calls.push(hash),
    setTheme: name => calls.push('theme-' + name),
    icon: () => '',
  };
  const mhDesktop = {
    platform, isPackaged,
    onAction(fn) { dispatch = fn; },
    cmd: name => calls.push('cmd-' + name),
    onClosePrompt(fn) { requestClose = fn; },
    respondClosePrompt(choice) { calls.push({ ...choice }); },
  };
  const context = vm.createContext({
    window: { MH, mhDesktop, addEventListener() {} }, document,
    MutationObserver: class { observe() {} },
    localStorage: { getItem: () => null },
    fetch: async () => ({ ok: true, json: async () => ({ extensions: [] }) }),
    setTimeout: fn => fn(),
  });
  for (const script of ['extensions-ui.js', 'desktop.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../v05/js', script), 'utf8'), context);
  }
  return {
    classes, bars, calls, dispatch,
    route: () => routes.forEach(fn => fn()),
    menuNames: () => Array.from(bars[0].innerHTML.matchAll(/data-dk="([^"]+)"/g), m => m[1]),
    open(key) {
      bars[0].click({ target: { closest: () => ({ dataset: { dk: key } }) } });
      return popup.items;
    },
    quit(statuses, checked = false) {
      MH.model = { tasks: statuses.map(status => ({ status })) };
      requestClose();
      const buttons = {
        '[data-quit]': document.createElement(),
        '[data-tray]': { addEventListener() {}, focus() {} },
        // Even a forged checked control must not cause a packaged app to send force.
        '[data-stop-backend]': { checked },
      };
      dialog.onMount({ querySelector: key => buttons[key] }, dialog.onClose);
      buttons['[data-quit]'].click();
      return dialog;
    },
  };
}

test('macOS keeps one dynamic extensions menu without Windows controls or duplicated application menus', () => {
  const f = fixture('darwin');
  f.route();
  assert.equal(f.classes.has('is-desktop'), false);
  assert.equal(f.bars.length, 1);
  assert.deepEqual(f.menuNames(), ['extensions']);
  assert.deepEqual(Array.from(f.open('extensions'), item => item.id), ['ext-market', 'ext-manage']);
  f.bars.length = 0;
  f.route();
  assert.equal(f.bars.length, 1);
  assert.deepEqual(f.menuNames(), ['extensions']);
});

test('native macOS actions and Windows menu items share the same renderer commands', () => {
  const mac = fixture('darwin'), win = fixture('win32');
  for (const [action, menu, item] of [
    ['new-task', 'file'], ['new-project', 'file'], ['toggle-sidebar', 'view', 'sidebar'],
    ['settings', 'file'], ['palette', 'help'], ['shortcuts', 'help', 'keys'],
    ['environment', 'help', 'env'], ['about', 'help'],
    ['theme-light', 'view', 'light'], ['theme-dark', 'view', 'dark'], ['theme-system', 'view', 'system'],
  ]) {
    mac.dispatch(action);
    win.open(menu).find(entry => entry.id === (item || action)).run();
  }
  assert.deepEqual(mac.calls, [
    'new-task', 'new-project', 'toggle-sidebar', '#/settings/general', 'palette',
    '#/settings/shortcuts', '#/settings/environment', '#/settings/about',
    'theme-light', 'theme-dark', 'theme-system',
  ]);
  assert.deepEqual(mac.calls, win.calls);
});

test('native actions ignore invalid values, arbitrary actions and privileged window commands', () => {
  const mac = fixture('darwin');
  for (const value of [null, ['new-task'], {}, 'constructor', '__proto__', 'unlisted', 'quit', 'devtools']) mac.dispatch(value);
  assert.deepEqual(mac.calls, []);
});

test('Windows keeps the full titlebar and only accepts its tray action', () => {
  const win = fixture('win32');
  assert.equal(win.classes.has('is-desktop'), true);
  assert.deepEqual(win.menuNames(), ['file', 'edit', 'view', 'extensions', 'help']);
  win.dispatch('new-task');
  win.dispatch('new-project');
  win.dispatch('theme-dark');
  assert.deepEqual(win.calls, ['new-task']);
});

test('packaged Windows can only request an idle shutdown, including when tasks are queued', () => {
  const win = fixture('win32', true);
  assert.equal(win.open('file').find(item => item.id === 'quit').title, '退出桌面端');
  const busy = win.quit(['running', 'queued', 'completed'], true);
  assert.doesNotMatch(busy.body, /data-stop-backend|结束当前任务/);
  assert.match(busy.body, /<b>2<\/b> 个任务正在执行或排队/);
  assert.match(busy.foot, /退出桌面端/);
  const idle = win.quit(['completed']);
  assert.doesNotMatch(idle.body, /data-stop-backend|dk-close-warn/);
  assert.deepEqual(win.calls, [
    { action: 'quit', remember: false, stopBackend: 'if-idle' },
    { action: 'quit', remember: false, stopBackend: 'if-idle' },
  ]);
});

test('development Windows preserves the explicit force choice while tasks are running', () => {
  const win = fixture('win32');
  assert.equal(win.open('file').find(item => item.id === 'quit').title, '完全退出彗心');
  assert.match(win.quit(['running']).body, /data-stop-backend/);
  win.quit(['starting'], true);
  win.quit([]);
  assert.deepEqual(win.calls.map(choice => choice.stopBackend), ['none', 'force', 'if-idle']);
});
