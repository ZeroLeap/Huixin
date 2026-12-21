'use strict';

// Real v05 page -> real HTTP/SSE -> real Relay/scheduler, with an in-process
// synthetic adapter. Temp data and random localhost port only. No CLI, model,
// credentials, existing sessions or daily instance. Browser traffic is allowlisted.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const child = require('node:child_process');
const http = require('node:http');
const readline = require('node:readline');
const CHROME = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const BRIDGE = path.resolve(__dirname, '../app/lib/managed-browser-mcp.js');
const ownedChromePids = new Map();
// Only this test's isolated Chrome processes and the exact managed MCP bridge
// may start. A Windows cleanup helper is restricted to recorded Chrome PIDs.
const nativeSpawn = child.spawn;
child.spawn = function guardedSpawn(command, args, options) {
  const browser = path.resolve(command).toLowerCase() === path.resolve(CHROME).toLowerCase();
  const bridge = path.resolve(command).toLowerCase() === path.resolve(process.execPath).toLowerCase()
    && args.length === 1 && path.resolve(args[0]) === BRIDGE;
  const cleanup = String(command).toLowerCase() === 'taskkill.exe' && args.length === 4
    && args[0] === '/PID' && ownedChromePids.get(Number(args[1]))?.exitCode == null
    && ownedChromePids.get(Number(args[1]))?.signalCode == null && ownedChromePids.has(Number(args[1])) && args[2] === '/T' && args[3] === '/F';
  assert.equal(browser || bridge || cleanup, true, 'NO_AGENT_CLI_OR_UNOWNED_PROCESS');
  const proc = nativeSpawn.call(this, command, args, options);
  if (browser && proc.pid) ownedChromePids.set(proc.pid, proc);
  return proc;
};
for (const name of ['spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync']) {
  child[name] = () => { throw Error('NO_NATIVE_PROCESS_' + name); };
}
const { chromium } = require('./node_modules/playwright-core');
const { createRelay } = require('../app/lib/relay');
const { createAppServer } = require('../app/lib/http');
const { createMemoryVault } = require('../app/lib/model-sources');
const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw Error('synthetic condition timed out'); await new Promise(r => setTimeout(r, 10)); }
};

async function fixture(t, settings = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-core-browser-'));
  const project = path.join(dir, 'project'); fs.mkdirSync(project);
  const adapters = [], clients = [], pageErrors = [], external = [], writes = [], blocked = [];
  let credentialReads = 0;
  const rows = [{ id: 'codex', name: 'Codex', found: true, versionText: 'synthetic', canSteer: true },
    { id: 'grok', name: 'Grok', protocol: 'acp', found: true, versionText: 'synthetic', canSteer: false }];
  const scanner = { peek: () => rows, scan: async () => rows, scanHarnessesAsync: async () => [], commandFor: async () => 'synthetic-never-executed',
    subscribe: () => () => {}, status: () => ({ scanning: false }), async close() {} };
  const vault = createMemoryVault();
  vault.get = async () => { credentialReads++; throw Error('NO_CREDENTIAL_READ'); };
  const relay = createRelay({ dataDir: path.join(dir, 'data'), artifactTimer: false,
    schedules: { timer: false }, projectMenu: { timer: false }, skillRoots: [], mcpSources: [],
    libraryHome: path.join(dir, 'empty-home'), integrationEnv: {},
    nativeHistory: { home: path.join(dir, 'empty-home'), roots: { codex: [], grok: [], claude: [], kimi: [], pi: [], kimi2: [], dsh: [] } },
    modelSourceVault: vault, engineScanner: scanner, harnessScanner: scanner,
    git: { run: async () => ({ ok: false, stderr: 'synthetic' }) },
    managedBrowserOptions: { profileRoot: path.join(dir, 'browser-profiles'), executable: CHROME, timeoutMs: 5000 },
    resolveEngines: () => rows,
    createGrok(factory) {
      const adapter = { engine: 'grok', turn: null, starts: [], closed: 0, canSteer: false,
        async start() {}, async initialize() {}, pickAuthMethod() { return null; },
        async sessionNew(p) { adapter.starts.push(p); return { sessionId: 'synthetic-acp-' + adapters.indexOf(adapter) }; },
        async sessionLoad(p) { return { sessionId: p.sessionId }; },
        sessionPrompt(p) { return new Promise(resolve => { adapter.turn = { id: 'synthetic-acp-turn', resolve, nativeId: p.sessionId }; }); },
        async sessionCancel() { adapter.end('interrupted'); },
        async close() { adapter.closed++; adapter.end('interrupted'); return { cleanupVerified: true }; },
        end(status = 'completed') { if (adapter.turn) { const turn = adapter.turn; adapter.turn = null; turn.resolve({ status, text: 'SYNTHETIC_ACP_REPLY', executionEnded: true }); } }, ack() {},
      };
      adapters.push(adapter); return adapter;
    },
    createCodex(factory) {
      const adapter = { engine: 'codex', turn: null, starts: [], turnStarts: 0, closed: 0, interrupts: 0, interruptAck: null, canSteer: true, steers: [], pendingSteer: null,
        async start() {}, async initialize() {},
        async threadStart(p) { adapter.starts.push(p); return { thread: { id: 'synthetic-native-' + adapters.indexOf(adapter) } }; },
        async threadResume(p) { return { thread: { id: p.threadId } }; },
        async close() {
          adapter.closed++;
          adapter.ack();
          if (adapter.pendingSteer) adapter.rejectSteer(Object.assign(Error('synthetic cleanup'), { rpcError: { code: -32602 } }));
          adapter.end('interrupted');
        },
        turnInterrupt() { adapter.interrupts++; return new Promise(resolve => { adapter.interruptAck = resolve; }); },
        turnSteer(input) { adapter.steers.push(input); return new Promise((resolve, reject) => { adapter.pendingSteer = { resolve, reject, expectedTurnId: input.expectedTurnId }; }); },
        acceptSteer(reply) {
          assert.ok(adapter.pendingSteer);
          const pending = adapter.pendingSteer;
          // Stable TurnSteerResponse requires the exact original turn ID. Keep
          // that ID even if the turn finishes before this deferred ACK arrives.
          pending.resolve(reply === undefined ? { turnId: pending.expectedTurnId } : reply);
          adapter.pendingSteer = null;
        },
        rejectSteer(error) { assert.ok(adapter.pendingSteer); adapter.pendingSteer.reject(error); adapter.pendingSteer = null; },
        ack() { if (adapter.interruptAck) { adapter.interruptAck({}); adapter.interruptAck = null; } },
        runTurn(p) {
          const id = 'synthetic-turn-' + adapters.indexOf(adapter) + '-' + (++adapter.turnStarts);
          return new Promise(resolve => {
            adapter.turn = { id, threadId: p.threadId, resolve };
            adapter.emit('turn/started', { turn: { id, status: 'inProgress' } });
          });
        },
        emit(method, params) {
          assert.ok(adapter.turn, 'the synthetic turn exists');
          factory.onEvent({ type: 'notification', method, params: { threadId: adapter.turn.threadId, turnId: adapter.turn.id, ...params } });
        },
        diagnostic(httpStatus) { adapter.emit('error', { normalized: { errorInfo: {
          category: 'rate_limit', httpStatus, retryable: true, attempts: 2, executionEnded: null,
        } } }); },
        end(status = 'completed', extra = {}) {
          if (!adapter.turn) return;
          const turn = adapter.turn;
          adapter.emit('turn/completed', { turn: { id: turn.id, status } });
          adapter.turn = null;
          turn.resolve({ status, text: 'RECEIVED_OUTPUT', turnId: turn.id,
            completed: { id: turn.id, status }, executionEnded: true, ...extra });
        },
      };
      adapters.push(adapter); return adapter;
    },
  });
  relay.store.state.settings.autoCollectArtifacts = false;
  relay.patchSettings(settings);
  relay.createProject({ path: project, label: 'SYNTHETIC_PROJECT' });
  const otherProject = path.join(dir, 'other-project'); fs.mkdirSync(otherProject);
  relay.createProject({ path: otherProject, label: 'SYNTHETIC_OTHER_PROJECT' });
  const session = relay.createSession({ project, engine: 'codex', executionMode: 'read-only', title: 'SYNTHETIC_BROWSER_A' });
  const other = relay.createSession({ project: otherProject, engine: 'codex', executionMode: 'read-only', title: 'SYNTHETIC_BROWSER_B' });
  const server = createAppServer({ relay, publicDir: path.join(__dirname, '../v05'), port: 0 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser, uiPhase = 'not-started', uiDisconnectedPhase = null;
  const trace = stage => {
    if (process.env.MH_BROWSER_TEST_TRACE !== '1') return;
    const pages = [...(relay.managedBrowser?.entries?.values() || [])].map(entry => ({
      status: entry.status, closed: entry.closed, cleanupConfirmed: entry.cleanupConfirmed,
      procRunning: !!entry.browser.proc && entry.browser.proc.exitCode == null && entry.browser.proc.signalCode == null,
      profileExists: !!entry.browser.profileDir && fs.existsSync(entry.browser.profileDir),
    }));
    process.stderr.write(JSON.stringify({ stage, uiPhase, uiConnected: !!browser?.isConnected(), uiDisconnectedPhase,
      appListening: server.listening, bridgeListening: !!relay.managedBrowser?.server?.listening,
      pages, clients: clients.map(client => ({ pending: client.pendingNames(), exited: client.exited() })) }) + '\n');
  };
  t.after(async () => {
    const cleanupErrors = [];
    const cleanup = async fn => { try { await fn(); } catch (error) { cleanupErrors.push(error); } };
    trace('cleanup:start');
    uiPhase = 'cleanup';
    if (browser) await cleanup(() => browser.close()); trace('cleanup:UI-closed');
    for (const client of clients) await cleanup(() => client.close()); trace('cleanup:stdio-closed');
    for (const adapter of adapters) { adapter.ack(); adapter.end('interrupted'); }
    server.closeAllConnections(); await cleanup(() => new Promise(resolve => server.close(resolve))); trace('cleanup:app-closed');
    await cleanup(() => relay.close()); trace('cleanup:relay-closed');
    assert.equal(credentialReads, 0);
    const resolved = path.resolve(dir);
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(resolved).startsWith('mh-core-browser-'));
    fs.rmSync(resolved, { recursive: true, force: true });
    trace('cleanup:temp-removed');
    if (cleanupErrors.length) throw new AggregateError(cleanupErrors, 'Owned browser fixture cleanup failed');
  });
  uiPhase = 'launching';
  browser = await chromium.launch({ executablePath: CHROME, headless: true,
    args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking'] });
  browser.on('disconnected', () => { uiDisconnectedPhase = uiPhase; trace('UI-disconnected'); });
  uiPhase = 'context';
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: 'reduce' });
  await context.route('**/*', route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) { external.push(url.href); return route.abort(); }
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const method = request.method();
    if (method === 'POST' && /^\/api\/sessions\/[^/]+\/attachments$/.test(url.pathname)) return route.continue();
    if ((method === 'GET' && ['/api/capability-catalog', '/api/resource-profiles'].includes(url.pathname)) ||
        (method === 'POST' && url.pathname === '/api/capability-catalog/prepare')) return route.continue();
    if (method === 'GET' && /^\/api\/(state|health|settings|capabilities|mcp|sessions(?:\/[^/]+(?:\/(events|browser(?:\/frame)?))?)?|tasks|workflows|prompts|events)$/.test(url.pathname)) return route.continue();
    if (method !== 'GET' && /^\/api\/(settings|sessions\/[^/]+(?:\/(tasks|stop|queue|browser\/action|steer(?:\/resolve)?))?|tasks\/[^/]+\/(cancel|queued|prioritize|steer(?:\/resolve)?))$/.test(url.pathname)) {
      writes.push(method + ' ' + url.pathname); return route.continue();
    }
    blocked.push(method + ' ' + url.pathname);
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not available in isolated acceptance"}' });
  });
  const page = await context.newPage(); page.setDefaultTimeout(6000);
  page.on('pageerror', err => pageErrors.push(err.message));
  async function open(sid = session.id) {
    uiPhase = 'navigating';
    await page.goto(origin + '/#/task/' + encodeURIComponent(sid));
    uiPhase = 'waiting-app';
    await page.waitForFunction(id => window.MH && MH.model && MH.model.ready && !!MH.model.session(id), sid);
    uiPhase = 'ready';
  }
  await open();
  async function send(sid = session.id) {
    const input = page.locator('textarea.cmp-input'); await input.fill('SYNTHETIC_INPUT'); await input.press('Enter');
    try { await until(() => relay.getJob(sid)?.adapter?.turn); }
    catch (error) { throw Error(error.message + '; composer=' + JSON.stringify(await page.locator('.cmp-error').allInnerTexts()) + '; tasks=' + JSON.stringify(Object.values(relay.store.state.tasks).map(x => [x.status, x.error, x.input.executionMode, x.queueReason]))); }
    await page.waitForFunction(() => document.querySelector('textarea.cmp-input')?.value === '');
    return relay.getJob(sid).adapter;
  }
  return { relay, session, other, page, send, open, writes, pageErrors, external, dir, adapters, blocked, clients, origin, trace };
}

const options = { timeout: 60000, skip: !fs.existsSync(CHROME) && 'Chrome not found; set MH_CHROME_PATH' };

async function localSite(t) {
  const site = http.createServer((req, res) => {
    if (req.url === '/favicon.ico') { res.writeHead(204); return res.end(); }
    if (req.url === '/redirect') { res.writeHead(302, { location: '/destination' }); return res.end(); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end('<!doctype html><html><head><title>Managed Browser Fixture</title></head><body><h1>LOCAL_MANAGED_FIXTURE</h1><p id="route">' + req.url + '</p>' +
      '<label for="entry">Fixture value</label><input id="entry"><button id="apply" type="button">Apply fixture value</button><p id="result">INITIAL_RESULT</p><p id="stored"></p>' +
      '<script>document.getElementById("stored").textContent="STORED:"+document.cookie;document.getElementById("apply").onclick=()=>{const value=document.getElementById("entry").value;document.getElementById("result").textContent="APPLIED:"+value;document.cookie="fixture="+encodeURIComponent(value)+";path=/"}</script></body></html>');
  });
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + site.address().port;
  t.after(async () => { site.closeAllConnections(); await new Promise(resolve => site.close(resolve)); });
  return origin;
}

async function selectManagedMcp(f) {
  await f.page.locator('[data-cmp="add"]').click();
  const row = f.page.locator('.cmp-add-sheet:not(.is-leaving) .cmp-add-row[data-slug="mh_browser"]');
  await row.waitFor();
  if (await row.getAttribute('aria-checked') !== 'true') await row.click();
  await f.page.waitForFunction(() => {
    const el = document.querySelector('.cmp-add-sheet:not(.is-leaving) .cmp-add-row[data-slug="mh_browser"]');
    return !!el && el.getAttribute('aria-checked') === 'true';
  });
  await f.page.keyboard.press('Escape');
  await f.page.locator('.cmp-add-sheet:not(.is-leaving)').waitFor({ state: 'hidden' });
}

async function openBrowserPanel(f) {
  if (!await f.page.locator('[data-action="pn-add"]').isVisible()) await f.page.locator('[data-action="th-panel"]').click();
  await f.page.locator('[data-action="pn-add"]').click();
  await f.page.locator('[data-pw="builtin"][data-tab="browser"]').click();
  await f.page.locator('.br-url').waitFor();
}

function nativeBinding(adapter) {
  const binding = adapter.starts.at(-1)?.config?.['mcp_servers.mh_browser'];
  assert.equal(!!binding, true, 'the actual native thread receives the selected browser MCP configuration');
  assert.equal(binding.args.length === 1 && path.resolve(binding.args[0]).toLowerCase() === BRIDGE.toLowerCase(), true, 'selected browser uses the owned bridge');
  assert.equal(/^[a-f0-9]{64}$/.test(binding.env?.MH_BROWSER_BRIDGE_TOKEN || ''), true, 'binding includes its private generation token');
  return binding;
}

async function stdioClient(f, binding) {
  const proc = child.spawn(binding.command, binding.args, { cwd: f.dir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, ...binding.env } });
  let serial = 0, closed = false, stderrBytes = 0;
  const pending = new Map();
  proc.stderr.on('data', chunk => { stderrBytes += chunk.length; });
  const reader = readline.createInterface({ input: proc.stdout });
  reader.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch (_) { for (const item of pending.values()) item.reject(Error('MCP emitted a non-protocol line')); return; }
    const item = pending.get(message.id); if (!item) return;
    clearTimeout(item.timer); pending.delete(message.id);
    if (message.error) item.reject(Error('MCP protocol error code ' + message.error.code)); else item.resolve(message.result);
  });
  proc.on('exit', () => { for (const item of pending.values()) { clearTimeout(item.timer); item.reject(Error('Owned MCP bridge exited')); } pending.clear(); });
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++serial;
    const name = method === 'tools/call' ? params.name : method;
    const timer = setTimeout(() => { pending.delete(id); reject(Error('Owned MCP request timed out: ' + name)); }, 15000);
    pending.set(id, { resolve, reject, timer, name }); proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const client = { request, pendingNames: () => [...pending.values()].map(item => item.name), exited: () => proc.exitCode != null || proc.signalCode != null,
    async tool(name, args = {}) { return request('tools/call', { name, arguments: args }); },
    async close() {
      if (closed) return; closed = true; proc.stdin.end();
      if (proc.exitCode == null && proc.signalCode == null) await new Promise(resolve => {
        const timer = setTimeout(resolve, 2500); proc.once('exit', () => { clearTimeout(timer); resolve(); });
      });
      if (proc.exitCode == null && proc.signalCode == null) {
        proc.kill('SIGKILL');
        await new Promise(resolve => { const timer = setTimeout(resolve, 1500); proc.once('exit', () => { clearTimeout(timer); resolve(); }); });
      }
      reader.close();
      assert.equal(proc.exitCode != null || proc.signalCode != null, true, 'the exact owned bridge process exits');
      assert.equal(stderrBytes, 0, 'the owned bridge emits no diagnostic secrets');
    },
  };
  f.clients.push(client);
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'synthetic-native-engine', version: '1' } });
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const listed = await request('tools/list');
  assert.deepEqual(listed.tools.map(tool => tool.name).sort(), ['browser_click', 'browser_click_at', 'browser_close', 'browser_drag', 'browser_drag_at', 'browser_hover', 'browser_hover_at', 'browser_navigate', 'browser_press', 'browser_screenshot', 'browser_scroll', 'browser_select', 'browser_snapshot', 'browser_type', 'browser_wait']);
  return client;
}

async function toolData(client, name, args = {}) {
  const result = await client.tool(name, args);
  const reason = result.isError ? String(result.content?.filter(item => item.type === 'text').map(item => item.text).join('\n') || 'no public reason')
    .replace(/\b[a-f0-9]{64}\b/gi, '[opaque]').replace(/\b(Bearer|Basic)\s+[^\s,;]+/gi, '$1 [hidden]')
    .replace(/((?:token|authorization|api[_-]?key)\s*[=:]\s*)[^\s,;]+/gi, '$1[hidden]').slice(0, 1200) : '';
  assert.equal(result.isError, false, 'the local browser tool reports an actual successful operation: ' + name + (reason ? '; ' + reason : ''));
  return result.structuredContent;
}

test('native stdio and visible right-panel controls share one managed target and user changes return to model snapshots', options, async t => {
  const f = await fixture(t), site = await localSite(t);
  f.trace('isolation:start');
  const initial = await f.page.request.get(f.origin + '/api/sessions/' + f.session.id + '/browser');
  assert.equal(initial.status(), 200, 'a real owner-scoped managed browser API is available');
  await selectManagedMcp(f);
  const adapter = await f.send(), binding = nativeBinding(adapter), client = await stdioClient(f, binding);
  const navigated = await toolData(client, 'browser_navigate', { url: site + '/' });
  assert.equal(navigated.url, site + '/');
  const entry = f.relay.managedBrowser.entries.get(f.session.id), browserObject = entry.browser, targetId = entry.browser.targetId, generation = entry.generation;
  assert.equal(typeof targetId, 'string'); assert.ok(targetId);
  const snapshot = await toolData(client, 'browser_snapshot');
  assert.match(snapshot.text, /LOCAL_MANAGED_FIXTURE/);
  assert.ok(snapshot.elements.some(element => element.selector === '#entry'));
  await toolData(client, 'browser_type', { selector: '#entry', text: 'MODEL_TYPED' });
  await toolData(client, 'browser_click', { selector: '#apply' });
  assert.match((await toolData(client, 'browser_snapshot')).text, /APPLIED:MODEL_TYPED/);
  await openBrowserPanel(f);
  await f.page.locator('[data-action="pn-br-toggle-tools"]').click();
  await f.page.locator('[data-action="pn-br-toggle-elements"]').click();
  await f.page.locator('.pn-body [data-action="pn-br-element"][data-op="type"][data-selector="#entry"]').click();
  const dialog = f.page.locator('[role="dialog"]'); await dialog.waitFor();
  await dialog.getByRole('textbox').fill('USER_TYPED');
  await dialog.locator('[data-browser-type-submit]').click();
  await dialog.waitFor({ state: 'detached' });
  await f.page.locator('.pn-body [data-action="pn-br-element"][data-selector="#apply"]').click();
  assert.match((await toolData(client, 'browser_snapshot')).text, /APPLIED:USER_TYPED/);
  const frame = f.page.locator('.pn-body img.br-managed-frame'); await frame.waitFor();
  await f.page.waitForFunction(() => Array.from(document.querySelectorAll('.pn-body img')).some(img => /\/browser\/frame/.test(img.src) && img.naturalWidth > 0));
  assert.equal(f.relay.managedBrowser.entries.get(f.session.id).browser === browserObject, true);
  assert.equal(browserObject.targetId, targetId); assert.equal(entry.generation, generation);
  const publicState = await (await f.page.request.get(f.origin + '/api/sessions/' + f.session.id + '/browser')).json();
  assert.equal(JSON.stringify(publicState).includes(binding.env.MH_BROWSER_BRIDGE_TOKEN), false, 'public state never leaks the bridge token');
  assert.equal(publicState.generation, generation);
  const publicBootstrap = await f.page.request.get(f.origin + '/api/state');
  assert.equal((await publicBootstrap.text()).includes(binding.env.MH_BROWSER_BRIDGE_TOKEN), false, 'bootstrap state never exposes native bridge credentials');
  await client.close();
  assert.equal(browserObject.targetId, targetId, 'stdio EOF detaches and leaves the shared page alive');
  assert.equal(entry.closed, false);
  assert.equal(f.relay.managedBrowser.state(f.session.id).capabilities.modelConnected, false, 'the detached tool transport is no longer shown as connected');
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('right panel picks an element at 390px and sends the displayed PNG to its owning conversation', options, async t => {
  const f = await fixture(t), site = await localSite(t);
  await openBrowserPanel(f);
  await f.page.locator('.br-url').fill(site + '/');
  await f.page.locator('.br-url').press('Enter');
  await f.page.locator('[data-action="pn-br-toggle-tools"]').click();
  const mobile = f.page.locator('[data-action="pw-viewport"][data-mode="mobile"]');
  await mobile.click();
  await f.page.waitForFunction(() => document.querySelector('.br-managed-frame')?.naturalWidth === 390);
  await f.page.locator('[data-action="pw-pick"]').click();
  const frame = f.page.locator('.br.is-picking .br-managed-frame');
  await frame.click({ position:{x:20,y:35} });
  const dialog = f.page.getByRole('dialog');
  await dialog.waitFor();
  assert.ok((await dialog.locator('code').innerText()).length);
  await f.page.keyboard.press('Escape');
  const received = f.page.waitForResponse(r => new URL(r.url()).pathname === '/api/sessions/' + f.session.id + '/tasks' && r.request().method() === 'POST');
  await f.page.locator('[data-action="pw-shot"]').first().click();
  let response;
  try { response = await received; } catch (err) {
    throw Error(err.message + '\n' + JSON.stringify({blocked:f.blocked,errors:f.pageErrors,notifications:await f.page.locator('.toast').allInnerTexts()}));
  }
  assert.ok(response.ok(), String(response.status()));
  const input = response.request().postDataJSON();
  assert.equal(input.attachments.length,1);
  assert.equal(f.relay.files.get(input.attachments[0]).mime,'image/png');
  assert.equal(f.page.url().endsWith('/#/task/' + f.session.id), true);
  assert.deepEqual(f.pageErrors, []);
});

test('managed pages isolate conversations, report redirects and failures, and revoked generations cannot reopen a page', options, async t => {
  const f = await fixture(t), site = await localSite(t);
  const initial = await f.page.request.get(f.origin + '/api/sessions/' + f.session.id + '/browser');
  assert.equal(initial.status(), 200);
  await selectManagedMcp(f);
  const a = await f.send(), clientA = await stdioClient(f, nativeBinding(a));
  await toolData(clientA, 'browser_navigate', { url: site + '/A' });
  const entryA = f.relay.managedBrowser.entries.get(f.session.id), targetA = entryA.browser.targetId;
  const untouched = await (await f.page.request.get(f.origin + '/api/sessions/' + f.other.id + '/browser')).json();
  assert.equal(untouched.enabled, false);
  await f.open(f.other.id); await selectManagedMcp(f);
  const b = await f.send(f.other.id), clientB = await stdioClient(f, nativeBinding(b));
  await toolData(clientB, 'browser_navigate', { url: site + '/B' });
  f.trace('isolation:B-open');
  const entryB = f.relay.managedBrowser.entries.get(f.other.id), targetB = entryB.browser.targetId;
  assert.equal(targetA === targetB, false);
  await toolData(clientA, 'browser_type', { selector: '#entry', text: 'CONVERSATION_A_ONLY' });
  await toolData(clientA, 'browser_click', { selector: '#apply' });
  await toolData(clientB, 'browser_navigate', { url: site + '/B' });
  assert.doesNotMatch((await toolData(clientB, 'browser_snapshot')).text, /CONVERSATION_A_ONLY/);
  assert.equal((await toolData(clientB, 'browser_snapshot')).url, site + '/B');
  await f.open(f.session.id); await openBrowserPanel(f);
  await f.page.locator('.br-url').fill(site + '/redirect'); await f.page.locator('.br-url').press('Enter');
  await f.page.waitForFunction(url => document.querySelector('.br-url')?.value === url, site + '/destination');
  f.trace('isolation:redirect-ready');
  assert.equal((await toolData(clientA, 'browser_snapshot')).url, site + '/destination');
  assert.match((await toolData(clientA, 'browser_snapshot')).text, /STORED:fixture=CONVERSATION_A_ONLY/);
  const temporary = http.createServer(); await new Promise(resolve => temporary.listen(0, '127.0.0.1', resolve));
  const refused = 'http://127.0.0.1:' + temporary.address().port + '/closed'; await new Promise(resolve => temporary.close(resolve));
  const failure = await clientA.tool('browser_navigate', { url: refused });
  f.trace('isolation:navigation-failed');
  assert.equal(failure.isError, true);
  await f.page.waitForFunction(() => /失败|断开|未确认/.test(document.querySelector('.pn-body .br-note')?.innerText || '') || !!document.querySelector('.pn-body .br-error'));
  assert.equal(f.relay.managedBrowser.state(f.session.id).status, 'failed');
  const unsentDraft = site + '/UNSENT_DRAFT';
  await f.page.locator('.br-url').fill(unsentDraft); await f.page.locator('.br-url').focus();
  f.trace('isolation:before-close');
  await toolData(clientA, 'browser_close'); f.trace('isolation:after-close');
  assert.equal(entryA.closed, true);
  assert.equal((await clientA.tool('browser_navigate', { url: site + '/forbidden-recreation' })).isError, true);
  assert.equal(f.relay.managedBrowser.entries.get(f.session.id) === entryA, true);
  assert.equal(entryA.browser.proc, null);
  f.trace('isolation:before-wait-UI-closed');
  await f.page.waitForFunction(() => /页面已关闭/.test(document.querySelector('.pn-body .br-note')?.innerText || '')); f.trace('isolation:UI-closed');
  assert.equal(await f.page.locator('.br-url').inputValue(), unsentDraft, 'state polling preserves the unsent URL draft');
  assert.equal(await f.page.locator('.br-url').evaluate(element => element === document.activeElement), true, 'state polling preserves URL input focus');
  const reopened = f.page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/browser/action')
    && response.request().method() === 'POST' && response.request().postDataJSON()?.op === 'navigate'
    && response.request().postDataJSON()?.args?.url === site + '/new-generation');
  await f.page.locator('.br-url').fill(site + '/new-generation'); await f.page.locator('.br-url').press('Enter');
  assert.equal((await reopened).status(), 200, 'the explicit replacement navigation actually completes');
  await f.page.waitForFunction(url => document.querySelector('.br-url')?.value === url, site + '/new-generation');
  f.trace('isolation:replacement-open');
  const replacement = f.relay.managedBrowser.entries.get(f.session.id);
  assert.equal(replacement.generation === entryA.generation, false);
  assert.equal((await clientA.tool('browser_snapshot')).isError, true);
  assert.equal(f.relay.managedBrowser.entries.get(f.session.id) === replacement, true);
  const staleAction = await f.page.request.post(f.origin + '/api/sessions/' + f.session.id + '/browser/action', {
    headers: { Origin: f.origin }, data: { op: 'navigate', args: { url: site + '/stale-ui-must-not-run' }, expectedGeneration: entryA.generation } });
  assert.equal(staleAction.status(), 409);
  const staleFrame = await f.page.request.get(f.origin + '/api/sessions/' + f.session.id + '/browser/frame?generation=' + encodeURIComponent(entryA.generation));
  assert.equal(staleFrame.status(), 409);
  assert.equal(f.relay.managedBrowser.state(f.session.id).url, site + '/new-generation');
  assert.doesNotMatch(f.relay.managedBrowser.state(f.session.id).snapshot.text, /CONVERSATION_A_ONLY/);
  assert.equal(entryB.browser.targetId, targetB);
  assert.equal((await toolData(clientB, 'browser_snapshot')).url, site + '/B');
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('browser capability and target persist for three UI-submitted turns, then engine switch and host exit clean up', options, async t => {
  const f = await fixture(t), site = await localSite(t);
  const initial = await f.page.request.get(f.origin + '/api/sessions/' + f.session.id + '/browser'); assert.equal(initial.status(), 200);
  await selectManagedMcp(f);
  let adapter = await f.send();
  const client = await stdioClient(f, nativeBinding(adapter));
  await toolData(client, 'browser_navigate', { url: site + '/persistent' });
  const entry = f.relay.managedBrowser.entries.get(f.session.id), target = entry.browser.targetId, generation = entry.generation;
  for (let turn = 0; turn < 3; turn++) {
    if (turn) adapter = await f.send();
    assert.equal(f.adapters.length, 1, 'the native runtime is not rebuilt merely because a turn ended');
    assert.equal(f.relay.managedBrowser.entries.get(f.session.id) === entry, true);
    assert.equal(entry.browser.targetId, target); assert.equal(entry.generation, generation);
    assert.equal((await toolData(client, 'browser_snapshot')).url, site + '/persistent');
    await f.page.locator('[data-cmp="un-integration"][data-field="mcpServerNames"][data-name="mh_browser"]').waitFor();
    adapter.end('completed'); await until(() => !f.relay.getSession(f.session.id).busy);
  }
  const tasks = Object.values(f.relay.store.state.tasks).filter(task => task.sessionId === f.session.id);
  assert.equal(tasks.length, 3); assert.ok(tasks.every(task => task.input.mcpServerNames.includes('mh_browser')));
  await f.page.locator('[data-cmp="target"]').click();
  await f.page.locator('.menu:not(.is-leaving) .menu-item').filter({ hasText: /^Grok\b/ }).click();
  const grok = await f.send(); assert.equal(grok.engine, 'grok');
  assert.equal(entry.closed, true); assert.equal(entry.browser.proc, null);
  assert.equal((await client.tool('browser_snapshot')).isError, true, 'the old engine token is revoked');
  await f.relay.close();
  assert.equal(f.relay.managedBrowser.closed, true);
  assert.ok([...f.relay.managedBrowser.entries.values()].every(item => item.closed && !item.browser.proc));
  assert.equal(f.relay.managedBrowser.server?.listening, false);
  assert.equal((await client.tool('browser_navigate', { url: site + '/after-exit' })).isError, true);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('a stale user input dialog cannot type into a newer document with the same selector and generation', options, async t => {
  const f = await fixture(t), site = await localSite(t);
  const initial = await f.page.request.get(f.origin + '/api/sessions/' + f.session.id + '/browser'); assert.equal(initial.status(), 200);
  await selectManagedMcp(f);
  const adapter = await f.send(), client = await stdioClient(f, nativeBinding(adapter));
  await toolData(client, 'browser_navigate', { url: site + '/old-document' });
  await openBrowserPanel(f);
  const entry = f.relay.managedBrowser.entries.get(f.session.id), generation = entry.generation, documentId = f.relay.managedBrowser.state(f.session.id).documentId;
  await f.page.locator('[data-action="pn-br-toggle-tools"]').click();
  await f.page.locator('[data-action="pn-br-toggle-elements"]').click();
  await f.page.locator('.pn-body [data-action="pn-br-element"][data-op="type"][data-selector="#entry"]').click();
  const dialog = f.page.locator('[role="dialog"]'); await dialog.waitFor();
  await dialog.locator('[data-browser-input]').fill('STALE_DIALOG_MUST_NOT_TYPE');
  await toolData(client, 'browser_navigate', { url: site + '/new-document' });
  assert.equal(entry.generation, generation);
  assert.equal(f.relay.managedBrowser.state(f.session.id).documentId === documentId, false);
  const response = f.page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/browser/action') && r.request().method() === 'POST' && r.request().postDataJSON()?.op === 'type');
  await dialog.locator('[data-browser-type-submit]').click();
  const refused = await response;
  assert.equal(refused.status(), 409);
  assert.equal(refused.request().postDataJSON().expectedDocument, documentId);
  assert.equal(await dialog.locator('[data-browser-input]').inputValue(), 'STALE_DIALOG_MUST_NOT_TYPE');
  assert.equal(await dialog.isVisible(), true);
  await toolData(client, 'browser_click', { selector: '#apply' });
  const snapshot = await toolData(client, 'browser_snapshot');
  assert.equal(snapshot.url, site + '/new-document');
  assert.doesNotMatch(snapshot.text, /STALE_DIALOG_MUST_NOT_TYPE/);
  await f.page.keyboard.press('Escape');
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

