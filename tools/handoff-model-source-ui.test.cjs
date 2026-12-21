'use strict';
// Isolated handoff UI contract regression. No engine, network, credential or user data.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const plain = value => JSON.parse(JSON.stringify(value));
async function fixture(toEngine = 'pi', options = {}) {
  const sources = [{ id: 'source-a', revision: 3, name: 'A', models: [{ id: 'model-a' }] }, { id: 'source-b', revision: 7, name: 'B', models: [{ id: 'model-b' }] }];
  const state = { calls: [], loads: 0, closed: false, modal: null, ...options };
  const M = { session: () => state.session || null, piBindingLocked: session => !!session?.piBinding, capabilities: () => state.capabilities || {}, modelSources: sources, modelSource: id => M.modelSources.find(source => source.id === id),
    loadModelSources: async () => { state.loads++; if (state.loadError) throw state.loadError; return M.modelSources; },
    handoffPreview: async () => ({ text: 'actual prior result and validation', fileRefs: [], images: [], imageAttachmentIds: [], imageSelectionDigest: '1'.repeat(64),
      sourceCapabilities: state.sourceCapabilities }),
    handoff: async (sid, body) => { state.calls.push({ sid, body: plain(body) }); if (state.sendError) throw state.sendError; } };
  const MH = { model: M, actions: {}, views: {}, esc: value => String(value || ''), icon: () => '', engineName: String, basename: String, $$: () => [], toast() {}, modal: modal => { state.modal = modal; } };
  MH.api = { post: async () => state.targetCatalog };
  let source = fs.readFileSync(path.join(__dirname, '../v05/js/view-thread.js'), 'utf8');
  source = source.replace('  function handoffDialog(sid, m, toEngine) {', '  window.testHandoff = handoffDialog;\n  function handoffDialog(sid, m, toEngine) {');
  const context = vm.createContext({ window: { MH }, CSS: { escape: String }, setTimeout, clearTimeout });
  vm.runInContext(source, context); context.window.testHandoff('session', { id: 'message', engine: 'codex' }, toEngine);
  const nodes = {};
  const get = selector => nodes[selector] || (nodes[selector] = { value: '', textContent: '', innerHTML: '', disabled: false, hidden: false, handlers: {}, setAttribute() {}, addEventListener(name, fn) { this.handlers[name] = fn; }, focus() {} });
  const dlg = { isConnected: true, querySelector: get, addEventListener() {} };
  state.modal.onMount(dlg, () => { state.closed = true; dlg.isConnected = false; }); await new Promise(setImmediate);
  const choose = (sourceId = 'source-a', model = 'model-a') => {
    get('[data-ho-source]').value = sourceId; get('[data-ho-source]').handlers.change();
    get('[data-ho-model]').value = model; get('[data-ho-model]').handlers.change();
    get('[data-ho-mode]').value = 'read-only'; get('[data-ho-mode]').handlers.change();
  };
  return { M, state, get, choose, dlg, submit: () => get('.ho-ok').handlers.click() };
}

test('Pi handoff requires explicit selected source and enabled model before dispatch', async () => {
  const f = await fixture(); assert.equal(f.get('.ho-ok').disabled, true);
  assert.ok(f.state.modal.body.includes('data-ho-source')); assert.ok(f.state.modal.body.includes('data-ho-model'));
  f.choose('source-b', 'model-b'); assert.equal(f.get('.ho-ok').disabled, false);
  await f.submit(); assert.equal(f.state.calls.length, 1);
  assert.deepEqual(f.state.calls[0], { sid: 'session', body: { sourceMessageId: 'message', toEngine: 'pi', sourceConnectionId: 'source-b', sourceConnectionRevision: 7, model: 'model-b', executionMode: 'read-only', extraText: '', text: 'actual prior result and validation', imageAttachmentIds: [], imageSelectionDigest: '1'.repeat(64) } });
});

test('Pi handoff refresh validates captured revision and never adopts updated source silently', async () => {
  const f = await fixture(); f.choose(); f.M.modelSources[0].revision = 4;
  await f.submit(); assert.equal(f.state.calls.length, 0); assert.match(f.get('.ho-err').innerHTML, /来源.*更新|版本/);
  assert.equal(f.get('.ho-text').value, 'actual prior result and validation');
});

test('unlisted model and catalog refresh failure cannot dispatch a Pi handoff', async () => {
  const f = await fixture(); f.choose('source-a', 'model-b'); assert.equal(f.get('.ho-ok').disabled, true);
  await f.submit(); assert.equal(f.state.calls.length, 0);
  f.choose(); f.state.loadError = Error('catalog unavailable'); await f.submit();
  assert.equal(f.state.calls.length, 0); assert.match(f.get('.ho-err').innerHTML, /catalog unavailable/); assert.equal(f.state.closed, false);
});

test('native handoff does not load model sources or include Pi parameters', async () => {
  const f = await fixture('grok'); await f.submit();
  assert.equal(f.state.loads, 0); assert.equal(f.state.calls.length, 1);
  for (const key of ['sourceConnectionId', 'sourceConnectionRevision', 'model']) assert.equal(Object.hasOwn(f.state.calls[0].body, key), false);
});

test('handoff offers source capabilities for explicit reuse only when the recipient can accept them', async () => {
  const f = await fixture('grok', { sourceCapabilities: { selected: { skillNames: [], mcpServerNames: ['source-tool'] }, readSkillNames: ['source-guide'] },
    targetCatalog: { skills: [{ name: 'source-guide', displayName: 'Review Guide', available: true }],
      mcp: [{ name: 'source-tool', displayName: 'Source Tool', available: false, reason: 'unsupported transport' }] } });
  const box = f.get('.ho-capabilities');
  assert.match(box.innerHTML, /Review Guide/);
  assert.match(box.innerHTML, /disabled.*unsupported transport/);
  assert.doesNotMatch(box.innerHTML, / checked/);
  box.handlers.change({ target: { dataset: { hoCap: 'skillNames' }, value: 'source-guide', checked: true } });
  await new Promise(setImmediate);
  await f.submit();
  assert.deepEqual(f.state.calls[0].body.requirements, { skillNames: ['source-guide'], mcpServerNames: [] });
});


test('initial source metadata failure remains visible after preview succeeds', async () => {
  const f = await fixture('pi', { loadError: Error('metadata unavailable') });
  assert.equal(f.get('.ho-ok').disabled, true); assert.equal(f.get('.ho-err').hidden, false);
  assert.match(f.get('.ho-err').innerHTML, /metadata unavailable/);
  assert.equal(f.get('.ho-text').value, 'actual prior result and validation');
  await f.submit(); assert.equal(f.state.calls.length, 0);
});

test('a pending refresh blocks duplicate handoff and closing the dialog prevents dispatch', async () => {
  const f = await fixture(); f.choose(); let finish;
  f.M.loadModelSources = () => new Promise(resolve => { finish = resolve; });
  const pending = f.submit(); await f.submit();
  assert.equal(f.get('.ho-ok').disabled, true); assert.equal(f.get('[data-ho-source]').disabled, true);
  assert.equal(f.state.calls.length, 0); f.dlg.isConnected = false; finish(); await pending;
  assert.equal(f.state.calls.length, 0);
});


test('Pi handoff requires explicit supported mode and never inherits global full', async () => {
  const f = await fixture('pi', { capabilities: { executionModes: ['read-only'] } }); f.choose();
  f.get('[data-ho-mode]').value = 'full'; f.get('[data-ho-mode]').handlers.change();
  assert.equal(f.get('.ho-ok').disabled, true); await f.submit(); assert.equal(f.state.calls.length, 0);
  assert.equal(f.get('[data-ho-mode]').value, 'full');
  f.get('[data-ho-mode]').value = 'read-only'; f.get('[data-ho-mode]').handlers.change();
  await f.submit(); assert.equal(f.state.calls[0].body.executionMode, 'read-only');
});

test('an existing Pi binding locks source model and mode and preserves its captured revision', async () => {
  const f = await fixture('pi', { session: { id: 'session', piBinding: { sourceConnectionId: 'source-b', sourceConnectionRevision: 7, model: 'model-b', executionMode: 'project' } } });
  for (const selector of ['[data-ho-source]', '[data-ho-model]', '[data-ho-mode]']) assert.equal(f.get(selector).disabled, true);
  assert.equal(f.get('[data-ho-mode]').value, 'project');
  await f.submit(); assert.equal(f.state.calls.length, 1);
  assert.equal(f.state.calls[0].body.sourceConnectionId, 'source-b'); assert.equal(f.state.calls[0].body.sourceConnectionRevision, 7);
  assert.equal(f.state.calls[0].body.model, 'model-b'); assert.equal(f.state.calls[0].body.executionMode, 'project');
});
