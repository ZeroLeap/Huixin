'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const read = name => fs.readFileSync(path.join(__dirname, '../v05/js', name), 'utf8');
const thread = read('view-thread.js');
const statusSource = thread.slice(thread.indexOf('  function statusHtml('), thread.indexOf('  /* ================= 挂载与刷新'));
function status(kind, team = true) {
  const wf = { id: 'workflow', status: 'running', steps: [{ engine: 'codex', status: 'running' }] };
  const request = { session: { id: 'child' }, message: { engine: 'codex', status: 'streaming' }, request: { id: 'request' }, approval: {} };
  const env = { ctx: null, replyQuestionFor: () => null, esc: String, M: { sessionStatus: () => ({ key: 'waiting' }), workflowProgress: () => team ? { workflow: wf, index: 0, step: wf.steps[0] } : null,
    lastAgent: () => null, sessionTasks: () => [], interactionInfo: () => ({ label: '等你确认工具请求', action: '查看请求' }) },
    MH: { sym: () => '', engineName: String, approvalSummary: () => 'command approval' },
    firstApproval: () => kind === 'approval' ? request : null, firstUserInput: () => kind === 'question' ? request : null,
    firstInteraction: () => kind === 'interaction' ? request : null, groupAt: () => null, chainHtml: () => '', gotoApprovalBtn: () => '<button>去审批</button>',
  };
  vm.runInNewContext(statusSource + '\nthis.statusHtml=statusHtml;', env);
  return env.statusHtml({ id: 'parent' });
}
for (const kind of ['approval', 'question', 'interaction']) {
  test(`team ${kind} wait retains inline workflow cancel using the existing action`, () => {
    const html = status(kind);
    assert.match(html, /data-action="th-wf" data-op="cancel" data-id="workflow"/);
    assert.match(html, /取消团队任务/);
    assert.match(html, /去审批|去回答|查看请求/);
  });
}
test('personal waiting card does not gain an unrelated workflow cancel control', () => {
  assert.doesNotMatch(status('question', false), /data-op="cancel"|取消团队任务/);
});

test('overview labels cancelled, interrupted, failed, paused and waiting independently from queued', () => {
  const states = ['cancelled', 'interrupted', 'failed', 'paused', 'waiting', 'queued'];
  const MH = { model: { childrenOf: () => states.map((status, index) => ({ id: String(index), engine: 'codex', status })), sessionStatus: child => ({ key: child.status }), sessionWorkflows: () => [], tasks: [] },
    esc: String, engineName: String, tile: () => '', icon: () => '', on() {}, actions: {} };
  vm.runInNewContext(read('overview.js'), { MH, window: { MH }, localStorage: { getItem: () => null }, document: {}, setInterval() {} });
  const html = MH.overview.cardHtml(MH.overview.data({ id: 'parent', messages: [] }));
  assert.match(html, /1 取消/); assert.match(html, /1 中断/); assert.match(html, /1 失败/);
  assert.match(html, /1 暂停/); assert.match(html, /1 等待中/); assert.match(html, /1 排队/);
  assert.doesNotMatch(html, /[2-6] 排队/);
});

test('real model terminal/paused task facts and approval waits never count as queued members', () => {
  const noop = () => {};
  const MH = { api: { enc: encodeURIComponent }, emit: noop, on: noop, esc: String, icon: () => '', tile: () => '', actions: {} };
  const env = { MH, window: { MH }, document: { addEventListener: noop }, localStorage: { getItem: () => null },
    setTimeout: noop, clearTimeout: noop, setInterval: noop, clearInterval: noop, requestAnimationFrame: noop };
  vm.runInNewContext(read('model.js'), env);
  const M = MH.model, parent = { id: 'parent', engine: 'codex', messages: [] };
  const child = (id, status, messages = []) => ({ id, parentSessionId: parent.id, engine: 'codex', busy: status === 'running', messages });
  const cancelled = child('cancelled', 'cancelled'), paused = child('paused', 'paused', [{ role: 'agent', status: 'interrupted', text: 'paused' }]);
  const waiting = child('waiting', 'running', [{ id: 'wait-message', role: 'agent', status: 'streaming', approvals: [{ id: 'approval', status: 'pending' }] }]);
  const interrupted = child('interrupted', 'interrupted', [{ role: 'agent', status: 'interrupted', text: 'interrupted' }]);
  const queued = child('queued', 'queued');
  M.sessions = [parent]; M.children = new Map([cancelled, paused, waiting, interrupted, queued].map(row => [row.id, row]));
  M.tasks = [cancelled, paused, waiting, interrupted, queued].map(row => ({ id: 'task-' + row.id, sessionId: row.id, status: row.id === 'waiting' ? 'running' : row.id, createdAt: '2026-11-15T01:00:00Z' }));
  assert.equal(M.sessionStatus(cancelled).key, 'idle', 'the base model does not invent an agent reply for cancelled queued work');
  assert.equal(M.sessionStatus(paused).key, 'interrupted', 'the overview refines an actual paused task without changing the base status');
  assert.equal(M.sessionStatus(waiting).key, 'waiting');
  vm.runInNewContext(read('overview.js'), env);
  const data = MH.overview.data(parent), states = Object.fromEntries(data.subs.map(row => [row.id, row.st]));
  assert.equal(states.cancelled, 'cancelled'); assert.equal(states.paused, 'paused');
  assert.equal(states.interrupted, 'interrupted'); assert.equal(states.waiting, 'waiting'); assert.equal(states.queued, 'queued');
  const html = MH.overview.cardHtml(data);
  assert.match(html, /1 取消/); assert.match(html, /1 暂停/); assert.match(html, /1 中断/); assert.match(html, /1 等待中/); assert.match(html, /1 排队/);
  assert.doesNotMatch(html, /[2-5] 排队/);
});
