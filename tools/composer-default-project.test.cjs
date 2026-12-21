'use strict';
// Production menu/setProject with synthetic promises and effect spies only.
// No server, project filesystem access, native process, credentials or model.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../v05/js/composer.js'), 'utf8');
const CURRENT = 'D:/synthetic/current', DEFAULT = 'E:/synthetic/configured-default', SCRATCH = 'C:/synthetic/data/workspaces/default';
const copy = value => JSON.parse(JSON.stringify(value));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const flush = async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); };
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
function section(start, end) { const a = source.indexOf(start), b = source.indexOf(end, a); assert.ok(a >= 0 && b > a); return source.slice(a, b); }

function fixture() {
  const calls = [], errors = [], saves = [], requests = [], listeners = new Map();
  let active = null, space = null;
  const M = { settings: { defaultProject: DEFAULT }, projects: [{ id: 'current', path: CURRENT, label: '当前项目' }, { id: 'default', path: DEFAULT, label: '配置的默认项目' }],
    archivedProjects: [], normPath: value => String(value || '').toLowerCase(), gitOf: () => null,
    sidebarProjectGroups: () => M.projects.map(p => ({ path: p.path, project: p, label: p.label })),
    projectByPath: value => M.projects.find(project => project.path === value) || null,
    ensureDefaultWorkspace() { calls.push(['default-workspace']); const pending = deferred(); requests.push(pending); return pending.promise; },
    loadGit: project => calls.push(['git', project]), loadModels: (...args) => calls.push(['models', ...args]) };
  const MH = { model: M, esc, icon: () => '', engineName: String, basename: value => String(value || '').split(/[\\/]/).pop(),
    actions: { 'new-project': () => calls.push(['new-project']) },
    on(name, fn) { listeners.set(name, fn); }, emit(name, data) { calls.push(['emit', name, data]); if (listeners.has(name)) listeners.get(name)(data); },
    menu: { open(anchor, options) { active = { anchor, options }; }, isOpen: () => !!active, anchor: () => active && active.anchor,
      close() { const previous = active; active = null; if (previous?.options.onClose) previous.options.onClose(); } } };
  const st = { project: CURRENT, target: { kind: 'agent', id: 'pi' }, model: 'chosen-model', effort: 'high',
    sourceConnectionId: 'chosen-source', sourceConnectionRevision: 9, mode: 'project', files: [], refs: [] };
  const env = { window: { MH }, MH, M, st, esc, local: null, thread: false, piSelectionEpoch: 4, defaultProjectRequestPending: false,
    el: { isConnected: true }, input: { value: 'Synthetic draft remains', focus: () => calls.push(['focus']) },
    settings: M.settings, spaceOf: () => space,
    SP: { folderLabel: value => MH.basename(value), isEnforced: () => true, openEditor: () => {} },
    persistChoice: () => saves.push(copy(st)), renderAll: () => calls.push(['render']), renderCtx: () => calls.push(['context']),
    renderBar: () => calls.push(['bar']), setError: value => errors.push(value) };
  vm.runInNewContext(source.replace(/\}\)\(\);\s*$/, 'window.projectHelpers={projectPathKey,projectDisplayLabel,composerProjectChoices};})();'), env);
  Object.assign(env, env.window.projectHelpers);
  vm.runInNewContext(section('    function pill(', '    function sessionBusy(') + section('    function projectPill(', '    function renderCtx(') +
    section('    function projectMenu(', '    function addMenu(') + '\nthis.menuFunctions={projectMenu,setProject,projectPill};', env);
  const projectsSubscription = source.split('\n').find(line => line.includes("MH.on('projects',"));
  assert.ok(projectsSubscription); vm.runInNewContext(projectsSubscription.trim().replace(/,$/, ';'), env);
  const anchor = {};
  return { M, MH, st, env, calls, errors, saves, requests,
    open() { env.menuFunctions.projectMenu(anchor); return active?.options; },
    choose(menu) { return menu.onSelect(menu.items.find(item => item.id === '__none') || { id: '__none' }); },
    pill: () => env.menuFunctions.projectPill(), space(value) { space = value; },
    replaceAnchor() { active = { anchor: {}, options: {} }; },
    resolve(project, index = requests.length - 1) { if (!M.projects.some(item => item.path === project.path)) M.projects.push(project); requests[index].resolve(project); } };
}

test('default project action is enabled and explains the configured real folder', () => {
  const f = fixture(), item = f.open().items.find(item => item.id === '__none');
  assert.equal(item.title, '使用默认项目文件夹');
  assert.notEqual(item.disabled, true);
  assert.ok([item.desc, item.tip].some(value => value === DEFAULT));
  assert.equal(f.calls.length, 0);
});

test('manual default resolution selects an ordinary real project without changing model/source/effort or draft', async () => {
  const f = fixture(); f.M.settings.defaultProject = null;
  const before = copy(f.st), menu = f.open();
  assert.equal(f.choose(menu), false, 'core.menu needs synchronous false to keep an async choice cancellable');
  await flush(); assert.equal(f.requests.length, 1);
  f.resolve({ id: 'scratch-project', path: SCRATCH, label: '默认工作目录' }); await flush();
  assert.equal(f.st.project, SCRATCH);
  for (const key of ['target', 'model', 'effort', 'sourceConnectionId', 'sourceConnectionRevision', 'mode']) assert.deepEqual(f.st[key], before[key]);
  assert.equal(f.env.input.value, 'Synthetic draft remains');
  assert.equal(f.saves.length, 1);
  assert.equal(f.M.settings.defaultProject, null);
  assert.match(f.pill(), /默认工作目录/);
  assert.ok(f.calls.some(call => call[0] === 'models' && call[2] === SCRATCH));
  assert.equal(f.MH.menu.isOpen(), false);
  assert.equal(Object.hasOwn(f.st, 'projectMode'), false);
});

test('same configured default is still validated while preserving attachments without persistence or model discovery', async () => {
  const f = fixture(); f.st.project = DEFAULT; f.st.files = [{ id: 'uploaded' }]; f.st.refs = [{ id: 'reference' }];
  const before = copy(f.st); f.choose(f.open()); await flush();
  assert.equal(f.requests.length, 1); f.resolve({ path: DEFAULT }); await flush();
  assert.deepEqual(f.st, before); assert.equal(f.saves.length, 0);
  assert.ok(f.calls.every(call => ['default-workspace', 'focus'].includes(call[0])));
  assert.deepEqual(f.errors, []);
});

test('a configured default matching the current folder still reports a failed server validation', async () => {
  const f = fixture(); f.st.project = DEFAULT; f.choose(f.open()); await flush();
  assert.equal(f.requests.length, 1); f.requests[0].reject(Error('默认目录已经失效')); await flush();
  assert.equal(f.st.project, DEFAULT); assert.equal(f.saves.length, 0); assert.match(f.errors.join(' '), /默认目录已经失效/);
});

for (const kind of ['files', 'refs']) test(`existing ${kind} prevent resolution before an unnecessary POST`, () => {
  const f = fixture(); f.st[kind] = [{ id: 'existing-attachment' }]; const before = copy(f.st);
  f.choose(f.open());
  assert.deepEqual(f.st, before); assert.equal(f.requests.length, 0); assert.equal(f.saves.length, 0);
  assert.match(f.errors.join(' '), /先移除/);
});

test('duplicate clicks share one pending action and do not create another resolution', async () => {
  const f = fixture(), menu = f.open(); f.choose(menu); f.choose(menu); await flush();
  assert.equal(f.requests.length, 1);
  f.resolve({ path: DEFAULT }); await flush(); assert.equal(f.saves.length, 1);
});

for (const [name, mutate] of [
  ['project', f => { f.st.project = 'Z:/different'; }], ['target', f => { f.st.target.id = 'codex'; }],
  ['space', f => { f.space({ id: 'changed', folders: [CURRENT] }); }], ['intent', f => { f.env.piSelectionEpoch++; }],
  ['settings default', f => { f.M.settings.defaultProject = 'Z:/new-default'; }],
  ['unmount', f => { f.env.el.isConnected = false; }], ['close', f => { f.MH.menu.close(); }],
  ['replacement menu', f => { f.replaceAnchor(); }]
]) test(`a late default folder result cannot overwrite changed ${name}`, async () => {
  const f = fixture(), menu = f.open(); f.choose(menu); await flush();
  assert.equal(f.requests.length, 1); mutate(f); const after = copy(f.st);
  f.resolve({ path: DEFAULT }); await flush();
  assert.deepEqual(f.st, after); assert.equal(f.saves.length, 0);
  assert.equal(f.calls.some(call => ['models', 'git', 'render', 'emit'].includes(call[0])), false);
});

test('failed resolution stays visible and can be manually retried without losing input', async () => {
  const f = fixture(), menu = f.open(); f.choose(menu); await flush();
  f.requests[0].reject(Error('合成默认目录创建失败')); await flush();
  assert.equal(f.st.project, CURRENT); assert.equal(f.saves.length, 0);
  assert.match(f.errors.join(' '), /合成默认目录创建失败/);
  assert.equal(f.MH.menu.isOpen(), true);
  f.choose(menu); await flush(); assert.equal(f.requests.length, 2);
  f.resolve({ path: DEFAULT }); await flush(); assert.equal(f.st.project, DEFAULT);
  assert.equal(f.env.input.value, 'Synthetic draft remains');
});

test('attachments arriving while resolution waits still block changing the project', async () => {
  const f = fixture(); f.choose(f.open()); await flush();
  f.st.refs.push({ id: 'arrived-reference' }); f.resolve({ path: DEFAULT }); await flush();
  assert.equal(f.st.project, CURRENT); assert.equal(f.saves.length, 0);
  assert.match(f.errors.join(' '), /先移除/);
});

test('a same-configured request cannot move attachments if its resolved path unexpectedly differs', async () => {
  const f = fixture(); f.st.project = DEFAULT; f.st.refs = [{ id: 'bound-reference' }]; f.choose(f.open()); await flush();
  f.resolve({ path: SCRATCH }); await flush();
  assert.equal(f.st.project, DEFAULT); assert.equal(f.saves.length, 0); assert.match(f.errors.join(' '), /先移除/);
});

test('project registration during a closed pending selection cannot auto-fill an empty composer', async () => {
  const f = fixture(); f.M.settings.defaultProject = null; f.st.project = null; f.M.projects = [];
  f.choose(f.open()); await flush(); f.MH.menu.close();
  f.M.projects.push({ id: 'registered-default', path: SCRATCH }); f.MH.emit('projects');
  assert.equal(f.st.project, null, 'projects event must not bypass the pending menu intent');
  f.resolve({ path: SCRATCH }); await flush(); assert.equal(f.st.project, null); assert.equal(f.saves.length, 0);
});

test('ordinary project events still fill an empty composer when no default selection is pending', () => {
  const f = fixture(); f.st.project = null; f.M.projects = [{ path: DEFAULT }]; f.MH.emit('projects');
  assert.equal(f.st.project, DEFAULT); assert.equal(f.saves.length, 1);
});

test('applying the resolved project does not close an unrelated menu opened by a synchronous render subscriber', async () => {
  const f = fixture(); f.env.renderAll = () => f.replaceAnchor(); f.choose(f.open()); await flush();
  f.resolve({ path: DEFAULT }); await flush();
  assert.equal(f.st.project, DEFAULT); assert.equal(f.MH.menu.isOpen(), true);
});

test('space project menus offer only their allowed folders and cannot invoke default resolution', async () => {
  const f = fixture(); f.space({ id: 'team-space', name: 'Team', folders: [CURRENT], primaryFolder: CURRENT });
  const menu = f.open(); assert.equal(menu.items.some(item => item.id === '__none'), false);
  menu.onSelect({ id: '__none' }); await flush();
  assert.equal(f.requests.length, 0); assert.equal(f.st.project, CURRENT);
});

test('a thread cannot resolve or move its existing project binding', async () => {
  const f = fixture(); f.env.thread = true;
  const menu = f.open(); if (menu) f.choose(menu); await flush();
  assert.equal(f.requests.length, 0); assert.equal(f.st.project, CURRENT); assert.equal(f.saves.length, 0);
});
