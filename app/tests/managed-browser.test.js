"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { PassThrough } = require("node:stream");
const { createManagedBrowserManager } = require("../lib/managed-browser");
const { ManagedBrowserProxy, runManagedStdio } = require("../lib/managed-browser-mcp");
const { redact } = require("../../probes/lib/redact");
const { resolveIntegrations } = require("../lib/integration-runtime");
const { BrowserSession, readDevToolsAddress } = require("../lib/browser-mcp");
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
function fixture(t, options = {}) {
  const sessions = new Map([['a', { id: 'a', engine: 'codex' }], ['b', { id: 'b', engine: 'codex' }]]), browsers = [];
  const manager = createManagedBrowserManager({ getSession: id => { if (!sessions.has(id)) throw Object.assign(new Error('missing'), { statusCode: 404 }); return sessions.get(id); },
    createBrowser: opts => {
      const browser = { opts, url: '', title: 'fixture', text: '', closes: 0, clicks: 0,
        async navigate(url) { browser.url = url; return browser.snapshot(); },
        async snapshot() { return { url: browser.url, title: browser.title, text: browser.text, elements: [{ selector: '#input', tag: 'input', name: 'Message' }] }; },
        async click() { browser.clicks++; if (options.clickGate) await options.clickGate.promise; return { clicked: true, note: 'dispatch only' }; },
        async type(_selector, text) { browser.text = text; return { typed: true }; },
        async screenshot() { return { data: Buffer.from('synthetic-image').toString('base64'), mimeType: 'image/png' }; },
        async close() { browser.closes++; if (options.failClose && browser.closes === 1) throw new Error('fixture cleanup failed'); },
      }; browsers.push(browser); return browser;
    } });
  t.after(() => manager.close()); return { manager, sessions, browsers };
}
const configProxy = (manager, id = 'a', engine = 'codex') => {
  const config = manager.integration(id, engine).codex;
  return new ManagedBrowserProxy({ url: config.env.MH_BROWSER_BRIDGE_URL, token: config.env.MH_BROWSER_BRIDGE_TOKEN });
};

test('desktop mode rejects standalone Chrome option and uses the in-app persistent browser by default', async t => {
  const { manager, browsers } = fixture(t);
  manager.desktop.token = 'synthetic';
  await assert.rejects(manager.action('a', { op: 'enable', args: { privateMode: true, chromeWindow: true } }), /参数无效/);
  await assert.rejects(manager.action('a', { op: 'enable', args: { chromeWindow: true } }), /参数无效/);
  assert.equal(browsers.length, 0);
  const state = manager.state('a');
  assert.equal(state.nativeView, true);
  assert.equal(state.privateMode, false);
  assert.equal(state.capabilities.chromeWindow, undefined);
});

test('three turns retain one per-session object and integration fingerprint; public payloads never expose capabilities', async t => {
  const { manager, sessions, browsers } = fixture(t);
  const registry = { servers: [{ name: 'mh_browser' }], managedBrowser: null };
  let previous;
  for (let round = 0; round < 3; round++) {
    const selection = { mcpServerNames: round ? [] : ['mh_browser'] };
    await manager.prepare('a', 'codex', selection);
    assert.deepEqual(selection.mcpServerNames, ['mh_browser']);
    registry.managedBrowser = manager.integration('a', 'codex');
    const resolved = resolveIntegrations(selection, registry);
    if (previous) assert.equal(resolved.fingerprint, previous);
    previous = resolved.fingerprint;
  }
  await manager.prepare('b', 'codex', { mcpServerNames: ['mh_browser'] });
  assert.equal(browsers.length, 2);
  const a = configProxy(manager, 'a'), b = configProxy(manager, 'b');
  await a.navigate('http://synthetic.invalid/a'); await b.navigate('http://synthetic.invalid/b');
  await a.type('#input', 'a-only');
  assert.equal((await a.snapshot()).text, 'a-only'); assert.equal((await b.snapshot()).text, '');
  const config = manager.integration('a', 'codex');
  assert.doesNotMatch(JSON.stringify([...sessions.values()]), /TOKEN|BRIDGE|synthetic-image/);
  assert.equal(JSON.stringify(manager.state('a')).includes(config.codex.env.MH_BROWSER_BRIDGE_TOKEN), false);
  assert.equal(JSON.stringify(redact(config)).includes(config.codex.env.MH_BROWSER_BRIDGE_TOKEN), false);
  assert.equal(config.codex.args.some(arg => arg.includes(config.codex.env.MH_BROWSER_BRIDGE_TOKEN)), false);
});

test('stdio EOF detaches the model without closing the page; closed capabilities cannot rebuild it', async t => {
  const { manager, browsers } = fixture(t);
  await manager.prepare('a', 'codex', { mcpServerNames: ['mh_browser'] });
  const proxy = configProxy(manager), input = new PassThrough(), output = new PassThrough(); let wire = '';
  output.on('data', part => { wire += part; });
  const server = runManagedStdio({ input, output, browser: proxy });
  input.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n'); await server.drained();
  assert.equal(manager.state('a').capabilities.modelConnected, true);
  input.write('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"browser_navigate","arguments":{"url":"http://synthetic.invalid/page"}}}\n');
  await server.drained(); input.end(); await server.close();
  assert.equal(browsers[0].closes, 0); assert.equal(manager.state('a').status, 'ready');
  assert.equal(manager.state('a').capabilities.modelConnected, false);
  assert.equal(JSON.parse(wire.trim().split('\n')[1]).result.isError, false);
  await proxy.close();
  await assert.rejects(proxy.navigate('http://synthetic.invalid/old'), /失效/);
  await assert.rejects(manager.prepare('a', 'codex', { mcpServerNames: ['mh_browser'] }), /已关闭/);
  assert.equal(browsers.length, 1);
  await manager.action('a', { op: 'enable' });
  await manager.prepare('a', 'codex', { mcpServerNames: ['mh_browser'] });
  assert.equal(browsers.length, 2);
  await assert.rejects(proxy.snapshot(), /失效/);
});

test('concurrent first creation is owned exactly once and cross-engine contention never leaks a browser', async t => {
  const { manager, browsers } = fixture(t);
  const results = await Promise.all([manager.ensure('a', 'codex'), manager.ensure('a', 'codex')]);
  assert.equal(results[0], results[1]); assert.equal(browsers.length, 1);
  const fresh = fixture(t);
  const mixed = await Promise.allSettled([fresh.manager.ensure('a', 'codex'), fresh.manager.ensure('a', 'grok')]);
  assert.equal(mixed.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(fresh.browsers.length, 1);
});

test('cleanup failures remain owned and retryable; failed cleanup cannot be replaced by a new generation', async t => {
  const { manager, browsers, sessions } = fixture(t, { failClose: true });
  await manager.ensure('a', 'codex');
  await assert.rejects(manager.closeSession('a'), /cleanup failed/);
  await assert.rejects(manager.ensure('a', 'codex'), /清理未确认/);
  assert.equal(browsers.length, 1);
  await manager.closeSession('a'); assert.equal(browsers[0].closes, 2);
  await manager.ensure('a', 'codex');
  sessions.delete('a');
  await assert.rejects(manager.close(), /cleanup failed/);
  await manager.close(); assert.equal(browsers[1].closes, 2);
});

test('late page results and stale UI generations cannot operate on or publish into a replacement page', async t => {
  const gate = deferred(), { manager, browsers } = fixture(t, { clickGate: gate });
  await manager.action('a', { op: 'navigate', args: { url: 'http://synthetic.invalid/old' } });
  const generation = manager.state('a').generation;
  const click = manager.action('a', { op: 'click', args: { selector: '#input' }, expectedGeneration: generation });
  const rejected = assert.rejects(click, /已关闭/);
  await tick(); const closing = manager.closeSession('a');
  assert.equal(manager.state('a').status, 'closing');
  gate.resolve(); await rejected; await closing;
  await manager.action('a', { op: 'navigate', args: { url: 'http://synthetic.invalid/new' } });
  await assert.rejects(manager.action('a', { op: 'type', args: { selector: '#input', text: 'stale' }, expectedGeneration: generation }), /已更换/);
  await assert.rejects(manager.frame('a', generation), /已更换/);
  assert.equal(browsers[1].text, '');
});

test('an old capability waiting for its request body cannot screenshot the reopened generation', async t => {
  const { manager } = fixture(t);
  await manager.prepare('a', 'codex', { mcpServerNames: ['mh_browser'] });
  const config = manager.integration('a', 'codex').codex;
  const request = http.request(config.env.MH_BROWSER_BRIDGE_URL, { method: 'POST', headers: { authorization: 'Bearer ' + config.env.MH_BROWSER_BRIDGE_TOKEN } });
  const response = new Promise(resolve => request.on('response', res => { res.resume(); res.on('end', () => resolve(res.statusCode)); }));
  request.write('{"op":"screen'); await tick();
  await manager.closeSession('a'); await manager.action('a', { op: 'enable' });
  request.end('shot","args":{}}');
  assert.equal(await response, 403);
});

test('switching to Pi closes the prior managed object and does not append an unsupported MCP', async t => {
  const { manager, sessions, browsers } = fixture(t);
  await manager.prepare('a', 'codex', { mcpServerNames: ['mh_browser'] });
  const proxy = configProxy(manager);
  sessions.get('a').engine = 'pi';
  const selection = { mcpServerNames: [] }; await manager.prepare('a', 'pi', selection);
  assert.deepEqual(selection.mcpServerNames, []); assert.equal(browsers[0].closes, 1);
  assert.equal(manager.state('a').capabilities.mcp, false);
  await assert.rejects(proxy.snapshot(), /失效/);
});

test('panel frame reads share in-flight work and never invalidate their own revision or erase errors', async t => {
  const { manager, browsers } = fixture(t);
  const { state } = await manager.action('a', { op: 'navigate', args: { url: 'http://synthetic.invalid/' } });
  const browser = browsers[0];
  let frames = 0;
  browser.screenshot = async () => ({ id: ++frames });
  const frame = () => manager.frame('a', state.generation);
  assert.deepEqual(await Promise.all([frame(), frame()]), [{ id: 1 }, { id: 1 }]);
  assert.equal(manager.state('a').revision, state.revision);
  const earlier = frame();
  const update = manager.action('a', { op: 'snapshot' });
  const later = frame();
  await update;
  assert.deepEqual(await Promise.all([earlier, later]), [{ id: 2 }, { id: 3 }]);
  browser.opts.onState({ status: 'failed', error: 'navigation failed' });
  const failed = manager.state('a');
  await frame();
  assert.deepEqual(manager.state('a'), failed);
  browser.screenshot = async () => { throw new Error('temporary capture failure'); };
  await assert.rejects(frame(), /capture failure/);
  assert.deepEqual(manager.state('a'), failed);
});

test('queued AI reads cannot mislabel a human click or carry a stale pointer across documents', async t => {
  const { manager, browsers } = fixture(t);
  const entry = await manager.ensure('a', 'codex');
  await manager.action('a', { op: 'navigate', args: { url: 'http://synthetic.invalid/' } });
  const browser = browsers[0], click = { op: 'click', args: { selector: '#go' } };
  browser.click = async () => browser.opts.onAction({ op: 'click', x: 51, y: 77, at: Date.now() });
  await Promise.all([manager.action('a', click), manager.action('a', { op: 'snapshot' }, entry)]);
  assert.equal(manager.state('a').aiAction.x, undefined);
  await manager.action('a', click, entry);
  assert.equal(manager.state('a').aiAction.x, 51);
  browser.opts.onState({ documentId: 'next-document', url: 'http://synthetic.invalid/next' });
  assert.equal(manager.state('a').aiAction, null);
  assert.equal(manager.state('a').snapshot, null);
});

test('Stop while Chrome is resolving a point prevents dispatch even after immediate Resume', async t => {
  const { manager, browsers } = fixture(t);
  const entry = await manager.ensure('a', 'codex');
  await manager.action('a', { op: 'navigate', args: { url: 'http://synthetic.invalid/' } });
  const browser = new BrowserSession(browsers[0].opts);
  const found = deferred(), resume = deferred();
  browser.checkPoints = async () => { found.resolve(); await resume.promise; return [{ x: 20, y: 30 }]; };
  let sent = false;
  browser.dispatchClick = async () => { sent = true; };
  browsers[0].clickAt = browser.clickAt.bind(browser);
  const click = manager.action('a', { op: 'clickAt', args: { x: 20, y: 30 } }, entry);
  await found.promise;
  await manager.action('a', { op: 'stopAI' });
  await manager.action('a', { op: 'resumeAI' });
  resume.resolve();
  await assert.rejects(click, /已停止/);
  assert.equal(sent, false);
  assert.equal(manager.state('a').aiAction, null);
});

test('a click followed by a failed page read is reported as dispatched, with no replay or stale result', async t => {
  const { manager, browsers } = fixture(t);
  const entry = await manager.ensure('a', 'codex');
  await manager.action('a', { op: 'navigate', args: { url: 'http://synthetic.invalid/' } });
  const browser = browsers[0];
  browser.snapshot = async () => { throw new Error('Execution context was destroyed'); };
  await assert.rejects(manager.action('a', { op: 'click', args: { selector: '#go' } }, entry), /操作已派发.*勿重复提交/);
  assert.equal(browser.clicks, 1);
  assert.equal(manager.state('a').snapshot, null);
});

test('a disconnected page revokes its old tools and only explicit UI recovery creates a replacement generation', async t => {
  const { manager, browsers } = fixture(t);
  await manager.prepare('a', 'codex', { mcpServerNames: ['mh_browser'] });
  const proxy = configProxy(manager), generation = manager.state('a').generation;
  browsers[0].opts.onState({ status: 'disconnected', error: 'synthetic transport closed' });
  await assert.rejects(proxy.navigate('http://synthetic.invalid/replay'), /失效/);
  await assert.rejects(manager.prepare('a', 'codex', { mcpServerNames: ['mh_browser'] }), /已断开/);
  assert.equal(browsers.length, 1);
  await manager.action('a', { op: 'enable' });
  assert.equal(browsers.length, 2); assert.notEqual(manager.state('a').generation, generation);
  await assert.rejects(proxy.snapshot(), /失效/);
});

test('managed BrowserSession refuses an implicit restart even when disconnect races the manager status check', async () => {
  const browser = new BrowserSession({ allowRestart: false });
  browser.everStarted = true;
  let spawned = false; browser._start = async () => { spawned = true; };
  await assert.rejects(browser.start(), /不能重建浏览器/);
  assert.equal(spawned, false);
});

test('an old input modal cannot type into another document that reused its selector within the same generation', async t => {
  const { manager, browsers } = fixture(t);
  await manager.action('a', { op: 'navigate', args: { url: 'http://synthetic.invalid/old' } });
  const before = manager.state('a');
  await manager.action('a', { op: 'navigate', args: { url: 'http://synthetic.invalid/new' }, expectedGeneration: before.generation });
  assert.equal(manager.state('a').generation, before.generation);
  assert.notEqual(manager.state('a').documentId, before.documentId);
  await assert.rejects(manager.action('a', { op: 'type', args: { selector: '#input', text: 'OLD_INPUT' }, expectedGeneration: before.generation, expectedDocument: before.documentId }), /文档已导航/);
  assert.equal(browsers[0].text, '');
});

test('a late native-runtime invalidation cannot revoke a user replacement generation', async t => {
  const { manager } = fixture(t);
  await manager.action('a', { op: 'enable' }); const old = manager.state('a').generation;
  await manager.closeSession('a'); await manager.action('a', { op: 'enable' });
  assert.deepEqual(await manager.invalidate('a', old), { invalidated: false });
  assert.equal(manager.state('a').enabled, true);
});

test('closing the host while its first bridge is starting cannot create a late page or leave the listener alive', async t => {
  const { manager, browsers } = fixture(t);
  const creating = manager.ensure('a', 'codex');
  const rejected = assert.rejects(creating, /宿主已关闭/);
  const closing = manager.close(); await rejected; await closing;
  assert.equal(browsers.length, 0); assert.equal(manager.server.listening, false);
});

test('Windows busy port metadata is re-read within the original startup budget without relaunching or replaying navigation', async () => {
  let now = 0, reads = 0;
  const address = await readDevToolsAddress('isolated-profile', { now: () => now, wait: async ms => { now += ms; }, timeoutMs: 1000,
    readFile: async () => { if (++reads === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return '12345\n/devtools/browser/synthetic-id'; } });
  assert.equal(address, 'ws://127.0.0.1:12345/devtools/browser/synthetic-id'); assert.equal(reads, 2);
  reads = 0; now = 0;
  await assert.rejects(readDevToolsAddress('isolated-profile', { now: () => now, wait: async ms => { now += ms; }, timeoutMs: 100,
    readFile: async () => { reads++; throw Object.assign(new Error('busy'), { code: 'EBUSY' }); } }), /端口文件仍被占用/);
  assert.equal(reads, 2);
  await assert.rejects(readDevToolsAddress('isolated-profile', { readFile: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } }), /denied/);
});

test('retryable AI interaction errors return to the model without marking a live user page as failed', async t => {
  const { manager, browsers } = fixture(t);
  const entry = await manager.ensure('a', 'codex');
  await manager.action('a', { op: 'navigate', args: { url: 'http://local/healthy' } });
  browsers[0].clickAt = async () => { throw new Error('截图后视口尺寸已变化，请重新截图'); };
  await assert.rejects(manager.action('a', { op: 'clickAt', args: { x: 10, y: 20 } }, entry), /视口尺寸已变化/);
  const st = manager.state('a');
  assert.equal(st.status, 'ready', 'healthy page must stay ready on transient AI interaction error');
  assert.equal(st.error, null, 'transient AI click error must not pin an error alert banner on the user page');
});
