'use strict';
// Actual frontend model/composer with synthetic HTTP; no CLI, network, key or inference.
const { test } = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const root = process.env.MH_PICKER_BASELINE || path.join(__dirname, '../v05/js');
const modelSource = fs.readFileSync(path.join(root, 'model.js'), 'utf8');
const composerSource = fs.readFileSync(path.join(root, 'composer.js'), 'utf8');
const coreSource = fs.readFileSync(path.join(root, 'core.js'), 'utf8');
const never = () => new Promise(() => {});
const catalog = (id = 'real/opaque-id') => ({ models: [{ id, name: 'Actual model' }], catalogScope: 'project', discovery: { status: 'ready', canDiscover: false } });
function fixture(get = async () => catalog(), post = never, patch = async () => ({})) {
  const calls = [], listeners = new Map(), noop = () => {}, menus = [], updates = [];
  const MH = { emit(event, data) { for (const fn of [...(listeners.get(event) || [])]) fn(data); },
    on(event, fn) { if (!listeners.has(event)) listeners.set(event, new Set()); listeners.get(event).add(fn); return () => listeners.get(event).delete(fn); },
    api: { get: async route => { calls.push(['GET', route]); return get(route); }, post: async (route, body) => { calls.push(['POST', route, body]); return post(route, body); },
      patch: async (route, body) => { calls.push(['PATCH', route, body]); return patch(route, body); }, qs: values => '?' + new URLSearchParams(values).toString() } };
  vm.runInNewContext(modelSource, { window: { MH }, document: { hidden: false, addEventListener: noop }, localStorage: { getItem: () => null }, setTimeout: noop, clearTimeout: noop, setInterval: noop, clearInterval: noop, console });
  let current = null;
  const menu = MH.menu = { open(anchor, options) { menu.close(); current = { anchor, options }; menus.push(current); return menu; },
    close() { const previous = current; current = null; if (previous && previous.options.onClose) previous.options.onClose(); },
    isOpen: () => !!current, anchor: () => current && current.anchor,
    update(items, options = {}) { if (!current || options.expectedAnchor && options.expectedAnchor !== current.anchor) return false; current.options.items = items; if (options.anchor) current.anchor = options.anchor; updates.push(items); return true; } };
  const st = { target: { kind: 'agent', id: 'grok' }, project: '/synthetic', sourceConnectionId: null, model: 'saved-preference-only', effort: null };
  let chip = { isConnected: true };
  Object.assign(MH, { icon: () => '', engineName: String, ago: String, go: noop, toast: noop, MODE_INFO: { 'read-only': { label: '只读', icon: '', desc: '只读' }, project: { label: '请求批准', icon: '', desc: '请求批准' } } });
  // No team/space is selected in these directory latency fixtures.
  const env = { MH, M: MH.model, st, curMember: () => null, spaceOf: () => null, spaceAllows: () => true, permissionForNextTurn: () => false, piSelectionEpoch: 0, local: null, modelDiscoveryIntent: false, el: { isConnected: true, querySelector: () => chip },
    liveChip: anchor => anchor && anchor.isConnected ? anchor : chip, getSession: () => null, esc: String,
    modelName: (engine, id) => id, sourceLocked: () => false, bindingNotice: noop, persistChoice: noop, renderBar: noop,
    input: { value: '', focus: noop }, setError: noop, selectPiModel: noop, effortsOf: () => [] };
  const a = composerSource.indexOf('    async function modelMenu('), b = composerSource.indexOf('    function effortMenu(', a);
  vm.runInNewContext(composerSource.slice(a, b) + '\nthis.open=modelMenu;', env);
  return { env, st, M: MH.model, MH, calls, menus, updates, open: () => env.open(chip), close: menu.close,
    current: () => current, replaceAnchor: () => { chip.isConnected = false; chip = { isConnected: true }; return chip; } };
}
test('warm native directory opens synchronously while a real frontend refresh request never settles', async () => {
  const f = fixture(); await f.M.loadModels('grok', '/synthetic');
  f.M.refreshModels('grok', '/synthetic'); await Promise.resolve();
  f.open();
  assert.equal(f.menus.length, 1, 'warm picker must open before any awaited metadata request');
  assert.ok(f.current().options.items.some(item => item.id === 'real/opaque-id'));
  assert.ok(!f.current().options.items.some(item => item.id === 'saved-preference-only'));
  assert.equal(f.calls.filter(([method]) => method === 'POST').length, 1, 'opening cached picker must not start another live request');
});
test('Codex picker retains a saved model during identity verification and allows choosing the engine default', async () => {
  const f = fixture(async () => ({ ...catalog('cached-model'), identityVerification: 'pending' }));
  f.st.target.id = 'codex'; f.st.effort = 'high';
  const saved = [];
  f.env.persistThreadModelChoice = async fields => { saved.push(fields); };
  await f.M.loadModels('codex', '/synthetic');
  f.open();
  const options = f.current().options;
  assert.equal(options.items.find(i => i.id === 'cached-model').disabled, true);
  assert.equal(f.st.model, 'saved-preference-only');
  const nativeDefault = options.items.find(i => i.id === '');
  assert.equal(nativeDefault.disabled, false);
  options.onSelect(nativeDefault);
  assert.equal(f.st.model, null);
  assert.equal(f.st.effort, null);
  assert.deepEqual(JSON.parse(JSON.stringify(saved)), [{ model: null, effort: null }]);
});

test('rereading a list that still advertises a refused Codex model requires a deliberate retry selection', async () => {
  const f = fixture(async () => catalog('denied'), async () => catalog('denied'));
  const { env, st, M } = f;
  st.target.id = 'codex'; st.memberId = 'member-a'; st.model = 'denied';
  const session = { id: 's', memberId: st.memberId, messages: [{ id: 'failure', role: 'agent', engine: 'codex',
    status: 'failed', requestedModel: 'denied', error: JSON.stringify({error:{code:'model_not_found'}}) }] };
  env.getSession = () => session;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'agent-view.js'), 'utf8'), {window:{MH: env.MH}});
  await M.loadModels('codex', '/synthetic');
  f.open();
  f.current().options.onSelect(f.current().options.items.find(it => it.id === '__refresh'));
  await new Promise(resolve => setImmediate(resolve));
  f.open();
  const menu = f.current().options;
  assert.equal(menu.items.find(it => it.id === 'denied').disabled, true);
  assert.equal(menu.items.find(it => it.id === '').disabled, false);
  assert.equal(st.model, 'denied');
  const retry = menu.items.find(it => it.retryAfterModelRefusal);
  assert.ok(retry);
  assert.equal(st.retryAfterModelRefusal, undefined);
  menu.onSelect(retry);
  assert.equal(st.retryAfterModelRefusal, retry.retryAfterModelRefusal);
  st.memberId = 'member-b'; f.open();
  assert.equal(f.current().options.items.find(it => it.id === 'denied').disabled, false);
  assert.equal(f.current().options.items.some(it => it.retryAfterModelRefusal), false);
  st.memberId = 'member-a';
  Object.assign(session.messages[0], {errorCode: 'TEAM_MODEL_NOT_LISTED', error: 'previous local directory omitted this model'});
  f.open();
  assert.equal(f.current().options.items.find(it => it.id === 'denied').disabled, false);
  assert.equal(f.current().options.items.some(it => it.retryAfterModelRefusal), false);
});
test('cold picker opens loading immediately, then updates the same menu with exact metadata rows', async () => {
  let release;
  const f = fixture(() => new Promise(resolve => { release = resolve; }));
  f.open();
  assert.equal(f.menus.length, 1); assert.ok(f.current().options.items.some(item => /读取|加载/.test(item.html || item.title || '')));
  assert.ok(!f.current().options.items.some(item => item.id === 'saved-preference-only'));
  await Promise.resolve(); release(catalog('exact/new-id'));
  for (let i = 0; i < 8; i++) await Promise.resolve();
  assert.equal(f.menus.length, 1, 'metadata must update in place instead of close/open');
  assert.ok(f.current().options.items.some(item => item.id === 'exact/new-id'));
});
test('closing, switching context or leaving the composer prevents late metadata from reopening or changing a menu', async () => {
  for (const action of ['close', 'engine', 'project', 'source', 'unmount']) {
    let release; const f = fixture(() => new Promise(resolve => { release = resolve; }));
    f.open(); assert.equal(f.menus.length, 1); await Promise.resolve();
    if (action === 'close') f.close();
    if (action === 'engine') f.st.target.id = 'codex';
    if (action === 'project') f.st.project = '/other';
    if (action === 'source') f.st.sourceConnectionId = 'another-source';
    if (action === 'unmount') f.env.el.isConnected = false;
    const updateCount = f.updates.length;
    release(catalog('late/forbidden-id')); for (let i = 0; i < 8; i++) await Promise.resolve();
    assert.equal(f.menus.length, 1, action); assert.equal(f.updates.length, updateCount, action);
  }
});
test('Pi configured models open synchronously while source metadata request is pending', () => {
  const f = fixture(never); f.st.target.id = 'pi';
  f.M.modelSources = [{ id: 'source-a', name: 'Source A', revision: 4, models: [{ id: 'same/id' }] }, { id: 'source-b', name: 'Source B', revision: 7, models: [{ id: 'same/id' }] }];
  f.M.piBindingLocked = () => false; f.open();
  assert.equal(f.menus.length, 1);
  assert.equal(f.current().options.items.filter(item => item.modelId === 'same/id').length, 2);
});
test('a cold loading model control remains clickable so its status menu can open immediately', () => {
  const f = fixture(never), { env } = f;
  Object.assign(env, { thread: true, selectedCatalog: () => ({ status: 'loading', models: [] }), sessionBusy: () => false, steerable: () => false,
    sendTip: () => '', leftEl: {}, rightEl: {}, fitBar() {} });
  Object.assign(f.st, { mode: 'read-only', files: [], refs: [], sending: false }); Object.assign(f.MH, { tile: () => '' });
  const a = composerSource.indexOf('  function effortsOf('), b = composerSource.indexOf('  function teamById(', a);
  const p = composerSource.indexOf('    function pill('), q = composerSource.indexOf('    function sessionBusy()', p);
  const c = composerSource.indexOf('    function renderBar()'), d = composerSource.indexOf('    /** 控制条按实际宽度', c);
  vm.runInNewContext(composerSource.slice(a, b) + composerSource.slice(p, q) + composerSource.slice(c, d) + '\nrenderBar();', env);
  assert.match(env.rightEl.innerHTML, /<button[^>]*data-cmp="model"/);
});
test('metadata updates rebind a replaced model chip without reopening the picker', async () => {
  let release; const f = fixture(() => new Promise(resolve => { release = resolve; }));
  f.open(); await Promise.resolve(); const replacement = f.replaceAnchor();
  release(catalog()); for (let i = 0; i < 8; i++) await Promise.resolve();
  assert.equal(f.menus.length, 1); assert.equal(f.MH.menu.anchor(), replacement);
  f.current().options.onSelect(f.current().options.items.find(item => item.id === 'real/opaque-id'));
  assert.equal(f.st.model, 'real/opaque-id', 'updated visible row must select the same exact model');
});
test('an invalidated native binding cannot update an old menu with late metadata', async () => {
  let release;
  const f = fixture(route => route.startsWith('/api/connections') ? { connections: [{ id: 'grok', command: 'new-synthetic-command' }] } : new Promise(resolve => { release = resolve; }));
  f.open(); await Promise.resolve(); await f.M.refreshConnections();
  const count = f.updates.length; release(catalog('retired/model'));
  for (let i = 0; i < 8; i++) await Promise.resolve();
  assert.equal(f.updates.length, count); assert.equal(f.menus.length, 1);
});
test('pending menu retires visibly when first connection confirmation changes the binding, and explicit reopening selects verified rows', async () => {
  let confirmConnection; const reads = [];
  const f = fixture(route => {
    if (route.split('?')[0] === '/api/state') return { settings: {}, projects: {}, sessions: {}, tasks: {}, workflows: {}, modelCatalogDefaultProject: '/default',
      modelCatalogPendingCatalogs: [{ ...catalog('pending/model'), engineId: 'grok', project: '/default', identityVerification: 'pending' }] };
    if (route.startsWith('/api/connections')) return new Promise(resolve => { confirmConnection = resolve; });
    if (route.startsWith('/api/engines/')) return new Promise(resolve => reads.push(resolve));
    return {};
  });
  await f.M.boot(); f.st.project = '/default'; f.st.model = 'pending/model'; f.open(); await Promise.resolve();
  assert.ok(f.current().options.items.some(item => item.id === 'pending/model'));
  confirmConnection({ connections: [{ id: 'grok', command: 'confirmed-command', version: 'confirmed-version' }] });
  for (let i = 0; i < 8; i++) await Promise.resolve();
  assert.equal(f.current(), null, 'a changed binding must close the old menu instead of leaving inert visible rows');
  reads[0](catalog('retired/model')); for (let i = 0; i < 8; i++) await Promise.resolve();
  assert.equal(f.menus.length, 1, 'late old result must not reopen the retired menu');
  f.open(); await Promise.resolve(); reads[1](catalog('verified/model'));
  for (let i = 0; i < 8; i++) await Promise.resolve();
  const choice = f.current().options.items.find(item => item.id === 'verified/model');
  assert.ok(choice); f.current().options.onSelect(choice); assert.equal(f.st.model, 'verified/model');
});
test('a directory scoped to another project is never borrowed by an omitted/default project', async () => {
  const f = fixture(); f.M.settings = { defaultProject: '/default' };
  await f.M.loadModels('grok', '/other');
  assert.equal(f.M.modelCatalog('grok', null), null);
});
function bootstrapFixture(rows, pending = [], sources = []) {
  let release;
  const f = fixture(route => {
    if (route.split('?')[0] === '/api/state') return { settings: {}, projects: {}, sessions: {}, tasks: {}, workflows: {},
      modelCatalogDefaultProject: '/backend-default', modelCatalogs: rows, modelCatalogPendingCatalogs: pending, modelSources: sources };
    if (route.startsWith('/api/connections')) return never();
    if (route.startsWith('/api/engines/')) return new Promise(resolve => { release = resolve; });
    return {};
  });
  return { ...f, release: value => release(value) };
}
test('bootstrap hydrates server-confirmed exact/default catalogs and Pi sources without another directory read', async () => {
  const f = bootstrapFixture([
    { ...catalog('default/model'), engineId: 'grok', project: '/backend-default' },
    { ...catalog('other/model'), engineId: 'grok', project: '/another' }
  ], [], [{ id: 'source-a', name: 'Saved source', revision: 2, models: [{ id: 'api/model' }] }]);
  await f.M.boot();
  assert.equal(f.M.modelCatalog('grok', null).models[0].id, 'default/model');
  assert.equal(f.M.modelCatalog('grok', null, '/another').models[0].id, 'other/model');
  assert.equal(f.M.modelSourcesLoaded, true); assert.equal(f.M.modelSources[0].revision, 2);
  f.st.project = '/backend-default'; f.open(); assert.equal(f.menus.length, 1);
  assert.ok(!f.calls.some(([, route]) => route.startsWith('/api/engines/')));
});
test('pending bootstrap names open immediately but require a passive confirmation and expose no effort capability', async () => {
  const f = bootstrapFixture([], [{ ...catalog('pending/model'), engineId: 'grok', project: '/backend-default', identityVerification: 'pending', stale: true,
    currentEffort: 'unconfirmed', models: [{ id: 'pending/model', name: 'Saved model', supportedEfforts: ['unconfirmed'] }] }]);
  await f.M.boot(); f.st.project = '/backend-default'; f.open();
  assert.equal(f.menus.length, 1); assert.ok(f.current().options.items.some(item => item.id === 'pending/model'));
  const pending = f.M.modelCatalog('grok', null, '/backend-default');
  assert.equal(pending.currentEffort, null); assert.equal(pending.models[0].supportedEfforts, undefined);
  await Promise.resolve(); assert.equal(f.calls.filter(([, route]) => route.startsWith('/api/engines/')).length, 1);
  assert.equal(f.calls.filter(([method]) => method === 'POST').length, 0);
  f.release({ ...catalog('confirmed/model'), project: '/backend-default' });
  for (let i = 0; i < 8; i++) await Promise.resolve();
  assert.ok(f.current().options.items.some(item => item.id === 'confirmed/model')); assert.equal(f.menus.length, 1);
});
test('Pi source cache is reused for pickers and invalidated by an actual settings change', async () => {
  let revision = 1; const f = fixture(() => ({ sources: [{ id: 'source', revision, models: [{ id: 'api/model' }] }] }));
  await f.M.loadModelSources({ cached: true }); await f.M.loadModelSources({ cached: true });
  assert.equal(f.calls.length, 1); f.M.sourceModels.source = { models: [{ id: 'api/model' }] };
  revision = 2; f.MH.emit('model-sources'); await f.M.loadModelSources({ cached: true });
  assert.equal(f.calls.length, 2); assert.equal(f.M.modelSources[0].revision, 2); assert.equal(f.M.sourceModels.source, undefined);
});
test('clicking the same pending model preserves an explicit unconfirmed effort preference', async () => {
  const f = bootstrapFixture([], [{ ...catalog('pending/model'), engineId: 'grok', project: '/backend-default', identityVerification: 'pending' }]);
  await f.M.boot(); f.st.project = '/backend-default'; f.st.model = 'pending/model'; f.st.effort = 'explicit-unconfirmed';
  f.open(); f.current().options.onSelect(f.current().options.items.find(item => item.id === 'pending/model'));
  assert.equal(f.st.effort, 'explicit-unconfirmed');
});
test('clicking the same Pi source/model row preserves an explicit unconfirmed effort preference', async () => {
  const f = fixture(route => route === '/api/model-sources' ? { sources: [{ id: 'source', name: 'Source', revision: 3, models: [{ id: 'api/model', reasoning: { mode: 'manual', api: 'openai-completions', levels: ['low'], defaultEffort: 'low', protocol: { thinkingFormat: 'openai', supportsReasoningEffort: true } } }] }] } : { models: [] });
  await f.M.loadModelSources(); Object.assign(f.st, { target: { kind: 'agent', id: 'pi' }, sourceConnectionId: 'source', sourceConnectionRevision: 3, model: 'api/model', effort: 'explicit-unconfirmed' });
  f.open(); f.current().options.onSelect(f.current().options.items.find(item => item.modelId === 'api/model')); await Promise.resolve(); await Promise.resolve();
  assert.equal(f.st.effort, 'explicit-unconfirmed');
  assert.equal(f.calls.filter(([method]) => method === 'POST').length, 0, 'Explicit manual configuration is not automatically replaced');
});
test('a source settings edit retires pending metadata reads so late old data cannot mark the cache ready', async () => {
  const replies = [], f = fixture(() => new Promise(resolve => replies.push(resolve)));
  const old = f.M.loadModelSources({ cached: true }); await Promise.resolve();
  f.MH.emit('model-sources'); const fresh = f.M.loadModelSources({ cached: true }); await Promise.resolve();
  assert.equal(f.calls.length, 2, 'new settings must not share a request issued for the old source state');
  replies[1]({ sources: [{ id: 'source', revision: 2, models: [] }] }); await fresh;
  replies[0]({ sources: [{ id: 'source', revision: 1, models: [] }] }); await old;
  assert.equal(f.M.modelSources[0].revision, 2); assert.equal(f.M.modelSourcesLoaded, true);
});
test('confirmed default project settings change moves omitted scope to B while explicit A remains isolated', async () => {
  const f = fixture(route => {
    if (route.split('?')[0] === '/api/state') return { settings: { defaultProject: '/A' }, projects: {}, sessions: {}, tasks: {}, workflows: {}, modelCatalogDefaultProject: '/A',
      modelCatalogs: [{ ...catalog('model/A'), engineId: 'grok', project: '/A' }, { ...catalog('model/B'), engineId: 'grok', project: '/B' }] };
    if (route.startsWith('/api/connections')) return never(); return {};
  }, never, (route, body) => ({ defaultProject: body.defaultProject }));
  await f.M.boot(); assert.equal(f.M.modelCatalog('grok', null).models[0].id, 'model/A');
  await f.M.patchSettings({ defaultProject: '/B' });
  assert.equal(f.M.modelCatalog('grok', null).models[0].id, 'model/B');
  assert.equal(f.M.modelCatalog('grok', null, '/A').models[0].id, 'model/A');
  assert.ok(!f.calls.some(([, route]) => route.startsWith('/api/engines/')));
});
test('late default-A response cannot revert confirmed B settings or contaminate omitted scope', async () => {
  let releaseOld, reads = 0;
  const f = fixture(route => route.startsWith('/api/engines/') ? (++reads === 1 ? new Promise(resolve => { releaseOld = resolve; }) : { ...catalog('model/B'), project: '/B' }) : {},
    never, (route, body) => ({ defaultProject: body.defaultProject }));
  f.M.settings = { defaultProject: '/A' }; f.M.modelCatalogDefaultProject = '/A';
  const old = f.M.loadModels('grok'); await Promise.resolve(); await f.M.patchSettings({ defaultProject: '/B' });
  releaseOld({ ...catalog('model/A'), project: '/A' }); await old;
  assert.equal(f.M.modelCatalog('grok', null), null);
  assert.equal(f.M.modelCatalog('grok', null, '/A').models[0].id, 'model/A');
  await f.M.loadModels('grok'); assert.equal(f.M.modelCatalog('grok', null).models[0].id, 'model/B');
});
test('a late response without project is discarded after default changes instead of being guessed into B', async () => {
  let release, reads = 0;
  const f = fixture(() => ++reads === 1 ? new Promise(resolve => { release = resolve; }) : { ...catalog('model/B'), project: null }, never,
    (route, body) => ({ defaultProject: body.defaultProject }));
  f.M.settings = { defaultProject: '/A' }; f.M.modelCatalogDefaultProject = '/A';
  const pending = f.M.loadModels('grok'); await Promise.resolve(); await f.M.patchSettings({ defaultProject: '/B' });
  release({ ...catalog('unknown/project-model'), project: null }); await pending;
  assert.equal(f.M.modelCatalog('grok', null), null); assert.equal(f.M.modelCatalog('grok', null, '/A'), null);
  await f.M.loadModels('grok'); assert.equal(f.M.modelCatalog('grok', null).models[0].id, 'model/B');
});
test('a current cache-only response with an actual project confirms the canonical default without a loading alias', async () => {
  const f = fixture(() => ({ ...catalog('model/B'), project: '/B' }));
  f.M.settings = { defaultProject: '/A' }; f.M.modelCatalogDefaultProject = '/A';
  await f.M.loadModels('grok');
  assert.equal(f.M.modelCatalogDefaultProject, '/B'); assert.equal(f.M.modelCatalog('grok', null).models[0].id, 'model/B');
  assert.equal(f.M.modelCatalog('grok', null, '/A'), null); assert.equal(f.calls.length, 1);
});
function coreUpdateFixture(searchFocus) {
  const a = coreSource.indexOf('    function update(items, options)'), b = coreSource.indexOf('    const api = { open,', a);
  assert.ok(a >= 0 && b > a, 'core exposes an in-place menu update');
  const c = coreSource.indexOf('    function choose(el,'), d = coreSource.indexOf('    function clearSubTimers(', c);
  const focuses = [], selected = [], rows = [];
  const anchor = { setAttribute() {} }, replacement = { setAttribute() {} }, search = {}, element = { contains: row => rows.includes(row) };
  const env = { document: { activeElement: null, body: {} }, st: { anchor, el: element, search, query: 'needle', active: 1,
    opts: { focus: true, onSelect: item => selected.push(item.id) }, list: { scrollTop: 75 }, items: [{ type: 'label' }, { id: 'a' }, { id: 'b' }] },
    selectable: () => rows, markActive() {}, position() {}, close() {}, closeSubmenu() {}, sub: null };
  function paint() {
    rows.splice(0, rows.length, ...env.st.items.map((item, index) => {
      if (item.type) return null;
      const row = { dataset: { mi: String(index) }, closest: () => row, focus() { focuses.push(item.id); env.document.activeElement = row; } };
      return row;
    }).filter(Boolean));
  }
  paint(); env.document.activeElement = searchFocus ? search : rows[1];
  env.render = () => { assert.equal(env.st.opts.focus, false, 'metadata render cannot steal focus'); paint(); env.st.active = 0; env.st.list.scrollTop = 0; };
  vm.runInNewContext(coreSource.slice(c, d) + coreSource.slice(a, b) + '\nthis.update=update;this.choose=choose;', env);
  return { env, rows, focuses, selected, anchor, replacement, search, element };
}
test('core in-place update retains menu/search/query/scroll and focused logical row while selecting actual new indices', () => {
  const f = coreUpdateFixture(false), { env } = f;
  const items = [{ type: 'label' }, { id: 'new/opaque-model' }, { id: 'b' }, { id: 'a' }];
  assert.equal(env.update(items, { anchor: f.replacement, expectedAnchor: f.anchor, expectedElement: f.element }), true);
  assert.equal(env.st.el, f.element); assert.equal(env.st.search, f.search); assert.equal(env.st.query, 'needle');
  assert.equal(env.st.list.scrollTop, 75); assert.equal(env.st.active, 1); assert.deepEqual(f.focuses, ['b']);
  env.choose(f.rows[0]); assert.deepEqual(f.selected, ['new/opaque-model']);
});
test('core update does not refocus a search input or unrelated element and rejects stale menu identities', () => {
  const f = coreUpdateFixture(true), { env } = f;
  assert.equal(env.update([{ id: 'b' }], { expectedAnchor: {} }), false);
  assert.equal(env.update([{ id: 'b' }], { expectedElement: {} }), false);
  assert.equal(env.update([{ id: 'b' }], { expectedAnchor: f.anchor, expectedElement: f.element }), true);
  assert.equal(env.document.activeElement, f.search); assert.deepEqual(f.focuses, []);
  env.document.activeElement = { outside: true }; env.update([{ id: 'b' }, { id: 'c' }]);
  assert.equal(env.document.activeElement.outside, true); assert.deepEqual(f.focuses, []);
  env.st = null; assert.equal(env.update([{ id: 'late/model' }]), false);
});
