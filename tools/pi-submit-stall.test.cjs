'use strict';

// Production api -> model -> composer submission/upload/render functions.
// Browser FileReader, clock and HTTP transport are synthetic system boundaries.
// No browser, server, native process, config, credential or inference is used.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const child = require('node:child_process');
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) child[name] = () => { throw Error('PI_SUBMISSION_NO_PROCESS:' + name); };
globalThis.fetch = () => { throw Error('PI_SUBMISSION_NO_EXTERNAL_FETCH'); };
const read = file => fs.readFileSync(path.join(__dirname, '../v05/js', file), 'utf8');
const composer = read('composer.js');
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
const goal = 'SYNTHETIC_EIGHT_IMAGE_HOME_SUBMISSION';
const tick = () => new Promise(setImmediate);
const plain = value => JSON.parse(JSON.stringify(value));
function section(a, b) {
  const start = composer.indexOf(a), end = composer.indexOf(b, start);
  assert.ok(start >= 0 && end > start, 'production boundary exists: ' + a);
  return composer.slice(start, end);
}
function storage() {
  const values = new Map();
  return { getItem: key => values.get(key) || null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
}
function clock() {
  let now = 0, next = 0; const timers = new Map();
  return {
    timers, setTimeout(fn, ms) { const id = ++next; timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn }); return id; },
    clearTimeout(id) { timers.delete(id); },
    async advance(ms) {
      const target = now + ms;
      for (let n = 0; n < 1000; n++) {
        const first = [...timers].filter(([, value]) => value.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!first) { now = target; await tick(); return; }
        timers.delete(first[0]); now = first[1].at; first[1].fn(); await tick();
      }
      assert.fail('synthetic deadline did not converge');
    },
  };
}
async function until(predicate) {
  for (let n = 0; n < 1000; n++) { if (predicate()) return; await tick(); }
  assert.ok(predicate(), 'submission reaches the requested fault boundary');
}
function fixture(t, phase) {
  const time = clock(), readers = [], uploads = [], requests = [], accepted = new Map(), events = [], navigation = [], releases = [], pendingUploads = [];
  let activeUploads = 0, maxUploads = 0, uidSequence = 0;
  const reply = (body, status = 200) => ({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: async () => body });
  const hold = () => new Promise(resolve => releases.push(() => resolve(reply({ error: 'SYNTHETIC_FIXTURE_CLEANUP' }, 503))));
  const session = { id: 'synthetic-pi-home', title: '新会话', engine: 'pi', model: 'synthetic-vision', sourceConnectionId: 'synthetic-source', sourceConnectionRevision: 1,
    executionMode: 'read-only', project: 'D:/synthetic-empty-project', messages: [], draft: goal, draftAttachments: [] };
  class Reader {
    constructor() { readers.push(this); }
    readAsDataURL(file) {
      this.file = file;
      if (phase === 'read' && file.name === 'synthetic-8.png') return;
      queueMicrotask(() => { this.result = 'data:image/png;base64,' + png; this.onload?.(); });
    }
    abort() { this.aborted = true; this.onabort?.(); }
  }
  const fetch = async (route, init) => {
    assert.match(route, /^\/api\//, 'memory HTTP accepts only this fixture API');
    const body = init.body ? JSON.parse(init.body) : null;
    if (route.endsWith('/attachments') && init.method === 'POST') {
      uploads.push({ route, body, signal: init.signal });
      assert.equal(body.data, png, 'each upload has the original synthetic PNG bytes');
      if (phase === 'upload' && body.name === 'synthetic-8.png') return hold();
      const metadata = { id: 'a_' + String(uploads.length).padStart(16, '0'), name: body.name, mime: 'image/png', bytes: Buffer.from(png, 'base64').length, kind: 'image' };
      if (phase === 'waves') return new Promise(resolve => {
        activeUploads++; maxUploads = Math.max(maxUploads, activeUploads);
        const finish = status => { activeUploads--; resolve(status === 201 ? reply(metadata, 201) : reply({error: 'SYNTHETIC_UPLOAD_REJECTED'}, status)); };
        pendingUploads.push(finish); releases.push(() => { if (pendingUploads.includes(finish)) { pendingUploads.splice(pendingUploads.indexOf(finish), 1); finish(503); } });
      });
      return reply(metadata, 201);
    }
    if (route.endsWith('/tasks') && init.method === 'POST') {
      requests.push({ route, body, signal: init.signal });
      if (phase === 'metadata') return hold(); // server is still before acceptance
      if (!accepted.has(body.clientRequestId)) accepted.set(body.clientRequestId, { id: 'synthetic-task-' + (accepted.size + 1), sessionId: session.id, status: 'queued', input: body });
      const task = accepted.get(body.clientRequestId);
      if (phase === 'receipt' && requests.length === 1) return { ...reply({}, 202), json: () => new Promise((resolve, reject) => releases.push(() => reject(Error('SYNTHETIC_FIXTURE_CLEANUP')))) };
      return reply({ task }, 202);
    }
    if (route === '/api/sessions/' + session.id && init.method === 'PATCH') return reply(Object.assign(session, body));
    throw Error('UNEXPECTED_MEMORY_HTTP:' + init.method + ':' + route);
  };
  const MH = { emit: (name, value) => events.push({ name, value }), toast() {}, save() {}, go: route => navigation.push(route), esc: value => String(value ?? ''),
    icon: () => '', uid: prefix => prefix + '-synthetic-' + (++uidSequence), state: { compose: {} } };
  const env = vm.createContext({ window: { MH, sessionStorage: storage(), crypto: webcrypto }, localStorage: storage(),
    TextEncoder, URL, AbortController, FileReader: Reader, fetch, queueMicrotask, document: { addEventListener() {} },
    setTimeout: time.setTimeout, clearTimeout: time.clearTimeout, setInterval: () => 1, clearInterval() {} });
  vm.runInContext(read('api.js'), env); vm.runInContext(read('model.js'), env);
  const M = MH.model;
  M.sessions = [session]; M.kick = () => {}; let requestId = 0;
  M.newRequestId = () => 'synthetic-submission-' + (++requestId);
  M.connection = () => ({ capabilities: { image: true } });
  M.agents = () => [{ id: 'pi', state: 'ready' }];
  M.modelSource = () => ({ id: 'synthetic-source', revision: 1, enabled: true, models: [{ id: 'synthetic-vision', input: ['text', 'image'] }] });
  M.modelInfo = () => null; M.piBindingLocked = () => false;
  M.checkedExecutionMode = (_engine, mode) => mode; M.normalizeExecutionMode = (_engine, mode) => mode;
  M.nativeHistoryReadOnly = () => false;
  vm.runInContext(composer.replace(/\}\)\(\);\s*$/, 'window.composerHelpers={createAttachmentPreviews,attKind,fileKind,isImageAttachment,imageInputState,imageProblem,projectPathKey};})();'), env);
  const st = { local: false, sending: false, target: { kind: 'agent', id: 'pi' }, mode: 'read-only', project: session.project, model: session.model,
    sourceConnectionId: session.sourceConnectionId, sourceConnectionRevision: 1, effort: null, files: [], refs: [], skillNames: [], mcpServerNames: [], draftSession: null };
  const input = { value: goal }, filesEl = { innerHTML: '', hidden: true };
  Object.assign(env, env.window.composerHelpers, { MH, M, st, input, filesEl, esc: MH.esc, bytes: value => String(value), thread: false, local: false, opts: {},
    el: { isConnected: true }, cs: MH.state.compose, draftOwner: {}, recoveryKey: 'synthetic-recovery', failedSubmissions: new Map(), localDrafts: new Map(),
    getSession: () => st.draftSession ? session : null, parseBasicCommand: () => null, steerable: () => false, curMember: () => null,
    spaceOf: () => null, teamById: () => null, SP: null, firstUsableAgent: () => 'pi',
    renderAll: () => env.renderFiles(), renderBar() {}, setError: message => { st.error = message || ''; }, closeMention() {}, grow() {},
    persistDraft() {}, rememberDraft() { MH.state.compose.draft = input.value; }, threadChoices: new Map(), draftTimer: null,
    ATT_MAX_FILE: 4 * 1024 * 1024, ATT_MAX_COUNT: 8, ATT_MAX_TOTAL: 12 * 1024 * 1024 });
  vm.runInContext(section('    const attachmentPreviews = createAttachmentPreviews();', '    function renderFoot()') +
    section('    function addFiles(list)', '    async function removeFile(key)') +
    section('    async function ensureSession(o)', '    /* ---------- 来源设置改过之后') +
    section('    /* ---------- 发送 ---------- */', '    /* ---------- 事件 ---------- */') +
    '\nthis.addFiles=addFiles;this.submit=submit;this.renderFiles=renderFiles;', env);
  const files = Array.from({ length: 8 }, (_, index) => ({ name: `synthetic-${index + 1}.png`, type: 'image/png', size: Buffer.from(png, 'base64').length }));
  env.addFiles(files);
  assert.equal(st.files.length, 8);
  assert.equal(new Set(st.files.map(file => file.key)).size, 8);
  const state = { settled: false };
  const run = () => { const promise = env.submit(); promise.then(value => Object.assign(state, { settled: true, value }), error => Object.assign(state, { settled: true, error })); return promise; };
  t.after(async () => {
    for (const reader of readers) if (!reader.result) reader.onerror?.();
    for (const release of releases) release();
    await tick(); time.timers.clear();
  });
  return { time, st, input, filesEl, files, state, run, readers, uploads, requests, accepted, navigation, session, events,
    get activeUploads() {return activeUploads;}, get maxUploads() {return maxUploads;},
    releaseWave(fail = false) {const batch = pendingUploads.splice(0); batch.forEach((finish, index) => finish(fail && index === 0 ? 503 : 201));} };
}

for (const phase of ['read', 'upload', 'metadata']) test(`eight Pi images recover from a stalled ${phase} phase without clearing the draft or inventing acceptance`, async t => {
  const f = fixture(t, phase); f.run();
  await until(() => phase === 'read' ? f.readers.length === 8 : phase === 'upload' ? f.uploads.length === 8 : f.requests.length === 1);
  assert.equal(f.st.sending, true); assert.equal(f.accepted.size, 0);
  assert.equal(f.input.value, ''); assert.equal(f.st.files.length, 0); assert.equal(f.filesEl.innerHTML, '');
  assert.equal(f.st.submissionCapture.rawText, goal); assert.equal(f.st.submissionCapture.files.length, 8);
  assert.ok(f.st.submissionCapture.files.every((file, index) => file.file === f.files[index]), 'the exact original Files survive visual clearing');
  assert.deepEqual(f.navigation, ['#/task/synthetic-pi-home'], 'the real session opens before upload or task receipt');
  await f.time.advance(300000); await tick();
  assert.equal(f.state.settled, true, 'a five-minute local stall must release the submit operation');
  assert.equal(f.st.sending, false); assert.equal(f.input.value, goal); assert.equal(f.st.files.length, 8);
  assert.doesNotMatch(f.filesEl.innerHTML, /class="spinner/, 'timed-out file chips must not retain a permanent spinner');
  assert.equal(f.accepted.size, 0); assert.equal(f.requests.length, phase === 'metadata' ? 1 : 0);
  assert.deepEqual(f.navigation, ['#/task/synthetic-pi-home']); assert.match(f.st.error, /读取|上传|受理|回执|超时|核对/);
});

test('eight accepted Pi images with a missing receipt keep an unknown result and one task across explicit retry', async t => {
  const f = fixture(t, 'receipt'); f.run();
  await until(() => f.accepted.size === 1); await f.time.advance(300000); await tick();
  assert.equal(f.state.settled, true, 'missing 202 JSON must not leave the home button spinning forever');
  assert.equal(f.st.sending, false); assert.equal(f.input.value, goal); assert.equal(f.st.files.length, 8);
  assert.equal(f.requests.length, 1); assert.equal(f.accepted.size, 1); assert.deepEqual(f.navigation, ['#/task/synthetic-pi-home']);
  assert.match(f.st.error, /回执|核对|受理结果/); assert.doesNotMatch(f.st.error, /模型.*失败|未发送到模型/);
  const firstId = f.requests[0].body.clientRequestId;
  await f.run();
  assert.equal(f.accepted.size, 1, 'an explicit identical retry must not create another task');
  assert.ok(f.requests.every(request => request.body.clientRequestId === firstId));
});

test('eight normal Pi image uploads submit the exact eight attachment IDs once and then open the thread', async t => {
  const f = fixture(t, 'normal'); assert.equal(await f.run(), true);
  assert.equal(f.uploads.length, 8); assert.equal(f.requests.length, 1); assert.equal(f.accepted.size, 1);
  assert.deepEqual(plain(f.requests[0].body.attachments), Array.from({ length: 8 }, (_, index) => 'a_' + String(index + 1).padStart(16, '0')));
  assert.equal(f.input.value, ''); assert.equal(f.st.files.length, 0); assert.equal(f.st.sending, false);
  assert.deepEqual(f.navigation, ['#/task/synthetic-pi-home']); assert.equal(f.time.timers.size, 0);
});

test('eight image uploads advance in four bounded two-file waves before one task is accepted', async t => {
  const f = fixture(t, 'waves'), pending = f.run();
  for (let wave = 0; wave < 4; wave++) {
    await until(() => f.uploads.length === (wave + 1) * 2);
    assert.equal(f.activeUploads, 2); assert.equal(f.requests.length, 0);
    assert.equal(f.input.value, ''); assert.equal(f.st.files.length, 0);
    assert.equal(f.st.submissionCapture.rawText, goal); assert.equal(f.st.submissionCapture.files.length, 8);
    assert.deepEqual(f.navigation, ['#/task/synthetic-pi-home']);
    f.releaseWave();
  }
  assert.equal(await pending, true);
  assert.equal(f.maxUploads, 2); assert.equal(f.uploads.length, 8); assert.equal(f.requests.length, 1); assert.equal(f.accepted.size, 1);
});

test('a rejected first upload wave stops later files and task dispatch while preserving all eight files', async t => {
  const f = fixture(t, 'waves'), pending = f.run();
  await until(() => f.uploads.length === 2); f.releaseWave(true);
  assert.equal(await pending, false);
  assert.equal(f.uploads.length, 2, 'remaining six files must not continue uploading after rejection');
  assert.equal(f.requests.length, 0); assert.equal(f.accepted.size, 0);
  assert.equal(f.input.value, goal); assert.equal(f.st.files.length, 8); assert.equal(f.st.sending, false);
  assert.equal(f.st.files.filter(file => file.status === 'pending').length, 6);
  assert.match(f.st.error, /上传失败|SYNTHETIC_UPLOAD_REJECTED/);
});
