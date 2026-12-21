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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-deep-revert-'));
  const project = path.join(dir, 'project'); fs.mkdirSync(project);
  const adapters = [], pageErrors = [], external = [], writes = [], blocked = [], faults = {}, accepted = [];
  const browserAssetHashes = {};
  let credentialReads = 0;
  const rows = [{ id: 'codex', name: 'Codex', found: true, versionText: 'synthetic', canSteer: true }];
  const scanner = { peek: () => rows, scan: async () => rows, scanHarnessesAsync: async () => [], commandFor: async () => 'synthetic-never-executed',
    subscribe: () => () => {}, status: () => ({ scanning: false }), async close() {} };
  const vault = createMemoryVault();
  vault.get = async () => { credentialReads++; throw Error('NO_CREDENTIAL_READ'); };
  const relayOptions = { dataDir: path.join(dir, 'data'), artifactTimer: false,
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
  };
  const relay = createRelay(relayOptions);
  relay.store.state.settings.autoCollectArtifacts = false;
  relay.patchSettings(settings);
  relay.createProject({ path: project, label: 'SYNTHETIC_PROJECT' });
  const session = relay.createSession({ project, engine: 'codex', title: 'SYNTHETIC_REVERT_OWNER' });
  const same = relay.createSession({ project, engine: 'codex', title: 'SYNTHETIC_SAME_PROJECT' });
  const otherProject = path.join(dir, 'other-project'); fs.mkdirSync(otherProject);
  relay.createProject({ path: otherProject, label: 'SYNTHETIC_OTHER' });
  const other = relay.createSession({ project: otherProject, engine: 'codex', title: 'SYNTHETIC_OTHER_PROJECT' });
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
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(resolved).startsWith('mh-deep-revert-'));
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
    if (method === 'GET' && /^\/api\/(state|health|settings|persistence|revert-recoveries|sessions(?:\/[^/]+(?:\/(events|file|artifacts|project-files))?)?|tasks(?:\/[^/]+\/revert\/preview)?|workflows|prompts|events|artifacts\/[^/]+\/content)$/.test(url.pathname)) return route.continue();
    if (method === 'POST' && url.pathname.endsWith('/tasks') && faults.dropTaskOnce) {
      faults.dropTaskOnce = false;
      return route.fetch({ maxRetries: 0 }).then(async response => {
        accepted.push({ status: response.status(), body: await response.json(), request: request.postDataJSON() });
        return route.abort('connectionreset');
      });
    }
    if (method !== 'GET' && /^\/api\/(settings|persistence\/retry|sessions\/[^/]+(?:\/(tasks|stop|queue|steer(?:\/resolve)?))?|tasks\/[^/]+\/(cancel|queued|prioritize|steer(?:\/resolve)?|revert(?:\/(preview|recover))?))$/.test(url.pathname)) {
      writes.push(method + ' ' + url.pathname); return route.continue();
    }
    blocked.push(method + ' ' + url.pathname);
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not available in isolated acceptance"}' });
  });
  const page = await context.newPage(); page.setDefaultTimeout(6000);
  page.on('pageerror', err => pageErrors.push(err.message));
  page.on('response', async response => {
    const url = new URL(response.url());
    if (url.origin === origin && /^\/js\/(model|composer|agent-view|view-thread|panel|overview|spaces|shell|web-tools-ui|revert-recovery-ui|view-settings)\.js$/.test(url.pathname)) {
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
  return { relay, relayOptions, project, session, same, other, page, send, open, writes, pageErrors, external, dir, adapters, blocked, faults, accepted, origin, context };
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

test('H07 a failed durable revert leaves a visible journal, protects its project and resolves only through explicit versioned UI recovery before reopening disk', options, async t => {
  const f = await fixture(t, { executionMode: 'project', autoCollectArtifacts: true, maxConcurrentTasks: 4, maxConcurrentPerEngine: 4 });
  const file = path.join(f.project, 'result.md'); fs.writeFileSync(file, 'H07_BEFORE_TURN');
  const adapter = await f.send();
  fs.writeFileSync(file, 'H07_AFTER_TURN');
  adapter.emit('item/completed', { item: { id: 'synthetic-h07-file', type: 'fileChange', status: 'completed',
    changes: [{ path: 'result.md', kind: 'update', diff: '--- a/result.md\n+++ b/result.md\n@@ -1 +1 @@\n-H07_BEFORE_TURN\n+H07_AFTER_TURN\n' }] } });
  adapter.end('completed', { text: '[H07 result](result.md)' });
  await until(() => !f.relay.getSession(f.session.id).busy);
  const task = Object.values(f.relay.store.state.tasks).find(item => item.sessionId === f.session.id);
  const revertedBefore = task.revertedAt; assert.equal(revertedBefore == null, true);
  await f.page.locator('.am [data-action="th-revert"][data-task="' + task.id + '"]').click();
  const preview = f.page.locator('[role="dialog"].rv-modal'); await preview.waitFor();
  f.relay.saveNow(); // Flush preceding streaming saves before this specific fault.
  f.faults.failWrites = true;
  const failed = f.page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/tasks/' + task.id + '/revert');
  await preview.locator('[data-ok]').click(); assert.equal((await failed).status(), 500);
  assert.equal(fs.readFileSync(file, 'utf8'), 'H07_AFTER_TURN', 'failed metadata persistence compensates the file effects');
  assert.equal(f.relay.getTask(task.id).revertedAt, revertedBefore);
  assert.equal(f.relay.persistenceHealth().writable, false);
  await preview.locator('[data-close]').first().click();
  const readRecoveries = async () => {
    const response = await f.page.request.get(f.origin + '/api/revert-recoveries'); assert.equal(response.status(), 200); return (await response.json()).recoveries;
  };
  const [recovery] = await readRecoveries(); assert.ok(recovery.recoveryId); assert.ok(recovery.revision);
  assert.equal(recovery.taskId, task.id);
  assert.ok(fs.readdirSync(f.project).some(name => name.startsWith('.relay-revert-backup-')));
  const postTask = (sessionId, text) => f.page.request.post(f.origin + '/api/sessions/' + sessionId + '/tasks', {
    headers: { Origin: f.origin }, data: { text, engine: 'codex', executionMode: 'project', clientRequestId: text } });
  const unavailable = await postTask(f.other.id, 'H07_OTHER_WHILE_STORE_FAILED');
  assert.equal(unavailable.status(), 503, 'global failed persistence blocks even unrelated work until explicit save recovery');
  await f.page.goto(f.origin + '/#/settings/revert-recovery');
  const row = f.page.locator('article[data-recovery-id="' + recovery.recoveryId + '"]'); await row.waitFor();
  await row.locator('summary').click();
  await row.getByText('result.md', { exact: true }).waitFor();
  assert.match(await row.innerText(), /H07|result\.md/);
  assert.match(await row.innerText(), new RegExp(recovery.revision));
  f.faults.failWrites = false;
  await f.page.locator('[data-persistence-retry]').click();
  const healthDialog = f.page.locator('[role="dialog"]').filter({ hasText: '重试保存当前状态' }); await healthDialog.waitFor();
  const healthy = f.page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/persistence/retry');
  await healthDialog.locator('[data-ok]').click(); assert.equal((await healthy).status(), 200);
  await until(() => f.relay.persistenceHealth().writable);
  assert.equal((await readRecoveries()).length, 1, 'generic persistence retry cannot discard unresolved file recovery');
  const blocked = await postTask(f.same.id, 'H07_SAME_PROJECT_MUST_BLOCK');
  assert.equal(blocked.status(), 409, 'the unresolved journal still protects its same-project writer after global health recovers');
  const allowed = await postTask(f.other.id, 'H07_OTHER_AFTER_HEALTH_RECOVERY'); assert.equal(allowed.status(), 202);
  await until(() => f.relay.getJob(f.other.id)?.adapter?.turn);
  f.relay.getJob(f.other.id).adapter.end('completed'); await until(() => !f.relay.getSession(f.other.id).busy);
  await f.page.locator('[data-recovery-refresh]').click(); await row.waitFor();
  await row.locator('[data-recovery-action="rollback"]').click();
  const dialog = f.page.locator('[role="dialog"]').filter({ hasText: '恢复到撤销前状态' }); await dialog.waitFor();
  assert.equal(f.writes.filter(request => request.endsWith('/revert/recover')).length, 0);
  const resolved = f.page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/tasks/' + task.id + '/revert/recover');
  await dialog.locator('[data-ok]').click();
  const receipt = await resolved; assert.equal(receipt.status(), 200);
  assert.deepEqual(receipt.request().postDataJSON(), { recoveryId: recovery.recoveryId, revision: recovery.revision, action: 'rollback', confirmedByUser: true });
  await f.page.locator('[data-recovery-success]').waitFor(); assert.equal((await readRecoveries()).length, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), 'H07_AFTER_TURN');
  assert.equal(f.relay.getTask(task.id).revertedAt, revertedBefore);
  await f.page.reload(); await f.page.getByText('没有待处理的撤销恢复记录。', { exact: true }).waitFor();
  assert.equal(fs.readdirSync(f.project).some(name => name.startsWith('.relay-revert-backup-')), false);
  await f.relay.close();
  const reopened = createRelay(f.relayOptions);
  try {
    assert.equal(reopened.getRevertRecoveries().recoveries.length, 0);
    assert.equal(reopened.getTask(task.id).revertedAt, revertedBefore);
    assert.equal(fs.readFileSync(file, 'utf8'), 'H07_AFTER_TURN');
    assert.equal(reopened.persistenceHealth().writable, true);
  } finally { await reopened.close(); }
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

