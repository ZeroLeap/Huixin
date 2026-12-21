'use strict';
// Actual frontend model/render/actions; synthetic HTTP and session content only.
const { test } = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const base = process.env.MH_NATIVE_HISTORY_BASELINE || path.join(__dirname, '../v05');
const source = name => fs.readFileSync(path.join(base, 'js', name), 'utf8');
const noop = () => {}, flush = async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); };
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
const row = (id, engine = 'grok', extra = {}) => ({ id, engine, nativeId: 'native-' + id, title: 'Historical ' + id, project: '/original-' + engine, updatedAt: '2026-10-26T02:00:00Z', canResume: true, ...extra });
const session = (id = 'mh-one', extra = {}) => ({ id, title: 'Existing conversation', engine: 'grok', project: '/original-grok', updatedAt: '2026-10-26T02:00:00Z', messages: [], ...extra });
function fixture(get = async () => ({ items: [] }), post = async () => ({})) {
  const calls = [], listeners = new Map(), nav = [], toasts = [];
  const MH = { state: { route: { name: 'home', params: {} }, projOpen: {} }, actions: {}, views: {},
    esc, icon: name => '<svg data-icon="' + esc(name) + '"></svg>', tile: engine => '<span class="tile" data-engine="' + esc(engine) + '"></span>',
    ago: () => '刚刚', kbd: () => '', engineName: String, save: noop, go: href => nav.push(href), toast: value => toasts.push(value),
    emit(event, data) { for (const fn of listeners.get(event) || []) fn(data); },
    on(event, fn) { const list = listeners.get(event) || []; list.push(fn); listeners.set(event, list); return noop; },
    api: { get: async route => { calls.push(['GET', route]); return get(route); }, post: async (route, body) => { calls.push(['POST', route, body]); return post(route, body); },
      qs: values => { const q = new URLSearchParams(Object.entries(values).filter(([,v]) => v != null && v !== '')).toString(); return q ? '?' + q : ''; } } };
  const env = { window: { MH }, document: { hidden: false, addEventListener: noop }, localStorage: { getItem: () => null }, setTimeout: noop, clearTimeout: noop, setInterval: noop, clearInterval: noop, console, URLSearchParams };
  vm.runInNewContext(source('model.js'), env);
  MH.model.kick = noop;
  return { MH, M: MH.model, calls, nav, toasts, env };
}
function shell(f) {
  const s = source('shell.js'), from = s.indexOf('  const ROW_LIMIT = 6;'), end = s.indexOf('  function sidebarSettings()', from);
  const env = { MH: f.MH, M: f.M, esc, Set, Map, console };
  vm.runInNewContext(s.slice(from, end) + '\nthis.render=sidebarApp; this.row=sessionRow; this.native=projectsHtml;', env);
  const actionFrom = s.indexOf('  let nativeOpenToken = 0;'), actionEnd = s.indexOf('  A[\'session-pin\']', actionFrom);
  vm.runInNewContext(s.slice(actionFrom, actionEnd), { MH: f.MH, M: f.M, A: f.MH.actions });
  return env;
}
test('native sessions are fetched once in the background without delaying application boot', { timeout: 1000 }, async () => {
  let release;
  const f = fixture(route => route.startsWith('/api/native-sessions') ? new Promise(r => { release = r; }) : route.split('?')[0] === '/api/state' ? { sessions: {}, projects: {} } : {});
  await f.M.boot();
  assert.equal(f.M.ready, true); assert.equal(typeof release, 'function');
  assert.equal(f.calls.filter(([, p]) => p.startsWith('/api/native-sessions')).length, 1);
  release({ items: [row('one')] }); await flush(); assert.equal(f.M.nativeSessions.length, 1);
  assert.equal(f.calls.some(([method, p]) => method === 'POST' && /discover|tasks|prompt/.test(p)), false);
});
test('concurrent passive reads share one request and a warm directory does not refetch', async () => {
  let release;
  const f = fixture(() => new Promise(r => { release = r; }));
  const a = f.M.loadNativeSessions(), b = f.M.loadNativeSessions(); await flush();
  assert.equal(f.calls.length, 1); release({ items: [row('one')], statuses: [{ engine: 'grok', status: 'ready' }] });
  await Promise.all([a, b]); await f.M.loadNativeSessions();
  assert.equal(f.calls.length, 1); assert.equal(f.M.nativeSessions[0].nativeId, 'native-one'); assert.equal(f.M.nativeSessionStatuses[0].status, 'ready');
});
test('pagination preserves distinct engines and deduplicates only the stable opaque row id', async () => {
  let n = 0; const f = fixture(() => ++n === 1 ? { items: [row('grok-one')], nextCursor: 'next/opaque +' } : { items: [row('grok-one'), row('codex-one', 'codex')], nextCursor: null });
  await f.M.loadNativeSessions(); await f.M.loadNativeSessions({ more: true });
  assert.equal(f.M.nativeSessions.length, 2); assert.equal(f.M.nativeSessionCursor, null);
  assert.match(f.calls[1][1], /cursor=next%2Fopaque\+%2B/);
});
test('a failed directory refresh retains rows and exposes failure until an explicit retry succeeds', async () => {
  let fail = false; const f = fixture(() => { if (fail) throw Error('synthetic failure'); return { items: [row('one')] }; });
  await f.M.loadNativeSessions(); fail = true; await assert.rejects(f.M.loadNativeSessions({ force: true }));
  assert.equal(f.M.nativeSessions.length, 1); assert.equal(f.M.nativeSessionsError, true);
  fail = false; await f.M.loadNativeSessions({ force: true }); assert.equal(f.M.nativeSessionsError, false);
});
test('an invalid directory response is a visible failure rather than a successful empty list', async () => {
  let invalid = false; const f = fixture(() => invalid ? {} : { items: [row('one')] });
  await f.M.loadNativeSessions(); invalid = true;
  await assert.rejects(f.M.loadNativeSessions({ force: true }));
  assert.equal(f.M.nativeSessionsError, true); assert.equal(f.M.nativeSessions[0].id, 'one');
});
test('concurrent imports use one POST, preserve exact native binding, and keep other MH conversations', async () => {
  let release; const original = session('other');
  const s = session('imported', { nativeIds: { grok: 'exact-native' }, nativeHistory: { id: 'one', canResume: true } });
  const f = fixture(undefined, () => new Promise(r => { release = r; })); f.M.sessions = [original];
  const a = f.M.importNativeSession('one'), b = f.M.importNativeSession('one'); await flush();
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0][1], '/api/native-sessions/one/import');
  release({ session: s, created: true }); const results = await Promise.all([a,b]);
  assert.equal(results[0].id, 'imported'); assert.equal(results[1].id, 'imported'); assert.equal(f.M.session('other'), original);
  assert.equal(f.M.session('imported').nativeIds.grok, 'exact-native'); assert.equal(f.M.session('imported').project, '/original-grok');
});
test('linked native session clicks refresh history through import instead of returning stale MH content', async () => {
  let n = 0; const f = fixture(undefined, () => ({ session: session('linked', { nativeHistory: { id: 'one', canResume: true }, messages: [{ role: 'user', text: 'external-' + ++n }] }), created: false }));
  f.M.sessions = [session('linked')]; f.M.nativeSessions = [row('one', 'grok', { linkedSessionId: 'linked' })];
  await f.M.importNativeSession('one'); await f.M.importNativeSession('one');
  assert.equal(f.calls.length, 2); assert.equal(f.M.session('linked').messages[0].text, 'external-2');
});
test('a directory response arriving after import cannot undo that link or create a duplicate visible row', async () => {
  let release; const f = fixture(() => new Promise(r => { release = r; }), () => ({ session: session('linked', { nativeHistory: { id: 'one', canResume: true } }) }));
  const loading = f.M.loadNativeSessions(); await flush(); await f.M.importNativeSession('one'); release({ items: [row('one')] }); await loading;
  assert.equal(f.M.nativeSessionLink(f.M.nativeSessions[0]).id, 'linked');
  assert.equal(f.M.nativeSessionRows().length, 0);
});
test('an invalid import response is rejected without creating a fake successful conversation', async () => {
  const f = fixture(undefined, () => ({ created: true }));
  await assert.rejects(f.M.importNativeSession('one')); assert.equal(f.M.sessions.length, 0);
});
test('folder rows show engine marks and escape titles; linked lookup still resolves archived and hidden history', () => {
  const f = fixture(); f.M.ready = true;
  f.MH.state.projOpen = { '/original-grok': true, '/original-codex': true };
  f.M.nativeSessions = [row('one', 'grok', { title: '<img src=x>', canResume: false }), row('two', 'codex')];
  f.M.sessions = [session('archived', { archived: true })]; f.M.children.set('hidden', session('hidden', { parentSessionId: 'parent' }));
  const s = shell(f), html = s.native();
  assert.match(html, /data-engine="grok"/); assert.match(html, /data-engine="codex"/); assert.match(html, /&lt;img src=x&gt;/); assert.doesNotMatch(html, /<img/); assert.match(html, /仅历史/);
  f.M.nativeSessions[0].linkedSessionId = 'archived'; f.M.nativeSessions[1].linkedSessionId = 'hidden';
  assert.equal(f.M.nativeSessionRows().length, 2);
  assert.equal(f.M.nativeSessionLink(f.M.nativeSessions[0]).id, 'archived'); assert.equal(f.M.nativeSessionLink(f.M.nativeSessions[1]).id, 'hidden');
  const linked = session('live', { nativeHistory: { id: 'linked', canResume: true } }); const existing = s.row(linked, null);
  assert.match(existing, /data-action="native-session-open"/); assert.match(existing, /data-native-id="linked"/); assert.match(existing, /class="sb-engine"/);
});
test('native open actions do not navigate when another native row was selected or the user left', async () => {
  for (const leave of [false, true]) {
    const releases = new Map(), f = fixture(undefined, route => new Promise(r => releases.set(route, r))); shell(f);
    const button = id => ({ dataset: { nativeId: id }, isConnected: true, setAttribute: noop, removeAttribute: noop });
    const a = f.MH.actions['native-session-open'](button('one'), { preventDefault: noop }); await flush();
    let b; if (leave) f.MH.emit('route', { name: 'usage', params: {} }); else { b = f.MH.actions['native-session-open'](button('two'), { preventDefault: noop }); await flush(); releases.get('/api/native-sessions/two/reference')({ session: session('second'), source: row('two') }); await b; }
    releases.get('/api/native-sessions/one/reference')({ session: session('first'), source: row('one') }); await a;
    assert.deepEqual(f.nav, leave ? [] : ['#/task/second']);
    assert.equal(f.calls.some(([method, route]) => method === 'POST' && route.endsWith('/import')), false);
    assert.ok(f.M.sessions.every(s => s.messages.length === 0), 'opening stores reference metadata, never source transcript bodies');
  }
});
test('busy and queued linked rows open immediately and read source pages without importing or executing', async () => {
  for (const status of ['busy', 'queued']) {
    const sourceRow = row('one'), binding = { ...sourceRow, mode: 'reference' };
    const s = session('linked', { busy: status === 'busy', nativeIds: { grok: sourceRow.nativeId }, nativeHistories: { grok: binding }, messages: [{ id: 'real-mh', role: 'user', text: 'Existing MH turn' }] });
    const f = fixture(route => route.includes('/for-session/') ? { sources: [sourceRow], statuses: [] } : { messages: [{ id: 'source-message', role: 'user', text: 'Source original body' }], sourceRevision: 'revision-one', nextCursor: null });
    f.M.sessions = [s]; f.M.nativeSessions = [row('one', 'grok', { linkedSessionId: s.id })];
    if (status === 'queued') f.M.tasks = [{ id: 'queued', sessionId: s.id, status: 'queued' }];
    shell(f);
    const action = f.MH.actions['native-session-open']({ dataset: { nativeId: 'one', session: s.id }, setAttribute: noop, removeAttribute: noop }, { preventDefault: noop });
    assert.deepEqual(f.nav, ['#/task/linked']); await action; await flush();
    assert.equal(f.calls.filter(([method]) => method === 'POST').length, 0);
    assert.equal(f.M.nativeTranscript(s).messages[0].text, 'Source original body');
    assert.equal(f.M.session('linked').messages[0].text, 'Existing MH turn');
    const readCalls = f.calls.length;
    s.busy = false; f.M.tasks = []; f.MH.emit('sessions'); await flush();
    assert.equal(f.calls.length, readCalls, 'becoming idle does not trigger transcript copying'); assert.deepEqual(f.nav, ['#/task/linked']);
    assert.equal(f.calls.some(([, route]) => /\/tasks|\/discover|\/prompt/.test(route)), false);
  }
});
test('a source revision 409 keeps the linked view open and only refreshes on explicit source reload', async () => {
  let locked = true; const sourceRow = row('one'), f = fixture(route => {
    if (route.includes('/for-session/')) return { sources: [sourceRow], statuses: [] };
    if (locked) throw Object.assign(Error('原生历史已变化，请刷新后查看'), { status: 409 });
    return { messages: [{ id: 'fresh-source-message', role: 'user', text: 'Refreshed original source' }], sourceRevision: 'revision-two', nextCursor: null };
  });
  f.M.sessions = [session('linked')]; f.M.nativeSessions = [row('one', 'grok', { linkedSessionId: 'linked' })]; shell(f);
  await f.MH.actions['native-session-open']({ dataset: { nativeId: 'one', session: 'linked' }, setAttribute: noop, removeAttribute: noop }, { preventDefault: noop }); await flush();
  assert.deepEqual(f.nav, ['#/task/linked']); assert.equal(f.toasts.length, 1); assert.match(f.toasts[0], /历史已变化/); const reads = f.calls.length;
  locked = false; f.MH.emit('tasks'); await flush(); assert.equal(f.calls.length, reads, 'unrelated state events do not retry an expired source cursor');
  await f.M.loadNativeTranscript('linked', { reset: true });
  assert.equal(f.M.nativeTranscript('linked').messages[0].text, 'Refreshed original source'); assert.deepEqual(f.nav, ['#/task/linked']);
  assert.equal(f.M.session('linked').messages.length, 0); assert.equal(f.calls.some(([method]) => method === 'POST'), false);
});
test('a history response that newly marks the mounted conversation read-only replaces its composer once', () => {
  let created = 0, destroyed = 0; const ctx = { composerHost: {}, composerReadOnly: false, composer: { destroy() { destroyed++; } } };
  const env = { ctx, MH: { composer: { create() { created++; return { destroy() { destroyed++; } }; } } } };
  const s = source('view-thread.js'), start = s.indexOf('  function syncHistoryComposer(s) {'), end = s.indexOf('  /** force=true', start);
  vm.runInNewContext(s.slice(start, end) + '\nthis.sync=syncHistoryComposer;', env);
  env.sync(session('linked', { project: null, nativeHistory: { canResume: false } }));
  assert.equal(created, 1); assert.equal(destroyed, 1); assert.equal(ctx.composerReadOnly, true);
  env.sync(session('linked', { project: null, nativeHistory: { canResume: false } })); assert.equal(created, 1);
});
test('an editor cannot submit during the frame before a new read-only history flag replaces it', async () => {
  const s = source('composer.js'), start = s.indexOf('    async function submit(sendOptions) {'), end = s.indexOf('      const localMode = opts.local || null;', start), errors = [];
  const parser = s.slice(s.indexOf('  function parseBasicCommand(value) {'), s.indexOf('  const isBasicCommandStart'));
  const env = { thread: true, pendingRecalls: new Map(), opts: {sessionId: 'linked'}, input: {value: 'Synthetic ordinary message'}, M: fixture().M, st: { sending: false, target: { kind: 'agent', id: 'grok' } }, getSession: () => session('linked', { nativeHistory: { canResume: false } }), setError: message => errors.push(message) };
  vm.runInNewContext(parser + s.slice(start, end) + '\n} finally {}\n}\nthis.submit=submit;', env); await env.submit();
  assert.equal(errors.length, 1); assert.match(errors[0], /仅供查看/);
});
test('read-only native histories mount no editor and cannot discover models or submit', () => {
  const f = fixture(); f.M.sessions = [session('readonly', { project: null, nativeHistory: { id: 'one', canResume: false } })];
  const nodes = [], host = { appendChild: value => nodes.push(value) };
  const document = { createElement: () => ({ dataset: {}, setAttribute: noop, remove: noop }) };
  vm.runInNewContext(source('composer.js'), { window: { MH: f.MH }, document, Map, Set });
  const editor = f.MH.composer.create(host, { mode: 'thread', sessionId: 'readonly' });
  assert.equal(nodes.length, 1); assert.match(nodes[0].textContent, /仅供查看|只能查看/); assert.equal(nodes[0].dataset.nativeHistoryReadonly, 'true');
  assert.equal(f.calls.length, 0); assert.equal(typeof editor.destroy, 'function'); assert.equal(typeof editor.setText, 'function');
});
test('a shared MH chat keeps native history resumability and sidebar identity scoped to each engine', async () => {
  const f = fixture();
  const s = session('shared', { engine: 'codex', nativeIds: { codex: 'codex-native', kimi: 'kimi-native' },
    nativeHistory: { id: 'codex-row', engine: 'codex', canResume: true }, nativeHistories: {
      codex: { id: 'codex-row', engine: 'codex', canResume: true }, kimi: { id: 'kimi-row', engine: 'kimi', canResume: false, reason: 'missing_native_cwd' } } });
  f.M.sessions = [s]; f.M.nativeSessions = [row('codex-row', 'codex', { nativeId: 'codex-native', linkedSessionId: s.id }), row('kimi-row', 'kimi', { nativeId: 'kimi-native', linkedSessionId: s.id, canResume: false })];
  assert.equal(f.M.nativeHistoryFor(s, 'kimi').canResume, false); assert.equal(f.M.nativeHistoryReadOnly(s, 'codex'), false);
  assert.equal(f.M.nativeHistoryReadOnly(s, 'kimi'), true); assert.equal(f.M.nativeSessionFor(s).id, 'codex-row');
  assert.deepEqual(Array.from(f.M.nativeSessionRows(), r => r.id), ['kimi-row']);
  const text = source('composer.js'), start = text.indexOf('    async function submit(sendOptions) {'), end = text.indexOf('      const localMode = opts.local || null;', start);
  const parser = text.slice(text.indexOf('  function parseBasicCommand(value) {'), text.indexOf('  const isBasicCommandStart'));
  for (const [engine, expected] of [['codex', 0], ['kimi', 1]]) {
    const errors = [], env = { thread: true, pendingRecalls: new Map(), opts: {sessionId: 'shared'}, input: {value: 'Synthetic ordinary message'}, M: f.M, st: { sending: false, target: { kind: 'agent', id: engine } }, getSession: () => s, setError: message => errors.push(message) };
    vm.runInNewContext(parser + text.slice(start, end) + '\n} finally {}\n}\nthis.submit=submit;', env); await env.submit(); assert.equal(errors.length, expected);
  }
  s.project = null; assert.equal(f.M.nativeHistoryReadOnly(s, 'codex'), true);
  assert.equal(f.M.nativeHistoryReadOnly(session('ordinary', { project: null, nativeHistories: {} }), 'grok'), false);
});
test('legacy Antigravity view-only binding unlocks once live catalog or transcript reports canResume=true', async () => {
  const legacyId = 'nh_' + 'a'.repeat(64);
  const s = session('legacy-agy', {
    engine: 'antigravity',
    nativeId: 'ide-uuid-1',
    nativeIds: { antigravity: 'ide-uuid-1' },
    nativeHistory: { id: legacyId, engine: 'antigravity', nativeId: 'ide-uuid-1', canResume: false, reason: 'antigravity_native_history_view_only' },
    nativeHistories: { antigravity: { id: legacyId, engine: 'antigravity', nativeId: 'ide-uuid-1', canResume: false, reason: 'antigravity_native_history_view_only' } },
  });
  const f = fixture(route => {
    if (route.startsWith(`/api/native-sessions/${legacyId}/messages`)) {
      return { id: legacyId, engine: 'antigravity', nativeId: 'ide-uuid-1', project: s.project, sourceRevision: 'rev-1', canResume: true, reason: null, messages: [{ id: 'm1', role: 'user', text: 'hi', engine: 'antigravity' }], nextCursor: null, coverage: { history: 'complete' } };
    }
    return { sources: [], statuses: [] };
  });
  f.M.sessions = [s];
  // Before any live source confirms canResume=true, stays read-only
  assert.equal(f.M.nativeHistoryReadOnly(s, 'antigravity'), true);
  // Once live transcript page loads with canResume=true, unlocks immediately
  await f.M.loadNativeTranscript(s.id);
  assert.equal(f.M.nativeHistoryReadOnly(s, 'antigravity'), false);
  // Separate fixture unlocked via live nativeSessions catalog
  const f2 = fixture();
  f2.M.sessions = [s];
  f2.M.nativeSessions = [row(legacyId, 'antigravity', { nativeId: 'ide-uuid-1', linkedSessionId: s.id, canResume: true })];
  assert.equal(f2.M.nativeHistoryReadOnly(s, 'antigravity'), false);
});
test('directory partial coverage is visible without calling it unsupported', async () => {
  const f = fixture(() => ({ items: [row('one')], statuses: [{ engine: 'grok', status: 'partial' }], truncated: true }));
  await f.M.loadNativeSessions(); const html = shell(f).native();
  assert.equal(f.M.nativeSessionsTruncated, true); assert.match(html, /部分本机会话未载入/); assert.doesNotMatch(html, /不支持读取/);
});
test('partial history notices distinguish resumable context from read-only and other-engine excerpts', () => {
  const f = fixture(), s = session('partial', { nativeHistory: { engine: 'grok', canResume: true, coverage: { history: 'partial' } } });
  assert.match(f.M.nativeHistoryNotice(s, 'grok'), /仅显示部分历史.*恢复上下文/);
  s.nativeHistory.canResume = false; assert.equal(f.M.nativeHistoryNotice(s, 'grok'), '仅显示部分历史');
  s.nativeHistories = { grok: { ...s.nativeHistory, truncated: true }, codex: { engine: 'codex', canResume: true } };
  assert.match(f.M.nativeHistoryNotice(s, 'codex'), /Grok：仅显示部分历史/);
  assert.doesNotMatch(f.M.nativeHistoryNotice(s, 'codex'), /恢复/);
});
test('pure imported history has a neutral history label without inventing a completed MH task', () => {
  const f = fixture(), s = session('history', { nativeHistory: { id: 'native-one', engine: 'grok', canResume: true }, messages: [
    { id: 'native-u', role: 'user', nativeHistoryId: 'native-one', text: 'previous question' },
    { id: 'native-a', role: 'agent', engine: 'grok', nativeHistoryId: 'native-one', text: 'previous answer', status: 'done' } ] });
  f.M.sessions = [s]; const state = f.M.sessionStatus(s);
  assert.equal(state.key, 'idle'); assert.equal(state.label, '历史'); assert.equal(f.M.tasks.length, 0);
  assert.equal(f.M.sessionStatus(session('normal')).label, '未开始');
});
test('imported history labels never override busy queued failed or real completed MH execution', () => {
  const f = fixture(), s = session('history', { nativeHistory: { id: 'native-one', engine: 'grok', canResume: true }, messages: [
    { id: 'native-a', role: 'agent', engine: 'grok', nativeHistoryId: 'native-one', text: 'previous answer', status: 'done' } ] });
  f.M.sessions = [s]; s.busy = true; assert.equal(f.M.sessionStatus(s).key, 'running'); s.busy = false;
  f.M.tasks = [{ id: 'real-task', sessionId: s.id, status: 'queued' }]; assert.equal(f.M.sessionStatus(s).key, 'queued');
  f.M.tasks[0].status = 'failed'; assert.equal(f.M.sessionStatus(s).key, 'failed');
  f.M.tasks[0].status = 'completed'; s.messages.push({ id: 'mh-a', role: 'agent', engine: 'grok', taskId: 'real-task', text: 'real response', status: 'completed' });
  assert.equal(f.M.sessionStatus(s).key, 'done'); assert.equal(f.M.sessionStatus(s).label, '已完成');
});
