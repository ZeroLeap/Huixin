'use strict';
// Frontend call-site regressions only; no browser, CLI, backend, key, or model execution.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const src = fs.readFileSync(path.join(__dirname, '../v05/js/composer.js'), 'utf8');

function targetFixture() {
  const calls = [];
  const st = { target: { kind: 'agent', id: 'pi' }, model: null, sourceConnectionId: null, effort: null, mode: 'read-only', project: '/synthetic-project' };
  const M = { capabilities: () => ({ executionModes: ['read-only'] }), piBindingLocked: () => false,
    loadModelSources: async () => [], loadModels: async (...args) => { calls.push(args); return { status: 'ready', models: [] }; } };
  M.normalizeExecutionMode = executionPolicy(M);
  const env = { st, M, local: null, thread: false, enginePrefs: {}, getSession: () => null, applyAgentPrefs() {}, setError() {},
    piSelectionEpoch: 0, modelDiscoveryIntent: false, spaceOf: () => null, constrainToSpace() {}, historyCannotResume: () => false,
    persistChoice() {}, renderAll() {}, emitTargetChanged() {}, MH: { emit() {} }, input: { focus() {} }, el: { isConnected: true } };
  st.mcpServerNames = [];
  const start = src.indexOf('    function setTarget('), end = src.indexOf('    let showMissing', start);
  assert.ok(start >= 0 && end > start);
  vm.runInNewContext(src.slice(start, end) + '\nthis.change = setTarget;', env);
  return { env, st, M, calls, change: env.change };
}
test('selecting a native agent requests its metadata catalog automatically', () => {
  const f = targetFixture(); f.change({ kind: 'agent', id: 'codex' });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0][0], 'codex');
});
test('demo target changes never request model metadata', () => {
  const f = targetFixture(); f.env.local = { onSubmit() {} };
  f.change({ kind: 'agent', id: 'codex' }); f.change({ kind: 'agent', id: 'pi' });
  assert.equal(f.calls.length, 0);
});
function efforts(catalog) {
  const start = src.indexOf('  function effortsOf('), end = src.indexOf('  function teamById(', start);
  const env = { M: { modelCatalog: () => catalog } };
  vm.runInNewContext(src.slice(start, end) + '\nthis.read = effortsOf;', env);
  return Array.from(env.read('codex', 'real-model-id', null));
}
test('cached supported effort choices remain available during background refresh', () => {
  assert.deepEqual(efforts({ status: 'refreshing', models: [{ id: 'real-model-id', supportedEfforts: ['low', 'high'] }] }), ['low', 'high']);
});
test('unknown effort support never creates guessed choices from the model name', () => {
  assert.deepEqual(efforts({ status: 'ready', models: [{ id: 'real-model-id', name: 'reasoning-pro-high' }] }), []);
});
function modelFixture(get, post) {
  const calls = [], noop = () => {};
  const MH = { api: { get: async (route) => { calls.push(route); return get(route); }, post: async (...args) => post(...args), qs: (p) => '?' + new URLSearchParams(Object.entries(p).filter(([, v]) => v != null)).toString() }, emit: noop };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../v05/js/model.js'), 'utf8'), { window: { MH }, document: { hidden: false, addEventListener: noop }, localStorage: { getItem: () => null }, setTimeout: noop, clearTimeout: noop, setInterval: noop, clearInterval: noop, console });
  return { M: MH.model, calls };
}
// Keep policy behavior in production model.js; transport fixtures advertise
// their own capabilities without copying DSH/native permission rules.
function executionPolicy(M) {
  const policy = modelFixture(async () => ({}), async () => ({})).M;
  policy.capabilities = engine => typeof M.capabilities === 'function' ? M.capabilities(engine) : {};
  return policy.normalizeExecutionMode;
}
test('concurrent native catalog callers all await one shared ready result', async () => {
  let resolve; const f = modelFixture(() => new Promise((done) => { resolve = done; }));
  const a = f.M.loadModels('codex', '/a'), b = f.M.loadModels('codex', '/a');
  await Promise.resolve();
  resolve({ models: [{ id: 'native-id' }], catalogScope: 'engine', catalogOnly: true });
  const [one, two] = await Promise.all([a, b]);
  assert.equal(f.calls.length, 1);
  assert.equal(one.status, 'ready'); assert.equal(two.status, 'ready');
});
test('project-scoped catalogs are not reused for a different native project', async () => {
  const f = modelFixture(async (route) => ({ models: [{ id: new URL(route, 'http://loopback').searchParams.get('project') }], catalogScope: 'project' }));
  await f.M.loadModels('grok', '/a'); await f.M.loadModels('grok', '/b');
  assert.equal(f.calls.length, 2);
  assert.equal(f.M.modelCatalog('grok', null, '/a').models[0].id, '/a');
  assert.equal(f.M.modelCatalog('grok', null, '/b').models[0].id, '/b');
});
test('engine-scoped cache carries truthful metadata and can be reused in a new project', async () => {
  const f = modelFixture(async () => ({ models: [{ id: 'native-id' }], catalogScope: 'engine', catalogSource: 'codex-local-cache', catalogOnly: true, authValidated: false }));
  await f.M.loadModels('codex', '/a'); const next = await f.M.loadModels('codex', '/b');
  assert.equal(f.calls.length, 1);
  assert.equal(next.catalogScope, 'engine'); assert.equal(next.catalogOnly, true); assert.equal(next.authValidated, false);
});
function submitFixture() {
  const calls = [], errors = [], noop = () => {};
  const st = { sending: false, target: { kind: 'agent', id: 'codex' }, project: '/synthetic', model: 'real-model-id', effort: 'high', mode: 'project', files: [], refs: [], skillNames: [], mcpServerNames: [] };
  const input = { value: '/team-new synthetic goal' }, session = { id: 's', project: '/synthetic' };
  const env = { st, input, thread: true, el: { isConnected: true }, opts: {}, M: { agents: () => [{ id: 'codex', state: 'ok' }], modelCatalog: () => ({ status: 'ready', models: [{ id: 'real-model-id', supportedEfforts: ['low', 'high'] }] }), modelSources: [], send: async (id, body) => { calls.push(body); return { id: 'task' }; } },
    MH: { toast: noop, engineName: String }, steerable: () => false, getSession: () => session, setError: (e) => errors.push(e), closeMention: noop,
    renderAll: noop, renderBar: noop, grow: noop, rememberDraft: () => ({ text: input.value }), persistDraft: noop, isImageAttachment: () => false, imageProblem: () => null,
    clearTimeout: noop, draftTimer: null, threadChoices: new Map(), localDrafts: new Map(), draftOwner: 'fixture' };
  env.M.normalizeExecutionMode = executionPolicy(env.M);
  Object.assign(env, { submissionContextKey: () => 'fixture', activeSubmission: null, spaceOf: () => null,
    failedSubmissions: new Map(), pendingRecalls: new Map(), local: null });
  env.M.checkedExecutionMode = (_, mode) => mode;
  const start = src.indexOf('    async function submit('), end = src.indexOf('    /* ---------- 事件 ---------- */', start);
  vm.runInNewContext(src.slice(start, end) + '\nthis.run = submit;', env);
  return { env, st, input, calls, errors, run: env.run };
}
test('a listed Codex model refused on this member is only sent once after an explicit retry choice', async () => {
  const f = submitFixture();
  f.env.MH.model = f.env.M;
  const last = { id: 'failed-turn', role:'agent', engine:'codex', requestedModel: f.st.model,
    error: JSON.stringify({ error: { subreason: 'model_not_in_accessible_catalog' } }), status: 'failed' };
  f.env.M.lastAgent = session => session.messages.at(-1);
  f.st.memberId = 'member-a';
  const session = f.env.getSession();
  Object.assign(session, {memberId:'member-a', messages:[last]});
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../v05/js/agent-view.js'),'utf8'), {window:{MH:f.env.MH}});
  f.input.value = 'original user request';
  await f.run();
  assert.equal(f.calls.length, 0);
  assert.match(f.errors[0], /上次拒绝/);
  assert.equal(f.input.value, 'original user request');
  f.st.retryAfterModelRefusal = f.env.MH.msg.lastCodexModelRefusal(session, f.st.memberId).key;
  await f.run();
  assert.equal(f.calls.length, 1, f.errors.join('\n'));
  assert.equal(f.calls[0].model, last.requestedModel);
  assert.equal(f.st.retryAfterModelRefusal, undefined);
  f.input.value = 'next request'; await f.run();
  assert.equal(f.calls.length, 1);
});

test('an ambiguous explicitly retried send can replay only the same payload under its original request ID', async () => {
  const f = submitFixture(), posted = [];
  const transport = modelFixture(async () => ({}), async (_url, body) => {
    posted.push(body);
    if (posted.length === 1) throw Object.assign(new Error('synthetic lost receipt'), {status: 0});
    return {task: {id: 't', sessionId: 's', status: 'queued'}};
  }).M;
  transport.kick = () => {};
  f.env.M.send = transport.send;
  f.env.MH.msg = { lastCodexModelRefusal: () => ({key: 'denial-key', model: f.st.model}) };
  vm.runInNewContext(src.slice(src.indexOf('    function retainFailedSubmission('), src.indexOf('    function retainStashedDraft(')), f.env);
  f.input.value = 'original'; f.st.retryAfterModelRefusal = 'denial-key';
  await f.run();
  const recoveryKey = f.st._restoredRecoveryKey;
  assert.ok(recoveryKey, f.errors.join('\n'));
  assert.equal(posted.length, 1);
  assert.equal(f.input.value, 'original');
  // Text is identical here. Editing the effort changes the exact request signature.
  f.st.effort = 'low';
  await f.run();
  assert.equal(posted.length, 1);
  assert.match(f.errors.at(-1), /上次拒绝/);
  assert.equal(f.st._restoredRecoveryKey, recoveryKey);
  f.st.effort = 'high';
  await f.run();
  assert.equal(posted.length, 2, f.errors.join('\n'));
  assert.ok(posted[0].clientRequestId);
  assert.equal(posted[1].clientRequestId, posted[0].clientRequestId);
});

test('a saved team Codex model missing from a complete live list is caught before submission', async () => {
  const catalog = { catalogSource: 'codex-model-list-rpc', catalogScope: 'project', complete: true,
    discovery: { status: 'ready' }, fetchedAt: new Date(Date.now() - 1000).toISOString(),
    catalogExpiresAt: new Date(Date.now() + 60000).toISOString(),
    models: [{ id: 'available' }] };
  const live = modelFixture(async () => catalog).M;
  await live.loadModels('codex', '/synthetic');
  const f = submitFixture();
  f.env.spaceOf = () => ({ id: 'team' });
  f.env.M.codexModelSelectionIssue = live.codexModelSelectionIssue;
  await f.run();
  assert.equal(f.calls.length, 0);
  assert.match(f.errors[0], /real-model-id.*默认模型/);
  assert.equal(f.input.value, '/team-new synthetic goal');
  assert.equal(f.st.model, 'real-model-id');
  assert.equal(live.codexModelSelectionIssue(null, '/synthetic'), '');
  assert.equal(live.codexModelSelectionIssue('available', '/synthetic'), '');
  assert.equal(live.codexModelSelectionIssue('saved', '/different'), '');
  const empty = modelFixture(async () => ({ ...catalog, models: [], discovery: { status: 'empty' } })).M;
  await empty.loadModels('codex', '/synthetic');
  assert.match(empty.codexModelSelectionIssue('old', '/synthetic'), /未列出/);
  assert.equal(empty.codexModelSelectionIssue(null, '/synthetic'), '');
  for (const partial of [{ catalogSource: 'codex-local-cache' }, { identityVerification: 'pending' }, { complete: false }, { stale: true },
    { catalogExpiresAt: new Date(Date.now() - 1).toISOString() }, { catalogExpiresAt: null }, { models: [], error: 'NO_MODELS' }, { discovery: { status: 'failed' } }]) {
    const model = modelFixture(async () => ({ ...catalog, ...partial })).M;
    await model.loadModels('codex', '/synthetic');
    assert.equal(model.codexModelSelectionIssue('saved', '/synthetic'), '');
  }
});
test('team proposal command sends original user text and structured command without internal prompts or catalogs', async () => {
  const f = submitFixture(); await f.run();
  assert.equal(f.calls.length, 1, f.errors.join('\n'));
  assert.equal(f.calls[0].text, '/team-new synthetic goal');
  assert.equal(f.calls[0].command.type, 'team-proposal');
  assert.equal(f.calls[0].command.goal, 'synthetic goal');
  assert.doesNotMatch(JSON.stringify(f.calls[0]), /mh-team|sourcecatalog|请为下面/);
});
test('new session explicitly uses submitted permission and effort instead of global defaults', async () => {
  const created = [], noop = () => {};
  const env = { st: { target: { kind: 'agent', id: 'codex' }, project: '/synthetic', mode: 'full', effort: 'low', model: 'old-model' },
    spaceOf: () => null, projectPathKey: String, el: { isConnected: true },
    M: { sessions: [], session: () => null, normPath: String, createSession: async (body) => { created.push(body); return { id: 'new' }; } }, teamById: () => null, firstUsableAgent: () => 'codex' };
  const start = src.indexOf('    async function ensureSession('), end = src.indexOf('    /* ---------- 发送 ---------- */', start);
  env.M.checkedExecutionMode = (_, mode) => mode;
  vm.runInNewContext(src.slice(start, end) + '\nthis.run = ensureSession;', env);
  await env.run({ mode: 'project', effort: 'high', model: 'real-model-id' });
  assert.equal(created[0].executionMode, 'project');
  assert.equal(created[0].effort, 'high');
  assert.equal(created[0].model, 'real-model-id');
});
test('failed catalog metadata read can be retried without a stuck loading promise', async () => {
  let count = 0; const f = modelFixture(async () => { if (++count === 1) throw new Error('synthetic offline'); return { models: [{ id: 'native-id' }], catalogScope: 'engine' }; });
  assert.equal((await f.M.loadModels('codex', '/a')).status, 'error');
  assert.equal((await f.M.loadModels('codex', '/a')).status, 'ready');
  assert.equal(f.calls.length, 2);
});
test('two projects share a pending engine-scoped catalog before scope is known', async () => {
  let resolve; const f = modelFixture(() => new Promise((done) => { resolve = done; }));
  const one = f.M.loadModels('codex', '/a'), two = f.M.loadModels('codex', '/b'); await Promise.resolve();
  resolve({ models: [{ id: 'native-id' }], catalogScope: 'engine' });
  const results = await Promise.all([one, two]); assert.equal(f.calls.length, 1); assert.ok(results.every((c) => c.status === 'ready'));
});
test('unsupported explicit model never borrows effort options from a different default model', () => {
  assert.deepEqual(efforts({ status: 'ready', models: [{ id: 'different-default', isDefault: true, supportedEfforts: ['high'] }] }), []);
});
test('team proposal commands queue with structured metadata even while an engine supports steering', async () => {
  const f = submitFixture(); let steered = 0; f.env.steerable = () => true; f.env.M.steer = async () => { steered++; };
  await f.run(); assert.equal(steered, 0); assert.equal(f.calls[0].command.type, 'team-proposal');
});
test('normal team submission freezes exact role configuration before source validation awaits', async () => {
  const f = submitFixture(); const workflows = [];
  const selected = { id: 'team', name: 'Synthetic team', steps: [{ engine: 'pi', model: 'pi-model', sourceConnectionId: 'source-a', sourceConnectionRevision: 2, executionMode: 'project', role: 'implement', instruction: 'original instruction', group: 'g' }] };
  f.st.target = { kind: 'team', id: 'team' }; f.input.value = 'synthetic user goal'; f.env.teamById = () => selected;
  f.env.M.loadModelSources = async () => { selected.steps[0].sourceConnectionRevision = 9; selected.steps[0].instruction = 'changed after submit'; };
  f.env.MH._teams = { teamSourceProblem: () => '', effectiveSpaceStep: step => step }; f.env.M.createWorkflow = async (body) => { workflows.push(body); return { id: 'workflow' }; };
  await f.run(); assert.equal(workflows.length, 1, f.errors.join('\n'));
  assert.equal(workflows[0].steps[0].sourceConnectionRevision, 2);
  assert.equal(workflows[0].steps[0].executionMode, 'project'); assert.equal(workflows[0].steps[0].group, 'g');
  assert.match(workflows[0].steps[0].text, /^original instruction\n\n用户任务：\nsynthetic user goal$/);
});
test('automatic metadata readers retain cached data when a shared explicit refresh fails', async () => {
  let reject; const f = modelFixture(async () => ({ models: [{ id: 'native-id' }], catalogScope: 'engine' }), () => new Promise((yes, no) => { reject = no; }));
  await f.M.loadModels('codex', '/a'); const refresh = f.M.refreshModels('codex', '/a');
  refresh.catch(() => {}); await Promise.resolve();
  const automatic = f.M.loadModels('codex', '/a'); automatic.catch(() => {});
  reject(new Error('synthetic refresh failure'));
  await assert.rejects(refresh, /synthetic refresh failure/);
  const cached = await automatic; assert.equal(cached.models[0].id, 'native-id'); assert.equal(cached.status, 'ready');
});
function effortPickerFixture(catalog) {
  const noop = () => {}, choices = [], saved = [];
  const st = { target: { kind: 'agent', id: 'grok' }, model: 'real-model-id', sourceConnectionId: null, effort: null, mode: 'read-only', project: '/synthetic', refs: [], files: [], sending: false };
  const MH = { MODE_INFO: { 'read-only': { label: '只读', icon: 'eye', desc: 'Read only' } }, tile: () => '', icon: () => '', engineName: String, effortLabel: String,
    menu: { open: (anchor, options) => choices.push(options) } };
  const M = { modelCatalog: () => catalog, capabilities: () => ({}), agents: () => [{ id: 'grok', state: 'ok' }] };
  const env = { st, M, MH, esc: String, thread: true, local: null, input: { value: '', focus: noop }, selectedCatalog: () => catalog,
    sessionBusy: () => false, modelName: (engine, id) => id, sendTip: () => '', steerable: () => false,
    leftEl: {}, rightEl: {}, fitBar: noop, persistChoice: () => saved.push(st.effort), setError: (e) => { throw new Error(e); } };
  const a = src.indexOf('  function effortsOf('), b = src.indexOf('  function teamById(', a);
  env.getSession = () => null;
  const p = src.indexOf('    function pill('), q = src.indexOf('    function sessionBusy()', p);
  const c = src.indexOf('    function renderBar()'), d = src.indexOf('    /** 控制条按实际宽度', c);
  const e = src.indexOf('    function effortMenu('), f = src.indexOf('    function modeMenu(', e);
  vm.runInNewContext(src.slice(a, b) + src.slice(p, q) + src.slice(c, d) + src.slice(e, f) + '\nthis.render=renderBar;this.open=effortMenu;', env);
  return { env, st, saved, choices, render: () => { env.render(); return env.rightEl.innerHTML; }, open: env.open };
}
test('reasoning control is absent when the selected model has no declared effort capability', () => {
  const f = effortPickerFixture({ status: 'ready', models: [{ id: 'real-model-id' }] });
  assert.doesNotMatch(f.render(), /cmp-model-effort|强度未提供/);
});
test('declared effort menu sends exact advertised values and persists the selected value', async () => {
  const catalog = { status: 'ready', models: [{ id: 'real-model-id', supportedEfforts: [{ id: 'provider-specific-effort', name: '实际强度' }] }] };
  const f = effortPickerFixture(catalog);
  assert.match(f.render(), /data-cmp="model"[^>]+选择模型与思考强度/); f.open({});
  assert.deepEqual(Array.from(f.choices[0].items.filter((i) => i.id), (i) => i.id), ['provider-specific-effort']);
  f.choices[0].onSelect({ id: 'provider-specific-effort' });
  assert.equal(f.st.effort, 'provider-specific-effort'); assert.deepEqual(f.saved, ['provider-specific-effort']);
  assert.match(f.render(), /provider-specific-effort/);
  const sending = submitFixture(); sending.st.effort = f.st.effort; sending.st.target.id = 'grok'; sending.input.value = 'synthetic explicit effort';
  sending.env.M.agents = () => [{ id: 'grok', state: 'ok' }]; sending.env.M.modelCatalog = () => catalog;
  await sending.run(); assert.equal(sending.calls.length, 1); assert.equal(sending.calls[0].effort, 'provider-specific-effort');
});
test('offline catalog keeps the draft and effort until the user retries with confirmed metadata', async () => {
  const f = submitFixture(), restored = f.env.M.modelCatalog;
  f.input.value = '继续';
  f.env.M.modelCatalog = () => ({ status: 'error', models: [], error: '无法连接本机服务' });
  await f.run();
  assert.match(f.errors.at(-1), /无法连接本机服务/);
  assert.equal(f.calls.length, 0);
  assert.equal(f.st.effort, 'high');
  assert.equal(f.input.value, '继续');
  f.env.M.modelCatalog = restored;
  await f.run();
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].effort, 'high');
});
test('unconfirmed explicit effort stays visible and blocks sending until user explicitly chooses engine default', async () => {
  const f = submitFixture(); f.input.value = 'synthetic unknown effort';
  const catalog = { status: 'ready', models: [{ id: 'real-model-id' }] }; f.env.M.modelCatalog = () => catalog;
  await f.run(); assert.equal(f.calls.length, 0); assert.equal(f.st.effort, 'high'); assert.ok(f.errors.some((message) => /推理强度/.test(message)));
  const picker = effortPickerFixture(catalog); picker.st.effort = 'high';
  assert.match(picker.render(), /class="cmp-model-effort">high（待确认）/); picker.open({});
  assert.equal(picker.choices[0].items.filter((i) => typeof i.id === 'string').length, 1);
  assert.equal(picker.choices[0].items[0].title, '使用引擎默认');
  picker.choices[0].onSelect({ id: '' }); assert.equal(picker.st.effort, null); assert.deepEqual(picker.saved, [null]);
  assert.doesNotMatch(picker.render(), /cmp-model-effort|强度未提供/);
  f.st.effort = picker.st.effort; await f.run(); assert.equal(f.calls.length, 1); assert.equal(f.calls[0].effort, null);
});
test('known unsupported saved effort is rejected visibly before task submission', async () => {
  const f = submitFixture(); f.input.value = 'synthetic stale effort';
  f.env.M.modelCatalog = () => ({ status: 'ready', models: [{ id: 'real-model-id', supportedEfforts: ['low'] }] });
  await f.run(); assert.equal(f.calls.length, 0); assert.ok(f.errors.some((message) => /推理强度/.test(message))); assert.equal(f.input.value, 'synthetic stale effort');
});
test('current runtime effort is shown only for the runtime current model', () => {
  const catalog = { status: 'ready', currentModel: 'real-model-id', currentEffort: 'high', models: [{ id: 'real-model-id', supportedEfforts: ['low', 'high'] }, { id: 'other-model', supportedEfforts: ['low', 'high'] }] };
  const f = effortPickerFixture(catalog); assert.match(f.render(), /class="cmp-model-effort">high</); f.open({});
  assert.equal(f.choices[0].items[0].title, '使用引擎默认（当前：high）');
  f.st.model = 'other-model'; assert.match(f.render(), /class="cmp-model-effort">默认</);
});
test('effort selected for a new dialog persists through real preference save and restore helpers', () => {
  const st = { target: { kind: 'agent', id: 'grok' }, effort: 'provider-specific-effort', model: 'real-model-id', project: '/synthetic', mode: 'read-only' };
  let saved; const env = { st, cs: { prefs: {} }, settings: { defaultEngine: 'grok', defaultEffort: 'legacy-default' }, local: null, thread: false, MH: { save: () => { saved = JSON.parse(JSON.stringify(env.cs)); } } };
  const start = src.indexOf('    function applyAgentPrefs()'), end = src.indexOf('    /* ---------- 结构 ---------- */', start);
  vm.runInNewContext(src.slice(start, end) + '\nthis.save=persistChoice;this.restore=applyAgentPrefs;', env);
  env.save(); assert.equal(saved.prefs.grok.effort, 'provider-specific-effort');
  env.cs = saved; st.effort = null; env.restore(); assert.equal(st.effort, 'provider-specific-effort');
  st.effort = null; env.save(); env.cs = saved; st.effort = 'stale'; env.restore(); assert.equal(st.effort, null);
});
test('stale effort menu cannot select a choice removed by later runtime metadata', () => {
  const catalog = { status: 'ready', models: [{ id: 'real-model-id', supportedEfforts: ['low', 'high'] }] };
  const f = effortPickerFixture(catalog); f.open({}); catalog.models[0].supportedEfforts = ['low'];
  assert.throws(() => f.choices[0].onSelect({ id: 'high' }), /选项已变化/); assert.equal(f.saved.length, 0); assert.equal(f.st.effort, null);
});
