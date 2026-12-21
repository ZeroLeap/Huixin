'use strict';
// Verifies:
// 1) All MH.toast notifications default cleanly to the TOP region (.toast-region.is-top), never bottom composer.
// 2) composer.flash routes through top MH.toast.
// 3) view-thread stopMeta avoids rebuilding historical completed messages when stopState flips to 'stopping'.
// 4) M.stop supports per-lane scoped stop (laneSessionId + expectedTaskId) and never cancels queued user group follow-ups.
// 5) agent-view renders per-member inline stop button (.am-lane-stop) for live group-lane replies.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

test('MH.toast defaults to top region (.toast-region.is-top) across all callers without explicit position', () => {
  const core = read('v05/js/core.js');
  const a = core.indexOf('  /* ================= 通知 ================= */');
  const b = core.indexOf('  /* =================', a + 20);
  assert.ok(a >= 0 && b > a);

  const regions = {};
  const makeNode = (tag) => ({
    tag, className: '', dataset: {}, children: [], listeners: {}, attrs: {},
    classList: { items: new Set(), add(c) { this.items.add(c); }, contains(c) { return this.items.has(c); } },
    setAttribute(k, v) { this.attrs[k] = v; },
    addEventListener(k, fn) { (this.listeners[k] ||= []).push(fn); },
    appendChild(c) { c._parent = this; this.children.push(c); return c; },
    remove() { if (this._parent) this._parent.children = this._parent.children.filter((x) => x !== this); },
    contains(target) { return target === this; },
    querySelector: () => null,
    get firstElementChild() { return this.children[0] || null; }
  });
  const document = {
    body: { appendChild(r) { regions[r.className] = r; return r; } },
    createElement: makeNode,
    addEventListener() {},
    removeEventListener() {},
  };
  const MH = {
    icon: () => '',
    $(sel) { return sel === '.toast-region.is-top' ? regions['toast-region is-top'] || null : regions['toast-region'] || null; },
  };
  vm.runInNewContext(core.slice(a, b), {
    MH, esc: String, document, setTimeout: () => 1, clearTimeout: () => {},
  });

  MH.toast('普通通知默认在顶部');
  MH.toast('带图标通知也在顶部', { icon: 'info' });
  assert.ok(regions['toast-region is-top'], 'top toast region must be created by default');
  assert.equal(regions['toast-region'], undefined, 'bottom toast region must NOT be created by default');
  assert.equal(regions['toast-region is-top'].children.length, 2);

  // Explicit opt-out remains compatible if ever requested
  MH.toast('显式底部', { position: 'bottom' });
  assert.ok(regions['toast-region']);
  assert.equal(regions['toast-region'].children.length, 1);
});

test('composer.flash delegates to top MH.toast and components.css shifts top toasts below offline-bar', () => {
  const compJs = read('v05/js/composer.js');
  assert.match(compJs, /function flash\(text\)\s*\{\s*if \(typeof MH !== 'undefined' && typeof MH\.toast === 'function'\)\s*\{\s*MH\.toast\(text,\s*\{\s*key:\s*'cmp-flash',\s*position:\s*'top'/);
  const compCss = read('v05/css/components.css');
  assert.match(compCss, /(?:body\.has-offline-bar|body:has\(#offline-bar:not\(\.is-leaving\)\))\s*\.toast-region\.is-top/);
  const polishCss = read('v05/css/polish.css');
  const toastRule = polishCss.slice(polishCss.indexOf('/* 悬浮通知胶囊'), polishCss.indexOf('/* shell.css 之后补强'));
  assert.doesNotMatch(toastRule, /backdrop-filter\s*:/, 'toast must avoid permanent backdrop-filter');
});

function stopFixture(transport) {
  const posts = [];
  const MH = {
    esc: String, rich: String, icon: () => '', tile: () => '', sym: () => '',
    engineName: String, effortLabel: String, modeLabel: String, duration: String,
    tokens: String, promptTokens: () => 0, basename: String,
    emit: () => {}, on: () => () => {}, state: { space: 'sp_1' },
    api: {
      get: async (route) => {
        if (String(route).includes('/tasks')) return { tasks: MH.model.tasks.slice() };
        if (String(route).includes('/sessions')) return { sessions: MH.model.sessions.slice() };
        return {};
      },
      post: async (url, body) => { posts.push({ url, body }); return { requested: true, confirmed: false }; },
      patch: async () => ({}), del: async () => ({}), qs: () => '',
    },
  };
  const ctx = {
    window: { MH }, MH,
    document: { hidden: false, addEventListener: () => {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    URL: { createObjectURL: () => '', revokeObjectURL: () => {} },
    Number, Date, Set, Map, WeakMap, Math, Object, Array, String, Boolean, JSON, Promise, RegExp, Error,
    setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    performance: { now: () => 1000 }, console,
  };
  if (transport) {
    Object.assign(ctx, transport, { AbortController });
    vm.runInNewContext(read('v05/js/api.js'), ctx);
  }
  vm.runInNewContext(read('v05/js/model.js'), ctx);
  const M = MH.model;
  if (transport) M.kick = () => {};
  return { M, MH, posts };
}

test('M.stop sends exact task scope, supports per-lane stop, and never cancels queued user group follow-ups', async () => {
  const { M, posts } = stopFixture();
  const parent = {
    id: 's_parent',
    engine: 'codex',
    busy: true,
    stopState: null,
    groupLanes: { m_codex: 's_lane_codex', m_agy: 's_lane_agy' },
    messages: [
      { id: 'm_c1', role: 'agent', laneSessionId: 's_lane_codex', taskId: 't_c1', status: 'streaming', engine: 'codex' },
      { id: 'm_a2', role: 'agent', laneSessionId: 's_lane_agy', taskId: 't_a2', status: 'streaming', engine: 'antigravity' },
    ],
  };
  M.sessions = [parent];
  M.tasks = [
    { id: 't_c1', sessionId: 's_lane_codex', status: 'running', groupTurn: { roundId: 'r1', kind: 'broadcast' } },
    { id: 't_a2', sessionId: 's_lane_agy', status: 'running', groupTurn: { roundId: 'r2', kind: 'initial' } },
    { id: 't_user_q', sessionId: 's_lane_agy', status: 'queued', groupTurn: { roundId: 'r3', kind: 'initial' } },
    { id: 't_handoff_q', sessionId: 's_lane_codex', status: 'queued', groupTurn: { roundId: 'r1', kind: 'handoff' } },
  ];

  // Per-lane stop on Codex touches ONLY Codex, keeps Antigravity streaming and user queued task queued
  await M.stop('s_parent', { laneSessionId: 's_lane_codex', taskId: 't_c1' });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, '/api/sessions/s_parent/stop');
  assert.deepEqual(JSON.parse(JSON.stringify(posts[0].body)), { laneSessionId: 's_lane_codex', expectedTaskId: 't_c1' });
  assert.equal(parent.messages[0].status, 'stopping');
  assert.equal(parent.messages[1].status, 'streaming', 'sibling lane must stay streaming');
  assert.equal(parent.stopState, null, 'parent must NOT enter stopping while sibling lane is actively streaming');
  assert.equal(M.tasks[2].status, 'queued', 'user follow-up queued on lane must NEVER be cancelled');

  // Broad stop on parent captures active task IDs and cancels auto-handoff only, preserving user queued task
  await M.stop('s_parent');
  assert.equal(posts.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(posts[1].body.expectedTaskIds)), ['t_a2']);
  assert.equal(M.tasks[2].status, 'queued', 'broad group stop must preserve user-queued follow-up');
  assert.equal(M.tasks[3].status, 'cancelled', 'broad group stop may cancel auto-handoff queue');
});

for (const lane of [null, 'lane']) {
  test('M.stop isolates a late rejection from a new execution on the same ' + (lane || 'session'), async () => {
    const { M, MH, posts } = stopFixture();
    MH.api.post = (url, body) => new Promise((resolve, reject) => posts.push({ body, resolve, reject }));
    const s = { id: 's', busy: true, groupLanes: lane ? { member: lane } : {}, messages: [] };
    M.sessions = [s];
    const start = (id) => {
      s.stopState = null;
      s.messages.push({ id: 'm_' + id, taskId: id, laneSessionId: lane, role: 'agent', status: 'streaming' });
      M.tasks = [{ id, sessionId: lane || s.id, status: 'running' }];
      return lane ? { laneSessionId: lane, taskId: id } : undefined;
    };
    const first = start('a');
    const a = M.stop(s.id, first);
    assert.equal(M.stoppingInFlight(s.id, lane), true);
    assert.equal(M.stop(s.id, first), a);
    s.messages[0].status = 'interrupted';
    const second = start('b');
    assert.equal(M.stoppingInFlight(s.id, lane), false, 'old turn must not disable the new stop button');
    const b = M.stop(s.id, second);
    assert.equal(posts.length, 2);
    assert.deepEqual(JSON.parse(JSON.stringify(posts[1].body)), lane
      ? { laneSessionId: lane, expectedTaskId: 'b' } : { expectedTaskIds: ['b'] });
    posts[0].reject(new Error('late rejection'));
    await assert.rejects(a, /late rejection/);
    assert.equal(s.stopState, 'stopping');
    assert.equal(s.messages[1].status, 'stopping');
    assert.equal(M.stoppingInFlight(s.id, lane), true);
    assert.equal(M.stop(s.id, second), b);
    assert.equal(posts.length, 2);
    posts[1].resolve({ confirmed: true });
    await b;
    assert.equal(M.stoppingInFlight(s.id, lane), false);
  });
}

test('M.stop bounds a hung fetch and allows a scoped retry without leaving optimistic task state behind', async () => {
  let timer;
  const calls = [];
  const { M } = stopFixture({
    fetch(url, init) { calls.push(init); return new Promise(() => {}); },
    setTimeout(fn, ms) { timer = { fn, ms }; return 1; },
  });
  const s = { id: 's', busy: true, stopState: null, messages: [{ role: 'agent', taskId: 'a', status: 'streaming' }] };
  M.sessions = [s];
  M.tasks = [{ id: 'a', sessionId: 's', status: 'running' }];
  for (let i = 0; i < 2; i++) {
    const stopped = M.stop(s.id);
    assert.ok(timer && timer.ms > 0 && timer.ms <= 30000);
    timer.fn();
    await assert.rejects(stopped, { code: 'LOCAL_REQUEST_TIMEOUT' });
    assert.equal(calls[i].signal.aborted, true);
    assert.deepEqual(JSON.parse(calls[i].body), { expectedTaskIds: ['a'] });
    assert.equal(M.stoppingInFlight(s.id), false);
    assert.equal(s.stopState, null);
    assert.equal(s.messages[0].status, 'streaming');
    assert.deepEqual(M.tasks[0], { id: 'a', sessionId: 's', status: 'running' });
  }
});

test('M.stop does not broaden expectedTaskIds or leave a targeted failure stuck when another member runs', async () => {
  const { M, MH } = stopFixture();
  const s = { id: 's', busy: true, stopState: null, groupLanes: { a: 'a', b: 'b' },
    messages: ['a', 'b'].map(id => ({ role: 'agent', taskId: id, laneSessionId: id, status: 'streaming' })) };
  M.sessions = [s];
  M.tasks = ['a', 'b'].map(id => ({ id, sessionId: id, status: 'running' }));
  let payload;
  MH.api.post = async (_, body) => { payload = body; throw new Error('rejected'); };
  const stopped = M.stop(s.id, { expectedTaskIds: ['a'] });
  assert.deepEqual(Array.from(payload.expectedTaskIds), ['a']);
  assert.equal(s.stopState, null);
  assert.deepEqual(s.messages.map(m => m.status), ['stopping', 'streaming']);
  assert.equal(M.stoppingInFlight(s.id), false);
  await assert.rejects(stopped, /rejected/);
  assert.deepEqual(s.messages.map(m => m.status), ['streaming', 'streaming']);
  assert.deepEqual(M.tasks.map(t => t.status), ['running', 'running']);
});

test('agent-view renders per-member stop button on live group-lane replies and view-thread isolates stopMeta from completed messages', () => {
  const threadJs = read('v05/js/view-thread.js');
  assert.match(threadJs, /const stopMeta = s\.stopState === 'unconfirmed' \? 'unconfirmed' : \(\(rowStatus === 'streaming' \|\| rowStatus === 'stopping'\) \? \(s\.stopState \|\| ''\) : ''\);/);
  assert.match(threadJs, /const urgentStop = !!\(s && \(s\.stopState === 'stopping'/);

  const MH = {
    esc: s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    rich: String, icon: name => `<i class="ic-${name}"></i>`, tile: id => `<span class="tile">${id}</span>`,
    sym: k => `<span>${k}</span>`, engineName: id => id, effortLabel: String, modeLabel: String,
    duration: ms => `${Math.round(ms / 1000)} 秒`, tokens: String, promptTokens: () => 0, basename: String,
    emit: () => {}, on: () => () => {}, state: { space: 'sp_1' },
    spaces: { byId: () => null, member: () => null, avatar: () => '<span class="sp-av"></span>' },
    model: { settings: {}, sessions: [], tasks: [], task: () => null, session: () => null, modelCatalog: () => null, modelSource: () => null, isLiveMessage: () => true, stoppingInFlight: () => false },
  };
  const ctx = {
    window: { MH }, MH, document: { hidden: false, addEventListener: () => {} },
    Number, Date, Set, Map, WeakMap, Math, Object, Array, String, Boolean, JSON, Promise, RegExp, Error,
    setTimeout: () => 1, clearTimeout: () => {}, performance: { now: () => 1000 }, console,
  };
  vm.runInNewContext(read('v05/js/agent-view.js'), ctx);
  const session = { id: 's_p', spaceId: 'sp_1', busy: true, stopState: null };
  const liveLaneMsg = {
    id: 'm_1', role: 'agent', engine: 'codex', status: 'streaming',
    laneSessionId: 's_lane_codex', taskId: 't_1',
    memberId: 'm_c', memberSnapshot: { memberId: 'm_c', name: 'Codex', role: '后端', engine: 'codex', color: '#ff375f', shape: 'circle' },
    text: 'working...', execution: { items: [] },
  };
  const html = MH.msg.agentHtml(liveLaneMsg, { session, ui: {} });
  assert.match(html, /class="am-lane-stop"/);
  assert.match(html, /data-action="th-stop-lane"/);
  assert.match(html, /data-sid="s_lane_codex"/);
  assert.match(html, /data-task="t_1"/);
});
