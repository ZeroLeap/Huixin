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
const localOrigins = new Set();
const nativeFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  assert.ok(localOrigins.has(url.origin), 'NO_EXTERNAL_OR_DAILY_FETCH');
  return nativeFetch(input, init);
};
const CHROME = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
// Install before loading production modules: the only permitted child is this
// test's empty-profile browser. A missed discovery stub fails rather than probing.
const nativeSpawn = child.spawn;
child.spawn = function guardedSpawn(command, args, options) {
  assert.equal(path.resolve(command).toLowerCase(), path.resolve(CHROME).toLowerCase(), 'NO_CLI_OR_OTHER_PROCESS');
  return nativeSpawn.call(this, command, args, options);
};
for (const name of ['spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  child[name] = () => { throw Error('NO_NATIVE_PROCESS_' + name); };
}
const { chromium } = require('./node_modules/playwright-core');
const { createRelay } = require('../app/lib/relay');
const { createAppServer } = require('../app/lib/http');
const { createMemoryVault } = require('../app/lib/model-sources');
const crypto = require('node:crypto');
const nodeModuleHashes = Object.fromEntries(['app/lib/relay.js', 'app/lib/store.js', 'app/lib/tasks.js', 'app/lib/turn-view.js'].map(file => [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', file))).digest('hex')]));
const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw Error('synthetic condition timed out'); await new Promise(r => setTimeout(r, 10)); }
};

async function fixture(t, settings = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-deep-settings-'));
  const project = path.join(dir, 'project'); fs.mkdirSync(project);
  const adapters = [], pageErrors = [], external = [], writes = [], blocked = [], faults = {}, accepted = [];
  const browserAssetHashes = {};
  let credentialReads = 0;
  const rows = [{ id: 'codex', name: 'Codex', found: true, versionText: 'synthetic', canSteer: true }];
  const scanner = { peek: () => rows, scan: async () => rows, scanHarnessesAsync: async () => [], commandFor: async () => 'synthetic-never-executed',
    subscribe: () => () => {}, status: () => ({ scanning: false }), async close() {} };
  const vault = createMemoryVault();
  vault.get = async () => { credentialReads++; throw Error('NO_CREDENTIAL_READ'); };
  const relay = createRelay({ dataDir: path.join(dir, 'data'), artifactTimer: false,
    schedules: { timer: false }, projectMenu: { timer: false }, skillRoots: [], mcpSources: [],
    libraryHome: path.join(dir, 'empty-home'), integrationEnv: {},
    nativeHistory: { home: path.join(dir, 'empty-home'), roots: { codex: [], grok: [], claude: [], kimi: [], pi: [], kimi2: [], dsh: [] } },
    persistenceFs: { ...fs, writeFileSync(file, ...args) { if (faults.failWrites) throw Object.assign(Error('SYNTHETIC_DISK_FULL'), { code: 'ENOSPC' }); return fs.writeFileSync(file, ...args); } }, modelSourceVault: vault, engineScanner: scanner, harnessScanner: scanner,
    git: { run: async () => ({ ok: false, stderr: 'synthetic' }) },
    resolveEngines: () => rows,
    createGrok() { throw Error('NO_NATIVE_PROCESS'); },
    createCodex(factory) {
      const adapter = { turn: null, turnStarts: 0, interrupts: 0, interruptAck: null, canSteer: true, steers: [], pendingSteer: null,
        async start() {}, async initialize() {},
        async threadStart() { return { thread: { id: 'synthetic-native-' + adapters.indexOf(adapter) } }; },
        async threadResume(p) { return { thread: { id: p.threadId } }; },
        async close() {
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
  const session = relay.createSession({ project, engine: 'codex', title: 'SYNTHETIC_DEEP_DELIVERY' });
  const server = createAppServer({ relay, publicDir: path.join(__dirname, '../v05'), port: 0 });

  const actualRequest = server.listeners('request')[0];
  server.removeListener('request', actualRequest);
  server.on('request', async (req, res) => {
    if (faults.rejectSettingsPatch && req.method === 'PATCH' && new URL(req.url, 'http://127.0.0.1').pathname === '/api/settings') {
      res.writeHead(503, { 'content-type': 'application/json' }); res.end('{"error":"SYNTHETIC_SETTINGS_PATCH_FAILED"}'); return;
    }
    if (faults.queuePatch && req.method === 'PATCH' && /\/queued$/.test(new URL(req.url, 'http://127.0.0.1').pathname)) {
      await faults.queuePatch(req, res); return;
    }
    return actualRequest(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  assert.ok(![8787, 8809].includes(server.address().port));
  const origin = 'http://127.0.0.1:' + server.address().port;
  localOrigins.add(origin);
  let browser;
  t.after(async () => {
    const errors = [], cleanup = async fn => { try { await fn(); } catch (error) { errors.push(error); } };
    if (browser) await cleanup(() => browser.close());
    for (const adapter of adapters) { adapter.ack(); adapter.end('interrupted'); }
    server.closeAllConnections(); await cleanup(() => new Promise(resolve => server.close(resolve)));
    await cleanup(() => relay.close());
    localOrigins.delete(origin);
    t.diagnostic(JSON.stringify({ nodeModuleHashes, browserAssetHashes }));
    assert.equal(credentialReads, 0);
    const resolved = path.resolve(dir);
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(resolved).startsWith('mh-deep-settings-'));
    fs.rmSync(resolved, { recursive: true, force: true });
    if (errors.length) throw new AggregateError(errors, 'Owned deep fixture cleanup failed');
  });
  browser = await chromium.launch({ executablePath: CHROME, headless: true,
    args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking'] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: 'reduce' });
  await context.route('**/*', route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) { external.push(url.href); return route.abort(); }
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const method = request.method();
    if (method === 'GET' && /^\/api\/(state|health|settings|persistence|sessions(?:\/[^/]+(?:\/events)?)?|tasks|workflows|prompts|events)$/.test(url.pathname)) return route.continue();
    if (method === 'POST' && url.pathname.endsWith('/tasks') && faults.dropTaskOnce) {
      faults.dropTaskOnce = false;
      return route.fetch({ maxRetries: 0 }).then(async response => {
        accepted.push({ status: response.status(), body: await response.json(), request: request.postDataJSON() });
        return route.abort('connectionreset');
      });
    }
    if (method !== 'GET' && /^\/api\/(settings|persistence\/retry|sessions\/[^/]+(?:\/(tasks|stop|queue|steer(?:\/resolve)?))?|tasks\/[^/]+\/(cancel|queued|prioritize|steer(?:\/resolve)?))$/.test(url.pathname)) {
      writes.push(method + ' ' + url.pathname); return route.continue();
    }
    blocked.push(method + ' ' + url.pathname);
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not available in isolated acceptance"}' });
  });
  const page = await context.newPage(); page.setDefaultTimeout(6000);
  page.on('pageerror', err => pageErrors.push(err.message));
  page.on('response', async response => {
    const url = new URL(response.url());
    if (url.origin === origin && /^\/js\/(model|composer|agent-view|view-thread|panel|overview|spaces|shell|web-tools-ui|view-settings)\.js$/.test(url.pathname)) {
      try { browserAssetHashes[url.pathname] = crypto.createHash('sha256').update(await response.body()).digest('hex'); } catch (_) { /* navigation may cancel an unused asset; no hash is claimed */ }
    }
  });
  async function open() {
    await page.goto(origin + '/#/task/' + encodeURIComponent(session.id));
    await page.waitForFunction(id => window.MH && MH.model && MH.model.ready && !!MH.model.session(id), session.id);
  }
  await open();
  async function send() {
    const input = page.locator('textarea.cmp-input'); await input.fill('SYNTHETIC_INPUT'); await input.press('Enter');
    try { await until(() => adapters[0]?.turn); }
    catch (error) { throw Error(error.message + '; composer=' + JSON.stringify(await page.locator('.cmp-error').allInnerTexts()) + '; tasks=' + JSON.stringify(Object.values(relay.store.state.tasks).map(x => [x.status, x.error]))); }
    await page.waitForFunction(() => document.querySelector('textarea.cmp-input')?.value === '');
    return adapters[0];
  }
  return { relay, session, page, send, open, writes, pageErrors, external, dir, adapters, blocked, faults, accepted, origin, context };
}

async function queueText(f, text) {
  const input = f.page.locator('textarea.cmp-input'); await input.fill(text); await input.press('Alt+Enter');
  const row = f.page.locator('.cmp-queue-item').filter({ hasText: text });
  try { await row.waitFor(); }
  catch (error) { throw Error(error.message + '; composer=' + JSON.stringify(await f.page.locator('.cmp-error').allInnerTexts()) + '; blocked=' + JSON.stringify(f.blocked) + '; tasks=' + JSON.stringify(Object.values(f.relay.store.state.tasks).map(x => [x.sessionId, x.status, x.input.text, x.error]))); }
  return row.getAttribute('data-queue-task');
}
const queuedRow = (f, id) => f.page.locator('.cmp-queue-item[data-queue-task="' + id + '"]');
async function queueMenuAction(f, id, name) {
  await queuedRow(f, id).locator('[data-cmp="queue-more"]').click();
  await f.page.locator('.menu:not(.is-leaving) .menu-item').filter({ hasText: name }).click();
}

const options = { timeout: 60000, skip: !fs.existsSync(CHROME) && 'Chrome not found; set MH_CHROME_PATH' };

const field = (f, name) => f.page.locator('[data-web-tools-field="' + name + '"]');
async function openSettings(f) {
  await f.page.goto(f.origin + '/#/settings/web-tools');
  await f.page.locator('[data-web-tools-form]').waitFor();
  await f.page.locator('[data-web-tools-status]').filter({ hasText: '当前配置' }).waitFor();
}

test('web tools settings have no default external service and save, read back and reload an explicitly selected synthetic endpoint without contacting it', options, async t => {
  const f = await fixture(t); await openSettings(f);
  assert.equal(await field(f, 'fetch.enabled').isChecked(), false);
  assert.equal(await field(f, 'search.enabled').isChecked(), true);
  assert.equal(await field(f, 'search.driver').inputValue(), 'native_auto');
  assert.equal(await field(f, 'search.endpoint').count(), 0);
  const config = f.relay.getSettings().webTools;
  assert.equal(config.search.endpoint, undefined); assert.equal(config.search.driver, 'native_auto'); assert.equal(config.search.enabled, true);
  await field(f, 'search.driver').selectOption('searxng');
  assert.equal(await field(f, 'search.endpoint').inputValue(), '');
  await field(f, 'search.endpoint').fill('https://synthetic-search.example/search');
  await field(f, 'search.allowedDomains').fill('allowed.example');
  await field(f, 'search.maxAgeSeconds').fill('60');
  await field(f, 'search.language').fill('zh-CN');
  await field(f, 'search.enabled').check();
  const saved = f.page.waitForResponse(response => response.request().method() === 'PATCH' && new URL(response.url()).pathname === '/api/settings');
  await f.page.locator('[data-web-tools-save]').click();
  const receipt = await saved; assert.equal(receipt.status(), 200);
  assert.equal(receipt.request().postDataJSON().webTools.search.driver, 'searxng');
  assert.equal(receipt.request().postDataJSON().webTools.search.endpoint, 'https://synthetic-search.example/search');
  await f.page.locator('[data-web-tools-status]').filter({ hasText: '已保存并核对' }).waitFor();
  assert.equal(f.relay.getSettings().webTools.search.enabled, true);
  assert.equal(f.relay.getSettings().webTools.search.driver, 'searxng');
  assert.equal(f.relay.getSettings().webTools.fetch.enabled, false);
  await f.page.reload(); await f.page.locator('[data-web-tools-form]').waitFor();
  await f.page.waitForFunction(() => document.querySelector('[data-web-tools-field="search.endpoint"]')?.value === 'https://synthetic-search.example/search');
  assert.equal(await field(f, 'search.driver').inputValue(), 'searxng');
  assert.equal(await field(f, 'search.enabled').isChecked(), true);
  assert.equal(await field(f, 'search.maxAgeSeconds').inputValue(), '60');
  assert.equal(await field(f, 'search.language').inputValue(), 'zh-CN');
  assert.equal(await field(f, 'search.allowedDomains').inputValue(), 'allowed.example');
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('a failed web tools PATCH keeps the unsaved form and permits only an explicit retry', options, async t => {
  const f = await fixture(t); await openSettings(f);
  await field(f, 'search.driver').selectOption('searxng');
  await field(f, 'search.endpoint').fill('https://synthetic-unsaved.example/search');
  f.faults.rejectSettingsPatch = true;
  const rejected = f.page.waitForResponse(response => response.request().method() === 'PATCH' && new URL(response.url()).pathname === '/api/settings');
  await f.page.locator('[data-web-tools-save]').click(); assert.equal((await rejected).status(), 503);
  await f.page.locator('[data-web-tools-error]').filter({ hasText: 'SYNTHETIC_SETTINGS_PATCH_FAILED' }).waitFor();
  assert.equal(await field(f, 'search.endpoint').inputValue(), 'https://synthetic-unsaved.example/search');
  assert.equal(f.relay.getSettings().webTools.search.endpoint, undefined);
  assert.doesNotMatch(await f.page.locator('[data-web-tools-status]').innerText(), /已保存/);
  delete f.faults.rejectSettingsPatch;
  const retried = f.page.waitForResponse(response => response.request().method() === 'PATCH' && new URL(response.url()).pathname === '/api/settings');
  await f.page.locator('[data-web-tools-save]').click(); assert.equal((await retried).status(), 200);
  await f.page.locator('[data-web-tools-status]').filter({ hasText: '已保存并核对' }).waitFor();
  assert.equal(f.relay.getSettings().webTools.search.endpoint, 'https://synthetic-unsaved.example/search');
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('a real isolated persistence failure is visible, blocks config saves, and retries only after explicit confirmation with a healthy read back', options, async t => {
  const f = await fixture(t);
  f.faults.failWrites = true;
  assert.throws(() => f.relay.saveNow(), { code: 'STORE_DURABILITY_FAILED' });
  assert.equal(f.relay.persistenceHealth().writable, false);
  await openSettings(f);
  await f.page.locator('[data-persistence-health]').filter({ hasText: 'ENOSPC' }).waitFor();
  await field(f, 'search.driver').selectOption('searxng');
  await field(f, 'search.endpoint').fill('https://synthetic-health-draft.example/search');
  assert.equal(await f.page.locator('[data-web-tools-save]').isDisabled(), true);
  assert.equal(f.writes.filter(request => request.endsWith('/persistence/retry')).length, 0);
  f.faults.failWrites = false;
  await f.page.locator('[data-persistence-retry]').click();
  const dialog = f.page.locator('[role="dialog"]').filter({ hasText: '重试保存当前状态' }); await dialog.waitFor();
  assert.equal(f.writes.filter(request => request.endsWith('/persistence/retry')).length, 0);
  const recovered = f.page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/persistence/retry');
  await dialog.locator('[data-ok]').click();
  const receipt = await recovered; assert.equal(receipt.status(), 200);
  assert.deepEqual(receipt.request().postDataJSON(), { confirmedByUser: true });
  await f.page.waitForFunction(() => !document.querySelector('[data-persistence-health]'));
  assert.equal(f.relay.persistenceHealth().writable, true);
  assert.equal(f.writes.filter(request => request.endsWith('/persistence/retry')).length, 1);
  assert.equal(await field(f, 'search.endpoint').inputValue(), 'https://synthetic-health-draft.example/search');
  assert.equal(Object.values(f.relay.store.state.tasks).length, 0, 'storage recovery never replays rejected work');
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('a persistence failure caused by the settings PATCH refreshes the visible health, keeps the draft and requires an explicit save recovery', options, async t => {
  const f = await fixture(t); await openSettings(f);
  await field(f, 'search.driver').selectOption('searxng');
  await field(f, 'search.endpoint').fill('https://synthetic-patch-disk-failure.example/search');
  f.faults.failWrites = true;
  const rejected = f.page.waitForResponse(response => response.request().method() === 'PATCH' && new URL(response.url()).pathname === '/api/settings');
  await f.page.locator('[data-web-tools-save]').click(); assert.equal((await rejected).status(), 503);
  await f.page.locator('[data-persistence-health]').filter({ hasText: 'ENOSPC' }).waitFor();
  assert.equal(await field(f, 'search.endpoint').inputValue(), 'https://synthetic-patch-disk-failure.example/search');
  assert.equal(await f.page.locator('[data-web-tools-save]').isDisabled(), true);
  assert.equal(f.relay.persistenceHealth().writable, false);
  const stateFile = path.join(f.dir, 'data', 'state.json');
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).settings.webTools?.search?.endpoint, undefined,
    'the failed PATCH never reports the draft as durable');
  f.faults.failWrites = false;
  await f.page.locator('[data-persistence-retry]').click();
  const dialog = f.page.locator('[role="dialog"]').filter({ hasText: '重试保存当前状态' }); await dialog.waitFor();
  const recovered = f.page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/persistence/retry');
  await dialog.locator('[data-ok]').click(); assert.equal((await recovered).status(), 200);
  await f.page.waitForFunction(() => !document.querySelector('[data-persistence-health]'));
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).settings.webTools.search.endpoint, 'https://synthetic-patch-disk-failure.example/search');
  await f.page.reload();
  await f.page.waitForFunction(() => document.querySelector('[data-web-tools-field="search.endpoint"]')?.value === 'https://synthetic-patch-disk-failure.example/search');
  assert.equal(f.writes.filter(request => request === 'PATCH /api/settings').length, 1);
  assert.equal(f.writes.filter(request => request.endsWith('/persistence/retry')).length, 1);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('a global persistence alert bar appears outside settings via SSE and health, and recovers only after explicit confirmation', options, async t => {
  const f = await fixture(t);
  await until(() => f.relay.listeners && f.relay.listeners.size > 0);
  f.faults.failWrites = true;
  assert.throws(() => f.relay.saveNow(), { code: 'STORE_DURABILITY_FAILED' });
  await f.page.locator('[data-persistence-bar]').filter({ hasText: 'ENOSPC' }).waitFor();
  assert.equal(f.writes.filter(request => request.endsWith('/persistence/retry')).length, 0);
  await f.page.goto(f.origin + '/#/home');
  await f.page.reload();
  await f.page.locator('[data-persistence-bar]').filter({ hasText: 'ENOSPC' }).waitFor();
  assert.equal(f.writes.filter(request => request.endsWith('/persistence/retry')).length, 0);
  f.faults.failWrites = false;
  await f.page.locator('[data-persistence-bar-retry]').click();
  const dialog = f.page.locator('[role="dialog"]').filter({ hasText: '重试保存当前状态' }); await dialog.waitFor();
  assert.equal(f.writes.filter(request => request.endsWith('/persistence/retry')).length, 0);
  const recovered = f.page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/persistence/retry');
  await dialog.locator('[data-ok]').click();
  const receipt = await recovered; assert.equal(receipt.status(), 200);
  assert.deepEqual(receipt.request().postDataJSON(), { confirmedByUser: true });
  await f.page.waitForFunction(() => !document.querySelector('[data-persistence-bar]'));
  assert.equal(f.relay.persistenceHealth().writable, true);
  assert.equal(f.writes.filter(request => request.endsWith('/persistence/retry')).length, 1);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});


