'use strict';
// Mount the real choice handlers with in-memory settings and synthetic sessions.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.resolve(__dirname, '../v05/js/composer.js'), 'utf8');
function section(start, end) {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start);
  return source.slice(a, b);
}
const noop = () => {};
function fixture({ thread = false, draft = '', session, target = 'codex', space = null } = {}) {
  const prefs = { codex: { model: 'old', effort: 'high', mode: 'full' }, pi: { model: 'old-pi', sourceConnectionId: 'old', sourceConnectionRevision: 8, mode: 'full' } };
  const cs = { draft, mode: 'full', target: { kind: 'agent', id: target }, prefs };
  const settings = { defaultEngine: 'codex', defaultModel: 'general', defaultEffort: 'high', executionMode: 'project',
    agentDefaults: { codex: { model: 'codex-default', effort: 'medium', executionMode: 'project' },
      pi: { model: 'pi-default', sourceConnectionId: 'current', sourceConnectionRevision: 4, effort: 'low', executionMode: 'full' } } };
  const threadChoices = new Map();
  const M = { projects: [], settings, loadModelSources: async () => [], loadModels: noop, piBindingLocked: () => false,
    normalizeExecutionMode: (engine, mode) => engine === 'dsh' ? 'native' : mode === 'full' ? 'full' : 'project' };
  const env = { cs, thread, threadChoices, M, MH: { save: noop, uid: () => 'synthetic' }, local: null, homeSpace: space?.id, homeText: cs,
    homeDraft: {}, opts: { sessionId: 's' }, st: { skillNames: [], mcpServerNames: [] },
    getSession: () => session, spaceOf: () => space, constrainToSpace: noop, renderAll: noop,
    emitTargetChanged: noop, input: { value: draft, focus: noop }, historyCannotResume: () => false,
    piSelectionEpoch: 0, modelDiscoveryIntent: false, prefetchContextPolicyMeta: noop, hasComposerContent: (_, value) => !!value };
  vm.runInNewContext(
    section('    if (!thread && !local && !homeSpace && !homeText.draft', '    /* ---------- 状态 ---------- */') +
    section('    function initState()', '    /* ---------- 结构 ---------- */') +
    section('    function setTarget(', '    let showMissing') +
    'this.onSettings=' + section("      MH.on('settings', () => {", "      MH.on('session', (s) => {").trim().slice("MH.on('settings', ".length, -2) +
    ';initState();this.save = persistChoice;this.change = id => setTarget({ kind:"agent", id });', env);
  env.choice = () => [env.st.model, env.st.effort, env.st.mode, env.st.sourceConnectionId, env.st.sourceConnectionRevision];
  return env;
}

test('blank personal drafts ignore historical mode/model choices and never carry full access across engines', () => {
  const f = fixture();
  assert.deepEqual(f.choice(), ['codex-default', 'medium', 'project', null, null]);
  f.change('pi');
  assert.deepEqual(f.choice(), ['pi-default', 'low', 'full', 'current', 4]);
  f.change('grok');
  assert.deepEqual(f.choice(), [null, null, 'project', null, null]);
  f.change('dsh');
  assert.equal(f.st.mode, 'native');
});

test('existing threads keep explicit choices including null effort and retain overrides on switching back', () => {
  const f = fixture({ thread: true, session: { id: 's', engine: 'codex', model: 'private', effort: null, executionMode: 'project' } });
  assert.deepEqual(f.choice(), ['private', null, 'project', null, null]);
  f.st.model = 'override'; f.st.effort = 'low'; f.save();
  f.change('pi');
  assert.deepEqual(f.choice(), ['pi-default', 'low', 'full', 'current', 4]);
  f.change('codex');
  assert.deepEqual(f.choice(), ['override', 'low', 'project', null, null]);
  assert.equal(f.M.settings.agentDefaults.codex.model, 'codex-default');
  assert.equal(f.cs.prefs.codex.model, 'old');
  f.onSettings();
  assert.equal(f.st.effort, 'low');
});

test('a permission-only override retains the selected engine model and effort on switch', () => {
  const f = fixture({ thread: true, session: { id: 's', engine: 'grok', enginePrefs: { codex: { executionMode: 'full' } } } });
  f.change('codex');
  assert.deepEqual(f.choice(), ['codex-default', 'medium', 'full', null, null]);
});

test('draft overrides survive a remount, while live settings refresh only untouched blank drafts', () => {
  const old = fixture({ draft:'unsubmitted', target:'pi' });
  old.onSettings();
  assert.deepEqual(old.choice(), ['old-pi', null, 'full', 'old', 8]);
  const f = fixture();
  f.M.settings.agentDefaults.codex = { model: 'new-model', executionMode: 'full' };
  f.onSettings();
  assert.deepEqual(f.choice(), ['new-model', null, 'full', null, null]);
  f.st.model = 'manual'; f.st.effort = null; f.st.mode = 'project'; f.save();
  f.M.settings.agentDefaults.codex.model = 'different-model';
  f.onSettings();
  assert.deepEqual(f.choice(), ['manual', null, 'project', null, null]);
});

test('team agent choices never inherit personal draft access or overwrite a personal source', () => {
  const f = fixture({ space:{ id: 'team' }, draft: 'personal' });
  assert.deepEqual(f.choice(), ['codex-default', 'medium', 'project', null, null]);
  f.change('pi');
  assert.equal(f.st.sourceConnectionId, 'current');
  assert.equal(f.cs.prefs.pi.sourceConnectionId, 'old');
});
