'use strict';
// Production frontend model/settings/menu with synthetic API records only.
// No network, actual CLI/version scan/installer, credential, session, storage, or service access.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = file => fs.readFileSync(path.join(__dirname, '../v05/js', file), 'utf8');
const noop = () => {};
const copy = value => JSON.parse(JSON.stringify(value));
const tick = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const connection = id => ({ id, command: 'C:/synthetic/' + id + '.cmd', found: true, enabled: true,
  versionText: id + ' 1.0.0', auth: { status: 'unknown' }, protocol: 'acp' });
const row = (extra = {}) => ({ id: 'grok', found: true, installed: 'grok 1.0.0', installedVer: [1, 0, 0],
  command: 'C:/synthetic/grok.cmd', installedCommand: 'C:/synthetic/grok.cmd', connectionCommand: 'C:/synthetic/grok.cmd',
  matchesConnection: true, latest: '1.1.0', updateAvailable: true, updateSupported: true, checkState: 'available', error: null,
  checkErrorCode: null, checkHttpStatus: null, ...extra });
function fixture() {
  const calls = [], toasts = [], modals = [], confirmations = [], menus = [], timers = new Map(); let sequence = 0;
  const handler = { version: async () => ({ rows: [row()] }), update: async () => ({ ok: false, verified: false }) };
  const listeners = new Map();
  const MH = { actions: {}, views: {}, esc: value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    engineName: String, basename: String, clockTime: () => '12:00', icon: () => '', tile: () => '', sym: () => '',
    on(name, fn) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(fn); return () => listeners.get(name).delete(fn); },
    emit(name, value) { for (const fn of [...(listeners.get(name) || [])]) fn(value); }, refreshShell: noop,
    toast: (...values) => toasts.push(values), modal: spec => modals.push(spec), go: noop,
    api: { qs: () => '', async get(route) { calls.push(['GET', route]);
      if (route.includes('/cli/version-check')) return handler.version(route);
      if (route.includes('/cli/update-status')) return { running: false };
      throw Error('UNEXPECTED_SCAN_OR_NETWORK: ' + route); },
    async post(route, body) { calls.push(['POST', route, copy(body)]); if (route === '/api/cli/update' || /^\/api\/harnesses\/[a-z][a-z0-9-]*\/install$/.test(route)) return handler.update(body, route); throw Error('UNEXPECTED_WRITE'); } } };
  const env = { window: { MH }, document: { hidden: false, addEventListener: noop, documentElement: { dataset: {} }, activeElement: null },
    localStorage: { getItem: () => null }, console, requestAnimationFrame: () => 0, cancelAnimationFrame: noop,
    setTimeout: fn => { const id = ++sequence; timers.set(id, fn); return id; }, clearTimeout: id => timers.delete(id), setInterval: () => 0, clearInterval: noop };
  vm.createContext(env); vm.runInContext(read('model.js'), env, { filename: 'model.js' });
  const M = MH.model; M.connections = [connection('grok'), connection('kimi')];
  M.harnessesLoaded = true; M.harnesses = M.connections.map(c => ({ id: c.id, name: c.id, found: true, versionText: c.versionText }));
  vm.runInContext(read('view-settings.js').replace(/\}\)\(\);\s*$/, 'window.versionTest={cliStatus,agentVersionCard,runUpdate,showLog,UPD};})();'), env, { filename: 'view-settings.js' });
  MH.stKit.confirm = spec => confirmations.push(spec);
  const shell = read('shell.js'), a = shell.indexOf('  let agentsMenuState = null;'), b = shell.indexOf('  /* ================= 订阅', a);
  assert.ok(a >= 0 && b > a);
  vm.runInNewContext(shell.slice(a, b) + '\nthis.menuItems=agentMenuItems;', { M, MH, A: MH.actions, esc: MH.esc,
    document: { activeElement: null }, console, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout });
  MH.menu = { open(anchor, options) { menus.push(options); if (options.onOpen) options.onOpen({ isConnected: true }); }, isOpen: () => false, anchor: () => null };
  return { M, MH, handler, calls, toasts, modals, confirmations, timers, settings: env.window.versionTest,
    async check() { return M.refreshCliVersions(true); },
    menuRow(id = 'grok') { MH.actions['agents-menu']({ isConnected: true }); return menus.at(-1).items.find(item => item.id === id).html; },
    currentMenu: () => menus.at(-1) };
}

for (const [code, status, pattern] of [
  ['LATEST_TIMEOUT', null, /超时/], ['LATEST_NETWORK_ERROR', null, /网络|连接/],
  ['LATEST_REDIRECT_REJECTED', 302, /重定向/], ['LATEST_HTTP_ERROR', 429, /429/],
  ['LATEST_PAYLOAD_TOO_LARGE', null, /过大|大小/], ['LATEST_INVALID_RESPONSE', null, /响应|格式/]
]) test('safe ' + code + ' diagnostics are visible in both menu and settings without rendering the raw failure', async () => {
  const f = fixture(), record = row({ latest: null, updateAvailable: false, checkState: 'unknown',
    checkErrorCode: code, checkHttpStatus: status, error: 'SYNTHETIC_PRIVATE_ERROR_HEADER_CONTEXT' });
  f.handler.version = async () => ({ rows: [record] }); await f.check();
  const menu = f.menuRow(), card = f.settings.agentVersionCard('grok').html;
  assert.match(menu, pattern); assert.match(card, pattern);
  assert.doesNotMatch(menu + card, /SYNTHETIC_PRIVATE_ERROR_HEADER_CONTEXT|已是最新|已最新/);
  assert.match(card, /st-ver-check/); assert.ok(f.currentMenu().items.some(item => item.id === 'recheck'));
  assert.ok(!f.calls.some(call => call[0] === 'POST'));
});

test('a failed HTTP refresh preserves the installed version but disables stale update actions until explicit retry succeeds', async () => {
  const f = fixture(); await f.check();
  f.handler.version = async () => { throw Object.assign(Error('SYNTHETIC_PRIVATE_TRANSPORT'), { status: 503 }); };
  await assert.rejects(f.check());
  const cached = f.M.cliVersionOf('grok'); assert.equal(cached.installed, 'grok 1.0.0');
  assert.equal(cached.checkStale, true); assert.equal(cached.updateAvailable, false);
  const html = f.menuRow() + f.settings.agentVersionCard('grok').html;
  assert.match(html, /503/); assert.doesNotMatch(html, /data-agent-update|data-action="st-cli-update"|SYNTHETIC_PRIVATE_TRANSPORT|已最新/);
  f.handler.version = async () => ({ rows: [row()] }); await f.check();
  assert.equal(f.M.cliVersionOf('grok').updateAvailable, true); assert.notEqual(f.M.cliVersionOf('grok').checkStale, true);
  assert.ok(f.calls.every(call => !/\/api\/(?:connections|harnesses)/.test(call[1])));
});

test('an unknown or malformed latest version cannot be labelled up to date', async () => {
  const f = fixture(); f.handler.version = async () => ({ rows: [row({ latest: null, updateAvailable: true, checkState: 'up_to_date' })] });
  await f.check(); const html = f.menuRow() + f.settings.agentVersionCard('grok').html;
  assert.equal(f.M.cliVersionOf('grok').updateAvailable, false);
  assert.doesNotMatch(html, /已最新|已是最新/); assert.match(html, /未知|未确认|不完整/);
});

test('another executable binding cannot inherit a delayed version result or update action', async () => {
  const f = fixture(); let release; f.handler.version = () => new Promise(resolve => { release = resolve; });
  const pending = f.check(); await tick();
  f.M.connections[0] = { ...f.M.connections[0], command: 'C:/different/grok.cmd', versionText: 'grok 9.0.0' };
  release({ rows: [row()] }); await pending;
  assert.equal(f.M.cliVersionOf('grok'), null); assert.equal(f.M.connection('grok').versionText, 'grok 9.0.0');
  assert.doesNotMatch(f.menuRow(), /data-agent-update|1\.1\.0/);
});

test('a failed post-update verification shows its safe stage and exit code instead of claiming completion', async () => {
  const f = fixture(); await f.check();
  f.handler.update = async () => ({ ok: false, verified: false, versionVerified: false, stage: 'verify', error: 'update_version_unconfirmed', exitCode: 0, log: 'Synthetic safe installer log' });
  f.settings.runUpdate(f.M.cliVersionOf('grok')); await tick();
  const state = f.M.cliUpdateStates.grok; assert.equal(state.ok, false); assert.equal(state.done, true);
  const html = f.settings.cliStatus(f.M.cliVersionOf('grok'));
  assert.match(html, /验证|核验/); assert.match(html, /0/); assert.doesNotMatch(html, /已更新到|更新成功/);
  assert.ok(!f.calls.some(call => /\/api\/(?:connections|harnesses)/.test(call[1])));
});

test('HTTP update rejection renders a whitelist diagnosis and never leaks an arbitrary error message', async () => {
  const f = fixture(); await f.check();
  f.handler.update = async () => { throw Object.assign(Error('SYNTHETIC_PRIVATE_UPDATE_ERROR'), { status: 403, code: 'same_origin_required' }); };
  f.settings.runUpdate(f.M.cliVersionOf('grok')); await tick();
  assert.equal(f.M.cliUpdateStates.grok.ok, false);
  const text = JSON.stringify(f.toasts) + f.settings.cliStatus(f.M.cliVersionOf('grok'));
  assert.match(text, /403|同源/); assert.doesNotMatch(text, /SYNTHETIC_PRIVATE_UPDATE_ERROR|已更新/);
  assert.equal(f.calls.filter(call => call[0] === 'POST').length, 1);
});

test('an initial HTTP check rejection is diagnosed even without a cached per-agent version row', async () => {
  const f = fixture(); f.handler.version = async () => { throw Object.assign(Error('SYNTHETIC_PRIVATE_FIRST_CHECK'), { status: 403 }); };
  await assert.rejects(f.check()); f.menuRow();
  const html = JSON.stringify(f.currentMenu().items) + f.settings.agentVersionCard('grok').html;
  assert.match(html, /403/); assert.doesNotMatch(html, /SYNTHETIC_PRIVATE_FIRST_CHECK|已最新|已是最新/);
  assert.equal(f.M.connection('grok').versionText, 'grok 1.0.0');
});

test('a failed version refresh preserves legacy update cleanup-only retry without permitting a stale installer action', async () => {
  const f = fixture(); f.handler.version = async () => ({ rows: [row({ needsCleanup: true, updating: true })] }); await f.check();
  f.handler.version = async () => { throw Object.assign(Error('Synthetic query unavailable'), { status: 503 }); };
  await assert.rejects(f.check());
  assert.match(f.menuRow(), /aria-label="重试清理 Grok"/);
  f.MH.actions['st-cli-update']({ dataset: { id: 'grok' } }); assert.equal(f.confirmations.length, 1);
  f.handler.update = async () => ({ ok: false, verified: false, cleanupOnly: true, cleaned: true, needsCleanup: false, retryUpdateRequired: true });
  f.confirmations[0].onOk(); await tick();
  const posts = f.calls.filter(call => call[0] === 'POST'); assert.equal(posts.length, 1);
  assert.deepEqual(posts[0][2], { id: 'grok', cleanupOnly: true });
  assert.equal(f.M.cliUpdateStates.grok.ok, false); assert.equal(f.M.cliUpdateStates.grok.cleaned, true);
  assert.doesNotMatch(JSON.stringify(f.toasts), /已更新到|更新成功/);
});

test('update confirmation requires verified compatible binding and a valid observed version at least the target', () => {
  const f = fixture(), good = { ok: true, verified: true, after: 'grok 1.2.0', targetVersion: '1.1.0' };
  for (const [patch, expected] of [[{}, true], [{ matchesConnection: false }, false], [{ versionVerified: false }, false],
    [{ ok: false }, false], [{ verified: false }, false], [{ after: '' }, false], [{ targetVersion: null }, false],
    [{ after: 'grok 1.0.0' }, false], [{ after: 'grok 1.1.0-rc.2' }, false],
    [{ after: 'grok 1.1.0-rc.12', targetVersion: '1.1.0-rc.5' }, true]]) {
    assert.equal(f.M.cliUpdateConfirmed({ ...good, ...patch }), expected, JSON.stringify(patch));
  }
});

test('unknown diagnostic codes and status-like error text never become trusted HTTP fields or raw UI copy', () => {
  const f = fixture(), diagnostic = f.M.cliCheckDiagnostic({ error: 'SYNTHETIC_PRIVATE_HTTP_429', checkErrorCode: 'SYNTHETIC_PRIVATE_CODE',
    checkHttpStatus: 999, headers: { authorization: 'SYNTHETIC_PRIVATE_HEADER' } });
  assert.equal(diagnostic.httpStatus, null); assert.doesNotMatch(JSON.stringify(diagnostic), /SYNTHETIC_PRIVATE|429|999|authorization/);
  const update = f.M.cliUpdateDiagnostic({ error: 'SYNTHETIC_PRIVATE_UPDATE', stage: 'SYNTHETIC_PRIVATE_STAGE', exitCode: '1', response: 'SYNTHETIC_PRIVATE_RESPONSE' });
  assert.equal(update.stage, null); assert.equal(update.exitCode, null); assert.doesNotMatch(JSON.stringify(update), /SYNTHETIC_PRIVATE/);
});

test('explicit install cleanup uses only its cleanup endpoint and body and requires another explicit install afterward', async () => {
  const f = fixture(); f.handler.version = async () => ({ rows: [row({ operation: 'install', needsCleanup: true, updating: true })] }); await f.check();
  f.MH.actions['st-cli-update']({ dataset: { id: 'grok' } });
  assert.equal(f.confirmations.length, 1); assert.match(f.confirmations[0].title, /安装清理/); assert.match(f.confirmations[0].desc, /不会重新安装/);
  f.handler.update = async () => {
    f.handler.version = async () => ({ rows: [row({ operation: null, needsCleanup: false, updating: false })] });
    return { ok: false, verified: false, cleanupOnly: true, needsCleanup: false, cleaned: true, retryInstallRequired: true };
  };
  f.confirmations[0].onOk(); await tick();
  const posts = f.calls.filter(call => call[0] === 'POST');
  assert.deepEqual(posts, [['POST', '/api/harnesses/grok/install', { cleanupOnly: true }]]);
  const result = f.M.cliUpdateStates.grok; assert.equal(result.operation, 'install'); assert.equal(result.ok, false); assert.equal(result.cleaned, true);
  const text = JSON.stringify(f.toasts) + f.settings.cliStatus(f.M.cliVersionOf('grok'));
  assert.match(text, /另行.*安装/); assert.doesNotMatch(text, /已更新到|安装成功|更新成功/);
});

test('an explicitly unknown cleanup operation is rejected rather than guessed or posted to an installer', async () => {
  const f = fixture(); f.handler.version = async () => ({ rows: [row({ operation: 'UNSUPPORTED_OPERATION', needsCleanup: true })] }); await f.check();
  f.MH.actions['st-cli-update']({ dataset: { id: 'grok' } });
  assert.equal(f.confirmations.length, 0); assert.equal(f.calls.filter(call => call[0] === 'POST').length, 0);
  assert.match(JSON.stringify(f.toasts), /无法确认.*来源/);
});

test('an active install is labelled as installing even before its CLI is found', async () => {
  const f = fixture(); f.handler.version = async () => ({ rows: [row({ operation: 'install', updating: true, found: false, installed: '',
    latest: null, updateAvailable: false, updateSupported: false, checkState: 'unknown', checkErrorCode: 'INSTALLED_VERSION_UNAVAILABLE' })] }); await f.check();
  assert.match(f.menuRow(), /正在安装/);
  const html = f.settings.cliStatus(f.M.cliVersionOf('grok')); assert.match(html, /正在安装/); assert.doesNotMatch(html, />未安装</);
});

test('a confirmation cannot update a different executable binding that was selected afterward', async () => {
  const f = fixture(); await f.check(); f.MH.actions['st-cli-update']({ dataset: { id: 'grok' } });
  assert.equal(f.confirmations.length, 1);
  f.M.connections[0] = { ...f.M.connections[0], command: 'C:/different/grok.cmd' };
  f.confirmations[0].onOk(); await tick();
  assert.equal(f.calls.filter(call => call[0] === 'POST').length, 0);
  assert.match(JSON.stringify(f.toasts), /接入绑定已变化/);
});
