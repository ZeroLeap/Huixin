'use strict';
// Synthetic state, task replies, idle/typing timers and inert background scans only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../v05/js/model.js'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const noop = () => {};
const recent = {id: 'recent', status: 'completed', createdAt: '2026-12-01'};
const earlier = {id: 'earlier', status: 'completed', createdAt: '2026-11-01'};
const slice = {tasks: {recent}, taskCount: 2, tasksTruncated: true, artifactsTruncated: true};
const full = {tasks: [recent, earlier], version: 'task-v1'};
function deferred() {
  let resolve;
  const promise = new Promise(done => {resolve = done;});
  return {promise, resolve};
}
function fixture() {
  const frames = [], timers = new Set(), requests = [], events = [], afterTyping = [], replies = [];
  const handlers = new Map(), options = [];
  let state = slice, typing = false;
  const MH = {
    on(name, cb) {handlers.set(name, cb); return () => handlers.delete(name);},
    emit(name, data) {events.push(name); handlers.get(name)?.(data);},
    typingActive: () => typing, afterTyping: cb => afterTyping.push(cb),
    api: {async get(route, opts) {
      if (route.startsWith('/api/state?sessionSummary=1')) return state;
      if (route === '/api/health') return {noModelCalls: true};
      if (route === '/api/prompts') return {prompts: []};
      if (route === '/api/sessions/s/artifacts') return {artifacts: [{id: 'on-demand'}]};
      requests.push(route);
      options.push(opts);
      if (!replies.length) throw Error('unexpected GET ' + route);
      return replies.shift();
    }},
  };
  vm.runInNewContext(source, {
    window: {MH}, console, document: {hidden: false, addEventListener: noop}, localStorage: {getItem: () => null},
    requestAnimationFrame: cb => frames.push(cb),
    setTimeout(cb, delay) {const token = {cb, delay}; timers.add(token); return token;},
    clearTimeout: token => timers.delete(token), setInterval: noop, clearInterval: noop,
  });
  const M = MH.model;
  for (const name of ['refreshSchedules', 'refreshConnections', 'refreshHarnesses', 'refreshCliVersions',
    'refreshSessions', 'refreshWorkflows', 'loadNativeSessions', 'loadAllGit']) M[name] = async () => {};
  const boot = (next = slice) => {state = next; return M.boot({deferBackground: true});};
  function start() {M.startBackgroundAfterBoot(); for (const cb of frames.splice(0)) cb();}
  function fire(delay) {
    const timer = [...timers].find(t => t.delay === delay);
    assert.ok(timer, 'expected timer ' + delay); timers.delete(timer); timer.cb();
  }
  function type(value) {typing = value; if (!typing) for (const cb of afterTyping.splice(0)) cb();}
  return {M, MH, requests, events, replies, boot, start, fire, type, options};
}

test('partial startup yields first paint, defers for typing and shares one full read with the first poll', async () => {
  const f = fixture(), pending = deferred();
  f.replies.push(pending.promise, {unchanged: true, version: full.version});
  await f.boot();
  assert.equal(f.M.tasksTruncated, true);
  assert.equal(f.M.taskCount, 2);
  assert.equal(f.M.task('recent').id, 'recent');
  assert.equal(f.M.task('earlier'), null);
  f.start();
  assert.deepEqual(f.requests, []);
  f.type(true); f.fire(1500);
  assert.deepEqual(f.requests, []);
  f.type(false);
  const sameRead = f.M.refreshTasks();
  assert.deepEqual(f.requests, ['/api/tasks']);
  pending.resolve(full);
  assert.equal(await sameRead, true);
  await tick();
  assert.equal(f.M.tasksTruncated, false);
  assert.equal(f.M.task('earlier').id, 'earlier');
  assert.equal(f.M.tasks[0].id, 'earlier');
  assert.equal(f.events.includes('task:status'), false);
  assert.equal(await f.M.refreshTasks(), false);
  assert.deepEqual(f.requests, ['/api/tasks', '/api/tasks?knownVersion=task-v1']);
  assert.equal((await f.M.artifacts('s')).artifacts[0].id, 'on-demand');
});

test('an earlier boot or a request started while /state was pending cannot pin a sliced list to a full version', async () => {
  const f = fixture(), old = deferred(), loading = deferred(), during = deferred();
  f.replies.push(full, old.promise, during.promise, full);
  await f.M.refreshTasks();
  const before = f.M.refreshTasks();
  const reboot = f.boot(loading.promise);
  const concurrent = f.M.refreshTasks();
  loading.resolve(slice);
  await reboot;
  old.resolve({version: 'old', tasks: []});
  during.resolve({version: 'stale', tasks: []});
  await Promise.all([before, concurrent]);
  assert.equal(f.M.tasksTruncated, true);
  assert.equal(f.M.task('recent').id, 'recent');
  await f.M.refreshTasks();
  assert.equal(f.requests.at(-1), '/api/tasks');
  assert.equal(f.M.tasks.length, 2);
});

test('incomplete replies keep the initial tasks retryable without borrowing a version', async () => {
  const f = fixture();
  await f.boot();
  f.replies.push({unchanged: true, version: 'wrong'}, {truncated: true, tasks: [earlier], version: 'partial'}, full);
  for (let i = 0; i < 2; i++) {
    await assert.rejects(f.M.refreshTasks(), /任务列表不完整/);
    assert.equal(f.M.tasksTruncated, true);
    assert.equal(f.M.task('recent').id, 'recent');
  }
  await f.M.refreshTasks();
  assert.deepEqual(f.requests, ['/api/tasks', '/api/tasks', '/api/tasks']);
  assert.equal(f.M.taskCount, 2);
});

test('the first full read preserves a locally resumed task added while it was in flight', async () => {
  const f = fixture(), pending = deferred();
  await f.boot();
  f.replies.push(pending.promise, {...full, tasks: [...full.tasks, {id: 'child', status: 'queued'}]});
  f.MH.api.post = async () => ({task: {id: 'child', status: 'queued'}});
  f.M.kick = noop;
  const read = f.M.refreshTasks();
  await f.M.resumeTask('recent');
  pending.resolve(full);
  await read;
  assert.equal(f.M.task('child').status, 'queued');
  assert.equal(f.M.taskCount, 3);
  await f.M.refreshTasks();
  assert.equal(f.requests.at(-1), '/api/tasks');
});

test('legacy full state keeps idle polling and does not fetch historical artifacts automatically', async () => {
  const f = fixture();
  await f.boot({tasks: {recent}});
  f.start();
  assert.equal(f.M.taskCount, 1);
  assert.equal(f.M.tasksTruncated, false);
  assert.deepEqual(f.requests, []);
  f.replies.push(full);
  f.fire(12000);
  await tick();
  assert.deepEqual(f.requests, ['/api/tasks']);
});

test('removing an omitted task during bootstrap updates the count even when all visible rows match', async () => {
  const f = fixture();
  await f.boot();
  f.replies.push({tasks: [recent], version: 'new-full-version'});
  assert.equal(await f.M.refreshTasks(), true);
  assert.equal(f.M.tasksTruncated, false);
  assert.equal(f.M.taskCount, 1);
  assert.equal(f.events.includes('tasks'), true);
  assert.equal(f.events.includes('task:status'), false);
});

test('a first-read timeout releases the shared request and retries without a known version', async () => {
  const f = fixture(), pending = deferred();
  await f.boot();
  f.replies.push(pending.promise, full);
  const read = f.M.refreshTasks();
  assert.equal(f.options[0].timeoutMs, 20000);
  assert.equal(f.M.refreshTasks(), read);
  pending.resolve(Promise.reject(Object.assign(Error('deadline'), {code: 'LOCAL_REQUEST_TIMEOUT'})));
  await assert.rejects(read, {code: 'LOCAL_REQUEST_TIMEOUT'});
  assert.equal(f.M.tasksTruncated, true);
  await f.M.refreshTasks();
  assert.equal(f.M.tasksTruncated, false);
  assert.deepEqual(f.requests, ['/api/tasks', '/api/tasks']);
});

for (const action of ['edit', 'cancel', 'recall']) test('an older full read cannot undo a queue ' + action, async () => {
  const f = fixture(), pending = deferred();
  const original = {id: 'q', status: 'queued', createdAt: '2026-12-01', sessionId: 's', input: {text: 'before'}};
  await f.boot({...slice, tasks: {q: {...original}}});
  f.M.kick = noop;
  const edited = {...original, input: {text: 'after'}};
  f.MH.api.patch = async () => edited;
  f.MH.api.post = async () => ({...original, status: 'cancelled'});
  f.replies.push(pending.promise, {version: 'latest', tasks: [earlier]});
  const read = f.M.refreshTasks();
  if (action === 'edit') await f.M.editQueued('q', 'after');
  if (action === 'cancel') await f.M.cancelTask('q');
  if (action === 'recall') {
    f.MH.emit('compose:queued-recalled', {taskId: 'q', sessionId: 'other'});
    assert.equal(f.M.task('q').status, 'queued');
    f.MH.emit('compose:queued-recalled', {taskId: 'q', sessionId: 's'});
  }
  pending.resolve({tasks: [earlier, original], version: 'stale'});
  await read;
  if (action === 'edit') assert.equal(f.M.task('q').input.text, 'after');
  else assert.equal(f.M.task('q').status, 'cancelled');
  assert.equal(f.events.includes('task:status'), false);
  await f.M.refreshTasks();
  assert.deepEqual(f.requests, ['/api/tasks', '/api/tasks']);
  assert.equal(f.M.task('q'), null, 'a later authoritative deletion still wins');
});

test('a recall ack received during the initial shared read opens a fresh request before the old one finishes', async () => {
  const f = fixture(), pending = deferred();
  const q = {id: 'q', sessionId: 's', status: 'queued'};
  await f.boot({...slice, tasks: {q}});
  f.replies.push(pending.promise, {version: 'acked', tasks: [earlier, {...q, status: 'cancelled'}]});
  const stale = f.M.refreshTasks();
  f.MH.emit('compose:queued-recalled', {sessionId: 's', taskId: 'q'});
  const fresh = f.M.refreshTasks();
  assert.notEqual(stale, fresh);
  await fresh;
  pending.resolve({tasks: [q], version: 'stale'});
  assert.equal(await stale, false);
  assert.equal(f.M.task('q').status, 'cancelled');
  assert.equal(f.M.task('earlier').id, 'earlier');
});

test('recovery and delivery metadata refreshes notify task views without inventing status changes', async () => {
  const f = fixture();
  const row = {...recent, status: 'interrupted'};
  await f.boot({tasks: {recent: row}});
  await tick(); // Finish the independent prompts refresh before counting task events.
  const updates = {restartBlockedReason: 'RESTART_REVIEW_REQUIRED', executionEnded: true, resumedBy: 'child',
    deliveryState: 'confirmed_ended', deliveryError: 'failed', revertedAt: '2026-12-15', responseMessageId: 'm',
    turnId: 't', errorCode: 'ERROR', startedAt: '2026-12-01', finishedAt: '2026-12-02', artifactIds: ['artifact']};
  let task = row;
  for (const [field, value] of Object.entries(updates)) {
    task = {...task, [field]: value};
    f.events.length = 0;
    f.replies.push({tasks: [task], version: field}, {tasks: [structuredClone(task)], version: field});
    assert.equal(await f.M.refreshTasks(), true, field);
    assert.equal(await f.M.refreshTasks(), false, field);
    assert.deepEqual(f.events, ['tasks'], field);
  }
});
