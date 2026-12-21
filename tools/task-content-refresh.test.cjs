'use strict';
// Exercise the whole frontend model refresh path with synthetic HTTP replies.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const copy = value => JSON.parse(JSON.stringify(value));

function fixture() {
  const events = [], calls = [];
  let tasks = [{ id: 'task', sessionId: 'session', status: 'running', createdAt: '2026-11-15T01:00:00Z' }];
  const noop = () => {};
  const MH = { emit: (...event) => events.push(event), api: {
    get: async route => { calls.push(route); assert.equal(route, '/api/tasks'); return { tasks: copy(tasks) }; },
    enc: encodeURIComponent,
  } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../v05/js/model.js'), 'utf8'), {
    window: { MH }, document: { hidden: false, addEventListener: noop }, localStorage: { getItem: () => null },
    setTimeout: noop, clearTimeout: noop, setInterval: noop, clearInterval: noop,
  });
  return { M: MH.model, events, calls, patch: values => { tasks = tasks.map(task => ({ ...task, ...values })); } };
}

for (const [field, first, second] of [
  ['executionPhase', 'preparing', 'running'],
  ['input', { text: 'Alpha' }, { text: 'Bravo' }],
  ['editedAt', '2026-11-15T01:00:10Z', '2026-11-15T01:00:20Z'],
  ['errorInfo', { category: 'rate_limit', httpStatus: 429, retryAt: '2026-11-15T01:00:10Z' }, { category: 'rate_limit', httpStatus: 429, retryAt: '2026-11-15T01:00:20Z' }],
  ['error', 'first failure', 'other failure'],
  ['pausedReason', 'waiting one', 'waiting two'],
  ['queueReason', { code: 'global-capacity', limit: 1 }, { code: 'engine-capacity', limit: 1 }],
  ['priority', 1, 2],
  ['queueRank', '0001', '0002'],
  ['steerDelivery', { state: 'submitting', expectedTurnId: 'turn' }, { state: 'unknown', expectedTurnId: 'turn' }],
]) {
  test(`task refresh emits content changes to ${field} without claiming a status transition`, async () => {
    const f = fixture();
    f.patch({ [field]: first });
    assert.equal(await f.M.refreshTasks(), true);
    f.events.length = 0;
    assert.equal(await f.M.refreshTasks(), false);
    assert.equal(f.events.length, 0, 'identical response does not repaint');
    f.patch({ [field]: second });
    assert.equal(await f.M.refreshTasks(), true);
    assert.deepEqual(f.events.map(event => event[0]), ['tasks']);
    assert.deepEqual(copy(f.M.tasks[0][field]), second);
    f.events.length = 0;
    f.patch({ [field]: null });
    assert.equal(await f.M.refreshTasks(), true);
    assert.deepEqual(f.events.map(event => event[0]), ['tasks']);
    assert.deepEqual(f.calls, ['/api/tasks', '/api/tasks', '/api/tasks', '/api/tasks']);
  });
}

test('task refresh still emits a status transition exactly once', async () => {
  const f = fixture();
  await f.M.refreshTasks(); f.events.length = 0;
  f.patch({ status: 'failed', error: 'synthetic terminal failure' });
  assert.equal(await f.M.refreshTasks(), true);
  assert.deepEqual(f.events.map(event => event[0]), ['tasks', 'task:status']);
  assert.equal(f.events[1][1].from, 'running');
  assert.equal(f.events[1][1].task.status, 'failed');
  f.events.length = 0;
  assert.equal(await f.M.refreshTasks(), false);
  assert.equal(f.events.length, 0);
});

for (const [phase, key, label] of [
  ['preparing', 'running', '准备中'],
  ['waiting-for-user', 'waiting', '等待人工处理'],
  ['waiting-for-children', 'running', '等待子智能体'],
  ['retrying', 'running', '等待重试'],
  ['stop-requested', 'stopping', '正在停止'],
  ['unconfirmed', 'stopping', '结束待核对'],
]) {
  test(`session status uses the reported ${phase} phase without changing task status`, () => {
    const f = fixture();
    f.M.tasks[0] = { id: 'task', sessionId: 'session', status: 'running', executionPhase: phase };
    const result = f.M.sessionStatus({ id: 'session', busy: true, messages: [] });
    assert.equal(result.key, key);
    assert.equal(result.label, label);
    assert.equal(f.M.tasks[0].status, 'running');
  });
}

test('fresh stop notification outranks stale preparing/retrying phases and pending human cards', () => {
  const f = fixture();
  for (const phase of ['preparing', 'retrying', 'waiting-for-user']) {
    f.M.tasks[0] = { id: 'task', sessionId: 'session', status: 'running', executionPhase: phase };
    const session = { id: 'session', busy: true, stopState: 'stopping', messages: [{ role: 'agent', status: 'streaming', approvals: [{ id: 'approval', status: 'pending' }] }] };
    assert.equal(f.M.sessionStatus(session).key, 'stopping');
    assert.equal(f.M.sessionStatus(session).label, '正在停止');
    session.stopState = null; session.messages[0].status = 'stopping';
    assert.equal(f.M.sessionStatus(session).key, 'stopping');
  }
});
