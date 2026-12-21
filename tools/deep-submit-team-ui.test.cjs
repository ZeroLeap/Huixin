'use strict';
// Real composer submission functions, synthetic async source service and UI.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const read = name => fs.readFileSync(path.join(__dirname, '../v05/js', name), 'utf8');
const copy = value => JSON.parse(JSON.stringify(value));
const composer = read('composer.js');
function section(start, end) { const a = composer.indexOf(start), b = composer.indexOf(end, a); assert.ok(a >= 0 && b > a); return composer.slice(a, b); }
const functions = section('    function stepResourceKey(', '    function openPromptMenu(')
  + section('    async function ensureSession(o)', '    /* ---------- 来源设置改过之后')
  + section('    async function submit(sendOptions)', '    /* ---------- 事件 ---------- */');
function fixture() {
  const creates = [], workflows = [], navigation = [], errors = [], toasts = [];
  const spaces = { A: { id: 'A' }, B: { id: 'B' } }; let space = spaces.A, release, reject;
  const sources = new Promise((resolve, no) => { release = resolve; reject = no; });
  const st = { local: false, sending: false, target: { kind: 'team', id: 'team' }, project: 'D:/same project', memberId: null,
    files: [], refs: [], skillNames: [], mcpServerNames: ['mh_browser'], model: null, effort: null, mode: 'project', draftSession: null };
  const input = { value: 'A original goal' }, el = { isConnected: true };
  const team = { id: 'team', name: 'Frozen team', steps: [{ engine: 'pi', model: 'frozen-model', effort: 'high', executionMode: 'project', sourceConnectionId: 'source-A', sourceConnectionRevision: 1, instruction: 'original instruction' }] };
  const M = { settings: {}, sessions: [], checkedExecutionMode: (_engine, mode) => mode, normalizeExecutionMode: (_engine, mode) => mode,
    session: id => M.sessions.find(s => s.id === id), sessionTasks: () => [], sessionWorkflows: () => [], piBindingLocked: () => false, modelSource: () => ({ revision: 1 }),
    loadModelSources: () => sources,
    createSession: async body => { creates.push(copy(body)); const s = { id: 'created', title: 'TEST', messages: [], ...body }; M.sessions.push(s); return s; },
    createWorkflow: async body => { workflows.push(copy(body)); return body; } };
  const noop = () => {};
  let sequence = 0;
  const buttons = new Map();
  const env = { M, st, input, el, thread: false, local: false, opts: {}, cs: { draft: input.value }, homeDraft: null, draftOwner: 'owner', draftTimer: null,
    failedSubmissions: new Map(), recoveryKey: 'owner', esc: String,
    threadChoices: new Map(), localDrafts: new Map(),
    extRecords: new Map([['pi', { data: { status: 'ready' } }]]),
    resourceByName: (kind, name) => kind === 'mcp' && name === 'mh_browser' ? { engines: ['pi'] } : undefined,
    SP: { byId: id => spaces[id], engineInSpace: () => true, folderInSpace: () => true, member: () => null },
    spaceOf: () => space, getSession: () => null, projectPathKey: value => value, firstUsableAgent: () => 'pi', teamById: () => team,
    parseBasicCommand: () => null, steerable: () => false, curMember: () => null, isImageAttachment: () => false,
    setError: message => errors.push(message), closeMention: noop, renderAll: noop, rememberDraft: noop, persistDraft: noop, grow: noop,
    clearTimeout: noop,
    MH: { _teams: { spaceMember: () => null, effectiveSpaceStep: step => ({ ...step }), teamSourceProblem: () => null },
      uid: () => 'fixture-submit-' + (++sequence),
      modal: cfg => cfg.onMount({ querySelector: selector => ({ addEventListener: (_, fn) => buttons.set(selector, fn) }) }, noop),
      go: (...args) => navigation.push(args), toast: message => toasts.push(message), save: noop },
  };
  vm.runInNewContext(functions + '\nthis.submit=submit;', env);
  return { env, st, input, el, team, creates, workflows, navigation, errors, toasts, release, reject, spaces, switchSpace: id => { space = spaces[id]; },
    restore: id => { env.showFailedSubmission(id); buttons.get('[data-submission-restore]')(); } };
}

for (const mode of ['switch-space', 'unmount']) {
  test(`Pi team submission retains original ownership/configuration across ${mode}`, async () => {
    const f = fixture(), pending = f.env.submit();
    if (mode === 'switch-space') {
      // A/B allow the same directory, which is the audited conditional case.
      f.switchSpace('B'); f.input.value = 'B new draft'; f.st.memberId = 'B-member'; f.st.model = 'B-model';
    } else f.el.isConnected = false;
    f.team.steps[0].model = 'MUTATED_TEAM_MODEL';
    f.release(); assert.equal(await pending, true);
    assert.equal(f.creates[0].spaceId, 'A');
    assert.equal(f.creates[0].project, 'D:/same project');
    assert.equal(f.workflows[0].goal, 'A original goal');
    assert.equal(f.workflows[0].steps[0].model, 'frozen-model');
    assert.equal(f.workflows[0].steps[0].sourceConnectionId, 'source-A');
    assert.equal(f.navigation.length, 0);
    if (mode === 'switch-space') { assert.equal(f.input.value, 'B new draft'); assert.equal(f.st.draftSession, null); assert.deepEqual(copy(f.st.mcpServerNames), ['mh_browser']); }
  });
}

test('unchanged Pi team view submits normally and keeps managed browser selection', async () => {
  const f = fixture(), pending = f.env.submit(); f.release();
  assert.equal(await pending, true);
  assert.equal(f.creates[0].spaceId, 'A');
  assert.equal(f.workflows.length, 1); assert.equal(f.input.value, '');
  assert.deepEqual(copy(f.st.mcpServerNames), ['mh_browser']);
  assert.equal(f.navigation.length, 1);
});

test('a source-refresh failure after switching space keeps the current draft and does not create either workflow', async () => {
  const f = fixture(), pending = f.env.submit();
  f.switchSpace('B'); f.input.value = 'B new draft';
  f.reject(Error('SYNTHETIC_SOURCE_UNAVAILABLE'));
  assert.equal(await pending, false);
  assert.equal(f.creates.length, 0); assert.equal(f.workflows.length, 0);
  assert.equal(f.input.value, 'B new draft');
  assert.match(f.toasts.at(-1), /原稿已暂存/);
  assert.equal(f.env.failedSubmissions.get('fixture-submit-1').submitted.rawText, 'A original goal');
  f.switchSpace('A'); f.input.value = ''; f.restore('fixture-submit-1');
  f.env.M.loadModelSources = async () => [];
  assert.equal(await f.env.submit(), true);
  assert.equal(f.env.failedSubmissions.size, 0, 'an accepted retry retires the matching failed draft');
});

test('removing the original space cannot silently reroute an accepted submission into the new space', async () => {
  const f = fixture(), pending = f.env.submit();
  f.switchSpace('B'); delete f.spaces.A; f.release();
  assert.equal(await pending, false);
  assert.equal(f.creates.length, 0); assert.equal(f.workflows.length, 0);
  assert.equal(f.input.value, '', 'the deleted space cannot restore its draft into the new space');
  assert.equal(f.env.failedSubmissions.get('fixture-submit-1').submitted.rawText, 'A original goal');
  assert.match(f.env.failedSubmissions.get('fixture-submit-1').error, /所属的团队空间已不可用/);
});

test('failed draft recovery uses an opaque string identity while the draft owner remains an object', async () => {
  const f = fixture(); f.env.draftOwner = {}; f.env.recoveryKey = 'opaque-recovery-id';
  const pending = f.env.submit(); f.switchSpace('B'); f.input.value = 'B new draft';
  f.reject(Error('source failure')); assert.equal(await pending, false);
  const key = [...f.env.failedSubmissions.keys()][0];
  assert.equal(typeof key, 'string'); assert.equal(key, 'fixture-submit-1');
  assert.equal(f.env.failedSubmissions.get(key).submitted.rawText, 'A original goal');
});

for (const field of ['target', 'memberId', 'model', 'sourceConnectionId', 'mode']) {
  test(`changing ${field} in the same space/project does not let an old submission overwrite the new composer`, async () => {
    const f = fixture(), pending = f.env.submit();
    if (field === 'target') f.st.target = { kind: 'team', id: 'other-team' };
    else f.st[field] = 'NEW_SELECTION';
    f.input.value = 'New configuration draft';
    f.release();
    assert.equal(await pending, true);
    assert.equal(f.creates[0].spaceId, 'A');
    assert.equal(f.workflows[0].steps[0].model, 'frozen-model');
    assert.equal(f.input.value, 'New configuration draft');
    assert.equal(f.st.draftSession, null);
    assert.equal(f.navigation.length, 0);
  });
}

test('an unmounted original draft retains the persistent managed browser selection', async () => {
  const f = fixture();
  f.env.homeDraft = { owner: 'owner', spaceId: 'A', files: [], refs: [], skillNames: [], mcpServerNames: ['mh_browser'], sessionId: null };
  const pending = f.env.submit(); f.el.isConnected = false; f.release();
  assert.equal(await pending, true);
  assert.deepEqual(f.env.homeDraft.mcpServerNames, ['mh_browser']);
});

function focusFixture(alreadyFocused) {
  const input = { value: 'A original goal', selectionStart: 0, selectionEnd: 15,
    focus() { document.activeElement = input; },
    setSelectionRange(start, end) { input.selectionStart = start; input.selectionEnd = end; } };
  const document = { activeElement: alreadyFocused ? input : null };
  const a = composer.indexOf('      focus: () =>'), b = composer.indexOf('      refresh: renderAll,', a);
  assert.ok(a > 0 && b > a);
  const env = { input, document };
  vm.runInNewContext(composer.slice(a, b).trim().replace(/^focus:/, 'this.focus =').replace(/,$/, ';'), env);
  return { input, document, focus: env.focus };
}

test('a delayed home autofocus cannot move the caret between user selection and text insertion', () => {
  const f = focusFixture(true);
  f.input.selectionStart = 0; f.input.selectionEnd = f.input.value.length;
  f.focus();
  // The real home timer is allowed to fire exactly here, before the edit.
  f.input.value = f.input.value.slice(0, f.input.selectionStart) + 'B new draft' + f.input.value.slice(f.input.selectionEnd);
  assert.equal(f.input.value, 'B new draft');
});

test('initial autofocus still focuses an untouched input and places its caret at the end', () => {
  const f = focusFixture(false); f.focus();
  assert.equal(f.document.activeElement, f.input);
  assert.equal(f.input.selectionStart, f.input.value.length);
  assert.equal(f.input.selectionEnd, f.input.value.length);
});
