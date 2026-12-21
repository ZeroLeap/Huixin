'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const code = fs.readFileSync(path.join(__dirname, '../v05/js/view-model-sources.js'), 'utf8');
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const good = { name: 'Test source', kind: 'cpa', api: 'openai-completions', baseUrl: 'https://example.invalid/v1', topology: 'unknown', credential: '' };
function setup() {
  const state = { posts: [], events: [] };
  const MH = { esc, icon: () => '', emit: event => state.events.push(event), api: { get: async () => ({ sources: [] }), post: async (url, body) => { state.posts.push({ url, body: JSON.parse(JSON.stringify(body)) }); return { source: { id: 'src1' } }; } } };
  const context = vm.createContext({ window: { MH }, URL, AbortController, console });
  vm.runInContext(code.replace(/\}\)\(\);\s*$/, 'window.helpers = { buildDraft, sourceHtml, errorText, discoveryDraft }; })();'), context);
  return { MH, state, h: context.window.helpers };
}
const plain = x => JSON.parse(JSON.stringify(x));
test('source registration keeps kind and API independent, with explicit execution topology', () => {
  const { h } = setup();
  assert.deepEqual(plain(h.buildDraft(good, [{ id: 'model-x', name: '' }])), { name: good.name, kind: 'cpa', api: 'openai-completions', baseUrl: good.baseUrl, models: [{ id: 'model-x', name: 'model-x' }], executionTopology: 'unknown' });
  assert.equal(h.buildDraft({ ...good, kind: 'magpie', api: 'anthropic-messages', topology: 'cli-backed' }, [{ id: 'a' }]).executionTopology, 'cli-backed');
});
test('URL credentials/query/hash and remote HTTP cannot be persisted as public metadata', () => {
  const { h } = setup();
  for (const url of ['https://user:secret@example.invalid', 'https://example.invalid/?key=SECRET', 'https://example.invalid/#SECRET', 'http://remote.invalid/v1', 'file:///secret']) assert.throws(() => h.buildDraft({ ...good, baseUrl: url }, [{ id: 'a' }]));
  assert.equal(h.buildDraft({ ...good, baseUrl: 'http://127.0.0.1:8888/v1' }, [{ id: 'a' }]).baseUrl, 'http://127.0.0.1:8888/v1');
});
test('missing and duplicate model IDs rejected, omitted credential preserves while explicit clear deletes', () => {
  const { h } = setup();
  assert.throws(() => h.buildDraft(good, []));
  assert.throws(() => h.buildDraft(good, [{ id: 'a' }, { id: 'a' }]));
  assert.throws(() => h.buildDraft(good, [{ id: ' ' }]));
  assert.equal('credential' in h.buildDraft(good, [{ id: 'a' }], 'source-id'), false);
  assert.equal(h.buildDraft({ ...good, clearCredential: true }, [{ id: 'a' }]).credential, null);
});
test('editing preserves source identity and existing models while accepting catalog IDs without a second registration step', () => {
  const { h } = setup();
  const body = h.buildDraft(good, [{ id: 'existing-real-id', name: 'Existing' }, { id: 'provider/model:2026-10', name: 'Selected' }], 'existing-source-id');
  assert.equal(body.id, 'existing-source-id');
  assert.deepEqual(plain(body.models), [{ id: 'existing-real-id', name: 'Existing' }, { id: 'provider/model:2026-10', name: 'Selected' }]);
  assert.equal('credential' in body, false);
});
test('untrusted metadata escaped; saved sources are explicitly not verified; no stored credential projected', () => {
  const { h } = setup();
  const html = h.sourceHtml({ id: 's" onclick="oops', name: '<script>evil</script>', baseUrl: '<img>', kind: 'magpie', models: [{ id: '<b>model</b>' }], credential: 'NEVER_SHOW_THIS_SECRET', hasCredential: true, credentialStorage: 'memory' });
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>|<img>|NEVER_SHOW_THIS_SECRET| onclick="/);
  assert.match(html, /已登记 · 未验证/);
  assert.match(html, /进程内存/);
});
test('backend errors never echo arbitrary payloads or credentials', () => {
  const { h } = setup();
  assert.doesNotMatch(h.errorText({ message: 'SECRET', status: 400, body: { error: 'SECRET' } }), /SECRET/);
  assert.match(h.errorText({ status: 409, body: { code: 'credential_reentry_required' } }), /重新填写 API Key/);
  assert.doesNotMatch(code, /localStorage|sessionStorage/);
});
function mountFixture(env) {
  const boxes = new Map(), rows = [];
  function element() { return { value: '', checked: false, disabled: false, hidden: false, textContent: '', innerHTML: '', dataset: {}, handlers: {}, addEventListener(k, fn) { this.handlers[k] = fn; }, removeEventListener(k) { delete this.handlers[k]; }, setAttribute() {}, focus() {}, scrollIntoView() {} }; }
  ['name','kind','api','baseUrl','credential','topology','clear-credential'].forEach(k => { const el = element(); el.value = good[k] || ''; el.id = 'ms-' + k; boxes.set('#ms-' + k, el); });
  const modelFields = { '[data-ms-model-id]': Object.assign(element(), { value: 'fixture-model' }), '[data-ms-model-name]': Object.assign(element(), { value: 'Fixture Model' }) };
  function modelRow(fields) { const row = { querySelector: q => q === 'input' ? fields['[data-ms-model-id]'] : fields[q], remove() { const index = rows.indexOf(row); if (index >= 0) rows.splice(index, 1); } }; rows.push(row); return row; }
  modelRow(modelFields);
  const models = element(); let modelHtml = '';
  Object.defineProperty(models, 'innerHTML', { get: () => modelHtml, set: value => { modelHtml = value; if (!value) rows.length = 0; } });
  models.insertAdjacentHTML = (_, html) => {
    const decode = value => value.replace(/&quot;/g, '\"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    const value = attr => decode(html.match(new RegExp(attr + '[^>]*value="([^"]*)"'))?.[1] || '');
    modelRow({ '[data-ms-model-id]': Object.assign(element(), { value: value('data-ms-model-id') }), '[data-ms-model-name]': Object.assign(element(), { value: value('data-ms-model-name') }) });
  };
  Object.defineProperty(models, 'lastElementChild', { get: () => rows.at(-1) });
  boxes.set('[data-ms-models]', models);
  const root = { handlers: {}, querySelector(s) { if (!boxes.has(s)) { const el = element(); if (s.startsWith('#')) el.id = s.slice(1); boxes.set(s, el); } return boxes.get(s); }, querySelectorAll(s) { if (s === '.ms-model-row') return rows; return []; }, addEventListener(k, fn) { this.handlers[k] = fn; }, removeEventListener(k) { delete this.handlers[k]; } };
  boxes.get('#ms-credential').value = 'FAKE_CREDENTIAL_ONLY';
  const cleanup = env.MH.modelSourcesSettings.mount(root);
  return { root, boxes, rows, modelFields, cleanup, submit: e => root.querySelector('[data-ms-editor]').handlers.submit(e),
    check: (id, checked = true) => root.handlers.change({ target: { dataset: { msCatalogModel: id }, checked } }),
    search: value => { root.querySelector('#ms-catalog-search').value = value; root.handlers.input({ target: { id: 'ms-catalog-search' } }); },
    click: (action, sourceId) => root.handlers.click({ target: { closest: () => ({ dataset: { ms: action, sourceId } }) } }) };
}
test('submit clears credential immediately, blocks duplicate saves, and never echoes server failure', async () => {
  const env = setup(); let reject;
  env.MH.api.post = (url, body) => { env.state.posts.push({ url, body: plain(body) }); return new Promise((_, no) => { reject = no; }); };
  const f = mountFixture(env); await Promise.resolve(); await Promise.resolve();
  const pending = f.submit({ preventDefault() {} });
  assert.equal(f.boxes.get('#ms-credential').value, '');
  await f.submit({ preventDefault() {} });
  assert.equal(env.state.posts.length, 1);
  assert.equal(env.state.posts[0].body.credential, 'FAKE_CREDENTIAL_ONLY');
  reject({ status: 400, message: 'FAKE_CREDENTIAL_ONLY' }); await pending;
  assert.doesNotMatch(f.root.querySelector('[data-ms-error]').textContent, /FAKE_CREDENTIAL_ONLY/);
  assert.equal(f.boxes.get('#ms-name').value, good.name);
  f.cleanup();
});
test('unmount clears unsent credentials and ignores late mutation responses', async () => {
  const env = setup(); let resolve;
  env.MH.api.post = () => new Promise(done => { resolve = done; });
  const f = mountFixture(env); await Promise.resolve(); await Promise.resolve();
  const pending = f.submit({ preventDefault() {} });
  f.boxes.get('#ms-credential').value = 'ANOTHER_FAKE_SECRET';
  f.cleanup(); assert.equal(f.boxes.get('#ms-credential').value, '');
  resolve({ source: { id: 'x' } }); await pending;
  assert.deepEqual(env.state.events, []);
  assert.equal(f.root.querySelector('[data-ms-feedback]').textContent, '');
});
test('an incomplete successful HTTP response is not presented as a confirmed registration', async () => {
  const env = setup(); env.MH.api.post = async () => ({});
  const f = mountFixture(env); await Promise.resolve(); await Promise.resolve();
  await f.submit({ preventDefault() {} });
  assert.match(f.root.querySelector('[data-ms-error]').textContent, /无法确认/);
  assert.equal(f.root.querySelector('[data-ms-feedback]').textContent, '');
  assert.equal(f.boxes.get('#ms-credential').value, '');
  assert.deepEqual(env.state.events, []);
  f.cleanup();
});
function settingsFixture(initial) {
  const writes = [];
  const M = { settings: initial, agents: () => [{ id: 'codex' }], patchSettings: async body => { writes.push(plain(body)); Object.assign(M.settings, body); } };
  const MH = { model: M, actions: {}, views: {}, esc, on() {}, toast() {}, icon: () => '', engineName: s => s };
  const context = vm.createContext({ window: { MH }, console, setTimeout: () => 0, clearTimeout() {}, requestAnimationFrame: () => 0, cancelAnimationFrame() {}, document: { documentElement: { dataset: {} } } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../v05/js/view-settings.js'), 'utf8'), context);
  return { MH, M, writes };
}
test('runtime seconds convert to milliseconds, zero retained, invalid values do not write', async () => {
  const f = settingsFixture({ idleRuntimeTtlMs: 60000, maxIdleRuntimes: 2 });
  f.MH.actions['st-runtime-policy']({ dataset: { runtimePolicy: 'idleRuntimeTtlMs' }, value: '90' });
  await new Promise(setImmediate);
  assert.deepEqual(f.writes[0], { idleRuntimeTtlMs: 90000 });
  f.MH.actions['st-runtime-policy']({ dataset: { runtimePolicy: 'maxIdleRuntimes' }, value: '0' });
  await new Promise(setImmediate);
  assert.deepEqual(f.writes[1], { maxIdleRuntimes: 0 });
  for (const value of ['', '-1', '33', '2.5']) f.MH.actions['st-runtime-policy']({ dataset: { runtimePolicy: 'maxIdleRuntimes' }, value });
  await new Promise(setImmediate);
  assert.equal(f.writes.length, 2);
});
test('engine override preserves other engine limits and inherit removes only selected override', async () => {
  const f = settingsFixture({ engineConcurrencyLimits: { codex: 2, grok: 3 } });
  f.MH.actions['st-engine-limit']({ dataset: { engineLimit: 'pi' }, value: '4' });
  await new Promise(setImmediate);
  assert.deepEqual(f.writes[0], { engineConcurrencyLimits: { codex: 2, grok: 3, pi: 4 } });
  f.MH.actions['st-engine-limit']({ dataset: { engineLimit: 'codex' }, value: '' });
  await new Promise(setImmediate);
  assert.deepEqual(f.writes[1], { engineConcurrencyLimits: { grok: 3, pi: 4 } });
});
const catalogModels = [{ id: 'first-model', name: 'First' }, { id: 'selected-model', name: '<script>Chosen</script>' }];
async function catalogFixture(models = catalogModels, saved = []) {
  const env = setup();
  env.MH.api.get = async () => ({ sources: saved });
  env.MH.api.post = async (url, body) => { env.state.posts.push({ url, body: plain(body) }); return url.endsWith('/discover') ? { catalogOnly: true, models } : { source: { id: 'saved-source' } }; };
  const f = mountFixture(env); f.rows.length = 0; await Promise.resolve(); await Promise.resolve();
  return { env, f };
}
const submit = f => f.submit({ preventDefault() {} });
const listHtml = f => f.root.querySelector('[data-ms-catalog-list]').innerHTML;
test('catalog discovery preserves API Key; multiple checkboxes save exact IDs and names without another confirmation', async () => {
  const { env, f } = await catalogFixture();
  await f.click('discover');
  assert.equal(env.state.posts.length, 1);
  assert.deepEqual(env.state.posts[0], { url: '/api/model-sources/discover', body: { baseUrl: good.baseUrl, api: good.api, credential: 'FAKE_CREDENTIAL_ONLY' } });
  assert.equal(f.boxes.get('#ms-credential').value, 'FAKE_CREDENTIAL_ONLY');
  assert.equal(f.rows.length, 0);
  assert.match(listHtml(f), /type="checkbox"/);
  assert.match(listHtml(f), /&lt;script&gt;/);
  assert.doesNotMatch(listHtml(f), /<script>|FAKE_CREDENTIAL_ONLY| checked/);
  assert.match(f.root.querySelector('[data-ms-discovery-note]').textContent, /仅确认目录可达，尚未执行推理/);
  await f.check('first-model'); await f.check('selected-model');
  assert.equal(f.root.querySelector('[data-ms-selection-count]').textContent, '已选 2 / 100');
  await submit(f);
  assert.deepEqual(env.state.posts[1].body.models, catalogModels);
  assert.equal('id' in env.state.posts[1].body, false);
  assert.equal(f.boxes.get('#ms-credential').value, ''); f.cleanup();
});
test('unchecking removes a model from save and rechecking does not duplicate it', async () => {
  const { env, f } = await catalogFixture(); await f.click('discover');
  await f.check('first-model'); await f.check('selected-model'); await f.check('first-model', false); await f.check('selected-model');
  assert.equal(f.root.querySelector('[data-ms-selection-count]').textContent, '已选 1 / 100');
  await submit(f); assert.deepEqual(env.state.posts.at(-1).body.models, [catalogModels[1]]); f.cleanup();
});
test('search filters ID and name without discarding selections; select-visible includes only current results', async () => {
  const models = [{ id: 'alpha/one', name: 'One' }, { id: 'beta/two', name: 'Beta Two' }, { id: 'beta/three', name: 'Three' }];
  const { env, f } = await catalogFixture(models); await f.click('discover'); await f.check('alpha/one');
  f.search('BETA'); assert.doesNotMatch(listHtml(f), /alpha\/one/); assert.match(listHtml(f), /beta\/two/);
  await f.click('select-visible');
  assert.equal(f.root.querySelector('[data-ms-selection-count]').textContent, '已选 3 / 100');
  f.search('no-match'); assert.match(listHtml(f), /没有匹配的模型/);
  f.search('One'); assert.match(listHtml(f), /alpha\/one/); assert.doesNotMatch(listHtml(f), /beta\/two/);
  await submit(f); assert.deepEqual(env.state.posts.at(-1).body.models, models); f.cleanup();
});
test('new source has no forced manual row and manual fallback is saved alongside checked models', async () => {
  const { env, f } = await catalogFixture(); f.click('new');
  assert.equal(f.rows.length, 0);
  for (const key of ['name', 'baseUrl']) f.boxes.get('#ms-' + key).value = good[key];
  f.boxes.get('#ms-credential').value = 'FAKE_CREDENTIAL_ONLY';
  await f.click('discover'); await f.check('first-model'); f.click('add-model');
  assert.equal(f.rows.length, 1);
  f.rows[0].querySelector('[data-ms-model-id]').value = 'manual-only';
  f.rows[0].querySelector('[data-ms-model-name]').value = 'Manual';
  await submit(f); assert.deepEqual(env.state.posts.at(-1).body.models, [catalogModels[0], { id: 'manual-only', name: 'Manual' }]); f.cleanup();
});
test('clear selection removes all checkboxes while retaining an explicit manual fallback', async () => {
  const { env, f } = await catalogFixture(); await f.click('discover'); await f.click('select-visible');
  f.click('add-model'); f.rows[0].querySelector('[data-ms-model-id]').value = 'manual-only';
  f.click('clear-selected');
  assert.equal(f.root.querySelector('[data-ms-selection-count]').textContent, '已选 0 / 100');
  assert.doesNotMatch(listHtml(f), / checked/);
  await submit(f); assert.deepEqual(env.state.posts.at(-1).body.models, [{ id: 'manual-only', name: 'manual-only' }]); f.cleanup();
});
test('refresh preserves checked and saved models including models absent from the refreshed directory', async () => {
  const saved = { ...good, id: 'existing-source', executionTopology: 'unknown', models: [{ id: 'saved-only', name: 'Saved model' }], hasCredential: true };
  const { env, f } = await catalogFixture(catalogModels, [saved]); f.click('edit', saved.id);
  assert.equal(f.rows.length, 0); assert.match(listHtml(f), /saved-only/); assert.match(listHtml(f), / checked/);
  f.boxes.get('#ms-credential').value = 'FAKE_CREDENTIAL_ONLY';
  await f.click('discover'); await f.check('selected-model'); await f.click('discover');
  assert.equal(f.root.querySelector('[data-ms-selection-count]').textContent, '已选 2 / 100');
  await f.check('saved-only', false); await submit(f);
  assert.equal(env.state.posts.at(-1).body.id, saved.id);
  assert.deepEqual(env.state.posts.at(-1).body.models, [catalogModels[1]]); f.cleanup();
});
test('editing unchanged source discovers with its reference and saves without requiring API Key again', async () => {
  const saved = { ...good, id: 'existing-source', models: [catalogModels[0]], executionTopology: 'unknown', hasCredential: true };
  const { env, f } = await catalogFixture(catalogModels, [saved]); f.click('edit', saved.id);
  assert.equal(f.boxes.get('#ms-credential').value, '');
  await f.click('discover');
  assert.deepEqual(env.state.posts[0].body, { baseUrl: good.baseUrl, api: good.api, sourceConnectionId: saved.id });
  await f.check('selected-model'); await submit(f);
  assert.equal('credential' in env.state.posts.at(-1).body, false);
  assert.deepEqual(env.state.posts.at(-1).body.models, catalogModels); f.cleanup();
});
test('stored source Key reference is never used for a changed endpoint/protocol or an explicit Key clear', async () => {
  for (const mutation of ['address', 'protocol', 'clear']) {
    const saved = { ...good, id: 'existing-source', models: [catalogModels[0]], executionTopology: 'unknown' };
    const { env, f } = await catalogFixture(catalogModels, [saved]); f.click('edit', saved.id);
    if (mutation === 'address') f.boxes.get('#ms-baseUrl').value = 'https://other.invalid/v1';
    if (mutation === 'protocol') f.boxes.get('#ms-api').value = 'openai-responses';
    if (mutation === 'clear') f.boxes.get('#ms-clear-credential').checked = true;
    await f.click('discover'); assert.equal('sourceConnectionId' in env.state.posts[0].body, false); f.cleanup();
  }
});
test('replacing or clearing API Key does not discard selected models', async () => {
  for (const id of ['ms-credential', 'ms-clear-credential']) {
    const { env, f } = await catalogFixture(); await f.click('discover'); await f.check('first-model');
    if (id === 'ms-credential') f.boxes.get('#ms-credential').value = 'REPLACEMENT_FAKE_ONLY';
    await f.root.handlers.change({ target: { id } });
    assert.equal(f.root.querySelector('[data-ms-selection-count]').textContent, '已选 1 / 100');
    await submit(f); assert.deepEqual(env.state.posts.at(-1).body.models, [catalogModels[0]]); f.cleanup();
  }
});
test('bulk selection enforces 100-model bound atomically; it never silently truncates catalog results', async () => {
  const models = Array.from({ length: 101 }, (_, index) => ({ id: 'id-' + index, name: 'Model ' + index }));
  const { env, f } = await catalogFixture(models); await f.click('discover'); f.click('select-visible');
  assert.equal(f.root.querySelector('[data-ms-selection-count]').textContent, '已选 0 / 100');
  assert.match(f.root.querySelector('[data-ms-error]').textContent, /超出 100/);
  for (let index = 0; index < 100; index++) await f.check('id-' + index);
  await f.check('id-100'); assert.equal(f.root.querySelector('[data-ms-selection-count]').textContent, '已选 100 / 100');
  await submit(f); assert.deepEqual(env.state.posts.at(-1).body.models, models.slice(0, 100)); f.cleanup();
});
test('changing endpoint identity invalidates current catalog selections and ignores an in-flight old directory', async () => {
  for (const id of ['ms-kind', 'ms-api', 'ms-baseUrl']) {
    const { env, f } = await catalogFixture(); await f.click('discover'); await f.check('first-model');
    f.root.handlers.input({ target: { id } });
    assert.equal(f.root.querySelector('[data-ms-selection-count]').textContent, '已选 0 / 100');
    assert.equal(f.root.querySelector('[data-ms-catalog]').hidden, true);
    let resolve; env.MH.api.post = () => new Promise(done => { resolve = done; });
    const pending = f.click('discover'); f.root.handlers.input({ target: { id } });
    resolve({ catalogOnly: true, models: [{ id: 'old-model', name: 'Old' }] }); await pending;
    assert.doesNotMatch(listHtml(f), /old-model/); f.cleanup();
  }
});
test('discovery failure never echoes key or body; empty refresh preserves selected models and does not imply inference', async () => {
  const { env, f } = await catalogFixture(); await f.click('discover'); await f.check('first-model');
  env.MH.api.post = async () => { throw { status: 502, message: 'FAKE_CREDENTIAL_ONLY', body: { error: 'model_discovery_auth_failed' } }; };
  await f.click('discover'); assert.match(f.root.querySelector('[data-ms-error]').textContent, /API Key/);
  assert.doesNotMatch(f.root.querySelector('[data-ms-error]').textContent, /FAKE_CREDENTIAL_ONLY/);
  assert.equal(f.boxes.get('#ms-credential').value, 'FAKE_CREDENTIAL_ONLY');
  env.MH.api.post = async () => ({ catalogOnly: true, models: [] }); await f.click('discover');
  assert.match(f.root.querySelector('[data-ms-discovery-note]').textContent, /没有返回模型.*尚未执行推理/);
  assert.match(listHtml(f), /first-model/); assert.equal(f.root.querySelector('[data-ms-selection-count]').textContent, '已选 1 / 100'); f.cleanup();
});
test('leaving discovery clears key and suppresses late updates', async () => {
  const { env, f } = await catalogFixture(); let resolve;
  env.MH.api.post = () => new Promise(done => { resolve = done; });
  const pending = f.click('discover'); f.cleanup();
  resolve({ catalogOnly: true, models: [{ id: 'late', name: 'Late' }] }); await pending;
  assert.equal(f.boxes.get('#ms-credential').value, ''); assert.doesNotMatch(listHtml(f), /late/);
});
test('model source rendering uses searchable native checkbox group and API Key copy', () => {
  const { MH } = setup(); const html = MH.modelSourcesSettings.render();
  assert.match(html, /API Key/); assert.match(html, /ms-catalog-search/); assert.match(html, /全选当前结果/);
  assert.doesNotMatch(html, /凭据|API API Key|add-selected-model|ms-catalog-select|再次填写/);
  assert.match(html, /目录不可用时/);
});

test('cleared selection cannot save zero models and arbitrary checkbox IDs cannot introduce unlisted models', async () => {
  const { env, f } = await catalogFixture(); await f.click('discover'); await f.check('not-from-directory');
  assert.equal(f.root.querySelector('[data-ms-selection-count]').textContent, '已选 0 / 100');
  await submit(f); assert.equal(env.state.posts.length, 1);
  assert.match(f.root.querySelector('[data-ms-error]').textContent, /请选择 1 至 100/); f.cleanup();
});
test('explicit replacement API Key takes precedence over saved source reference without losing saved selections', async () => {
  const saved = { ...good, id: 'existing-source', models: [catalogModels[0]], executionTopology: 'unknown' };
  const { env, f } = await catalogFixture(catalogModels, [saved]); f.click('edit', saved.id);
  f.boxes.get('#ms-credential').value = 'EXPLICIT_FAKE_ONLY';
  f.root.handlers.input({ target: { id: 'ms-credential' } }); await f.click('discover');
  assert.equal(env.state.posts[0].body.credential, 'EXPLICIT_FAKE_ONLY');
  assert.equal('sourceConnectionId' in env.state.posts[0].body, false);
  assert.equal(f.root.querySelector('[data-ms-selection-count]').textContent, '已选 1 / 100'); f.cleanup();
});

test('editing permits uncheck and recheck of saved catalog-external models without a directory request', async () => {
  const savedModel = { id: 'saved-outside-directory', name: 'Saved outside directory' };
  const saved = { ...good, id: 'existing-source', models: [savedModel], executionTopology: 'unknown' };
  const { env, f } = await catalogFixture([], [saved]); f.click('edit', saved.id);
  await f.check(savedModel.id, false);
  assert.match(listHtml(f), /saved-outside-directory/); assert.doesNotMatch(listHtml(f), / checked/);
  assert.equal(f.root.querySelector('[data-ms-catalog]').hidden, false);
  await f.check(savedModel.id); assert.equal(env.state.posts.length, 0);
  await submit(f); assert.deepEqual(env.state.posts[0].body.models, [savedModel]); f.cleanup();
});
test('a previously checked model missing on refresh remains available to uncheck and recheck', async () => {
  const { env, f } = await catalogFixture(); await f.click('discover'); await f.check('first-model');
  env.MH.api.post = async (url, body) => { env.state.posts.push({ url, body: plain(body) }); return url.endsWith('/discover') ? { catalogOnly: true, models: [] } : { source: { id: 'saved' } }; };
  await f.click('discover'); await f.check('first-model', false);
  assert.match(listHtml(f), /first-model/);
  await f.check('first-model'); await submit(f); assert.deepEqual(env.state.posts.at(-1).body.models, [catalogModels[0]]); f.cleanup();
});

test('discovery keeps explicit image/text/unknown modalities through selection and save', async () => {
  const models = [{id:'vision',name:'Vision',input:['text','image']},{id:'text',name:'Text',input:['text']},{id:'unknown',name:'Unknown'}];
  const {env,f} = await catalogFixture(models);
  await f.click('discover'); await f.click('select-visible'); await submit(f);
  assert.deepEqual(env.state.posts.at(-1).body.models, [
    {id:'vision',name:'Vision',input:['text','image'],inputSource:'endpoint'},
    {id:'text',name:'Text',input:['text'],inputSource:'endpoint'},
    {id:'unknown',name:'Unknown'},
  ]);
  f.cleanup();
});
test('discovering an older saved model fills missing image metadata without overwriting text-only', async () => {
  const models = [{id:'old',name:'Old',input:['text','image']},{id:'manual-text',name:'Manual',input:['text','image']}];
  const saved = {...good,id:'existing-source',models:[{id:'old',name:'Old'},{id:'manual-text',name:'Manual',input:['text']}],executionTopology:'unknown'};
  const {env,f} = await catalogFixture(models,[saved]);
  f.click('edit',saved.id); await f.click('discover'); await submit(f);
  assert.deepEqual(env.state.posts.at(-1).body.models, [{...models[0],inputSource:'endpoint'},{id:'manual-text',name:'Manual',input:['text']}]);
  f.cleanup();
});
test('empty or malformed discovered modality metadata stays unknown instead of inventing support', async () => {
  const models = [{id:'empty',name:'Empty',input:[]},{id:'invalid',name:'Invalid',input:'image'},{id:'other',name:'Other',input:['audio']}];
  const {env,f} = await catalogFixture(models);
  await f.click('discover'); await f.click('select-visible'); await submit(f);
  assert.deepEqual(env.state.posts.at(-1).body.models, models.map(({id,name})=>({id,name})));
  f.cleanup();
});

test('Pi task deadline UI stores seconds as milliseconds and preserves unlimited zero', async () => {
  const f = settingsFixture({piTurnTimeoutMs: 0});
  const el = {dataset: {runtimePolicy: 'piTurnTimeoutMs'}, value: '900'};
  f.MH.actions['st-runtime-policy'](el); await new Promise(setImmediate);
  assert.deepEqual(f.writes[0], {piTurnTimeoutMs: 900000});
  el.value = '0'; f.MH.actions['st-runtime-policy'](el); await new Promise(setImmediate);
  assert.deepEqual(f.writes[1], {piTurnTimeoutMs: 0});
  for (const value of ['', '-1', '86401', 'Infinity', '0.0001']) {
    el.value = value; f.MH.actions['st-runtime-policy'](el);
  }
  await new Promise(setImmediate); assert.equal(f.writes.length, 2);
});
