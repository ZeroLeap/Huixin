'use strict';
// Runs the production spaces module against synthetic in-memory API/DOM/timers.
// No server, filesystem writes, CLI scanner, credentials, or model execution.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../v05/js/spaces.js'), 'utf8');
const apiSource = fs.readFileSync(path.join(__dirname, '../v05/js/api.js'), 'utf8');
const copy = value => JSON.parse(JSON.stringify(value));
const tick = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const space = (id = 'sp_one', extra = {}) => ({ id, name: id, revision: 1, color: '#5e5ce6', order: 0,
  folders: ['C:/synthetic/team'], primaryFolder: 'C:/synthetic/team', allowedModels: [], members: [],
  mode: 'mention', leadMemberId: null, relayTeamId: null, createdAt: '2026-11-01T01:00:00.000Z', ...extra });

function fixture(server = { list: [space()] }) {
  const handlers = {}, docHandlers = {}, windowHandlers = {}, timers = new Map(), calls = [], events = [], toasts = [];
  let timerId = 0, modal = null, closed = 0;
  const document = { hidden: false, addEventListener: (key, fn) => { docHandlers[key] = fn; } };
  const M = { ready: true, projects: [], settings: {}, sessions: [], agents: () => [], teams: () => [],
    projectByPath: () => null, nativeFolderPath: value => String(value || '').replaceAll('\\', '/').toLowerCase(),
    refreshSessions: async () => {}, capabilities: () => ({ restrictionGuarantee: 'native_policy' }) };
  const api = {
    get: async (route) => { calls.push(['GET', route]); return route === '/api/capabilities' ? { spaces: { supported: true, enforced: ['folders', 'allowedModels'] } } : { spaces: copy(server.list) }; },
    patch: async (route, body) => {
      calls.push(['PATCH', route, copy(body)]);
      const item = server.list.find(item => route.endsWith('/' + item.id));
      if (!item) throw Object.assign(Error('团队空间不存在'), { status: 404 });
      if (body.expectedRevision !== item.revision) throw Object.assign(Error('space_revision_changed'), { status: 409 });
      Object.assign(item, copy(body), { revision: item.revision + 1 }); delete item.expectedRevision;
      return { space: copy(item) };
    },
    del: async route => { calls.push(['DELETE', route]); server.list = server.list.filter(item => !route.endsWith('/' + item.id)); return { ok: true, detachedSessions: 0 }; },
    post: async (route, body) => { calls.push(['POST', route, copy(body)]); if (route.endsWith('/reorder')) {
      server.list.forEach(item => { item.order = body.ids.indexOf(item.id); item.revision++; }); return { spaces: copy(server.list) };
    } const item = space('sp_new', body); server.list.push(item); return { space: copy(item) }; }
  };
  const MH = { model: M, api, actions: {}, state: { space: 'sp_one', route: { name: 'home', params: {} } },
    esc: String, icon: () => '', tile: () => '', engineName: String, basename: String, save: () => {}, refreshShell: () => {},
    views: {}, $: () => null, toast: message => toasts.push(message),
    on: (key, fn) => { (handlers[key] ||= []).push(fn); return () => { handlers[key] = handlers[key].filter(item => item !== fn); }; },
    emit: (key, value) => { events.push([key, value]); (handlers[key] || []).slice().forEach(fn => fn(value)); },
    modal: options => {
      const listeners = {}, edListeners = {}, err = { textContent: '', hidden: true }, name = { focus() {} };
      const button = { disabled: false, isConnected: true, addEventListener: (key, fn) => { listeners[key] = fn; } };
      const editor = { addEventListener: (key, fn) => { edListeners[key] = fn; }, querySelector: () => name, querySelectorAll: () => [], contains: () => false };
      const dlg = { isConnected: true, querySelector: selector => selector === '.sp-editor' ? editor : selector === '.field-error' ? err : selector === '[data-save]' ? button : null };
      const close = () => { closed++; dlg.isConnected = false; button.isConnected = false; options.onClose(); };
      options.onMount(dlg, close);
      modal = { options, dlg, err, button, save: () => listeners.click(), setName: value => edListeners.input({ target: { dataset: { f: 'name' }, value } }) };
    }
  };
  const sandbox = { window: { MH, addEventListener: (key, fn) => { windowHandlers[key] = fn; } }, document, CSS: { escape: String },
    setTimeout: (fn, delay) => { const id = ++timerId; timers.set(id, { fn, delay }); return id; }, clearTimeout: id => timers.delete(id), AbortController, console };
  vm.runInNewContext(source, sandbox);
  const S = MH.spaces;
  return { S, MH, M, api, server, calls, events, toasts, timers, document, docHandlers, windowHandlers,
    useTransport: fetch => vm.runInNewContext(apiSource, { ...sandbox, fetch }),
    modal: () => modal, closed: () => closed,
    boot: async () => { MH.emit('model:ready'); await tick(); },
    runTimer: async delay => { const row = [...timers].find(([, item]) => item.delay === delay); assert.ok(row, 'expected timer ' + delay); timers.delete(row[0]); await row[1].fn(); await tick(); }
  };
}

test('team entry restores its own recent conversation and falls back to active, then latest, then home', async () => {
  const f = fixture({ list: [space(), space('sp_two'), space('empty')] });
  await f.boot();
  const { M, MH } = f;
  MH.motion = { reduced: () => true };
  M.session = id => M.sessions.find(s => s.id === id);
  M.activityAt = s => s.at;
  M.isDraftSession = s => s.empty;
  M.sessionStatus = s => ({ key: s.busy ? 'running' : 'idle' });
  M.sessions = [
    { id: 'first', spaceId: 'sp_one', at: '1' },
    { id: 'later', spaceId: 'sp_one', at: '2' },
    { id: 'other', spaceId: 'sp_two', at: '2' },
    { id: 'active', spaceId: 'sp_two', at: '1', busy: true, _summary: true },
    { id: 'arch', spaceId: 'sp_two', archived: true, at: '3' },
    { id: 'draft', spaceId: 'empty', empty: true, at: '4' },
    { id: 'child', spaceId: 'empty', parentSessionId: 'draft', at: '4' },
  ];
  MH.state.route = { name: 'task', params: { id: 'first' } };
  MH.state.recentChatIds = ['removed', 'arch', 'draft', 'child', 'first'];
  const navigated = [];
  MH.go = hash => {
    navigated.push(hash);
    MH.state.route = hash === '#/home' ? { name: 'home', params: {} } : { name: 'task', params: { id: hash.split('/').pop() } };
  };
  const select = id => MH.actions['space-open']({ dataset: { id } });
  select('sp_two');
  select('sp_one');
  select('empty');
  M.session('active').busy = false;
  select('sp_two');
  assert.deepEqual(navigated, ['#/task/active', '#/task/first', '#/home', '#/task/other']);
  MH.go('#/home');
  select('sp_two');
  assert.equal(navigated.length, 5, 'same team must not hijack an explicit new conversation');
  MH.state.route = { name: 'spaces', params: {} };
  select('sp_one');
  assert.equal(navigated.at(-1), '#/task/first');
  const last = navigated.length;
  MH.emit('route', { name: 'task', params: { id: 'other' } });
  assert.equal(f.S.current().id, 'sp_two', 'back to a team task restores the team as well');
  MH.emit('route', { name: 'task', params: { id: 'first' } });
  assert.equal(f.S.current().id, 'sp_one');
  assert.equal(navigated.length, last, 'history navigation must not open another session');
});

test('two editor drafts keep opening revisions; conflict retains typed text and never retries against refreshed revision', async () => {
  const server = { list: [space()] }, a = fixture(server), b = fixture(server);
  await a.boot(); await b.boot(); a.S.openEditor('sp_one'); b.S.openEditor('sp_one');
  a.modal().setName('A unsaved draft'); b.modal().setName('B committed');
  await b.modal().save(); assert.equal(server.list[0].revision, 2); assert.equal(server.list[0].name, 'B committed');
  await a.S.refresh(); assert.equal(a.S.byId('sp_one').revision, 2);
  await a.modal().save(); await tick();
  const sent = a.calls.filter(item => item[0] === 'PATCH'); assert.equal(sent.length, 1);
  assert.equal(sent[0][2].expectedRevision, 1); assert.equal(sent[0][2].name, 'A unsaved draft');
  assert.equal(a.closed(), 0); assert.equal(a.modal().button.disabled, false); assert.match(a.modal().err.textContent, /你的输入已保留/);
  assert.equal(server.list[0].name, 'B committed'); assert.equal(server.list[0].revision, 2);
  await a.modal().save(); assert.equal(a.calls.filter(item => item[0] === 'PATCH')[1][2].expectedRevision, 1);
  await assert.rejects(a.S.patch('sp_one', { name: 'no baseline' }), /编辑基线版本/);
});

test('a rejected member model is excluded even when Codex still lists it; choosing native default persists it', async () => {
  const old = { id: 'm1', engine: 'codex', name: '审查', model: 'denied', effort: 'high' };
  const f = fixture({ list: [space('sp_one', { members: [old] })] });
  await f.boot();
  let requests = 0, confirm, body;
  f.M.loadModels = async () => {};
  f.M.refreshModels = async () => { requests++; };
  f.M.modelCatalog = () => ({ models: [{ id: 'denied' }, { id: 'available' }], currentModel: 'denied' });
  const selected = { value: '__default' }, error = {};
  f.MH.modal = opts => {
    body = opts.body;
    const list = { addEventListener() {}, querySelector: () => selected };
    const button = { isConnected: true, addEventListener: (key, fn) => { confirm = fn; } };
    opts.onMount({ isConnected: true, querySelector: key => key === '.sp-mpick-list' ? list : key === '.field-error' ? error : button }, opts.onClose);
  };
  const result = f.S.pickMemberModels('sp_one', ['m1'], '/project', { excludedModel: 'denied' });
  assert.equal(requests, 1);
  assert.doesNotMatch(body, /denied/);
  assert.match(body, /available/);
  assert.match(body, /__default/);
  selected.value = JSON.stringify(['codex', 'denied', null, null]); await confirm();
  assert.match(error.textContent, /重新选择/);
  assert.equal(f.calls.filter(x => x[0] === 'PATCH').length, 0);
  selected.value = '__default'; await confirm();
  assert.equal((await result).ok, true);
  assert.equal(f.S.byId('sp_one').members[0].model, null);
  assert.equal(f.S.byId('sp_one').members[0].effort, null);
});

test('visible home windows converge after rename, reorder and delete without focus events', async () => {
  const server = { list: [space(), space('sp_two', { order: 1 })] }, a = fixture(server), b = fixture(server);
  await a.boot(); await b.boot();
  await a.S.patch('sp_one', { name: 'renamed', expectedRevision: 1 }); await b.runTimer(5000);
  assert.equal(b.S.byId('sp_one').name, 'renamed');
  await a.S.reorder(['sp_two', 'sp_one']); await b.runTimer(5000);
  assert.deepEqual(copy(b.S.list().map(item => item.id)), ['sp_two', 'sp_one']);
  await a.S.remove('sp_one'); await b.runTimer(5000);
  assert.equal(b.S.byId('sp_one'), null); assert.equal(b.MH.state.space, null);
  assert.ok(b.events.some(([name, value]) => name === 'space:changed' && value === null));
});

test('late reads cannot roll back a newer list or revive a deleted space', async () => {
  const f = fixture(); await f.boot(); const old = deferred(), fresh = deferred(); let reads = 0;
  f.api.get = () => ++reads === 1 ? old.promise : fresh.promise;
  const first = f.S.refresh(), second = f.S.refresh();
  fresh.resolve({ spaces: [space('sp_one', { revision: 3, name: 'new' })] }); await second;
  old.resolve({ spaces: [space()] }); await first; assert.equal(f.S.byId('sp_one').name, 'new');
  const pending = deferred(); f.api.get = () => pending.promise;
  const beforeDelete = f.S.refresh(); await f.S.remove('sp_one');
  pending.resolve({ spaces: [space('sp_one', { revision: 3 })] }); await beforeDelete;
  assert.equal(f.S.byId('sp_one'), null); assert.equal(f.MH.state.space, null);
});

for (const operation of ['patch', 'reorder']) test('same-window ' + operation + ' response cannot arrive after a later delete and revive it', async () => {
  const f = fixture(); await f.boot(); const response = deferred();
  if (operation === 'patch') f.api.patch = () => response.promise;
  else f.api.post = () => response.promise;
  const pending = operation === 'patch' ? f.S.patch('sp_one', { name: 'slow update', expectedRevision: 1 }) : f.S.reorder(['sp_one']);
  await tick(); const deletion = f.S.remove('sp_one'); await tick();
  assert.equal(f.calls.filter(item => item[0] === 'DELETE').length, 0, 'delete waits for earlier write');
  response.resolve(operation === 'patch' ? { space: space('sp_one', { name: 'slow update', revision: 2 }) } : { spaces: [space('sp_one', { revision: 2 })] });
  await pending; await deletion;
  assert.equal(f.calls.filter(item => item[0] === 'DELETE').length, 1);
  assert.equal(f.S.byId('sp_one'), null); assert.equal(f.MH.state.space, null);
});

test('a pending edit only serializes its own space and does not suppress refresh', async () => {
  const f = fixture({ list: [space(), space('sp_two')] }); await f.boot();
  const delayed = deferred(), patch = f.api.patch;
  f.api.patch = (route, ...args) => route.endsWith('/sp_one') ? delayed.promise : patch(route, ...args);
  const a = f.S.patch('sp_one', { expectedRevision: 1, name: 'A' });
  const b = f.S.patch('sp_two', { expectedRevision: 1, name: 'B' });
  await tick();
  assert.equal(f.S.byId('sp_two').name, 'B');
  await b;
  f.server.list = [space('sp_two', { name: 'newer B', revision: 3 })];
  await f.S.refresh();
  assert.equal(f.S.byId('sp_two').name, 'newer B');
  assert.equal(f.S.byId('sp_one'), null);
  delayed.resolve({ space: space('sp_one', { name: 'A', revision: 2 }) });
  await assert.rejects(a, /团队空间已移除/);
  assert.equal(f.S.byId('sp_one'), null, 'late edit cannot undo a deletion observed in another window');
  assert.equal(f.S.byId('sp_two').name, 'newer B');
});

test('an observed deletion during creation is not reversed by a delayed receipt', async () => {
  const f = fixture(); await f.boot();
  const delayed = deferred(); f.api.post = () => delayed.promise;
  const pending = f.S.create({ name: 'new' }); await tick();
  f.server.list.push(space('sp_new')); await f.S.refresh();
  assert.ok(f.S.byId('sp_new'));
  await f.S.remove('sp_new');
  delayed.resolve({ space: space('sp_new') });
  await assert.rejects(pending, /团队空间已移除/);
  assert.equal(f.S.byId('sp_new'), null);
});

test('a late reorder cannot replace a newer list fetched during the request', async () => {
  const f = fixture({ list: [space(), space('sp_two')] }); await f.boot();
  const delayed = deferred(); f.api.post = () => delayed.promise;
  const pending = f.S.reorder(['sp_two', 'sp_one']); await tick();
  f.server.list = [space('sp_two', { revision: 3 }), space('sp_three')];
  await f.S.refresh();
  delayed.resolve({ spaces: [space('sp_two', { revision: 2 }), space()] }); await pending;
  assert.equal(f.S.byId('sp_one'), null);
  assert.equal(f.S.byId('sp_two').revision, 3);
  assert.ok(f.S.byId('sp_three'));
});

test('timeout releases the same space, schedules reconciliation and ignores delayed transport success', async () => {
  const f = fixture(); await f.boot();
  const delayed = deferred(), requests = [];
  const response = data => ({ ok: true, headers: { get: () => 'application/json' }, json: async () => data });
  f.useTransport((route, opts) => {
    requests.push(opts);
    if (requests.length === 1) return delayed.promise;
    return response(opts.method === 'GET' ? { spaces: [space('sp_one', { revision: 3 })] }
      : { space: space('sp_one', { name: 'new', revision: 2 }) });
  });
  const first = f.S.patch('sp_one', { expectedRevision: 1, name: 'slow' });
  const second = f.S.patch('sp_one', { expectedRevision: 1, name: 'new' }); await tick();
  assert.equal(requests.length, 1);
  const rejection = assert.rejects(first, /超时/);
  await f.runTimer(15000);
  await rejection; await second;
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(f.S.byId('sp_one').name, 'new');
  delayed.resolve(response({ space: space('sp_one', { name: 'slow', revision: 4 }) })); await tick();
  assert.equal(f.S.byId('sp_one').name, 'new');
  await f.runTimer(0);
  assert.equal(f.S.byId('sp_one').revision, 3);
  assert.deepEqual(requests.map(x => x.method), ['PATCH', 'PATCH', 'GET']);
});

test('older item revision in a fresh response cannot overwrite an accepted edit', async () => {
  const f = fixture(); await f.boot(); f.S.accept([space('sp_one', { revision: 3, name: 'new' })]);
  await f.S.refresh(); assert.equal(f.S.byId('sp_one').revision, 3); assert.equal(f.S.byId('sp_one').name, 'new');
});

test('boot snapshot seeds once and cannot revive a space deleted by a newer list', async () => {
  const f = fixture(); f.S.seed([space()]); assert.equal(f.S.list().length, 1);
  await f.boot(); await f.S.remove('sp_one');
  f.S.seed([space()]); assert.equal(f.S.list().length, 0); assert.equal(f.MH.state.space, null);
});

test('a stalled request aborts after ten seconds and polling remains recoverable', async () => {
  const f = fixture(); await f.boot();
  f.api.get = (route, options) => new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(Object.assign(Error('aborted'), { name: 'AbortError' }))));
  const polling = f.runTimer(5000); await tick(); await f.runTimer(10000); await polling;
  assert.equal(f.S.state.syncError, '团队空间同步超时'); assert.equal(f.S.list().length, 1);
  assert.equal(f.toasts.length, 0, 'one delayed background read keeps the current team usable without interrupting it');
  assert.ok([...f.timers.values()].some(item => item.delay === 10000));
});

test('a committed create is returned once even when the subsequent list refresh fails', async () => {
  const f = fixture(); await f.boot();
  f.api.get = async () => { throw Error('read unavailable'); };
  const result = await f.S.create({ name: 'created once' });
  assert.equal(result.name, 'created once'); assert.equal(f.S.byId(result.id).name, 'created once');
  await f.runTimer(0); assert.equal(f.S.state.syncError, 'read unavailable');
  assert.equal(f.calls.filter(item => item[0] === 'POST').length, 1);
  assert.equal(f.server.list.filter(item => item.name === 'created once').length, 1);
});

test('failed sync preserves cache and selection, reports failure once, backs off, and reconnect reloads', async () => {
  const f = fixture(); await f.boot(); const get = f.api.get;
  f.api.get = async () => { throw Error('synthetic offline'); };
  await f.runTimer(5000); assert.equal(f.S.list().length, 1); assert.equal(f.MH.state.space, 'sp_one');
  assert.equal(f.S.state.syncError, 'synthetic offline'); assert.equal(f.toasts.length, 0);
  await f.runTimer(10000); assert.equal(f.toasts.length, 1); assert.ok([...f.timers.values()].some(item => item.delay === 20000));
  f.api.get = get; f.server.list = []; f.MH.emit('api:offline'); f.MH.emit('api:online'); await f.runTimer(0);
  assert.equal(f.S.list().length, 0); assert.equal(f.MH.state.space, null); assert.equal(f.S.state.syncError, null);
});

test('interleaved successes and writes do not rearm a persistent outage notification', async () => {
  const f = fixture(); await f.boot(); const get = f.api.get;
  const fail = async () => { throw Error('temporary'); };
  f.api.get = fail;
  await f.runTimer(5000); await f.runTimer(10000);
  assert.equal(f.toasts.length, 1);
  await f.S.patch('sp_one', { name: 'saved elsewhere', expectedRevision: 1 });
  assert.equal(f.S.state.syncError, 'temporary', 'an accepted edit does not verify the full list');
  f.api.get = get; await f.runTimer(0);
  f.api.get = fail; await f.runTimer(5000); await f.runTimer(10000);
  assert.equal(f.toasts.length, 1, 'a single good poll cannot rearm an alert on a flapping connection');
  f.api.get = get; await f.runTimer(20000); await f.runTimer(5000);
  f.api.get = fail; await f.runTimer(5000); await f.runTimer(10000);
  assert.equal(f.toasts.length, 2, 'a distinct sustained outage can be reported after recovery');
});

test('a superseded poll that later fails cannot mark fresh data as stale', async () => {
  const f = fixture(); await f.boot();
  const old = deferred(), get = f.api.get; f.api.get = () => old.promise;
  const pending = f.runTimer(5000); await tick();
  f.api.get = get; await f.S.refresh();
  old.reject(Error('obsolete')); await pending;
  assert.equal(f.S.state.syncError, null);
  assert.equal(f.toasts.length, 0);
});

test('the first load in a team with no usable snapshot reports a failure immediately', async () => {
  const f = fixture(); f.api.get = async () => { throw Error('cannot load'); };
  await f.boot();
  assert.equal(f.S.state.loaded, false);
  assert.equal(f.toasts.length, 1);
  await f.runTimer(10000); assert.equal(f.toasts.length, 1);
});

test('offline and hidden windows keep diagnostic state without duplicating connection notifications', async () => {
  const f = fixture(); await f.boot(); const failure = deferred();
  f.api.get = async () => { throw Error('offline'); };
  f.M.online = false; await f.runTimer(5000); await f.runTimer(10000);
  assert.equal(f.toasts.length, 0); assert.equal(f.S.state.syncError, 'offline');
  f.M.online = true; f.api.get = () => failure.promise;
  const active = f.runTimer(20000); await tick(); f.document.hidden = true; f.docHandlers.visibilitychange();
  failure.reject(Error('while hidden')); await active;
  assert.equal(f.toasts.length, 0); assert.equal(f.timers.size, 0);
});

test('an online event during a poll cannot bypass the retry delay when that poll fails', async () => {
  const f = fixture(); await f.boot();
  const failure = deferred(); f.api.get = () => failure.promise;
  const active = f.runTimer(5000); await tick();
  f.windowHandlers.online(); await f.runTimer(0);
  failure.reject(Error('offline')); await active;
  assert.deepEqual([...f.timers.values()].map(timer => timer.delay), [10000]);
});

test('hidden windows stop polling; visibility and page restore restart, repeated ready does not overlap', async () => {
  const f = fixture(); await f.boot();
  f.document.hidden = true; f.docHandlers.visibilitychange(); assert.equal(f.timers.size, 0);
  f.document.hidden = false; f.docHandlers.visibilitychange(); await f.runTimer(0);
  const response = deferred(); f.api.get = () => response.promise;
  const pending = f.runTimer(5000); await tick(); f.MH.emit('model:ready'); await tick();
  assert.equal([...f.timers.values()].filter(item => item.delay === 10000).length, 1);
  f.windowHandlers.pagehide(); response.resolve({ spaces: [space()] }); await pending; assert.equal(f.timers.size, 0);
  f.api.get = async () => ({ spaces: [space()] }); f.windowHandlers.pageshow(); await f.runTimer(0);
  assert.ok([...f.timers.values()].some(item => item.delay === 5000));
});

test('transient capabilities failure retains known support and current selection', async () => {
  const f = fixture(); await f.boot(); f.api.get = async () => { throw Object.assign(Error('temporary'), { status: 503 }); };
  await assert.rejects(f.S.loadCaps(), /temporary/); assert.equal(f.S.supported(), true); assert.equal(f.MH.state.space, 'sp_one');
});

test('exact default model allowlist and Pi source revision mirror server constraints', () => {
  const { S } = fixture();
  assert.equal(S.modelAllowed({ allowedModels: [] }, { engine: 'codex', model: 'anything' }), true);
  assert.equal(S.modelAllowed({ allowedModels: [{ engine: 'codex', model: 'named' }] }, { engine: 'codex', model: null }), false);
  assert.equal(S.modelAllowed({ allowedModels: [{ engine: 'codex', model: null }] }, { engine: 'codex', model: null }), true);
  assert.equal(S.modelAllowed({ allowedModels: [{ engine: 'codex', model: null }] }, { engine: 'codex', model: 'named' }), false);
  const binding = { engine: 'pi', model: 'named', sourceConnectionId: 'source', sourceConnectionRevision: 2 };
  assert.equal(S.modelAllowed({ allowedModels: [binding] }, { ...binding }), true);
  assert.equal(S.modelAllowed({ allowedModels: [binding] }, { ...binding, sourceConnectionRevision: 1 }), false);
});

test('Team Space model section never spins forever on missing catalog and exposes read/retry button', async () => {
  const f = fixture();
  f.document.createElement = () => ({ innerHTML: '', querySelector: () => null });
  await f.boot();
  const catalogs = {
    grok: { status: 'ready', models: [{ id: 'grok-4.7', name: 'Grok 4.7' }] },
    claude: null,
    kimi: { status: 'error', models: [], discovery: { status: 'not_started', canDiscover: true } },
    antigravity: { status: 'error', models: [], discovery: { status: 'failed', canDiscover: true } },
    codex: { status: 'loading', models: [] },
  };
  const loads = [], refreshes = [];
  f.M.agents = () => [
    { id: 'grok', name: 'Grok', state: 'ok' },
    { id: 'claude', name: 'Claude Code', state: 'ok' },
    { id: 'kimi', name: 'Kimi Code', state: 'ok' },
    { id: 'antigravity', name: 'Antigravity', state: 'ok' },
    { id: 'codex', name: 'Codex', state: 'ok' },
  ];
  f.M.modelCatalog = (engine) => catalogs[engine] || null;
  f.M.loadModels = async (engine, project, sourceId, opts) => { loads.push([engine, project, opts || null]); return catalogs[engine] || { models: [] }; };
  f.M.refreshModels = async (engine, project) => { refreshes.push([engine, project]); return { models: [{ id: 'ag-1', name: 'AG 1' }] }; };

  let edClick = null;
  f.MH.modal = (options) => {
    const ed = {
      addEventListener: (k, fn) => { if (k === 'click') edClick = fn; },
      querySelector: () => null, querySelectorAll: () => [], contains: () => false,
    };
    const saveBtn = { disabled: false, isConnected: true, addEventListener: () => {} };
    const dlg = { isConnected: true, querySelector: (sel) => sel === '.sp-editor' ? ed : sel === '.field-error' ? { textContent: '', hidden: true } : sel === '[data-save]' ? saveBtn : null };
    options.onMount(dlg, () => {});
    f._lastModal = options;
  };

  f.S.openEditor('sp_one');
  const html = f._lastModal.body;
  // Unloaded/empty native engines must NOT spin forever and MUST show the explicit read button
  assert.match(html, /data-discover="claude">读取模型列表<\/button>/);
  assert.match(html, /data-discover="kimi">读取模型列表<\/button>/);
  assert.match(html, /data-discover="antigravity">读取模型列表<\/button>/);
  // Actively loading engine shows spinner and hides read button until settled
  assert.match(html, /Codex<span class="spinner spinner-sm"><\/span>/);
  assert.doesNotMatch(html, /data-discover="codex"/);
  // Loaded Grok shows models without spinner or read button
  assert.match(html, /Grok 4\.7/);
  assert.doesNotMatch(html, /data-discover="grok"/);

  // Clicking read button on not_started engine calls loadModels(..., { discover: true })
  loads.length = 0;
  const kimiBtn = { dataset: { discover: 'kimi' }, hasAttribute: () => false, disabled: false, textContent: '读取模型列表', closest: () => kimiBtn };
  edClick({ target: kimiBtn, preventDefault: () => {} });
  await tick();
  assert.equal(loads.length, 1);
  assert.equal(loads[0][0], 'kimi');
  assert.deepEqual(copy(loads[0][2]), { discover: true });

  // Clicking read button on previously failed engine uses refreshModels for explicit retry
  const agBtn = { dataset: { discover: 'antigravity' }, hasAttribute: () => false, disabled: false, textContent: '读取模型列表', closest: () => agBtn };
  edClick({ target: agBtn, preventDefault: () => {} });
  await tick();
  assert.deepEqual(refreshes, [['antigravity', 'C:/synthetic/team']]);

  // A Codex file-cache preview can already list a model before live discovery.
  // Reopening the editor must still offer a refresh that reaches the force route.
  catalogs.codex = { status: 'ready', models: [{ id: 'cached', name: 'Cached model' }],
    catalogSource: 'codex-local-cache', discovery: { status: 'not_started', canDiscover: true } };
  f.S.openEditor('sp_one');
  assert.match(f._lastModal.body, /data-discover="codex">刷新模型列表<\/button>/);
  const codexButton = { dataset: { discover: 'codex' }, hasAttribute: () => false, closest: () => codexButton };
  edClick({ target: codexButton, preventDefault() {} });
  await tick();
  assert.deepEqual(refreshes.at(-1), ['codex', 'C:/synthetic/team']);
});

test('Team Space discover surfaces auth errors instead of empty-list text and ignores stale folder/closed dialog responses', async () => {
  const f = fixture();
  f.document.createElement = () => ({ innerHTML: '', querySelector: () => null });
  await f.boot();
  let edClick = null;
  let dlgConnected = true;
  let pendingResolve = null;
  let nextLoad = async () => ({ status: 'error', error: '认证失败，请先登录', models: [], discovery: { status: 'failed', canDiscover: false } });
  const toasts = [];
  f.MH.toast = (msg, opts) => toasts.push({ msg, opts });
  f.M.agents = () => [{ id: 'claude', name: 'Claude Code', state: 'ok' }];
  f.M.modelCatalog = () => ({ status: 'ready', models: [], discovery: { status: 'not_started', canDiscover: true } });
  f.M.loadModels = () => nextLoad();
  f.M.refreshModels = () => nextLoad();
  f.MH.modal = (options) => {
    const ed = {
      addEventListener: (k, fn) => { if (k === 'click') edClick = fn; },
      querySelector: () => null, querySelectorAll: () => [], contains: () => false,
    };
    const saveBtn = { disabled: false, isConnected: true, addEventListener: () => {} };
    const dlg = {
      get isConnected() { return dlgConnected; },
      querySelector: (sel) => sel === '.sp-editor' ? ed : sel === '.field-error' ? { textContent: '', hidden: true } : sel === '[data-save]' ? saveBtn : null,
    };
    options.onMount(dlg, () => { dlgConnected = false; });
  };

  f.S.openEditor('sp_one');
  // 1. Auth error from loadModels({ discover: true }) must show real auth error, NOT "没有返回模型列表，可以保持默认模型"
  const claudeBtn = { dataset: { discover: 'claude' }, hasAttribute: () => false, disabled: false, textContent: '读取模型列表', closest: () => claudeBtn };
  edClick({ target: claudeBtn, preventDefault: () => {} });
  await tick();
  assert.equal(toasts.length, 1);
  assert.match(toasts[0].msg, /认证失败，请先登录/);
  assert.doesNotMatch(toasts[0].msg, /没有返回模型列表/);

  // 2. Switching primaryFolder while discover is in flight suppresses stale toast!
  toasts.length = 0;
  nextLoad = () => new Promise((resolve) => { pendingResolve = resolve; });
  edClick({ target: claudeBtn, preventDefault: () => {} });
  const switchBtn = { dataset: { primary: 'C:/synthetic/other-project' }, hasAttribute: (a) => a === 'data-primary', closest: () => switchBtn };
  edClick({ target: switchBtn, preventDefault: () => {} });
  pendingResolve({ status: 'ready', models: [] });
  await tick();
  assert.equal(toasts.length, 0, 'stale discover for prior primaryFolder must not emit toast');

  // 3. Closing dialog before discover finishes suppresses late toast!
  nextLoad = () => new Promise((resolve) => { pendingResolve = resolve; });
  edClick({ target: claudeBtn, preventDefault: () => {} });
  dlgConnected = false;
  pendingResolve({ status: 'error', error: '认证失败，请先登录', models: [] });
  await tick();
  assert.equal(toasts.length, 0, 'discover settling after dialog closes must not emit toast');

  // 4. P3: Cold-start identityVerification:'pending' shows identity verification message instead of "没有返回模型列表"
  dlgConnected = true;
  toasts.length = 0;
  nextLoad = async () => ({ status: 'ready', identityVerification: 'pending', models: [], discovery: { status: 'not_started', canDiscover: false } });
  edClick({ target: claudeBtn, preventDefault: () => {} });
  await tick();
  assert.equal(toasts.length, 1);
  assert.match(toasts[0].msg, /正在核对本机 CLI 身份/);
  assert.doesNotMatch(toasts[0].msg, /没有返回模型列表/);
});
