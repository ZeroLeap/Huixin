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

function piAdapter(factory, adapters) {
  const adapter = { kind: 'pi', turn: null, turnStarts: 0, cancellations: 0, canSteer: false,
    async start() {}, async initialize() {},
    async sessionNew() { return { sessionId: 'synthetic-pi-native-' + adapters.indexOf(adapter) }; },
    async sessionResume(id) { return { sessionId: typeof id === 'string' ? id : id.sessionId }; },
    sessionPrompt(p) {
      const turnId = 'synthetic-pi-turn-' + (++adapter.turnStarts);
      return new Promise(resolve => {
        adapter.turn = { id: turnId, nativeId: p.sessionId, request: p, resolve };
        factory.onEvent({ type: 'notification', method: 'pi/event', params: { sessionId: p.sessionId, turnId,
          normalized: { kind: 'turn_started' } } });
      });
    },
    end(status = 'completed') { if (!adapter.turn) return; const turn = adapter.turn; adapter.turn = null;
      turn.resolve({ status, text: 'SYNTHETIC_PI_RESULT', turnId: turn.id, executionEnded: true }); },
    async sessionCancel() { adapter.cancellations++; adapter.end('interrupted'); return { requested: true }; },
    ack() {}, async close() { adapter.end('interrupted'); return { cleanupVerified: true }; },
  };
  adapters.push(adapter); return adapter;
}

async function fixture(t, settings = {}, config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-deep-intent-team-'));
  const project = path.join(dir, 'project'); fs.mkdirSync(project);
  const adapters = [], pageErrors = [], external = [], writes = [], blocked = [], faults = {}, accepted = [];
  const browserAssetHashes = {};
  let credentialReads = 0;
  const rows = [{ id: 'pi', name: 'Pi', protocol: 'pi-sdk', found: true, versionText: 'synthetic' }, { id: 'grok', name: 'Grok', found: true, protocol: 'acp', versionText: 'synthetic' }, { id: 'codex', name: 'Codex', found: true, versionText: 'synthetic', canSteer: true }];
  const scanner = { peek: () => rows, scan: async () => rows, scanHarnessesAsync: async () => [], commandFor: async () => 'synthetic-never-executed',
    subscribe: () => () => {}, status: () => ({ scanning: false }), async close() {} };
  const vault = createMemoryVault();
  vault.get = async () => { credentialReads++; throw Error('NO_CREDENTIAL_READ'); };
  const syntheticSource = { id: 'synthetic-source-a', name: 'Synthetic source', revision: 1, enabled: true, api: 'openai-completions', kind: 'cpa', executionTopology: 'unknown', baseUrl: 'https://synthetic.invalid/v1', models: [{ id: 'synthetic-model-a', name: 'Synthetic model', reasoning: { mode: 'disabled' } }] };
  const modelSources = { get: id => id === syntheticSource.id ? structuredClone(syntheticSource) : null,
    listMetadata: () => [structuredClone(syntheticSource)], list: async () => [structuredClone(syntheticSource)],
    getModelMetadata: () => ({ binding: { sourceConnectionId: syntheticSource.id, sourceConnectionRevision: 1, api: syntheticSource.api, baseUrl: syntheticSource.baseUrl, modelId: syntheticSource.models[0].id }, contextWindow: 1000000, maxOutputTokens: 128000, provenance: 'configured-source-catalog', catalogOnly: true, providerValidated: false,
      fetchedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3600000).toISOString() }),
    resolve: async id => { assert.equal(id, syntheticSource.id); return { ...structuredClone(syntheticSource), apiKey: 'synthetic-literal-key' }; }, async close() {} };
  const relay = createRelay({ dataDir: path.join(dir, 'data'), artifactTimer: false,
    schedules: { timer: false }, projectMenu: { timer: false }, skillRoots: [], mcpSources: [],
    libraryHome: path.join(dir, 'empty-home'), integrationEnv: {},
    nativeHistory: { home: path.join(dir, 'empty-home'), roots: { codex: [], grok: [], claude: [], kimi: [], pi: [], kimi2: [], dsh: [] } },
    modelSources, modelSourceVault: vault, engineScanner: scanner, harnessScanner: scanner,
    git: { run: async () => ({ ok: false, stderr: 'synthetic' }) },
    resolveEngines: () => rows,
    createPi(factory) { return piAdapter(factory, adapters); },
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
  const second = relay.createSession({ project, engine: 'grok', title: 'SYNTHETIC_DEEP_B_SHARED' });
  const otherProject = path.join(dir, 'other-project'); fs.mkdirSync(otherProject);
  relay.createProject({ path: otherProject, label: 'SYNTHETIC_OTHER' });
  const third = relay.createSession({ project: otherProject, engine: 'grok', title: 'SYNTHETIC_DEEP_C_OTHER' });
  let spaces;
  if (config.intent) {
    const team = { id: 'synthetic-team', name: 'SYNTHETIC_FROZEN_PI_TEAM', steps: [{ engine: 'pi', role: 'Implement', model: syntheticSource.models[0].id, sourceConnectionId: syntheticSource.id, sourceConnectionRevision: 1, executionMode: 'project', instruction: 'SYNTHETIC_ORIGINAL_TEAM_INSTRUCTION' }] };
    relay.patchSettings({ teams: [team] });
    const body = { mode: 'relay', folders: [project], primaryFolder: project, relayTeamId: team.id,
      allowedModels: [{ engine: 'pi', model: syntheticSource.models[0].id, sourceConnectionId: syntheticSource.id, sourceConnectionRevision: 1 }] };
    spaces = ['SYNTHETIC_SPACE_A', 'SYNTHETIC_SPACE_B'].map(name => relay.createSpace({ ...body, name }).space);
  }
  const server = createAppServer({ relay, publicDir: path.join(__dirname, '../v05'), port: 0 });

  const actualRequest = server.listeners('request')[0];
  server.removeListener('request', actualRequest);
  server.on('request', async (req, res) => {
    if (faults.sourceGate && req.method === 'GET' && new URL(req.url, 'http://127.0.0.1').pathname === '/api/model-sources') {
      faults.sourceReads = (faults.sourceReads || 0) + 1; await faults.sourceGate;
      if (faults.failSources) { res.writeHead(503, { 'content-type': 'application/json' }); res.end('{"error":"SYNTHETIC_SOURCE_UNAVAILABLE"}'); return; }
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
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(resolved).startsWith('mh-deep-intent-team-'));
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
    if (method === 'GET' && /^\/api\/(state|health|settings|spaces|capabilities|model-sources|sessions(?:\/[^/]+(?:\/(events|file|artifacts|project-tree))?)?|tasks|workflows|prompts|events|artifacts\/[^/]+(?:\/content)?)$/.test(url.pathname)) return route.continue();
    if (method === 'POST' && url.pathname.endsWith('/tasks') && faults.dropTaskOnce) {
      faults.dropTaskOnce = false;
      return route.fetch({ maxRetries: 0 }).then(async response => {
        accepted.push({ status: response.status(), body: await response.json(), request: request.postDataJSON() });
        return route.abort('connectionreset');
      });
    }
    if (method !== 'GET' && /^\/api\/(settings|workflows(?:\/[^/]+\/(?:cancel|pause|resume))?|sessions(?:\/[^/]+(?:\/(tasks|stop|queue|execution-ended|approvals\/[^/]+|steer(?:\/resolve)?))?)?|tasks\/[^/]+\/(cancel|queued|prioritize|steer(?:\/resolve)?))$/.test(url.pathname)) {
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
  return { relay, session, second, third, project, spaces, page, send, open, writes, pageErrors, external, dir, adapters, blocked, faults, accepted, origin, context };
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

test('H08 a Pi team submission keeps its original space and configuration after delayed metadata and real space remount, preserving the new draft on reload', options, async t => {
  const f = await fixture(t, { maxConcurrentTasks: 4, maxConcurrentPerEngine: 4 }, { intent: true });
  const [a, b] = f.spaces;
  const failures = [];
  f.page.on('response', async response => {
    if (response.request().method() !== 'GET' && response.status() >= 400) failures.push({ path: new URL(response.url()).pathname,
      status: response.status(), body: await response.json() });
  });
  await f.page.locator('[data-action="space-switcher"]').click();
  await f.page.locator('.menu:not(.is-leaving) .menu-item').filter({ hasText: /^团队/ }).click();
  await f.page.locator('[data-action="space-open"][data-id="' + a.id + '"][aria-current="true"]').waitFor();
  await f.page.locator('textarea.cmp-input').waitFor();
  await f.page.locator('[data-cmp="target"]').filter({ hasText: 'SYNTHETIC_FROZEN_PI_TEAM' }).waitFor();
  let releaseSources;
  f.faults.sourceGate = new Promise(resolve => { releaseSources = resolve; });
  const originalInput = f.page.locator('textarea.cmp-input');
  const originalElement = await originalInput.elementHandle();
  await originalInput.fill('H08_ORIGINAL_SPACE_A_GOAL'); await originalInput.press('Enter');
  await until(() => f.faults.sourceReads > 0);
  await f.page.locator('[data-action="space-open"][data-id="' + b.id + '"]').click();
  await f.page.locator('[data-action="space-open"][data-id="' + b.id + '"][aria-current="true"]').waitFor();
  await f.page.waitForFunction(element => !element.isConnected, originalElement);
  assert.equal(await f.page.locator('textarea.cmp-input').inputValue(), '', 'space B cannot inherit the in-flight draft from space A');
  await f.page.locator('textarea.cmp-input').fill('H08_NEW_SPACE_B_DRAFT');
  const currentRoute = f.page.url();
  releaseSources();
  try { await until(() => Object.values(f.relay.store.state.workflows).some(workflow => workflow.goal === 'H08_ORIGINAL_SPACE_A_GOAL')); }
  catch (error) { throw Error(error.message + '; ui=' + JSON.stringify(await f.page.locator('.cmp-error, .toast').allInnerTexts())
    + '; blocked=' + JSON.stringify(f.blocked) + '; writes=' + JSON.stringify(f.writes) + '; failures=' + JSON.stringify(failures)); }
  const workflow = Object.values(f.relay.store.state.workflows).find(item => item.goal === 'H08_ORIGINAL_SPACE_A_GOAL');
  const session = f.relay.getSession(workflow.sessionId);
  assert.equal(session.spaceId, a.id); assert.equal(session.project, f.project);
  assert.equal(workflow.steps[0].model, 'synthetic-model-a');
  assert.equal(workflow.steps[0].sourceConnectionId, 'synthetic-source-a');
  assert.equal(workflow.steps[0].sourceConnectionRevision, 1);
  assert.match(workflow.steps[0].text, /SYNTHETIC_ORIGINAL_TEAM_INSTRUCTION/);
  assert.equal(f.page.url(), currentRoute, 'completion of the old submission cannot navigate the new space');
  assert.equal(await f.page.locator('textarea.cmp-input').inputValue(), 'H08_NEW_SPACE_B_DRAFT');
  await until(() => f.relay.getJob(workflow.steps[0].sessionId || session.id)?.adapter?.turn);
  const job = f.relay.getJob(workflow.steps[0].sessionId || session.id), adapter = job.adapter;
  assert.equal(f.relay.getSession(job.sessionId).spaceId, a.id);
  assert.equal(f.relay.getSession(f.relay.getTask(job.taskId).sessionId).spaceId, a.id, 'the dispatched task owner belongs to the original space');
  adapter.end('completed'); await until(() => f.relay.getWorkflow(workflow.id).status === 'completed');
  await f.page.reload();
  await f.page.locator('[data-action="space-open"][data-id="' + b.id + '"][aria-current="true"]').waitFor();
  assert.equal(await f.page.locator('textarea.cmp-input').inputValue(), 'H08_NEW_SPACE_B_DRAFT');
  assert.equal(Object.values(f.relay.store.state.workflows).filter(item => item.goal === 'H08_ORIGINAL_SPACE_A_GOAL').length, 1);
  assert.equal(adapter.turnStarts, 1);
  await f.page.locator('textarea.cmp-input').press('Enter');
  await until(() => Object.values(f.relay.store.state.workflows).some(item => item.goal === 'H08_NEW_SPACE_B_DRAFT'));
  const normal = Object.values(f.relay.store.state.workflows).find(item => item.goal === 'H08_NEW_SPACE_B_DRAFT');
  assert.equal(f.relay.getSession(normal.sessionId).spaceId, b.id, 'normal submission from the current view still belongs to that view');
  await until(() => f.relay.getJob(normal.steps[0].sessionId || normal.sessionId)?.adapter?.turn);
  f.relay.getJob(normal.steps[0].sessionId || normal.sessionId).adapter.end('completed');
  await until(() => f.relay.getWorkflow(normal.id).status === 'completed');
  await f.page.waitForURL('**/#/task/' + normal.sessionId);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('H08 a failed delayed source refresh after switching space preserves the new draft and exposes the original draft without submitting either', options, async t => {
  const f = await fixture(t, {}, { intent: true }), [a, b] = f.spaces;
  await f.page.locator('[data-action="space-switcher"]').click();
  await f.page.locator('.menu:not(.is-leaving) .menu-item').filter({ hasText: /^团队/ }).click();
  await f.page.locator('[data-action="space-open"][data-id="' + a.id + '"][aria-current="true"]').waitFor();
  await f.page.locator('[data-cmp="target"]').filter({ hasText: 'SYNTHETIC_FROZEN_PI_TEAM' }).waitFor();
  let releaseSources;
  f.faults.sourceGate = new Promise(resolve => { releaseSources = resolve; });
  f.faults.failSources = true;
  const originalElement = await f.page.locator('textarea.cmp-input').elementHandle();
  await f.page.locator('textarea.cmp-input').fill('H08_ORIGINAL_FAILED_A_DRAFT'); await f.page.locator('textarea.cmp-input').press('Enter');
  await until(() => f.faults.sourceReads > 0);
  await f.page.locator('[data-action="space-open"][data-id="' + b.id + '"]').click();
  await f.page.locator('[data-action="space-open"][data-id="' + b.id + '"][aria-current="true"]').waitFor();
  await f.page.waitForFunction(element => !element.isConnected, originalElement);
  await f.page.locator('textarea.cmp-input').fill('H08_UNRELATED_B_DRAFT');
  assert.equal(await f.page.locator('textarea.cmp-input').inputValue(), 'H08_UNRELATED_B_DRAFT', 'the new view draft is already correct before releasing the source failure');
  releaseSources();
  await f.page.locator('[data-cmp="submission-recover"]').waitFor();
  assert.equal(Object.values(f.relay.store.state.workflows).length, 0);
  assert.equal(await f.page.locator('textarea.cmp-input').inputValue(), 'H08_UNRELATED_B_DRAFT');
  await f.page.locator('[data-cmp="submission-recover"]').click();
  const dialog = f.page.locator('[role="dialog"]').filter({ hasText: '提交失败的原稿' });
  try { await dialog.waitFor(); } catch (error) { throw Error(error.message + '; pageErrors=' + JSON.stringify(f.pageErrors)
    + '; dialogs=' + JSON.stringify(await f.page.locator('[role="dialog"]').allInnerTexts())
    + '; recovery=' + JSON.stringify(await f.page.locator('[data-cmp="submission-recover"]').evaluateAll(elements => elements.map(element => ({ text: element.innerText, disabled: element.disabled, key: element.dataset.recovery }))))); }
  assert.equal(await dialog.locator('textarea[readonly]').inputValue(), 'H08_ORIGINAL_FAILED_A_DRAFT');
  assert.equal(await dialog.locator('[data-submission-restore]').isDisabled(), true);
  await dialog.locator('[data-close]').first().click();
  delete f.faults.sourceGate; delete f.faults.failSources;
  await f.page.reload();
  await f.page.locator('[data-action="space-open"][data-id="' + b.id + '"][aria-current="true"]').waitFor();
  assert.equal(await f.page.locator('textarea.cmp-input').inputValue(), 'H08_UNRELATED_B_DRAFT');
  assert.equal(Object.values(f.relay.store.state.workflows).length, 0);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('J04 approval waiting keeps an in-place team cancel control and reload preserves completed members without labeling interrupted members as queued', options, async t => {
  const f = await fixture(t, { maxConcurrentTasks: 4, maxConcurrentPerEngine: 4 });
  const workflow = f.relay.createWorkflow({ sessionId: f.session.id, name: 'SYNTHETIC_APPROVAL_CANCEL_TEAM', goal: 'J04_TEAM_GOAL', autoStart: true,
    steps: [{ engine: 'codex', role: 'Completed member', text: 'J04_SUCCESS', executionMode: 'read-only' },
      { engine: 'codex', role: 'Approval member', text: 'J04_WAIT', executionMode: 'read-only', group: 'pair' },
      { engine: 'grok', role: 'Running member', text: 'J04_RUNNING', executionMode: 'read-only', group: 'pair' }] });
  const current = () => f.relay.getWorkflow(workflow.id);
  await until(() => f.relay.getJob(current().steps[0].sessionId || f.session.id)?.adapter?.turn);
  const successful = f.relay.getJob(current().steps[0].sessionId || f.session.id).adapter;
  successful.chunk('J04_REAL_SUCCESS_RESULT'); successful.end('completed');
  await until(() => current().steps[0].status === 'completed' && current().steps.slice(1).every(step => f.relay.getJob(step.sessionId || f.session.id)?.adapter?.turn));
  const successfulTask = current().steps[0].taskId;
  const approvalSession = current().steps[1].sessionId || f.session.id;
  const pending = f.relay.getJob(approvalSession).adapter.permission();
  await until(() => f.relay.getJob(approvalSession).pendingApprovals.size === 1);
  for (const job of f.relay.jobs.values()) if (job.protocol === 'codex') {
    const adapter = job.adapter;
    adapter.turnInterrupt = async () => { adapter.interrupts++; adapter.end('interrupted'); return {}; };
  }
  await f.page.reload(); await f.page.locator('textarea.cmp-input').waitFor();
  const cancel = f.page.locator('button[data-action="th-wf"][data-op="cancel"][data-id="' + workflow.id + '"]').first();
  await cancel.waitFor(); assert.equal(await cancel.isVisible(), true);
  const cancelled = f.page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/workflows/' + workflow.id + '/cancel');
  await cancel.click();
  const dialog = f.page.locator('[role="dialog"]').filter({ hasText: '取消这个团队任务' });
  await dialog.waitFor(); await dialog.locator('[data-ok]').click();
  assert.equal((await cancelled).status(), 200);
  await pending; await until(() => f.relay.jobs.size === 0);
  assert.equal(current().status, 'cancelled');
  assert.equal(current().steps[0].status, 'completed'); assert.equal(current().steps[0].taskId, successfulTask);
  assert.equal(successful.turnStarts, 1, 'cancelling the remaining members never reruns the successful member');
  assert.ok(current().steps.slice(1).every(step => f.relay.getTask(step.taskId).status === 'interrupted'),
    'both owned native executions confirm interrupted; workflow step projections may retain paused');
  await f.page.reload(); await f.page.locator('textarea.cmp-input').waitFor();
  await f.page.waitForFunction(() => document.querySelector('.ov-subs') || document.querySelector('[data-action="ov-toggle"]'));
  if (!(await f.page.locator('.ov-subs').isVisible())) await f.page.locator('[data-action="ov-toggle"]').click();
  await f.page.locator('.ov-subs').waitFor();
  const summary = await f.page.locator('.ov-subs').innerText();
  assert.doesNotMatch(summary, /[1-9]\d*\s*排队/);
  assert.match(summary, /完成/); assert.match(summary, /取消|中断|停止/);
  assert.equal(successful.turnStarts, 1);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('H08 the delayed home autofocus preserves an already focused user selection instead of appending replacement text', options, async t => {
  const f = await fixture(t);
  const now = new Date('2030-01-01T00:00:00Z');
  await f.page.clock.install({ time: now }); await f.page.clock.pauseAt(now);
  await f.page.locator('[data-action="new-task"]').first().click();
  const input = f.page.locator('.home-composer textarea.cmp-input'); await input.waitFor();
  await input.fill('H08_EXISTING_SELECTED_DRAFT'); await input.press('Control+A');
  const selected = await input.evaluate(element => [element.selectionStart, element.selectionEnd]);
  assert.deepEqual(selected, [0, 'H08_EXISTING_SELECTED_DRAFT'.length]);
  // Advance the real home mount's scheduled autofocus at the exact user
  // selection boundary, without calling renderer/composer functions directly.
  await f.page.clock.runFor(31);
  assert.deepEqual(await input.evaluate(element => [element.selectionStart, element.selectionEnd]), selected);
  await f.page.keyboard.insertText('H08_USER_REPLACEMENT');
  assert.equal(await input.inputValue(), 'H08_USER_REPLACEMENT');
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

