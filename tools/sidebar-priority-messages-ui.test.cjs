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

function createFixture({ sessions = [], tasks = [], spaces = [], seen = {}, recentChatIds = [], activeId = null, sidebarView = 'messages' } = {}) {
  const spaceMap = new Map(spaces.map((sp) => [sp.id, sp]));
  const MH = {
    state: {
      route: activeId ? { name: 'task', params: { id: activeId } } : { name: 'home', params: {} },
      projOpen: {},
      projGroupByAgent: true,
      sidebarView,
      recentChatIds,
      space: null,
    },
    actions: {},
    views: {},
    esc,
    brandMark: () => '',
    icon: (n) => '<svg data-icon="' + esc(n) + '"></svg>',
    tile: (e) => '<i class="tile" data-agent="' + esc(e) + '"></i>',
    engineName: (e) => ({ antigravity: 'Antigravity', pi: 'Pi', codex: 'Codex' }[e] || e),
    ago: (iso) => {
      if (!iso) return '';
      const ms = Date.parse(iso);
      if (!Number.isFinite(ms)) return '';
      const diff = Date.now() - ms;
      if (diff < 60_000) return '刚刚';
      if (diff < 3_600_000) return Math.floor(diff / 60_000) + ' 分钟前';
      return iso.slice(5, 10);
    },
    kbd: () => '',
    save: noop,
    go: noop,
    toast: noop,
    renderSidebar: noop,
    emit: noop,
    on: () => noop,
    spaces: {
      current: () => null,
      byId: (id) => spaceMap.get(id) || null,
      inCurrent: (s) => !(s && s.spaceId && spaceMap.has(s.spaceId)),
      known: () => true,
      supported: () => true,
      list: () => spaces,
      spaceActivity: () => ({ wait: 0 }),
    },
    api: { get: async () => ({}), qs: () => '' },
  };
  vm.runInNewContext(read('model.js'), {
    window: { MH },
    document: { addEventListener: noop, hidden: false },
    localStorage: { getItem: () => null, setItem: noop },
    setTimeout: noop,
    clearTimeout: noop,
    setInterval: noop,
    clearInterval: noop,
    console,
  });
  const M = MH.model;
  M.kick = noop;
  M.sessions = sessions;
  M.tasks = tasks;
  M.ui = { seen: { ...seen } };

  const text = read('shell.js');
  const from = text.indexOf('  const ROW_LIMIT = 6;');
  const to = text.indexOf('  function sidebarSettings()', from);
  const env = { MH, M, esc };
  vm.runInNewContext(text.slice(from, to) + '\nthis.render = sidebarApp;', env);
  return { MH, M, render: () => env.render() };
}

test('bell priority list shows ALL running sessions across personal and team spaces and omits stale 11.18 ghosts', () => {
  const nowIso = new Date().toISOString();
  const staleNov18 = '2026-11-18T14:24:37.128Z';
  const staleNov02 = '2026-11-02T00:25:21.000Z';

  const f = createFixture({
    spaces: [
      { id: 'sp_fullstack', name: '示例开发小组' },
      { id: 'sp_news', name: '示例资讯' },
    ],
    recentChatIds: ['s_old_nov18', 's_run_team_1'],
    activeId: 's_run_team_2',
    sessions: [
      // Personal running session
      {
        id: 's_run_personal',
        title: 'Sample network check',
        project: 'D:\\synthetic\\样例\\运维',
        engine: 'antigravity',
        spaceId: null,
        busy: true,
        updatedAt: nowIso,
        lastActivityAt: nowIso,
        messages: [{ id: 'm1', role: 'agent', status: 'streaming', engine: 'antigravity', createdAt: nowIso }],
      },
      // Team space 1 running session (same title as team space 2!)
      {
        id: 's_run_team_1',
        title: '统一示例应用的列表布局，同时检查首屏渲染性能',
        project: 'D:\\synthetic\\工程\\彗心',
        engine: 'antigravity',
        spaceId: 'sp_fullstack',
        busy: true,
        updatedAt: nowIso,
        lastActivityAt: nowIso,
        messages: [{ id: 'm2', role: 'agent', status: 'streaming', engine: 'antigravity', createdAt: nowIso }],
      },
      // Team space 2 running session
      {
        id: 's_run_team_2',
        title: '统一示例应用的列表布局，同时检查首屏渲染性能',
        project: 'D:\\synthetic\\样例\\示例日报',
        engine: 'antigravity',
        spaceId: 'sp_news',
        busy: true,
        updatedAt: nowIso,
        lastActivityAt: nowIso,
        messages: [{ id: 'm3', role: 'agent', status: 'streaming', engine: 'antigravity', createdAt: nowIso }],
      },
      // Child sub-session of team session (must NOT duplicate!)
      {
        id: 's_child_sub',
        parentSessionId: 's_run_team_1',
        title: '子成员',
        project: 'D:\\synthetic\\工程\\彗心',
        engine: 'antigravity',
        spaceId: 'sp_fullstack',
        busy: true,
        updatedAt: nowIso,
        lastActivityAt: nowIso,
        messages: [{ id: 'm4', role: 'agent', status: 'streaming', engine: 'antigravity', createdAt: nowIso }],
      },
      // Stale Nov 18 failed session that was in recentChatIds
      {
        id: 's_old_nov18',
        title: '检查示例通知列表，清理过期提醒',
        project: 'D:\\synthetic\\工程\\彗心',
        engine: 'pi',
        spaceId: null,
        busy: false,
        unread: false,
        updatedAt: nowIso, // pin/unpin touched updatedAt, but lastActivityAt is Nov 18!
        lastActivityAt: staleNov18,
        messages: [{ id: 'm5', role: 'agent', status: 'failed', engine: 'pi', error: '429', createdAt: staleNov18 }],
      },
      // Ancient Nov 02 completed session without seen entry
      {
        id: 's_old_nov02',
        title: '历史压缩示例 2026-11-02',
        project: 'D:\\synthetic\\工程\\彗心',
        engine: 'codex',
        spaceId: null,
        busy: false,
        unread: false,
        updatedAt: staleNov02,
        lastActivityAt: staleNov02,
        messages: [{ id: 'm6', role: 'agent', status: 'completed', engine: 'codex', createdAt: staleNov02 }],
      },
    ],
  });

  const html = f.render();
  // All 3 top-level running sessions appear and are counted (not capped at 2, not filtered by spaceId!)
  assert.match(html, /3 运行中/);
  assert.match(html, /data-session="s_run_personal"/);
  assert.match(html, /data-session="s_run_team_1"/);
  assert.match(html, /data-session="s_run_team_2"/);
  // Child session must not appear separately
  assert.doesNotMatch(html, /data-session="s_child_sub"/);
  // Duplicate titles show project names so user can distinguish them
  assert.match(html, /彗心/);
  assert.match(html, /示例日报/);
  // Ancient Nov 18 & Nov 02 sessions must NOT appear in 优先对话
  assert.doesNotMatch(html, /data-session="s_old_nov18"/);
  assert.doesNotMatch(html, /data-session="s_old_nov02"/);
  assert.doesNotMatch(html, /检查示例通知列表/);
});

test('bell shows empty state and no notification dot when only stale sessions exist', () => {
  const staleNov18 = '2026-11-18T14:24:37.128Z';
  const f = createFixture({
    recentChatIds: ['s_old_nov18'],
    activeId: 's_old_nov18',
    sidebarView: 'messages',
    sessions: [
      {
        id: 's_old_nov18',
        title: '检查示例通知列表，清理过期提醒',
        project: 'D:\\synthetic\\工程\\彗心',
        engine: 'pi',
        spaceId: null,
        busy: false,
        unread: false,
        updatedAt: staleNov18,
        lastActivityAt: staleNov18,
        messages: [{ id: 'm5', role: 'agent', status: 'failed', engine: 'pi', error: '429', createdAt: staleNov18 }],
      },
    ],
  });

  const html = f.render();
  assert.match(html, /暂无进行中的对话/);
  assert.doesNotMatch(html, /sb-msg-dot/);
  assert.doesNotMatch(html, /data-session="s_old_nov18"/);
});

test('bell surfaces fresh unread reply and fresh unseen failure, and clears them once opened', () => {
  const recentIso = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const sessions = [
    {
      id: 's_fresh_done',
      title: '刚刚完成的任务',
      project: 'D:\\synthetic\\A',
      engine: 'antigravity',
      busy: false,
      unread: false,
      updatedAt: recentIso,
      lastActivityAt: recentIso,
      messages: [{ id: 'm1', role: 'agent', status: 'completed', engine: 'antigravity', createdAt: recentIso }],
    },
    {
      id: 's_fresh_fail',
      title: '刚刚失败的任务',
      project: 'D:\\synthetic\\B',
      engine: 'antigravity',
      busy: false,
      unread: false,
      updatedAt: recentIso,
      lastActivityAt: recentIso,
      messages: [{ id: 'm2', role: 'agent', status: 'failed', engine: 'antigravity', error: 'timeout', createdAt: recentIso }],
    },
  ];

  const unseen = createFixture({ sessions, sidebarView: 'messages' });
  const htmlBefore = unseen.render();
  assert.match(htmlBefore, /sb-msg-dot/);
  assert.match(htmlBefore, /data-session="s_fresh_done"/);
  assert.match(htmlBefore, /有新回复/);
  assert.match(htmlBefore, /data-session="s_fresh_fail"/);
  assert.match(htmlBefore, /运行失败/);

  const afterSeenIso = new Date().toISOString();
  const seen = createFixture({
    sessions,
    seen: { s_fresh_done: afterSeenIso, s_fresh_fail: afterSeenIso },
    sidebarView: 'messages',
  });
  const htmlAfter = seen.render();
  assert.match(htmlAfter, /暂无进行中的对话/);
  assert.doesNotMatch(htmlAfter, /sb-msg-dot/);
});
