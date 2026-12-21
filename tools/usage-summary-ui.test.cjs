'use strict';
// Synthetic snapshots and DOM only; no native CLI, model, Key, server, or user data.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const RealDate = Date;
const instant = RealDate.parse('2026-10-25T12:00:00Z');
class ClockDate extends RealDate { constructor(...args) { super(...(args.length ? args : [instant])); } static now() { return instant; } }
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
const esc = value => String(value == null ? '' : value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
const counters = extra => ({ inputTokens: null, outputTokens: null, totalTokens: null, cachedInputTokens: null,
  cacheWriteInputTokens: null, reasoningOutputTokens: null, recordedTurns: 0, partialTurns: 0, unknownTurns: 0, costUsd: null, ...extra });
const stats = (extra = {}) => {
  const totals = counters({ inputTokens: 100, outputTokens: 50, totalTokens: 150, cachedInputTokens: 0,
    cacheWriteInputTokens: 0, reasoningOutputTokens: 0, recordedTurns: 1 });
  return { totals, engines: [{ engine: 'grok', ...totals }], timeZone: 'Asia/Shanghai',
    daily: [{ day: '2026-10-25', totals, engines: [{ engine: 'grok', ...totals }] }], undatedTurns: 0, ...extra };
};
function element() {
  const classes = new Set();
  return { innerHTML: '', attributes: {}, style: {}, classList: { add: x => classes.add(x), remove: x => classes.delete(x), contains: x => classes.has(x) },
    setAttribute(k, v) { this.attributes[k] = v; }, addEventListener() {}, removeEventListener() {}, contains: () => false,
    querySelector: () => null, remove() {}, focus() {}, getBoundingClientRect: () => ({ top: 0, left: 0, width: 300, height: 100 }) };
}
function fixture(responses = [stats()]) {
  const listeners = new Map(), cards = [], calls = [];
  const document = { createElement: element, body: { appendChild: node => cards.push(node) }, addEventListener() {}, removeEventListener() {} };
  const MH = { model: { sessions: [], children: new Map(), tasks: [], harnesses: [], settings: {} }, actions: {}, views: {},
    esc, icon: () => '', sym: () => '', tile: () => '', engineName: String, clockTime: String, $: () => null,
    placePopover() {}, go() {}, on(name, cb) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(cb); return () => listeners.get(name).delete(cb); },
    emit(name, value) { for (const cb of listeners.get(name) || []) cb(value); },
    api: { get(route) { calls.push(route); const reply = responses[Math.min(calls.filter(x => x === '/api/usage').length - 1, responses.length - 1)]; return route === '/api/usage' ? Promise.resolve(typeof reply === 'function' ? reply() : reply) : Promise.resolve({ accounts: [] }); } },
    stKit: { compact: value => String(value), num: value => String(value), skeletonRows: () => '', empty: (...args) => args.join(' '), errorBlock: (...args) => args.join(' ') }
  };
  const env = { MH, window: { MH, innerWidth: 1200 }, document, Date: ClockDate, console, setTimeout: () => 1, clearTimeout() {}, requestAnimationFrame: cb => cb() };
  for (const file of ['usage-peek.js', 'view-usage.js']) vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../v05/js', file), 'utf8'), env, { filename: file });
  const button = element();
  return { MH, cards, calls, button, open() { MH.actions['usage-peek'](button); return cards[cards.length - 1]; } };
}

test('a batch of task completions checks usage history only once and still invalidates the cached total', t => {
  const { MH } = fixture();
  let reads = 0, invalidations = 0;
  MH.on('usage:stale', () => { invalidations++; });
  const history = Array.from({ length: 10_000 }, (_, i) => ({
    id: 'old' + i, status: 'completed', get finishedAt() { reads++; return '2026-10-24T00:00:00Z'; },
  }));
  const batch = Array.from({ length: 8 }, (_, i) => ({ id: 'new' + i, status: 'running' }));
  MH.model.tasks = history.concat(batch);
  MH.emit('tasks');
  reads = invalidations = 0;
  const completed = batch.map(task => ({ ...task, status: 'completed', responseMessageId: 'r' + task.id }));
  MH.model.tasks = history.concat(completed);
  const start = performance.now();
  MH.emit('tasks');
  for (const task of completed) MH.emit('task:status', { task, from: 'running' });
  t.diagnostic(JSON.stringify({ historyReads: reads, ms: +(performance.now() - start).toFixed(2) }));
  assert.ok(reads <= history.length, 'individual alerts must not rescan task history');
  assert.equal(invalidations, 1);
  MH.emit('tasks');
  assert.equal(invalidations, 1);
});

test('server daily is authoritative even when top-level session snapshots hide team children', () => {
  const f = fixture();
  f.MH.model.sessions = [{ id: 'parent', messages: [{ role: 'agent', id: 'mirror', taskId: 'task-child', usage: { totalTokens: 999 } }] }];
  const days = f.MH.usagePeek.computeDaily(14, stats()).days;
  assert.equal(days.at(-1).total, 150);
  assert.equal(days.at(-1).turns, 1);
  assert.equal(days.at(-1).by.grok, 150);
});

test('header distinguishes all-space totals and normalizes the current member receipt before a stale group mirror', async () => {
  const f = fixture();
  const m = { id: 'reply', taskId: 'task-1', role: 'agent', status: 'completed',
    usage: { usageSource: 'native_result', inputIncludesCached: false, inputTokens: 570, cachedInputTokens: 1220,
      cacheWriteInputTokens: 0, outputTokens: 15 } };
  const parent = { id: 'group', title: 'synthetic', messages: [{ ...m, laneSessionId: 'lane', laneMessageId: m.id, usage: null }] };
  f.MH.model.session = () => parent;
  f.MH.model.childrenOf = () => [{ id: 'lane', messages: [m] }];
  f.MH.state = { route: { name: 'task', params: { id: parent.id } } };
  const card = f.open(); await flush();
  assert.match(card.innerHTML, /当前对话累计[\s\S]*?1805<\/b>/);
  assert.match(card.innerHTML, /1 轮 · 输入 1790 · 输出 15/);
  assert.match(card.innerHTML, /全部空间 · 全部模型/);
});

test('current conversation counts billed or ACP goal turns and omits Codex metadata-only receipts', async () => {
  const f = fixture();
  const metadata = { role: 'agent', kind: 'native_command', protocol: 'codex', nativeCommand: 'goal', status: 'completed', finishedAt: new RealDate(instant).toISOString(), usage: null };
  const session = { id: 's', title: 'synthetic', messages: [{ ...metadata, id: 'read' },
    { ...metadata, id: 'provider', usage: { totalTokens: 9 } }, { ...metadata, id: 'workflow', protocol: 'acp', kind: 'native_workflow' }] };
  f.MH.model.session = () => session;
  f.MH.state = { route: { name: 'task', params: { id: session.id } } };
  const card = f.open(); await flush();
  assert.match(card.innerHTML, /当前对话累计[\s\S]*?<b>9<\/b><span class="up-cur-sub">2 轮[^<]*1 轮未返回总量/);
  f.MH.model.sessions = [session];
  const legacyDay = f.MH.usagePeek.computeDaily(1, {}).days[0];
  assert.equal(legacyDay.turns, 2);
  assert.equal(legacyDay.total, 9);
});

test('legacy daily includes hidden children, rejects parent task mirrors, and deduplicates exact task replies', () => {
  const f = fixture();
  f.MH.model.tasks = [{ id: 'task-child', sessionId: 'child', responseMessageId: 'reply', finishedAt: '2026-10-25T10:00:00Z' }];
  f.MH.model.sessions = [{ id: 'parent', messages: [{ role: 'agent', taskId: 'task-child', usage: { totalTokens: 999 } }] }];
  f.MH.model.children.set('child', { id: 'child', engine: 'grok', parentSessionId: 'parent', messages: [
    { id: 'reply', role: 'agent', taskId: 'task-child', usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 } },
    { id: 'duplicate', role: 'agent', taskId: 'task-child', usage: { totalTokens: 150 } }] });
  const days = f.MH.usagePeek.computeDaily(14, {}).days;
  assert.equal(days.at(-1).total, 150);
  assert.equal(days.at(-1).turns, 1);
});

test('daily uses the stated server date boundary and never assigns undated usage to today', () => {
  const f = fixture();
  const snapshot = stats({ daily: [{ day: '2026-10-25', totals: counters({ totalTokens: 0, recordedTurns: 1 }), engines: [] }], undatedTurns: 2 });
  const daily = f.MH.usagePeek.computeDaily(1, snapshot);
  assert.equal(daily.days[0].key, '2026-10-25');
  assert.equal(daily.days[0].total, 0);
  assert.equal(daily.undated, 2);
});

test('peek shows server-owned child totals without waiting for local task or message hydration', async () => {
  const f = fixture(); const card = f.open(); await flush();
  assert.match(card.innerHTML, /<b>150<\/b>/);
  assert.match(card.innerHTML, /<b>150<\/b><span>今天 · 1 轮/);
});

test('30-day window keeps known token total when earlier days had unknown turns', async () => {
  const recent = counters({ inputTokens: 16300000, outputTokens: 400000, totalTokens: 16700000, cachedInputTokens: 15700000, recordedTurns: 10, partialTurns: 5 });
  const olderUnknown = counters({ recordedTurns: 0, unknownTurns: 167 });
  const allTotals = counters({ inputTokens: 16300000, outputTokens: 400000, totalTokens: 16700000, cachedInputTokens: 15700000, recordedTurns: 11, partialTurns: 5, unknownTurns: 171 });
  const f = fixture([stats({
    totals: allTotals,
    engines: [{ engine: 'pi', totalTokens: 16600000, recordedTurns: 6 }, { engine: 'codex', totalTokens: 121000, recordedTurns: 5 }],
    daily: [
      { day: '2026-10-10', totals: olderUnknown, engines: [] },
      { day: '2026-10-22', totals: recent, engines: [{ engine: 'pi', totalTokens: 16600000 }, { engine: 'codex', totalTokens: 121000 }] }
    ]
  })]);
  const card = f.open(); await flush();
  assert.doesNotMatch(card.innerHTML, /总量未知/);
  assert.match(card.innerHTML, /16700000<\/b><span>7 天 · 10 轮/);
  assert.match(card.innerHTML, /16700000<\/b><span>30 天 · 177 轮/);
  assert.match(card.innerHTML, /16700000<\/b><span>全部 · 182 轮/);
});

test('partial counters preserve known cached zero while total and native cost stay unknown', async () => {
  const totals = counters({ cachedInputTokens: 0, recordedTurns: 1, partialTurns: 1 });
  const f = fixture([stats({ totals, engines: [{ engine: 'grok', ...totals }], daily: [{ day: '2026-10-25', totals, engines: [] }] })]);
  const card = f.open(); await flush();
  assert.match(card.innerHTML, /总量未知/);
  assert.match(card.innerHTML, /1 轮用量不完整/);
  assert.match(card.innerHTML, /缓存读取 0/);
  assert.match(card.innerHTML, /费用未知/);
  assert.doesNotMatch(card.innerHTML, /\$0|费用 0/);
  const page = f.MH.views.usage.render();
  assert.match(page, /缓存读取 0/);
  assert.match(page, /推理输出 未知/);
  assert.match(page, /1 轮用量不完整/);
});

test('recorded native zero is displayed as zero, unlike missing historical usage', async () => {
  const totals = counters({ inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, reasoningOutputTokens: 0, recordedTurns: 1, costUsd: 0 });
  const f = fixture([stats({ totals, engines: [{ engine: 'grok', ...totals }], daily: [{ day: '2026-10-25', totals, engines: [] }] })]);
  const card = f.open(); await flush();
  assert.match(card.innerHTML, /<b>0<\/b>/);
  assert.match(card.innerHTML, /缓存读取 0/);
  assert.doesNotMatch(card.innerHTML, /总量未知|没有返回 token/);
  const unknown = fixture([stats({ totals: counters({ unknownTurns: 6 }), daily: [] })]);
  const unknownCard = unknown.open(); await flush();
  assert.match(unknownCard.innerHTML, /6 轮/);
  assert.match(unknownCard.innerHTML, /没有返回 token/);
  assert.doesNotMatch(unknownCard.innerHTML, /<b>0<\/b>/);
});

test('terminal usage invalidates the 30s snapshot once; streaming deltas do not refetch or lose pin', async () => {
  const f = fixture([stats(), stats({ totals: counters({ totalTokens: 250, recordedTurns: 2 }) })]);
  const card = f.open(); await flush();
  for (let i = 0; i < 20; i++) f.MH.emit('session', { id: 'active', busy: true, messages: [{ id: 'stream', role: 'agent', status: 'running', text: 'synthetic-' + i }] });
  await flush(); assert.equal(f.calls.filter(x => x === '/api/usage').length, 1);
  const final = { id: 'active', busy: false, messages: [{ id: 'stream', taskId: 'task-1', role: 'agent', status: 'completed', usage: { totalTokens: 100 } }] };
  f.MH.emit('session', final); f.MH.emit('session', final); await flush();
  assert.equal(f.calls.filter(x => x === '/api/usage').length, 2);
  assert.equal(f.cards.length, 1); assert.equal(f.cards[0], card);
  assert.ok(f.button.classList.contains('is-open'));
  assert.equal(f.button.attributes['aria-expanded'], 'true');
});

test('a terminal update during an inflight usage read cannot repaint an older summary', async () => {
  let first, second;
  const f = fixture([() => new Promise(resolve => { first = resolve; }), () => new Promise(resolve => { second = resolve; })]);
  const card = f.open();
  f.MH.emit('session', { id: 'active', messages: [{ id: 'reply', role: 'agent', status: 'completed', usage: { totalTokens: 250 } }] });
  first(stats()); await flush();
  assert.equal(f.calls.filter(x => x === '/api/usage').length, 2);
  assert.doesNotMatch(card.innerHTML, /<b>150<\/b>/);
  const totals = counters({ totalTokens: 250, recordedTurns: 1 });
  second(stats({ totals, daily: [{ day: '2026-10-25', totals, engines: [] }] })); await flush();
  assert.match(card.innerHTML, /<b>250<\/b>/);
  assert.equal(f.cards.length, 1);
});

test('failed background refresh keeps the pinned cached summary and exposes failure', async () => {
  const f = fixture([stats(), () => Promise.reject(new Error('synthetic failure'))]);
  const card = f.open(); await flush(); f.MH.emit('usage:dirty'); await flush();
  assert.match(card.innerHTML, /<b>150<\/b>/);
  assert.match(card.innerHTML, /刷新失败/);
  assert.match(f.MH.views.usage.render(), /显示已缓存用量/);
  assert.ok(f.button.classList.contains('is-open'));
});

test('failure of an invalidated inflight read cannot suppress the current terminal summary', async () => {
  let rejectOld;
  const f = fixture([() => new Promise((resolve, reject) => { rejectOld = reject; }), stats()]);
  const card = f.open(); f.MH.emit('usage:dirty');
  rejectOld(new Error('synthetic obsolete failure')); await flush();
  assert.equal(f.calls.filter(x => x === '/api/usage').length, 2);
  assert.match(card.innerHTML, /<b>150<\/b>/);
  assert.doesNotMatch(card.innerHTML, /刷新失败|读取用量失败/);
});
