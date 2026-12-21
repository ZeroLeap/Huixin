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

async function fixture(t, settings = {}, { group = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-deep-delivery-'));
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
            adapter.turn = { id, threadId: p.threadId, text: p.text, resolve };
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
  const space = group ? relay.createSpace({ name: '合成测试组', mode: 'free', folders: [project],
    members: ['甲', '乙'].map(name => ({ name, engine: 'codex', model: 'gpt-5', executionMode: 'project' })) }).space : null;
  const session = relay.createSession({ project, engine: 'codex', title: 'SYNTHETIC_DEEP_DELIVERY',
    ...(space ? { spaceId: space.id, memberId: space.members[0].id, groupTargetMode: 'single' } : {}) });
  const server = createAppServer({ relay, publicDir: path.join(__dirname, '../v05'), port: 0 });

  const actualRequest = server.listeners('request')[0];
  server.removeListener('request', actualRequest);
  server.on('request', async (req, res) => {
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
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(resolved).startsWith('mh-deep-delivery-'));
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
    if (method === 'GET' && /^\/api\/(state|health|settings|spaces|capabilities|sessions(?:\/[^/]+(?:\/events)?)?|tasks|workflows|prompts|events)$/.test(url.pathname)) return route.continue();
    if (method === 'POST' && url.pathname.endsWith('/tasks') && faults.dropTaskOnce) {
      faults.dropTaskOnce = false;
      return route.fetch({ maxRetries: 0 }).then(async response => {
        accepted.push({ status: response.status(), body: await response.json(), request: request.postDataJSON() });
        return route.abort('connectionreset');
      });
    }
    if (method !== 'GET' && /^\/api\/(settings|sessions\/[^/]+(?:\/(tasks|stop|queue|steer(?:\/resolve)?))?|tasks\/[^/]+\/(cancel|queued|prioritize|steer(?:\/resolve)?))$/.test(url.pathname)) {
      writes.push(method + ' ' + url.pathname); return route.continue();
    }
    blocked.push(method + ' ' + url.pathname);
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not available in isolated acceptance"}' });
  });
  const page = await context.newPage(); page.setDefaultTimeout(6000);
  if (space) await page.addInitScript(id => localStorage.setItem('mh-v05-prefs', JSON.stringify({ space: id })), space.id);
  page.on('pageerror', err => pageErrors.push(err.message));
  page.on('response', async response => {
    const url = new URL(response.url());
    if (url.origin === origin && /^\/js\/(model|composer|agent-view|view-thread|panel|overview|spaces|shell)\.js$/.test(url.pathname)) {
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
  return { relay, session, space, page, send, open, writes, pageErrors, external, dir, adapters, blocked, faults, accepted, origin, context };
}

async function queueText(f, text) {
  // An already queued task can come from an older client. Its advanced actions
  // remain available even though the composer now sends normal Enter to the active turn.
  const result = await fetch(f.origin + '/api/sessions/' + f.session.id + '/tasks', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: f.origin },
    body: JSON.stringify({ text, engine: 'codex' }),
  });
  assert.equal(result.status, 202);
  await require('./open-queue-panel.cjs')(f.page, (await result.json()).task.id);
  const row = f.page.locator('.cmp-queue-item[data-queue-task]').filter({ hasText: text });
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

for (const group of [false, true]) test((group ? 'group' : 'individual') + ' Enter shows a follow-up in the open transcript before native acknowledgement and delivers it once to the same active turn', options, async t => {
  const f = await fixture(t, { maxConcurrentTasks: 4, maxConcurrentPerEngine: 4 }, { group });
  const input = f.page.locator('textarea.cmp-input');
  async function selectMember(index) {
    const member = f.space.members[index];
    await f.page.locator('.ws-presence.is-thread [data-id="' + member.id + '"]').click();
    await f.page.waitForFunction(id => document.querySelector('.ws-presence.is-thread [data-id="' + id + '"]')?.classList.contains('is-active'), member.id);
  }
  if (group) await selectMember(0);
  const adapter = await f.send();
  const originalTurnId = adapter.turn.id;
  await f.page.waitForFunction(({ sessionId, turnId }) =>
    MH.model.session(sessionId)?.messages?.some(m => m.role === 'agent' && m.turnId === turnId), { sessionId: f.session.id, turnId: originalTurnId });
  const paragraphs = Array.from({ length: 28 }, (_, i) => '检查进度 ' + (i + 1)).join('\n\n');
  adapter.emit('item/agentMessage/delta', { itemId: 'working-note', delta: paragraphs });
  await f.page.locator('.th-list .am').filter({ hasText: '检查进度 28' }).waitFor();
  const followUp = '继续';
  assert.doesNotMatch(await input.getAttribute('placeholder') || '', /引导|插队|排队|发送队列/);
  // Hold the native receipt. A transient queue item or an input value cannot
  // satisfy the check: the user should see their actual chat bubble.
  await input.fill(followUp);
  await input.press('Enter');
  const visibleFollowUp = f.page.locator('.th-list .um-bubble').filter({ hasText: /^继续$/ });
  try {
    await visibleFollowUp.waitFor();
    await f.page.waitForFunction(text => {
      const bubble = Array.from(document.querySelectorAll('.th-list .um-bubble')).find(el => el.textContent === text);
      if (!bubble) return false;
      const bounds = bubble.getBoundingClientRect(), viewport = bubble.closest('.th-scroll').getBoundingClientRect();
      return bounds.height > 0 && bounds.top >= viewport.top && bounds.bottom <= viewport.bottom + 1;
    }, followUp);
    await until(() => adapter.pendingSteer);
  }
  catch (error) {
    t.diagnostic(JSON.stringify({ turn: originalTurnId, steers: adapter.steers.length, writes: f.writes,
      queue: await f.page.locator('.cmp-queue-item').allTextContents(), thread: await f.page.locator('.th-list .um-bubble').allTextContents(),
      composerErrors: await f.page.locator('.cmp-error').allTextContents(),
      selected: await f.page.locator('.th-composer [data-cmp="target"]').textContent(),
      jobSummaries: Object.values(f.relay.store.state.tasks).map(task => [task.sessionId, task.memberId, task.status]) }));
    throw error;
  }
  assert.equal(await visibleFollowUp.count(), 1);
  assert.equal(await f.page.locator('[data-cmp-queue]:not([hidden])').count(), 0);
  assert.equal(await f.page.getByText('引导正在提交，等待受理回执', { exact: true }).count(), 0);
  assert.equal(adapter.steers.length, 1);
  assert.deepEqual(adapter.steers[0].input.filter(item => item.type === 'text').map(item => item.text), [followUp]);
  assert.equal(adapter.pendingSteer.expectedTurnId, originalTurnId);
  assert.equal(adapter.interrupts, 0);
  adapter.acceptSteer();
  const parentMessages = () => f.relay.getSession(f.session.id).messages.filter(m => m.role === 'user' && m.text === followUp);
  await until(() => parentMessages().length === 1);
  await f.page.reload();
  await visibleFollowUp.waitFor();
  assert.equal(await visibleFollowUp.count(), 1);
  assert.equal(adapter.turn?.id, originalTurnId);
  assert.equal(adapter.turnStarts, 1);
  assert.equal(adapter.steers.length, 1);
  if (group) {
    await selectMember(1);
    await input.fill('请乙检查');
    await input.press('Enter');
    await until(() => f.adapters[1]?.turn);
    const next = Object.values(f.relay.store.state.tasks).filter(task => task.input?.text === '请乙检查');
    assert.equal(next.length, 1);
    assert.equal(next[0].memberId, f.space.members[1].id);
    assert.equal(adapter.steers.length, 1);
    assert.equal(adapter.turn?.id, originalTurnId);
    assert.equal(adapter.interrupts, 0);
  }
  assert.deepEqual(f.pageErrors, []);
  assert.deepEqual(f.external, []);
});

test('ordinary Enter automatically continues after a confirmed unsupported turn, but a lost native receipt creates no second task', options, async t => {
  const f = await fixture(t);
  const adapter = await f.send(), input = f.page.locator('textarea.cmp-input');
  async function supplement(text) {
    await f.page.waitForFunction(({ id, turnId }) =>
      MH.model.lastAgent(MH.model.session(id))?.turnId === turnId, { id: f.session.id, turnId: adapter.turn.id });
    await input.fill(text);
    await input.press('Enter');
    await until(() => adapter.pendingSteer);
  }
  const later = '继续处理剩下的文件';
  await supplement(later);
  adapter.rejectSteer(Object.assign(Error('SYNTHETIC_LIVE_INPUT_UNSUPPORTED'), { fallback: 'queue', delivered: false }));
  const matchingTasks = text => Object.values(f.relay.store.state.tasks).filter(task => task.input.text === text);
  await until(() => matchingTasks(later).length > 0);
  const waiting = f.page.locator('.th-list .um-bubble').filter({ hasText: later });
  await waiting.waitFor();
  assert.equal(await waiting.count(), 1);
  assert.equal(matchingTasks(later).length, 1);
  assert.equal(adapter.interrupts, 0);
  adapter.end();
  await until(() => adapter.turnStarts === 2);
  assert.ok(adapter.turn.text.includes(later));
  const uncertain = '核对这一项';
  await supplement(uncertain);
  adapter.rejectSteer(Object.assign(Error('SYNTHETIC_RECEIPT_LOST'), { code: 'REQUEST_TIMEOUT' }));
  await until(() => f.relay.getSession(f.session.id).steerDelivery?.state === 'unknown');
  adapter.end();
  await until(() => !f.relay.getSession(f.session.id).busy);
  await f.page.reload();
  await input.waitFor();
  assert.equal(matchingTasks(uncertain).length, 0);
  assert.equal(adapter.steers.length, 2);
  assert.equal(adapter.turnStarts, 2);
  assert.equal(adapter.interrupts, 0);
  assert.deepEqual(f.pageErrors, []);
});

test('J01 continuous UI controls separate successful guidance, accepted guidance with lost ACK, and a lost ordinary 202', options, async t => {
  const f = await fixture(t), adapter = await f.send();
  const requests = [];
  f.page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/tasks')) requests.push(request.postDataJSON());
  });
  const success = await queueText(f, 'DEEP_GUIDANCE_SUCCESS');
  await queueMenuAction(f, success, '引导');
  await queuedRow(f, success).locator('.cmp-q-busy').filter({ hasText: '正在提交引导' }).waitFor();
  assert.equal(await queuedRow(f, success).locator('[data-cmp="queue-guide"], [data-cmp="queue-preempt"]').count(), 0);
  await until(() => adapter.steers.length === 1);
  const originalTurnId = adapter.pendingSteer.expectedTurnId;
  adapter.acceptSteer({ turnId: originalTurnId });
  await until(() => f.relay.getTask(success).status === 'cancelled');
  await f.page.reload(); await f.page.locator('textarea.cmp-input').waitFor();
  assert.equal(await queuedRow(f, success).count(), 0);
  adapter.end('completed'); await until(() => !f.relay.getSession(f.session.id).busy);
  assert.equal(adapter.turnStarts, 1, 'ACK consumes the queued message without dispatching another turn');

  await f.send();
  const unknown = await queueText(f, 'DEEP_NATIVE_ACCEPTED_ACK_LOST');
  await queueMenuAction(f, unknown, '引导');
  await until(() => adapter.steers.length === 2);
  // The native-side receipt has already been recorded in adapter.steers. Only
  // the response is lost; it must not be treated as proof of non-delivery.
  adapter.rejectSteer(Object.assign(Error('SYNTHETIC_ACCEPTED_THEN_ACK_LOST'), { code: 'REQUEST_TIMEOUT' }));
  await until(() => f.relay.getTask(unknown).steerDelivery?.state === 'unknown');
  const requestId = f.relay.getTask(unknown).steerDelivery.requestId;
  await f.page.reload(); await queuedRow(f, unknown).waitFor();
  assert.match(await queuedRow(f, unknown).innerText(), /待核对|未确认|结果未知/);
  assert.equal(await queuedRow(f, unknown).locator('[data-cmp="queue-guide"], [data-cmp="queue-more"], [data-cmp="queue-cancel"]').count(), 0);
  adapter.end('completed'); await until(() => !f.relay.getSession(f.session.id).busy);
  await f.page.reload(); await queuedRow(f, unknown).waitFor();
  assert.equal(adapter.turnStarts, 2, 'the same accepted instruction is never dispatched as a queued turn');
  assert.equal(f.relay.getTask(unknown).status, 'queued');
  assert.equal(f.relay.jobs.size, 0);
  await queuedRow(f, unknown).locator('[data-cmp="queue-check"]').click();
  const dialog = f.page.locator('[role="dialog"]').filter({ hasText: '核对引导结果' });
  await dialog.waitFor();
  assert.equal(await dialog.locator('[data-steer-resolve]').isDisabled(), true);
  await dialog.locator('input[name="steer-resolution"][value="accepted"]').check();
  await dialog.locator('[data-steer-confirmed]').check();
  const resolveResponse = f.page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/' + unknown + '/steer/resolve'));
  await dialog.locator('[data-steer-resolve]').click();
  const resolved = await resolveResponse;
  assert.equal(resolved.status(), 200);
  assert.deepEqual(resolved.request().postDataJSON(), { requestId, resolution: 'accepted', confirmedByUser: true });
  await until(() => f.relay.getTask(unknown).status === 'cancelled');
  assert.equal(adapter.steers.length, 2);

  const ordinary = 'DEEP_ORDINARY_ACCEPTED_202_LOST';
  f.faults.dropTaskOnce = true;
  await f.page.locator('textarea.cmp-input').fill(ordinary); await f.page.locator('textarea.cmp-input').press('Enter');
  await until(() => f.accepted.length === 1);
  assert.equal(f.accepted[0].status, 202, 'the real HTTP handler accepted before the response was dropped');
  await until(() => adapter.turnStarts === 3);
  await f.page.reload(); await f.page.locator('textarea.cmp-input').waitFor();
  const input = f.page.locator('textarea.cmp-input');
  await input.fill(ordinary);
  const [retryRequest] = await Promise.all([
    f.page.waitForRequest(request => request.method() === 'POST' && /\/(tasks|steer)$/.test(new URL(request.url()).pathname)),
    input.press('Enter'),
  ]);
  assert.ok(new URL(retryRequest.url()).pathname.endsWith('/tasks'), 'an unconfirmed task retry must keep its original send operation, got ' + new URL(retryRequest.url()).pathname);
  assert.equal((await retryRequest.response()).status(), 202);
  const ordinaryTasks = Object.values(f.relay.store.state.tasks).filter(task => task.input.text === ordinary);
  assert.equal(ordinaryTasks.length, 1);
  const retryRequests = requests.filter(request => request.text === ordinary);
  assert.equal(retryRequests.length, 2);
  assert.equal(retryRequests[0].clientRequestId, retryRequests[1].clientRequestId);
  assert.ok(retryRequests[0].clientRequestId);
  assert.equal(adapter.turnStarts, 3, 'response loss plus explicit retry does not dispatch twice');
  adapter.end('completed'); await until(() => !f.relay.getSession(f.session.id).busy);
  await f.page.reload(); await f.page.locator('textarea.cmp-input').waitFor();
  assert.equal(adapter.turnStarts, 3); assert.equal(adapter.steers.length, 2);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

