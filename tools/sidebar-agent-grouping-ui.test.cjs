'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const base = path.join(__dirname, '../v05');
const read = (name) => fs.readFileSync(path.join(base, 'js', name), 'utf8');
const noop = () => {};
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function fixture(get = async () => ({ groups: [], items: [] })) {
  const calls = [], listeners = new Map();
  const MH = {
    state: { route: { name: 'home', params: {} }, projOpen: {}, projGroupByAgent: true },
    actions: {}, views: {}, esc, brandMark: () => '',
    icon: (n) => '<svg data-icon="' + esc(n) + '"></svg>',
    tile: (e) => '<i class="tile" data-agent="' + esc(e) + '"></i>',
    kbd: () => '', save: noop, go: noop, toast: noop, renderSidebar: noop,
    emit(e, v) { for (const fn of listeners.get(e) || []) fn(v); },
    on(e, fn) { const list = listeners.get(e) || []; list.push(fn); listeners.set(e, list); return noop; },
    api: {
      get: async (route) => { calls.push(['GET', route]); return get(route); },
      qs: (p) => { const q = new URLSearchParams(Object.entries(p).filter(([, v]) => v != null && v !== '')); return String(q) ? '?' + q : ''; }
    }
  };
  vm.runInNewContext(read('model.js'), {
    window: { MH }, document: { addEventListener: noop, hidden: false },
    localStorage: { getItem: () => null }, setTimeout: noop, clearTimeout: noop, setInterval: noop, clearInterval: noop, console
  });
  MH.model.kick = noop;
  return { MH, M: MH.model, calls };
}

function mountShell(f) {
  const text = read('shell.js');
  const from = text.indexOf('  const ROW_LIMIT = 6;'), to = text.indexOf('  function sidebarSettings()', from);
  const env = { MH: f.MH, M: f.M, esc };
  vm.runInNewContext(text.slice(from, to) + '\nthis.render=sidebarApp; this.projects=projectsHtml; this.status=nativeHistoryStatusHtml;', env);
  const actFrom = text.indexOf("  A['toggle-proj-group-mode'] ="), actTo = text.indexOf("  A['new-task-in'] =", actFrom);
  vm.runInNewContext(text.slice(actFrom, actTo), { MH: f.MH, M: f.M, A: f.MH.actions, showAll: {}, ROW_LIMIT: 6 });
  return env;
}

test('project groups conversations by Agent sorted by latest activity, with one-click toggle to chronological mode', async () => {
  const proj = 'D:/Work/MultiAgent';
  const key = 'np_' + '1'.repeat(64);
  const f = fixture(async (route) => {
    if (route.includes('engine=dsh')) {
      return {
        groups: [{ key, project: proj, title: 'MultiAgent', count: 5, updatedAt: '2026-11-19T10:00:00Z', engines: [
          { engine: 'antigravity', count: 2, updatedAt: '2026-11-19T10:00:00Z' },
          { engine: 'dsh', count: 2, updatedAt: '2026-11-19T09:00:00Z' },
          { engine: 'cursor', count: 1, updatedAt: '2026-11-19T08:00:00Z' }
        ] }],
        items: [
          { id: 'nh_dsh1', engine: 'dsh', nativeId: 'd1', title: 'DSH chat 1', project: proj, projectKey: key, updatedAt: '2026-11-19T09:00:00Z', canResume: false }
        ]
      };
    }
    return {
      groups: [{ key, project: proj, title: 'MultiAgent', count: 5, updatedAt: '2026-11-19T10:00:00Z', engines: [
        { engine: 'antigravity', count: 2, updatedAt: '2026-11-19T10:00:00Z' },
        { engine: 'dsh', count: 2, updatedAt: '2026-11-19T09:00:00Z' },
        { engine: 'cursor', count: 1, updatedAt: '2026-11-19T08:00:00Z' }
      ] }],
      items: [
        { id: 'nh_agy1', engine: 'antigravity', nativeId: 'a1', title: 'AGY newest', project: proj, projectKey: key, updatedAt: '2026-11-19T10:00:00Z', canResume: false },
        { id: 'nh_cur1', engine: 'cursor', nativeId: 'c1', title: 'Cursor older', project: proj, projectKey: key, updatedAt: '2026-11-19T08:00:00Z', canResume: false }
      ]
    };
  });
  await f.M.loadNativeSessions();
  const g = f.M.sidebarProjectGroups()[0];
  const buckets = f.M.sidebarProjectAgentGroups(g, null);
  assert.deepEqual(Array.from(buckets, (b) => [b.engine, b.count]), [['antigravity', 2], ['dsh', 2], ['cursor', 1]]);

  const sh = mountShell(f);
  const groupedHtml = sh.render();
  assert.match(groupedHtml, /data-action="toggle-proj-group-mode"/);
  assert.match(groupedHtml, />按Agent</);
  assert.match(groupedHtml, /data-engine="antigravity" data-open="true"/);
  // Unloaded DSH bucket shows collapsed with count 2 before click
  assert.match(groupedHtml, /data-engine="dsh" data-open="false"/);
  assert.match(groupedHtml, /DeepSeek/);

  // Expanding DSH triggers per-engine load and renders DSH chat
  f.MH.actions['toggle-proj-agent']({ dataset: { key: g.key, engine: 'dsh' }, getAttribute: () => 'false' });
  await new Promise((r) => setImmediate(r));
  assert.ok(f.calls.some(([, route]) => route.includes('engine=dsh')));
  const afterDsh = sh.projects();
  assert.match(afterDsh, /DSH chat 1/);

  // Toggle back to chronological flat mode
  f.MH.actions['toggle-proj-group-mode']({});
  assert.equal(f.MH.state.projGroupByAgent, false);
  const flatHtml = sh.render();
  assert.match(flatHtml, />按时间</);
  assert.doesNotMatch(flatHtml, /class="sb-agent-group"/);
});

test('silent background refresh after directory is loaded does not flash loading spinner', async () => {
  let resolveSecond;
  let count = 0;
  const f = fixture(() => ++count === 1
    ? Promise.resolve({ groups: [{ key: 'np_' + 'a'.repeat(64), project: 'D:/A', title: 'A', count: 1, updatedAt: '2026-11-19T00:00:00Z' }], items: [] })
    : new Promise((r) => { resolveSecond = r; }));
  await f.M.loadNativeSessions();
  const sh = mountShell(f);
  assert.equal(f.M.nativeSessionGroupsLoaded, true);
  // Simulate silent background refresh after TTL
  f.M.loadNativeSessions({ silent: true });
  assert.equal(f.M.nativeSessionsLoading, false);
  assert.doesNotMatch(sh.status(), /正在读取项目目录/);
  if (resolveSecond) resolveSecond({ groups: [], items: [] });
});
