'use strict';
// In-memory actual client model only; no browser profile, network or account.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), {webcrypto} = require('node:crypto');
const source = fs.readFileSync(path.join(__dirname, '../v05/js/model.js'), 'utf8');
const tick = () => new Promise(setImmediate);
function fixture(post) {
  const calls = [], records = new Map(), events = []; let seq = 0;
  const storage = {getItem: k => records.get(k) || null, setItem: (k,v) => records.set(k,v), removeItem: k => records.delete(k)};
  const MH = {emit: e => events.push(e), toast() {}, api: {get: async () => ({}), qs: () => '', post: async (route, body) => { calls.push({route, body: JSON.parse(JSON.stringify(body))}); return post(body); }}};
  vm.runInNewContext(source, {window: {MH, sessionStorage: storage, crypto: webcrypto}, TextEncoder, localStorage: storage,
    document: {addEventListener() {}}, setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {}});
  const M = MH.model; M.kick = () => {}; M.newRequestId = () => 'synthetic-immediate-' + (++seq);
  const session = {id: 'owner', messages: [{id: 'old-user', role: 'user', text: 'earlier request'}, {id: 'old-agent', role: 'agent', text: 'earlier answer'}],
    draft: 'New request', draftAttachments: [{id: 'file-a', name: 'a.txt', kind: 'file'}]}; M.sessions = [session];
  return {M, session, calls, records, events};
}
const input = {text: 'New request', engine: 'codex', attachments: ['file-a']};

test('clicking send produces a normal user message synchronously before any request or receipt', async () => {
  let finish; const f = fixture(() => new Promise(resolve => {finish = resolve;}));
  const pending = f.M.send('owner', input);
  const immediate = f.M.threadMessages(f.session);
  assert.equal(immediate.length, 3); assert.equal(immediate.at(-1).role, 'user'); assert.equal(immediate.at(-1).text, 'New request');
  assert.equal(f.calls.length, 0); assert.equal(f.session.draftAttachments.length, 1);
  for (let i = 0; !finish && i < 50; i++) await tick(); assert.ok(finish);
  finish({task: {id: 'accepted', sessionId: 'owner', status: 'queued', input: {...input, clientRequestId: f.calls[0].body.clientRequestId}}}); await pending;
  const queued = f.M.threadMessages(f.session); assert.equal(queued.length, 3); assert.equal(queued.at(-1).role, 'user');
  f.session.messages.push({id: 'real-user', role: 'user', text: 'New request'}, {id: 'real-agent', role: 'agent', taskId: 'accepted', status: 'streaming'});
  assert.equal(f.M.threadMessages(f.session).filter(m => m.role === 'user' && m.text === 'New request').length, 1);
});

test('definite failure removes the optimistic message and retains the original draft and files', async () => {
  const f = fixture(() => {throw Object.assign(Error('Synthetic rejection'), {status: 400});});
  await assert.rejects(f.M.send('owner', input));
  assert.equal(f.M.threadMessages(f.session).length, 2); assert.equal(f.session.draft, 'New request'); assert.equal(f.session.draftAttachments.length, 1);
});

test('a lost receipt preserves one uncertain bubble and an explicit retry reuses its original request ID', async () => {
  let lost = true; const f = fixture(body => {
    if (lost) throw Object.assign(Error('Synthetic receipt lost'), {status: 0});
    return {task: {id: 'accepted-once', sessionId: 'owner', status: 'queued', input: {...input, clientRequestId: body.clientRequestId}}};
  });
  await assert.rejects(f.M.send('owner', input));
  assert.equal(f.M.threadMessages(f.session).filter(m => m.text === 'New request').length, 1);
  const id = f.calls[0].body.clientRequestId; assert.equal([...f.records.values()].join('').includes('New request'), false);
  lost = false; await f.M.send('owner', input);
  assert.equal(f.calls[1].body.clientRequestId, id); assert.equal(f.M.threadMessages(f.session).filter(m => m.text === 'New request').length, 1);
});

test('accepted queued messages remain ordinary user bubbles beside existing history and disappear when cancelled', () => {
  const f = fixture(() => ({})); f.M.tasks = [{id: 'queued', sessionId: 'owner', status: 'queued', input}];
  assert.equal(f.M.threadMessages(f.session).at(-1).text, 'New request'); assert.equal(f.M.threadMessages(f.session).at(-1).role, 'user');
  f.M.tasks[0].status = 'cancelled'; assert.equal(f.M.threadMessages(f.session).length, 2);
});

test('a canonical server user task identity replaces the accepted bubble before any agent appears', () => {
  const f = fixture(() => ({})); f.M.tasks = [{id: 'queued', sessionId: 'owner', status: 'queued', input}];
  f.session.messages.push({id: 'server-user', role: 'user', taskId: 'queued', text: 'New request'});
  assert.equal(f.M.threadMessages(f.session).filter(m => m.text === 'New request').length, 1);
});

test('an exact canonical request ID deduplicates SSE before the HTTP receipt and remains single after acceptance', async () => {
  let finish; const f = fixture(() => new Promise(resolve => {finish = resolve;})), pending = f.M.send('owner', input);
  for (let i = 0; !finish && i < 50; i++) await tick(); assert.ok(finish);
  const requestId = f.calls[0].body.clientRequestId;
  f.session.messages.push({id: 'early-server-user', role: 'user', clientRequestId: requestId, text: 'New request'});
  assert.equal(f.M.threadMessages(f.session).filter(m => m.text === 'New request').length, 1);
  finish({task: {id: 'accepted', sessionId: 'owner', status: 'queued', input: {...input, clientRequestId: requestId}}}); await pending;
  assert.equal(f.M.threadMessages(f.session).filter(m => m.text === 'New request').length, 1);
});

test('steering uses its own real request identity for immediate preview and canonical acceptance', async () => {
  let finish; const f = fixture(() => new Promise(resolve => {finish = resolve;}));
  f.session.messages.at(-1).turnId = 'live-turn';
  const pending = f.M.steer('owner', 'New guidance', 'live-turn');
  assert.equal(f.M.threadMessages(f.session).at(-1).text, 'New guidance');
  for (let i = 0; !finish && i < 50; i++) await tick(); assert.ok(finish);
  const requestId = f.calls[0].body.clientRequestId;
  finish({message: {id: 'canonical-steer', role: 'user', text: 'New guidance', steer: true, steerRequestId: requestId, expectedTurnId: 'live-turn'}, delivery: {state: 'accepted'}});
  await pending; assert.equal(f.M.threadMessages(f.session).filter(m => m.text === 'New guidance').length, 1);
});
