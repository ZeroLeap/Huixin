'use strict';
// Full frontend model, synthetic transport. The browser/HTTP gate is separate.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const copy = value => JSON.parse(JSON.stringify(value));
async function waitForPost(f) {
  const deadline = Date.now() + 3000;
  while (!f.calls.length && Date.now() < deadline) await new Promise(resolve => setImmediate(resolve));
  assert.ok(f.calls.length, 'transport receives the request after hashing its idempotency record');
}
function fixture(post, storage = new Map()) {
  const calls = [], events = [];
  let fresh = [];
  const MH = { emit: (...event) => events.push(event), toast() {}, api: {
    enc: encodeURIComponent,
    get: async route => { assert.equal(route, '/api/tasks'); return { tasks: copy(fresh) }; },
    post: async (route, body) => { calls.push({ route, body: copy(body) }); return post(route, body); },
    patch: async (route, body) => { calls.push({ route, body: copy(body) }); return { id: 'q', input: body }; },
  } };
  const noop = () => {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../v05/js/model.js'), 'utf8'), {
    window: { MH, crypto: webcrypto, sessionStorage: { getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value) } },
    TextEncoder, document: { addEventListener: noop }, localStorage: { getItem: () => null },
    setTimeout: noop, clearTimeout: noop, setInterval: noop, clearInterval: noop,
  });
  const M = MH.model;
  M.kick = noop;
  M.sessions = [{ id: 's', busy: true, messages: [{ id: 'm', role: 'agent', status: 'streaming', engine: 'codex', turnId: 'turn-original' }] }];
  M.tasks = [{ id: 'q', sessionId: 's', status: 'queued', input: { text: 'queued' } }];
  return { M, calls, events, storage, fresh: value => { fresh = value; } };
}

test('queue text edit always sends the HTTP object contract for both callers', async () => {
  const f = fixture(() => ({}));
  await f.M.editQueued('q', 'new text');
  await f.M.editQueued('q', { text: 'other text' });
  assert.deepEqual(f.calls.map(call => call.body), [{ text: 'new text' }, { text: 'other text' }]);
});

test('natural follow-up addresses the selected streaming member despite a later sibling message', () => {
  const { M } = fixture(() => ({}));
  M.canSteer = engine => engine === 'codex';
  const s = M.sessions[0];
  s.groupLanes = { a: 'lane-a', b: 'lane-b' };
  s.messages = [
    { id: 'a', role: 'agent', status: 'streaming', engine: 'codex', turnId: 'native-a', memberId: 'a', laneSessionId: 'lane-a', laneMessageId: 'ma' },
    { id: 'b', role: 'agent', status: 'streaming', engine: 'codex', turnId: 'native-b', memberId: 'b', laneSessionId: 'lane-b', laneMessageId: 'mb' },
    { id: 'next-a', role: 'agent', status: 'streaming', memberId: 'a', laneSessionId: 'lane-a' },
  ];
  assert.equal(M.activeMessageTarget(s, 'a', 'codex').turnId, 'native-a');
  assert.equal(M.activeMessageTarget(s, 'b', 'codex').laneSessionId, 'lane-b');
  assert.equal(M.activeMessageTarget(s, 'unknown', 'codex'), null);
  s.messages[0].status = 'completed';
  assert.equal(M.activeMessageTarget(s, 'a', 'codex'), null);
});

for (const sseFirst of [false, true]) test('follow-up stays a single visible user message when SSE arrives ' + (sseFirst ? 'before' : 'after') + ' HTTP', async () => {
  let finish;
  const f = fixture(() => new Promise(resolve => { finish = resolve; }));
  const { M } = f, s = M.sessions[0];
  s.groupLanes = { a: 'lane-a' };
  const previewId = M.beginSubmissionPreview(s.id, { text: '继续', memberId: 'a', expectedTurnId: 'ta', attachments: [{ id: 'img', name: 'example.png', kind: 'image' }] }, 'steer');
  const visible = () => M.threadMessages(s).filter(m => m.text === '继续');
  assert.equal(visible()[0].attachments[0].name, 'example.png');
  const sent = M.steer(s.id, '继续', 'ta', { memberId: 'a', laneSessionId: 'lane-a', expectedTaskId: 'task-a', attachments: ['img'], previewId });
  await waitForPost(f);
  const body = f.calls[0].body;
  assert.deepEqual([body.memberId, body.laneSessionId, body.expectedTaskId, body.expectedTurnId], ['a', 'lane-a', 'task-a', 'ta']);
  assert.equal(visible().length, 1);
  assert.equal(visible()[0].attachments[0].name, 'example.png');
  const message = { id: 'm-accepted', role: 'user', steer: true, steerRequestId: body.clientRequestId, text: '继续',
    memberId: 'a', laneSessionId: 'lane-a', expectedTurnId: 'ta' };
  if (sseFirst) s.messages.push(message);
  assert.equal(visible().length, 1);
  finish({ message, delivery: { state: 'accepted', requestId: body.clientRequestId, expectedTurnId: 'ta', messageId: message.id } });
  await sent;
  assert.deepEqual(visible().map(m => m.id).join(), 'm-accepted');
  if (!sseFirst) {
    assert.equal(s.messages.some(m => m.id === message.id), false, 'HTTP acknowledgement cannot mutate the base for an older SSE patch');
    s.messages.push(message);
  }
  assert.equal(visible().length, 1);
  assert.equal(visible()[0].submissionPending, undefined);
});

test('a sibling-lane HTTP response cannot settle a natural follow-up even with the same native turn and request ID', async () => {
  const f = fixture((_route, body) => ({ message: {
    id: 'sibling', role: 'user', steer: true, text: body.text, steerRequestId: body.clientRequestId,
    memberId: 'b', laneSessionId: 'lane-b', expectedTurnId: body.expectedTurnId,
  }, delivery: { requestId: body.clientRequestId, state: 'accepted' } }));
  await assert.rejects(f.M.steer('s', '只给甲', 'turn-original', { laneSessionId: 'lane-a', memberId: 'a' }),
    err => err.deliveryState === 'unknown' && !err.fallback);
  assert.equal(f.M.threadMessages(f.M.sessions[0]).some(m => m.id === 'sibling'), false);
  assert.equal(f.M.steerReceiptFor(f.M.sessions[0], 'b'), null);
});

test('a confirmed legacy parent-owned member follow-up has no child lane message ID', async () => {
  const f = fixture((_route, body) => ({ message: { role: 'user', id: 'legacy', text: body.text, memberId: 'a',
    steerRequestId: body.clientRequestId, expectedTurnId: body.expectedTurnId } }));
  assert.equal((await f.M.steer('s', '继续', 'turn-original', { laneSessionId: 's', memberId: 'a' })).id, 'legacy');
});

test('reload preserves an unacknowledged transport only for the original recipient, contents and attachments', async () => {
  const storage = new Map();
  const lost = () => { throw Object.assign(new Error('connection lost'), { status: 0 }); };
  const send = { text: '继续', memberId: 'a', engine: 'codex', attachments: ['file'] };
  const initial = fixture(lost, storage);
  await assert.rejects(initial.M.send('s', send));
  const steer = { text: '继续', memberId: 'b', attachments: ['img'], references: ['img'] };
  const turn = { memberId: 'b', expectedTurnId: 'turn-b', expectedTaskId: 'task-b', laneSessionId: 'lane-b' };
  await assert.rejects(initial.M.steer('s', steer.text, turn.expectedTurnId, { ...turn, attachments: steer.attachments, references: steer.references }));
  const f = fixture((_route, body) => ({ message: { ...turn, id: body.clientRequestId, role: 'user', text: body.text, steer: true,
    steerRequestId: body.clientRequestId }, delivery: { state: 'accepted', requestId: body.clientRequestId } }), storage);
  assert.equal(await f.M.pendingSendReplay('s', send), true);
  for (const changed of [{ text: '新消息' }, { attachments: [] }, { memberId: 'b' }]) {
    assert.equal(await f.M.pendingSendReplay('s', { ...send, ...changed }), false);
  }
  assert.equal(await f.M.pendingSteerReplay('s', { ...steer, references: [] }), null);
  assert.equal(await f.M.pendingSteerReplay('s', { ...steer, memberId: 'a' }), null);
  const replay = await f.M.pendingSteerReplay('s', steer);
  assert.equal(replay.id, initial.calls[1].body.clientRequestId);
  const same = () => f.M.steer('s', steer.text, turn.expectedTurnId, { ...turn, attachments: steer.attachments, references: steer.references });
  await same();
  assert.equal(f.calls[0].body.clientRequestId, replay.id);
  assert.equal(await f.M.pendingSteerReplay('s', steer), null);
  await same();
  assert.notEqual(f.calls[1].body.clientRequestId, replay.id, 'a deliberate second 继续 is a separate message');
  assert.equal([...storage.values()].some(value => value.includes('继续')), false);
});

test('guide holds one request with the clicked turn identity and consumes only the accepted task receipt', async () => {
  let finish;
  const f = fixture(() => new Promise(resolve => { finish = resolve; }));
  const first = f.M.steerQueued('q', 'turn-clicked');
  const duplicate = f.M.steerQueued('q', 'turn-clicked');
  assert.equal(first, duplicate);
  assert.equal(f.M.task('q').status, 'queued');
  assert.equal(f.M.task('q').steerDelivery.state, 'submitting');
  await waitForPost(f);
  assert.equal(f.calls[0].body.expectedTurnId, 'turn-clicked');
  assert.match(f.calls[0].body.clientRequestId, /^cr_/);
  f.M.sessions[0].messages[0].turnId = 'turn-new';
  finish({ task: { id: 'q', sessionId: 's', status: 'cancelled', steerDelivery: { state: 'accepted' } }, message: { id: 'accepted-message' } });
  await first;
  assert.equal(f.M.task('q').status, 'cancelled');
  assert.equal(f.calls.length, 1);
});

test('a missing guide receipt remains blocked through task refresh and another click never resubmits', async () => {
  const f = fixture(() => { throw Object.assign(Error('response lost'), { status: 0 }); });
  await assert.rejects(f.M.steerQueued('q', 'turn-original'), /response lost/);
  assert.equal(f.M.task('q').steerDelivery.state, 'unknown');
  f.fresh([{ id: 'q', sessionId: 's', status: 'queued', input: { text: 'queued' } }]);
  await f.M.refreshTasks();
  assert.equal(f.M.task('q').steerDelivery.state, 'unknown');
  await assert.rejects(f.M.steerQueued('q', 'turn-original'), /待核对/);
  assert.equal(f.calls.length, 1);
  f.fresh([{ id: 'q', sessionId: 's', status: 'cancelled', steerDelivery: { state: 'accepted', requestId: 'mh-steer:q:turn-original' } }]);
  await f.M.refreshTasks();
  assert.equal(f.M.task('q').status, 'cancelled');
  assert.equal(f.M.task('q').steerDelivery.state, 'accepted');
});

test('a definite guide rejection preserves the queued message and exposes the rejection', async () => {
  const f = fixture(() => { throw Object.assign(Error('turn ended before sending'), { status: 409, body: { code: 'STEER_REJECTED', fallback: 'queue' } }); });
  await assert.rejects(f.M.steerQueued('q', 'turn-original'), /turn ended/);
  assert.equal(f.M.task('q').status, 'queued');
  assert.equal(f.M.task('q').steerDelivery.state, 'rejected');
  assert.equal(f.M.queueSteerBlocked(f.M.task('q')), false);
  await assert.rejects(f.M.steerQueued('q', 'turn-original'), /turn ended/);
  assert.notEqual(f.calls[0].body.clientRequestId, f.calls[1].body.clientRequestId, 'definite rejection retires the old action');
});

test('direct steer unknown 409 retains action identity after reload and never offers automatic queue fallback', async () => {
  const storage = new Map();
  const reject = () => { throw Object.assign(Error('unknown receipt'), { status: 409, body: { code: 'STEER_DELIVERY_UNKNOWN', deliveryState: 'unknown', fallback: 'queue' } }); };
  const f = fixture(reject, storage);
  await assert.rejects(f.M.steer('s', 'private synthetic instruction', 'turn-original'), err => !err.fallback && /待核对/.test(err.message));
  const requestId = f.calls[0].body.clientRequestId;
  const reloaded = fixture(reject, storage);
  await assert.rejects(reloaded.M.steer('s', 'private synthetic instruction', 'turn-original'), err => !err.fallback);
  assert.equal(reloaded.calls[0].body.clientRequestId, requestId);
  assert.equal(reloaded.calls[0].body.expectedTurnId, 'turn-original');
  assert.equal([...storage.values()].some(value => value.includes('private synthetic instruction')), false);
});

test('HTTP 200 without a valid steer acknowledgement cannot consume the queued item or clear the draft action identity', async () => {
  const f = fixture(() => null);
  await assert.rejects(f.M.steerQueued('q', 'turn-original'), /有效的引导回执/);
  assert.equal(f.M.task('q').status, 'queued');
  assert.equal(f.M.task('q').steerDelivery.state, 'unknown');
  await assert.rejects(f.M.steer('s', 'private instruction', 'turn-original'), /待核对/);
  const records = [...f.storage.values()].join('');
  assert.ok(records.includes(f.calls[0].body.clientRequestId));
  assert.ok(records.includes(f.calls[1].body.clientRequestId));
  assert.equal(records.includes('private instruction'), false);
});

test('explicitly checked not-delivered resolution retires the unknown action before deliberate new guidance', async () => {
  let failed = false;
  const f = fixture((route, body) => {
    if (route.endsWith('/resolve')) return { task: { id: 'q', sessionId: 's', status: 'queued', input: { text: 'queued' }, steerDelivery: { requestId: body.requestId, state: 'rejected' } } };
    if (!failed) { failed = true; throw Object.assign(Error('response lost'), { status: 0 }); }
    return { task: { id: 'q', sessionId: 's', status: 'cancelled', steerDelivery: { requestId: body.clientRequestId, state: 'accepted' } } };
  });
  await assert.rejects(f.M.steerQueued('q', 'turn-original'));
  const requestId = f.calls[0].body.clientRequestId;
  const body = { requestId, resolution: 'not-delivered', confirmedByUser: true };
  await f.M.resolveQueuedSteer('q', body);
  assert.deepEqual(f.calls[1], { route: '/api/tasks/q/steer/resolve', body });
  assert.equal(f.M.queueSteerBlocked(f.M.task('q')), false);
  await f.M.steerQueued('q', 'turn-original');
  assert.notEqual(f.calls[2].body.clientRequestId, requestId);
  assert.equal(f.M.task('q').status, 'cancelled');
});

test('direct M.steer forwards optional attachments and references without dropping them', async () => {
  const f = fixture((_route, body) => ({
    message: { id: 'm-steer', role: 'user', text: body.text, steer: true, steerRequestId: body.clientRequestId, attachments: (body.attachments || []).map(id => ({ id })) },
    delivery: { state: 'accepted', requestId: body.clientRequestId },
  }));
  const msg = await f.M.steer('s', '请看图修改', 'turn-original', { attachments: ['a_1', 'a_2'], references: ['a_2'] });
  assert.equal(f.calls[0].route, '/api/sessions/s/steer');
  assert.deepEqual(f.calls[0].body.attachments, ['a_1', 'a_2']);
  assert.deepEqual(f.calls[0].body.references, ['a_2']);
  assert.equal(msg.id, 'm-steer');
});

test('M.guideQueued posts universal checkpoint guide to /api/tasks/:id/guide', async () => {
  const f = fixture(() => ({
    mode: 'checkpoint',
    stopped: true,
    interruptedTaskId: 't_running',
    task: { id: 'q', sessionId: 's', status: 'queued', guideContinuation: { mode: 'checkpoint', pausedTaskId: 't_running' } },
  }));
  const res = await f.M.guideQueued('q');
  assert.equal(f.calls[0].route, '/api/tasks/q/guide');
  assert.equal(res.mode, 'checkpoint');
  assert.equal(res.stopped, true);
});

test('rapid queue actions share the same pending request and never merge a different queue receipt', async () => {
  let complete;
  const f = fixture(() => new Promise(resolve => { complete = resolve; }));
  const first = f.M.preemptQueued('q');
  assert.equal(f.M.preemptQueued('q'), first);
  await assert.rejects(f.M.guideQueued('q'), /正在处理中/);
  assert.equal(f.calls.length, 1);
  complete({ stopped: true, task: { id: 'q', sessionId: 'wrong', status: 'cancelled' } });
  await assert.rejects(first, err => err.code === 'QUEUE_ACK_UNKNOWN');
  assert.equal(f.M.task('q').status, 'queued');
  const retry = f.M.preemptQueued('q');
  complete({ stopped: false, task: { id: 'q', sessionId: 's', status: 'queued', priority: 100 } });
  await retry;
  assert.equal(f.M.task('q').priority, 100);
  assert.equal(f.calls.length, 2);
});
