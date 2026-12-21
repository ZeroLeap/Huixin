'use strict';
// Synthetic capability/HTTP boundary. No CLI, model, network or real attachments.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../v05/js/composer.js'), 'utf8');
const submitSource = source.slice(source.indexOf('    async function submit(sendOptions)'), source.indexOf('    /* ---------- 事件 ---------- */'));
const copy = value => JSON.parse(JSON.stringify(value));
function fixture(capabilities = {}, engine = 'antigravity') {
  const sends = [], workflows = [], errors = [], caps = { [engine]: capabilities };
  const team = { id: 't', name: 'Image team', steps: [{ engine, model: 'vision', executionMode: 'project' }] };
  const history = { id: 'image-session', title: 'Image fixture' };
  const M = {
    connection: id => ({ capabilities: caps[id] || {} }), teams: () => [team], agents: () => [],
    checkedExecutionMode: (_engine, mode) => mode, modelSource: () => ({ models: [{ id: 'vision', input: ['text', 'image'] }, { id: 'plain', input: ['text'] }] }),
    modelInfo: () => null, send: async (id, body) => { sends.push({ id, body: copy(body) }); },
    createWorkflow: async body => { workflows.push(copy(body)); },
  };
  const MH = { model: M, esc: String, icon: () => '', engineName: id => id, toast: () => {}, uid: () => 'synthetic-file-key' };
  const context = vm.createContext({ window: { MH }, URL, AbortController });
  vm.runInContext(source.replace(/\}\)\(\);\s*$/, 'window.helpers={imageInputState,imageProblem,isImageAttachment};})();'), context);
  const st = { target: { kind: 'agent', id: engine }, model: 'vision', mode: 'project', project: 'D:/synthetic',
    files: [{ key: 'f', id: 'synthetic-image', name: 'fixture.png', kind: 'image', status: 'ready' }], refs: [], skillNames: [], mcpServerNames: [] };
  const input = { value: 'inspect the attached image' }, noop = () => {};
  const env = { M, MH, st, input, thread: true, opts: {}, el: { isConnected: true },
    ...context.window.helpers, getSession: () => history, parseBasicCommand: () => null, steerable: () => false,
    teamById: () => team, curMember: () => null, spaceOf: () => null, submissionContextKey: () => 'same-image-view',
    setError: value => errors.push(value), closeMention: noop, renderAll: noop, renderFiles: noop, renderBar: noop, grow: noop, rememberDraft: noop, persistDraft: noop,
    threadChoices: new Map(), failedSubmissions: new Map(), draftTimer: null, clearTimeout: noop };
  vm.runInNewContext(submitSource + '\nthis.submit=submit;', env);
  return { env, M, st, input, caps, team, sends, workflows, errors, helpers: context.window.helpers };
}

test('ACP upload plus negotiation permits an attempt without claiming negotiated image support', async () => {
  for (const engine of ['grok', 'kimi2', 'claude', 'antigravity']) {
    const caps = { image: false, imageUpload: true, imageRequiresNegotiation: true };
    const f = fixture(caps, engine);
    assert.deepEqual(copy(f.helpers.imageInputState(engine, 'vision')), { supported: true, reason: 'negotiation' });
    assert.equal(await f.env.submit(), true);
    assert.equal(f.sends.length, 1);
    assert.deepEqual(f.sends[0].body.attachments, ['synthetic-image']);
    assert.equal(f.input.value, ''); assert.equal(f.st.files.length, 0);
    assert.equal(caps.image, false, 'frontend must not promote an unnegotiated capability');
  }
});

test('old and incomplete capability contracts still reject before sending and retain the image', async () => {
  for (const caps of [{ image: false }, {}, { image: false, imageUpload: true }, { image: false, imageRequiresNegotiation: true },
    { image: false, imageUpload: 'true', imageRequiresNegotiation: true }]) {
    const f = fixture(caps), original = f.st.files[0];
    await f.env.submit();
    assert.equal(f.sends.length, 0); assert.equal(f.input.value, 'inspect the attached image');
    assert.equal(f.st.files[0], original); assert.match(f.errors.at(-1), /草稿和附件已保留/);
  }
});

test('staged image uploads through the existing attachment path and reaches queue preflight', async () => {
  const f = fixture({ imageUpload: true, imageRequiresNegotiation: true });
  const uploads = [];
  f.st.files = []; f.env.local = false;
  f.M.session = f.env.getSession;
  f.M.upload = async (id, file) => { uploads.push({ id, file }); return { id: 'uploaded-image', kind: 'image' }; };
  const attachments = source.slice(source.indexOf('    function addFiles(list)'), source.indexOf('    async function removeFile(key)'));
  Object.assign(f.env, { ATT_MAX_FILE: 4 * 1024 * 1024, ATT_MAX_TOTAL: 12 * 1024 * 1024, ATT_MAX_COUNT: 8,
    attKind: () => 'image', fileKind: () => 'image', attachmentUploads: new Map() });
  vm.runInNewContext(attachments + '\nthis.addFiles=addFiles;', f.env);
  const file = { name: 'synthetic.png', size: 5, type: 'image/png' };
  f.env.addFiles([file]); await new Promise(setImmediate);
  assert.equal(uploads.length, 1); assert.equal(uploads[0].file, file);
  assert.equal(f.st.files[0].status, 'ready');
  assert.equal(await f.env.submit(), true);
  assert.deepEqual(f.sends[0].body.attachments, ['uploaded-image']);
});

for (const status of [400, 412]) test(`exact backend image preflight rejection ${status} retains draft/files and queues nothing`, async () => {
  const f = fixture({ image: false, imageUpload: true, imageRequiresNegotiation: true });
  const attempts = [], original = f.st.files[0];
  f.M.send = async (id, body) => { attempts.push({ id, body: copy(body) }); throw Object.assign(Error('当前接入未协商支持图片；图片未发送'), { status }); };
  assert.equal(await f.env.submit(), false);
  assert.equal(attempts.length, 1, 'must reach exact-binding backend preflight');
  assert.equal(f.sends.length, 0); assert.equal(f.input.value, 'inspect the attached image');
  assert.equal(f.st.files[0], original); assert.equal(original.status, 'ready');
  assert.equal(f.st.sending, false); assert.match(f.errors.at(-1), /未协商支持图片/);
});

test('teams allow pending ACP negotiation per step while retaining precise Pi and legacy transport checks', async () => {
  const f = fixture({ image: false, imageUpload: true, imageRequiresNegotiation: true });
  f.st.target = { kind: 'team', id: 't' };
  assert.equal(await f.env.submit(), true); assert.equal(f.workflows.length, 1);
  assert.deepEqual(f.workflows[0].attachments, ['synthetic-image']);
  f.caps.pi = { image: true }; f.team.steps.push({ engine: 'pi', model: 'plain', sourceConnectionId: 's' });
  assert.match(f.helpers.imageProblem({ kind: 'team', id: 't' }), /第 2 位成员（pi）.*仅文字/);
  f.team.steps[1] = { engine: 'dsh' }; f.caps.dsh = { image: false };
  assert.match(f.helpers.imageProblem({ kind: 'team', id: 't' }), /第 2 位成员（dsh）/);
});

test('Pi ignores ACP negotiation flags when its image transport is disabled', () => {
  const f = fixture({ image: false, imageUpload: true, imageRequiresNegotiation: true }, 'pi');
  assert.equal(f.helpers.imageInputState('pi', 'vision', 's').supported, false);
  assert.equal(f.helpers.imageInputState('pi', 'vision', 's').reason, 'transport');
});
