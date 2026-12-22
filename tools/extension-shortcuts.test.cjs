'use strict';

// Synthetic host metadata only. No local plugin scanning or sidecar startup.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../v05/js/extensions-ui.js'), 'utf8');
const cssSource = fs.readFileSync(path.join(__dirname, '../v05/css/extensions.css'), 'utf8');
const sample = (id, letter, fields = {}) => ({
  id, displayName: id, enabled: true, shortcut: ['Alt', 'Shift', letter], ...fields,
});

function fixture() {
  let entries = [], manager, dialog = false;
  const listeners = {}, requests = [], routes = [];
  const MH = {
    modal(options) { manager = options; },
    go(hash) { routes.push(hash); },
    isTyping: target => target?.isContentEditable || target?.tagName === 'INPUT',
  };
  const window = { MH, addEventListener(name, cb) { listeners[name] = cb; } };
  const document = {
    readyState: 'loading', addEventListener() {}, documentElement: {},
    getElementById: () => null, querySelectorAll: () => [],
    querySelector: selector => dialog && selector.includes('[role="dialog"]') ? {} : null,
  };
  vm.runInNewContext(source, {
    window, document, localStorage: { getItem: () => null },
    MutationObserver: class { observe() {} },
    fetch: async (url, options) => {
      requests.push([url, options.method]);
      return { ok: true, json: async () => ({ extensions: entries }) };
    },
  });
  return {
    ui: MH.extensions, requests, routes,
    get manager() { return manager; },
    showDialog() { dialog = true; },
    async load(list) { entries = list; await MH.extensions.refresh(); },
    press(key, event = {}) {
      let prevented = false;
      listeners.keydown({ altKey: true, shiftKey: true, key, preventDefault() { prevented = true; }, ...event });
      return prevented;
    },
  };
}

test('an empty catalog offers market & management entries and never captures a shortcut', async () => {
  const f = fixture();
  await f.load([]);
  const menu = f.ui.getMenuItems();
  assert.deepEqual(menu.map(item => item.id), ['ext-market', 'ext-manage']);
  for (const letter of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') assert.equal(f.press(letter), false);
  assert.equal(f.manager, undefined);
  menu[0].run();
  assert.deepEqual(f.routes, ['#/integrations']);
  menu[1].run();
  assert.match(f.manager.title, /管理/);
  assert.deepEqual(f.requests, [['/api/extensions', 'GET']]);
});

test('source labels, menu separator and clean visual guards stay consistent', async () => {
  const f = fixture();
  assert.equal(f.ui.sourceLabel('bundled'), '内置工具');
  assert.equal(f.ui.sourceLabel('huixin'), '彗心扩展');
  assert.equal(f.ui.sourceLabel('custom-sidecar'), '本地扩展');
  assert.equal(f.ui.sourceLabel('custom-web'), '网页工具');
  assert.equal(f.ui.sourceLabel('antigravity'), 'Antigravity');
  assert.equal(f.ui.sourceLabel('claude'), 'Claude');
  assert.equal(f.ui.sourceLabel('codex'), 'Codex');

  await f.load([sample('alpha', 'A')]);
  const menu = f.ui.getMenuItems();
  assert.deepEqual(menu.map(item => item.id || item.type), ['ext-alpha', 'sep', 'ext-market', 'ext-manage']);

  // Guard: no misleading Antigravity-only copy, no emoji icons, no blue-purple gradients
  assert.doesNotMatch(source, /扫描本机反重力插件|导入反重力插件目录/);
  assert.doesNotMatch(source + cssSource, /\p{Extended_Pictographic}/u);
  assert.doesNotMatch(cssSource, /linear-gradient\([^)]*(?:#[0-9a-f]{0,2}[5-9a-f]{2}[a-f0-9]{2}|purple|violet|indigo)/i);
  assert.match(cssSource, /prefers-reduced-motion:\s*reduce/);
});

test('openManager renders eco-market bridge, multi-source scan results and unified add tabs', async () => {
  let manager = null;
  const routes = [];
  let scanPayload = {
    dir: '/home/u/.huixin/extensions',
    dirs: [
      { source: 'huixin', label: '彗心扩展目录', dir: '/home/u/.huixin/extensions', exists: true },
      { source: 'antigravity', label: 'Antigravity 插件', dir: '/home/u/.gemini/config/plugins', exists: true },
      { source: 'claude', label: 'Claude 插件缓存', dir: '/home/u/.claude/plugins/cache', exists: true },
      { source: 'codex', label: 'Codex 插件缓存', dir: '/home/u/.codex/plugins/cache', exists: false },
    ],
    plugins: [
      { id: 'c1', displayName: 'Claude 工具', version: '1.0.0', source: 'claude', sourceLabel: 'Claude', dir: '/p/c1', alreadyInstalled: false },
      { id: 'h1', displayName: '彗心工具', version: '1.0.0', source: 'huixin', sourceLabel: '彗心扩展', dir: '/p/h1', alreadyInstalled: true, autoLoaded: true },
    ],
  };
  const MH = {
    modal(opts) { manager = opts; },
    go(hash) { routes.push(hash); },
    isTyping: () => false,
  };
  vm.runInNewContext(source, {
    window: { MH, addEventListener() {} },
    document: {
      readyState: 'loading', addEventListener() {}, documentElement: {},
      getElementById: () => null, querySelectorAll: () => [], querySelector: () => null,
    },
    localStorage: { getItem: () => null },
    MutationObserver: class { observe() {} },
    fetch: async (url) => ({
      ok: true,
      json: async () => (url === '/api/extensions/scan'
        ? scanPayload
        : { extensions: [], huixinExtensionsDir: '/home/u/.huixin/extensions', scanDirs: scanPayload.dirs }),
    }),
  });

  MH.extensions.openManager();
  assert.ok(manager && typeof manager.onMount === 'function');
  assert.match(manager.foot, /扫描本机扩展/);

  let closed = false;
  const handlers = { root: {}, scan: {} };
  const rootEl = {
    innerHTML: '',
    addEventListener(type, fn) { handlers.root[type] = fn; },
    querySelector: () => null,
  };
  const scanLabel = { textContent: '扫描本机扩展' };
  const scanBtn = {
    disabled: false,
    querySelector: () => scanLabel,
    addEventListener(type, fn) { handlers.scan[type] = fn; },
  };
  const dlg = {
    querySelector(sel) {
      if (sel === '#extMgrRoot') return rootEl;
      if (sel === '[data-ext-scan]') return scanBtn;
      if (sel === '[data-close]') return { click() { closed = true; } };
      return null;
    },
  };
  manager.onMount(dlg);
  await new Promise(r => setImmediate(r));

  assert.match(rootEl.innerHTML, /前往插件与生态市场（Skill \/ MCP \/ 市场）/);
  assert.match(rootEl.innerHTML, /导入本地扩展目录/);
  assert.match(rootEl.innerHTML, /添加网页工具/);
  assert.match(rootEl.innerHTML, /huixin-ext\.json/);
  assert.match(rootEl.innerHTML, /sidecar\.json/);

  // Trigger multi-source scan
  await handlers.scan.click();
  assert.match(rootEl.innerHTML, /Claude 工具/);
  assert.match(rootEl.innerHTML, /彗心扩展目录/);
  assert.match(rootEl.innerHTML, /Claude 插件缓存/);
  assert.match(rootEl.innerHTML, /Codex 插件缓存/);

  // Trigger switch to web tab
  await handlers.root.click({
    target: { closest: sel => sel === '[data-m-mode]' ? { dataset: { mMode: 'web' } } : null },
  });
  assert.match(rootEl.innerHTML, /extWebUrl/);

  // Trigger eco-market shortcut button
  await handlers.root.click({
    target: { closest: sel => sel === '[data-m-go-market]' ? {} : null },
  });
  assert.equal(closed, true);
  assert.deepEqual(routes, ['#/integrations']);
});

test('only the current explicit shortcut can open and close its owner', async () => {
  const f = fixture();
  await f.load([sample('first', 'D'), sample('notes', 'N')]);
  const menu = f.ui.getMenuItems();
  assert.deepEqual(menu[1].kbd, ['Alt', 'Shift', 'N']);
  assert.equal(f.press('n'), true);
  assert.equal(f.ui.activeId(), 'notes');
  assert.equal(f.ui.isOpen(), true);
  assert.equal(f.press('N'), true);
  assert.equal(f.ui.isOpen(), false);
  menu[0].run();
  await f.load([]);
  assert.equal(f.ui.isOpen(), false);
  assert.equal(f.press('D'), false);
  await f.load([sample('other', 'N')]);
  menu[0].run();
  assert.equal(f.ui.isOpen(), false);
  assert.equal(f.press('N'), true);
  assert.equal(f.ui.activeId(), 'other');
});

test('disabled, missing, conflicting, malformed and browser shortcuts stay inactive', async () => {
  const f = fixture();
  await f.load([
    sample('disabled', 'Q', { enabled: false }), sample('missing', 'W', { missing: true }),
    sample('one', 'X'), sample('two', 'X'), sample('three', 'X'),
    sample('malformed', 'A', { shortcut: 'Alt+Shift+A' }), sample('browser', 'T'),
    sample('other-modifier', 'V', { shortcut: ['Ctrl', 'Shift', 'V'] }),
  ]);
  assert.ok(f.ui.getMenuItems().every(item => !item.kbd));
  for (const key of 'QWXATV') assert.equal(f.press(key), false);
  assert.equal(f.ui.isOpen(), false);
  f.ui.getMenuItems().find(item => item.id === 'ext-browser').run();
  assert.equal(f.ui.activeId(), 'browser');
});

test('editing, composition, repeat, other modifiers and dialogs retain their keys', async () => {
  const f = fixture();
  await f.load([sample('notes', 'N')]);
  for (const event of [
    { target: { tagName: 'INPUT' } }, { target: { isContentEditable: true } },
    { isComposing: true }, { keyCode: 229 }, { repeat: true }, { defaultPrevented: true },
    { altKey: false }, { shiftKey: false }, { ctrlKey: true }, { metaKey: true },
  ]) assert.equal(f.press('N', event), false);
  f.showDialog();
  assert.equal(f.press('N'), false);
  assert.equal(f.ui.isOpen(), false);
});
