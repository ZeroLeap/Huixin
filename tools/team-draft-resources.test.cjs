'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../v05/js/composer.js'), 'utf8');
function section(start, end) {
  const from = source.indexOf(start), to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from);
  return source.slice(from, to);
}
const composer = section('    function stepResourceKey(', '    function openPromptMenu(')
  + section('    function submissionContextKey()', '    /* ---------- 来源设置改过之后')
  + section('    async function submit(sendOptions)', '    /* ---------- 事件 ---------- */');

test('free group slash catalogs are shared across recipients and native handles belong to the selected lane', () => {
  const space = { mode: 'free', members: [{ id: 'writer', engine: 'codex' }, { id: 'editor', engine: 'antigravity' }] };
  const st = { target: { kind: 'agent', id: 'codex' }, groupAll: true };
  const shared = { name: 'shared', enabled: true };
  const native = { name: 'mhcap_native_01234', displayName: 'live-skill', sessionOnly: true, available: true };
  const extRecords = new Map([
    ['codex', { data: { skills: [shared, native, { name: 'only-codex' }] } }],
    ['antigravity', { data: { skills: [shared] } }],
  ]);
  const env = { spaceOf: () => space, st, extRecords, resourceIndex: new Map(), M: { capabilities: () => ({}) }, MH: { engineName: String } };
  vm.runInNewContext(section('    function memberBindingSessionId(', '    function commandSnapshot()') +
    section('    function resourceSteps()', '    function resourceSessionId()') +
    section('    function resourceEntries(', '    function resourceByName('), env);
  const parent = { id: 'group', engine: 'codex', groupLanes: { writer: 'lane-1' } };
  const scope = () => env.resourceBindingSession(env.resourceSteps(), parent);
  const names = () => Array.from(env.resourceEntries('skills'), r => r.title);
  assert.equal(scope(), null);
  assert.deepEqual(names(), ['shared']);
  st.mentionedMemberIds = ['writer'];
  extRecords.get('codex').bindingSession = 'lane-1';
  extRecords.delete('antigravity');
  env.resourceIndex.clear();
  assert.equal(scope(), 'lane-1');
  assert.ok(names().includes('live-skill'));
  st.mentionedMemberIds = ['editor'];
  assert.equal(scope(), null, 'new member cannot use the parent or an existing sibling lane');
  delete parent.groupLanes;
  assert.equal(scope(), null, 'first send in a free group will create a lane');
  space.mode = 'mention';
  st.mentionedMemberIds = ['writer'];
  assert.equal(scope(), null, 'the first named recipient in a multi-member group will get a private lane');
  Object.assign(parent, { memberId: 'editor', nativeId: 'legacy-thread', groupParentMemberId: 'writer', groupLanes: { editor: 'editor-lane' } });
  assert.equal(scope(), 'group', 'private handles of the legacy owner still resolve to its original parent');
  st.mentionedMemberIds = ['editor'];
  assert.equal(scope(), 'editor-lane');
  st.mentionedMemberIds = ['writer'];
  delete parent.groupLanes;
  space.members = [space.members[0]];
  assert.equal(scope(), 'group', 'a single-member mention space still uses its primary session');
});

function fixture() {
  const noop = () => {};
  const steps = [{ engine: 'antigravity', role: 'design' }, { engine: 'codex', role: 'build' }];
  const team = { id: 'team', steps };
  const session = { id: 's', project: '/project', busy: false };
  let buttons = {}, finish, payload;
  const env = {
    thread: true, opts: { sessionId: 's' }, el: { isConnected: true }, input: { value: '' },
    st: { project: session.project, mode: 'project', target: { kind: 'team', id: 'team' }, files: [], refs: [], skillNames: [], mcpServerNames: [] },
    esc: String, recoveryKey: 's', failedSubmissions: new Map(), getSession: () => session, spaceOf: () => null,
    projectPathKey: String, teamById: () => team, curMember: () => null, isImageAttachment: () => false, imageProblem: () => '',
    resourceByName: () => ({ engines: steps.map(s => s.engine) }),
    setError: noop, renderAll: noop, renderHistoryNotice: noop, grow: noop, rememberDraft: noop, persistChoice: noop, persistDraft: noop,
    closeMention: noop, clearTimeout, draftTimer: null, threadChoices: new Map(),
    M: { session: () => session, checkedExecutionMode: () => 'project',
      createWorkflow: body => { payload = JSON.parse(JSON.stringify(body)); return new Promise(resolve => { finish = resolve; }); } },
    MH: { emit: noop, toast: noop, save: noop, modal(dialog) {
      buttons = {};
      dialog.onMount({ querySelector: selector => ({ addEventListener: (_, fn) => { buttons[selector] = fn; } }) }, noop);
    } },
  };
  vm.runInNewContext(composer, env);
  return { env, st: env.st, input: env.input, click: selector => buttons[selector](), payload: () => payload, finish: () => finish({}),
    key: (name, index) => env.stepResourceKey(name, steps[index], index),
    recover: key => { env.showFailedSubmission(key); buttons['[data-submission-restore]'](); } };
}

test('restoring a team task dispatches its own step selections and returns the resource-only draft', async () => {
  const f = fixture();
  const skillD = f.key('read-layout', 0), mcpD = f.key('inspect', 1), skillC = f.key('review', 1);
  f.env.retainFailedSubmission({ submissionId: 'D', rawText: 'deliver D', sessionId: 's', skillNames: [skillD], mcpServerNames: [mcpD] }, Error('D'));
  f.st.skillNames = [skillC];
  f.st.mcpServerNames = [mcpD];
  f.recover('D');
  const pending = f.env.submit();
  await new Promise(setImmediate);
  assert.ok(f.payload(), 'the recovered team task was dispatched');
  assert.deepEqual(f.payload().steps.map(step => step.requirements), [
    { skillNames: ['read-layout'], mcpServerNames: [] },
    { skillNames: [], mcpServerNames: ['inspect'] },
  ]);
  f.finish();
  assert.equal(await pending, true);
  assert.equal(f.input.value, '');
  assert.deepEqual(Array.from(f.st.skillNames), [skillC]);
  assert.deepEqual(Array.from(f.st.mcpServerNames), [mcpD], 'shared selection still belongs to the restored C draft');
});

test('a resource-only edit made while waiting survives success and can swap with the stashed draft', async () => {
  const f = fixture();
  const selected = f.key('review', 1), edited = f.key('edited', 0);
  f.st.skillNames = [selected];
  f.env.failedSubmissions.set('legacy', { submitted: { rawText: 'legacy', sessionId: 's' } });
  f.recover('legacy');
  assert.deepEqual(Array.from(f.st.skillNames), [], 'legacy recovery cannot borrow the current selection');
  const pending = f.env.submit();
  await new Promise(setImmediate);
  f.st.skillNames = [edited];
  f.finish();
  assert.equal(await pending, true);
  assert.deepEqual(Array.from(f.st.skillNames), [edited]);
  f.env.restoreStashedDraft();
  f.click('[data-stashed-swap]');
  assert.deepEqual(Array.from(f.st.skillNames), [selected]);
  assert.deepEqual(Array.from(f.st._stashedDraftBeforeRecovery.skillNames), [edited]);
});

test('restoring a failed selection does not re-enable a closed managed browser', () => {
  const f = fixture();
  f.st.mcpServerNames = ['mh_browser', f.key('reader', 1)];
  f.env.retainFailedSubmission({ submissionId: 'browser', sessionId: 's', rawText: 'before close',
    skillNames: [], mcpServerNames: f.st.mcpServerNames }, Error('failed'));
  f.st.mcpServerNames = [];
  f.recover('browser');
  assert.deepEqual(Array.from(f.st.mcpServerNames), [f.key('reader', 1)]);
});
