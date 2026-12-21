'use strict';
// Execute production settings metadata and folder actions with synthetic paths only.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../v05/js/view-settings.js'), 'utf8');
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return {promise, resolve, reject}; };
const tick = () => new Promise(resolve => setImmediate(resolve));
const plain = value => JSON.parse(JSON.stringify(value));
function fixture(options = {}) {
  const settings = {defaultProject: null}, calls = {get: [], patch: [], browse: 0, create: [], toasts: [], paints: 0};
  const owner = {alive: true, id: 'general', offs: []}, timers = new Map(), listeners = {};
  const norm = value => String(value || '').replaceAll('\\', '/').replace(/\/$/, '').toLowerCase();
  const M = {settings, projects: [], normPath: norm, project: p => M.projects.find(x => norm(x.path) === norm(p)), normalizeExecutionMode: () => 'read-only',
    browseFolder: () => { calls.browse++; return options.browse ? options.browse() : {cancelled: true}; },
    createProject: async body => { calls.create.push(body); return {id: 'synthetic', ...body}; }, refreshProjects: async () => {}};
  const esc = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  const MH = {api: {get: (url, opts) => { calls.get.push({url, opts}); return options.get ? options.get(url, opts) : Promise.resolve({workingDirectory: settings.defaultProject || 'C:/Synthetic/data/workspaces/default', configuredDefault: settings.defaultProject}); }},
    on: (key, fn) => { (listeners[key] ||= []).push(fn); return () => {}; }, icon: () => '', tile: () => '', toast: text => calls.toasts.push(text),
    basename: value => String(value).split(/[\\/]/).pop(), engineName: value => value, state: {}, MODE_INFO: {'read-only': {short: '只读'}}, modeLabel: () => '只读', effortLabel: value => value};
  const env = {M, MH, ctx: owner, PICK: {}, SECT: {}, CAT: {}, K: {errText: e => e.message || String(e)}, sched: {run: () => {calls.paints++;}}, sv: key => settings[key], esc,
    patch: async (body, marks, opts) => { if (opts?.guard && !opts.guard()) return; calls.patch.push(body); if (options.patch) await options.patch(body); Object.assign(settings, body); },
    Promise, AbortController, setTimeout: fn => {const id = timers.size + 1; timers.set(id, fn); return id;}, clearTimeout: id => timers.delete(id),
    head: () => ({key: 'head'}), secIcon: () => '', themePicker: () => '', accentPicker: () => '', seg: () => '', sw: () => '', window: {},
    card: (key, value) => ({key, ...value}), row: (key, label, desc, ctrl) => ({key, label, desc, ctrl}), picker: (key, type, text, opts) => ({key, type, text, ...opts})};
  const a = source.indexOf('  let projectBrowse ='), b = source.indexOf('  function engineItems(', a);
  const c = source.indexOf('  SECT.general ='), d = source.indexOf('  /* ---------------------------- 智能体', c);
  assert.ok(a >= 0 && b > a && c >= 0 && d > c);
  vm.runInNewContext(source.slice(a,b) + source.slice(c,d) + '\nthis.readWorkspace=loadDefaultWorkspace;this.workspaceState=defaultWorkspaceState;', env);
  return {M, MH, env, settings, owner, calls, timers, fire: key => (listeners[key] || []).forEach(fn => fn()),
    read: force => env.readWorkspace(force), state: () => env.workspaceState(), menu: () => env.PICK.project(),
    row: () => env.SECT.general.groups().find(x => x.key === 'defaults').rows.find(x => x.key === 'defproj'),
    mount: () => env.SECT.general.mount(owner), unmount: () => { owner.alive = false; owner.offs.forEach(fn => fn()); env.ctx = null; }};
}

test('rendering settings makes no writes or directory creation; mounting reads only real metadata', async () => {
  const f = fixture();
  assert.equal(f.row().label, '默认项目文件夹');
  assert.equal(f.row().ctrl.text, '应用默认文件夹');
  assert.equal(f.calls.get.length, 0);
  f.mount(); await tick();
  assert.deepEqual(f.calls.get.map(x => x.url), ['/api/projects/default-workspace']);
  assert.equal(f.state().status, 'ready');
  assert.match(f.row().desc, /C:\/Synthetic\/data\/workspaces\/default/);
  assert.match(f.row().desc, /首次使用自动创建/);
  assert.equal(f.menu().items.find(x => x.value === null).desc, 'C:/Synthetic/data/workspaces/default');
  assert.deepEqual(f.calls.patch, []); assert.deepEqual(f.calls.create, []); assert.equal(f.calls.browse, 0);
  assert.equal(f.timers.size, 0);
});

test('real core mount-then-route ordering still accepts the current metadata response', async () => {
  const gate = deferred(), f = fixture({get: () => gate.promise});
  f.mount(); f.fire('route'); await tick();
  assert.equal(f.calls.get.length, 1);
  gate.resolve({workingDirectory: 'C:/Synthetic/mounted', configuredDefault: null}); await tick();
  assert.equal(f.state().status, 'ready'); assert.equal(f.state().path, 'C:/Synthetic/mounted');
  assert.match(f.row().desc, /C:\/Synthetic\/mounted/);
});

test('configured directory metadata is displayed escaped; reads never modify project selection', async () => {
  const f = fixture(); f.settings.defaultProject = 'C:/Synthetic/<folder>';
  await f.read();
  assert.match(f.row().desc, /&lt;folder&gt;/);
  assert.equal(f.row().ctrl.tip, 'C:/Synthetic/<folder>');
  assert.equal(f.settings.defaultProject, 'C:/Synthetic/<folder>');
  assert.deepEqual(f.calls.patch, []);
});

test('failed or malformed metadata remains unconfirmed and offers a retry without creating a directory', async () => {
  for (const get of [() => Promise.reject(Error('synthetic not found')), () => Promise.resolve({configuredDefault: null}), () => Promise.resolve({workingDirectory: 'C:/Synthetic/wrong', configuredDefault: 'C:/stale'})]) {
    const f = fixture({get}); await f.read();
    assert.equal(f.state().status, 'error');
    assert.match(f.row().desc, /未确认.*选择文件夹修改/);
    assert.equal(f.row().ctrl.tip, '');
    assert.ok(f.menu().items.some(x => x.retryWorkspace));
    assert.deepEqual(f.calls.create, []); assert.deepEqual(f.calls.patch, []);
  }
});

test('a hung request times out, aborts and can be explicitly retried', async () => {
  let attempt = 0;
  const f = fixture({get: () => ++attempt === 1 ? new Promise(() => {}) : {workingDirectory: 'C:/Synthetic/retried', configuredDefault: null}});
  const pending = f.read(); await tick();
  [...f.timers.values()][0](); await pending;
  assert.equal(f.calls.get[0].opts.signal.aborted, true); assert.equal(f.state().status, 'error'); assert.equal(f.timers.size, 0);
  const menu = f.menu(), item = menu.items.find(x => x.retryWorkspace); await menu.onSelect(item.value, item);
  assert.equal(f.state().status, 'ready'); assert.equal(f.state().path, 'C:/Synthetic/retried');
});

test('late metadata cannot overwrite a changed setting, new page owner, or unmounted page', async () => {
  for (const change of [f => {f.settings.defaultProject = 'C:/Synthetic/new';}, f => {f.env.ctx = {alive: true, id: 'general'};}, f => f.unmount()]) {
    const gate = deferred(), f = fixture({get: () => gate.promise}); const pending = f.read(); await tick();
    change(f); gate.resolve({workingDirectory: 'C:/Synthetic/stale', configuredDefault: null}); await pending;
    assert.ok(!f.state() || f.state().status !== 'ready'); assert.deepEqual(f.calls.patch, []);
  }
});

test('same-view update route events keep an in-flight read valid instead of leaving it stuck loading', async () => {
  const gate = deferred(), f = fixture({get: () => gate.promise}); f.mount(); f.fire('route'); await tick();
  f.fire('route'); f.fire('settings'); gate.resolve({workingDirectory: 'C:/Synthetic/same-page', configuredDefault: null}); await tick();
  assert.equal(f.state().status, 'ready'); assert.equal(f.state().path, 'C:/Synthetic/same-page');
  assert.equal(f.calls.get.length, 1); assert.equal(f.timers.size, 0);
});

test('settings change retires the old request and reads the new default once', async () => {
  const first = deferred(), f = fixture({get: () => f.calls.get.length === 1 ? first.promise : {workingDirectory: 'C:/Synthetic/new', configuredDefault: 'C:/Synthetic/new'}});
  f.mount(); await tick(); f.settings.defaultProject = 'C:/Synthetic/new'; f.fire('settings'); await tick();
  first.resolve({workingDirectory: 'C:/Synthetic/stale', configuredDefault: null}); await tick();
  assert.equal(f.calls.get[0].opts.signal.aborted, true); assert.equal(f.state().path, 'C:/Synthetic/new');
  f.fire('settings'); await tick(); assert.equal(f.calls.get.length, 2); assert.equal(f.timers.size, 0);
});

test('folder picker saves a registered chosen path, while cancellation and failures preserve the default', async () => {
  const f = fixture({browse: () => ({path: 'C:/Synthetic/chosen'})});
  const menu = f.menu(), browse = menu.items.find(x => x.browse); await menu.onSelect(browse.value, browse);
  assert.deepEqual(plain(f.calls.create), [{path: 'C:/Synthetic/chosen'}]);
  assert.deepEqual(plain(f.calls.patch), [{defaultProject: 'C:/Synthetic/chosen'}]);
  for (const browse of [() => ({cancelled: true}), () => {throw Error('synthetic dialog unavailable');}]) {
    const f = fixture({browse}); f.settings.defaultProject = 'C:/Synthetic/kept'; const menu = f.menu(), item = menu.items.find(x => x.browse); await menu.onSelect(item.value, item);
    assert.equal(f.settings.defaultProject, 'C:/Synthetic/kept'); assert.deepEqual(f.calls.patch, []);
  }
});

test('switching back to the automatic folder only changes future defaults and never creates on settings read', async () => {
  const f = fixture(); f.settings.defaultProject = 'C:/Synthetic/custom';
  const menu = f.menu(), item = menu.items.find(x => x.value === null); await menu.onSelect(null, item);
  assert.deepEqual(plain(f.calls.patch), [{defaultProject: null}]); assert.deepEqual(f.calls.create, []);
  assert.equal(f.calls.get.length, 0);
});

test('a retired project-settings menu cannot change the current default or open a new dialog', async () => {
  for (const change of [f => f.fire('route'), f => {f.settings.defaultProject = 'C:/Synthetic/new';}, f => {f.env.ctx = {alive: true, id: 'general'};}]) {
    const f = fixture(); f.settings.defaultProject = 'C:/Synthetic/old'; const menu = f.menu(); change(f);
    await menu.onSelect(null, menu.items.find(x => x.value === null));
    await menu.onSelect(undefined, menu.items.find(x => x.browse));
    assert.deepEqual(f.calls.patch, []); assert.equal(f.calls.browse, 0);
  }
});
