'use strict';
// Real frontend model, synthetic transport: how the watched session applies
// `session-patch` events and when it falls back to fetching the whole session.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture() {
  const streams = [], gets = [], emitted = [];
  let serverCopy = null;
  const MH = { emit(name, value) { emitted.push([name, value]); }, api: {
    // Only whole-session fetches are served; the model's own polling (tasks, lists) fails and is ignored by it.
    get: async (route) => { if (!/^\/api\/sessions\/[^/?]+$/.test(route)) throw Object.assign(new Error('not served'), { status: 500 }); gets.push(route); return JSON.parse(JSON.stringify(serverCopy)); },
    post: async () => ({}),
    enc: encodeURIComponent,
    qs: (values) => '?' + new URLSearchParams(Object.entries(values || {}).filter(([, value]) => value != null)).toString(),
    stream: (route, handlers) => { streams.push({ route, handlers, closed: false }); const mine = streams.at(-1); return () => { mine.closed = true; }; },
  } };
  const noop = () => {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../v05/js/model.js'), 'utf8'), {
    window: { MH }, document: { hidden: false, addEventListener: noop }, localStorage: { getItem: () => null },
    sessionStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    setTimeout: noop, clearTimeout: noop, setInterval: noop, clearInterval: noop, console });
  return { M: MH.model, streams, gets, emitted, setServerCopy: (value) => { serverCopy = value; } };
}

const message = (id, role, text) => ({ id, role, text });
const session = (rev, messages, extra) => Object.assign({ id: 's1', rev, updatedAt: '2026-01-01T00:00:0' + (rev % 10) + '.000Z', busy: true, stopState: null, messages }, extra || {});
const patch = (baseRev, rev, ids, changed, extra) => {
  const head = session(rev, [], extra); delete head.messages;
  return { type: 'session-patch', id: 's1', baseRev, rev, session: head, messageIds: ids, messages: changed };
};
const current = (f) => f.M.sessions.find((s) => s.id === 's1');
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('real publisher and model converge across indexed edits, reorders and terminal snapshots', () => {
  const { createSessionPush } = require('../app/lib/session-push');
  const f = fixture(), reply = { ...message('a', 'agent', 'A'), status: 'streaming',
    tools: [{ state: 'start' }], execution: { turnDiff: 'one', items: [{ output: 'before' }], thoughts: ['x'] } };
  const source = session(1, [message('u', 'user', 'q'), message('v', 'user', 'q2'), reply]);
  const push = createSessionPush({ lookup: () => source, mirror() {} });
  const copy = value => JSON.parse(JSON.stringify(value));
  f.M.watch('s1');
  const handlers = f.streams[0].handlers;
  handlers.session({ session: copy(source) });
  let frame, legacy = copy(source);
  const decode = raw => JSON.parse(raw.split('\ndata: ')[1]);
  const fullOrPatch = (previous, data) => data.type === 'session' ? data.session : f.M.applySessionPatch(previous, data);
  const closeNew = push.subscribe(source.id, { write(raw) {
    frame = decode(raw);
    handlers[frame.type](frame);
  } }, { patch: true, delta: true, indexed: true });
  const closeOld = push.subscribe(source.id, { write(raw) {
    const data = decode(raw);
    if (data.type !== 'session') assert.ok(Array.isArray(data.messageIds));
    legacy = fullOrPatch(legacy, data);
  } }, { patch: true, delta: true });
  function publish(textOnly = false) {
    source.rev++;
    push.emitSessionSoon(source, reply.id, { now: true, textOnly });
    assert.deepEqual(copy(current(f)), source);
    assert.deepEqual(copy(legacy), source);
  }
  reply.text += 'B';
  publish(true);
  assert.equal(frame.messageIndex, 2);
  reply.tools[0].state = 'done';
  reply.execution.items[0].output = 'after';
  reply.execution.turnDiff += ' two';
  delete reply.execution.thoughts;
  publish();
  assert.equal(frame.deltas[0].executionPatch.turnDiffAppend, ' two');
  [source.messages[0], source.messages[1]] = [source.messages[1], source.messages[0]];
  reply.text = 'replace';
  publish();
  assert.deepEqual(frame.messageIds, ['v', 'u', 'a']);
  source.rev++; // lost a change hint on another message
  source.messages[0].text = 'corrected';
  reply.status = 'completed';
  source.busy = false;
  publish();
  assert.equal(frame.type, 'session');
  assert.deepEqual(f.gets, []);
  closeNew(); closeOld(); f.M.unwatch();
});

test('the watched session asks for patches and applies them on top of the last whole session', () => {
  const f = fixture();
  f.M.watch('s1');
  assert.equal(f.streams[0].route, '/api/sessions/s1/events?patch=1&childPatch=1&delta=1&indexed=1');
  const h = f.streams[0].handlers;

  const user = message('m1', 'user', 'question');
  h.session({ session: session(5, [user, message('m2', 'agent', 'a')]) });
  const untouched = current(f).messages[0];

  h['session-patch'](patch(5, 8, ['m1', 'm2'], [message('m2', 'agent', 'a b c')]));
  assert.equal(current(f).rev, 8);
  assert.equal(current(f).messages[1].text, 'a b c');
  assert.equal(current(f).messages[0], untouched, 'unchanged messages keep their object identity');

  // Top-level fields come from the patch; a new message id is added in order.
  h['session-patch'](patch(8, 9, ['m1', 'm2', 'm3'], [message('m3', 'agent', 'next')], { title: 'renamed' }));
  assert.deepEqual(Array.from(current(f).messages, (m) => m.id), ['m1', 'm2', 'm3']);
  assert.equal(current(f).title, 'renamed');
  assert.equal(f.gets.length, 0);
  assert.equal(f.emitted.filter(([name]) => name === 'session').length, 3);
});

test('indexed delta checks the exact session, revision, length, position and identity, with no history scan', () => {
  const { M } = fixture();
  const old = { get id() { throw Error('indexed patches must not traverse earlier messages'); } };
  const base = session(4, [old, message('a', 'agent', 'old')]);
  const edit = { id: 's1', baseRev: 4, rev: 6, session: { id: 's1', rev: 6 }, messageCount: 2,
    messageIndex: 1, messages: [], deltas: [{ id: 'a', textAppend: ' text' }] };
  const result = M.applySessionPatch(base, edit);
  assert.equal(result.messages[0], old);
  assert.equal(result.messages[1].text, 'old text');
  assert.equal(base.messages[1].text, 'old');
  for (const bad of [{ messageCount: 3 }, { messageIndex: 2 }, { messageIndex: '1' }, { rev: 4 },
    { session: { id: 'other', rev: 6 } }, { baseRev: 3 }, { deltas: [{ id: 'other' }] },
    { messages: [message('a', 'agent', 'bad')] }, { messageIds: ['x','a'] }, { deltas: [] }]) {
    assert.equal(M.applySessionPatch(base, { ...edit, ...bad }), null);
  }
});

test('a missed frame during an in-flight snapshot catches up even without another event', async () => {
  const f = fixture();
  f.M.watch('s1');
  const h = f.streams[0].handlers;
  const make = rev => session(rev, [message('a', 'agent', 'reply ' + rev)]);
  h.session({ session: make(1) });
  f.setServerCopy(make(3));
  h['session-patch'](patch(2, 3, ['a'], []));
  await Promise.resolve();
  f.setServerCopy(make(5));
  h['session-patch'](patch(4, 5, ['a'], []));
  await settle(); await settle();
  assert.equal(current(f).rev, 5);
  assert.deepEqual(f.gets, ['/api/sessions/s1', '/api/sessions/s1']);
});

test('a patch that does not start from the local revision triggers one whole-session fetch', async () => {
  const f = fixture();
  f.M.watch('s1');
  const h = f.streams[0].handlers;
  h.session({ session: session(5, [message('m1', 'user', 'q'), message('m2', 'agent', 'a')]) });

  f.setServerCopy(session(12, [message('m1', 'user', 'q'), message('m2', 'agent', 'a b c d')]));
  h['session-patch'](patch(9, 11, ['m1', 'm2'], [message('m2', 'agent', 'a b c')]));
  h['session-patch'](patch(11, 12, ['m1', 'm2'], [message('m2', 'agent', 'a b c d')]));
  assert.equal(current(f).rev, 5, 'a patch with a gap is never applied');
  await settle(); await settle();
  assert.deepEqual(f.gets, ['/api/sessions/s1'], 'the two gapped patches share one fetch');
  assert.equal(current(f).rev, 12);
  assert.equal(current(f).messages[1].text, 'a b c d');

  // Patching continues from the fetched copy.
  h['session-patch'](patch(12, 13, ['m1', 'm2'], [message('m2', 'agent', 'a b c d e')]));
  assert.equal(current(f).messages[1].text, 'a b c d e');
  assert.equal(f.gets.length, 1);
});

test('stale patches are dropped and a patch naming an unknown message is refused', async () => {
  const f = fixture();
  f.M.watch('s1');
  const h = f.streams[0].handlers;
  h.session({ session: session(20, [message('m1', 'user', 'q'), message('m2', 'agent', 'final')], { busy: false }) });

  // Older than what we hold: ignored without a fetch.
  h['session-patch'](patch(17, 18, ['m1', 'm2'], [message('m2', 'agent', 'old')]));
  await settle();
  assert.equal(current(f).messages[1].text, 'final');
  assert.equal(f.gets.length, 0);

  // Right base revision, but it lists a message we were never given.
  f.setServerCopy(session(21, [message('m1', 'user', 'q'), message('m2', 'agent', 'final'), message('m9', 'agent', 'x')]));
  assert.equal(f.M.applySessionPatch(current(f), patch(20, 21, ['m1', 'm2', 'm9'], [])), null);
  h['session-patch'](patch(20, 21, ['m1', 'm2', 'm9'], []));
  await settle(); await settle();
  assert.equal(f.gets.length, 1);
  assert.deepEqual(Array.from(current(f).messages, (m) => m.id), ['m1', 'm2', 'm9']);
});

test('a fetch that returns after the watch moved elsewhere is discarded', async () => {
  const f = fixture();
  f.M.watch('s1');
  const h = f.streams[0].handlers;
  h.session({ session: session(5, [message('m1', 'user', 'q')]) });
  f.setServerCopy(session(9, [message('m1', 'user', 'q'), message('m2', 'agent', 'late')]));
  h['session-patch'](patch(7, 8, ['m1', 'm2'], [message('m2', 'agent', 'late')]));
  f.M.unwatch();
  assert.equal(f.streams[0].closed, true);
  await settle(); await settle();
  assert.equal(current(f).rev, 5);
});

test('child patches keep original rows, coalesce gap recovery, and reject other owners', async () => {
  const f = fixture();
  f.M.watch('s1');
  const h = f.streams[0].handlers, parent = session(1, [], {groupLanes:{member:'lane'}});
  h.session({ session: parent });
  const child = (rev, extra = {}) => ({
    id:'kid', parentSessionId:'lane', rev, messages:[message('u','user','q'),message('a','agent','reply ' + rev)], ...extra,
  });
  const delta = (baseRev, rev, extra = {}) => {
    const head = child(rev, extra), {messages, ...rest} = head;
    return {type:'child-session-patch', id:head.id, baseRev, rev, session:rest, messageIds:['u','a'], messages:[messages[1]]};
  };
  h['child-session']({ session:child(4) });
  const unchanged = f.M.children.get('kid').messages[0];
  h['child-session-patch'](delta(4,6));
  assert.equal(f.M.children.get('kid').messages[0], unchanged);
  assert.equal(f.M.children.get('kid').messages[1].text, 'reply 6');
  h['child-session-patch'](delta(2,5));
  h['child-session-patch'](delta(8,9,{parentSessionId:'other'}));
  h['child-session-patch'](delta(8,9,{panelSideChatOf:'lane'}));
  h['child-session-patch']({...delta(8,9), id:'foreign'});
  assert.deepEqual(f.gets, []);
  f.setServerCopy(child(11));
  h['child-session-patch'](delta(8,10));
  h['child-session-patch'](delta(10,11));
  await settle();
  assert.deepEqual(f.gets, ['/api/sessions/kid']);
  assert.equal(f.M.children.get('kid').rev, 11);
  f.setServerCopy(child(14));
  h['child-session-patch'](delta(13,14));
  h['child-session']({session:child(15)});
  await settle();
  assert.equal(f.M.children.get('kid').rev, 15);
  f.setServerCopy(child(17));
  h['child-session-patch'](delta(16,17));
  f.setServerCopy(child(19));
  h['child-session-patch'](delta(18,19));
  await settle();
  assert.equal(f.M.children.get('kid').rev, 19, 'a newer gap arriving during a snapshot also converges');
  f.M.children.delete('kid');
  f.setServerCopy(child(20));
  h['child-session-patch'](delta(17,20));
  f.M.unwatch();
  await settle();
  assert.equal(f.M.children.has('kid'), false);
});
