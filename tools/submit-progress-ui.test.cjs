'use strict';
// Deterministic local submission deadlines. No browser, sockets, files or models.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const read = file => fs.readFileSync(path.join(__dirname, '../v05/js', file), 'utf8');
const tick = () => new Promise(setImmediate);
function apiFixture(fetchImpl) {
  const timers = new Map(), readers = []; let next = 0;
  class Reader { constructor() { readers.push(this); } readAsDataURL() {} abort() { this.aborted = true; this.onabort?.(); } }
  const MH = { emit() {} };
  vm.runInNewContext(read('api.js'), { window: { MH }, fetch: fetchImpl || (() => new Promise(() => {})), FileReader: Reader, AbortController,
    setTimeout(fn, ms) { const id = ++next; timers.set(id, { fn, ms }); return id; }, clearTimeout(id) { timers.delete(id); } });
  return { MH, readers, timers, deadline() { assert.ok(timers.size, 'an unresolved operation must have a deadline'); const [id, timer] = [...timers][0]; timers.delete(id); timer.fn(); } };
}
function observe(promise) {
  const state = { settled: false };
  promise.then(value => Object.assign(state, { settled: true, value }), error => Object.assign(state, { settled: true, error }));
  return state;
}

test('a FileReader that never emits load/error releases with a bounded read failure', async () => {
  const f = apiFixture(), state = observe(f.MH.api.fileToBase64({ name: 'synthetic.png' }));
  f.deadline(); await tick();
  assert.equal(state.settled, true); assert.match(state.error.message, /读取.*超时/);
  assert.equal(f.readers[0].aborted, true); assert.equal(f.timers.size, 0);
});

test('an upload fetch that never resolves releases without automatically submitting again', async () => {
  const calls = [], f = apiFixture((...args) => { calls.push(args); return new Promise(() => {}); });
  const state = observe(f.MH.api.post('/api/sessions/s/attachments', { name: 'synthetic.png', data: 'AA==' }));
  f.deadline(); await tick();
  assert.equal(state.settled, true); assert.equal(state.error.status, 0);
  assert.match(state.error.message, /超时/); assert.equal(calls.length, 1);
  assert.equal(calls[0][1].signal.aborted, true);
});

test('an accepted submission with a stalled JSON receipt has a deadline and remains an unknown result', async () => {
  const f = apiFixture(async () => ({ ok: true, headers: { get: () => 'application/json' }, json: () => new Promise(() => {}) }));
  const state = observe(f.MH.api.post('/api/sessions/s/tasks', { clientRequestId: 'same-request', text: 'goal' }));
  await tick(); f.deadline(); await tick();
  assert.equal(state.settled, true); assert.equal(state.error.status, 0);
  assert.match(state.error.message, /回执|核对/);
});

test('normal response and local file read clean up deadlines without changing payloads', async () => {
  const f = apiFixture(async () => ({ ok: true, headers: { get: () => 'application/json' }, json: async () => ({ task: { id: 'accepted' } }) }));
  assert.equal((await f.MH.api.post('/api/sessions/s/tasks', { text: 'goal' })).task.id, 'accepted');
  const pending = f.MH.api.fileToBase64({ name: 'synthetic.png' });
  f.readers[0].result = 'data:image/png;base64,AA=='; f.readers[0].onload();
  assert.equal(await pending, 'AA=='); assert.equal(f.timers.size, 0);
});

test('a truncated success receipt is unknown rather than success that can clear a draft', async () => {
  const f = apiFixture(async () => ({ ok: true, headers: { get: () => 'application/json' }, json: async () => { throw new SyntaxError('synthetic truncated JSON'); } }));
  await assert.rejects(f.MH.api.post('/api/sessions/s/tasks', { clientRequestId: 'stable', text: 'goal' }), error => {
    assert.equal(error.status, 0); assert.match(error.message, /回执|核对/); return true;
  });
});

test('an interrupted non-JSON success body also preserves an unknown submission receipt', async () => {
  const f = apiFixture(async () => ({ ok: true, headers: { get: () => 'text/plain' }, text: async () => { throw new Error('synthetic interrupted response body'); } }));
  await assert.rejects(f.MH.api.post('/api/sessions/s/tasks', { clientRequestId: 'stable', text: 'goal' }), error => {
    assert.equal(error.status, 0); assert.equal(error.code, 'LOCAL_RECEIPT_UNKNOWN'); return true;
  });
});

function composerFixture({ serial = false } = {}) {
  const composer = read('composer.js');
  let submit = composer.slice(composer.indexOf('    async function submit(sendOptions)'), composer.indexOf('    /* ---------- 事件 ---------- */'));
  if (serial) {
    const start = submit.indexOf('        const pendingFiles ='), end = submit.indexOf('        const failed =', start);
    assert.ok(start > 0 && end > start);
    // Counterfactual changes only the upload scheduling back to the former loop.
    submit = submit.slice(0, start) + "        for (const file of submitted.files) if (file.status === 'pending') await upload(file, s.id, signal);\n" + submit.slice(end);
  }
  const upload = composer.slice(composer.indexOf('    async function upload('), composer.indexOf('    async function removeFile('));
  const active = new Map(), sends = [], stages = [], errors = [], recoveries = [], timers = new Map(), previews = [], routes = [];
  let maxActive = 0, timerId = 0;
  const files = Array.from({ length: 8 }, (_, index) => ({ key: 'file-' + index, name: index + '.png', kind: 'image', status: 'pending', file: { index } }));
  const st = { target: { kind: 'agent', id: 'codex' }, model: null, mode: 'project', project: 'D:/synthetic', files, refs: [], skillNames: [], mcpServerNames: [] };
  const input = { value: 'Original eight-image request' }, history = { id: 'original-session', title: 'Fixture task' }, noop = () => {};
  const M = { checkedExecutionMode: (_engine, mode) => mode, agents: () => [], session: () => history,
    beginSubmissionPreview: (id, value) => { previews.push({id, value}); return 'synthetic-preview'; },
    failSubmissionPreview() {},
    send: async (id, body, options) => { sends.push({ id, body: JSON.parse(JSON.stringify(body)), signal: options.signal }); return { id: 'accepted' }; },
    upload: (_id, file, options) => new Promise((resolve, reject) => {
      assert.ok(options.signal, 'upload receives the submission signal');
      const cleanup = () => { active.delete(file.index); options.signal.removeEventListener('abort', abort); };
      const abort = () => { cleanup(); reject(Object.assign(Error('cancelled upload wait'), { name: 'AbortError', status: 0 })); };
      active.set(file.index, { resolve() { cleanup(); resolve({ id: 'attachment-' + file.index, kind: 'image' }); } });
      options.signal.addEventListener('abort', abort, { once: true });
      maxActive = Math.max(maxActive, active.size);
    }) };
  const env = { M, st, input, AbortController, thread: true, local: false, opts: {}, el: { isConnected: true },
    MH: { engineName: String, toast: noop, go: route => routes.push(route) }, getSession: () => history, parseBasicCommand: () => null, steerable: () => false,
    curMember: () => null, spaceOf: () => null, isImageAttachment: () => true, imageProblem: () => '', viewKey: 'original-view',
    submissionContextKey: () => env.viewKey, setError: message => errors.push(message), closeMention: noop,
    renderAll: () => stages.push({ text: st.submitStage, slow: st.submitSlow }), renderFiles: noop, renderBar: noop,
    grow: noop, rememberDraft: noop, persistDraft: noop, threadChoices: new Map(), failedSubmissions: new Map(), pendingRecalls: new Map(), draftTimer: null,
    retainFailedSubmission: (submitted, error) => recoveries.push({ submitted, error }),
    setTimeout(fn, ms) { const id = ++timerId; timers.set(id, { fn, ms }); return id; }, clearTimeout(id) { timers.delete(id); } };
  vm.runInNewContext(upload + submit + '\nthis.submit=submit; this.upload=upload;', env);
  return { env, st, input, files, active, sends, stages, errors, recoveries, timers, previews, routes, get maxActive() { return maxActive; } };
}

test('the captured request becomes a user preview before uploads while only its visible composer draft clears', async () => {
  const f = composerFixture(), pending = f.env.submit();
  assert.equal(f.previews.length, 1); assert.equal(f.previews[0].value.text, 'Original eight-image request');
  assert.equal(f.input.value, ''); assert.equal(f.st.files.length, 0); assert.equal(f.st.submissionCapture.files.length, 8);
  await tick(); f.st.submissionAbort.abort(); await pending;
  assert.equal(f.input.value, 'Original eight-image request'); assert.equal(f.st.files.length, 8);
});

test('submission failure restores captured text and attachments without overwriting the next draft', async () => {
  const f = composerFixture(), pending = f.env.submit(); await tick();
  f.input.value = 'Next draft'; f.st.files.push({key: 'new-file', name: 'new.txt', status: 'pending'});
  f.st.submissionAbort.abort(); await pending;
  assert.equal(f.input.value, 'Next draft');
  assert.deepEqual(Array.from(f.st.files, file => file.key), ['new-file']);
  assert.equal(f.recoveries.length, 1);
  assert.equal(f.recoveries[0].submitted.rawText, 'Original eight-image request');
  assert.deepEqual(Array.from(f.recoveries[0].submitted.files, file => file.key), f.files.map(file => file.key));
});

test('a new draft identical to the captured text survives a held successful receipt', async () => {
  const f = composerFixture(); f.st.files = [];
  let finish; f.env.M.send = () => new Promise(resolve => {finish = resolve;});
  const pending = f.env.submit(); await tick(); assert.equal(f.input.value, '');
  f.input.value = 'Original eight-image request'; finish({id: 'accepted'}); assert.equal(await pending, true);
  assert.equal(f.input.value, 'Original eight-image request');
});

test('failure preserves a same-text later draft as a separate input after the captured original', async () => {
  const f = composerFixture(); f.st.files = [];
  let reject; f.env.M.send = () => new Promise((_resolve, fail) => {reject = fail;});
  const pending = f.env.submit(); await tick(); assert.equal(f.input.value, '');
  f.input.value = 'Original eight-image request'; reject(Object.assign(Error('Synthetic reject'), {status: 400})); assert.equal(await pending, false);
  assert.equal(f.input.value, 'Original eight-image request');
  assert.equal(f.recoveries.length, 1);
  assert.equal(f.recoveries[0].submitted.rawText, f.input.value);
});

test('a new conversation navigates as soon as its real session ID exists before upload or task receipt', async () => {
  const f = composerFixture(); f.env.thread = false;
  let created; f.env.ensureSession = () => new Promise(resolve => {created = resolve;});
  const pending = f.env.submit(); assert.equal(f.input.value, ''); assert.equal(f.routes.length, 0);
  assert.ok(created); created({id: 'created-session'}); await tick();
  assert.equal(f.routes[0], '#/task/created-session'); assert.equal(f.previews[0].id, 'created-session'); assert.equal(f.sends.length, 0);
  f.st.submissionAbort.abort(); await pending;
  assert.equal(f.input.value, 'Original eight-image request'); assert.equal(f.st.files.length, 8);
});

async function finishUploads(f) {
  const pending = f.env.submit(); let waves = 0; await tick();
  while (f.active.size) {
    waves++;
    // Same completion boundary for all currently active uploads; reverse their
    // return order to prove wire attachment order does not follow completion.
    for (const upload of [...f.active.values()].reverse()) upload.resolve();
    await tick();
    assert.ok(waves <= 8);
  }
  assert.equal(await pending, true); return waves;
}

test('eight uploads need eight serial completion waves versus four two-slot waves, preserving original attachment order', async t => {
  const old = composerFixture({ serial: true }), current = composerFixture();
  const oldWaves = await finishUploads(old), currentWaves = await finishUploads(current);
  assert.equal(oldWaves, 8); assert.equal(currentWaves, 4);
  assert.equal(old.maxActive, 1); assert.equal(current.maxActive, 2);
  assert.deepEqual(current.sends[0].body.attachments, Array.from({ length: 8 }, (_, i) => 'attachment-' + i));
  assert.equal(current.sends[0].signal.aborted, false);
  assert.equal(current.stages.some(stage => /读取并上传附件|等待任务受理/.test(stage.text || '')), false, 'internal stages never repaint a waiting banner');
  assert.equal(current.timers.size, 0);
  t.diagnostic('Synthetic equal-completion waves only: serial=8, pool(2)=4; no real transfer timing claim.');
});

test('canceling an upload wait releases sending and preserves all eight original files and text without queueing', async () => {
  const f = composerFixture(), pending = f.env.submit(); await tick();
  assert.equal(f.active.size, 2); assert.equal(f.st.sending, true);
  assert.equal(f.timers.size, 0);
  f.st.submissionAbort.abort();
  assert.equal(await pending, false); await tick();
  assert.equal(f.st.sending, false); assert.equal(f.sends.length, 0); assert.equal(f.active.size, 0);
  assert.equal(f.st.files.length, 8); assert.equal(f.input.value, 'Original eight-image request');
  assert.equal(f.timers.size, 0); assert.match(f.errors.at(-1), /取消本次等待.*尚未确认后端停止/);
});

test('canceling an old submission cannot overwrite the draft in a new view', async () => {
  const f = composerFixture(), pending = f.env.submit(); await tick();
  f.env.viewKey = 'new-view'; f.input.value = 'New view draft';
  f.st.submissionAbort.abort(); assert.equal(await pending, false); await tick();
  assert.equal(f.input.value, 'New view draft'); assert.equal(f.sends.length, 0);
  assert.equal(f.recoveries.length, 1); assert.equal(f.recoveries[0].submitted.rawText, 'Original eight-image request');
  assert.equal(f.st.receiptSessionId, null);
});

test('canceling a submitted task wait keeps the draft and exposes the original session for receipt checking', async () => {
  const f = composerFixture(); f.st.files = [];
  let options, calls = 0;
  f.env.M.send = (_id, _body, opts) => { calls++; options = opts; return new Promise(() => {}); };
  const pending = f.env.submit(); await tick();
  assert.equal(f.st.submitStage, '等待任务受理');
  assert.ok(options.signal); f.st.submissionAbort.abort();
  assert.equal(await pending, false); assert.equal(calls, 1); assert.equal(options.signal.aborted, true);
  assert.equal(f.st.receiptSessionId, 'original-session');
  assert.equal(f.input.value, 'Original eight-image request');
  assert.match(f.errors.at(-1), /结果待核对/); assert.equal(f.st.sending, false);
});

test('normal submission stages do not add a waiting footer or progress banner', async () => {
  const f = composerFixture(), pending = f.env.submit(); await tick();
  const composer = read('composer.js'), start = composer.indexOf('    function renderFoot()'), end = composer.indexOf('    function placeholder()', start);
  const env = { st: f.st, footEl: { innerHTML: '' }, esc: String };
  vm.runInNewContext(composer.slice(start, end) + '\nthis.render=renderFoot;', env); env.render();
  assert.equal(env.footEl.innerHTML, '');
  f.st.submissionAbort.abort(); assert.equal(await pending, false);
});

test('late upload results after cancel cannot revive a spinner, advance the old stage or submit', async () => {
  const f = composerFixture(), late = [];
  f.env.M.upload = () => new Promise(resolve => late.push(resolve)); // Deliberately ignores abort.
  const pending = f.env.submit(); await tick(); assert.equal(late.length, 2);
  f.st.submissionAbort.abort(); assert.equal(await pending, false);
  const status = f.files.slice(0, 2).map(file => file.status);
  assert.deepEqual(status, ['error', 'error']);
  late.forEach((resolve, i) => resolve({ id: 'late-' + i, kind: 'image' })); await tick();
  assert.deepEqual(f.files.slice(0, 2).map(file => file.status), status);
  assert.equal(f.files[0].id, undefined); assert.equal(f.st.submitStage, '');
  assert.equal(f.timers.size, 0); assert.equal(f.sends.length, 0);
});

test('a former upload failure cannot overwrite a newer successful attempt of the same file', async () => {
  const f = composerFixture(), attempts = [];
  f.env.M.upload = () => new Promise((resolve, reject) => attempts.push({ resolve, reject }));
  const controller = new AbortController(), file = f.files[0];
  const old = f.env.upload(file, 'original-session', controller.signal); controller.abort();
  const current = f.env.upload(file, 'original-session', new AbortController().signal);
  attempts[1].resolve({ id: 'new-attempt', kind: 'image' }); await current;
  attempts[0].reject(Error('late old failure')); await old;
  assert.equal(file.id, 'new-attempt'); assert.equal(file.status, 'ready'); assert.equal(f.errors.length, 0);
});

test('the real task resume route has the same bounded submission transport as ordinary tasks', async () => {
  const f = apiFixture(), state = observe(f.MH.api.post('/api/tasks/paused-task/resume', {}));
  assert.deepEqual([...f.timers.values()].map(timer => timer.ms), [60000]);
  f.deadline(); await tick(); assert.equal(state.error.code, 'LOCAL_REQUEST_TIMEOUT');
});

test('FileReader cancellation settles once, aborts the reader and removes its deadline', async () => {
  const f = apiFixture(), controller = new AbortController();
  const state = observe(f.MH.api.fileToBase64({ name: 'synthetic.png' }, { signal: controller.signal }));
  const lateLoad = f.readers[0].onload;
  controller.abort(); await tick(); assert.equal(state.error.name, 'AbortError');
  assert.equal(f.readers[0].aborted, true); assert.equal(f.timers.size, 0);
  f.readers[0].result = 'data:image/png;base64,late'; lateLoad(); await tick();
  assert.equal(state.value, undefined); assert.equal(state.error.name, 'AbortError');
});

test('the user can explicitly submit the retained eight files after cancel without reselecting or replacing File objects', async () => {
  const f = composerFixture(), originalFiles = f.files.map(file => file.file), first = f.env.submit(); await tick();
  f.st.submissionAbort.abort(); assert.equal(await first, false); await tick();
  assert.equal(f.sends.length, 0); assert.equal(f.files.filter(file => file.status === 'error').length, 2);
  assert.equal(await finishUploads(f), 4);
  assert.equal(f.sends.length, 1);
  assert.deepEqual(f.sends[0].body.attachments, originalFiles.map(file => 'attachment-' + file.index));
  assert.equal(f.files.length, 8);
  originalFiles.forEach((file, i) => assert.equal(f.files[i].file, file, 'model receives the same File identity for idempotent upload retry'));
});

function homeFixture(reuse = false) {
  const f = composerFixture(), composer = read('composer.js'), creates = [], patches = [];
  const existing = { id: 'original-session', title: '新会话', project: f.st.project, engine: 'codex', executionMode: 'project', messages: [] };
  const M = f.env.M;
  M.sessions = reuse ? [existing] : []; M.normalizeExecutionMode = (_engine, mode) => mode;
  M.sessionTasks = M.sessionWorkflows = () => []; M.session = id => M.sessions.find(session => session.id === id);
  M.createSession = async (body, options) => {
    creates.push({ body, options }); const session = { ...existing, ...body }; M.sessions.push(session); return session;
  };
  M.patchSession = (id, body) => { patches.push({ id, body }); return new Promise(() => {}); };
  f.st.files = []; f.st.draftSession = null;
  Object.assign(f.env, { thread: false, getSession: () => null, projectPathKey: value => value, cs: { draft: f.input.value }, homeDraft: null, draftOwner: {} });
  f.env.MH.go = () => {}; f.env.MH.save = () => {};
  vm.runInNewContext(composer.slice(composer.indexOf('    async function ensureSession('), composer.indexOf('    function submissionContextKey()')) + '\nthis.ensureSession=ensureSession;', f.env);
  return { ...f, creates, patches, existing };
}

test('a never-resolving title PATCH cannot delay task acceptance; new title travels atomically with create', async () => {
  const f = homeFixture(), state = observe(f.env.submit()); await tick();
  assert.equal(state.settled, true); assert.equal(state.value, true);
  assert.equal(f.creates[0].body.title, 'Original eight-image request');
  assert.ok(f.creates[0].options.signal);
  assert.equal(f.sends.length, 1); assert.equal(f.patches.length, 0);
});

test('cancel before session creation completes does not dispatch or let the late session adopt the current draft', async () => {
  const f = homeFixture(); let finish, options;
  f.env.M.createSession = (body, opts) => { options = opts; return new Promise(resolve => { finish = () => resolve({ id: 'late-session', ...body }); }); };
  const pending = f.env.submit(); await tick();
  assert.ok(options?.signal); f.st.submissionAbort.abort(); assert.equal(await pending, false);
  finish(); await tick();
  assert.equal(f.sends.length, 0); assert.equal(f.patches.length, 0); assert.equal(f.st.draftSession, null);
  assert.equal(f.input.value, 'Original eight-image request'); assert.equal(options.signal.aborted, true);
});

test('reusing an empty session issues no title PATCH and task acknowledgement cannot clear a newer draft or hand-edited title', async () => {
  const f = homeFixture(true); let acknowledge;
  f.env.M.send = (id, body) => new Promise(resolve => { f.sends.push({ id, body }); acknowledge = () => resolve({ id: 'accepted' }); });
  const pending = f.env.submit(); await tick();
  assert.equal(f.sends.length, 1); assert.equal(f.patches.length, 0); assert.equal(f.creates.length, 0);
  f.input.value = 'New draft after clicking submit'; f.existing.title = 'User renamed title';
  acknowledge(); assert.equal(await pending, true); await tick();
  assert.equal(f.input.value, 'New draft after clicking submit'); assert.equal(f.existing.title, 'User renamed title');
  assert.equal(f.sends[0].body.text, 'Original eight-image request'); assert.equal(f.patches.length, 0);
});

test('the existing bare task submission alias has the same bounded local acceptance wait', async () => {
  const f = apiFixture(), state = observe(f.MH.api.post('/api/tasks', { sessionId: 's', text: 'goal' }));
  assert.deepEqual([...f.timers.values()].map(timer => timer.ms), [60000]);
  f.deadline(); await tick(); assert.equal(state.error.code, 'LOCAL_REQUEST_TIMEOUT');
});

test('an unresolved queue recall blocks submission before uploading or consuming the retained draft', async () => {
  const f = composerFixture(), originalFiles = f.files.slice();
  f.env.opts.sessionId = 'original-session';
  f.env.pendingRecalls.set('original-session', { taskId: 'queued', state: 'unknown' });
  await f.env.submit();
  assert.equal(f.active.size, 0); assert.equal(f.sends.length, 0);
  assert.equal(f.input.value, 'Original eight-image request');
  assert.ok(f.files.every((file, index) => file === originalFiles[index] && file.status === 'pending'));
  assert.match(f.errors.at(-1), /撤回内容尚未恢复/);
});
