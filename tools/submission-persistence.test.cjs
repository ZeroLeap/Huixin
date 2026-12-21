'use strict';

// Offline browser-model tests. No server, real harness, account or user data access.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const source = fs.readFileSync(path.join(__dirname, '..', 'v05', 'js', 'model.js'), 'utf8');
const storageKey = 'mh-v05-pending-submissions-v1';
let sequence = 0;

function memoryStorage() {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) || null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
}
function fixture(storage, post) {
  const events = [], calls = [], toasts = [];
  const MH = {
    emit: (name, value) => events.push({ name, value }),
    toast: (text) => toasts.push(text),
    api: {
      post: async (route, body) => {
        calls.push({ route, body: JSON.parse(JSON.stringify(body)) });
        return post ? post(route, body) : { task: { id: 't_' + calls.length, sessionId: 's1', status: 'queued' } };
      },
      get: async () => ({}),
      qs: () => '',
    },
  };
  const context = vm.createContext({
    window: { MH, sessionStorage: storage, crypto: webcrypto },
    TextEncoder,
    localStorage: { getItem: () => null, setItem() {} },
    document: { addEventListener() {} },
    setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
  });
  vm.runInContext(source, context, { filename: 'v05/js/model.js' });
  const M = MH.model;
  M.newRequestId = () => 'request_' + (++sequence);
  M.kick = () => {};
  return { M, calls, events, toasts };
}
const ambiguous = () => Object.assign(new Error('Response lost'), { status: 0 });
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function until(predicate) {
  for (let i = 0; i < 1000 && !predicate(); i++) await tick();
  assert.ok(predicate(), 'operation must reach the fake HTTP boundary');
}

for (const kind of ['send', 'handoff', 'workflow']) {
  const body = kind === 'handoff'
    ? { sourceMessageId: 'source-1', toEngine: 'claude', text: 'private task body 91e6' }
    : kind === 'workflow'
      ? { sessionId: 's1', teamId: 'team-1', goal: 'private task body 91e6', autoStart: true }
      : { text: 'private task body 91e6', engine: 'codex' };
  const submit = (M, input) => kind === 'workflow' ? M.createWorkflow(input) : M[kind]('s1', input);
  const result = () => kind === 'workflow' ? { id: 'workflow-1', sessionId: 's1', status: 'running' } : { task: { id: 'task-1', sessionId: 's1', status: 'queued' } };
  test(kind + ' restores the uncertain request ID after reloading the same tab without persisting task text', async () => {
    const storage = memoryStorage();
    const first = fixture(storage, () => { throw ambiguous(); });
    await assert.rejects(submit(first.M, body));
    const id = first.calls[0].body.clientRequestId;
    const saved = storage.getItem(storageKey);
    assert.ok(saved.includes(id));
    assert.equal(saved.includes('private task body'), false);
    const records = JSON.parse(saved);
    assert.match(Object.values(records)[0].fingerprint, /^[a-f0-9]{64}$/);
    const reloaded = fixture(storage, () => result());
    await submit(reloaded.M, body);
    assert.equal(reloaded.calls[0].body.clientRequestId, id);
    assert.deepEqual(JSON.parse(storage.getItem(storageKey)), {});
    await submit(reloaded.M, body);
    assert.notEqual(reloaded.calls[1].body.clientRequestId, id);
  });
}

test('editing an uncertain submission after reload gives a new ID and a definite rejection retires it', async () => {
  const storage = memoryStorage();
  const first = fixture(storage, () => { throw ambiguous(); });
  await assert.rejects(first.M.send('s1', { text: 'first intent' }));
  const second = fixture(storage, () => { throw Object.assign(new Error('invalid'), { status: 400 }); });
  await assert.rejects(second.M.send('s1', { text: 'edited intent' }));
  assert.notEqual(second.calls[0].body.clientRequestId, first.calls[0].body.clientRequestId);
  assert.deepEqual(JSON.parse(storage.getItem(storageKey)), {});
});

test('a late successful response cannot clear a newer uncertain submission record', async () => {
  const storage = memoryStorage();
  let finishFirst;
  const f = fixture(storage, (_route, body) => body.text === 'first'
    ? new Promise((resolve) => { finishFirst = resolve; })
    : Promise.reject(ambiguous()));
  const first = f.M.send('s1', { text: 'first' });
  await until(() => !!finishFirst);
  await assert.rejects(f.M.send('s1', { text: 'second' }));
  const secondId = f.calls[1].body.clientRequestId;
  finishFirst({ task: { id: 't_first', sessionId: 's1', status: 'queued' } });
  await first;
  assert.equal(JSON.parse(storage.getItem(storageKey))['send:s1'].id, secondId);
});

test('workflow success clears only the attachments and references actually submitted', async () => {
  const f = fixture(memoryStorage(), () => ({ id: 'wf1', sessionId: 's1', status: 'running' }));
  f.M.sessions = [{ id: 's1', draftAttachments: [{ id: 'sent-file' }, { id: 'sent-ref' }, { id: 'later-file' }] }];
  await f.M.createWorkflow({ sessionId: 's1', teamId: 'team', goal: 'task', attachments: ['sent-file'], references: ['sent-ref'] });
  assert.deepEqual(f.M.sessions[0].draftAttachments.map((x) => x.id), ['later-file']);
  assert.equal(f.M.workflow('wf1').status, 'running');
});

for (const kind of ['agent', 'team']) {
  test(kind + ' recovery uses the original HTTP id after another submit and preserves the old receipt when edited', async () => {
    let loseNext = true, holdNext = false, dropReceipt, acceptReceipt;
    const f = fixture(memoryStorage(), (_route, body) => {
      const task = { id: 'accepted-' + body.clientRequestId, sessionId: 's1', status: 'queued' };
      const result = kind === 'team' ? task : { task };
      if (loseNext) { loseNext = false; throw ambiguous(); }
      if (holdNext) {
        holdNext = false;
        return new Promise((resolve, reject) => {
          dropReceipt = () => reject(ambiguous());
          acceptReceipt = () => resolve(result);
        });
      }
      return result;
    });
    const M = f.M, noop = () => {};
    const session = { id: 's1', project: '/synthetic', engine: 'codex', executionMode: 'project' };
    const team = { id: 'team', name: 'Synthetic team', steps: ['codex', 'claude'].map(engine => ({ engine, executionMode: 'project' })) };
    M.sessions = [session]; M.agents = () => [{ id: 'codex', state: 'ok' }];
    M.checkedExecutionMode = (_engine, mode) => mode;
    const st = { target: { kind, id: kind === 'team' ? 'team' : 'codex' }, project: session.project,
      files: [], refs: [], skillNames: [], mcpServerNames: [], mode: 'project' };
    const input = { value: 'Original' }, failedSubmissions = new Map();
    let restore;
    const env = { M, st, input, steerable: () => false, failedSubmissions, recoveryKey: 'test', thread: true, local: null,
      opts: { sessionId: session.id }, getSession: () => session, teamById: () => team, el: { isConnected: true }, esc: String,
      isImageAttachment: () => false, spaceOf: () => null, projectPathKey: String, submissionContextKey: () => 'test',
      draftTimer: null, threadChoices: new Map(), cs: {}, renderAll: noop, renderHistoryNotice: noop, grow: noop,
      persistDraft: noop, rememberDraft: noop, closeMention: noop, setError: noop, setText: text => { input.value = text; },
      MH: { emit: noop, toast: noop, save: noop, go: noop, modal(cfg) {
        cfg.onMount({ querySelector: selector => ({ addEventListener(_event, cb) { if (selector === '[data-submission-restore]') restore = cb; } }) }, noop);
      } } };
    const composer = fs.readFileSync(path.join(__dirname, '../v05/js/composer.js'), 'utf8');
    const section = (from, to) => composer.slice(composer.indexOf(from), composer.indexOf(to, composer.indexOf(from)));
    vm.runInNewContext(section('    function retainFailedSubmission(', '    /* ---------- 来源设置改过之后') +
      section('    async function submit(sendOptions)', '    /* ---------- 事件 ---------- */') +
      '\nthis.submit = submit; this.showFailedSubmission = showFailedSubmission;', env);
    assert.equal(await env.submit(), false);
    const originalKey = [...failedSubmissions.keys()][0];
    assert.ok(originalKey, 'ambiguous receipt remains available even with an empty composer');
    const originalId = f.calls[0].body.clientRequestId;
    input.value = 'Edited';
    assert.equal(await env.submit(), true);
    assert.notEqual(f.calls[1].body.clientRequestId, originalId);
    assert.ok(failedSubmissions.has(originalKey), 'sending the edit must retain the ambiguous original');
    env.showFailedSubmission(originalKey); restore();
    assert.equal(input.value, 'Original');
    assert.equal(await env.submit(), true);
    assert.equal(f.calls[2].body.clientRequestId, originalId);
    assert.equal(failedSubmissions.has(originalKey), false);

    holdNext = true;
    input.value = 'Receipt pending';
    const pending = env.submit();
    await until(() => !!dropReceipt);
    input.value = 'Independent work';
    dropReceipt();
    assert.equal(await pending, false);
    assert.equal(input.value, 'Independent work');
    const pendingKey = [...failedSubmissions.keys()][0];
    assert.equal(await env.submit(), true);
    assert.ok(failedSubmissions.has(pendingKey));
    env.showFailedSubmission(pendingKey); restore();
    assert.equal(await env.submit(), true);
    assert.equal(f.calls[5].body.clientRequestId, f.calls[3].body.clientRequestId);
    assert.notEqual(f.calls[4].body.clientRequestId, f.calls[3].body.clientRequestId);
    assert.equal(failedSubmissions.size, 0);

    input.value = 'Recover while another submit is pending'; loseNext = true;
    assert.equal(await env.submit(), false);
    const queuedKey = [...failedSubmissions.keys()][0];
    input.value = 'In progress'; holdNext = true;
    const inProgress = env.submit();
    await until(() => f.calls.length === 8);
    env.showFailedSubmission(queuedKey); restore();
    const queuedRetry = env.submit();
    assert.equal(st._restoredRecoveryKey, null);
    acceptReceipt();
    assert.equal(await inProgress, true);
    assert.equal(await queuedRetry, true);
    assert.equal(f.calls[8].body.clientRequestId, f.calls[6].body.clientRequestId);
    assert.equal(failedSubmissions.size, 0);
  });
}

test('blocked browser storage reports reduced protection and retains same-page retry identity', async () => {
  const storage = { getItem: () => null, setItem() { throw new Error('Storage blocked'); } };
  const f = fixture(storage, () => { throw ambiguous(); });
  await assert.rejects(f.M.send('s1', { text: 'task' }));
  await assert.rejects(f.M.send('s1', { text: 'task' }));
  assert.equal(f.calls[0].body.clientRequestId, f.calls[1].body.clientRequestId);
  assert.equal(f.M.submissionPersistence, false);
  assert.equal(f.toasts.length, 1);
});

test('permissions, MCP form and URL requests appear separately from ordinary approvals and never auto-submit', () => {
  const f = fixture(memoryStorage());
  const kinds = ['permissions', 'mcpForm', 'mcpUrl'];
  kinds.forEach((kind, i) => f.M.upsertSession({
    id: 's' + i, busy: true, messages: [{ id: 'm' + i, role: 'agent', status: 'streaming', interactionRequests: [
      { id: 'ir' + i, kind, isBlocking: true, status: 'pending', message: 'Request text', reason: 'Permission reason' },
      { id: 'expired' + i, kind, isBlocking: true, status: 'expired' },
      { id: 'unsupported' + i, kind, isBlocking: true, status: 'unsupported' },
    ] }],
  }));
  assert.equal(f.M.pendingInteractions().length, 3);
  assert.equal(f.M.pendingApprovals().length, 0);
  assert.equal(f.M.attentionItems().filter((x) => x.kind === 'interaction').length, 3);
  assert.equal(f.M.sessionStatus(f.M.session('s0')).kind, 'interaction');
  assert.match(f.M.sessionStatus(f.M.session('s1')).label, /表单/);
  assert.match(f.M.interactionInfo({ kind: 'mcpUrl' }).hint, /不表示.*已经完成/);
  assert.equal(f.events.filter((e) => e.name === 'interaction:new').length, 3);
  f.M.upsertSession(f.M.session('s0'));
  assert.equal(f.events.filter((e) => e.name === 'interaction:new').length, 3);
  assert.equal(f.calls.length, 0);
});

test('a child interaction contributes to parent waiting, but completed stale cards do not', () => {
  const f = fixture(memoryStorage());
  f.M.sessions = [{ id: 'parent', messages: [] }];
  const child = { id: 'child', parentSessionId: 'parent', busy: true, messages: [{ id: 'm', role: 'agent', status: 'streaming', interactionRequests: [{ id: 'ir', kind: 'permissions', status: 'pending', isBlocking: true }] }] };
  f.M.children.set(child.id, child);
  assert.equal(f.M.sessionStatus(f.M.session('parent')).kind, 'interaction');
  child.messages[0].status = 'completed';
  child.busy = false;
  assert.equal(f.M.pendingInteractions().length, 0);
  assert.notEqual(f.M.sessionStatus(f.M.session('parent')).kind, 'interaction');
});
