'use strict';
// Production frontend functions with synthetic metadata only: no CLI, network, credential, or model calls.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = name => fs.readFileSync(path.join(__dirname, '../v05/js', name), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const source = (id, revision = 1) => ({ id, revision, name: 'Source ' + id, kind: 'cpa', api: 'openai-completions', baseUrl: 'https://synthetic.invalid/v1', executionTopology: 'unknown', models: [{ id: 'same-model', name: 'Same model' }] });
function modelFixture(get, post = async () => ({})) {
  const calls = [], events = [], listeners = new Map(), noop = () => {};
  const MH = { emit: (event, value) => { events.push(event); for (const fn of listeners.get(event) || []) fn(value); }, on: (event, fn) => { const list = listeners.get(event) || []; list.push(fn); listeners.set(event, list); return noop; },
    api: { get: async route => { calls.push(['GET', route]); return get(route); }, post: async (route, body) => { calls.push(['POST', route, plain(body)]); return post(route, body); }, qs: values => '?' + new URLSearchParams(Object.entries(values).filter(([, value]) => value != null)).toString() } };
  vm.runInNewContext(read('model.js'), { window: { MH }, document: { hidden: false, addEventListener: noop }, localStorage: { getItem: () => null }, setTimeout: noop, clearTimeout: noop, setInterval: noop, clearInterval: noop, console });
  return { M: MH.model, MH, calls, events };
}
function settingsFixture() {
  const M = { settings: {}, modelSourcesLoaded: true, modelSources: [source('a'), source('b')], sourceModels: {}, reasoningProfiles: [
    { id: 'official-chat', modelId: 'same-model', name: 'Official', api: 'openai-completions', levels: ['low', 'high'], defaultEffort: 'high', checkedAt: '2026-10-30', docs: ['https://example.invalid/official'], adapterSupported: true, evidence: 'official-docs-2026-10-30+bundled-pi-sdk-1.4.0' },
    { id: 'official-native', modelId: 'native-model', api: 'anthropic-messages', levels: ['high'], defaultEffort: 'high' }
  ], modelCatalog: (_, id) => M.sourceModels[id], modelSource: id => M.modelSources.find(s => s.id === id) };
  const MH = { model: M, actions: {}, views: {}, esc, on() {}, toast() {}, icon: () => '', tile: () => '', engineName: s => s, effortLabel: s => s, api: {}, modal(spec) { MH.lastModal = spec; } };
  const context = vm.createContext({ window: { MH }, console, setTimeout: () => 0, clearTimeout() {}, requestAnimationFrame: () => 0, cancelAnimationFrame() {}, document: { documentElement: { dataset: {} } } });
  vm.runInContext(read('view-settings.js').replace(/\}\)\(\);\s*$/, 'window.helpers = { piReasoningGroups, piReasoningDraft, piBulkReasoningPlan, piStatus, loadPiReasoning, SECT }; })();'), context);
  return { M, MH, h: context.window.helpers };
}
test('same model ID is presented separately per source with exact, candidate, manual, and unknown states', () => {
  const f = settingsFixture();
  f.M.sourceModels.a = { status: 'ready', models: [{ id: 'same-model', supportedEfforts: [{ id: 'high' }], defaultEffort: 'high', reasoning: { match: 'exact', profileId: 'official-chat' } }] };
  f.M.sourceModels.b = { status: 'ready', models: [{ id: 'same-model', reasoning: { match: 'unknown', candidates: ['official-chat'] } }] };
  let html = f.h.piReasoningGroups().map(g => g.html).join('');
  assert.match(html, /data-pi-source="a"/); assert.match(html, /data-pi-source="b"/);
  assert.match(html, /官方资料精确匹配/); assert.match(html, /近似建议/); assert.match(html, /采用建议/);
  assert.match(html, /2026-10-30/); assert.match(html, /https:\/\/example.invalid\/official/); assert.match(html, /自动推荐不代表供应商已验证/);
  f.M.sourceModels.a.models[0].reasoning = { match: 'manual' };
  f.M.sourceModels.b.models[0].reasoning = { match: 'unknown', candidates: [] };
  html = f.h.piReasoningGroups().map(g => g.html).join('');
  assert.match(html, /手动校准/); assert.match(html, /未识别/); assert.doesNotMatch(html, /采用建议/);
});
test('empty Pi configuration links to model sources without asking for credentials or using a native model catalog', () => {
  const f = settingsFixture(); f.M.modelSources = [];
  const html = f.h.piReasoningGroups().map(g => g.html).join('');
  assert.match(html, /设置模型来源/); assert.match(html, /href="#\/settings\/model-sources"/);
  assert.doesNotMatch(html, /type="password"|命令行自己的配置|data-pick="model"/);
});
test('manual protocol calibration keeps the saved source API and rejects incompatible auto suggestions', () => {
  const f = settingsFixture(), s = source('a');
  assert.throws(() => f.h.piReasoningDraft(s, { mode: 'auto', profileId: 'official-native' }), /兼容/);
  const draft = plain(f.h.piReasoningDraft(s, { mode: 'manual', profileId: 'official-native', levels: ['low', 'high'], defaultEffort: 'high', thinkingFormat: 'openai', supportsReasoningEffort: 'true' }));
  assert.equal(draft.api, s.api); assert.equal(draft.profileId, 'official-native');
  assert.deepEqual(draft.protocol, { thinkingFormat: 'openai', supportsReasoningEffort: true });
  assert.equal('forceAdaptiveThinking' in draft.protocol, false);
  assert.throws(() => f.h.piReasoningDraft(s, { mode: 'manual', levels: ['high'], defaultEffort: 'high', thinkingFormat: '', supportsReasoningEffort: '' }), /明确选择/);
  assert.throws(() => f.h.piReasoningDraft(s, { mode: 'manual', levels: ['low', 'high'], defaultEffort: 'high', thinkingFormat: 'deepseek', supportsReasoningEffort: 'false' }), /只选择/);
  assert.throws(() => f.h.piReasoningDraft(s, { mode: 'manual', levels: ['low'], defaultEffort: 'high' }), /默认值/);
  assert.deepEqual(plain(f.h.piReasoningDraft(s, { mode: 'auto', profileId: '' })), { mode: 'auto' });
  assert.deepEqual(plain(f.h.piReasoningDraft(s, { mode: 'disabled' })), { mode: 'disabled' });
});
test('calibration dialog is settings-only and displays protocol and explicit restore-auto controls', () => {
  const f = settingsFixture(); f.MH.actions['st-pi-reason-edit']({ dataset: { source: 'a', model: 'same-model' } });
  const modal = f.MH.lastModal;
  assert.match(modal.body, /data-pr="format"/); assert.match(modal.body, /data-pr="supports"/);
  assert.match(modal.body, /data-pr-level="high"/); assert.match(modal.foot, /data-pr-reset/);
  assert.doesNotMatch(modal.body, /type="password"/);
  const composer = read('composer.js');
  const a = composer.indexOf('    function effortMenu('), b = composer.indexOf('    function modeMenu(', a), menu = composer.slice(a, b);
  assert.doesNotMatch(menu, /thinkingFormat|reasoning_effort|forceAdaptiveThinking|data-pr=|data-pr-level/);
  assert.match(menu, /#\/settings\/agents\/pi/);
  assert.match(menu, /使用模型默认/);
});
test('Pi settings request automatic local configuration without discovering models or selecting the first model', async () => {
  const f = settingsFixture(), calls = [];
  f.M.loadReasoningProfiles = async () => { calls.push('profiles'); return []; };
  f.M.loadModelSources = async () => { calls.push('sources'); return f.M.modelSources; };
  f.M.loadModels = async (...args) => { calls.push(args); };
  await f.h.loadPiReasoning();
  assert.deepEqual(plain(calls), ['profiles', 'sources', ['pi', null, 'a', { automaticReasoning: true }], ['pi', null, 'b', { automaticReasoning: true }]]);
  assert.equal(f.M.settings.defaultModel, undefined);
});
test('save uses metadata only, preserves other model calibration, refreshes backend state and source-scoped catalog', async () => {
  let sources = [source('a'), source('b')];
  sources[0].models.push({ id: 'other', reasoning: { mode: 'disabled' } });
  const f = modelFixture(route => route === '/api/model-sources' ? { sources } : { models: [{ id: 'same-model', supportedEfforts: [{ id: 'high' }] }] }, async (_, body) => {
    sources = [{ ...body, revision: 2 }, sources[1]]; return { source: sources[0] };
  });
  await f.M.loadModelSources(); await f.M.loadModels('pi', null, 'a'); await f.M.loadModels('pi', null, 'b');
  const otherCatalog = f.M.modelCatalog('pi', 'b');
  await f.M.saveModelReasoning('a', 'same-model', { mode: 'auto' }, 1);
  const body = f.calls.find(c => c[0] === 'POST')[2];
  assert.equal('credential' in body, false); assert.equal(body.expectedRevision, 1); assert.equal(body.models[1].reasoning.mode, 'disabled');
  assert.equal(f.M.modelSource('a').revision, 2); assert.equal(f.M.modelCatalog('pi', 'b'), otherCatalog);
  assert.deepEqual(Array.from(f.M.modelCatalog('pi', 'a').models[0].supportedEfforts, x => x.id), ['high']);
  assert.ok(f.events.includes('modelSources')); assert.ok(f.events.includes('models'));
});
test('failed save does not announce success, mutate cached source, clear explicit choices, or fetch a new catalog', async () => {
  const f = modelFixture(() => ({ sources: [source('a')] }), async () => { throw Error('synthetic write failure'); });
  await f.M.loadModelSources(); const saved = f.M.modelSource('a');
  f.M.settings = { agentDefaults: { pi: { effort: 'high' } } }; f.events.length = 0;
  await assert.rejects(f.M.saveModelReasoning('a', 'same-model', { mode: 'disabled' }, 1), /write failure/);
  assert.equal(f.M.modelSource('a'), saved); assert.equal(f.M.settings.agentDefaults.pi.effort, 'high'); assert.deepEqual(f.events, []);
  assert.equal(f.calls.filter(c => c[0] === 'GET').length, 1);
});
test('source revision invalidates its pending model request and a late response cannot restore stale efforts', async () => {
  let sources = [source('a')], release, modelReads = 0;
  const f = modelFixture(route => route === '/api/model-sources' ? { sources } : ++modelReads === 1 ? new Promise(resolve => { release = resolve; }) : { models: [{ id: 'same-model', supportedEfforts: [{ id: 'low' }] }] });
  await f.M.loadModelSources(); const old = f.M.loadModels('pi', null, 'a'); await Promise.resolve();
  sources = [source('a', 2)]; await f.M.loadModelSources();
  const fresh = f.M.loadModels('pi', null, 'a'); await Promise.resolve();
  try { assert.equal(modelReads, 2, 'new revision must not share the pending request from old revision'); }
  finally { release({ models: [{ id: 'same-model', supportedEfforts: [{ id: 'high' }] }] }); await Promise.all([old, fresh]); }
  assert.deepEqual(Array.from(f.M.modelCatalog('pi', 'a').models[0].supportedEfforts, x => x.id), ['low']);
});
test('save retires older source-list requests so a late response cannot restore old revision', async () => {
  let sources = [source('a')], release, reads = 0;
  const f = modelFixture(route => route === '/api/model-sources' ? ++reads === 2 ? new Promise(resolve => { release = resolve; }) : { sources } : { models: [] }, async (_, body) => { sources = [{ ...body, revision: 2 }]; return { source: sources[0] }; });
  await f.M.loadModelSources(); const old = f.M.loadModelSources(); await Promise.resolve();
  await f.M.saveModelReasoning('a', 'same-model', { mode: 'auto' }, 1);
  release({ sources: [source('a')] }); await old;
  assert.equal(f.M.modelSource('a').revision, 2);
});
test('local source revision change blocks saving stale editor before POST', async () => {
  const f = modelFixture(() => ({ sources: [source('a', 2)] })); await f.M.loadModelSources();
  await assert.rejects(f.M.saveModelReasoning('a', 'same-model', { mode: 'auto' }, 1), /已变化/);
  assert.equal(f.calls.filter(c => c[0] === 'POST').length, 0);
});
test('re-saving the same calibration accepts an idempotent unchanged source revision', async () => {
  const saved = source('a'); saved.models[0].reasoning = { mode: 'auto' };
  const f = modelFixture(route => route === '/api/model-sources' ? { sources: [saved] } : { models: [] }, async () => ({ source: saved }));
  await f.M.loadModelSources(); await f.M.saveModelReasoning('a', 'same-model', { mode: 'auto' }, 1);
  assert.equal(f.M.modelSource('a').revision, 1);
});
test('confirmation compares manual levels and protocol, not only mode and profile', async () => {
  const saved = source('a'); saved.models[0].reasoning = { mode: 'manual', api: 'openai-completions', levels: ['low'], defaultEffort: 'low', protocol: { thinkingFormat: 'openai', supportsReasoningEffort: true } };
  const f = modelFixture(route => route === '/api/model-sources' ? { sources: [saved] } : { models: [] }, async () => ({ source: saved })); await f.M.loadModelSources();
  const changed = { ...saved.models[0].reasoning, levels: ['high'], defaultEffort: 'high' };
  await assert.rejects(f.M.saveModelReasoning('a', 'same-model', changed, 1), /未确认/);
});
test('SDK evidence remains separate while automatic matching replaces the legacy adoption prerequisite', () => {
  const f = settingsFixture(); f.M.reasoningProfiles[0].evidence = 'bundled-pi-sdk-1.4.0';
  f.M.sourceModels.a = { status: 'ready', models: [{ id: 'same-model', supportedEfforts: ['high'], reasoning: { match: 'exact', profileId: 'official-chat', active: false, requiresSave: true } }] };
  const html = f.h.piReasoningGroups().map(g => g.html).join('');
  assert.match(html, /Pi SDK目录精确匹配（待保存）/); assert.match(html, /自动匹配/); assert.match(html, /采用建议/);
  assert.doesNotMatch(html, /保存后启用档位/);
  assert.doesNotMatch(html, /官方资料精确匹配/);
});
test('manual and disabled models do not suggest replacing confirmed calibration with a candidate profile', () => {
  const f = settingsFixture(); f.M.modelSources = [source('a')];
  for (const match of ['manual', 'disabled']) {
    f.M.sourceModels.a = { status: 'ready', models: [{ id: 'same-model', reasoning: { match, mode: match, candidates: ['official-chat'] } }] };
    const html = f.h.piReasoningGroups().map(g => g.html).join('');
    assert.doesNotMatch(html, /采用建议|建议参考/); assert.match(html, /data-action="st-pi-reason-edit"/);
  }
});
test('an incomplete successful POST response is not presented as confirmed calibration', async () => {
  const f = modelFixture(() => ({ sources: [source('a')] }), async () => ({})); await f.M.loadModelSources();
  await assert.rejects(f.M.saveModelReasoning('a', 'same-model', { mode: 'auto' }, 1), /未确认/);
  assert.equal(f.calls.filter(c => c[1].startsWith('/api/engines/')).length, 0);
});
test('batch calibration saves all targets in one source revision without activating unrelated legacy rows', async () => {
  let saved = source('a'); saved.models.push({ id: 'second' }, { id: 'manual', reasoning: { mode: 'manual', api: saved.api, levels: ['high'], defaultEffort: 'high', protocol: { thinkingFormat: 'openai', supportsReasoningEffort: true } } }, { id: 'legacy' });
  const f = modelFixture(route => route === '/api/model-sources' ? { sources: [saved] } : { models: [] }, async (_, body) => { saved = { ...body, revision: 2 }; return { source: saved }; });
  await f.M.loadModelSources(); const originalManual = plain(saved.models[2].reasoning);
  await f.M.saveModelsReasoning('a', [{ modelId: 'same-model', reasoning: { mode: 'auto', profileId: 'first' } }, { modelId: 'second', reasoning: { mode: 'auto', profileId: 'second' } }], 1);
  const posts = f.calls.filter(c => c[0] === 'POST'); assert.equal(posts.length, 1); const body = posts[0][2];
  assert.equal(body.expectedRevision, 1); assert.equal('credential' in body, false); assert.equal('reasoning' in body.models[3], false);
  assert.deepEqual(body.models[2].reasoning, originalManual); assert.equal(f.M.modelSource('a').revision, 2);
  assert.equal(f.calls.filter(c => c[1].startsWith('/api/engines/')).length, 1);
});
test('batch calibration rejects empty, duplicate, unknown, or stale targets before writing', async () => {
  const f = modelFixture(() => ({ sources: [source('a', 2)] })); await f.M.loadModelSources();
  for (const changes of [[], [{ modelId: 'missing', reasoning: { mode: 'auto' } }], [{ modelId: 'same-model', reasoning: { mode: 'auto' } }, { modelId: 'same-model', reasoning: { mode: 'disabled' } }]]) await assert.rejects(f.M.saveModelsReasoning('a', changes, 2));
  await assert.rejects(f.M.saveModelsReasoning('a', [{ modelId: 'same-model', reasoning: { mode: 'auto' } }], 1), /已变化/);
  assert.equal(f.calls.filter(c => c[0] === 'POST').length, 0);
});
test('batch save confirms every target and never refreshes a successful-looking partial save', async () => {
  const saved = source('a'); saved.models.push({ id: 'second' });
  const f = modelFixture(() => ({ sources: [saved] }), async () => ({ source: saved })); await f.M.loadModelSources();
  saved.models[0].reasoning = { mode: 'auto' };
  await assert.rejects(f.M.saveModelsReasoning('a', [{ modelId: 'same-model', reasoning: { mode: 'auto' } }, { modelId: 'second', reasoning: { mode: 'disabled' } }], 1), /未确认/);
  assert.equal(f.calls.filter(c => c[1].startsWith('/api/engines/')).length, 0);
});
test('batch target metadata is captured before awaiting POST and cannot change with the editor draft', async () => {
  let saved = source('a'), release;
  const f = modelFixture(route => route === '/api/model-sources' ? { sources: [saved] } : { models: [] }, (_, body) => new Promise(resolve => { release = () => { saved = { ...body, revision: 2 }; resolve({ source: saved }); }; }));
  await f.M.loadModelSources(); const reasoning = { mode: 'manual', api: saved.api, levels: ['low'], defaultEffort: 'low', protocol: { thinkingFormat: 'openai', supportsReasoningEffort: true } };
  const pending = f.M.saveModelsReasoning('a', [{ modelId: 'same-model', reasoning }], 1);
  reasoning.levels.push('high'); reasoning.defaultEffort = 'high'; release(); await pending;
  assert.deepEqual(plain(f.M.modelSource('a').models[0].reasoning.levels), ['low']);
});
test('bulk plan preserves manual, disabled, active, ambiguous, and unrecognized models', () => {
  const f = settingsFixture(), s = source('a');
  s.models = [{ id: 'eligible' }, { id: 'manual', reasoning: { mode: 'manual' } }, { id: 'disabled', reasoning: { mode: 'disabled' } }, { id: 'active' }, { id: 'ambiguous' }, { id: 'unknown' }];
  f.M.modelSources = [s]; f.M.sourceModels.a = { status: 'ready', models: s.models.map(m => ({ id: m.id, reasoning: m.id === 'active' ? { match: 'selected', active: true, requiresSave: false, profileId: 'official-chat' } : m.id === 'ambiguous' ? { candidates: ['official-chat', 'official-native'] } : m.id === 'unknown' ? {} : { match: 'unknown', candidates: ['official-chat'] } })) };
  const plan = f.h.piBulkReasoningPlan(s); assert.deepEqual(plain(plan.changes), [{ modelId: 'eligible', reasoning: { mode: 'auto', profileId: 'official-chat' } }]);
  assert.equal(plan.skips.length, 5); assert.match(plan.skips.find(r => r.modelId === 'ambiguous').reason, /多个候选/);
});
test('cross-API bulk adoption requires explicit current protocol and copies only reference levels', () => {
  const f = settingsFixture(), s = source('a'); f.M.modelSources = [s];
  const p = f.M.reasoningProfiles[1]; p.levels = ['low', 'high']; p.defaultEffort = 'high'; p.protocol = { forceAdaptiveThinking: true }; p.thinkingLevelMap = { high: 'foreign' }; p.adapterSupported = false;
  f.M.sourceModels.a = { status: 'ready', models: [{ id: 'same-model', reasoning: { candidates: [p.id] } }] };
  assert.equal(f.h.piBulkReasoningPlan(s).changes.length, 0);
  assert.equal(f.h.piBulkReasoningPlan(s, { manualReferences: true }).changes.length, 0);
  const plan = f.h.piBulkReasoningPlan(s, { manualReferences: true, thinkingFormat: 'openai', supportsReasoningEffort: 'true' });
  assert.deepEqual(plain(plan.changes[0].reasoning), { mode: 'manual', api: s.api, profileId: p.id, levels: ['low', 'high'], defaultEffort: 'high', protocol: { thinkingFormat: 'openai', supportsReasoningEffort: true } });
  assert.equal(f.h.piBulkReasoningPlan(s, { manualReferences: true, thinkingFormat: 'qwen-chat-template', supportsReasoningEffort: 'true' }).changes.length, 0, 'No clamping or dropping unrepresentable levels');
});
test('bulk plan skips a profile with no explicit default and modal never prechecks protocol confirmation', () => {
  const f = settingsFixture(); f.M.sourceModels.a = { status: 'ready', models: [{ id: 'same-model', reasoning: { candidates: ['official-chat'] } }] };
  f.M.reasoningProfiles[0].defaultEffort = null; assert.equal(f.h.piBulkReasoningPlan(f.M.modelSource('a')).changes.length, 0);
  f.MH.actions['st-pi-reason-bulk']({ dataset: { source: 'a' } });
  assert.match(f.MH.lastModal.body, /data-pb-manual/); assert.doesNotMatch(f.MH.lastModal.body, /data-pb-manual[^>]*\schecked/);
  assert.match(f.MH.lastModal.body, /value="">请选择/); assert.doesNotMatch(f.MH.lastModal.body, /type="password"/);
});
test('an active unknown capability snapshot still needs explicit adoption and is eligible for bulk suggestions', () => {
  const f = settingsFixture(); f.M.sourceModels.a = { status: 'ready', models: [{ id: 'same-model', reasoning: { mode: 'auto', match: 'unknown', active: true, requiresSave: false, candidates: ['official-chat'] } }] };
  assert.equal(f.h.piBulkReasoningPlan(f.M.modelSource('a')).changes.length, 1);
});
test('selecting a cross-API reference profile in auto mode switches the dialog to manual and populates reference levels', () => {
  const f = settingsFixture();
  f.M.sourceModels.a = { status: 'ready', models: [{ id: 'unknown-model', reasoning: { mode: 'auto', match: 'unknown', candidates: [] } }] };
  f.M.modelSources[0].models = [{ id: 'unknown-model', reasoning: { mode: 'auto' } }];
  f.MH.actions['st-pi-reason-edit']({ dataset: { source: 'a', model: 'unknown-model' } });
  const modal = f.MH.lastModal;
  const listeners = new Map();
  const makeControl = (name, value = '') => ({ value, hidden: false, options: [{ value: '' }, { value: 'low' }, { value: 'high' }],
    addEventListener(ev, fn) { listeners.set(name + ':' + ev, fn); } });
  const controls = {
    mode: makeControl('mode', 'auto'),
    profile: makeControl('profile', ''),
    default: makeControl('default', ''),
    format: makeControl('format', ''),
    supports: makeControl('supports', ''),
    manualBox: { hidden: true },
    refBox: { hidden: false },
    docsBox: { innerHTML: '' },
    errBox: { hidden: true, textContent: '' },
    saveBtn: makeControl('save'),
    resetBtn: makeControl('reset')
  };
  const levelBoxes = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'].map(lv => ({
    dataset: { prLevel: lv }, checked: false, addEventListener() {}
  }));
  const dlg = {
    isConnected: true,
    querySelector(sel) {
      if (sel === '[data-pr="mode"]') return controls.mode;
      if (sel === '[data-pr="profile"]') return controls.profile;
      if (sel === '[data-pr="default"]') return controls.default;
      if (sel === '[data-pr="format"]') return controls.format;
      if (sel === '[data-pr="supports"]') return controls.supports;
      if (sel === '[data-pr-manual]') return controls.manualBox;
      if (sel === '[data-pr-reference]') return controls.refBox;
      if (sel === '[data-pr-docs]') return controls.docsBox;
      if (sel === '[data-pr-error]') return controls.errBox;
      if (sel === '[data-pr-save]') return controls.saveBtn;
      if (sel === '[data-pr-reset]') return controls.resetBtn;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '[data-pr-level]') return levelBoxes;
      if (sel === '[data-pr-level]:checked') return levelBoxes.filter(x => x.checked);
      return [controls.saveBtn, controls.resetBtn];
    }
  };
  modal.onMount(dlg, () => {});
  assert.equal(controls.manualBox.hidden, true);
  controls.profile.value = 'official-native';
  listeners.get('profile:change')();
  assert.equal(controls.mode.value, 'manual');
  assert.equal(controls.manualBox.hidden, false);
  assert.deepEqual(levelBoxes.filter(x => x.checked).map(x => x.dataset.prLevel), ['high']);
  assert.equal(controls.default.value, 'high');
  assert.match(controls.docsBox.innerHTML, /跨接口参考资料已载入档位/);
});
