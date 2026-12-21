'use strict';
// Production model in a VM, fake API and fake storage only. No browser, server, real history, or engines.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const noop = () => {};
const copy = value => JSON.parse(JSON.stringify(value));
const sourceId = 'nh_' + 'c'.repeat(64);
const otherSourceId = 'nh_' + 'd'.repeat(64);
const instant = Date.parse('2026-11-01T04:00:00.000Z');
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const tick = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

function fixture() {
  let now = instant;
  class ClockDate extends Date { constructor(...args) { super(...(args.length ? args : [now])); } static now() { return now; } }
  const calls = [], writes = [], events = [];
  const session = { id: 'synthetic-preview-session', engine: 'codex', nativeId: 'native-preview',
    nativeIds: { codex: 'native-preview' }, project: 'C:/synthetic/preview-project', model: 'synthetic-model',
    accountConnectionId: null, busy: false, messages: [], nativeHistories: { codex: {
      id: sourceId, engine: 'codex', nativeId: 'native-preview', project: 'C:/synthetic/preview-project', sourceRevision: 'revision-1', mode: 'reference'
    } } };
  const source = { id: sourceId, engine: 'codex', nativeId: 'native-preview', project: session.project, sourceRevision: 'revision-1' };
  function envelope(extra = {}) {
    return { sessionId: session.id, sourceId, sourceRevision: 'revision-1', engine: 'codex',
      nativeSessionId: 'native-preview', project: 'C:/synthetic/preview-project', accountConnectionId: null,
      capturedAt: new Date(instant - 1000).toISOString(), expiresAt: new Date(instant + 299000).toISOString(),
      source: copy(source), messages: [{ id: 'preview-tail', role: 'agent', engine: 'codex', text: 'SYNTHETIC_CACHED_TAIL' }],
      preview: true, readonly: true, truncated: true, ...extra };
  }
  function page(extra = {}) {
    return { ...copy(source), messages: [{ id: 'validated-tail', role: 'agent', engine: 'codex', text: 'SYNTHETIC_VALIDATED_BODY' }],
      nextCursor: null, coverage: { history: 'complete', pagination: 'source' },
      historicalContext: null, historicalContextStatus: { status: 'unreported', reason: 'no_context_sample' }, ...extra };
  }
  const handlers = { sources: async () => ({ sources: [copy(source)], statuses: [] }), page: async () => page() };
  const MH = { state: { route: { name: 'task', params: { id: session.id } } },
    emit: (...args) => events.push(args), on: noop, engineName: String, basename: String, save: noop,
    api: {
      qs: values => '?' + new URLSearchParams(Object.entries(values).filter(([, value]) => value != null)),
      get: async route => { calls.push(['GET', route]); return route.includes('/for-session/') ? handlers.sources(route) : handlers.page(route); },
      post: async route => { calls.push(['POST', route]); throw Error('No mutation is authorized by this test'); }
    } };
  const fakeStorage = { getItem: () => null, setItem: (...args) => writes.push(args), removeItem: (...args) => writes.push(args) };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../v05/js/model.js'), 'utf8'), {
    window: { MH }, document: { hidden: false, addEventListener: noop }, localStorage: fakeStorage,
    sessionStorage: fakeStorage, Date: ClockDate, setTimeout: noop, clearTimeout: noop,
    setInterval: noop, clearInterval: noop, URLSearchParams, console
  }, { filename: 'model.js' });
  const M = MH.model; M.sessions = [session]; M.kick = noop;
  return { M, MH, session, source, envelope, page, calls, writes, events, handlers,
    seed: extra => M.seedNativeReadPreview(envelope(extra)),
    read: () => M.nativeTranscript(session),
    load: options => M.loadNativeTranscript(session.id, options),
    advance: milliseconds => { now += milliseconds; } };
}

test('exact read preview hydrates only transient readonly text without restoring runtime, billing, context, or storage state', () => {
  const f = fixture(), before = JSON.stringify(f.session);
  f.seed({ busy: true, job: { status: 'running' }, approvals: [{ id: 'forged' }], usage: { totalTokens: 9999 },
    historicalContext: { usedTokens: 100 }, messages: [{ id: 'preview-tail', role: 'agent', engine: 'codex',
      text: 'SYNTHETIC_CACHED_TAIL', status: 'running', tools: [{ id: 'must-not-execute' }],
      approvals: [{ id: 'forged' }], usage: { totalTokens: 9999 }, contextUsage: { usedTokens: 100 } }] });
  const state = f.read();
  assert.equal(state.messages[0].text, 'SYNTHETIC_CACHED_TAIL');
  assert.equal(state.preview, true);
  assert.equal(state.historicalContext, null);
  assert.equal(JSON.stringify(f.session), before);
  assert.equal(f.M.tasks.length, 0); assert.equal(f.session.busy, false);
  assert.doesNotMatch(JSON.stringify(state.messages), /running|must-not-execute|forged|totalTokens|usedTokens/);
  assert.equal(f.calls.length, 0); assert.equal(f.writes.length, 0);
});

for (const [name, change] of [
  ['expired TTL', f => ({ expiresAt: new Date(instant - 1).toISOString() })],
  ['future capture', f => ({ capturedAt: new Date(instant + 1000).toISOString() })],
  ['different MH session', f => ({ sessionId: 'different-session' })],
  ['different source ID', f => ({ sourceId: otherSourceId })],
  ['different native identity', f => ({ nativeSessionId: 'different-native' })],
  ['different project', f => ({ project: 'C:/different-project' })],
  ['different account', f => ({ accountConnectionId: 'different-account' })],
  ['contradictory source revision', f => ({ source: { ...f.source, sourceRevision: 'revision-2' } })]
]) test('preview rejects ' + name + ' instead of seeding an unrelated reader', () => {
  const f = fixture(); f.seed(change(f));
  const state = f.read();
  assert.ok(!state || !state.messages.some(message => message.text === 'SYNTHETIC_CACHED_TAIL'));
  assert.equal(f.writes.length, 0); assert.equal(f.calls.length, 0);
});

test('loaded preview is revalidated automatically by a direct exact source read without waiting for slow source discovery', async () => {
  const f = fixture(), discovery = deferred(), response = deferred(); f.seed();
  f.handlers.sources = () => discovery.promise; f.handlers.page = () => response.promise;
  const load = f.load(); await tick();
  assert.ok(f.calls.some(([method, route]) => method === 'GET' && route.startsWith('/api/native-sessions/' + sourceId + '/messages')));
  assert.equal(f.read().messages[0].text, 'SYNTHETIC_CACHED_TAIL');
  response.resolve(f.page()); discovery.resolve({ sources: [copy(f.source)], statuses: [] }); await load;
  assert.equal(f.read().messages[0].text, 'SYNTHETIC_VALIDATED_BODY');
  assert.notEqual(f.read().preview, true); assert.equal(f.writes.length, 0);
});

test('soft refresh keeps the previous visible body while waiting and atomically replaces it after validation', async () => {
  const f = fixture(); await f.load();
  const response = deferred(); f.handlers.page = () => response.promise;
  const refresh = f.load({ refresh: true }); await tick();
  assert.equal(f.read().messages[0].text, 'SYNTHETIC_VALIDATED_BODY');
  assert.equal(f.read().loading, true);
  response.resolve(f.page({ messages: [{ id: 'replacement', role: 'agent', text: 'SYNTHETIC_REPLACEMENT' }] }));
  await refresh;
  assert.deepEqual(copy(f.read().messages.map(message => message.text)), ['SYNTHETIC_REPLACEMENT']);
  assert.equal(f.read().error, null); assert.notEqual(f.read().preview, true);
  assert.equal(f.writes.length, 0);
});

test('temporary refresh failure preserves readonly preview text but clears any authoritative context sample', async () => {
  const f = fixture(); await f.load();
  f.read().historicalContext = { source: 'codex_history_snapshot', usedTokens: 1234 };
  f.handlers.page = async () => { throw Object.assign(Error('Synthetic temporary read failure'), { status: 503 }); };
  await assert.rejects(f.load({ refresh: true }), /Synthetic temporary read failure/);
  assert.equal(f.read().messages[0].text, 'SYNTHETIC_VALIDATED_BODY');
  assert.equal(f.read().preview, true);
  assert.ok(f.read().error); assert.equal(f.read().historicalContext, null);
  assert.equal(f.session.busy, false); assert.equal(f.M.tasks.length, 0); assert.equal(f.writes.length, 0);
});

for (const status of [404, 409]) test('hard source status ' + status + ' purges the old preview instead of leaving it readable as current', async () => {
  const f = fixture(); f.seed();
  f.handlers.page = async () => { throw Object.assign(Error('Synthetic source unavailable'), { status }); };
  await assert.rejects(f.load({ refresh: true }), /Synthetic source unavailable/);
  const state = f.read();
  assert.ok(!state || state.messages.length === 0);
  assert.equal(f.writes.length, 0);
});

for (const [name, mutate] of [
  ['project', f => { f.session.project = 'C:/new-project'; }],
  ['native ID', f => { f.session.nativeIds.codex = 'new-native'; f.session.nativeId = 'new-native'; }],
  ['account', f => { f.session.accountConnectionId = 'new-account'; }],
  ['source binding', f => { f.session.nativeHistories.codex.id = otherSourceId; }],
  ['archive', f => { f.session.archived = true; }],
  ['deletion', f => { f.M.sessions = []; }]
]) test('a late page after ' + name + ' changes cannot populate the new active reader', async () => {
  const f = fixture(), response = deferred(); f.seed(); f.handlers.page = () => response.promise;
  const load = f.load(); await tick(); mutate(f);
  response.resolve(f.page({ messages: [{ id: 'late', role: 'agent', text: 'MUST_NOT_BLEED_LATE_BODY' }] }));
  await load.catch(() => {});
  const state = f.read();
  assert.ok(!state || !state.messages.some(message => message.text === 'MUST_NOT_BLEED_LATE_BODY'));
  assert.equal(f.session.busy, false); assert.equal(f.M.tasks.length, 0); assert.equal(f.writes.length, 0);
});

test('conflicting legacy and keyed native aliases cannot seed a preview even when the primary reference matches', () => {
  const f = fixture(); f.session.nativeHistory = { ...f.session.nativeHistories.codex, id: otherSourceId };
  assert.equal(f.seed(), false);
  assert.ok(!f.read() || f.read().messages.length === 0);
  assert.equal(f.writes.length, 0);
});

test('an explicit remote account cannot reuse a local source preview by echoing the same account in its envelope', () => {
  const f = fixture(); f.session.accountConnectionId = 'synthetic-remote-account';
  assert.equal(f.seed({ accountConnectionId: 'synthetic-remote-account' }), false);
  assert.ok(!f.read() || f.read().messages.length === 0);
  assert.equal(f.writes.length, 0);
});

for (const field of ['id', 'engine', 'nativeId', 'project']) test('a direct page missing ' + field + ' cannot promote preview text to verified history', async () => {
  const f = fixture(); f.seed();
  f.handlers.page = async () => { const page = f.page(); delete page[field]; return page; };
  await assert.rejects(f.load(), error => error.status === 409);
  const state = f.read(); assert.ok(!state || state.messages.length === 0);
  assert.equal(f.writes.length, 0); assert.equal(f.session.busy, false);
});

test('a direct page reporting a foreign native identity purges the old preview', async () => {
  const f = fixture(); f.seed(); f.handlers.page = async () => f.page({ nativeId: 'foreign-native' });
  await assert.rejects(f.load(), error => error.status === 409);
  const state = f.read(); assert.ok(!state || state.messages.length === 0);
  assert.equal(f.writes.length, 0); assert.equal(f.M.tasks.length, 0);
});
