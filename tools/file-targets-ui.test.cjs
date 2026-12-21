'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function fixture() {
  const opened = [], changes = [], reverts = [], toasts = [], sessions = new Map();
  const M = { settings: {}, modelInfo: () => null, modelSource: () => null, task: () => null, session: id => sessions.get(id) };
  const MH = { model: M, actions: {}, views: {}, esc, icon: () => '', sym: () => '', engineName: String, tile: () => '', tokens: String,
    duration: String, basename: s => String(s).split(/[\\/]/).pop(), rich: esc, toast: s => toasts.push(s), panel: { openFile: (...args) => opened.push(args), openChanges: (...args) => changes.push(args), revert: (...args) => reverts.push(args) } };
  const context = vm.createContext({ window: { MH }, URL, CSS: { escape: String }, console, setTimeout, clearTimeout, Map, Set });
  for (const name of ['markdown.js', 'diff.js', 'agent-view.js', 'view-thread.js']) {
    let source = fs.readFileSync(path.join(__dirname, '../v05/js', name), 'utf8');
    if (name === 'view-thread.js') source = source.replace('let ctx = null;', 'let ctx = null; window.mountFileTest = value => { ctx = value; }; window.nativeFileBlocksTest = nativeReferenceBlocks;');
    vm.runInContext(source, context);
  }
  return { MH, M, context, opened, changes, reverts, toasts, sessions };
}
const msg = items => ({ id: 'm', engine: 'pi', status: 'completed', execution: { items } });
test('encoded Chinese, spaces, Windows paths and line suffixes keep a real keyboard action', () => {
  const { MH } = fixture();
  for (const [input, expected, line] of [['[文档](<目录/带 空格.md#L12>)', '目录/带 空格.md', '12'], ['[文档](%E7%9B%AE%E5%BD%95/a%20b.md:7)', '目录/a b.md', '7'], ['`D:\\中文 项目\\a b.js:3:2`', 'D:\\中文 项目\\a b.js', '3']]) {
    const html = MH.md.render(input);
    assert.ok(html.includes('data-path="' + expected + '"'), html);
    assert.match(html, /data-action="th-open-file"/); assert.match(html, /role="link" tabindex="0"/);
    assert.ok(html.includes('data-line="' + line + '"'));
  }
  assert.equal(MH.md.pathInfo('目录/a%00b.md'), null);
  assert.equal(MH.md.pathInfo('https://example.com/a.md'), null);
  assert.equal(MH.md.pathInfo('file:///C%3A/%E7%9B%AE%E5%BD%95/a%20b.md').path, 'C:/目录/a b.md');
  assert.equal(MH.md.pathInfo('file://server/share/name.md').path, '//server/share/name.md');
  assert.equal(MH.md.pathInfo('/D:/中文%20dir/a.md:12').path, 'D:/中文 dir/a.md');
});
test('only a loaded verified native source can expose owner-bound current-workspace links', () => {
  const f = fixture(), revision = 'a'.repeat(64), sourceId = 'nh_' + 'b'.repeat(64);
  const s = { id: 'native-owner', project: 'D:/native-owner', nativeId: 'native-id', nativeHistory: { id: sourceId, engine: 'codex' }, messages: [] };
  const source = { id: sourceId, engine: 'codex', nativeId: 'native-id', sourceRevision: revision, project: s.project };
  let state = { loaded: true, loading: false, sourceId, sourceRevision: revision, messages: [{ id: 'native-m', role: 'agent', engine: 'codex', text: '`docs/a.md:4`' }] };
  f.M.nativeTranscriptSources = () => [source]; f.M.nativeTranscript = () => state;
  const render = () => f.context.window.nativeFileBlocksTest(s).map(b => b.html()).join('');
  const html = render();
  assert.match(html, /data-action="th-open-file"/); assert.match(html, /data-file-owner="native-owner"/);
  assert.ok(html.includes('data-file-native-revision="' + revision + '"')); assert.match(html, /data-file-source="native-workspace-current"/);
  for (const override of [{ preview: true }, { stale: true }, { loading: true }, { error: 'unavailable' }, { sourceRevision: '' }]) {
    const prior = state; state = { ...state, ...override }; assert.doesNotMatch(render(), /data-action="th-open-file"/); state = prior;
  }
});
test('a child message supplies its actual owner instead of the mounted parent for file opens', () => {
  const f = fixture();
  const parent = { id: 'parent', project: 'D:/parent' }, child = { id: 'child', project: 'D:/child', parentSessionId: 'parent', rev: 4 };
  f.sessions.set('parent', parent); f.sessions.set('child', child);
  f.context.window.mountFileTest({ id: 'parent' });
  const owner = { dataset: { fileOwner: 'child', fileProject: 'D:/child', fileSource: 'workspace', fileRevision: '4' } };
  f.MH.actions['th-open-file']({ dataset: { path: 'same.md', line: '5' }, closest: () => owner }, { stopPropagation() {} });
  assert.equal(f.opened.length, 1); assert.equal(f.opened[0][0].ownerSessionId, 'child');
  assert.equal(f.opened[0][0].path, 'same.md'); assert.equal(f.opened[0][0].line, 5);
  assert.equal(f.opened[0][1].panelSessionId, 'parent');
  const action = { dataset: { mid: 'child-turn', path: 'same.md' }, closest: () => owner };
  f.MH.actions['th-open-changes'](action); f.MH.actions['th-revert'](action);
  assert.equal(f.changes[0][0].ownerSessionId, 'child'); assert.equal(f.changes[0][0].messageId, 'child-turn');
  assert.equal(f.changes[0][1].panelSessionId, 'parent'); assert.equal(f.reverts[0][0], 'child');
  const html = f.MH.msg.agentHtml({ ...msg([]), text: '`same.md`' }, { session: child, ui: {} });
  assert.match(html, /data-file-owner="child"/);
  f.MH.actions['th-open-file']({ dataset: { path: 'same.md' }, closest: () => null });
  assert.equal(f.opened.length, 1, 'a missing owner must not silently open a parent file');
  assert.ok(f.toasts.length);
  assert.equal(f.MH.msg.relPath('D:/parent2/secret.md', parent), 'D:/parent2/secret.md', 'a neighboring directory must not become a relative path in this project');
  assert.equal(f.MH.msg.relPath('D:\\parent\\nested\\file.md', parent), 'nested/file.md');
});
test('confirmed files without a diff remain visible; failed and pending writes are separate attempts', () => {
  const { MH } = fixture(), s = { id: 'owner', project: 'D:/owner' };
  const m = msg([
    { type: 'write', status: 'completed', files: [{ path: 'good.md', diff: '' }] },
    { type: 'write', status: 'failed', files: [{ path: 'failed.md', diff: '' }] },
    { type: 'write', status: 'running', files: [{ path: 'pending.md', diff: '' }] },
  ]);
  const facts = MH.msg.fileFacts(m, s);
  assert.deepEqual(Array.from(facts.files, x => x.path), ['good.md']);
  assert.deepEqual(Array.from(facts.attempts, x => x.path), ['failed.md', 'pending.md']);
  assert.match(facts.files[0].note, /差异/);
  assert.equal(facts.files[0].ownerSessionId, 'owner');
  const html = MH.msg.agentHtml(m, { session: s, ui: {} });
  assert.match(html, /改动了 1 个文件/); assert.match(html, /写入尝试 2 个路径/);
  assert.match(html, /am-attempts-toggle[^>]*aria-expanded="false"/);
  assert.doesNotMatch(html, /failed\.md|pending\.md/);
  const expanded = MH.msg.agentHtml(m, { session: s, ui: { [m.id + ':attempts']: true } });
  assert.match(expanded, /failed\.md/); assert.match(expanded, /pending\.md/);
  assert.doesNotMatch(html, /class="pr-head" type="button" disabled><span class="pr-ic"><\/span><span class="pr-verb">修改/);
});
test('a complete empty workspace snapshot corrects old write intentions without hiding their attempts', () => {
  const { MH } = fixture(), s = { id: 'owner', project: 'D:/owner' };
  const m = msg([{ type: 'write', status: 'completed', files: [{ path: 'unchanged.md', diff: '' }] }]);
  m.artifactCapture = { basis: 'turn-workspace-snapshot', baselineStatus: 'complete', truncated: false, ids: [] };
  const facts = MH.msg.fileFacts(m, s);
  assert.equal(facts.files.length, 0); assert.equal(facts.attempts.length, 1);
  assert.doesNotMatch(MH.msg.agentHtml(m, { session: s, ui: {} }), /改动了 1 个文件/);
  assert.doesNotMatch(MH.msg.agentHtml(m, { session: s, ui: {} }), /修改 1 个文件/);
});
test('authoritative snapshot files replace tool paths and preserve diff-less files in the shared collection', () => {
  const { MH } = fixture(), s = { id: 'owner', project: 'D:/owner' };
  const m = msg([{ type: 'write', status: 'completed', files: [{ path: 'intent.md', diff: '' }] }]);
  const facts = MH.msg.fileFacts(m, s, { snapshotComplete: true, snapshotFiles: [{ path: 'actual.md', status: 'added', adds: 4, dels: 0, hunks: [], artifactId: 'artifact-1' }] });
  assert.deepEqual(Array.from(facts.files, x => x.path), ['actual.md']); assert.equal(facts.files[0].artifactId, 'artifact-1');
  assert.equal(facts.attempts[0].path, 'intent.md');
});
test('reply cards open current contents by default and expose historical snapshots as an explicit separate action', () => {
  const f = fixture(), s = { id: 'owner', project: 'D:/owner', rev: 5 };
  f.sessions.set(s.id, s); f.context.window.mountFileTest({ id: s.id });
  f.MH.panel.turnFiles = () => [{ path: 'file.md', status: 'modified', source: 'artifact', revision: 'snapshot-v1', artifactId: 'artifact-1' }];
  const collapsed = f.MH.msg.agentHtml(msg([]), { session: s, ui: {} });
  assert.match(collapsed, /data-key="m:files" aria-expanded="false"/);
  assert.match(collapsed, /data-action="th-open-changes"/);
  assert.doesNotMatch(collapsed, /data-action="th-open-file(?:-snapshot)?"/);
  const html = f.MH.msg.agentHtml(msg([]), { session: s, ui: { 'm:files': true } });
  assert.match(html, /data-key="m:files" aria-expanded="true"/);
  const current = /<button[^>]*data-action="th-open-file"[^>]*>/.exec(html)[0];
  assert.match(current, /data-file-source="workspace"/); assert.match(current, /data-file-revision="5"/); assert.doesNotMatch(current, /data-artifact-id/);
  assert.match(html, /data-action="th-open-file-snapshot"/); assert.match(html, /查看本轮快照/);
  const owner = { dataset: { fileOwner: s.id, fileProject: s.project, fileSource: 'workspace', fileRevision: '5' } };
  f.MH.actions['th-open-file-snapshot']({ dataset: { action: 'th-open-file-snapshot', path: 'file.md', fileSource: 'artifact', fileRevision: 'snapshot-v1', artifactId: 'artifact-1' }, closest: () => owner });
  assert.equal(f.opened[0][0].source, 'artifact'); assert.equal(f.opened[0][0].artifactId, 'artifact-1'); assert.equal(f.opened[0][1].snapshot, true);
});
test('read tool file locations and every changed file receive the same owner-bound open action', () => {
  const f = fixture(), s = { id: 'child-owner', project: 'D:/child' };
  const m = msg([{ id: 'read', type: 'read', status: 'completed', locations: [{ path: 'docs/read.md', line: 9 }] },
    { id: 'edit', type: 'fileChange', status: 'completed', files: [{ path: 'a.md', diff: '' }, { path: 'b.md', diff: '' }] }]);
  const html = f.MH.msg.agentHtml(m, { session: s, ui: { 'm:process': true, 'm:it:edit': true } });
  assert.match(html, /data-action="th-open-file" data-path="docs\/read.md" data-line="9"/);
  assert.match(html, /data-action="th-open-file" data-path="b.md"/);
  assert.match(html, /data-file-owner="child-owner"/);
});
test('loaded nonempty snapshot facts drive reply summary and attempts as well as confirmed card paths', () => {
  const f = fixture(), s = { id: 'owner', project: 'D:/owner' };
  const m = msg([{ id: 'write', type: 'write', status: 'completed', files: [{ path: 'intent.md', diff: '' }] }]);
  m.artifactCapture = { basis: 'turn-workspace-snapshot', baselineStatus: 'complete', ids: ['snapshot-1', 'snapshot-2'] };
  const facts = f.MH.msg.fileFacts(m, s, { snapshotComplete: true, snapshotFiles: [{ path: 'actual.md' }, { path: 'indirect.md' }] });
  f.MH.panel.turnFileFacts = () => facts; f.MH.panel.turnFiles = () => facts.files;
  const html = f.MH.msg.agentHtml(m, { session: s, ui: {} });
  assert.match(html, /修改 2 个文件/); assert.match(html, /改动了 2 个文件/);
  assert.match(html, /写入尝试 1 个路径/); assert.doesNotMatch(html, /完整快照未确认该路径有净改动/);
  const expanded = f.MH.msg.agentHtml(m, { session: s, ui: { [m.id + ':attempts']: true } });
  assert.match(expanded, /完整快照未确认该路径有净改动/);
});
test('member folds use owner-scoped shared UI instead of changing the mounted parent', () => {
  const f = fixture(), parentUi = f.MH.msg.uiFor('parent'), childUi = f.MH.msg.uiFor('child'), calls = [];
  f.context.window.mountFileTest({ id: 'parent', ui: parentUi });
  f.MH.panel.toggleMessage = (sid, key, open) => { calls.push([sid, key, open]); f.MH.msg.uiFor(sid)[key] = open; return true; };
  const holder = { classList: { contains: () => false } }, owner = { dataset: { fileOwner: 'child' } };
  f.MH.actions['th-toggle']({ dataset: { key: 'child-message:process' }, getAttribute: () => 'false', closest: selector => selector.startsWith('[data-key=') ? holder : owner });
  assert.deepEqual(calls, [['child', 'child-message:process', true]]);
  assert.equal(childUi['child-message:process'], true); assert.equal(parentUi['child-message:process'], undefined);
  assert.equal(f.MH.msg.uiFor('child'), childUi);
});
test('same-count late file and snapshot identity changes repaint completed replies', () => {
  const { MH } = fixture(), m = msg([{ id: 'write', type: 'write', status: 'completed', files: [{ path: 'alpha.md', diff: '' }] }]);
  let before = MH.msg.sig(m); m.execution.items[0].files[0].path = 'bravo.md'; assert.notEqual(MH.msg.sig(m), before);
  m.artifactCapture = { basis: 'turn-workspace-snapshot', baselineStatus: 'complete', ids: ['alpha'] };
  before = MH.msg.sig(m); m.artifactCapture.ids = ['bravo']; assert.notEqual(MH.msg.sig(m), before);
});
test('generation-time project evidence cannot silently follow a later session project change', () => {
  const f = fixture(), s = { id: 'owner', project: 'D:/new-project' };
  f.sessions.set(s.id, s); f.context.window.mountFileTest({ id: s.id });
  const m = { ...msg([{ type: 'write', status: 'completed', files: [{ path: 'D:/old-project/same.md', diff: '' }] }]), project: 'D:/old-project', text: '`same.md`' };
  const html = f.MH.msg.agentHtml(m, { session: s, ui: {} });
  assert.match(html, /data-file-project="D:\/old-project"/);
  const facts = f.MH.msg.fileFacts(m, s); assert.equal(facts.files[0].project, 'D:/old-project'); assert.equal(facts.files[0].path, 'same.md');
  f.MH.actions['th-open-file']({ dataset: { path: 'same.md' }, closest: () => ({ dataset: { fileOwner: 'owner', fileProject: 'D:/old-project', fileSource: 'workspace' } }) });
  assert.equal(f.opened.length, 0); assert.match(f.toasts[0], /项目已变化/);
  const legacy = f.MH.msg.agentHtml(msg([]), { session: s, ui: {} });
  assert.match(legacy, /data-file-project="D:\/new-project"/); assert.doesNotMatch(legacy, /历史快照/);
});
test('single-file ACP edit and read rows normalize /D:/ paths and open directly in right panel instead of folding inline', () => {
  const f = fixture(), s = { id: 'owner', project: 'd:\\Project\\Demo' };
  const m = msg([
    { id: 'r1', type: 'read', status: 'completed', locations: [{ path: '/D:/Project/Demo/v05/js/shell.js', line: 12 }] },
    { id: 'e1', type: 'fileChange', status: 'completed', files: [{ path: '/D:/Project/Demo/v05/js/shell.js', oldText: 'a\n', newText: 'b\n' }] },
  ]);
  const html = f.MH.msg.agentHtml(m, { session: s, ui: { 'm:process': true } });
  assert.equal(f.MH.msg.relPath('/D:/Project/Demo/v05/js/shell.js', s), 'v05/js/shell.js');
  assert.match(html, /class="pr-head is-file-open" type="button" data-action="th-open-file" data-path="v05\/js\/shell\.js" data-line="12"/);
  assert.match(html, /class="pr-head is-file-open" type="button" data-action="th-open-file" data-path="v05\/js\/shell\.js" data-tip="在右栏打开文件与项目树"/);
  assert.doesNotMatch(html, /\/D:\/Project\/Demo/);
  assert.doesNotMatch(html, /class="pr-detail"/);
});
test('terminal commands highlight tokens cleanly while multi-file edits expand only file chips without inline diff boxes', () => {
  const f = fixture(), s = { id: 'owner', project: 'd:\\Project\\Demo' };
  const unescapeHtml = (html) => html.replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const psCmd = 'Select-String -Path v05\\js\\agent-view.js -Pattern "chrome-acc|chrome-sep" -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Filename):$($_.LineNumber)" }';
  const shCmd = 'NODE_ENV=test git log -n 5 --oneline --format=short | head -n 3';
  const psHighlighted = f.MH.msg.highlightCommand(psCmd);
  const shHighlighted = f.MH.msg.highlightCommand(shCmd);
  assert.equal(unescapeHtml(psHighlighted), psCmd);
  assert.equal(unescapeHtml(shHighlighted), shCmd);
  assert.match(psHighlighted, /<span class="tk-fn">Select-String<\/span>/);
  assert.match(psHighlighted, /<span class="tk-flag">-Path<\/span>/);
  assert.match(psHighlighted, /<span class="tk-str">"chrome-acc\|chrome-sep"<\/span>/);
  assert.match(psHighlighted, /<span class="tk-fn">ForEach-Object<\/span>/);
  assert.doesNotMatch(psHighlighted, /<span class="tk-fn">agent-view<\/span>/);
  assert.match(shHighlighted, /<span class="tk-type">NODE_ENV=test<\/span>/);
  assert.match(shHighlighted, /<span class="tk-fn">git<\/span>/);
  assert.match(shHighlighted, /<span class="tk-flag">--oneline<\/span>/);
  assert.match(shHighlighted, /<span class="tk-flag">--format=short<\/span>/);
  assert.match(shHighlighted, /<span class="tk-num">5<\/span>/);
  assert.match(shHighlighted, /<span class="tk-punc">\|<\/span>/);
  const m = msg([
    { id: 'cmd1', type: 'commandExecution', status: 'completed', command: psCmd, output: 'ok', exitCode: 0 },
    { id: 'cmd2', type: 'execute', status: 'failed', command: shCmd, output: 'boom', exitCode: 1 },
    { id: 'editMulti', type: 'fileChange', status: 'completed', diffs: [
      { path: '/D:/Project/Demo/v05/js/shell.js', oldText: 'a\n', newText: 'b\nc\n' },
      { path: '/D:/Project/Demo/v05/css/thread.css', oldText: 'x\n', newText: 'y\n' }
    ] },
    { id: 'editSameDup', type: 'edit', status: 'completed', locations: [
      { path: '/D:/Project/Demo/v05/js/panel.js', line: 10 },
      { path: '/D:/Project/Demo/v05/js/panel.js', line: 40 }
    ], files: [{ path: '/D:/Project/Demo/v05/js/panel.js', oldText: '1\n', newText: '2\n' }] }
  ]);
  const html = f.MH.msg.agentHtml(m, { session: s, ui: { 'm:process': true, 'm:it:cmd1': true, 'm:it:cmd2': true, 'm:it:editMulti': true } });
  assert.match(html, /class="pr-cmd"/);
  assert.match(html, /<code class="cmd-hl"><span class="tk-fn">Select-String<\/span>/);
  assert.match(html, /<span class="pr-exit is-ok">退出码 0<\/span>/);
  assert.match(html, /<span class="pr-exit is-err">退出码 1<\/span>/);
  assert.match(html, /class="pr-file-chip mono"[^>]*data-path="v05\/js\/shell\.js"[^>]*>.*?\+2.*?−1/);
  assert.match(html, /class="pr-file-chip mono"[^>]*data-path="v05\/css\/thread\.css"/);
  assert.doesNotMatch(html, /class="diff-file"/);
  assert.match(html, /class="pr-head is-file-open" type="button" data-action="th-open-file" data-path="v05\/js\/panel\.js"/);
});
test('ACP command approval cards render concise header with syntax-highlighted terminal block', () => {
  const f = fixture(), s = { id: 'owner', project: 'd:\\Project\\Demo' };
  f.M.isLiveMessage = () => true;
  const cmd = 'Get-ChildItem -Recurse -Depth 3 | Select-Object FullName, Mode';
  const m = {
    id: 'm-ap',
    engine: 'antigravity',
    status: 'streaming',
    execution: { items: [] },
    approvals: [
      { id: 'ap-live', status: 'pending', protocol: 'acp', action: cmd, nativeOptions: [{ optionId: 'allow', name: 'Allow' }] },
      { id: 'ap-done', status: 'approved', decision: 'allow_once', action: 'git status --short' }
    ]
  };
  const html = f.MH.msg.agentHtml(m, { session: s, ui: {} });
  assert.match(html, /<b>antigravity 想要运行命令<\/b>/);
  assert.match(html, /<pre class="ap-cmd"><span class="ap-prompt" aria-hidden="true">\$<\/span><code class="cmd-hl"><span class="tk-fn">Get-ChildItem<\/span>/);
  assert.match(html, /class="ap-done-act mono"[^>]*><span class="cmd-hl"><span class="tk-fn">git<\/span>/);
});
