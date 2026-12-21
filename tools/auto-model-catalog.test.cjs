'use strict';
// Production model/composer logic, synthetic metadata transport. No engine, key, or network access.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const frontendRoot = process.env.MH_FRONTEND_BASELINE || path.join(__dirname, '../v05/js');
const modelSource = fs.readFileSync(path.join(frontendRoot, 'model.js'), 'utf8');
const composerSource = fs.readFileSync(path.join(frontendRoot, 'composer.js'), 'utf8');
function fixture(read, discover, initialConnection) {
  const calls = [], noop = () => {}, listeners = new Map();
  let connections = [initialConnection || { id: 'grok', command: 'synthetic-a', protocol: 'acp', enabled: true }];
  const MH = { emit: (event, data) => { for (const listener of listeners.get(event) || []) listener(data); },
    on: (event, listener) => { const list = listeners.get(event) || []; list.push(listener); listeners.set(event, list); return noop; }, api: {
    get: async route => { calls.push(['GET', route]); return route.startsWith('/api/connections') ? { connections } : read(route); },
    post: async (route, body) => { calls.push(['POST', route, body]); return discover(route, body); },
    qs: p => '?' + new URLSearchParams(Object.entries(p).filter(([, v]) => v != null)).toString()
  } };
  vm.runInNewContext(modelSource, { window: { MH }, document: { hidden: false, addEventListener: noop }, localStorage: { getItem: () => null }, setTimeout: noop, clearTimeout: noop, setInterval: noop, clearInterval: noop, console });
  return { M: MH.model, MH, calls,
    setFound: async found => { connections = [{ ...connections[0], found }]; await MH.model.refreshConnections(); },
    changeConnection: async () => { connections = [{ ...connections[0], command: 'synthetic-b' }]; await MH.model.refreshConnections(); } };
}
const empty = status => ({ models: [], catalogScope: 'project', catalogOnly: true, discovery: { status, canDiscover: status === 'not_started' || status === 'running' } });
const ready = () => ({ models: [{ id: 'opaque/native-model', supportedEfforts: [{ id: 'opaque-effort' }] }], catalogScope: 'project', catalogOnly: true, discovery: { status: 'ready', canDiscover: false } });
function connectionIntent(f, thread, explicitIntent) {
  const env = { M: f.M, local: null, thread, modelDiscoveryIntent: !thread || !!explicitIntent, el: { isConnected: true }, renderAll() {}, scheduleAllWhileTyping() {},
    st: { target: { kind: 'agent', id: 'grok' }, project: '/synthetic', sourceConnectionId: null } };
  const start = composerSource.indexOf('    function onConnections()'), end = composerSource.indexOf('    const offs = [', start);
  if (start >= 0) vm.runInNewContext(composerSource.slice(start, end) + '\nthis.listener=onConnections;', env);
  else env.listener = env.renderAll; // Execute the old production connection callback for the red baseline.
  f.MH.on('connections', env.listener);
  return env;
}
test('first connection discovery re-enters the active home intent after retiring its old pending GET', async () => {
  let releaseOld, reads = 0;
  const f = fixture(() => ++reads === 1 ? new Promise(resolve => { releaseOld = resolve; }) : empty('not_started'), () => ready());
  connectionIntent(f, false);
  const old = f.M.loadModels('grok', '/synthetic', null, { discover: true });
  await Promise.resolve(); await f.M.refreshConnections(); releaseOld(empty('not_started')); await old;
  for (let i = 0; i < 8; i++) await Promise.resolve();
  assert.equal(f.calls.filter(([method]) => method === 'POST').length, 1);
  assert.equal(reads, 2); assert.equal(f.M.modelCatalog('grok', null, '/synthetic').models[0].id, 'opaque/native-model');
  await f.M.refreshConnections(); await f.M.refreshConnections();
  assert.equal(f.calls.filter(([method]) => method === 'POST').length, 1);
});
test('connection refresh never upgrades a history mount but preserves an explicit thread picker intent', async () => {
  for (const explicit of [false, true]) {
    let releaseOld, reads = 0;
    const f = fixture(() => ++reads === 1 ? new Promise(resolve => { releaseOld = resolve; }) : empty('not_started'), () => ready());
    connectionIntent(f, true, explicit);
    const old = f.M.loadModels('grok', '/synthetic', null, { discover: explicit });
    await Promise.resolve(); await f.M.refreshConnections(); releaseOld(empty('not_started')); await old;
    for (let i = 0; i < 8; i++) await Promise.resolve();
    assert.equal(f.calls.filter(([method]) => method === 'POST').length, explicit ? 1 : 0);
  }
});
test('connection update discovers only the current active agent and ignores disconnected composers', async () => {
  for (const connected of [true, false]) {
    const f = fixture(() => empty('not_started'), () => ready()), env = connectionIntent(f, false);
    env.st.target.id = 'claude'; env.el.isConnected = connected;
    await f.M.refreshConnections(); for (let i = 0; i < 8; i++) await Promise.resolve();
    const posts = f.calls.filter(([method]) => method === 'POST');
    assert.equal(posts.length, connected ? 1 : 0);
    if (connected) assert.equal(posts[0][1], '/api/engines/claude/models/discover');
  }
});
test('first selected native agent automatically discovers once, concurrent callers and new dialogues reuse it', async () => {
  let release, entered;
  const started = new Promise(r => { entered = r; });
  const f = fixture(() => empty('not_started'), () => { entered(); return new Promise(r => { release = r; }); });
  const a = f.M.loadModels('grok', '/synthetic', null, { discover: true });
  const b = f.M.loadModels('grok', '/synthetic', null, { discover: true });
  await Promise.race([started, new Promise(r => setTimeout(r, 20))]);
  assert.equal(f.calls.filter(([method]) => method === 'POST').length, 1);
  release(ready());
  const results = await Promise.all([a, b]);
  assert.equal(results[0].models[0].id, 'opaque/native-model');
  assert.equal(results[1].models[0].id, 'opaque/native-model');
  await f.M.loadModels('grok', '/synthetic', null, { discover: true });
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1][1], '/api/engines/grok/models/discover');
  assert.equal(f.calls[1][2].project, '/synthetic');
});
test('ordinary history reads never discover; explicit menu may upgrade the cached empty result', async () => {
  const f = fixture(() => empty('not_started'), () => ready());
  await f.M.loadModels('grok', '/synthetic');
  assert.equal(f.calls.length, 1);
  const result = await f.M.loadModels('grok', '/synthetic', null, { discover: true });
  assert.equal(result.models.length, 1);
  assert.equal(f.calls.filter(([method]) => method === 'POST').length, 1);
  assert.ok(f.calls.every(([, route]) => !route.includes('codex')));
});
test('terminal discovery results and automatic transport failure are not retried until explicit refresh', async () => {
  for (const status of ['empty', 'failed', 'auth_required', 'unavailable', 'unsupported']) {
    const f = fixture(() => empty('not_started'), () => empty(status));
    await f.M.loadModels('grok', '/synthetic', null, { discover: true });
    await f.M.loadModels('grok', '/synthetic', null, { discover: true });
    assert.equal(f.calls.filter(([method]) => method === 'POST').length, 1, status);
  }
  const f = fixture(() => empty('not_started'), () => { throw new Error('synthetic unavailable'); });
  await f.M.loadModels('grok', '/synthetic', null, { discover: true });
  await f.M.loadModels('grok', '/synthetic', null, { discover: true });
  assert.equal(f.calls.filter(([method]) => method === 'POST').length, 1);
});
test('offline discovery permits a shared cache read when reopening without replaying discovery', async () => {
  let reads = 0;
  const f = fixture(() => ++reads === 1 ? empty('not_started') : ready(), () => {
    throw Object.assign(new Error('无法连接本机服务'), { status: 0 });
  });
  const open = () => f.M.loadModels('codex', '/synthetic', null, { discover: true });
  assert.equal((await open()).status, 'error');
  const results = await Promise.all([open(), open()]);
  assert.deepEqual(f.calls.map(([method]) => method), ['GET', 'POST', 'GET']);
  for (const cat of results) assert.equal(cat.models[0].supportedEfforts[0].id, 'opaque-effort');
});
test('coming online recovers only the mounted thread catalog with a passive read', async () => {
  let reads = 0;
  const f = fixture(() => {
    if (!reads++) throw Object.assign(new Error('无法连接本机服务'), { status: 0 });
    return ready();
  }, () => assert.fail('unexpected live discovery'));
  const env = connectionIntent(f, true);
  env.st.target.id = 'codex';
  await f.M.loadModels('codex', '/synthetic');
  env.el.isConnected = false;
  await env.onCatalogReconnect();
  assert.equal(f.calls.length, 1);
  env.el.isConnected = true;
  await env.onCatalogReconnect();
  await env.onCatalogReconnect();
  assert.deepEqual(f.calls.map(([method]) => method), ['GET', 'GET']);
  assert.equal(f.M.modelCatalog('codex', null, '/synthetic').status, 'ready');
});
test('unrelated API responses cannot cause unbounded retries when the catalog remains offline', async () => {
  const f = fixture(() => { throw Object.assign(new Error('无法连接本机服务'), { status: 0 }); });
  const env = connectionIntent(f, true);
  await f.M.loadModels('grok', '/synthetic');
  for (let i = 0; i < 4; i++) await env.onCatalogReconnect();
  assert.deepEqual(f.calls.map(([method]) => method), ['GET', 'GET']);
  await f.M.loadModels('grok', '/synthetic', null, { discover: true });
  assert.equal(f.calls.length, 3, 'the picker still permits a manual retry');
});
test('local ready metadata avoids discovery and Pi never requests remote discovery', async () => {
  const f = fixture(() => ({ ...ready(), catalogScope: 'engine' }), () => { throw new Error('unexpected discovery'); });
  await f.M.loadModels('codex', '/one', null, { discover: true });
  await f.M.loadModels('codex', '/two', null, { discover: true });
  await f.M.loadModels('pi', '/one', 'synthetic-source', { discover: true });
  assert.equal(f.calls.filter(([method]) => method === 'POST').length, 0);
});
test('every selected native engine uses its own discovery endpoint; terminal server states never auto retry', async () => {
  for (const engine of ['codex', 'grok', 'claude', 'kimi', 'gemini', 'antigravity', 'copilot', 'qwen', 'opencode']) {
    const f = fixture(() => empty('not_started'), () => ready());
    await f.M.loadModels(engine, '/synthetic', null, { discover: true });
    assert.deepEqual(f.calls.map(([method, route]) => [method, route.split('?')[0]]), [
      ['GET', '/api/engines/' + engine + '/models'], ['POST', '/api/engines/' + engine + '/models/discover']
    ]);
  }
  for (const status of ['empty', 'failed', 'auth_required', 'unavailable', 'unsupported']) {
    const f = fixture(() => empty(status), () => { throw new Error('unexpected automatic retry'); });
    await f.M.loadModels('grok', '/synthetic', null, { discover: true });
    assert.equal(f.calls.length, 1, status);
  }
});
test('discovery joins a server pending attempt and only explicit refresh retries a terminal failure', async () => {
  const f = fixture(() => empty('running'), route => route.endsWith('/discover') ? empty('failed') : ready());
  await f.M.loadModels('grok', '/synthetic', null, { discover: true });
  await f.M.loadModels('grok', '/synthetic', null, { discover: true });
  assert.equal(f.calls.length, 2);
  await f.M.refreshModels('grok', '/synthetic');
  const result = await f.M.loadModels('grok', '/synthetic', null, { discover: true });
  assert.equal(result.models[0].id, 'opaque/native-model');
  assert.equal(f.calls.length, 3); assert.ok(f.calls[2][1].endsWith('/refresh'));
});
test('automatic discovery shares an explicit refresh that starts after the cache read', async () => {
  const f = fixture(() => empty('not_started'), () => ready());
  await f.M.loadModels('grok', '/synthetic');
  const automatic = f.M.loadModels('grok', '/synthetic', null, { discover: true });
  const explicit = f.M.refreshModels('grok', '/synthetic');
  await Promise.all([automatic, explicit]);
  assert.deepEqual(f.calls.filter(([method]) => method === 'POST').map(([, route]) => route), ['/api/engines/grok/models/refresh']);
});
test('a running SSE snapshot cannot replace the explicit refresh result', async () => {
  let handlers, release;
  const previous = { ...ready(), models: [{ id: 'old' }] };
  const f = fixture(() => previous, () => new Promise(resolve => { release = resolve; }));
  f.MH.api.stream = (_route, events) => { handlers = events; return () => {}; };
  f.M.watch('synthetic-session');
  await f.M.loadModels('codex', '/synthetic');
  const work = f.M.refreshModels('codex', '/synthetic');
  await Promise.resolve();
  handlers.models({ ...previous, engineId: 'codex', project: '/synthetic', discovery: { status: 'running' } });
  release({ ...ready(), models: [{ id: 'fresh' }] });
  assert.equal((await work).models[0].id, 'fresh');
  assert.equal(f.M.modelCatalog('codex', null, '/synthetic').models[0].id, 'fresh');
});
test('an explicit refresh cannot claim success from a pending-identity response or an unavailable engine', async () => {
  for (const response of [{ ...ready(), identityVerification: 'pending' }, { ...ready(), discovery: { status: 'unavailable' } }]) {
    const f = fixture(() => ready(), () => response);
    await assert.rejects(f.M.refreshModels('codex', '/synthetic'), /刷新/);
  }
});
test('connection change retires discovery attempts and late responses; new binding discovers once', async () => {
  let release, entered;
  const started = new Promise(r => { entered = r; });
  let discoveryCount = 0;
  const f = fixture(() => empty('not_started'), () => ++discoveryCount === 1 ? (entered(), new Promise(r => { release = r; })) : ready());
  await f.M.refreshConnections();
  const old = f.M.loadModels('grok', '/synthetic', null, { discover: true });
  await Promise.race([started, new Promise(r => setTimeout(r, 20))]);
  assert.equal(discoveryCount, 1);
  await f.changeConnection();
  const fresh = await f.M.loadModels('grok', '/synthetic', null, { discover: true });
  release({ ...ready(), models: [{ id: 'retired-model' }] });
  await old;
  assert.equal(fresh.models[0].id, 'opaque/native-model');
  assert.equal(f.M.modelCatalog('grok', null, '/synthetic').models[0].id, 'opaque/native-model');
  assert.equal(discoveryCount, 2);
});
test('confirmed missing to installed retires unavailable attempt even when executable configuration is unchanged', async () => {
  let attempts = 0;
  const f = fixture(() => empty('not_started'), () => ++attempts === 1 ? empty('unavailable') : ready(),
    { id: 'grok', command: 'same-synthetic-path', protocol: 'acp', enabled: true, found: false });
  await f.M.refreshConnections();
  f.M.settings = { agentDefaults: { grok: { model: 'opaque/native-model', effort: 'opaque-effort' } } };
  await f.M.loadModels('grok', '/synthetic', null, { discover: true });
  assert.equal(attempts, 1);
  await f.setFound(true);
  assert.equal(f.M.modelCatalog('grok', null, '/synthetic'), null);
  const catalog = await f.M.loadModels('grok', '/synthetic', null, { discover: true });
  assert.equal(catalog.models[0].id, 'opaque/native-model'); assert.equal(attempts, 2);
  assert.equal(f.calls.filter(([, route]) => route.startsWith('/api/engines/') && !route.endsWith('/discover')).length, 2);
  assert.equal(f.M.settings.agentDefaults.grok.effort, 'opaque-effort');
});
test('confirmed installed to missing clears old native capabilities while retaining explicit preferences', async () => {
  const f = fixture(() => ready(), () => { throw new Error('unexpected discovery'); },
    { id: 'grok', command: 'same-synthetic-path', protocol: 'acp', enabled: true, found: true });
  await f.M.refreshConnections(); await f.M.loadModels('grok', '/synthetic');
  f.M.settings = { agentDefaults: { grok: { effort: 'opaque-effort' } } };
  await f.setFound(false);
  assert.equal(f.M.modelCatalog('grok', null, '/synthetic'), null); assert.equal(f.M.models.grok, undefined);
  assert.equal(f.M.settings.agentDefaults.grok.effort, 'opaque-effort');
  assert.equal(f.calls.filter(([method]) => method === 'POST').length, 0);
});
test('composer automatic discovery is opt-in for home and explicit selection/menu, never history mount', () => {
  assert.ok(/M\.loadModels\(st\.target\.id, st\.project, st\.sourceConnectionId, \{ discover: !thread \}\)/.test(composerSource), 'history mount must keep discovery disabled');
  assert.ok(/M\.loadModels\(t\.id, st\.project, st\.sourceConnectionId, \{ discover: true \}\)/.test(composerSource), 'explicit agent selection must allow one metadata discovery');
  assert.ok(/M\.loadModels\(e, project, sourceId, \{ discover: true \}\)/.test(composerSource), 'model menu must upgrade an empty cached directory');
});
function piPicker() {
  const noop = () => {}, menus = [], saved = [], errors = [];
  const sources = [
    { id: 'source-a', name: 'Source A', revision: 3, models: [{ id: 'same/opaque-id', name: 'Shared model' }] },
    { id: 'source-b', name: 'Source B', revision: 7, models: [{ id: 'same/opaque-id', name: 'Shared model' }, { id: 'disabled-model', enabled: false }] },
    { id: 'disabled-source', name: 'Hidden source', revision: 2, enabled: false, models: [{ id: 'unavailable' }] }
  ];
  const st = { target: { kind: 'agent', id: 'pi' }, sourceConnectionId: null, model: null, effort: null, files: [], refs: [], mode: 'read-only', sending: false, skillNames: [], mcpServerNames: [] };
  const env = { st, piSelectionEpoch: 0, local: null, thread: true, input: { value: '', focus: noop }, el: { isConnected: true },
    M: { modelSources: sources, modelSource: id => sources.find(s => s.id === id), loadModelSources: async () => sources, loadModels: noop,
      piBindingLocked: () => false, agents: () => [{ id: 'pi', state: 'ok' }], capabilities: () => ({}) },
    MH: { menu: { open: (anchor, options) => menus.push(options) }, icon: () => '', tile: () => '', engineName: String, MODE_INFO: { 'read-only': { label: '只读', icon: '', desc: '只读' } } },
    selectedCatalog: () => ({ status: 'ready', models: [] }), getSession: () => null, liveChip: anchor => anchor, esc: String,
    persistChoice: () => saved.push({ source: st.sourceConnectionId, revision: st.sourceConnectionRevision, model: st.model }), renderBar: noop,
    setError: message => errors.push(message), sessionBusy: () => false, sourceLocked: () => false,
    bindingNotice: noop, modelName: (engine, id) => id, sendTip: () => '', steerable: () => false, leftEl: {}, rightEl: {}, fitBar: noop };
  const a = composerSource.indexOf('    async function modelMenu('), b = composerSource.indexOf('    function effortMenu(', a);
  vm.runInNewContext(composerSource.slice(a, b) + '\nthis.open=modelMenu;this.select=selectPiModel;', env);
  return { env, sources, st, menus, saved, errors };
}
test('Pi unified menu groups enabled models by source without per-row source labels or automatic selection', async () => {
  const f = piPicker(); await f.env.open({ isConnected: true });
  const items = f.menus[0].items;
  assert.deepEqual(Array.from(items.filter(i => i.type === 'label'), i => i.title), ['Source A', 'Source B']);
  const models = items.filter(i => i.modelId);
  assert.equal(models.length, 2); assert.notEqual(models[0].id, models[1].id);
  assert.ok(models.every(i => !/Source A|Source B/.test(i.desc)));
  assert.equal(f.st.model, null); assert.equal(f.saved.length, 0);
  await f.menus[0].onSelect(models[1]);
  assert.deepEqual(f.saved[0], { source: 'source-b', revision: 7, model: 'same/opaque-id' });
  await f.env.select('source-a', 'same/opaque-id');
  assert.deepEqual(f.saved[1], { source: 'source-a', revision: 3, model: 'same/opaque-id' });
});
test('Pi input bar contains only Agent and unified model controls, not a separate source control', () => {
  const f = piPicker(), noop = () => {};
  f.env.thread = true; f.env.MH.effortLabel = String;
  const a = composerSource.indexOf('  function effortsOf('), b = composerSource.indexOf('  function teamById(', a);
  const p = composerSource.indexOf('    function pill('), q = composerSource.indexOf('    function sessionBusy()', p);
  const c = composerSource.indexOf('    function renderBar()'), d = composerSource.indexOf('    /** 控制条按实际宽度', c);
  f.env.M.modelCatalog = f.env.selectedCatalog; f.env.input.value = ''; f.env.persistChoice = noop;
  vm.runInNewContext(composerSource.slice(a, b) + composerSource.slice(p, q) + composerSource.slice(c, d) + '\nrenderBar();', f.env);
  assert.match(f.env.rightEl.innerHTML, /data-cmp="model"/);
  assert.doesNotMatch(f.env.rightEl.innerHTML, /data-cmp="source"/);
});
test('stale Pi menu cannot silently bind a newer source revision', async () => {
  const f = piPicker(); await f.env.open({ isConnected: true });
  const choice = f.menus[0].items.find(item => item.sourceId === 'source-b');
  f.sources[1].revision = 8;
  await f.menus[0].onSelect(choice);
  assert.equal(f.saved.length, 0); assert.equal(f.st.sourceConnectionId, null);
  assert.ok(f.errors.some(message => /来源已更新/.test(message)));
});
test('explicit Pi model selection preserves revision through preferences and rejects changed source before submission', async () => {
  const f = piPicker(); await f.env.select('source-b', 'same/opaque-id');
  const cs = { prefs: {} };
  Object.assign(f.env, { cs, settings: {}, thread: false, MH: { ...f.env.MH, save() {} } });
  const a = composerSource.indexOf('    function applyAgentPrefs()'), b = composerSource.indexOf('    /* ---------- 结构 ---------- */', a);
  vm.runInNewContext(composerSource.slice(a, b) + '\npersistChoice();st.sourceConnectionRevision=null;applyAgentPrefs();', f.env);
  assert.equal(f.st.sourceConnectionRevision, 7);
  f.env.cs = { prefs: { pi: { sourceConnectionId: 'source-b', model: 'same/opaque-id' } } };
  f.env.settings = { agentDefaults: { pi: { sourceConnectionId: 'source-a', sourceConnectionRevision: 3 } } };
  vm.runInNewContext('applyAgentPrefs();', f.env);
  assert.equal(f.st.sourceConnectionRevision, null, 'legacy source preference must not borrow another default source revision');
  f.st.sourceConnectionRevision = 7;
  f.sources[1].revision = 8;
  f.env.thread = true; f.env.input.value = 'synthetic request'; f.env.opts = {};
  Object.assign(f.env, { closeMention() {}, isImageAttachment: () => false, imageProblem: () => null });
  const c = composerSource.indexOf('    async function submit('), d = composerSource.indexOf('    /* ---------- 事件 ---------- */', c);
  vm.runInNewContext(composerSource.slice(c, d) + '\nthis.submit=submit;', f.env);
  await f.env.submit();
  assert.ok(f.errors.some(message => /来源已更新/.test(message)));
  assert.equal(f.st.sending, false); assert.equal(f.env.input.value, 'synthetic request');
});
test('selecting claude-opus-5-5 or any model in an in-use source never fails with model_source_in_use', async () => {
  const f = piPicker();
  let ensureCalls = 0;
  f.env.M.ensurePiReasoning = async () => {
    ensureCalls++;
    throw Object.assign(new Error('model_source_in_use'), { status: 409, code: 'model_source_in_use' });
  };
  f.sources[0].models.push({
    id: 'claude-opus-5-5',
    name: 'claude-opus-5-5',
    reasoningSnapshot: { version: 1, fingerprint: 'a'.repeat(64), capability: { mode: 'auto', match: 'inferred', levels: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' } }
  });
  await f.env.select('source-a', 'claude-opus-5-5', 3);
  assert.equal(ensureCalls, 0, 'already-resolved model snapshot does not block on ensurePiReasoning');
  assert.equal(f.st.model, 'claude-opus-5-5');
  assert.equal(f.st.sourceConnectionId, 'source-a');
  assert.equal(f.errors.filter(Boolean).length, 0);

  // Even for a legacy model without snapshot when source is in use (409 model_source_in_use), selection succeeds
  await f.env.select('source-b', 'same/opaque-id', 7);
  assert.equal(ensureCalls, 1);
  assert.equal(f.st.model, 'same/opaque-id');
  assert.equal(f.st.sourceConnectionId, 'source-b');
  assert.equal(f.errors.filter(Boolean).length, 0);
});
