'use strict';
// Journal UI/controller with synthetic local endpoints only. No file mutation,
// production journal, real session, browser, model or external request.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const plain = value => JSON.parse(JSON.stringify(value));
const tick = () => new Promise(resolve => setImmediate(resolve));
const gate = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const record = extra => ({ recoveryId: 'rv_fixture', revision: 'revision-1', taskId: 'task-fixture', sessionId: 'session-fixture', project: 'D:/Synthetic/project', phase: 'recovery-required',
  files: [{ relPath: 'report.md', state: 'reverted', action: 'modified' }], availableActions: ['rollback', 'commit'], ...extra });
function fixture(options = {}) {
  const calls = { get: [], post: [], confirms: [], toasts: [] }, esc = value => String(value == null ? '' : value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let server = { recoveries: [record()] };
  const api = { async get(url) { calls.get.push(url); assert.equal(url, '/api/revert-recoveries'); return options.get ? options.get(plain(server)) : plain(server); },
    async post(url, body) { calls.post.push({ url, body: plain(body) }); if (options.post) return options.post(url, body);
      server = { recoveries: [] }; return { resolved: true, recoveryId: body.recoveryId, taskId: 'task-fixture', action: body.action }; } };
  const MH = { api, esc, emit() {}, confirm: value => calls.confirms.push(value) };
  const context = vm.createContext({ window: { MH }, URL, console, Map, Set });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../v05/js/revert-recovery-ui.js'), 'utf8'), context);
  const ui = MH.revertRecoveryUI.createController({ api, esc, confirm: MH.confirm, toast: value => calls.toasts.push(value) });
  return { calls, MH, ui, setServer: value => { server = plain(value); }, host: () => ({ addEventListener() {}, removeEventListener() {} }) };
}
test('reading lists exact identity/version/file state and never sends a recovery action', async () => {
  const f = fixture(); assert.match(f.ui.render(), /尚未读取/); await f.ui.load();
  const html = f.ui.render(); assert.match(html, /rv_fixture/); assert.match(html, /revision-1/); assert.match(html, /report.md/); assert.match(html, /撤销后版本/);
  assert.deepEqual(f.calls.post, []); assert.deepEqual(f.calls.confirms, []);
});
test('cross-project manifests share the 512 journal limit, independent of the 64-file inspection budget', async () => {
  const f = fixture();
  const recoveries = Array.from({ length: 447 }, (_, i) => record({ recoveryId: 'rv_' + i, project: 'D:/Synthetic/project-' + Math.floor(i / 32) }));
  const corrupt = Array.from({ length: 65 }, (_, i) => ({ recoveryId: 'bad_' + i }));
  f.setServer({ recoveries, corrupt, inspectionTruncated: true });
  await f.ui.load();
  assert.equal(f.ui.state.items.length, 447);
  assert.equal(f.ui.state.corrupt.length, 65);
  assert.match(f.ui.render(), /本次文件状态核对达到读取限制/);
  assert.equal(f.ui.requestAction('rv_446', 'commit'), true);
  assert.match(f.calls.confirms[0].desc, /rv_446/);
  f.setServer({ recoveries, corrupt: [...corrupt, { recoveryId: 'bad_extra' }] });
  assert.equal(await f.ui.load(), null);
  assert.equal(await f.calls.confirms[0].onOk(), false);
  f.setServer({ recoveries, corrupt: [{ recoveryId: 'rv_446' }] });
  assert.equal(await f.ui.load(), null);
  assert.deepEqual(f.calls.post, []);
});
test('only advertised actions receive a confirmation and the exact bound POST body', async () => {
  const f = fixture(); f.setServer({ recoveries: [record({ availableActions: ['rollback'] })] }); await f.ui.load();
  assert.equal(f.ui.requestAction('rv_fixture', 'commit'), false); assert.equal(f.calls.confirms.length, 0);
  assert.equal(f.ui.requestAction('rv_fixture', 'rollback'), true); assert.equal(f.calls.post.length, 0);
  assert.match(f.calls.confirms[0].desc, /D:\/Synthetic\/project/); assert.match(f.calls.confirms[0].desc, /revision-1/);
  assert.equal(await f.calls.confirms[0].onOk(), true);
  assert.deepEqual(f.calls.post, [{ url: '/api/tasks/task-fixture/revert/recover', body: { recoveryId: 'rv_fixture', revision: 'revision-1', action: 'rollback', confirmedByUser: true } }]);
  assert.equal(f.ui.state.items.length, 0); assert.match(f.ui.state.success, /核实/); assert.equal(f.calls.get.length, 2);
});
test('committed phase uses only cleanup wording even when the recorded resolved action was rollback', async () => {
  const f = fixture(); f.setServer({ recoveries: [record({ phase: 'committed', availableActions: ['rollback'], resolvedAction: 'rollback' })] }); await f.ui.load();
  assert.match(f.ui.render(), /清理已完成恢复记录/); assert.match(f.ui.render(), /不重写当前文件/); assert.doesNotMatch(f.ui.render(), />恢复到撤销前状态<\/button>/);
  f.ui.requestAction('rv_fixture', 'rollback'); assert.match(f.calls.confirms[0].desc, /仅清理恢复记录和备份，不重写当前文件/);
  await f.calls.confirms[0].onOk(); assert.equal(f.calls.post[0].body.action, 'rollback');
});
test('POST success is insufficient while the journal still exists', async () => {
  const f = fixture({ post: async (_, body) => ({ resolved: true, recoveryId: body.recoveryId, taskId: 'task-fixture', action: body.action, warning: 'SYNTHETIC_CLEANUP_PENDING' }) });
  await f.ui.load(); f.ui.requestAction('rv_fixture', 'commit'); assert.equal(await f.calls.confirms[0].onOk(), false);
  assert.equal(f.ui.state.success, ''); assert.match(f.ui.state.actionError, /SYNTHETIC_CLEANUP_PENDING/); assert.match(f.ui.render(), /revision-1/); assert.equal(f.ui.state.items.length, 1);
});
test('a missing or mismatched receipt cannot be treated as recovery completion', async () => {
  const f = fixture({ post: async () => ({ resolved: true, recoveryId: 'another-record', taskId: 'task-fixture', action: 'commit' }) });
  await f.ui.load(); f.ui.requestAction('rv_fixture', 'commit'); assert.equal(await f.calls.confirms[0].onOk(), false); assert.match(f.ui.state.actionError, /回执/); assert.equal(f.ui.state.success, ''); assert.equal(f.ui.state.stale, true);
});
test('409 rereads the new version but never automatically resends the file action', async () => {
  let f;
  f = fixture({ post: async () => { f.setServer({ recoveries: [record({ revision: 'revision-2', availableActions: ['rollback'] })] }); throw Object.assign(Error('VERSION_CHANGED'), { status: 409 }); } });
  await f.ui.load(); f.ui.requestAction('rv_fixture', 'commit'); assert.equal(await f.calls.confirms[0].onOk(), false);
  assert.equal(f.calls.post.length, 1); assert.equal(f.ui.state.items[0].revision, 'revision-2'); assert.equal(f.ui.state.lastAction.revision, 'revision-1'); assert.match(f.ui.state.actionError, /未自动重发/);
  assert.equal(f.ui.requestAction('rv_fixture', 'commit'), false); assert.equal(f.calls.post.length, 1);
});
test('transport failure keeps identity and blocks blind retries until explicit refresh', async () => {
  const f = fixture({ post: async () => { throw Object.assign(Error('ACK_UNCONFIRMED'), { status: 0 }); } });
  await f.ui.load(); f.ui.requestAction('rv_fixture', 'rollback'); await f.calls.confirms[0].onOk();
  assert.equal(f.ui.state.stale, true); assert.match(f.ui.render(), /ACK_UNCONFIRMED/); assert.match(f.ui.render(), /revision-1/);
  assert.equal(f.ui.requestAction('rv_fixture', 'rollback'), false); assert.equal(f.calls.post.length, 1);
  await f.ui.load(); assert.equal(f.ui.requestAction('rv_fixture', 'rollback'), true); assert.equal(f.calls.post.length, 1);
});
test('failed read-back retains the journal identity and cannot show success', async () => {
  let posted = false;
  const f = fixture({ get: server => { if (posted) throw Error('JOURNAL_READ_FAILED'); return server; }, post: async (_, body) => { posted = true; return { resolved: true, recoveryId: body.recoveryId, taskId: 'task-fixture', action: body.action }; } });
  await f.ui.load(); f.ui.requestAction('rv_fixture', 'commit'); assert.equal(await f.calls.confirms[0].onOk(), false);
  assert.equal(f.ui.state.success, ''); assert.match(f.ui.render(), /rv_fixture/); assert.match(f.ui.state.actionError, /未能核实/); assert.equal(f.calls.post.length, 1);
});
test('duplicate confirmation callbacks share one request and one verification', async () => {
  const held = gate(); let f;
  f = fixture({ post: async (_, body) => { await held.promise; f.setServer({ recoveries: [] }); return { resolved: true, recoveryId: body.recoveryId, taskId: 'task-fixture', action: body.action }; } });
  await f.ui.load(); f.ui.requestAction('rv_fixture', 'commit'); const a = f.calls.confirms[0].onOk(), b = f.calls.confirms[0].onOk(); assert.equal(a, b);
  await tick(); assert.equal(f.calls.post.length, 1); held.resolve(); assert.equal(await a, true); assert.equal(f.calls.get.length, 2);
});
test('leaving the settings page while confirmation is open prevents a late action', async () => {
  const f = fixture(), unmount = f.ui.mount(f.host()); await tick(); f.ui.requestAction('rv_fixture', 'rollback'); unmount();
  assert.equal(await f.calls.confirms[0].onOk(), false); assert.deepEqual(f.calls.post, []); assert.match(f.ui.state.actionError, /页面或恢复记录已变化/);
});
test('malformed actions are rejected and untrusted labels are escaped', async () => {
  const f = fixture(); f.setServer({ recoveries: [record({ availableActions: ['invented-action'] })] }); assert.equal(await f.ui.load(), null); assert.match(f.ui.state.error, /可用动作无效/); assert.equal(f.ui.state.loaded, false);
  f.setServer({ recoveries: [record({ project: 'D:/Synthetic/<img>', message: '<script>not trusted</script>', files: [{ relPath: '<img>.md', state: 'unavailable', action: 'modified' }] })] }); await f.ui.load();
  assert.match(f.ui.render(), /&lt;img&gt;/); assert.doesNotMatch(f.ui.render(), /<script>/); assert.match(f.ui.render(), /无法核对/); assert.deepEqual(f.calls.post, []);
});
test('corrupt manifests are retained and rendered instead of saying no pending recoveries', async () => {
  const f = fixture();
  f.setServer({
    recoveries: [],
    corrupt: [{
      recoveryId: 'rv_aaaaaaaaaa1111111122222222222222',
      projectTag: 'aaaaaaaaaa',
      ownerScope: 'project_tagged',
      status: 'corrupt',
      code: 'REVERT_JOURNAL_UNAVAILABLE',
      message: '撤销恢复清单已损坏或不可核对，受影响项目已保持写保护',
    }],
    inspectionTruncated: false,
  });
  await f.ui.load();
  assert.equal(f.ui.state.corrupt.length, 1);
  const html = f.ui.render();
  assert.doesNotMatch(html, /没有待处理的撤销恢复记录/);
  assert.match(html, /data-recovery-corrupt/);
  assert.match(html, /rv_aaaaaaaaaa1111111122222222222222/);
  assert.match(html, /受影响项目已保持写保护/);
});
test('recovery record moving into corrupt after action is never reported as cleaned', async () => {
  let posted = false;
  const f = fixture({
    get: (server) => (posted
      ? {
          recoveries: [],
          corrupt: [{
            recoveryId: 'rv_fixture',
            projectTag: 'bbbbbbbbbb',
            ownerScope: 'project_tagged',
            status: 'corrupt',
            code: 'REVERT_JOURNAL_UNAVAILABLE',
            message: '撤销恢复清单已损坏或不可核对，受影响项目已保持写保护',
          }],
        }
      : server),
    post: async (_, body) => {
      posted = true;
      return { resolved: true, recoveryId: body.recoveryId, taskId: 'task-fixture', action: body.action };
    },
  });
  await f.ui.load();
  f.ui.requestAction('rv_fixture', 'commit');
  const ok = await f.calls.confirms[0].onOk();
  assert.equal(ok, false);
  assert.equal(f.ui.state.success, '');
  assert.match(f.ui.state.actionError, /已损坏且仍存在/);
  assert.doesNotMatch(f.ui.render(), /已核实这条恢复记录已清理/);
  assert.match(f.ui.render(), /data-recovery-corrupt/);
});
