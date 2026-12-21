'use strict';

// Synthetic host metadata only. No local plugin scanning or sidecar startup.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../v05/js/extensions-ui.js'), 'utf8');
const sample = (id, letter, fields = {}) => ({
  id, displayName: id, enabled: true, shortcut: ['Alt', 'Shift', letter], ...fields,
});

function fixture() {
  let entries = [], manager, dialog = false;
  const listeners = {}, requests = [];
  const MH = {
    modal(options) { manager = options; },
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
    ui: MH.extensions, requests,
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

test('an empty catalog offers only management and never captures a shortcut', async () => {
  const f = fixture();
  await f.load([]);
  const menu = f.ui.getMenuItems();
  assert.equal(menu.length, 1);
  assert.equal(menu[0].id, 'ext-manage');
  for (const letter of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') assert.equal(f.press(letter), false);
  assert.equal(f.manager, undefined);
  menu[0].run();
  assert.match(f.manager.title, /管理/);
  assert.deepEqual(f.requests, [['/api/extensions', 'GET']]);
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
