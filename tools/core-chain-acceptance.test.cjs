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
const openQueuePanel = require('./open-queue-panel.cjs');
const CHROME = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
// Install before loading production modules: the only permitted child is this
// test's empty-profile browser. A missed discovery stub fails rather than probing.
const nativeSpawn = child.spawn;
child.spawn = function guardedSpawn(command, args, options) {
  assert.equal(path.resolve(command).toLowerCase(), path.resolve(CHROME).toLowerCase(), 'NO_CLI_OR_OTHER_PROCESS');
  return nativeSpawn.call(this, command, args, options);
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-core-chain-'));
  const project = path.join(dir, 'project'); fs.mkdirSync(project);
  const adapters = [], pageErrors = [], external = [], writes = [], blocked = [];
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
    modelSourceVault: vault, engineScanner: scanner, harnessScanner: scanner,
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
  const session = relay.createSession({ project, engine: 'codex', title: 'SYNTHETIC_CORE_CHAIN' });
  const server = createAppServer({ relay, publicDir: path.join(__dirname, '../v05'), port: 0 });
  const faults = {};
  const actualRequest = server.listeners('request')[0];
  server.removeListener('request', actualRequest);
  server.on('request', async (req, res) => {
    if (faults.queuePatch && req.method === 'PATCH' && /\/queued$/.test(new URL(req.url, 'http://127.0.0.1').pathname)) {
      await faults.queuePatch(req, res); return;
    }
    return actualRequest(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser;
  t.after(async () => {
    if (browser) await browser.close();
    for (const adapter of adapters) { adapter.ack(); adapter.end('interrupted'); }
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    await relay.close();
    assert.equal(credentialReads, 0);
    const resolved = path.resolve(dir);
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(resolved).startsWith('mh-core-chain-'));
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  browser = await chromium.launch({ executablePath: CHROME, headless: true,
    args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking'] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: 'reduce' });
  await context.route('**/*', route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) { external.push(url.href); return route.abort(); }
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const method = request.method();
    if (method === 'GET' && /^\/api\/(state|health|settings|files\/[^/]+|sessions(?:\/[^/]+(?:\/events)?)?|tasks|workflows|prompts|events)$/.test(url.pathname)) return route.continue();
    if (method !== 'GET' && /^\/api\/(settings|sessions\/[^/]+(?:\/(tasks|stop|queue|attachments|steer(?:\/resolve)?))?|tasks\/[^/]+\/(cancel|recall|queued|prioritize|preempt|steer(?:\/resolve)?))$/.test(url.pathname)) {
      writes.push(method + ' ' + url.pathname); return route.continue();
    }
    blocked.push(method + ' ' + url.pathname);
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not available in isolated acceptance"}' });
  });
  const page = await context.newPage(); page.setDefaultTimeout(6000);
  page.on('pageerror', err => pageErrors.push(err.message));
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
  return { relay, session, page, send, open, writes, pageErrors, external, dir, adapters, blocked, faults };
}

async function queueText(f, text, sessionId = f.session.id) {
  // Seed an actual waiting task independently of the composer's live-turn delivery.
  const { task } = await f.page.evaluate(({ sessionId, text }) =>
    MH.api.post('/api/sessions/' + encodeURIComponent(sessionId) + '/tasks', { text }), { sessionId, text });
  assert.equal(task.status, 'queued');
  await openQueuePanel(f.page, task.id);
  await queuedRow(f, task.id).waitFor();
  return task.id;
}
const queuedRow = (f, id) => f.page.locator('.cmp-queue-item[data-queue-task="' + id + '"]');
async function queueMenuAction(f, id, name) {
  await queuedRow(f, id).locator('[data-cmp="queue-more"]').click();
  await f.page.locator('.menu:not(.is-leaving) .menu-item').filter({ hasText: name }).click();
}

const options = { timeout: 30000, skip: !fs.existsSync(CHROME) && 'Chrome not found; set MH_CHROME_PATH' };

test('UI stop returns an acceptance receipt before native acknowledgment; terminal state survives reload', options, async t => {
  const f = await fixture(t), adapter = await f.send();
  const stop = f.page.locator('[data-cmp="stop"], [data-action="th-stop"]').first();
  await stop.waitFor();
  const response = f.page.waitForResponse(r => /\/stop$/.test(new URL(r.url()).pathname), { timeout: 2000 });
  await stop.click();
  await until(() => adapter.interrupts === 1);
  const receipt = await response;
  assert.equal(receipt.status(), 200);
  const body = await receipt.json();
  assert.equal(body.requested, true);
  assert.notEqual(body.confirmed, true, 'native completion is still absent');
  assert.equal(f.relay.getSession(f.session.id).busy, true);
  await f.page.reload();
  await f.page.waitForFunction(id => MH.model.session(id)?.stopState === 'stopping', f.session.id);
  adapter.ack(); adapter.end('interrupted');
  await until(() => !f.relay.getSession(f.session.id).busy);
  await f.page.waitForFunction(id => !MH.model.session(id)?.busy, f.session.id);
  await f.page.reload();
  await f.page.waitForFunction(id => MH.model.session(id)?.messages.at(-1)?.status === 'interrupted', f.session.id);
  assert.equal(adapter.interrupts, 1);
  assert.equal(f.writes.filter(call => /\/stop$/.test(call)).length, 1);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('diagnostic-only SSE changes update the mounted page, and failed tool details survive reload', options, async t => {
  const f = await fixture(t), adapter = await f.send();
  adapter.diagnostic(429);
  await f.page.getByText(/HTTP 429/).first().waitFor();
  adapter.diagnostic(503);
  await f.page.getByText(/HTTP 503/).first().waitFor();
  assert.equal(await f.page.getByText(/HTTP 429/).count(), 0);
  adapter.emit('item/completed', { item: { id: 'synthetic-tool', type: 'mcpToolCall',
    server: 'synthetic-server', tool: 'synthetic-tool', status: 'failed',
    error: { message: 'SYNTHETIC_TOOL_FAILED', code: 'SYNTHETIC_CODE' } } });
  adapter.end('failed', { error: { message: 'SYNTHETIC_TURN_FAILED' },
    errorInfo: { category: 'runtime', retryable: false, executionEnded: true } });
  await until(() => !f.relay.getSession(f.session.id).busy);
  await f.page.locator('.am-process-head[aria-expanded="true"]').waitFor();
  const detail = f.page.locator('.pr-row.is-fail .pr-head');
  await detail.waitFor(); assert.equal(await detail.isEnabled(), true);
  if (await detail.getAttribute('aria-expanded') !== 'true') await detail.click();
  await f.page.getByText(/SYNTHETIC_TOOL_FAILED/).first().waitFor();
  await f.page.reload();
  await f.page.locator('.am-process-head[aria-expanded="true"]').waitFor();
  const reloadedDetail = f.page.locator('.pr-row.is-fail .pr-head');
  if (await reloadedDetail.getAttribute('aria-expanded') !== 'true') await reloadedDetail.click();
  await f.page.getByText(/SYNTHETIC_TOOL_FAILED/).first().waitFor();
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('old one-slot limits stay unchanged until explicit UI adoption, then persist through HTTP and reload', options, async t => {
  const f = await fixture(t, { maxConcurrentTasks: 1, maxConcurrentPerEngine: 1 });
  await f.page.goto(new URL('/#/settings/collab', f.page.url()).href);
  const adopt = f.page.getByRole('button', { name: '采用 4 个并发' });
  await adopt.waitFor();
  assert.match(await f.page.locator('body').innerText(), /当前全局上限 1，每个智能体上限 1/);
  assert.equal(f.relay.getSettings().maxConcurrentTasks, 1);
  assert.equal(f.relay.getSettings().maxConcurrentPerEngine, 1);
  assert.equal(f.writes.filter(call => call.endsWith('/api/settings')).length, 0);
  const request = f.page.waitForRequest(r => r.method() === 'PATCH' && new URL(r.url()).pathname === '/api/settings');
  await adopt.click();
  assert.deepEqual((await request).postDataJSON(), { maxConcurrentTasks: 4, maxConcurrentPerEngine: 4 });
  await until(() => f.relay.getSettings().maxConcurrentTasks === 4);
  assert.equal(f.relay.getSettings().maxConcurrentPerEngine, 4);
  await f.page.reload();
  await f.page.getByRole('button', { name: '采用 4 个并发' }).waitFor();
  assert.match(await f.page.locator('body').innerText(), /当前全局上限 4，每个智能体上限 4/);
  assert.equal(await f.page.getByRole('button', { name: '采用 4 个并发' }).isDisabled(), true);
  assert.equal(f.writes.filter(call => call.endsWith('/api/settings')).length, 1);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('queue same-conversation order, streamlined recall menu and delete travel through real HTTP and survive reload', options, async t => {
  const f = await fixture(t); await f.send();
  const first = await queueText(f, 'QUEUE_FIRST'), second = await queueText(f, 'QUEUE_SECOND'), third = await queueText(f, 'QUEUE_THIRD');
  // Redundant 编辑消息 and 优先派发 are removed; 撤回到输入框 is the single recall/edit entry
  await queuedRow(f, first).locator('[data-cmp="queue-more"]').click();
  const menuText = await f.page.locator('.menu:not(.is-leaving)').innerText();
  assert.match(menuText, /撤回到输入框/);
  assert.doesNotMatch(menuText, /编辑消息/);
  assert.doesNotMatch(menuText, /优先派发/);
  await f.page.keyboard.press('Escape');
  const reorderResponse = f.page.waitForResponse(r => r.request().method() === 'PUT' && new URL(r.url()).pathname.endsWith('/queue'));
  await queueMenuAction(f, third, '移到最前');
  assert.equal((await reorderResponse).status(), 200);
  await f.page.waitForFunction(id => document.querySelector('.cmp-queue-item')?.dataset.queueTask === id, third);
  await f.page.reload();
  await openQueuePanel(f.page, third);
  await f.page.waitForFunction(id => document.querySelector('.cmp-queue-item')?.dataset.queueTask === id, third);
  const recallResponse = f.page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/' + second + '/recall'));
  await queueMenuAction(f, second, '撤回到输入框');
  assert.equal((await recallResponse).status(), 200);
  await until(() => f.relay.getTask(second).status === 'cancelled');
  await f.page.waitForFunction(() => document.querySelector('textarea.cmp-input')?.value === 'QUEUE_SECOND');
  assert.equal(await f.page.locator('textarea.cmp-input').inputValue(), 'QUEUE_SECOND');
  await queuedRow(f, first).locator('[data-cmp="queue-cancel"]').click();
  await until(() => f.relay.getTask(first).status === 'cancelled');
  await f.page.reload(); await openQueuePanel(f.page, third); await queuedRow(f, third).waitFor();
  assert.equal(await queuedRow(f, first).count(), 0); assert.equal(await queuedRow(f, second).count(), 0);
  assert.equal(f.relay.getTask(third).status, 'queued');
  assert.equal(f.relay.jobs.size, 1);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('queued guidance reserves delivery while ACK is pending, survives reload, and consumes exactly once on ACK', options, async t => {
  const f = await fixture(t), adapter = await f.send();
  const id = await queueText(f, 'GUIDE_WITH_ACK');
  const response = f.page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/' + id + '/steer'));
  await queueMenuAction(f, id, '引导');
  await until(() => adapter.steers.length === 1);
  assert.equal(f.relay.getTask(id).status, 'queued');
  assert.equal(f.relay.getTask(id).steerDelivery?.state, 'submitting');
  assert.equal(adapter.steers[0].expectedTurnId, adapter.turn.id);
  await f.page.reload(); await openQueuePanel(f.page, id); await queuedRow(f, id).waitFor();
  assert.equal(await queuedRow(f, id).locator('[data-cmp="queue-more"]').count(), 0);
  adapter.acceptSteer();
  // The reload may abort the browser response; the backend ACK is authoritative.
  await response.catch(() => {});
  await until(() => f.relay.getTask(id).status === 'cancelled');
  assert.equal(f.relay.getTask(id).steerDelivery?.state, 'accepted');
  await f.page.reload(); await f.page.locator('textarea.cmp-input').waitFor();
  assert.equal(await queuedRow(f, id).count(), 0);
  assert.equal(adapter.steers.length, 1);
  assert.equal(f.relay.getSession(f.session.id).messages.filter(m => m.steer && m.text === 'GUIDE_WITH_ACK').length, 1);
  assert.equal(adapter.interrupts, 0);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('explicit native guidance rejection retains queued text and supports a deliberate retry', options, async t => {
  const f = await fixture(t), adapter = await f.send();
  const id = await queueText(f, 'GUIDE_REJECTED');
  await queueMenuAction(f, id, '引导');
  await until(() => adapter.steers.length === 1);
  adapter.rejectSteer(Object.assign(Error('SYNTHETIC_RPC_REJECTED'), { rpcError: { code: -32602, message: 'SYNTHETIC_RPC_REJECTED' } }));
  await until(() => f.relay.getTask(id).steerDelivery?.state === 'rejected');
  assert.equal(f.relay.getTask(id).status, 'queued');
  await f.page.reload(); await openQueuePanel(f.page, id); await queuedRow(f, id).waitFor();
  await queueMenuAction(f, id, '引导');
  await until(() => adapter.steers.length === 2);
  adapter.acceptSteer(); await until(() => f.relay.getTask(id).status === 'cancelled');
  assert.equal(f.relay.getSession(f.session.id).messages.filter(m => m.steer && m.text === 'GUIDE_REJECTED').length, 1);
  assert.equal(adapter.interrupts, 0);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('unknown guidance delivery remains visible after reload and never resubmits automatically', options, async t => {
  const f = await fixture(t), adapter = await f.send();
  const id = await queueText(f, 'GUIDE_UNKNOWN');
  await queueMenuAction(f, id, '引导');
  await until(() => adapter.steers.length === 1);
  adapter.rejectSteer(Object.assign(Error('SYNTHETIC_RPC_TIMEOUT'), { code: 'REQUEST_TIMEOUT' }));
  await until(() => f.relay.getTask(id).steerDelivery?.state === 'unknown');
  assert.equal(f.relay.getTask(id).status, 'queued');
  await f.page.reload(); await queuedRow(f, id).waitFor();
  assert.match(await queuedRow(f, id).innerText(), /待核对|未确认|结果未知/);
  assert.equal(await queuedRow(f, id).locator('[data-cmp="queue-guide"], [data-cmp="queue-cancel"], [data-cmp="queue-more"]').count(), 0);
  adapter.end('completed');
  await until(() => !f.relay.getSession(f.session.id).busy);
  await f.page.reload(); await queuedRow(f, id).waitFor();
  assert.equal(adapter.steers.length, 1);
  assert.equal(f.relay.getTask(id).status, 'queued');
  assert.equal(f.relay.jobs.size, 0, 'unconfirmed queued delivery is never dispatched as a new turn');
  const requestId = f.relay.getTask(id).steerDelivery.requestId;
  await queuedRow(f, id).locator('[data-cmp="queue-check"]').click();
  const dialog = f.page.locator('[role="dialog"]').filter({ hasText: '核对引导结果' });
  await dialog.waitFor();
  const confirm = dialog.locator('[data-steer-resolve]');
  assert.equal(await confirm.isDisabled(), true);
  await dialog.locator('input[name="steer-resolution"][value="accepted"]').check();
  assert.equal(await confirm.isDisabled(), true);
  await dialog.locator('[data-steer-confirmed]').check();
  assert.equal(await confirm.isEnabled(), true);
  const resolved = f.page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/' + id + '/steer/resolve'));
  await confirm.click();
  const resolution = await resolved;
  assert.equal(resolution.status(), 200);
  assert.deepEqual(resolution.request().postDataJSON(), { requestId, resolution: 'accepted', confirmedByUser: true });
  await until(() => f.relay.getTask(id).status === 'cancelled');
  await f.page.reload(); await f.page.locator('textarea.cmp-input').waitFor();
  assert.equal(await queuedRow(f, id).count(), 0);
  assert.equal(adapter.steers.length, 1, 'explicit user confirmation never transmits again');
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('native browser drag reorders the actual queued messages and keeps the order after reload', options, async t => {
  const f = await fixture(t); await f.send();
  const a = await queueText(f, 'DRAG_A'), b = await queueText(f, 'DRAG_B'), c = await queueText(f, 'DRAG_C');
  const response = f.page.waitForResponse(r => r.request().method() === 'PUT' && new URL(r.url()).pathname.endsWith('/queue'));
  await queuedRow(f, c).dragTo(queuedRow(f, a), { targetPosition: { x: 20, y: 2 } });
  const reordered = await response;
  assert.equal(reordered.status(), 200);
  assert.deepEqual(reordered.request().postDataJSON(), { order: [c, a, b] });
  await f.page.reload();
  await openQueuePanel(f.page, c);
  await f.page.waitForFunction(id => document.querySelector('.cmp-queue-item')?.dataset.queueTask === id, c);
  assert.deepEqual(await f.page.locator('.cmp-queue-item').evaluateAll(rows => rows.map(row => row.dataset.queueTask)), [c, a, b]);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('cross-conversation priority uses actual dispatch order and never interrupts the current turn', options, async t => {
  const f = await fixture(t, { maxConcurrentTasks: 1, maxConcurrentPerEngine: 1 });
  const blocker = await f.send();
  const otherProjects = ['B', 'C'].map(name => { const project = path.join(f.dir, name); fs.mkdirSync(project); return project; });
  const sessions = otherProjects.map((project, i) => {
    f.relay.createProject({ path: project, label: 'SYNTHETIC_PRIORITY_PROJECT_' + i });
    return f.relay.createSession({ project, engine: 'codex', title: 'PRIORITY_' + i });
  });
  const ids = [];
  for (let i = 0; i < sessions.length; i++) {
    await f.page.goto(new URL('/#/task/' + sessions[i].id, f.page.url()).href);
    await f.page.reload();
    await f.page.waitForFunction(id => window.MH && MH.model?.ready && !!MH.model.session(id), sessions[i].id);
    // These fixture sessions were created after the first bootstrap. Wait for
    // that catalog before opening the route, so stale preview redirects cannot
    // turn a queue interaction into the home page's new-session action.
    await f.page.goto(new URL('/#/task/' + sessions[i].id, f.page.url()).href);
    await f.page.locator('textarea.cmp-input').waitFor();
    ids.push(await queueText(f, 'PRIORITY_MESSAGE_' + i, sessions[i].id));
  }
  const response = f.page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/' + ids[1] + '/prioritize'));
  await f.page.evaluate(id => MH.model.prioritizeQueued(id, { moveToTop: false }), ids[1]);
  assert.equal((await response).status(), 200);
  assert.equal(f.relay.getTask(ids[1]).priority > 0, true);
  assert.equal(blocker.interrupts, 0); assert.equal(f.adapters.length, 1);
  await f.page.reload(); await openQueuePanel(f.page, ids[1]); await queuedRow(f, ids[1]).waitFor();
  assert.doesNotMatch(await queuedRow(f, ids[1]).getAttribute('data-tip'), /全局第\s*\d/);
  blocker.end('completed');
  await until(() => f.relay.getTask(ids[1]).status === 'running');
  assert.equal(f.relay.getTask(ids[0]).status, 'queued');
  assert.equal(f.relay.getJob(sessions[1].id)?.taskId, ids[1]);
  assert.equal(blocker.interrupts, 0);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('queued attachments display thumbnails and file chips, preview full image on click, and steer cleanly into live turn', options, async t => {
  const f = await fixture(t), adapter = await f.send();
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK9sAAAAASUVORK5CYII=', 'base64');
  const imgMeta = f.relay.files.add({ sessionId: f.session.id, name: 'timer-ui.png', mime: 'image/png', data: png });
  const txtMeta = f.relay.files.add({ sessionId: f.session.id, name: 'cron-spec.md', mime: 'text/markdown', data: Buffer.from('# Cron spec') });
  const liveSession = f.relay.getSession(f.session.id);
  const queued = f.relay.enqueueTask({ sessionId: f.session.id, text: '两个定时任务功能', attachments: [imgMeta.id, txtMeta.id], executionMode: liveSession.executionMode });

  const row = queuedRow(f, queued.id);
  await openQueuePanel(f.page, queued.id);
  await row.waitFor();
  await row.locator('.cmp-q-att.is-image').filter({ hasText: 'timer-ui.png' }).waitFor();
  await row.locator('.cmp-q-att').filter({ hasText: 'cron-spec.md' }).waitFor();
  // Clicking queued image thumbnail opens full-size preview modal
  await row.locator('[data-cmp="queue-preview-image"]').click();
  const modal = f.page.locator('.modal.cmp-image-modal');
  await modal.waitFor();
  assert.match(await modal.locator('img.cmp-image-full').getAttribute('src'), new RegExp('/api/files/' + imgMeta.id));
  await f.page.keyboard.press('Escape');
  await modal.waitFor({ state: 'detached' });

  // 引导 button is enabled on Codex even with image + text attachments and forwards them to live turn
  await row.locator('[data-cmp="queue-more"]').click();
  const guideBtn = f.page.getByRole('menuitem', { name: /引导/ });
  await guideBtn.waitFor();
  assert.equal(await guideBtn.isDisabled(), false);
  await guideBtn.click();
  await until(() => adapter.steers.length === 1);
  assert.equal(adapter.steers[0].input.some(part => part.type === 'localImage' && part.path === f.relay.files.absPath(imgMeta.id)), true);
  assert.equal(adapter.steers[0].input.some(part => part.type === 'text' && part.text.includes('cron-spec.md')), true);
  adapter.acceptSteer();
  await until(() => f.relay.getTask(queued.id).status === 'cancelled');
  const steeredMsg = f.relay.getSession(f.session.id).messages.find(m => m.steer && m.text === '两个定时任务功能');
  assert.ok(steeredMsg);
  assert.deepEqual(steeredMsg.attachments.map(a => a.name), ['timer-ui.png', 'cron-spec.md']);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('explicit user confirmation of undelivered guidance restores normal queue dispatch without another steer', options, async t => {
  const f = await fixture(t), adapter = await f.send();
  const id = await queueText(f, 'GUIDE_CONFIRMED_UNDELIVERED');
  await queueMenuAction(f, id, '引导');
  await until(() => adapter.steers.length === 1);
  adapter.rejectSteer(Object.assign(Error('SYNTHETIC_RPC_TIMEOUT'), { code: 'REQUEST_TIMEOUT' }));
  await until(() => f.relay.getTask(id).steerDelivery?.state === 'unknown');
  await f.page.reload(); await queuedRow(f, id).waitFor();
  await queuedRow(f, id).locator('[data-cmp="queue-check"]').click();
  const dialog = f.page.locator('[role="dialog"]').filter({ hasText: '核对引导结果' });
  await dialog.waitFor();
  await dialog.locator('input[name="steer-resolution"][value="not-delivered"]').check();
  assert.equal(await dialog.locator('[data-steer-resolve]').isDisabled(), true);
  await dialog.locator('[data-steer-confirmed]').check();
  const response = f.page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/' + id + '/steer/resolve'));
  await dialog.locator('[data-steer-resolve]').click();
  const resolution = await response;
  assert.equal(resolution.status(), 200);
  assert.equal(resolution.request().postDataJSON().resolution, 'not-delivered');
  assert.equal(f.relay.getTask(id).status, 'queued');
  assert.equal(f.relay.getTask(id).steerDelivery.state, 'rejected');
  assert.equal(adapter.turnStarts, 1);
  adapter.end('completed');
  await until(() => f.relay.getTask(id).status === 'running');
  await until(() => adapter.turnStarts === 2);
  assert.equal(adapter.steers.length, 1);
  assert.equal(adapter.interrupts, 0);
  await f.page.reload();
  await f.page.waitForFunction(taskId => MH.model.task(taskId)?.status === 'running', id);
  assert.equal(await queuedRow(f, id).count(), 0);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('missing or mismatched native steer ACK keeps delivery unknown and never consumes the queue', options, async t => {
  for (const [label, reply] of [['missing turnId', {}], ['wrong turnId', { turnId: 'unrelated-native-turn' }]]) {
    await t.test(label, async subtest => {
      const f = await fixture(subtest), adapter = await f.send();
      const id = await queueText(f, 'GUIDE_INVALID_ACK');
      await queueMenuAction(f, id, '引导');
      await until(() => adapter.steers.length === 1);
      adapter.acceptSteer(reply);
      await until(() => f.relay.getTask(id).steerDelivery?.state === 'unknown');
      assert.equal(f.relay.getTask(id).status, 'queued');
      assert.equal(f.relay.getSession(f.session.id).messages.filter(m => m.steer && m.text === 'GUIDE_INVALID_ACK').length, 0);
      await f.page.reload(); await queuedRow(f, id).waitFor();
      assert.match(await queuedRow(f, id).innerText(), /待核对|未确认|结果未知/);
      assert.equal(await queuedRow(f, id).locator('[data-cmp="queue-guide"], [data-cmp="queue-cancel"], [data-cmp="queue-more"]').count(), 0);
      adapter.end('completed');
      await until(() => !f.relay.getSession(f.session.id).busy);
      assert.equal(f.relay.getTask(id).status, 'queued');
      assert.equal(adapter.turnStarts, 1);
      assert.equal(adapter.steers.length, 1);
      assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
    });
  }
});

test('plain Enter steers the live turn, toggles a single send/stop button, and explicit preemption runs the chosen queued item first', options, async t => {
  const f = await fixture(t), adapter = await f.send();
  const input = f.page.locator('textarea.cmp-input');
  // While running and empty: only Stop button
  await f.page.locator('.cmp-submit-slot [data-cmp="stop"]').waitFor();
  assert.equal(await f.page.locator('.cmp-submit-slot [data-cmp="stop"]').count(), 1);
  assert.equal(await f.page.locator('.cmp-submit-slot [data-cmp="send"]').count(), 0);
  // While typing during a run: switches to only Send button (never two buttons side by side)
  await input.fill('PLAIN_ENTER_FIRST');
  assert.equal(await f.page.locator('.cmp-submit-slot [data-cmp="send"]').count(), 1);
  assert.equal(await f.page.locator('.cmp-submit-slot [data-cmp="stop"]').count(), 0);
  await input.press('Enter');
  await until(() => adapter.steers.length === 1);
  assert.equal(adapter.steers[0].expectedTurnId, adapter.turn.id);
  assert.equal(adapter.steers[0].input.some(part => part.type === 'text' && part.text === 'PLAIN_ENTER_FIRST'), true);
  adapter.acceptSteer();
  await until(() => f.relay.getSession(f.session.id).messages.some(m => m.steer && m.text === 'PLAIN_ENTER_FIRST'));
  assert.equal(Object.values(f.relay.store.state.tasks).length, 1);
  assert.equal(adapter.interrupts, 0);
  // After sending clears the box while still running: switches back to only Stop button
  await f.page.waitForFunction(() => document.querySelector('.cmp-submit-slot [data-cmp="stop"]') && !document.querySelector('.cmp-submit-slot [data-cmp="send"]'));
  const firstId = await queueText(f, 'PREEMPT_FIRST');
  const secondId = await queueText(f, 'PREEMPT_SECOND');
  await queueMenuAction(f, secondId, '插队');
  await until(() => adapter.interrupts === 1);
  adapter.end('interrupted');
  await until(() => f.relay.getTask(secondId).status === 'running' && adapter.turnStarts === 2);
  assert.equal(f.relay.getTask(firstId).status, 'queued');
  assert.equal(adapter.turnStarts, 2);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});
