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

function acpAdapter(factory, adapters) {
  const adapter = { turn: null, turnStarts: 0, interrupts: 0, steers: [], canSteer: true, nativeId: 'synthetic-acp-' + adapters.length,
    async start() {}, async initialize() {}, pickAuthMethod() { return null; },
    async sessionNew() { return { sessionId: adapter.nativeId }; },
    async sessionLoad(p) { adapter.nativeId = p.sessionId; return { sessionId: p.sessionId }; },
    async sessionSetMode() {}, async sessionSetModel() {}, async sessionSetConfigOption() {},
    sessionPrompt(p) {
      const id = 'synthetic-acp-turn-' + (++adapter.turnStarts);
      return new Promise((resolve, reject) => {
        adapter.turn = { id, resolve, reject, text: '', request: p };
        factory.onEvent({ type: 'notification', method: 'session/update', params: { sessionId: adapter.nativeId,
          update: { sessionUpdate: 'turn_started', turnId: id } } });
      });
    },
    update(update) { factory.onEvent({ type: 'notification', method: 'session/update', params: { sessionId: adapter.nativeId, update } }); },
    chunk(text) { adapter.turn.text += text; adapter.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }); },
    tool(status, text) { adapter.update({ sessionUpdate: status === 'pending' ? 'tool_call' : 'tool_call_update',
      toolCallId: 'synthetic-command', title: 'Synthetic command', kind: 'execute', status,
      content: [{ type: 'content', content: { type: 'text', text } }] }); },
    permission() { return factory.onPermission({ id: 'synthetic-permission-' + adapter.nativeId,
      method: 'session/request_permission', params: { sessionId: adapter.nativeId, turnId: adapter.turn.id,
        toolCall: { toolCallId: 'synthetic-edit', title: 'Synthetic approval', kind: 'edit', status: 'pending', locations: [{ path: path.join(factory.cwd, 'report.md') }] },
        options: [{ optionId: 'once', name: '允许一次', kind: 'allow_once' }, { optionId: 'reject', name: '拒绝', kind: 'reject_once' }] } }); },
    async turnSteer(p) { adapter.steers.push(p); return { turnId: p.expectedTurnId }; },
    end(status = 'completed') { if (!adapter.turn) return; const turn = adapter.turn; adapter.turn = null;
      turn.resolve({ stopReason: status === 'completed' ? 'end_turn' : 'cancelled', status, text: turn.text, executionEnded: true }); },
    fail() { const turn = adapter.turn; adapter.turn = null; turn.reject(Error('SYNTHETIC_TRANSPORT_FAILURE E_DEEP_731')); },
    async sessionCancel() { adapter.interrupts++; adapter.end('interrupted'); },
    ack() {}, async close() { adapter.end('interrupted'); return { cleanupVerified: true }; },
  };
  adapters.push(adapter); return adapter;
}

async function fixture(t, settings = {}, config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-deep-workflow-'));
  const project = path.join(dir, 'project'); fs.mkdirSync(project);
  const adapters = [], pageErrors = [], external = [], writes = [], blocked = [], faults = {}, accepted = [];
  const browserAssetHashes = {};
  let credentialReads = 0;
  const rows = [{ id: 'grok', name: 'Grok', found: true, protocol: 'acp', versionText: 'synthetic' }, { id: 'codex', name: 'Codex', found: true, versionText: 'synthetic', canSteer: true }];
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
    createGrok(factory) { return acpAdapter(factory, adapters); },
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
        chunk(text) { adapter.turn.text = (adapter.turn.text || '') + text;
          adapter.emit('item/agentMessage/delta', { itemId: 'synthetic-a-answer', delta: text }); },
        permission() { return factory.onApproval({ id: 'synthetic-codex-approval', method: 'item/commandExecution/requestApproval',
          decisions: ['allow_once', 'reject'], params: { threadId: adapter.turn.threadId, turnId: adapter.turn.id,
            itemId: 'synthetic-command-approval', command: 'synthetic no-op', cwd: factory.cwd } }); },
        diagnostic(httpStatus) { adapter.emit('error', { normalized: { errorInfo: {
          category: 'rate_limit', httpStatus, retryable: true, attempts: 2, executionEnded: null,
        } } }); },
        end(status = 'completed', extra = {}) {
          if (!adapter.turn) return;
          const turn = adapter.turn;
          adapter.emit('turn/completed', { turn: { id: turn.id, status } });
          adapter.turn = null;
          turn.resolve({ status, text: turn.text || 'RECEIVED_OUTPUT', turnId: turn.id,
            completed: { id: turn.id, status }, executionEnded: true, ...extra });
        },
      };
      adapters.push(adapter); return adapter;
    },
  });
  relay.store.state.settings.autoCollectArtifacts = true;
  relay.patchSettings(settings);
  relay.createProject({ path: project, label: 'SYNTHETIC_PROJECT' });
  const session = relay.createSession({ project, engine: 'codex', title: 'SYNTHETIC_DEEP_A' });
  if (config.legacy) {
    relay.getSession(session.id).messages.push({ id: 'synthetic-legacy-message', role: 'agent', engine: 'grok', status: 'failed',
      text: 'LEGACY_PARTIAL_ANSWER', createdAt: new Date().toISOString(), execution: { items: [{ id: 'synthetic-legacy-execute',
        type: 'execute', title: 'Synthetic legacy command', status: 'failed', texts: ['LEGACY_PERSISTED_E_DEEP_731'], output: '' }] } });
    relay.saveNow();
  }
  const second = relay.createSession({ project, engine: 'grok', title: 'SYNTHETIC_DEEP_B_SHARED' });
  const otherProject = path.join(dir, 'other-project'); fs.mkdirSync(otherProject);
  relay.createProject({ path: otherProject, label: 'SYNTHETIC_OTHER' });
  const third = relay.createSession({ project: otherProject, engine: 'grok', title: 'SYNTHETIC_DEEP_C_OTHER' });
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
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(resolved).startsWith('mh-deep-workflow-'));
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
    if (method === 'GET' && /^\/api\/(state|health|settings|sessions(?:\/[^/]+(?:\/(events|file|artifacts|project-tree))?)?|tasks|workflows|prompts|events|artifacts\/[^/]+(?:\/content)?)$/.test(url.pathname)) return route.continue();
    if (method === 'POST' && url.pathname.endsWith('/tasks') && faults.dropTaskOnce) {
      faults.dropTaskOnce = false;
      return route.fetch({ maxRetries: 0 }).then(async response => {
        accepted.push({ status: response.status(), body: await response.json(), request: request.postDataJSON() });
        return route.abort('connectionreset');
      });
    }
    if (method !== 'GET' && /^\/api\/(settings|sessions\/[^/]+(?:\/(tasks|stop|queue|execution-ended|approvals\/[^/]+|steer(?:\/resolve)?))?|tasks\/[^/]+\/(cancel|recall|queued|prioritize|preempt|steer(?:\/resolve)?))$/.test(url.pathname)) {
      writes.push(method + ' ' + url.pathname); return route.continue();
    }
    blocked.push(method + ' ' + url.pathname);
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not available in isolated acceptance"}' });
  });
  const page = await context.newPage(); page.setDefaultTimeout(6000);
  page.on('pageerror', err => pageErrors.push(err.message));
  page.on('response', async response => {
    const url = new URL(response.url());
    if (url.origin === origin && /^\/js\/(model|composer|agent-view|view-thread|panel|overview|spaces|shell)\.js$/.test(url.pathname)) {
      try { browserAssetHashes[url.pathname] = crypto.createHash('sha256').update(await response.body()).digest('hex'); } catch (_) { /* navigation may cancel an unused asset; no hash is claimed */ }
    }
  });
  async function open(sid = session.id) {
    await page.goto(origin + '/#/task/' + encodeURIComponent(sid));
    await page.waitForFunction(id => window.MH && MH.model && MH.model.ready && !!MH.model.session(id), sid);
  }
  await open();
  async function send(text = 'SYNTHETIC_INPUT', sid = session.id) {
    const input = page.locator('textarea.cmp-input'); await input.fill(text); await input.press('Enter');
    try { await until(() => relay.getJob(sid)?.adapter?.turn); }
    catch (error) { throw Error(error.message + '; composer=' + JSON.stringify(await page.locator('.cmp-error').allInnerTexts()) + '; tasks=' + JSON.stringify(Object.values(relay.store.state.tasks).map(x => [x.status, x.error]))); }
    await page.waitForFunction(() => document.querySelector('textarea.cmp-input')?.value === '');
    return relay.getJob(sid).adapter;
  }
  return { relay, session, second, third, project, page, send, open, writes, pageErrors, external, dir, adapters, blocked, faults, accepted, origin, context };
}

async function queueText(f, text, sessionId = f.session.id) {
  // Seed an actual waiting task independently of the composer's live-turn delivery.
  const { task } = await f.page.evaluate(({ sessionId, text }) =>
    MH.api.post('/api/sessions/' + encodeURIComponent(sessionId) + '/tasks', { text }), { sessionId, text });
  assert.equal(task.status, 'queued');
  await require('./open-queue-panel.cjs')(f.page, task.id);
  await queuedRow(f, task.id).waitFor();
  return task.id;
}
const queuedRow = (f, id) => f.page.locator('.cmp-queue-item[data-queue-task="' + id + '"]');
async function queueMenuAction(f, id, name) {
  await queuedRow(f, id).locator('[data-cmp="queue-more"]').click();
  await f.page.locator('.menu:not(.is-leaving) .menu-item').filter({ hasText: name }).click();
}

const options = { timeout: 60000, skip: !fs.existsSync(CHROME) && 'Chrome not found; set MH_CHROME_PATH' };

async function visibleDiagnostic(f, marker) {
  const processHead = f.page.locator('.am-process-head').last(); await processHead.waitFor();
  if (await processHead.getAttribute('aria-expanded') !== 'true') await processHead.click();
  const detail = f.page.locator('.am-process .pr-head[data-action="th-toggle"]').last();
  await detail.waitFor();
  if (await detail.getAttribute('aria-expanded') !== 'true') await detail.click();
  await f.page.locator('.am-process .pr-out').filter({ hasText: marker }).waitFor();
  assert.equal(await f.page.locator('.am-process .pr-out.is-empty').count(), 0);
}

test('J03 three conversations retain approval, edited queue, file ownership, ACP failure details and recovery across real navigation and reload', options, async t => {
  const f = await fixture(t, { maxConcurrentTasks: 4, maxConcurrentPerEngine: 4, executionMode: 'project' });
  fs.writeFileSync(path.join(f.project, 'report.md'), 'INITIAL_REPORT');
  const a = await f.send('DEEP_A_START'); a.chunk('A is working. ');
  await f.open(f.second.id);
  const b = await f.send('DEEP_B_START', f.second.id);
  const bTask = Object.values(f.relay.store.state.tasks).find(task => task.sessionId === f.second.id);
  assert.equal(bTask.status, 'running'); assert.equal(bTask.queueReason, null);
  await f.open(f.third.id); const c = await f.send('DEEP_C_START', f.third.id);
  assert.equal(f.relay.runningTasks().length, 3);
  await f.open();
  let approvalResult;
  const approval = a.permission().then(result => { approvalResult = result; });
  await f.page.locator('[data-action="th-approve"][data-decision="allow_once"]').waitFor();
  const initialQueued = await queueText(f, 'DEEP_A_QUEUED_ORIGINAL');
  const recalled = f.page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/recall'));
  await queueMenuAction(f, initialQueued, '撤回到输入框');
  assert.equal((await recalled).status(), 200);
  await f.page.waitForFunction(() => document.querySelector('textarea.cmp-input')?.value === 'DEEP_A_QUEUED_ORIGINAL');
  const edit = f.page.locator('textarea.cmp-input');
  await edit.fill('DEEP_A_EDITED');
  const enqueued = f.page.waitForResponse(r => r.request().method() === 'POST' &&
    new URL(r.url()).pathname === '/api/sessions/' + f.session.id + '/tasks');
  await edit.press('Enter');
  await until(() => !!a.pendingSteer);
  a.rejectSteer(Object.assign(Error('Synthetic adapter deferred input during approval'), { fallback: 'queue', delivered: false }));
  const enqueueReceipt = await enqueued;
  assert.equal(enqueueReceipt.status(), 202);
  const queued = (await enqueueReceipt.json()).task.id;
  assert.equal(f.relay.getTask(queued).input.text, 'DEEP_A_EDITED');
  await require('./open-queue-panel.cjs')(f.page, queued);
  await queuedRow(f, queued).waitFor();
  const secondPage = await f.context.newPage();
  await secondPage.goto(f.origin + '/#/task/' + f.second.id);
  await secondPage.locator('textarea.cmp-input').waitFor();
  await secondPage.close();
  await f.page.locator('[data-action="th-approve"][data-decision="allow_once"]').click();
  await approval; assert.ok(approvalResult);
  await f.page.waitForFunction(id => MH.model.sessionStatus(MH.model.session(id)).key === 'running', f.session.id);
  await queueMenuAction(f, queued, '引导');
  await until(() => a.steers.length === 2); a.acceptSteer();
  await until(() => f.relay.getTask(queued).status === 'cancelled');
  fs.writeFileSync(path.join(f.project, 'report.md'), 'A_DELIVERED_REPORT');
  a.chunk('\n[A report](report.md)\n`report.md`\n'); a.end('completed');
  await until(() => f.relay.getJob(f.second.id)?.adapter?.turn);
  await f.page.locator('.am-text [data-action="th-open-file"][data-path="report.md"]').first().click();
  await f.page.locator('.pn-tree-preview').filter({ hasText: 'A_DELIVERED_REPORT' }).waitFor();
  await f.open(f.second.id); b.tool('pending', 'starting'); b.tool('failed', 'SYNTHETIC_ACP_FAILURE_DETAIL E_DEEP_731');
  b.chunk('B partial answer.');
  fs.writeFileSync(path.join(f.project, 'report.md'), 'B_UPDATED_REPORT_AFTER_FAILURE'); b.fail();
  await until(() => f.relay.getSession(f.second.id).messages.some(message => message.status === 'failed'));
  const failedMessage = f.relay.getSession(f.second.id).messages.find(message => message.status === 'failed');
  const failedTool = failedMessage.execution.items.find(item => item.toolCallId === 'synthetic-command' || item.id === 'synthetic-command');
  assert.ok(failedTool);
  if (failedTool.texts !== undefined) assert.deepEqual(failedTool.texts, ['SYNTHETIC_ACP_FAILURE_DETAIL E_DEEP_731']);
  assert.equal(failedTool.output, 'SYNTHETIC_ACP_FAILURE_DETAIL E_DEEP_731');
  await visibleDiagnostic(f, 'SYNTHETIC_ACP_FAILURE_DETAIL E_DEEP_731');
  await f.open();
  const file = f.page.locator('[data-action="th-open-file"][data-path="report.md"]').first(); await file.click();
  await f.page.locator('.pn-tree-preview').filter({ hasText: 'B_UPDATED_REPORT_AFTER_FAILURE' }).waitFor();
  assert.match(await f.page.locator('.pn-tab[aria-selected="true"]').getAttribute('data-doc'), /^f:/);
  await f.open(f.second.id); await f.page.reload(); await f.page.locator('textarea.cmp-input').waitFor();
  await visibleDiagnostic(f, 'SYNTHETIC_ACP_FAILURE_DETAIL E_DEEP_731');
  await f.page.getByText('B partial answer.', { exact: true }).waitFor();
  await f.page.locator('[data-action="th-confirm-ended"]').first().click();
  await f.page.locator('[data-ok]').click();
  await until(() => !f.relay.getSession(f.second.id).busy);
  const next = await f.send('DEEP_B_AFTER_REFRESH', f.second.id);
  assert.equal(f.relay.getTask(f.relay.getJob(f.second.id).taskId).input.text, 'DEEP_B_AFTER_REFRESH');
  assert.equal(Object.values(f.relay.store.state.tasks).filter(task => task.sessionId === f.second.id).length, 2);
  assert.equal(next.turnStarts, next === b ? 2 : 1, 'recovery sends one new turn, with an explicitly rebuilt runtime permitted');
  assert.equal(a.turnStarts, 1, 'the original turn with its accepted guidance is not rerun by navigation or reload');
  next.end('completed'); c.end('completed'); await until(() => f.relay.jobs.size === 0);
  await f.page.reload(); await f.page.locator('textarea.cmp-input').waitFor();
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('J03 a persisted legacy ACP execute item with only texts remains visibly inspectable after loading and reload without any native runtime', options, async t => {
  const f = await fixture(t, {}, { legacy: true });
  assert.equal(f.relay.getSession(f.session.id).messages[0].execution.items[0].output, '');
  await visibleDiagnostic(f, 'LEGACY_PERSISTED_E_DEEP_731');
  await f.page.getByText('LEGACY_PARTIAL_ANSWER', { exact: true }).waitFor();
  await f.page.reload(); await f.page.locator('textarea.cmp-input').waitFor();
  await visibleDiagnostic(f, 'LEGACY_PERSISTED_E_DEEP_731');
  assert.equal(f.adapters.length, 0); assert.equal(f.relay.jobs.size, 0);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

