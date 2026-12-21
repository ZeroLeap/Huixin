'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('MH.route avoids deep host.cloneNode(true) leave-ghost and uses zero-reflow alternating view-enter classes', () => {
  const coreSrc = read('v05/js/core.js');
  const routeStart = coreSrc.indexOf('MH.route = function');
  const routeEnd = coreSrc.indexOf("window.addEventListener('hashchange'", routeStart);
  assert.ok(routeStart > 0 && routeEnd > routeStart);
  const routeFn = coreSrc.slice(routeStart, routeEnd);
  assert.doesNotMatch(routeFn, /host\.cloneNode\(true\)/, 'route switch must not deep-clone entire #view DOM');
  assert.doesNotMatch(routeFn, /void\s+host\.offsetWidth/, 'route switch must not force synchronous reflow');
  assert.match(routeFn, /view-enter-/);
  const motionCss = read('v05/css/motion.css');
  assert.match(motionCss, /#view\.view-enter\.view-enter-b/);
});

test('diff.renderFile defers heavy diff table generation for collapsed files and hydrates on expand', () => {
  const diffSrc = read('v05/js/diff.js');
  const MH = { esc: (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])), icon: () => '<i></i>', actions: {}, motion: { reduced: () => true } };
  vm.runInNewContext(diffSrc, { window: { MH }, MH });
  const file = {
    path: 'app/lib/relay.js',
    status: 'modified',
    adds: 2,
    dels: 1,
    hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 3, lines: [
      { type: 'ctx', oldNo: 1, newNo: 1, text: 'const a = 1;' },
      { type: 'del', oldNo: 2, newNo: null, text: 'const b = 2;' },
      { type: 'add', oldNo: null, newNo: 2, text: 'const b = 3;' },
      { type: 'add', oldNo: null, newNo: 3, text: 'const c = 4;' },
    ] }],
  };
  const collapsedHtml = MH.diff.renderFile(file, { collapsed: true });
  assert.match(collapsedHtml, /data-diff-lazy="df_\d+"/);
  assert.doesNotMatch(collapsedHtml, /<table class="diff-table"/, 'collapsed diff file should not eagerly build full diff table DOM');

  const key = /data-diff-lazy="(df_\d+)"/.exec(collapsedHtml)[1];
  const fakeBody = { dataset: { diffLazy: key }, innerHTML: '' };
  assert.equal(MH.diff.hydrateBody(fakeBody), true);
  assert.equal(fakeBody.dataset.diffLazy, undefined);
  assert.match(fakeBody.innerHTML, /<table class="diff-table"/);
  assert.match(fakeBody.innerHTML, /const c = 4;/);
});

test('sidebar omits hidden subtrees inside collapsed projects and archived groups while keeping data-psig fast-skip', () => {
  const shellSrc = read('v05/js/shell.js');
  assert.match(shellSrc, /data-psig="/);
  assert.match(shellSrc, /current\.dataset\.psig === next\.dataset\.psig/);
  assert.match(shellSrc, /function fastSyncSidebarActive\(/);
  assert.match(shellSrc, /if \(open\) \{\s*\r?\n\s*const page =/);
});

test('view-thread maintains bounded LRU detached block DOM cache, progressive cold mount, and off-screen content-visibility', () => {
  const threadSrc = read('v05/js/view-thread.js');
  assert.match(threadSrc, /const blockDomCache = new Map\(\)/);
  assert.match(threadSrc, /function scheduleBackfill\(/);
  assert.match(threadSrc, /createDocumentFragment\(\)/);
  const threadCss = read('v05/css/thread.css');
  assert.match(threadCss, /content-visibility:\s*auto/);
  assert.match(threadCss, /\.art-code \.cv-chunk/);
});

test('panel memoizes fileFacts and turnsBundle, avoids open() double-render, and defers route sync render', () => {
  const panelSrc = read('v05/js/panel.js');
  assert.match(panelSrc, /const fileFactsCache = new WeakMap\(\)/);
  assert.match(panelSrc, /const turnsMemoCache = new WeakMap\(\)/);
  const open = panelSrc.match(/function open\(sessionId, tab, opts\) \{[\s\S]*?\n  \}/)?.[0] || '';
  assert.match(open, /sync\(\{ skipRender: true, manualOpen: true \}\);\s*\r?\n\s*render\(true\);/);
  assert.equal(open.match(/\brender\(/g)?.length, 1, 'opening a split panel should render only once');
  assert.match(panelSrc, /if \(show && !\(opts && opts\.skipRender\)\)/);
  assert.match(panelSrc, /MH\.on\('route', \(\) => sync\(\{ deferRender: true \}\)\)/);
  const ovSrc = read('v05/js/overview.js');
  assert.match(ovSrc, /markImageFailed/);
});

test('M.watch sends knownRev for hydrated sessions and handles session-unchanged without resync', async () => {
  const modelSrc = read('v05/js/model.js');
  const streams = [];
  const gets = [];
  const listeners = new Map();
  const MH = {
    state: { route: { name: 'home', params: {} } },
    api: {
      get: async (u) => { gets.push(u); return {}; },
      stream: (u, handlers) => { streams.push({ u, handlers }); return () => {}; },
      qs: () => '',
    },
    on: (e, fn) => { const l = listeners.get(e) || []; l.push(fn); listeners.set(e, l); return () => {}; },
    emit: (e, v) => { for (const fn of listeners.get(e) || []) fn(v); },
    save: () => {},
  };
  vm.runInNewContext(modelSrc, {
    window: { MH }, document: { addEventListener: () => {}, hidden: false },
    localStorage: { getItem: () => null }, setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 1, clearInterval: () => {}, console,
  });
  const M = MH.model;
  M.sessions.push({ id: 's_cached', rev: 42, messages: [], updatedAt: '2026-12-03T00:00:00Z' });
  M.watch('s_cached');
  assert.equal(streams.length, 1);
  assert.match(streams[0].u, /knownRev=42/);
  streams[0].handlers['session-unchanged']({ id: 's_cached', rev: 42 });
  await Promise.resolve();
  assert.equal(gets.length, 0, 'matching session-unchanged must not trigger full GET resync');
  streams[0].handlers['session-unchanged']({ id: 's_cached', rev: 43 });
  await Promise.resolve();
  assert.equal(gets.length, 1, 'mismatched rev in session-unchanged must trigger safety resync');
});
