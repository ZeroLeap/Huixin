'use strict';

// Offline behavior tests. Load the real model script; execute the real composer
// submit closure with browser/transport boundaries replaced, without production hooks.
// Run: node --test --test-isolation=none tools/harness-regression.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, 'v05', 'js', file), 'utf8');
const clone = (value) => JSON.parse(JSON.stringify(value));
const offline = () => Object.assign(new Error('response lost'), { status: 0 });
const noop = () => {};
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

function modelFixture(overrides = {}) {
  const timers = new Map();
  const intervals = new Map();
  const events = [];
  const calls = [];
  const documentListeners = new Map();
  let nextId = 0;
  const api = {
    async get(route) {
      calls.push(route);
      if (overrides.get) return overrides.get(route);
      if (route.split('?')[0] === '/api/state') return { sessions: {}, tasks: {}, projects: {}, settings: {}, workflows: {} };
      if (route === '/api/health') return { noModelCalls: true };
      return {};
    },
    post: overrides.post || (async () => ({ task: { id: 'task-1', status: 'queued' } })),
    patch: overrides.patch || (async () => ({})),
    del: overrides.del || (async () => ({})),
    qs: (values) => '?' + new URLSearchParams(values).toString(),
    stream: () => noop,
  };
  const MH = { api, emit: (name, data) => events.push({ name, data }) };
  const context = vm.createContext({
    window: { MH },
    document: { hidden: false, addEventListener: (name, fn) => documentListeners.set(name, fn) },
    localStorage: { getItem: () => null, setItem: noop },
    setTimeout: (fn, ms) => { const id = ++nextId; timers.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => timers.delete(id),
    setInterval: (fn, ms) => { const id = ++nextId; intervals.set(id, { fn, ms }); return id; },
    clearInterval: (id) => intervals.delete(id),
    console,
  });
  vm.runInContext(read('model.js'), context, { filename: 'v05/js/model.js' });
  function hide(hidden) {
    context.document.hidden = hidden;
    documentListeners.get('visibilitychange')();
  }
  return { M: MH.model, api, events, calls, timers, intervals, hide };
}

function composerFixture(options = {}) {
  const source = read('composer.js');
  const start = source.indexOf('    async function submit(');
  const end = source.indexOf('    /* ---------- 事件 ---------- */', start);
  assert.ok(start >= 0 && end > start, 'composer submit closure must be present');
  const errors = [], sent = [], queued = [], steered = [], toasts = [];
  const session = { id: 'session-1', project: '/isolated-project' };
  const state = {
    sending: false, target: { kind: 'agent', id: 'codex' },
    project: session.project, files: [], refs: [], skillNames: [], mcpServerNames: [], mode: 'read-only', model: 'model-a', effort: 'high',
  };
  const input = { value: '  execute task  ' };
  const context = vm.createContext({
    st: state, input, thread: true, el: { isConnected: true },
    opts: { onSent: (value) => sent.push(value) },
    M: {
      agents: () => [{ id: 'codex', state: 'ok' }],
      // Use the real policy seam, including DSH native-mode normalization.
      normalizeExecutionMode: modelFixture().M.normalizeExecutionMode,
      // These submission cases explicitly select model-a/high. Advertise that
      // capability in the transport fixture; unknown effort rejection is tested
      // separately by usage-model-picker-ui.test.cjs.
      modelCatalog: () => ({ status: 'ready', currentModel: 'model-a', models: [{ id: 'model-a', supportedEfforts: ['high'] }] }),
      checkedExecutionMode: (_, m) => m,
      lastAgent: () => ({ turnId: 'turn-1', status: 'streaming', engine: 'codex' }),
      send: async (sid, body) => { queued.push({ sid, body }); if (options.sendError) throw options.sendError; return { id: 'task-1' }; },
      steer: async (sid, text) => { steered.push({ sid, text }); if (options.steerError) throw options.steerError; },
    },
    MH: { toast: (text) => toasts.push(text), engineName: (id) => id },
    steerable: () => options.steerable && { turnId: 'turn-1' },
    getSession: () => session,
    setError: (text) => errors.push(text),
    closeMention: noop, renderAll: noop, grow: noop,
    rememberDraft: () => ({ text: input.value }), persistDraft: noop,
    supportsImage: () => true, isImageAttachment: (file) => file.kind === 'image', imageProblem: () => null,
    clearTimeout: noop, draftTimer: null,
    threadChoices: new Map(), localDrafts: new Map(), pendingRecalls: new Map(), failedSubmissions: new Map(), activeSubmission: null, curMember: () => null, spaceOf: () => null, submissionContextKey: () => 'thread:s_test', draftOwner: 'test',
  });
  vm.runInContext(source.slice(start, end) + '\nglobalThis.submitUnderTest = submit;', context, { filename: 'v05/js/composer.js:submit' });
  return { submit: context.submitUnderTest, state, input, errors, sent, queued, steered, toasts, session };
}

for (const scenario of [
  { name: 'ordinary send reaches the active native turn', argument: undefined, steerable: true, queue: 0, steer: 1 },
  { name: 'click without arguments when not steerable', argument: undefined, steerable: false, queue: 1, steer: 0 },
  { name: 'explicit next-round queue', argument: { queue: true }, steerable: true, queue: 1, steer: 0 },
  { name: 'explicit mid-turn steering', argument: { steer: true }, steerable: true, queue: 0, steer: 1 },
]) {
  test('composer ' + scenario.name + ' calls onSent once without a false error', async () => {
    const f = composerFixture(scenario);
    await f.submit(scenario.argument);
    assert.equal(f.queued.length, scenario.queue);
    assert.equal(f.steered.length, scenario.steer);
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0].id, f.session.id);
    assert.equal(f.input.value, '');
    assert.equal(f.state.sending, false);
    assert.deepEqual(f.errors.filter(Boolean), []);
  });
}

test('composer unsupported explicit steering queues once and reports accepted submission', async () => {
  const f = composerFixture({ steerable: true, steerError: Object.assign(new Error('turn ended'), { fallback: 'queue' }) });
  await f.submit({ steer: true });
  assert.equal(f.steered.length, 1);
  assert.equal(f.queued.length, 1);
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.errors.filter(Boolean), []);
});

test('an unknown live delivery never becomes a second ordinary send', async () => {
  const failure = Object.assign(new Error('receipt lost'), { deliveryState: 'unknown', fallback: 'queue' });
  const f = composerFixture({ steerable: true, steerError: failure });
  await f.submit();
  assert.equal(f.steered.length, 1);
  assert.equal(f.queued.length, 0);
  assert.equal(f.sent.length, 0);
  assert.equal(f.input.value, '  execute task  ');
});

test('composer rejected submission preserves input and never calls onSent', async () => {
  const f = composerFixture({ sendError: Object.assign(new Error('dispatch disabled'), { status: 403 }) });
  await f.submit();
  assert.equal(f.sent.length, 0);
  assert.equal(f.input.value, '  execute task  ');
  assert.equal(f.state.sending, false);
  assert.deepEqual(f.errors.filter(Boolean), ['dispatch disabled']);
});

for (const action of ['send', 'handoff']) {
  test('model ' + action + ' reuses an id after ambiguous network failure, then retires it after success', async () => {
    const bodies = [];
    const f = modelFixture({ post: async (_, body) => {
      bodies.push(clone(body));
      if (bodies.length === 1) throw offline();
      return { task: { id: 'task-' + bodies.length, sessionId: 'session-1', status: 'queued' } };
    } });
    f.M.kick = noop;
    const input = { text: 'same intent', engine: 'codex', toEngine: 'claude', sourceMessageId: 'source-1' };
    await assert.rejects(f.M[action]('session-1', input), /response lost/);
    await f.M[action]('session-1', { ...input });
    await f.M[action]('session-1', { ...input });
    assert.ok(bodies[0].clientRequestId);
    assert.equal(bodies[0].clientRequestId, bodies[1].clientRequestId);
    assert.notEqual(bodies[1].clientRequestId, bodies[2].clientRequestId);
    assert.equal(input.clientRequestId, undefined, 'caller input is not mutated');
  });

  test('model ' + action + ' gives edited input a fresh id and preserves an explicit id', async () => {
    const bodies = [];
    const f = modelFixture({ post: async (_, body) => { bodies.push(clone(body)); throw offline(); } });
    f.M.kick = noop;
    await assert.rejects(f.M[action]('s1', { text: 'first' }));
    await assert.rejects(f.M[action]('s1', { text: 'edited' }));
    await assert.rejects(f.M[action]('s1', { text: 'edited', clientRequestId: 'caller-stable-id' }));
    assert.notEqual(bodies[0].clientRequestId, bodies[1].clientRequestId);
    assert.equal(bodies[2].clientRequestId, 'caller-stable-id');
  });

  test('model ' + action + ' keeps an ambiguous server-error id but retires a definite rejection', async () => {
    const bodies = [];
    let status = 503;
    const f = modelFixture({ post: async (_, body) => {
      bodies.push(clone(body));
      throw Object.assign(new Error('request rejected'), { status });
    } });
    f.M.kick = noop;
    const input = { text: 'unchanged task' };
    await assert.rejects(f.M[action]('s1', input));
    status = 400;
    await assert.rejects(f.M[action]('s1', input));
    await assert.rejects(f.M[action]('s1', input));
    assert.equal(bodies[0].clientRequestId, bodies[1].clientRequestId);
    assert.notEqual(bodies[1].clientRequestId, bodies[2].clientRequestId);
  });

  test('model ' + action + ' coalesces the same pending intent and does not conflate sessions', async () => {
    let resolve;
    const gate = new Promise((done) => { resolve = done; });
    const requests = [];
    const f = modelFixture({ post: (route, body) => {
      requests.push({ route, body });
      return gate.then(result => ({ ...result, task: { ...result.task, sessionId: decodeURIComponent(route.split('/')[3]) } }));
    } });
    f.M.kick = noop;
    const first = f.M[action]('s1', { text: 'hello', engine: 'codex' });
    const duplicate = f.M[action]('s1', { engine: 'codex', text: 'hello' });
    const other = f.M[action]('s2', { text: 'hello', engine: 'codex' });
    await flush();
    assert.equal(requests.length, 2);
    assert.notEqual(requests[0].body.clientRequestId, requests[1].body.clientRequestId);
    resolve({ task: { id: 'accepted-task', status: 'queued' } });
    await Promise.all([first, duplicate, other]);
  });
}

test('model idle poll syncs externally created sessions and workflows when task list is unchanged', async () => {
  const f = modelFixture({ get: async (route) => {
    if (route.split('?')[0] === '/api/state') return { sessions: {}, tasks: {}, workflows: {}, projects: {} };
    if (route.startsWith('/api/sessions?')) return { sessions: [{ id: 'external-session', title: 'created elsewhere', rev: 1, messages: [] }] };
    if (route === '/api/workflows') return { workflows: [{ id: 'external-workflow', status: 'paused' }] };
    if (route === '/api/tasks') return { tasks: [] };
    return {};
  } });
  await f.M.boot();
  const firstPoll = [...f.timers.values()].find((timer) => timer.ms === 1500);
  assert.ok(firstPoll, 'boot schedules polling');
  await firstPoll.fn();
  assert.equal(f.M.sessions[0].id, 'external-session');
  assert.equal(f.M.workflows[0].id, 'external-workflow');
  assert.ok([...f.timers.values()].some((timer) => timer.ms === 15000), 'idle cadence remains bounded');
});

test('idle hidden window skips ten minutes of list polling and catches up once on return', async (t) => {
  const f = modelFixture();
  await f.M.boot();
  const listRequests = () => f.calls.filter(route => ['/api/tasks', '/api/sessions', '/api/workflows'].includes(route.split('?')[0])).length;
  const baseline = listRequests();
  f.hide(true);
  let elapsed = 0;
  while (elapsed < 600000) {
    const next = [...f.timers].find(([, timer]) => timer.ms === 1500 || timer.ms === 15000);
    if (!next) break;
    const [id, timer] = next;
    elapsed += timer.ms;
    if (elapsed > 600000) break;
    f.timers.delete(id);
    await timer.fn();
  }
  const hiddenRequests = listRequests() - baseline;
  f.hide(false);
  await flush();
  t.diagnostic('Hidden idle list requests in 10 minutes: ' + hiddenRequests + ', resume: ' + (listRequests() - baseline - hiddenRequests));
  assert.equal(hiddenRequests, 0);
  assert.equal(listRequests() - baseline, 3);
  assert.deepEqual([...f.timers.values()].filter(timer => [1500, 15000].includes(timer.ms)).map(timer => timer.ms), [15000]);
});

test('a known running workflow continues polling while hidden and parks on completion', async () => {
  let status = 'running';
  const f = modelFixture({ get: async route => {
    if (route.split('?')[0] === '/api/state') return { sessions: {}, tasks: {}, projects: {}, workflows: { team: { id: 'team', status } } };
    if (route === '/api/workflows') return { workflows: [{ id: 'team', status }] };
    return {};
  } });
  await f.M.boot();
  f.hide(true);
  async function advance(delay) {
    const timer = [...f.timers].find(([, item]) => item.ms === delay);
    assert.ok(timer, 'expected scheduled poll at ' + delay);
    f.timers.delete(timer[0]);
    await timer[1].fn();
  }
  await advance(1500);
  status = 'completed';
  await advance(2000);
  assert.equal(f.M.workflows[0].status, 'completed');
  assert.ok(![...f.timers.values()].some(timer => [1500, 2000, 15000].includes(timer.ms)));
});

test('hiding during a poll still follows work discovered by the in-flight response', async () => {
  let finish;
  const response = new Promise(resolve => { finish = resolve; });
  const f = modelFixture({ get: async route => {
    if (route.split('?')[0] === '/api/state') return { sessions: {}, tasks: {}, projects: {}, workflows: {} };
    if (route === '/api/workflows') return response;
    return {};
  } });
  await f.M.boot();
  const [id, timer] = [...f.timers].find(([, item]) => item.ms === 1500);
  f.timers.delete(id);
  const poll = timer.fn();
  await flush();
  assert.ok(f.calls.includes('/api/workflows'));
  f.hide(true);
  finish({ workflows: [{ id: 'external', status: 'running' }] });
  await poll;
  assert.ok([...f.timers.values()].some(item => item.ms === 2000));
});

test('model explicit connection refresh reports failure and retains prior catalog', async () => {
  const f = modelFixture({ get: async () => { throw offline(); } });
  f.M.connections = [{ id: 'codex', found: true }];
  await assert.rejects(f.M.refreshConnections(true), /response lost/);
  assert.equal(f.M.connections[0].id, 'codex');
  assert.equal(f.M.connections[0].found, true);
  assert.ok(f.calls.includes('/api/connections?refresh=1'));
  await f.M.refreshConnections();
  assert.equal(f.M.connections[0].id, 'codex');
});

test('model distinguishes blocking user questions from permission approvals and completed stale requests', () => {
  const { M } = modelFixture();
  const session = { id: 's1', busy: true, messages: [{
    id: 'm1', role: 'agent', status: 'streaming',
    userInputs: [{ id: 'question-1', status: 'pending', isBlocking: true }],
  }] };
  M.sessions = [session];
  assert.equal(M.pendingApprovals(session).length, 0);
  assert.equal(M.pendingUserInputs(session).length, 1);
  assert.equal(M.sessionStatus(session).key, 'waiting');
  assert.equal(M.sessionStatus(session).kind, 'userInput');
  assert.equal(M.sessionStatus(session).label, '等你回答');
  session.messages[0].status = 'completed';
  session.busy = false;
  assert.equal(M.pendingUserInputs(session).length, 0);
  assert.equal(M.sessionStatus(session).key, 'done');
});

test('model propagates a blocking child question to parent but leaves nonblocking questions running', () => {
  const { M } = modelFixture();
  const parent = { id: 'parent', messages: [] };
  const child = { id: 'child', parentSessionId: parent.id, busy: true, messages: [{
    id: 'child-message', role: 'agent', status: 'streaming',
    userInputs: [{ id: 'child-question', status: 'pending', isBlocking: false }],
  }] };
  M.sessions = [parent];
  M.children.set(child.id, child);
  assert.equal(M.pendingUserInputs().length, 1, 'nonblocking questions remain answerable');
  assert.equal(M.sessionStatus(child).key, 'running');
  assert.equal(M.sessionStatus(parent).key, 'running');
  child.messages[0].userInputs[0].isBlocking = true;
  assert.equal(M.sessionStatus(parent).key, 'waiting');
  assert.equal(M.sessionStatus(parent).kind, 'userInput');
  child.messages[0].userInputs[0].status = 'answered';
  assert.equal(M.pendingUserInputs().length, 0);
  assert.equal(M.sessionStatus(parent).key, 'running');
});

for (const operation of ['create', 'action', 'step']) {
  test('model workflow ' + operation + ' remains accepted when the following refresh fails', async () => {
    const workflow = { id: 'wf-accepted', status: 'paused', sessionId: 's1', steps: [{ engine: 'codex', text: 'test' }] };
    const mutations = [];
    const reply = operation === 'create' ? workflow : { workflow };
    const mutation = async (route, body) => { mutations.push({ route, body }); return reply; };
    const f = modelFixture({ get: async () => { throw offline(); }, post: mutation, patch: mutation });
    let refreshed = 0;
    f.M.kick = () => { refreshed++; f.M.refreshWorkflows().catch(noop); };
    const result = operation === 'create' ? await f.M.createWorkflow({ sessionId: 's1', goal: 'test' })
      : operation === 'action' ? await f.M.workflowAction(workflow.id, 'pause')
        : await f.M.workflowStep(workflow.id, 0, 'patch', { text: 'test' });
    await flush();
    assert.deepEqual(clone(result), reply);
    assert.equal(mutations.length, 1);
    assert.equal(refreshed, 1);
    assert.equal(f.M.workflows.length, 1);
    assert.equal(f.M.workflows[0].id, workflow.id);
    assert.ok(f.events.some((event) => event.name === 'workflows'));
  });
}

test('model ignores a stale workflow list that predates an accepted mutation', async () => {
  let resolve;
  const gate = new Promise((done) => { resolve = done; });
  const workflow = { id: 'new-wf', status: 'running', sessionId: 's1', steps: [] };
  const f = modelFixture({ get: () => gate, post: async () => workflow });
  f.M.kick = noop;
  const oldRefresh = f.M.refreshWorkflows();
  await f.M.createWorkflow({ sessionId: 's1', goal: 'test' });
  resolve({ workflows: [] });
  await oldRefresh;
  assert.equal(f.M.workflows.length, 1);
  assert.equal(f.M.workflows[0].id, workflow.id);
});

test('model attention items surface user questions separately and notify once across repeated session snapshots', () => {
  const f = modelFixture();
  f.M.kick = noop;
  const session = { id: 'question-session', busy: true, rev: 1, messages: [{ id: 'qm', role: 'agent', status: 'streaming',
    userInputs: [{ id: 'request-once', status: 'pending', createdAt: '2026-10-21T00:00:00Z' }],
  }] };
  f.M.upsertSession(session);
  f.M.upsertSession(clone({ ...session, rev: 2 }));
  f.M.upsertSession(clone({ ...session, rev: 3 }));
  assert.equal(f.events.filter((event) => event.name === 'user-input:new').length, 1);
  assert.equal(f.events.filter((event) => event.name === 'approval:new').length, 0);
  assert.equal(f.M.attentionItems().length, 1);
  assert.equal(f.M.attentionItems()[0].kind, 'userInput');
  session.messages[0].userInputs[0].status = 'answered';
  f.M.upsertSession({ ...session, rev: 4 });
  assert.equal(f.M.attentionItems().length, 0);
});
