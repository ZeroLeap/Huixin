'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const model = fs.readFileSync(path.join(__dirname, '../v05/js/model.js'), 'utf8');

function session(id, parentSessionId, history = 0) {
  const messages = Array.from({ length: history }, (_, i) =>
    ({ id: id + '-' + i, role: 'agent', status: 'completed', text: 'past' }));
  messages.push({ id: id + '-live', role: 'agent', status: 'streaming', text: '' });
  return { id, parentSessionId, rev: 1, busy: true, stopState: null, messages };
}

// Drive the actual watch callbacks. No browser, sockets, real timers or backend.
function fixture(history = 0) {
  const streams = [], events = [], reads = [], deferred = new Set(), frames = new Map();
  let typing = true, nextFrame = 0, polls = 0;
  const noop = () => {};
  const MH = {
    emit(name, value) { events.push({ name, value }); },
    typingActive: () => typing,
    afterTyping(fn) { if (typing) deferred.add(fn); else fn(); },
    api: {
      stream(_url, handlers) { streams.push(handlers); return noop; },
      async get(url) { reads.push(url); throw new Error('unexpected fetch: ' + url); },
    },
  };
  vm.runInNewContext(model, {
    window: { MH }, document: { hidden: false, addEventListener: noop },
    localStorage: { getItem: () => null }, sessionStorage: { getItem: () => null },
    requestAnimationFrame(fn) { frames.set(++nextFrame, fn); return nextFrame; },
    cancelAnimationFrame(id) { frames.delete(id); },
    setTimeout: noop, clearTimeout: noop, setInterval: noop, clearInterval: noop, console,
  });
  const M = MH.model;
  M.refreshTasks = async () => { polls++; };
  M.refreshSessions = M.refreshWorkflows = async () => {};
  M.sessions = [session('root', null, history), session('other')];
  M.children.set('kid', session('kid', 'root', history));
  M.watch('root');

  function edit(id, delta = { textAppend: 'x' }, changes = {}, handlers = streams.at(-1)) {
    const { messages, ...base } = M.session(id);
    const rev = base.rev + 1;
    const type = base.parentSessionId ? 'child-session-patch' : 'session-patch';
    handlers[type]({
      type, id, baseRev: base.rev, rev, session: { ...base, ...changes, rev },
      messageIndex: messages.length - 1, messageCount: messages.length, messages: [],
      deltas: [{ id: messages.at(-1).id, ...delta }],
    });
  }
  function finishTyping() {
    typing = false;
    for (const fn of deferred) fn();
    deferred.clear();
    for (const fn of frames.values()) fn();
    frames.clear();
  }
  return { M, streams, reads, edit, finishTyping, events, polls: () => polls, stopKeys() { typing = false; },
    emitted: name => events.filter(e => e.name === name).map(e => e.value) };
}

test('interleaved indexed parent and child updates reuse live rows and the child index during typing', t => {
  const f = fixture(10_000), { M } = f;
  for (let i = 0; i < 1000; i++) M.children.set('bg' + i, session('bg' + i, 'other'));
  const initial = M.session('root').messages[0];
  M.pendingApprovals(M.session('root'));
  M.pendingApprovals(M.session('kid'));
  M.childrenOf('root');
  let liveChecks = 0, childScans = 0;
  const isLive = M.isLiveMessage, values = M.children.values.bind(M.children);
  M.isLiveMessage = m => { liveChecks++; return isLive(m); };
  M.children.values = () => { childScans++; return values(); };
  const start = performance.now();
  for (let i = 0; i < 50; i++) {
    f.edit('kid');
    f.edit('root');
    assert.equal(M.childrenOf('root')[0], M.session('kid'));
  }
  t.diagnostic(JSON.stringify({ frames: 100, liveChecks, childScans, ms: +(performance.now() - start).toFixed(2) }));
  assert.equal(M.session('root').messages[0], initial);
  for (const id of ['root', 'kid']) {
    assert.equal(M.session(id).rev, 51);
    assert.equal(M.session(id).messages.at(-1).text, 'x'.repeat(50));
  }
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.events, []);
  f.finishTyping();
  assert.deepEqual(f.emitted('session'), [M.session('root')]);
  assert.ok(liveChecks < 10_000, 'even a single full history scan is unnecessary after warmup');
  assert.equal(childScans, 0, 'unchanged parent and step must not rebuild every child bucket');
});

test('the first patch after keys stop shares the pending paint until afterTyping is drained', () => {
  const f = fixture();
  f.edit('root');
  f.stopKeys();
  f.edit('root');
  f.finishTyping();
  assert.deepEqual(f.emitted('session').map(s => s.rev), [3]);
});

test('indexed status changes keep approval and stop notifications immediate and deduplicate each request', () => {
  const f = fixture(100), { M } = f;
  f.edit('kid');
  const pending = { id: 'ask', status: 'pending' };
  f.edit('kid', { fields: { approvals: [pending] } });
  assert.equal(f.emitted('session').length, 1);
  assert.equal(M.pendingApprovals(M.session('kid'))[0].approval.id, 'ask');
  f.edit('kid');
  assert.equal(f.emitted('approval:new').length, 1);
  assert.equal(f.emitted('session').length, 1, 'unchanged pending request does not force another paint');
  f.edit('kid', { fields: { status: 'completed' } });
  assert.equal(M.pendingApprovals(M.session('kid')).length, 0);
  f.edit('kid', { fields: { status: 'streaming', approvals: [{ ...pending, id: 'another' }] } });
  assert.deepEqual(f.emitted('approval:new').map(e => e.approval.id), ['ask', 'another']);
  f.edit('root', { fields: { status: 'stopping' } }, { stopState: 'stopping' });
  assert.equal(f.emitted('session').at(-1).stopState, 'stopping');
  assert.deepEqual(f.emitted('session:urgent').map(s => s.id), ['kid', 'kid', 'kid', 'root']);
  f.finishTyping();
  assert.equal(f.emitted('approval:new').length, 2);
});

test('only blocking requests interrupt typing and resolving one of two pending cards repaints immediately', () => {
  const f = fixture(100);
  const pending = { status: 'pending', id: 'input' };
  f.edit('kid', { fields: { userInputs: [{ ...pending, isBlocking: false }] } });
  assert.equal(f.emitted('session:urgent').length, 0);
  f.edit('kid', { fields: { userInputs: [pending], interactionRequests: [{ id: 'second', status: 'pending' }] } });
  f.edit('kid');
  f.edit('kid', { fields: { userInputs: [] } });
  f.edit('kid', { fields: { interactionRequests: [] } });
  assert.deepEqual(f.emitted('session:urgent').map(s => s.rev), [3, 5, 6]);
});

test('child reordering and reparenting invalidate membership, and an old watch cannot repaint a new thread', () => {
  const f = fixture(), { M } = f;
  M.children.set('peer', { ...session('peer', 'root'), stepIndex: 1 });
  const ids = parent => Array.from(M.childrenOf(parent), s => s.id);
  assert.deepEqual(ids('root'), ['peer', 'kid']);
  f.edit('kid', { textAppend: 'first' }, { stepIndex: 0 });
  assert.deepEqual(ids('root'), ['kid', 'peer']);
  M.upsertSession({ ...M.session('peer'), rev: 2, parentSessionId: 'other' });
  assert.deepEqual(ids('root'), ['kid']);
  assert.deepEqual(ids('other'), ['peer']);
  f.edit('root');
  M.watch('other');
  f.edit('kid', { textAppend: 'stale' }, {}, f.streams[0]);
  f.edit('other');
  f.finishTyping();
  assert.equal(M.session('kid').messages.at(-1).text, 'first');
  assert.deepEqual(f.emitted('session').map(s => s.id), ['other']);
});

test('ordinary child arrivals and busy changes update the model while typing but share one later directory refresh and poll', async t => {
  const f = fixture();
  for (let i = 0; i < 8; i++) {
    const id = 'new' + i;
    f.streams[0]['child-session']({ session: session(id, 'root') });
    f.edit(id, { fields: { status: 'completed' } }, { busy: false });
    assert.equal(f.M.session(id).busy, false);
  }
  assert.equal(f.M.childrenOf('root').length, 9);
  t.diagnostic(JSON.stringify({ directoryEventsWhileTyping: f.emitted('sessions').length, pollsWhileTyping: f.polls() }));
  assert.equal(f.emitted('sessions').length, 0);
  assert.equal(f.polls(), 0);
  f.finishTyping();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.emitted('sessions').length, 1);
  assert.equal(f.polls(), 1);
});

test('explicit task refresh is not postponed by typing', async () => {
  const f = fixture();
  f.streams[0]['child-session']({ session: session('new', 'root') });
  await f.M.kick();
  f.finishTyping();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.polls(), 1);
});

test('a queued task starting while typing still refreshes the target for steering before typing ends', async () => {
  for (const id of ['root', 'kid']) {
    const f = fixture(), { M } = f;
    M.connections = [{ id: 'codex', capabilities: { canSteer: true } }];
    M.tasks = [{ id: 'q', sessionId: id, status: 'queued' }];
    M.session(id).busy = false;
    M.refreshTasks = async () => { M.tasks = [{ ...M.tasks[0], status: 'running' }]; };
    f.edit(id, { fields: { engine: 'codex', taskId: 'q', turnId: 'turn' } }, { busy: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(M.activeMessageTarget(M.session(id), null, 'codex')?.turnId, 'turn');
    assert.equal(f.emitted('sessions').length, 0);
  }
});
