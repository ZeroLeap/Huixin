'use strict';
// Production settings/controller with fake local APIs only. No browser, model,
// external URL fetch, credential access, or user configuration read/write.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const plain = value => JSON.parse(JSON.stringify(value));
const tick = () => new Promise(resolve => setImmediate(resolve));
const gate = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
function fixture(options = {}) {
  const calls = { get: [], patch: [], post: [], confirms: [], toasts: [] }, listeners = new Map();
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let server, health = { status: 'healthy', writable: true, retryable: false };
  const api = {
    async get(url) { calls.get.push(url); if (options.get) return options.get(url, plain(server), health, calls.get.length);
      if (url === '/api/settings') return plain(server); if (url === '/api/persistence') return plain(health); throw Error('Unexpected non-local-settings request'); },
    async post(url, body) { calls.post.push({ url, body: plain(body) }); if (options.post) return options.post(url, body); health = { status: 'healthy', writable: true }; return plain(health); }
  };
  const model = { settings: {}, async patchSettings(body) { calls.patch.push(plain(body)); if (options.patch) await options.patch(body); server = { ...server, ...plain(body) }; model.settings = plain(server); return plain(server); } };
  const MH = { model, api, esc, actions: {}, views: {}, icon: () => '', sym: () => '', engineName: String,
    emit: event => { (listeners.get(event) || []).forEach(fn => fn()); }, on: (event, fn) => { const list = listeners.get(event) || []; list.push(fn); listeners.set(event, list); return () => listeners.set(event, (listeners.get(event) || []).filter(value => value !== fn)); } };
  const context = vm.createContext({ window: { MH }, URL, console, setTimeout: () => 1, clearTimeout() {}, requestAnimationFrame: () => 1, cancelAnimationFrame() {}, Map, Set });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../v05/js/web-tools-ui.js'), 'utf8'), context);
  server = { webTools: plain(MH.webToolsUI.defaults()) }; model.settings = plain(server);
  const ui = MH.webToolsUI.createController({ model, api, esc, confirm: value => calls.confirms.push(value), toast: value => calls.toasts.push(value) });
  return { calls, MH, model, api, ui, context, setServer: value => { server = plain(value); model.settings = plain(value); }, setHealth: value => { health = plain(value); },
    async ready() { await ui.load(); await ui.readHealth(); }, host() { const events = new Map(); return { events, addEventListener: (name, fn) => events.set(name, fn), removeEventListener: name => events.delete(name) }; } };
}
function configure(f) { f.ui.update('fetch.enabled', true); f.ui.update('fetch.maxAgeSeconds', '0'); f.ui.update('search.enabled', true); f.ui.update('search.driver', 'searxng'); f.ui.update('search.endpoint', 'https://search.synthetic.example/'); f.ui.update('search.allowedDomains', 'example.com\nexample.org'); }
test('new controls use automatic native search while fetch stays disabled, without any request', () => {
  const f = fixture(), html = f.ui.render();
  assert.equal(f.ui.state.draft['fetch.enabled'], false); assert.equal(f.ui.state.draft['search.enabled'], true); assert.equal(f.ui.state.draft['search.driver'], 'native_auto'); assert.equal(f.ui.state.draft['search.endpoint'], '');
  assert.match(html, /不会自动选择公共服务/); assert.match(html, /保存配置不会发起搜索/); assert.match(html, /关闭保温不等于关闭供应商提示缓存/);
  assert.doesNotMatch(html, /type="password"|data-web-tools-field="[^"]*(?:key|credential|token)[^"]*"/i);
  assert.deepEqual(f.calls.get, []); assert.deepEqual(f.calls.patch, []); assert.deepEqual(f.calls.post, []);
});
test('a confirmed save uses the actual settings contract and a fresh controller restores saved values', async () => {
  const f = fixture(); await f.ready(); configure(f);
  assert.equal(await f.ui.save(), true); assert.equal(f.calls.patch.length, 1);
  const config = f.calls.patch[0].webTools;
  assert.equal(config.version, 1); assert.equal(config.fetch.maxAgeSeconds, 0); assert.equal(config.search.driver, 'searxng');
  assert.equal(config.search.endpoint, 'https://search.synthetic.example/'); assert.deepEqual(config.search.allowedDomains, ['example.com', 'example.org']);
  assert.equal(f.ui.state.saved, true); assert.equal(f.ui.state.dirty, false);
  const next = f.MH.webToolsUI.createController({ model: f.model, api: f.api, esc: f.MH.esc }); await next.load();
  assert.equal(next.state.draft['search.endpoint'], config.search.endpoint); assert.equal(next.state.draft['fetch.enabled'], true);
  assert.ok(f.calls.get.every(url => ['/api/settings', '/api/persistence'].includes(url)), 'nothing contacts the configured search endpoint');
});
test('missing settings or enabling search without a chosen endpoint cannot be called successful', async () => {
  const f = fixture(); await f.ready(); f.ui.update('search.enabled', true); f.ui.update('search.driver', 'searxng');
  assert.equal(await f.ui.save(), false); assert.match(f.ui.state.error, /先配置/); assert.equal(f.calls.patch.length, 0);
  f.setServer({}); assert.equal(await f.ui.load(true), false); assert.match(f.ui.state.error, /有效的联网配置/); assert.equal(f.ui.state.saved, false);
});
test('invalid TTL, secret-bearing URLs, wildcards and filter choices fail before a write', async () => {
  for (const [key, value] of [['fetch.maxAgeSeconds', '-1'], ['search.maxAgeSeconds', '3601'], ['fetch.maxAgeSeconds', '1e2'], ['search.endpoint', 'https://user:secret@search.example/'],
    ['search.endpoint', 'https://search.example/?token=secret'], ['fetch.allowedDomains', '*.example.com'], ['search.safeSearch', '3']]) {
    const f = fixture(); await f.ready(); f.ui.update('search.driver', 'searxng'); f.ui.update(key, value); assert.equal(await f.ui.save(), false, key); assert.equal(f.calls.patch.length, 0); assert.equal(f.ui.state.draft[key], value);
  }
});
test('write and read-back failures preserve the exact draft and never announce saved', async () => {
  for (const mode of ['write', 'readback']) {
    let settingsReads = 0;
    const f = fixture({ patch: mode === 'write' ? async () => { throw Error('SYNTHETIC_WRITE_FAILED'); } : undefined,
      get: async (url, server, health) => { if (url === '/api/persistence') return health; if (++settingsReads === 3 && mode === 'readback') throw Error('SYNTHETIC_READBACK_FAILED'); return server; } });
    await f.ready(); configure(f); const before = plain(f.ui.state.draft);
    assert.equal(await f.ui.save(), false); assert.deepEqual(plain(f.ui.state.draft), before); assert.equal(f.ui.state.saved, false); assert.equal(f.ui.state.dirty, true); assert.ok(f.ui.state.error);
  }
});
test('duplicate saves share one in-flight operation instead of issuing two writes', async () => {
  const held = gate(), f = fixture({ patch: async () => held.promise }); await f.ready(); configure(f);
  const first = f.ui.save(), second = f.ui.save(); assert.equal(first, second); await tick(); assert.equal(f.calls.patch.length, 1);
  held.resolve(); await Promise.all([first, second]); assert.equal(f.ui.state.saved, true);
});
test('concurrent configuration changes are explicit and cannot silently overwrite another editor', async () => {
  const f = fixture(); await f.ready(); configure(f);
  const external = plain(f.model.settings); external.webTools.fetch.maxAgeSeconds = 10; f.setServer(external);
  assert.equal(await f.ui.save(), false); assert.match(f.ui.state.error, /其他地方改变/); assert.equal(f.calls.patch.length, 0); assert.equal(f.ui.state.dirty, true);
  await f.ui.load(true); assert.equal(f.ui.state.dirty, false); assert.equal(f.ui.state.draft['fetch.maxAgeSeconds'], '10');
});
test('edits made during a reload survive its late response', async () => {
  let held;
  const f = fixture({ get: (url, server, health) => url === '/api/persistence' ? health : held ? held.promise : server }); await f.ready();
  held = gate(); const loading = f.ui.load(true); f.ui.update('search.endpoint', 'https://draft.synthetic.example/'); held.resolve(plain(f.model.settings)); await loading;
  assert.equal(f.ui.state.draft['search.endpoint'], 'https://draft.synthetic.example/'); assert.equal(f.ui.state.dirty, true);
});
test('leaving settings during preflight prevents a later write and keeps the draft', async () => {
  let held, reads = 0;
  const f = fixture({ get: (url, server, health) => url === '/api/persistence' ? health : ++reads === 2 ? held.promise : server });
  const host = f.host(), unmount = f.ui.mount(host, true); await tick(); configure(f); held = gate(); const pending = f.ui.save(); await tick(); unmount(); held.resolve(plain(f.model.settings)); await pending;
  assert.equal(f.calls.patch.length, 0); assert.equal(f.ui.state.dirty, true); assert.equal(f.ui.state.saved, false); assert.equal(host.events.size, 0);
});
test('storage failures block a settings save; retry needs the explicit confirmation before POST', async () => {
  const f = fixture(); await f.ready(); f.setHealth({ status: 'failed', writable: false, retryable: true, lastError: { code: 'ENOSPC', headers: 'PRIVATE_HEADER' } }); await f.ui.readHealth(); configure(f);
  assert.equal(await f.ui.save(), false); assert.equal(f.calls.patch.length, 0); assert.match(f.ui.persistenceGroup().html, /本地保存受阻/); assert.doesNotMatch(f.ui.persistenceGroup().html, /PRIVATE_HEADER/);
  f.ui.confirmRetry(); assert.equal(f.calls.post.length, 0); assert.match(f.calls.confirms[0].desc, /当前待保存状态写入磁盘/); assert.match(f.calls.confirms[0].desc, /不会重放/);
  assert.equal(await f.calls.confirms[0].onOk(), true);
  assert.deepEqual(f.calls.post, [{ url: '/api/persistence/retry', body: { confirmedByUser: true } }]); assert.equal(f.ui.persistenceGroup(), null); assert.equal(f.ui.state.dirty, true);
});
test('a storage error raised by the settings save refreshes health before allowing another save', async () => {
  let f;
  f = fixture({ patch: async () => { f.setHealth({ status: 'failed', writable: false, retryable: true, lastError: { code: 'ENOSPC' } }); throw Error('STORE_WRITE_FAILED'); } });
  await f.ready(); configure(f); assert.equal(await f.ui.save(), false);
  assert.equal(f.ui.state.health.writable, false); assert.match(f.ui.persistenceGroup().html, /ENOSPC/); assert.equal(f.ui.state.dirty, true);
});
test('a failed retry or failed health verification retains an explicit error and the unsaved configuration', async () => {
  for (const mode of ['post', 'verify']) {
    let posted = false;
    const f = fixture({ post: async () => { posted = true; if (mode === 'post') throw Error('RETRY_WRITE_FAILED'); return { writable: true, status: 'healthy' }; },
      get: (url, server) => { if (url === '/api/settings') return server; if (posted && mode === 'verify') throw Error('HEALTH_READ_FAILED'); return { writable: false, status: 'failed', retryable: true }; } });
    await f.ready(); configure(f); const before = plain(f.ui.state.draft); assert.equal(await f.ui.retryHealth(), false);
    assert.deepEqual(plain(f.ui.state.draft), before); assert.ok(f.ui.persistenceGroup()); assert.ok(f.ui.state.healthError); assert.deepEqual(f.calls.toasts, []);
  }
});
test('an older health response cannot overwrite a newer confirmed state', async () => {
  const first = gate(); let count = 0;
  const f = fixture({ get: () => ++count === 1 ? first.promise : { writable: true, status: 'healthy' } });
  const before = f.ui.readHealth(); await f.ui.readHealth(); first.resolve({ writable: false, status: 'failed', retryable: true }); await before;
  assert.equal(f.ui.state.health.writable, true); assert.equal(f.ui.persistenceGroup(), null);
});
test('model source changes do not rewrite global web settings or erase a pending endpoint draft', async () => {
  const f = fixture(), host = f.host(), unmount = f.ui.mount(host, true); await tick(); configure(f);
  f.model.settings.defaultSourceId = 'another-source'; f.MH.emit('modelSources'); f.MH.emit('settings');
  assert.equal(f.ui.state.draft['search.endpoint'], 'https://search.synthetic.example/'); assert.equal(f.calls.patch.length, 0);
  assert.match(f.ui.render(), /切换来源后重新判定能力/); assert.match(f.ui.render(), /原生搜索未核实时不会标成支持/); unmount();
});
test('the real settings module routes to the new controls without changing the existing concurrency section', () => {
  const f = fixture(); f.MH.settingsSections = []; f.MH.state = {}; f.MH.on = () => () => {};
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../v05/js/view-settings.js'), 'utf8'), f.context);
  assert.ok(f.MH.settingsSections.some(section => section.id === 'web-tools'));
  const html = f.MH.views.settings.render({ section: 'web-tools' }); assert.match(html, /data-section="web-tools"/); assert.match(html, /data-web-tools-form/);
  assert.match(fs.readFileSync(path.join(__dirname, '../v05/js/view-settings.js'), 'utf8'), /st-parallel-adopt/);
});
test('trusted opaque credential references are never rendered or copied into user-edited settings payloads', async () => {
  const f = fixture(), settings = plain(f.model.settings);
  settings.webTools.search.driver = 'searxng'; settings.webTools.search.endpoint = 'https://search.synthetic.example/'; settings.webTools.search.credentialRef = 'SYNTHETIC_PRIVATE_REFERENCE_ONLY'; f.setServer(settings);
  await f.ready(); assert.doesNotMatch(f.ui.render(), /SYNTHETIC_PRIVATE_REFERENCE_ONLY|credentialRef/);
  f.ui.update('search.maxAgeSeconds', '42'); assert.equal(await f.ui.save(), true);
  assert.equal(Object.prototype.hasOwnProperty.call(f.calls.patch[0].webTools.search, 'credentialRef'), false);
  assert.doesNotMatch(JSON.stringify(f.calls.patch), /SYNTHETIC_PRIVATE_REFERENCE_ONLY/);
  // Preserving a same-endpoint trusted reference, and dropping it on endpoint
  // change, is an actual backend settings contract tested at that boundary.
});
