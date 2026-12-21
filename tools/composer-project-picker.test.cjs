'use strict';
// Production composer functions in a VM; synthetic project metadata and effect spies only.
// No filesystem project lookup, server, CLI, credential, storage, or model calls.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../v05/js/composer.js'), 'utf8');
const A = 'C:/synthetic/registered-a', B = 'D:\\synthetic\\native-daily', C = 'E:/synthetic/native-other';
const copy = value => JSON.parse(JSON.stringify(value));
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const norm = value => String(value || '').replace(/[\\/]+$/, '').toLowerCase();
function section(start, end) { const a = source.indexOf(start), b = source.indexOf(end, a); assert.ok(a >= 0 && b > a, start); return source.slice(a, b); }
function fixture() {
  const calls = [], errors = [], saved = [], menus = [];
  let groups = [{ path: A, label: 'Registered A' }, { path: B, label: 'Native daily' }, { path: C, label: 'Native other' }], space = null, active = null;
  const M = { settings: { defaultProject: A }, projects: [{ id: 'registered-a', path: A, label: 'Registered A' }], archivedProjects: [],
    sessions: [], session: id => M.sessions.find(session => session.id === id) || null, sessionTasks: () => [], sessionWorkflows: () => [],
    checkedExecutionMode: (_engine, mode) => mode || 'project', normalizeExecutionMode: (_engine, mode) => mode || 'project',
    modelSource: () => ({ revision: 7 }), piBindingLocked: () => false,
    createSession: async body => { calls.push(['create-session', copy(body)]); return { id: 'synthetic-created', ...body, messages: [] }; },
    normPath: norm, projectByPath: value => M.projects.find(project => norm(project.path) === norm(value)) || null,
    sidebarProjectGroups: () => groups, gitOf: () => null,
    loadGit: value => calls.push(['git', value]), loadModels: (...args) => calls.push(['models', ...args]) };
  const MH = { model: M, esc, icon: () => '', engineName: String,
    basename: value => String(value || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || value,
    actions: { 'new-project': () => calls.push(['new-project']) },
    emit: (...args) => calls.push(['emit', ...args]),
    menu: { open(anchor, options) { active = { anchor, options }; menus.push(active); return MH.menu; },
      isOpen: () => !!active, anchor: () => active && active.anchor, close: () => { const previous = active; active = null; if (previous && previous.options.onClose) previous.options.onClose(); } } };
  const st = { target: { kind: 'agent', id: 'codex' }, project: B, sourceConnectionId: 'saved-source', sourceConnectionRevision: 7,
    model: 'saved-model', effort: 'high', files: [], refs: [], draftSession: null };
  const env = { window: { MH }, MH, M, st, esc, local: null, thread: false, piSelectionEpoch: 1,
    el: { isConnected: true }, input: { value: 'Synthetic draft remains', focus: () => calls.push(['focus']) },
    cs: { target: { kind: 'agent', id: 'codex' }, prefs: {} }, settings: M.settings, opts: {}, threadChoices: new Map(), getSession: () => null,
    spaceOf: () => space, SP: { folderLabel: value => MH.basename(value), isEnforced: () => true, openEditor: id => calls.push(['edit-space', id]) },
    firstUsableAgent: () => 'codex', teamById: () => null,
    persistChoice: () => saved.push(copy(st)), renderAll: () => calls.push(['render']), setError: value => errors.push(value) };
  vm.runInNewContext(source.replace(/\}\)\(\);\s*$/, 'window.projectHelpers={projectPathKey,projectDisplayLabel,composerProjectChoices};})();'), env, { filename: 'composer.js' });
  Object.assign(env, env.window.projectHelpers);
  vm.runInNewContext(section('    function pill(', '    function sessionBusy(') + section('    function projectPill(', '    function renderCtx(') +
    section('    function projectMenu(', '    function addMenu(') + section('    async function ensureSession(', '    /* ---------- 发送') +
    section('    function initState(', '    function persistChoice(') + '\nthis.projectFunctions={projectMenu,setProject,projectPill,ensureSession,initState};', env, { filename: 'composer-project-functions.js' });
  const anchor = { isConnected: true }, functions = env.projectFunctions;
  return { M, MH, st, env, calls, errors, saved, menus, anchor, helpers: env.window.projectHelpers,
    open() { functions.projectMenu(anchor); return menus.at(-1).options; },
    pill: functions.projectPill, set: functions.setProject, ensure: functions.ensureSession, init: functions.initState,
    groups(value) { groups = value; }, space(value) { space = value; },
    replaceAnchor() { active = { anchor: { isConnected: true }, options: {} }; } };
}
const choices = options => options.items.filter(item => !item.type && !String(item.id).startsWith('__'));

test('the selected native folder is first and checked even when registered MH projects contain only another folder', () => {
  const f = fixture(), rows = choices(f.open());
  assert.equal(rows[0].id, B); assert.equal(rows[0].checked, true);
  assert.equal(rows.filter(row => row.checked).length, 1);
  assert.equal(rows.find(row => row.id === A).checked, false);
  assert.ok(f.pill().includes(esc(rows[0].title))); assert.equal(f.st.project, B);
  assert.equal(f.saved.length, 0); assert.equal(f.calls.length, 0);
});

test('the project menu uses a searchable compact list with a pinned explicit project footer', () => {
  const f = fixture(), menu = f.open(), rows = choices(menu), add = menu.items.find(item => item.id === '__add'), none = menu.items.find(item => item.id === '__none');
  assert.equal(menu.search, true); assert.equal(menu.width, 280); assert.equal(menu.maxHeight, 340);
  assert.equal(menu.className, 'cmp-project-menu'); assert.equal(menu.pinnedFooter, true);
  assert.equal(rows[0].desc, undefined); assert.equal(rows[0].tip, B);
  assert.equal(add.pinned, true); assert.match(add.title, /新建项目/);
  assert.equal(none.pinned, true); assert.notEqual(none.disabled, true); assert.equal(none.title, '使用默认项目文件夹'); assert.ok(none.tip);
});

test('an unknown current folder is injected precisely instead of silently checking the registered default', () => {
  const f = fixture(); f.groups([]); f.st.project = 'Z:\\synthetic\\not-in-index';
  const rows = choices(f.open());
  assert.equal(rows[0].id, f.st.project); assert.equal(rows[0].checked, true);
  assert.equal(rows.find(row => row.id === A).checked, false); assert.ok(f.pill().includes(esc(rows[0].title)));
  assert.equal(f.M.settings.defaultProject, A);
});

test('slash, case and trailing separators deduplicate the same folder without replacing the exact current path', () => {
  const f = fixture(); f.st.project = 'd:\\SYNTHETIC\\native-daily\\';
  f.M.projects.push({ id: 'alias', path: 'D:/synthetic/native-daily', label: 'Saved Daily Label' });
  f.groups([{ path: B }, { path: 'd:/synthetic/NATIVE-DAILY///' }, { path: C }]);
  const rows = choices(f.open()), key = f.helpers.projectPathKey(f.st.project);
  assert.equal(rows.filter(row => f.helpers.projectPathKey(row.id) === key).length, 1);
  assert.equal(rows[0].id, 'd:\\SYNTHETIC\\native-daily\\'); assert.equal(rows[0].title, 'Saved Daily Label');
  assert.match(f.pill(), /Saved Daily Label/);
});

test('drive roots and slash roots retain their boundary and a drive-relative C: never becomes C:/', () => {
  const f = fixture(), key = f.helpers.projectPathKey;
  assert.equal(key('///'), '/'); assert.equal(key('C:/'), 'c:/'); assert.equal(key('c:\\'), 'c:/');
  assert.notEqual(key('C:'), key('C:/'));
  assert.notEqual(key('/synthetic/CaseSensitive'), key('/synthetic/casesensitive'));
  f.st.project = 'C:'; f.groups([{ path: 'C:/' }, { path: '/' }]);
  const rows = choices(f.open()); assert.equal(rows[0].id, 'C:'); assert.equal(rows[0].checked, true);
  assert.equal(rows.find(row => row.id === 'C:/').checked, false);
});

test('archived and unassigned groups never displace the valid current folder', () => {
  const f = fixture(); f.M.archivedProjects = [{ path: 'F:/synthetic/archived' }];
  f.groups([null, { path: null, label: 'Unassigned' }, { path: '', label: 'Empty' }, { path: B },
    { path: 'F:/synthetic/archived', project: { archived: true } }]);
  const rows = choices(f.open());
  assert.equal(rows[0].id, B); assert.ok(rows.every(row => row.id));
  assert.ok(!rows.some(row => row.id === 'F:/synthetic/archived'));
  assert.ok(!rows.some(row => row.title === 'Unassigned'));
});

test('choosing another native folder preserves its exact path through actual session creation without registering it or changing the global default', async () => {
  const f = fixture(), menu = f.open(), row = choices(menu).find(row => row.id === C), originalProjects = copy(f.M.projects);
  menu.onSelect(row);
  assert.equal(f.st.project, C); assert.equal(f.saved.length, 1);
  assert.equal(f.M.settings.defaultProject, A); assert.deepEqual(f.M.projects, originalProjects);
  assert.ok(f.calls.some(call => call[0] === 'models' && call[2] === C));
  assert.equal(f.env.input.value, 'Synthetic draft remains');
  const session = await f.ensure(); assert.equal(session.project, C);
  assert.equal(f.calls.find(call => call[0] === 'create-session')[1].project, C);
});

test('reselecting the same canonical folder preserves uploaded attachments, references, draft and model state without side effects', () => {
  const f = fixture(); f.st.refs = [{ id: 'reference' }]; f.st.files = [{ id: 'a_0123456789abcdef', status: 'ready' }];
  const before = copy(f.st), refs = f.st.refs, files = f.st.files;
  f.set('d:/SYNTHETIC/native-daily/');
  assert.deepEqual(f.st, before); assert.equal(f.st.refs, refs); assert.equal(f.st.files, files);
  assert.equal(f.saved.length, 0); assert.ok(!f.calls.some(call => ['models', 'git', 'render', 'emit'].includes(call[0])));
  assert.deepEqual(f.errors, []); assert.equal(f.env.input.value, 'Synthetic draft remains');
});

test('changing a folder with existing uploaded attachments remains blocked and keeps the original draft', () => {
  const f = fixture(); f.st.files = [{ id: 'a_0123456789abcdef', status: 'ready' }]; const before = copy(f.st);
  const menu = f.open(); menu.onSelect(choices(menu).find(row => row.id === C));
  assert.deepEqual(f.st, before); assert.equal(f.saved.length, 0); assert.ok(f.errors.length > 0);
  assert.ok(!f.calls.some(call => call[0] === 'models'));
});

test('space project choices contain only allowed folders and cannot leak native or registered folders outside the space', () => {
  const f = fixture(); f.space({ id: 'synthetic-space', name: 'Synthetic Team', folders: ['X:/synthetic/team-a', 'Y:/synthetic/team-b'], primaryFolder: 'X:/synthetic/team-a' });
  const menu = f.open(), rows = choices(menu);
  assert.deepEqual(copy(rows.map(row => row.id)), ['X:/synthetic/team-a', 'Y:/synthetic/team-b']);
  assert.ok(!JSON.stringify(menu.items).includes(B)); assert.ok(!JSON.stringify(menu.items).includes(A));
  assert.equal(f.saved.length, 0);
});

test('space selection accepts an exact allowed path and rejects a path outside the current space', () => {
  const f = fixture(); f.space({ id: 'space', name: 'Team', folders: ['X:/synthetic/team-a'], primaryFolder: 'X:/synthetic/team-a' });
  const menu = f.open(); menu.onSelect(choices(menu)[0]); assert.equal(f.st.project, 'X:/synthetic/team-a');
  assert.equal(f.saved.length, 1); f.set(C); assert.equal(f.st.project, 'X:/synthetic/team-a');
  assert.equal(f.saved.length, 1); assert.ok(f.errors.length > 0);
});

for (const [name, mutate] of [
  ['project', f => { f.st.project = 'Z:/new-context'; }], ['engine', f => { f.st.target.id = 'pi'; }],
  ['target kind', f => { f.st.target.kind = 'team'; }], ['space', f => { f.space({ id: 'different-space', folders: [C] }); }],
  ['intent epoch', f => { f.env.piSelectionEpoch++; }], ['unmount', f => { f.env.el.isConnected = false; }],
  ['menu close', f => { f.MH.menu.close(); }], ['menu owner', f => { f.replaceAnchor(); }]
]) test('an old project menu cannot change a new ' + name + ' context', () => {
  const f = fixture(), menu = f.open(), row = choices(menu).find(row => row.id === C); mutate(f);
  const after = f.st.project; menu.onSelect(row);
  assert.equal(f.st.project, after); assert.equal(f.saved.length, 0);
  assert.ok(!f.calls.some(call => call[0] === 'models'));
  if (name !== 'menu close') assert.ok(f.errors.length > 0);
});

for (const failure of ['throw', 'missing']) test('unavailable native project metadata (' + failure + ') keeps the exact current path rather than falling back to another project', () => {
  const f = fixture();
  if (failure === 'throw') f.M.sidebarProjectGroups = () => { throw Error('Synthetic source unavailable'); };
  else f.M.sidebarProjectGroups = undefined;
  const rows = choices(f.open());
  assert.equal(rows[0].id, B); assert.equal(rows[0].checked, true);
  assert.equal(rows.find(row => row.id === A).checked, false); assert.equal(f.st.project, B);
  assert.equal(f.saved.length, 0); assert.equal(f.M.settings.defaultProject, A);
});

test('a native metadata failure still permits an explicitly chosen known registered project', () => {
  const f = fixture(); f.M.sidebarProjectGroups = () => { throw Error('Synthetic native directory unavailable'); };
  const menu = f.open(), rows = choices(menu);
  assert.equal(rows[0].id, B); assert.ok(!rows.some(row => row.id === C));
  assert.ok(menu.items.some(item => item.type === 'html' && /暂|失败|不可用/.test(item.html || '')));
  menu.onSelect(rows.find(row => row.id === A));
  assert.equal(f.st.project, A); assert.equal(f.saved.length, 1);
  assert.ok(f.calls.some(call => call[0] === 'models' && call[2] === A));
});

test('a formerly listed unregistered native folder cannot be chosen after its metadata source fails', () => {
  const f = fixture(), menu = f.open(), formerNative = choices(menu).find(row => row.id === C);
  f.M.sidebarProjectGroups = () => { throw Error('Synthetic native directory unavailable'); };
  menu.onSelect(formerNative);
  assert.equal(f.st.project, B); assert.equal(f.saved.length, 0); assert.ok(f.errors.length > 0);
  assert.ok(!f.calls.some(call => call[0] === 'models'));
  assert.equal(f.env.input.value, 'Synthetic draft remains');
});

for (const preferred of ['saved', 'default', 'none']) test('actual initState preserves ' + preferred + ' folder preference before native metadata arrives and session creation uses that same exact path', async () => {
  const f = fixture(); f.groups([]);
  f.M.sidebarProjectGroups = () => { throw Error('Directory metadata has not loaded'); };
  f.env.cs.project = preferred === 'saved' ? B : null;
  f.M.settings.defaultProject = preferred === 'default' ? B : preferred === 'none' ? null : A;
  f.init();
  const expected = preferred === 'none' ? A : B;
  assert.equal(f.st.project, expected);
  const session = await f.ensure(); assert.equal(session.project, expected);
  assert.equal(f.calls.find(call => call[0] === 'create-session')[1].project, expected);
  assert.equal(f.env.input.value, 'Synthetic draft remains');
});
