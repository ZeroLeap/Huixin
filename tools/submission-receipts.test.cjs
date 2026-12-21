'use strict';
// Actual client model; memory HTTP/storage and synthetic Files only.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), {webcrypto} = require('node:crypto');
const child = require('node:child_process');
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) child[name] = () => { throw Error('SUBMISSION_RECEIPT_NO_PROCESS:' + name); };
globalThis.fetch = () => { throw Error('SUBMISSION_RECEIPT_NO_EXTERNAL_FETCH'); };
const source = fs.readFileSync(path.join(__dirname, '../v05/js/model.js'), 'utf8');
function fixture(post) {
  const calls = [], values = new Map(); let sequence = 0;
  const MH = {emit() {}, toast() {}, api: {post: async (route, body, options) => {
    calls.push({route, body: JSON.parse(JSON.stringify(body)), options}); return post(route, body, options);
  }, get: async () => ({}), qs: () => '', fileToBase64: async () => 'SYNTHETIC_BASE64'}};
  const storage = {getItem: key => values.get(key) || null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key)};
  vm.runInNewContext(source, {window: {MH, sessionStorage: storage, crypto: webcrypto}, TextEncoder,
    localStorage: storage, document: {addEventListener() {}}, setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {}});
  const M = MH.model; M.kick = () => {}; M.newRequestId = () => 'synthetic-request-' + (++sequence);
  M.sessions = [{id: 'owner-a', draft: 'SYNTHETIC_UNCONFIRMED_DRAFT', draftAttachments: [{id: 'a_1234567890abcdef'}], messages: []},
    {id: 'owner-b', draftAttachments: [], messages: []}];
  return {M, calls, values};
}
const body = {text: 'SYNTHETIC_UNCONFIRMED_DRAFT', attachments: ['a_1234567890abcdef'], engine: 'pi'};
const unknown = error => error.status === 0 && error.code === 'SUBMISSION_ACK_UNKNOWN';

for (const kind of ['send', 'workflow']) for (const wrong of ['empty', 'wrong-owner', 'empty-id']) {
  test(`${kind} rejects ${wrong} success JSON without clearing the draft or retiring its retry identity`, async () => {
    let valid = false;
    const good = kind === 'send' ? {task: {id: 'accepted-task', sessionId: 'owner-a', status: 'queued'}} : {id: 'accepted-workflow', sessionId: 'owner-a', status: 'running'};
    const invalid = wrong === 'empty' ? {} : kind === 'send'
      ? {task: {...good.task, ...(wrong === 'wrong-owner' ? {sessionId: 'owner-b'} : {id: ''})}}
      : {...good, ...(wrong === 'wrong-owner' ? {sessionId: 'owner-b'} : {id: ''})};
    const f = fixture(async () => valid ? good : invalid);
    const input = kind === 'send' ? body : {...body, sessionId: 'owner-a', goal: body.text, steps: [{engine: 'pi', text: body.text}], autoStart: true};
    const submit = () => kind === 'send' ? f.M.send('owner-a', input) : f.M.createWorkflow(input);
    await assert.rejects(submit(), unknown);
    assert.equal(f.M.session('owner-a').draft, 'SYNTHETIC_UNCONFIRMED_DRAFT');
    assert.deepEqual(f.M.session('owner-a').draftAttachments.map(file => file.id), ['a_1234567890abcdef']);
    assert.equal(f.M.tasks.length, 0); assert.equal(f.M.workflows.length, 0);
    const id = f.calls[0].body.clientRequestId; assert.ok(id);
    valid = true; await submit(); assert.equal(f.calls.length, 2); assert.equal(f.calls[1].body.clientRequestId, id);
    assert.deepEqual(f.M.session('owner-a').draftAttachments, []);
  });
}

test('a lost task receipt keeps the explicit identical retry on one accepted task', async () => {
  const accepted = new Map(); let lost = true;
  const f = fixture(async (_route, input) => {
    if (!accepted.has(input.clientRequestId)) accepted.set(input.clientRequestId, {id: 'accepted-once', sessionId: 'owner-a', status: 'queued'});
    if (lost) throw Object.assign(Error('SYNTHETIC_LOST_RECEIPT'), {status: 0});
    return {task: accepted.get(input.clientRequestId)};
  });
  await assert.rejects(f.M.send('owner-a', body)); assert.equal(accepted.size, 1); assert.equal(f.calls.length, 1);
  assert.equal(f.M.session('owner-a').draftAttachments.length, 1);
  lost = false; await f.M.send('owner-a', body);
  assert.equal(accepted.size, 1); assert.equal(f.M.tasks.length, 1); assert.equal(f.calls[1].body.clientRequestId, f.calls[0].body.clientRequestId);
});

test('an explicit retry of the same File and owner reuses its upload ID while another owner stays separate', async () => {
  let lost = true;
  const f = fixture(async () => {if (lost) throw Object.assign(Error('SYNTHETIC_UPLOAD_RECEIPT_LOST'), {status: 0}); return {id: 'a_1234567890abcdef', kind: 'image'};});
  // FileReader itself is covered by the actual api/composer eight-image journey.
  const file = {name: 'synthetic.png', type: 'image/png', size: 68};
  await assert.rejects(f.M.upload('owner-a', file));
  const firstId = f.calls[0].body.clientRequestId;
  assert.equal(typeof firstId, 'string'); assert.ok(firstId);
  lost = false; await f.M.upload('owner-a', file);
  assert.equal(f.calls[1].body.clientRequestId, firstId);
  await f.M.upload('owner-b', file);
  assert.notEqual(f.calls[2].body.clientRequestId, firstId);
});

for (const kind of ['send', 'workflow']) test(`${kind} forwards the user's cancellation signal to the HTTP wait`, async () => {
  const controller = new AbortController();
  const f = fixture(async () => kind === 'send' ? {task: {id: 'accepted', sessionId: 'owner-a', status: 'queued'}}
    : {id: 'accepted-workflow', sessionId: 'owner-a', status: 'running'});
  if (kind === 'send') await f.M.send('owner-a', body, {signal: controller.signal});
  else await f.M.createWorkflow({...body, sessionId: 'owner-a'}, {signal: controller.signal});
  assert.equal(f.calls[0].options?.signal, controller.signal);
});
