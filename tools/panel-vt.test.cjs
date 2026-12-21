'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const window = { MH: {} };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../v05/js/panel-vt.js'), 'utf8'), { window });
const { screen, key } = window.MH.panelVT;
const csi = '\x1b[';

test('CR progress, cursor address and line/display erase project the final state', () => {
  assert.equal(screen('working\rDone' + csi + 'K'), 'Done');
  assert.equal(screen('abcd\r\nxyz' + csi + '1;3H' + '!'), 'ab!d\nxyz');
  assert.equal(screen('stale\r\nline' + csi + '2J' + csi + 'Hnew'), 'new');
  assert.equal(screen('two' + csi + 's' + csi + '5;5H!' + csi + 'u!'), 'two!\n\n\n\n    !');
});

test('full screen redraw and alternate buffer restore the primary cursor', () => {
  const full = 'shell> ' + csi + '?1049h' + csi + '2J' + 'Swarm' + csi + '2;1H选择';
  assert.equal(screen(full), 'Swarm\n选择');
  assert.equal(screen(full + csi + '?1049l' + 'done'), 'shell> done');
});

test('wide and combining characters occupy the correct columns and wrap at the edge', () => {
  assert.equal(screen('你a' + csi + '1;2Hx'), ' xa');
  assert.equal(screen('e\u0301你Z', { cols: 3, rows: 3 }), 'e\u0301你\nZ');
  assert.equal(screen('abc你', { cols: 4, rows: 3 }), 'abc\n你');
  assert.equal(screen('a\tb'), 'a       b');
});

test('scrolling is restricted to the active vertical margins', () => {
  assert.equal(screen('heading\r\na\r\nb\r\nc' + csi + '2;3r' + csi + '3;1H\r\nnew', { cols: 9, rows: 4 }),
    'heading\nb\nnew\nc');
  assert.equal(screen('aaaaaaaaa', { cols: 3, rows: 2 }), 'aaa\naaa');
});

test('SGR, OSC, DCS, partial and long sequences are never displayed as instructions', () => {
  assert.equal(screen(csi + '31mred' + csi + '0m' + '\x1b]52;c;synthetic\x07' + ' ' + '\x1bPstuff\x1b\\' + 'ok'), 'red ok');
  assert.equal(screen('X\x1b]0;unfinished'), 'X');
  assert.equal(screen('X' + csi + '999999999;'), 'X');
  assert.equal(screen('visible' + csi + '8'.repeat(50000) + 'H'), 'visible');
  assert.equal(screen('a'.repeat(300000), { cols: 2, rows: 2 }), 'aa\naa');
});

test('common PTY key encodings and OS/IME ownership', () => {
  assert.equal(key({ key: 'c', ctrlKey: true }), '\x03');
  assert.equal(key({ key: 'C', ctrlKey: true, shiftKey: true }), null);
  assert.equal(key({ key: 'ArrowDown' }), csi + 'B');
  assert.equal(key({ key: 'ArrowRight', ctrlKey: true }), csi + '1;5C');
  assert.equal(key({ key: 'Delete' }), csi + '3~');
  assert.equal(key({ key: 'F2' }), '\x1bOQ');
  assert.equal(key({ key: 'F12', altKey: true }), csi + '24;3~');
  assert.equal(key({ key: 'Enter' }), '\r');
  assert.equal(key({ key: 'Tab', shiftKey: true }), csi + 'Z');
  assert.equal(key({ key: 'Escape' }), '\x1b');
  assert.equal(key({ key: 'Process', isComposing: true }), null);
  assert.equal(key({ key: 'v', metaKey: true }), null);
  assert.equal(key({ key: '€', getModifierState: m => m === 'AltGraph' }), '€');
});
