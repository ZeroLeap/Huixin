'use strict';
// Production functions with synthetic state only. No browser, network, credentials or engines.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = name => fs.readFileSync(path.join(__dirname, '../v05/js', name), 'utf8');
const noop = () => {};
function model() {
  const MH = { api: {}, emit: noop, engineName: String };
  vm.runInNewContext(read('model.js'), { window: { MH }, document: { hidden: false, addEventListener: noop }, localStorage: { getItem: () => null }, setTimeout: noop, clearTimeout: noop, setInterval: noop, clearInterval: noop });
  const M = MH.model;
  M.connections = [{ id: 'pi', capabilities: { executionModes: ['read-only', 'project', 'full'], livePermissions: true } }];
  return M;
}
test('new and legacy personal permissions use project without changing actual capability declarations', () => {
  const M = model();
  for (const engine of ['codex', 'claude', 'grok', 'pi']) {
    for (const value of [undefined, null, 'read-only', 'project']) assert.equal(M.normalizeExecutionMode(engine, value), 'project');
    assert.deepEqual(Array.from(M.selectableModeOptions(engine)), ['project', 'full']);
    assert.equal(M.normalizeExecutionMode(engine, 'full'), 'full');
    assert.ok(M.executionModes(engine).includes('read-only'));
  }
  assert.deepEqual(Array.from(M.selectableModeOptions('dsh')), ['native']);
  assert.equal(M.checkedExecutionMode('dsh', 'read-only'), 'native');
});
test('migrated project still requires native support and never falls back to full', () => {
  const M = model();
  M.connections[0].capabilities.executionModes = ['read-only', 'full'];
  assert.equal(M.normalizeExecutionMode('pi', 'read-only'), 'project');
  assert.throws(() => M.checkedExecutionMode('pi', 'read-only'), /未支持|尚未确认/);
  M.connections[0].capabilities.executionModes = ['read-only', 'project'];
  assert.equal(M.checkedExecutionMode('pi', 'read-only'), 'project');
  assert.throws(() => M.checkedExecutionMode('pi', 'full'), /未支持|尚未确认/);
  assert.throws(() => M.checkedExecutionMode('pi', 'native'), /未支持|尚未确认/);
  assert.throws(() => M.checkedExecutionMode('pi', 'invalid'), /未支持|尚未确认/);
});
function menuFixture({ session = null, inSpace = false } = {}) {
  const M = model(), errors = [], st = { target: { kind: 'agent', id: 'pi' }, mode: 'project' };
  let menu;
  const MH = { MODE_INFO: { project: { label: '请求批准' }, full: { label: '完全访问' } }, icon: () => '', menu: { open: (_anchor, options) => { menu = options; } } };
  const source = read('composer.js'), from = source.indexOf('    function permissionForNextTurn('), to = source.indexOf('    function projectMenu(', from);
  const env = { M, MH, st, getSession: () => session, spaceOf: () => inSpace ? {} : null, sourceLocked: () => false, el: { isConnected: true }, local: false, setError: error => errors.push(error), persistChoice: noop, renderAll: noop, input: { focus: noop }, setTimeout: noop };
  vm.runInNewContext(source.slice(from, to) + '\nthis.open = modeMenu; this.nextTurn = permissionForNextTurn;', env);
  return { M, st, errors, open: () => env.open({}), nextTurn: () => env.nextTurn(), get menu() { return menu; } };
}
test('composer menu removes readonly and rejects an obsolete readonly menu callback', async () => {
  const f = menuFixture(); f.open();
  assert.equal(f.menu.items.some(item => item.id === 'read-only'), false);
  assert.equal(f.menu.items.find(item => item.id === 'project').checked, true);
  await f.menu.onSelect({ id: 'read-only' });
  assert.equal(f.st.mode, 'project'); assert.match(f.errors.join(' '), /当前菜单/);
});
test('team space menu offers selectable permissions including full and project without readonly', () => {
  const f = menuFixture({ inSpace: true }); f.open();
  assert.deepEqual(Array.from(f.menu.items.filter(item => item.id), item => item.id), ['project', '__auto-approval', 'full']);
});
test('running readonly attempt is shown as a next-turn change without rewriting its frozen record', () => {
  const session = { id: 's', busy: true, executionMode: 'project', messages: [{ role: 'agent', engine: 'pi', status: 'streaming', nativeRun: { executionMode: 'read-only' } }] };
  const before = JSON.stringify(session), f = menuFixture({ session });
  assert.equal(f.nextTurn(), true); assert.equal(JSON.stringify(session), before);
  session.messages[0].status = 'completed'; session.busy = false;
  assert.equal(f.nextTurn(), false);
});
test('settings resolves old defaults as project and cannot save readonly from a stale callback', () => {
  const M = model(), saved = [], PICK = {}, MH = { icon: () => '', modeLabel: String, MODE_INFO: { project: { label: '请求批准' }, full: { label: '完全访问' } } };
  const source = read('view-settings.js'), from = source.indexOf('  const MODES = '), to = source.indexOf('\n  /* ===', from);
  const env = { M, MH, PICK, sv: () => 'read-only', adv: () => 'read-only', pjv: () => 'codex', patch: body => saved.push(body), patchAgent: noop, patchProj: noop, K: {} };
  vm.runInNewContext(source.slice(from, to), env);
  const menu = PICK.mode({ dataset: { scope: 'global' } });
  assert.deepEqual(Array.from(menu.items, item => item.value), ['project', 'full']);
  assert.equal(menu.items[0].checked, true); menu.onSelect('read-only'); assert.equal(saved.length, 0);
  env.sv = () => null;
  assert.equal(PICK.mode({ dataset: { scope: 'global' } }).items[0].checked, true);
});
test('team legacy template permission migrates without changing model or source binding', () => {
  const M = model(), source = read('view-teams.js'), from = source.indexOf('  function stepModeProblem('), to = source.indexOf('  function stepSourceProblem(', from);
  const env = { M, MH: { engineName: String } };
  vm.runInNewContext(source.slice(from, to) + '\nthis.options = modeOptions; this.normalize = normalizeMode; this.problem = stepModeProblem;', env);
  assert.deepEqual(Array.from(env.options('codex')), ['project', 'full']);
  assert.equal(env.normalize('codex', 'read-only'), 'project'); assert.equal(env.problem({ engine: 'pi', executionMode: 'read-only' }), '');
  const begin = source.indexOf('  function cleanStep('), end = source.indexOf('  function cleanTeam(', begin);
  env.sourceOf = () => null;
  vm.runInNewContext(source.slice(source.indexOf('  function sourceBinding('), source.indexOf('  function workflowStepBinding(')) + '\nthis.sourceBinding = sourceBinding;', env);
  env.T = { LIM: { role: 24, instruction: 4000, group: 48 }, sourceBinding: env.sourceBinding };
  vm.runInNewContext(source.slice(begin, end) + '\nthis.clean = cleanStep;', env);
  const original = { engine: 'pi', executionMode: 'read-only', model: 'frozen-model', effort: 'high', sourceConnectionId: 'frozen-source', sourceConnectionRevision: 9 };
  const result = env.clean(original);
  assert.equal(result.executionMode, 'project'); assert.equal(result.model, original.model); assert.equal(result.effort, original.effort);
  assert.equal(result.sourceConnectionId, original.sourceConnectionId); assert.equal(result.sourceConnectionRevision, 9); assert.equal(original.executionMode, 'read-only');
});
test('space editor clones and migrates readonly permission without mutating the source or binding', () => {
  const source = read('spaces.js'), from = source.indexOf('  function draftOf('), to = source.indexOf('  /** 可选模型', from);
  const env = {};
  vm.runInNewContext(source.slice(from, to) + '\nthis.draft = draftOf;', env);
  const original = { members: [{ id: 'member', engine: 'pi', executionMode: 'read-only', model: 'model', sourceConnectionId: 'src', sourceConnectionRevision: 7 }] };
  const result = env.draft(original);
  assert.equal(result.members[0].executionMode, 'project'); assert.equal(original.members[0].executionMode, 'read-only');
  assert.equal(result.members[0].sourceConnectionRevision, 7); assert.equal(result.members[0].model, 'model');
  assert.match(source, /selectableModeOptions\(m\.engine\)/);
});
test('native history read-only is independent from execution permission migration', () => {
  const M = model();
  const source = read('composer.js');
  assert.match(source, /nativeHistoryReadOnly\(history,/);
  assert.match(source, /nativeHistoryReadOnly\(getSession\(\),/);
  assert.equal(M.nativeHistoryReadOnly({ nativeHistory: { engine: 'codex', canResume: false } }, 'codex'), true);
  assert.equal(M.nativeHistoryReadOnly({
    project: 'D:/synthetic/project',
    nativeHistories: { antigravity: { engine: 'antigravity', canResume: false } },
    messages: []
  }, 'antigravity'), true);
  assert.equal(M.nativeHistoryReadOnly({
    project: 'D:/synthetic/project',
    nativeHistories: { antigravity: { engine: 'antigravity', canResume: false } },
    messages: []
  }, 'codex'), false);
  assert.equal(M.nativeHistoryReadOnly({
    project: 'D:/synthetic/project',
    nativeHistories: { antigravity: { engine: 'antigravity', canResume: false } },
    messages: [{ id: 'a1', role: 'agent', engine: 'antigravity', text: 'MH authored turn' }]
  }, 'antigravity'), false);
});

test('explicit review loop admits migrated project only when readonly reviewer capability exists', () => {
  const source = read('view-teams.js'), from = source.indexOf('  function reviewLoopEligible('), to = source.indexOf('  const sourceOf', from);
  let caps = { restrictionGuarantee: 'native_policy', executionModes: ['read-only', 'project'] };
  const env = { M: { capabilities: () => caps } };
  vm.runInNewContext(source.slice(from, to) + '\nthis.eligible = reviewLoopEligible;', env);
  const team = mode => ({ steps: [{ engine: 'codex', executionMode: 'project' }, { engine: 'codex', executionMode: mode }] });
  assert.equal(env.eligible(team('project')), true); assert.equal(env.eligible(team('read-only')), true);
  assert.equal(env.eligible(team('full')), false); assert.equal(env.eligible(team('native')), false);
  caps = { restrictionGuarantee: 'native_policy', executionModes: ['project', 'full'] };
  assert.equal(env.eligible(team('project')), false);
});

test('actual automatic review workflow payload keeps its system reviewer readonly while ordinary teams use project', async () => {
  const source = read('view-teams.js'), env = { M: model(), MH: { engineName: String, go: noop, toast: noop }, esc: String };
  const from = source.indexOf('  function reviewLoopEligible('), to = source.indexOf('  const sourceOf', from);
  env.M.connections = [{ id: 'codex', capabilities: { restrictionGuarantee: 'native_policy', executionModes: ['read-only', 'project', 'full'] } }];
  vm.runInNewContext(source.slice(from, to) + '\nthis.eligible = reviewLoopEligible;', env);
  const modeFrom = source.indexOf('  const modeOptions = '), modeTo = source.indexOf('  function stepSourceProblem(', modeFrom);
  vm.runInNewContext(source.slice(modeFrom, modeTo) + '\nthis.normalize = normalizeMode;', env);
  const creates = [], sessions = [], actions = [];
  env.M.projects = [{ path: 'C:/synthetic/project' }]; env.M.projectLabel = String;
  env.M.createSession = async body => { sessions.push(body); return { id: 'session' }; };
  env.M.createWorkflow = async body => { creates.push(body); return { id: 'workflow', reviewLoop: { maxRounds: 2 } }; };
  env.M.workflowAction = async (...args) => actions.push(args);
  env.T = { currentSpace: () => null, spaceMember: () => null, effectiveSpaceStep: step => ({ ...step }), reviewLoopEligible: env.eligible, clone: value => JSON.parse(JSON.stringify(value)), sourceBinding: () => ({}), teamSourceProblem: () => '', normalizeMode: env.normalize, TASK_LABEL: '用户任务：', errText: error => error.message };
  let modal;
  env.MH.modal = options => { modal = options; };
  const openFrom = source.indexOf('  T.openReviewLoop = '), openTo = source.indexOf('\n  /* ---------- 推荐模板', openFrom);
  vm.runInNewContext(source.slice(openFrom, openTo), env);
  const team = { id: 'saved-team', name: 'Team', steps: [{ engine: 'codex', executionMode: 'read-only', model: 'implementation' }, { engine: 'codex', executionMode: 'project', model: 'review' }] };
  env.T.openReviewLoop(team);
  let click;
  const nodes = { '#tm-loop-project': { value: 'C:/synthetic/project' }, '#tm-loop-goal': { value: 'synthetic task' }, '#tm-loop-rounds': { value: '2' }, '[data-loop-create]': { addEventListener: (_event, fn) => { click = fn; } }, '.field-error': {} };
  modal.onMount({ isConnected: true, querySelector: selector => nodes[selector] }, noop);
  await click();
  assert.equal(sessions[0].executionMode, 'project'); assert.equal(creates[0].steps[0].executionMode, 'project');
  assert.equal(creates[0].steps[1].executionMode, 'read-only'); assert.equal(creates[0].steps[1].model, 'review');
  assert.equal(creates[0].reviewLoop.maxRounds, 2); assert.equal(creates[0].teamId, 'saved-team'); assert.equal(actions.length, 1);
  const cleanFrom = source.indexOf('  function cleanStep('), cleanTo = source.indexOf('  function cleanTeam(', cleanFrom);
  env.T.LIM = { role: 24, instruction: 4000, group: 48 };
  vm.runInNewContext(source.slice(cleanFrom, cleanTo) + '\nthis.clean = cleanStep;', env);
  assert.equal(env.clean(team.steps[1]).executionMode, 'project');
  modal = null; env.T.openReviewLoop({ ...team, steps: [team.steps[0], { ...team.steps[1], executionMode: 'full' }] });
  assert.equal(modal, null); assert.equal(creates.length, 1);
});

test('hidden composer perm button ignores stale local prefs, syncs legacy Antigravity thread to global full, and passes real app/lib/image-input.js', async () => {
  const { attachImageInput } = require('../app/lib/image-input');
  const composerSource = read('composer.js');
  const slice = (start, end) => {
    const a = composerSource.indexOf(start), b = composerSource.indexOf(end, a);
    assert.ok(a >= 0 && b > a, start);
    return composerSource.slice(a, b);
  };

  // 1. Home with stale cs.prefs.antigravity.mode = 'project' (not modeExplicit) + global full -> resolves to 'full'
  const M = model();
  M.connections = [
    { id: 'antigravity', protocol: 'acp', capabilities: { image: true, imageUpload: true, executionModes: ['full'] } },
    { id: 'codex', protocol: 'codex', capabilities: { image: true, executionModes: ['read-only', 'project', 'full'] } }
  ];
  M.projects = [{ id: 'p1', path: 'D:/synthetic/demo', label: 'Demo' }];
  M.settings = { defaultEngine: 'antigravity', executionMode: 'full', agentDefaults: { antigravity: { executionMode: 'project' } } };
  const cs = {
    draft: '给我这个RT格式',
    target: { kind: 'agent', id: 'antigravity' },
    project: 'D:/synthetic/demo',
    prefs: { antigravity: { model: 'gemini-4-neon', effort: 'high', mode: 'project' } }
  };
  const homeEnv = {
    cs, thread: false, threadChoices: new Map(), M,
    MH: { state: { showComposerPermButton: false, compose: cs }, save: noop, uid: () => 's' },
    local: null, homeSpace: null, homeText: cs, homeDraft: { files: [{ key: 'f1', kind: 'image' }], refs: [] },
    opts: {}, st: { skillNames: [], mcpServerNames: [], sshHosts: [], modeExplicit: false },
    getSession: () => null, spaceOf: () => null, curMember: () => null, constrainToSpace: noop, renderAll: noop,
    emitTargetChanged: noop, input: { value: cs.draft, focus: noop }, historyCannotResume: () => false,
    piSelectionEpoch: 0, modelDiscoveryIntent: false, prefetchContextPolicyMeta: noop, hasComposerContent: (_, v) => !!v,
    settings: M.settings, firstUsableAgent: () => 'antigravity'
  };
  vm.runInNewContext(slice('    function initState()', '    /* ---------- 结构 ---------- */') + ';initState();', homeEnv);
  assert.equal(homeEnv.st.mode, 'full', 'stale cs.prefs.mode and unsupported per-agent project must yield to global full');

  // 2. Existing Antigravity thread stored as session.executionMode = 'project' + auto-populated enginePrefs (matching real createSession)
  //    AND /api/connections advertising ['project', 'full'] (matching real app/lib/engines.js) -> syncs to 'full' & passes real image-input.js
  M.connections[0].capabilities.executionModes = ['project', 'full'];
  const legacySession = {
    id: 's_agy_old',
    engine: 'antigravity',
    executionMode: 'project',
    enginePrefs: { antigravity: { executionMode: 'project' } },
    project: 'D:/synthetic/demo',
    nativeId: 'native-acp-1',
    messages: []
  };
  const threadEnv = {
    cs: { prefs: {} }, thread: true, threadChoices: new Map(), M,
    MH: { state: { showComposerPermButton: false }, save: noop, uid: () => 's' },
    local: null, homeSpace: null, homeText: {}, homeDraft: {},
    opts: { sessionId: legacySession.id }, st: { skillNames: [], mcpServerNames: [], sshHosts: [], modeExplicit: false },
    getSession: () => legacySession, spaceOf: () => null, curMember: () => null, constrainToSpace: noop, renderAll: noop,
    emitTargetChanged: noop, input: { value: '给我这个RT格式', focus: noop }, historyCannotResume: () => false,
    piSelectionEpoch: 0, modelDiscoveryIntent: false, prefetchContextPolicyMeta: noop, hasComposerContent: (_, v) => !!v,
    settings: { executionMode: 'full', agentDefaults: {} }, firstUsableAgent: () => 'antigravity'
  };
  vm.runInNewContext(slice('    function initState()', '    /* ---------- 结构 ---------- */') + ';initState();', threadEnv);
  assert.equal(threadEnv.st.mode, 'full', 'legacy Antigravity thread must sync to global full when perm button is hidden');

  // Feed the resolved composer payload straight into REAL app/lib/image-input.js
  const imgRecords = new Map([
    ['a_1111111111111111', { id: 'a_1111111111111111', sessionId: legacySession.id, kind: 'image', bytes: 128, mime: 'image/png', sha256: 'sha1' }],
    ['a_2222222222222222', { id: 'a_2222222222222222', sessionId: legacySession.id, kind: 'image', bytes: 256, mime: 'image/png', sha256: 'sha2' }]
  ]);
  const relay = {
    closing: false,
    store: { state: { sessions: { [legacySession.id]: legacySession }, settings: { executionMode: 'full', agentDefaults: {} }, projects: {}, spaces: {}, tasks: {} } },
    getSession: (id) => (id === legacySession.id ? legacySession : null),
    _protocol: (engine) => (engine === 'antigravity' ? 'acp' : 'codex'),
    nativeExecutionBinding: () => 'agy-native-binding',
    files: {
      get: (id) => imgRecords.get(id) || null,
      readImageForTransfer: (id) => {
        const r = imgRecords.get(id);
        return { id: r.id, sha256: r.sha256, bytes: r.bytes, mime: r.mime };
      }
    },
    registry: {
      imageCapabilities: async () => ({ image: true, executionModes: ['full'], wire: 'native-acp' })
    }
  };
  attachImageInput(relay);

  // Confirm stale 'project' indeed triggers IMAGE_EXECUTION_MODE_UNSUPPORTED in real image-input.js
  await assert.rejects(
    () => relay.prepareImageInput(legacySession.id, {
      text: '给我这个RT格式',
      engine: 'antigravity',
      executionMode: 'project',
      attachments: ['a_1111111111111111', 'a_2222222222222222']
    }),
    (err) => err && err.code === 'IMAGE_EXECUTION_MODE_UNSUPPORTED'
  );

  // Confirm our synced composer mode ('full') passes real image-input.js cleanly with both images
  const prepared = await relay.prepareImageInput(legacySession.id, {
    text: '给我这个RT格式',
    engine: 'antigravity',
    executionMode: threadEnv.st.mode,
    attachments: ['a_1111111111111111', 'a_2222222222222222']
  });
  assert.equal(prepared.executionMode, 'full');
  assert.deepEqual(prepared.attachments, ['a_1111111111111111', 'a_2222222222222222']);
});
