'use strict';
// Real frontend model, synthetic transport: the polled session list asks for
// ids and revisions, keeps what it already holds, fetches the few sessions it
// does not, and still works against a backend that only knows the full list.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture(server) {
  const calls = [], events = [], streams = [];
  const copy = (value) => JSON.parse(JSON.stringify(value));
  const fail = (status) => Object.assign(new Error('status ' + status), { status });
  const MH = { emit(evt) { events.push(evt); }, api: {
    get: async (route) => {
      calls.push(route);
      if (server.offline) throw fail(0);
      if (route.startsWith('/api/sessions?')) {
        const light = new URLSearchParams(route.split('?')[1]).get('light') === '1';
        if (light && server.light !== false) {
          return { sessions: server.sessions.map((s) => ({ id: s.id, light: true, rev: s.rev, updatedAt: s.updatedAt, parentSessionId: s.parentSessionId || null })) };
        }
        return { sessions: copy(server.sessions) };
      }
      const one = route.match(/^\/api\/sessions\/([^/?]+)$/);
      if (one) {
        const found = (server.byId || server.sessions).find((s) => s.id === decodeURIComponent(one[1]));
        if (!found) throw fail(404);
        return copy(found);
      }
      throw fail(500);
    },
    post: async () => { throw new Error('polling must not write'); },
    patch: async (route) => {
      assert.equal(route, '/api/sessions/a?compact=1');
      return copy(server.receipt);
    },
    enc: encodeURIComponent,
    qs: (values) => '?' + new URLSearchParams(Object.entries(values || {}).filter(([, value]) => value != null)).toString(),
    stream: (_route, handlers) => { streams.push(handlers); return () => {}; },
  } };
  const noop = () => {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../v05/js/model.js'), 'utf8'), {
    window: { MH }, document: { hidden: false, addEventListener: noop }, localStorage: { getItem: () => null },
    sessionStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    setTimeout: noop, clearTimeout: noop, setInterval: noop, clearInterval: noop, console });
  return { M: MH.model, calls, events, streams, since(mark) { return calls.slice(mark); } };
}

const session = (id, rev, extra) => Object.assign({ id, rev, title: id + '@' + rev, updatedAt: '2026-01-01T00:00:0' + (rev % 10) + '.000Z', createdAt: '2026-01-01T00:00:00.000Z', messages: [{ id: 'm', role: 'user', text: 'body of ' + id }] }, extra || {});
const ids = (list) => Array.from(list, (s) => s.id).sort();
const LIGHT = '/api/sessions?includeChildren=1&light=1&summary=local';
const FULL = '/api/sessions?includeChildren=1';

test('a compact receipt arriving before suspended body frames cannot advance past missing text', async () => {
  const server = { sessions: [session('a', 1)], receipt: { id: 'a', rev: 3, compact: true, unread: false } };
  const f = fixture(server);
  await f.M.refreshSessions();
  f.M.watch('a');
  const h = f.streams[0];
  await f.M.patchSession('a', { unread: false }, { compact: true });
  h['session-patch']({ id: 'a', baseRev: 1, rev: 2, session: { id: 'a', rev: 2 },
    messageIds: ['m'], messages: [], deltas: [{ id: 'm', textAppend: ' from stream' }] });
  assert.equal(f.M.session('a').messages[0].text, 'body of a from stream');
  server.sessions = [session('a', 3, { messages: [{ id: 'm', text: 'body of a from stream' }], unread: false })];
  await f.M.refreshSessions();
  assert.equal(f.M.session('a').rev, 3);
  assert.equal(f.M.session('a').unread, false);
});

test('an adjacent compact receipt retains the fast path and a late receipt cannot revert newer metadata', async () => {
  const server = { sessions: [session('a', 1)], receipt: { id: 'a', rev: 2, compact: true, draft: 'saved' } };
  const f = fixture(server);
  await f.M.refreshSessions();
  f.M.watch('a');
  const original = f.M.session('a'), mark = f.calls.length;
  await f.M.patchSession('a', { draft: 'saved' }, { compact: true });
  assert.equal(f.M.session('a'), original);
  assert.equal(original.rev, 2);
  f.streams[0]['session-patch']({ id: 'a', baseRev: 2, rev: 3, session: { id: 'a', rev: 3, draft: 'newer' },
    messageIds: ['m'], messages: [], deltas: [{ id: 'm', textAppend: '!' }] });
  await f.M.patchSession('a', { draft: 'saved' }, { compact: true });
  assert.equal(f.M.session('a').draft, 'newer');
  assert.equal(f.M.session('a').messages[0].text, 'body of a!');
  assert.deepEqual(f.since(mark), []);
});

test('a foreground poll overtakes a suspended stream without replaying old frames into the UI', async () => {
  const initial = session('a', 1);
  const server = { sessions: [initial] }, f = fixture(server);
  await f.M.refreshSessions();
  f.M.watch('a');
  const h = f.streams[0];
  h.onOpen();
  f.events.length = 0;
  // Streaming can advance rev without changing the timestamp.
  server.sessions = [session('a', 501, { updatedAt: initial.updatedAt, messages: [{ id: 'm', role: 'agent', text: 'caught up' }] })];
  await f.M.refreshSessions();
  const polledRev = f.M.session('a').rev, mark = f.calls.length;
  const append = (rev, textAppend) => h['session-patch']({
    id: 'a', baseRev: rev - 1, rev, session: { id: 'a', rev, updatedAt: initial.updatedAt },
    messageIds: ['m'], messages: [], deltas: [{ id: 'm', textAppend }]
  });
  h['session-unchanged']({ id: 'a', rev: 1 });
  h.session({ session: initial });
  for (let rev = 2; rev <= 501; rev++) append(rev, 'x');
  assert.equal(f.events.filter(e => e === 'session').length, 1);
  assert.equal(polledRev, 501);
  assert.equal(f.M.session('a').messages[0].text, 'caught up');
  append(502, '!');
  assert.equal(f.M.session('a').messages[0].text, 'caught up!');
  await new Promise(setImmediate);
  assert.deepEqual(f.since(mark), []);
});

test('polling keeps held sessions, fetches only the changed ones, and drops deleted ones', async () => {
  const server = { sessions: [session('a', 1), session('b', 4), session('kid', 2, { parentSessionId: 'a' })] };
  const f = fixture(server);

  // Three sessions it does not hold: fetched one by one.
  await f.M.refreshSessions();
  assert.deepEqual(Array.from(f.calls).sort(), [LIGHT, '/api/sessions/a', '/api/sessions/b', '/api/sessions/kid'].sort());
  assert.deepEqual(ids(f.M.sessions), ['a', 'b']);
  assert.deepEqual(Array.from(f.M.children.keys()), ['kid']);
  const heldA = f.M.sessions.find((s) => s.id === 'a'), heldKid = f.M.children.get('kid');

  // Nothing changed: one small request, same objects.
  let mark = f.calls.length;
  await f.M.refreshSessions();
  assert.deepEqual(f.since(mark), [LIGHT]);
  assert.equal(f.M.sessions.find((s) => s.id === 'a'), heldA);

  // b changes and c appears.
  server.sessions[1] = session('b', 5);
  server.sessions.push(session('c', 1));
  mark = f.calls.length;
  await f.M.refreshSessions();
  assert.deepEqual(f.since(mark).sort(), [LIGHT, '/api/sessions/b', '/api/sessions/c'].sort());
  assert.deepEqual(ids(f.M.sessions), ['a', 'b', 'c']);
  assert.equal(f.M.sessions.find((s) => s.id === 'b').rev, 5);
  assert.equal(f.M.sessions.find((s) => s.id === 'b').title, 'b@5');
  assert.equal(f.M.sessions.find((s) => s.id === 'a'), heldA, 'an unchanged session keeps its object');
  assert.equal(f.M.children.get('kid'), heldKid);

  // a and its child are deleted on the server.
  server.sessions = server.sessions.filter((s) => s.id !== 'a' && s.id !== 'kid');
  mark = f.calls.length;
  await f.M.refreshSessions();
  assert.deepEqual(f.since(mark), [LIGHT]);
  assert.deepEqual(ids(f.M.sessions), ['b', 'c']);
  assert.equal(f.M.children.size, 0);
  assert.equal(f.calls.includes(FULL), false, 'the whole list is never downloaded');
});

test('an older light-only backend hydrates unknown sessions individually without a giant full-list fallback', async () => {
  const server = { sessions: Array.from({ length: 9 }, (_, i) => session('s' + i, 1)) };
  const f = fixture(server);
  await f.M.refreshSessions();
  assert.deepEqual(Array.from(f.calls), [LIGHT, ...server.sessions.map(s => '/api/sessions/' + s.id)]);
  assert.equal(f.M.sessions.length, 9);
  await f.M.refreshSessions();
  assert.deepEqual(f.since(10), [LIGHT]);
  assert.equal(f.calls.includes(FULL), false);
});

test('a session deleted between the list and its fetch is treated as gone, not as a failed poll', async () => {
  const server = { sessions: [session('a', 1), session('b', 1)] };
  server.byId = [server.sessions[0]];
  const f = fixture(server);
  await f.M.refreshSessions();
  assert.deepEqual(ids(f.M.sessions), ['a']);
});

test('a backend that ignores light=1 and returns full sessions keeps working', async () => {
  const server = { light: false, sessions: [session('a', 1), session('b', 2)] };
  const f = fixture(server);
  await f.M.refreshSessions();
  assert.deepEqual(Array.from(f.calls), [LIGHT]);
  assert.deepEqual(ids(f.M.sessions), ['a', 'b']);
  assert.equal(f.M.sessions[0].messages.length, 1);
});

test('a failed poll is reported to the caller and leaves the held list alone', async () => {
  const server = { sessions: [session('a', 1)] };
  const f = fixture(server);
  await f.M.refreshSessions();
  server.offline = true;
  await assert.rejects(() => f.M.refreshSessions(), (error) => error.status === 0);
  assert.deepEqual(ids(f.M.sessions), ['a']);
  // Back online with a newer revision: the next poll picks it up.
  server.offline = false; server.sessions = [session('a', 2)];
  await f.M.refreshSessions();
  assert.equal(f.M.sessions[0].rev, 2);
});

test('unchanged polling skips redundant sessions emit storms until a revision actually changes', async () => {
  const server = { sessions: [session('a', 1), session('b', 2)] };
  const f = fixture(server);
  await f.M.refreshSessions();
  assert.equal(f.events.filter((e) => e === 'sessions').length, 1);
  await f.M.refreshSessions();
  await f.M.refreshSessions();
  assert.equal(f.events.filter((e) => e === 'sessions').length, 1, 'identical polls must not re-emit sessions');
  server.sessions = [session('a', 1), session('b', 3)];
  await f.M.refreshSessions();
  assert.equal(f.events.filter((e) => e === 'sessions').length, 2, 'changed revision emits sessions');
});
