'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const model = fs.readFileSync(path.join(__dirname, '../v05/js/model.js'), 'utf8');

function setup(n) {
  const local = Array.from({ length: n + 1 }, (_, i) => ({
    id: 'id' + i, project: 'temp', rev: 1, title: 'chat ' + i, busy: true, engine: 'codex',
    messages: [{ role: 'agent', id: 'a', status: 'streaming', text: 'p'.repeat(1024 * 1024) }]
  }));
  const events = [], reads = [], streams = [];
  const gates = {};
  let bytes = 0;
  const MH = { emit(name) { events.push(name); }, api: {
    stream(route, handlers) { streams.push(handlers); return () => {}; },
    qs: params => '?' + new URLSearchParams(params),
    async get(url) {
      if (url.startsWith('/api/sessions?')) {
        const sessions = local.map(({ id, rev, parentSessionId }) => ({ id, rev, parentSessionId, light: true }));
        const summaries = local.map(({ messages, ...row }) => ({
          ...row, _summary: true, messages: [], _messageCount: messages.length, _hasDraft: false,
          _lastAgent: { role: 'agent', status: messages[0].status, id: 'a', text: '' },
          _pending: { approvals: messages[0].approvals?.length || 0, inputs: 0, interactions: 0 }
        }));
        if (gates.list) await gates.list;
        return { sessions, summaries };
      }
      const id = url.split('/').at(-1);
      const fresh = local.find(s => s.id === id);
      reads.push(id);
      if (gates[id]) await gates[id];
      const json = JSON.stringify(fresh);
      bytes += Buffer.byteLength(json);
      return JSON.parse(json);
    }
  }};
  vm.runInNewContext(model, { window: { MH }, document: { addEventListener() {} },
    localStorage: { getItem() { return null; } }, sessionStorage: { getItem() { return null; } },
    setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {}, console });
  const M = MH.model;
  M.kick = () => {};
  return { M, local, reads, events, streams, gates, bytes: () => bytes,
    async mount() {
      for (const item of local) M.upsertSession(structuredClone(item));
      M.watch(local[0].id);
      await M.refreshSessions();
      events.length = 0;
    } };
}

for (const count of [0, 1, 4]) test('polling previously opened streaming histories: ' + count + ' background', async t => {
  const f = setup(count);
  await f.mount();
  const start = performance.now();
  for (let tick = 0; tick < 6; tick++) {
    for (const s of f.local.slice(1)) {
      s.rev++;
      // The relay bumps both fields on every text delta. Activity stays unchanged.
      s.updatedAt = new Date(1700000000000 + tick * 2000).toISOString();
      s.messages[0].text += 'x';
    }
    await f.M.refreshSessions();
  }
  const redraws = f.events.filter(e => e === 'sessions').length;
  t.diagnostic(`full reads=${f.reads.length} history bytes=${f.bytes()} global events=${redraws} synthetic poll ms=${(performance.now() - start).toFixed(1)}`);
  assert.deepEqual(f.reads, []);
  assert.equal(redraws, count ? 1 : 0);
  if (count) {
    const b = f.M.session('id1');
    assert.equal(b._summary, undefined, 'background polling must never downgrade a hydrated session back to summary-only');
    assert.equal(b._staleBody, true);
    assert.equal(b.messages.length, 1, 'cached messages remain available for 0ms switch-back');
    assert.equal(b.rev, 7);
    assert.equal(b.updatedAt, f.local[1].updatedAt);
    const opened = await f.M.hydrateSession(b.id);
    assert.equal(opened._staleBody, undefined);
    assert.equal(opened.messages[0].text, f.local[1].messages[0].text);
    assert.deepEqual(f.reads, [b.id]);
  }
});

test('selected thread, visible group lane, pending approvals and unsaved drafts keep full content', async () => {
  const f = setup(4);
  f.local[1].parentSessionId = 'id0';
  f.local[3].draft = 'preserve';
  await f.mount();
  f.local[2].messages[0].approvals = [{ id: 'ask', status: 'pending' }];
  for (const s of f.local) s.rev++;
  await f.M.refreshSessions();
  assert.deepEqual(f.reads.sort(), ['id0', 'id1', 'id2', 'id3']);
  assert.ok(f.events.includes('approval:new'));
  assert.equal(f.M.session('id3').draft, 'preserve');
  f.local[4].messages[0].approvals = [{ id: 'later', status: 'pending' }];
  f.local[4].rev++;
  await f.M.refreshSessions();
  assert.equal(f.reads.at(-1), 'id4');
  assert.equal(f.events.filter(e => e === 'approval:new').length, 2);
});

test('background title and completion still refresh shell even while only holding metadata', async () => {
  const f = setup(1);
  await f.mount();
  const s = f.local[1];
  s.rev++;
  await f.M.refreshSessions();
  f.events.length = 0;
  s.title = 'changed'; s.rev++;
  await f.M.refreshSessions();
  s.busy = false; s.messages[0].status = 'completed'; s.rev++;
  await f.M.refreshSessions();
  assert.equal(f.M.session(s.id).title, 'changed');
  assert.equal(f.M.lastAgent(f.M.session(s.id)).status, 'completed');
  assert.equal(f.events.filter(e => e === 'sessions').length, 2);
});

test('a foreground SSE frame overtaking an older directory poll does not fetch or repaint the whole shell', async () => {
  const f = setup(0);
  await f.mount();
  let release;
  f.gates.list = new Promise(resolve => { release = resolve; });
  const polling = f.M.refreshSessions();
  f.streams[0].session({ session: { ...f.local[0], rev: 2, messages: [{ id: 'a', text: 'new' }] } });
  release();
  await polling;
  assert.equal(f.M.session('id0').messages[0].text, 'new');
  assert.deepEqual(f.events, ['session']);
  assert.deepEqual(f.reads, []);
});

test('switching to a background session mid-poll preserves its full SSE base', async () => {
  const f = setup(2);
  await f.mount();
  f.local[1].rev++;
  f.local[2].rev++;
  f.local[2].messages[0].approvals = [{ id: 'ask', status: 'pending' }];
  let release;
  f.gates.id2 = new Promise(resolve => { release = resolve; });
  const polling = f.M.refreshSessions();
  await new Promise(setImmediate);
  f.M.watch('id1');
  release();
  await polling;
  assert.equal(f.M.session('id1')._summary, undefined);
  f.streams[1]['session-patch']({ id: 'id1', rev: 2, baseRev: 1,
    session: { id: 'id1', rev: 2, busy: true }, messageIds: ['a'], messages: [],
    deltas: [{ id: 'a', textAppend: ' received' }] });
  assert.equal(f.M.session('id1').messages[0].text.endsWith(' received'), true);
  assert.deepEqual(f.reads, ['id2']);
});

test('returning to a background streaming group session never downgrades parent or child lane to summary-only and refreshes cleanly', async () => {
  const f = setup(2);
  f.local[2].parentSessionId = 'id1';
  f.local[1].groupLanes = { ag: 'id2' };
  f.local[2].groupLane = { parentSessionId: 'id1', memberId: 'ag' };
  await f.mount();
  // While watching id0, id1 and its child lane id2 stream in the background.
  for (let tick = 0; tick < 3; tick++) {
    f.local[1].rev++;
    f.local[1].messages[0].text += '+p' + tick;
    f.local[2].rev++;
    f.local[2].messages[0].text += '+c' + tick;
    await f.M.refreshSessions();
  }
  assert.deepEqual(f.reads, [], 'zero background full downloads for streaming group parent and lane');
  const p = f.M.session('id1'), c = f.M.children.get('id2');
  assert.equal(p._summary, undefined);
  assert.equal(p._staleBody, true);
  assert.equal(p.messages.length, 1);
  assert.equal(p.groupLanes.ag, 'id2');
  assert.equal(c._summary, undefined);
  assert.equal(c._staleBody, true);
  assert.equal(c.messages.length, 1);
  // Switch back to id1: opens SSE without stale knownRev and refreshes both parent and stale child lane.
  f.M.watch('id1');
  f.streams.at(-1).session({ session: structuredClone(f.local[1]) });
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.equal(f.M.session('id1')._staleBody, undefined);
  assert.equal(f.M.session('id1').messages[0].text, f.local[1].messages[0].text);
  assert.equal(f.M.children.get('id2')._staleBody, undefined);
  assert.equal(f.M.children.get('id2').messages[0].text, f.local[2].messages[0].text);
});
