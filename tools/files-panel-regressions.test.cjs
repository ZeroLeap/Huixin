'use strict';
// Production panel closures with synthetic sessions/fetch only. No real files or engines.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const panelSource = fs.readFileSync(path.join(__dirname, '../v05/js/panel.js'), 'utf8');
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
function fixture() {
  const sessions = { parent: { id: 'parent', project: 'C:/synthetic/parent', messages: [] }, child: { id: 'child', project: 'C:/synthetic/child', parentSessionId: 'parent', messages: [] } };
  const calls = [], apiCalls = [], events = {}, toasts = [];
  const MH = { state: { panel: { open: false, tab: 'tree' }, route: { name: 'task', params: { id: 'parent' } } }, actions: {},
    model: { session: id => sessions[id], childrenOf: id => Object.values(sessions).filter(s => s.parentSessionId === id), tasks: [], task: () => null },
    api: { qs: q => '?' + new URLSearchParams(q), get: url => new Promise((resolve, reject) => apiCalls.push({ url, resolve, reject })) },
    icon: () => '', esc: String, basename: p => String(p).split(/[\\/]/).pop(), save() {}, emit() {}, toast: t => toasts.push(t),
    on: (name, fn) => { (events[name] ||= []).push(fn); return () => {}; } };
  const document = { documentElement: { classList: { toggle() {} }, dataset: {} }, addEventListener() {}, getElementById: () => null, querySelectorAll: () => [] };
  const env = { window: { MH, addEventListener() {} }, document, localStorage: { getItem: () => null, setItem() {} },
    fetch: (url, opts) => new Promise(resolve => calls.push({ url, opts, resolve: (data, status = 200) => resolve({ ok: status >= 200 && status < 300, status, json: async () => data }) })),
    AbortController, URLSearchParams, requestAnimationFrame: () => 1, setTimeout: () => 1, clearTimeout() {}, console };
  vm.runInNewContext(panelSource.replace('  MH.panel = {', '  MH.__panel = {P,openPf,treeRecord,turns,changeCount,turnFiles,turnStat,docsOf,applyDoc,relOf,invalidateFiles,checkFileVersion,gitList,loadGitFile,gitChangesHtml};\n  MH.panel = {'), env);
  MH.__panel.P.sid = 'parent';
  return { MH, sessions, calls, apiCalls, toasts, events, internals: MH.__panel };
}
test('artifact lookup reuses each snapshot and picks up replacement lists and session ownership', () => {
  const {MH, internals} = fixture();
  let visits = 0;
  const list = Array.from({length:1000}, (_, index) => ({
    get messageId() { visits++; return 'm' + index; }, revertable:true
  }));
  internals.P.arts.parent = {list};
  assert.equal(MH.panel.canRevert('parent', 'm999'), true);
  const first = visits;
  assert.ok(first >= list.length);
  for (let i = 0; i < 1000; i++) assert.equal(MH.panel.canRevert('parent', 'm' + i), true);
  assert.equal(visits, first);
  internals.P.arts.child = {list:[{messageId:'m999', revertable:false}]};
  assert.equal(MH.panel.canRevert('child', 'm999'), false);
  internals.P.arts.parent.list = [{messageId:'m555',revertable:true}];
  assert.equal(MH.panel.canRevert('parent', 'm999'), false);
  assert.equal(MH.panel.canRevert('parent', 'm555'), true);
});
test('file targets keep parent panel scope and distinct child ownership across doc restoration', async () => {
  const f = fixture();
  assert.equal(typeof f.MH.panel.openFile, 'function');
  f.MH.panel.openFile({ ownerSessionId: 'child', project: f.sessions.child.project, path: 'same.txt', line: 2 }, { panelSessionId: 'parent' });
  const d = f.internals.docsOf('parent');
  f.internals.applyDoc(f.sessions.parent, d.active);
  assert.equal(f.internals.P.sid, 'parent');
  assert.equal(f.internals.P.pf.sid, 'child');
  assert.match(f.calls[0].url, /sessions\/child\/file\?path=same.txt/);
  assert.equal(f.internals.P.pf.line, 2);
});
test('a resolved shorthand restores its canonical child path without searching under another project', async () => {
  const f = fixture();
  f.MH.panel.openFile({ ownerSessionId: 'child', project: f.sessions.child.project, path: 'model.js', resolve: 'basename', line: 2 }, { panelSessionId: 'parent' });
  const doc = f.internals.docsOf('parent').active;
  assert.match(f.calls[0].url, /resolve=basename/);
  f.calls[0].resolve({ path: 'src/model.js', kind: 'text', text: 'CHILD', ownerSessionId: 'child', project: f.sessions.child.project, resolution: { requestedPath: 'model.js', path: 'src/model.js', scope: 'project-source' } }); await flush();
  assert.equal(f.internals.P.pf.path, 'src/model.js');
  assert.equal(f.internals.P.fileTargets[doc].path, 'src/model.js');
  f.internals.P.pf = null; // Switch away, then restore the saved shorthand tab.
  f.internals.applyDoc(f.sessions.parent, doc);
  assert.match(f.calls[1].url, /path=src%2Fmodel.js/); assert.doesNotMatch(f.calls[1].url, /resolve=/);
  assert.equal(f.internals.P.pf.sid, 'child'); assert.equal(f.internals.P.pf.line, 2);
  await f.MH.actions['pn-doc-x']({ dataset: { doc } });
  assert.equal(f.internals.P.pf, null, 'Closing the original shorthand tab must release its canonical preview');
});
test('resolution candidates cannot survive a changed owner project while their request was pending', async () => {
  const f = fixture();
  f.MH.panel.openFile({ ownerSessionId: 'child', project: f.sessions.child.project, path: 'model.js', resolve: 'basename' }, { panelSessionId: 'parent' });
  f.sessions.child.project = 'C:/synthetic/rebound';
  f.calls[0].resolve({ error: '多个同名文件', code: 'PROJECT_FILE_RESOLUTION', fileResolution: { requestedPath: 'model.js', candidates: ['foreign/model.js'], complete: true } }, 409); await flush();
  assert.equal(f.internals.P.pf.rec.fileResolution, undefined);
  assert.match(f.internals.P.pf.rec.error, /归属|项目/);
});
test('an existing root match becomes exact when its shorthand document is restored', async () => {
  const f = fixture();
  f.MH.panel.openFile({ ownerSessionId: 'parent', project: f.sessions.parent.project, path: 'model.js', resolve: 'basename' }, { panelSessionId: 'parent' });
  const doc = f.internals.docsOf('parent').active;
  f.calls[0].resolve({ path: 'model.js', kind: 'text', text: 'ROOT', ownerSessionId: 'parent', project: f.sessions.parent.project }); await flush();
  f.internals.P.pf = null; f.internals.applyDoc(f.sessions.parent, doc);
  assert.doesNotMatch(f.calls[1].url, /resolve=/);
});
test('explicitly reopening a file reads current bytes instead of reusing an old cache', async () => {
  const f = fixture(), rec = f.internals.treeRecord(f.sessions.parent);
  f.internals.openPf(rec, 'same.txt');
  f.calls[0].resolve({ path: 'same.txt', kind: 'text', text: 'old', size: 3, revision: 'old' }); await flush();
  f.internals.openPf(rec, 'same.txt');
  assert.equal(f.calls.length, 2);
  f.calls[1].resolve({ path: 'same.txt', kind: 'text', text: 'new', size: 3, revision: 'new' }); await flush();
  assert.equal(f.internals.P.pf.rec.d.text, 'new');
});
test('owner/project binding mismatch fails visibly and never falls back to a parent file', () => {
  const f = fixture();
  assert.equal(typeof f.MH.panel.openFile, 'function');
  assert.equal(f.MH.panel.openFile({ ownerSessionId: 'child', project: 'C:/wrong', path: 'same.txt' }, { panelSessionId: 'parent' }), false);
  assert.equal(f.calls.length, 0); assert.ok(f.toasts.some(t => /项目|归属/.test(t)));
});
test('turn cards, tab count and change list use the same confirmed file facts', () => {
  const f = fixture();
  const file = { path: 'without-diff.txt', status: 'modified', adds: 0, dels: 0, hunks: [], note: '没有保存差异', confirmation: 'confirmed' };
  f.MH.msg = { fileFacts: () => ({ files: [file], attempts: [{ path: 'failed.txt', confirmation: 'attempted', note: '写入失败' }] }) };
  f.sessions.parent.messages = [{ id: 'm', role: 'agent', execution: { items: [] } }];
  assert.equal(f.internals.changeCount(f.sessions.parent), 1);
  assert.equal(f.internals.turnFiles('parent', 'm').length, 1);
  assert.equal(f.internals.turnStat('parent', 'm').files, 1);
  assert.equal(f.internals.turns(f.sessions.parent)[0].files[0].path, 'without-diff.txt');
});
test('late file response cannot overwrite another owner and task changes invalidate current bytes', async () => {
  const f = fixture(), parent = f.internals.treeRecord(f.sessions.parent);
  const {P} = f.internals;
  f.internals.openPf(parent, 'same.txt');
  const first = f.calls[0];
  f.MH.panel.openFile({ ownerSessionId: 'child', project: f.sessions.child.project, path: 'same.txt' }, { panelSessionId: 'parent' });
  assert.equal(first.opts.signal.aborted, true);
  const current = { ownerSessionId: 'child', project: f.sessions.child.project, path: 'same.txt',
    kind: 'text', text: 'CHILD_CURRENT', revision: 'child-1' };
  f.calls[1].resolve(current);
  await flush();
  first.resolve({ ...current, ownerSessionId: 'parent', project: f.sessions.parent.project, text: 'STALE_PARENT', revision: 'parent-1' });
  await flush();
  assert.equal(P.pf.rec.d, current);
  P.pfc['child|same.txt'] = current;
  P.pfc['parent|same.txt'] = { revision: 'parent-1' };
  f.MH.model.tasks.push({ id: 'task-child', sessionId: 'child', status: 'completed', revertedAt: 'synthetic-revert' });
  f.internals.checkFileVersion('child');
  assert.deepEqual(Object.keys(P.pfc), ['parent|same.txt']);
  assert.equal(f.calls.length, 3);
  assert.equal(f.calls[2].url, '/api/sessions/child/file?path=same.txt&preview=1');
  assert.equal(f.calls[2].opts.signal.aborted, false);
  assert.equal(P.pf.rec.state, 'ok');
  assert.equal(P.pf.rec.d, current, 'keep the visible child revision readable during refresh');
  const refreshed = { ...current, text: 'CHILD_AFTER_REVERT', revision: 'child-2' };
  f.calls[2].resolve(refreshed);
  await flush();
  assert.equal(P.pf.rec.state, 'ok');
  assert.equal(P.pf.rec.d, refreshed);
  assert.equal(P.pf.sid, 'child');
});
test('Git file loading binds all comparison revisions and displays unknown line counts honestly', async () => {
  const f = fixture(); f.internals.P.ch.scope = 'workspace';
  const rec = f.internals.gitList(f.sessions.parent);
  assert.match(f.apiCalls[0].url, /git-diff\?scope=workspace/);
  f.apiCalls[0].resolve({ scope: 'workspace', headRevision: 'HEAD123', baseRevision: 'BASE123', workspaceRevision: 'WORK123', files: [{ path: 'large.bin', binary: false, adds: null, dels: null, note: '超过预算' }] }); await flush();
  assert.equal(rec.loading, false); assert.match(f.internals.gitChangesHtml(f.sessions.parent), /行数未核对/);
  f.internals.loadGitFile(f.sessions.parent, 'large.bin');
  assert.match(f.apiCalls[1].url, /expectedHeadRevision=HEAD123/); assert.match(f.apiCalls[1].url, /expectedBaseRevision=BASE123/); assert.match(f.apiCalls[1].url, /expectedWorkspaceRevision=WORK123/);
  f.apiCalls[1].reject(new Error('工作区内容已变化')); await flush();
  f.internals.P.ch.selectedPath = 'large.bin';
  assert.match(f.internals.gitChangesHtml(f.sessions.parent), /工作区内容已变化/);
});
test('pruned file target metadata cannot reopen a same-name file under a rebound project', () => {
  const f = fixture();
  f.MH.panel.openFile({ ownerSessionId: 'child', project: f.sessions.child.project, path: 'same.txt' }, { panelSessionId: 'parent' });
  const id = f.internals.docsOf('parent').active;
  delete f.internals.P.fileTargets[id];
  f.sessions.child.project = 'C:/synthetic/rebound';
  f.internals.applyDoc(f.sessions.parent, id);
  assert.match(f.internals.P.fileError, /归属|所属/);
  assert.equal(f.calls.length, 1);
});
test('child change document keeps the parent panel and restores the explicit owner and message', () => {
  const f = fixture();
  f.sessions.child.messages = [{ id: 'child-message', role: 'agent', status: 'completed' }];
  assert.equal(f.MH.panel.openChanges({ ownerSessionId: 'child', project: f.sessions.child.project, messageId: 'child-message' }, { panelSessionId: 'parent' }), true);
  const id = f.internals.docsOf('parent').active;
  assert.match(id, /^c:/); f.internals.applyDoc(f.sessions.parent, id);
  assert.equal(f.internals.P.sid, 'parent'); assert.equal(f.internals.P.changeTarget.ownerSessionId, 'child'); assert.equal(f.internals.P.focus, 'child-message');
  f.internals.P.focus = null; f.internals.P.ch.scope = 'all'; f.internals.applyDoc(f.sessions.parent, id);
  assert.equal(f.internals.P.focus, null); assert.equal(f.internals.P.ch.scope, 'all');
});
test('workspace comparison is visibly stale after an execution or revert invalidation', async () => {
  const f = fixture(); f.internals.P.ch.scope = 'workspace';
  f.internals.gitList(f.sessions.parent);
  f.apiCalls[0].resolve({ scope: 'workspace', headRevision: 'H', baseRevision: 'H', workspaceRevision: 'W', files: [{ path: 'old.txt', adds: 1, dels: 0 }] }); await flush();
  f.internals.invalidateFiles('parent', false);
  const html = f.internals.gitChangesHtml(f.sessions.parent);
  assert.match(html, /工作区已变化/); assert.doesNotMatch(html, /old.txt/);
  f.internals.loadGitFile(f.sessions.parent, 'old.txt'); assert.equal(f.apiCalls.length, 1);
});
test('child message folding writes the same owner UI store without changing the parent store', () => {
  const f = fixture(), stores = new Map();
  f.MH.msg = { uiFor: id => { if (!stores.has(id)) stores.set(id, {}); return stores.get(id); } };
  f.internals.P.agent = 'child'; f.MH.state.panel.tab = 'agent';
  assert.equal(f.MH.panel.toggleMessage('child', 'message:process', true), true);
  assert.equal(f.MH.msg.uiFor('child')['message:process'], true);
  assert.equal(f.MH.msg.uiFor('parent')['message:process'], undefined);
  assert.equal(f.MH.panel.toggleMessage('parent', 'message:process', false), false);
});
