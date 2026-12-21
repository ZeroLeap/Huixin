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

async function fixture(t, settings = {}, config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-core-agents-'));
  const project = path.join(dir, 'project'); fs.mkdirSync(project);
  const adapters = [], pageErrors = [], external = [], writes = [], blocked = [];
  let credentialReads = 0;
  const rows = [{ id: 'codex', name: 'Codex', found: true, versionText: 'synthetic', canSteer: true },
    { id: 'pi', name: 'Pi', protocol: 'pi-sdk', found: true, versionText: 'synthetic', canSteer: false }];
  const scanner = { peek: () => rows, scan: async () => rows, scanHarnessesAsync: async () => [], commandFor: async () => 'synthetic-never-executed',
    subscribe: () => () => {}, status: () => ({ scanning: false }), async close() {} };
  const vault = createMemoryVault();
  vault.get = async () => { credentialReads++; throw Error('NO_CREDENTIAL_READ'); };
  const syntheticSource = { id: 'synthetic-managed-source', name: 'Synthetic managed source', revision: 1, enabled: true,
    api: 'openai-completions', kind: 'cpa', executionTopology: 'unknown', baseUrl: 'https://synthetic.invalid/v1',
    models: [{ id: 'synthetic-managed-model', name: 'Synthetic managed model', reasoning: { mode: 'disabled' } }] };
  const metadata = { binding: { sourceConnectionId: syntheticSource.id, sourceConnectionRevision: 1,
    api: syntheticSource.api, baseUrl: syntheticSource.baseUrl, modelId: syntheticSource.models[0].id },
    contextWindow: 1000000, maxOutputTokens: 128000, provenance: 'configured-source-catalog', catalogOnly: true, providerValidated: false,
    fetchedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3600000).toISOString() };
  const modelSources = { get: id => { assert.equal(id, syntheticSource.id); return structuredClone(syntheticSource); }, listMetadata: () => [structuredClone(syntheticSource)],
    list: async () => [structuredClone(syntheticSource)], getModelMetadata: (id, model) => id === syntheticSource.id && model === syntheticSource.models[0].id ? structuredClone(metadata) : null,
    resolve: async id => { assert.equal(id, syntheticSource.id); return { ...structuredClone(syntheticSource), apiKey: 'synthetic-literal-key' }; }, async close() {} };
  const relay = createRelay({ dataDir: path.join(dir, 'data'), artifactTimer: false,
    schedules: { timer: false }, projectMenu: { timer: false }, skillRoots: [], mcpSources: [],
    libraryHome: path.join(dir, 'empty-home'), integrationEnv: {},
    nativeHistory: { home: path.join(dir, 'empty-home'), roots: { codex: [], grok: [], claude: [], kimi: [], pi: [], kimi2: [], dsh: [] } },
    modelSourceVault: vault, ...(config.pi ? { modelSources } : {}), engineScanner: scanner, harnessScanner: scanner,
    git: { run: async () => ({ ok: false, stderr: 'synthetic' }) },
    resolveEngines: () => rows,
    createGrok() { throw Error('NO_NATIVE_PROCESS'); },
    createPi(factory) {
      const adapter = { factory, kind: 'pi', turn: null, turnStarts: 0, canSteer: false, controller: null, cancellations: 0,
        async start() {}, async initialize() {},
        async sessionNew() { return { sessionId: 'synthetic-managed-native-' + adapters.indexOf(adapter) }; },
        async sessionResume(id) { return { sessionId: typeof id === 'string' ? id : id.sessionId }; },
        sessionPrompt(p) {
          adapter.controller = new AbortController();
          const id = 'synthetic-managed-turn-' + adapters.indexOf(adapter) + '-' + (++adapter.turnStarts);
          return new Promise(resolve => {
            adapter.turn = { id, nativeId: p.sessionId, resolve };
            factory.onEvent({ type: 'notification', method: 'pi/event', params: { sessionId: p.sessionId, turnId: id,
              normalized: { kind: 'turn_started' } } });
          });
        },
        delegate(tasks, callId = 'synthetic-delegate-call') {
          assert.ok(factory.managedTools?.delegateTasks, 'the real host delegate handler reaches the adapter');
          const turn = adapter.turn;
          return factory.managedTools.delegateTasks({ nativeSessionId: turn.nativeId, turnId: turn.id, toolCallId: callId }, { tasks }, adapter.controller.signal);
        },
        async writePlan(steps, expectedRevision, callId) {
          assert.ok(factory.managedTools?.writePlan, 'the real host plan handler reaches the adapter');
          const turn = adapter.turn;
          const value = await factory.managedTools.writePlan({ nativeSessionId: turn.nativeId, turnId: turn.id, toolCallId: callId }, { steps, expectedRevision }, adapter.controller.signal);
          // Mirror the actual Pi adapter's onPlan normalized event, using only
          // the host's returned plan rather than reconstructing UI facts.
          factory.onEvent({ type: 'notification', method: 'pi/event', params: { sessionId: turn.nativeId, turnId: turn.id,
            normalized: { kind: 'plan_updated', plan: value } } });
          return value;
        },
        end(status = 'completed', extra = {}) {
          if (!adapter.turn) return;
          const turn = adapter.turn; adapter.turn = null;
          turn.resolve({ status, text: 'SYNTHETIC_PI_RESULT', turnId: turn.id, executionEnded: true,
            errorInfo: status === 'failed' ? { category: 'runtime', executionEnded: true, retryable: false } : undefined, ...extra });
        },
        async sessionCancel() { adapter.cancellations++; adapter.controller?.abort({ source: 'user', phase: 'running' }); adapter.end('interrupted'); return { requested: true }; },
        async close() { adapter.controller?.abort({ source: 'host', phase: 'running' }); adapter.end('interrupted'); return { cleanupVerified: true }; },
        ack() {},
      };
      adapters.push(adapter); return adapter;
    },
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
  const session = relay.createSession({ project, engine: config.pi ? 'pi' : 'codex', title: 'SYNTHETIC_AGENTS',
    ...(config.pi ? { model: syntheticSource.models[0].id, sourceConnectionId: syntheticSource.id, sourceConnectionRevision: 1, executionMode: 'read-only' } : {}) });
  const server = createAppServer({ relay, publicDir: path.join(__dirname, '../v05'), port: 0 });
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
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(resolved).startsWith('mh-core-agents-'));
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  browser = await chromium.launch({ executablePath: CHROME, headless: true,
    args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking'] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: 'reduce' });
  // These scenarios exercise the explicit overview button with automatic docking disabled.
  await context.addInitScript(() => localStorage.setItem('mh-v05-overview', '0'));
  await context.route('**/*', route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) { external.push(url.href); return route.abort(); }
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const method = request.method();
    if (method === 'GET' && /^\/api\/(state|health|settings|model-sources|sessions(?:\/[^/]+(?:\/events)?)?|tasks|workflows|prompts|events)$/.test(url.pathname)) return route.continue();
    if (method !== 'GET' && /^\/api\/(settings|sessions\/[^/]+(?:\/(tasks|stop|queue|steer(?:\/resolve)?))?|tasks\/[^/]+\/(cancel|queued|prioritize|steer(?:\/resolve)?))$/.test(url.pathname)) {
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
  return { relay, session, page, send, open, writes, pageErrors, external, dir, adapters, blocked, project, syntheticSource };
}

const options = { timeout: 30000, skip: !fs.existsSync(CHROME) && 'Chrome not found; set MH_CHROME_PATH' };

function nativeChildEvent(adapter, id, status = 'running', message = null, tool = 'spawnAgent') {
  adapter.emit('item/completed', { item: { id, type: 'collabAgentToolCall', tool, status: 'completed',
    senderThreadId: adapter.turn.threadId, receiverThreadIds: ['native-child-one'],
    agentsStates: { 'native-child-one': { status, message } } } });
}

test('group members stay out of the subagent panel and a spawned grandchild appears once', options, async t => {
  const f = await fixture(t);
  const parent = f.relay.getSession(f.session.id);
  const member = label => f.relay.createSession({project:f.project,engine:'codex',parentSessionId:parent.id,title:label});
  const alpha = member('Codex'), beta = member('Antigravity');
  parent.groupLanes = {alpha:alpha.id,beta:beta.id};
  for (const [memberId,id] of Object.entries(parent.groupLanes)) {
    f.relay.getSession(id).groupLane = {parentSessionId:parent.id,memberId};
  }
  f.relay.touchSession(parent); f.relay.emitSession(parent);
  await f.page.reload();
  await f.page.waitForFunction(ids => MH.model?.ready && ids.every(id => MH.model.children.has(id)),[alpha.id,beta.id]);
  await f.page.evaluate(id => MH.panel.open(id,'agents'),parent.id);
  await f.page.locator('.pn-body').getByText('暂无可显示的子智能体',{exact:true}).waitFor();
  assert.equal(await f.page.locator('.pn-body .ag-row').count(),0);
  const child = f.relay.createSession({project:f.project,engine:'codex',parentSessionId:beta.id,title:'SYNTHETIC_SPAWNED_WORKER'});
  const worker = f.relay.getSession(child.id);
  worker.managedOrigin = {parentSessionId:beta.id,role:'worker'};
  worker.busy = true;
  const reply = { id: 'synthetic_worker_reply', role: 'agent', engine: 'codex', status: 'streaming',
    createdAt: new Date().toISOString(), text: 'SYNTHETIC_WORKER_BEGIN' };
  worker.messages.push(reply);
  f.relay.touchSession(worker); f.relay.emitSession(worker);
  const rows = f.page.locator('.pn-body .ag-row');
  await rows.filter({hasText:'SYNTHETIC_SPAWNED_WORKER'}).waitFor();
  const header = f.page.locator('.pn-body .pl-dock-head');
  await header.getByText('1 进行中',{exact:true}).waitFor();
  reply.text += ' SYNTHETIC_WORKER_PROGRESS';
  f.relay.touchSession(worker); f.relay.emitSessionSoon(worker,reply.id,{now:true});
  await rows.filter({hasText:'SYNTHETIC_WORKER_PROGRESS'}).waitFor();
  assert.equal(await rows.count(),1);
  worker.busy = false;
  Object.assign(reply,{status:'completed',finishedAt:new Date().toISOString(),text:'SYNTHETIC_WORKER_FINISHED'});
  f.relay.touchSession(worker); f.relay.emitSession(worker);
  await header.getByText('1 完成',{exact:true}).waitFor();
  await rows.filter({hasText:'SYNTHETIC_WORKER_FINISHED'}).waitFor();
  assert.equal(await rows.count(),1);
  assert.deepEqual(f.pageErrors,[]);
});

test('Antigravity ACP observations update a single read-only subagent panel row and its open details', options, async t => {
  const f = await fixture(t);
  const parent = f.relay.getSession(f.session.id);
  const items = [], nativeId = 'synthetic-agy-parent';
  const message = {id:'synthetic-agy-reply',role:'agent',engine:'antigravity',nativeId,
    status:'completed',text:'SYNTHETIC_GROUP_OUTPUT',execution:{items}};
  parent.messages.push(message);
  function observe(status) {
    const order = items.length + 1;
    items.push({id:'obs-'+order,type:'tool',status:'completed',collaboration:{source:'antigravity-native',
      threadId:nativeId,tool:order === 1 ? 'invoke_subagent' : 'manage_subagents',receiverThreadIds:['worker'],
      agentsStates:{worker:{status,title:'SYNTHETIC_RESEARCHER'}},observedOrder:order}});
    f.relay.touchSession(parent); f.relay.emitSession(parent);
  }
  observe('running');
  await f.page.evaluate(id => MH.panel.open(id,'agents'),parent.id);
  const rows = f.page.locator('.pn-body .ag-row');
  await rows.filter({hasText:'SYNTHETIC_RESEARCHER'}).waitFor();
  assert.equal(await rows.count(),1);
  observe('idle');
  await rows.getByText('空闲',{exact:true}).waitFor();
  await rows.click();
  await f.page.locator('.ag-native-kv').getByText('worker',{exact:true}).waitFor();
  observe('running');
  await f.page.locator('.ag-head').getByText('进行中',{exact:true}).waitFor();
  observe('killed');
  await f.page.locator('.ag-head').getByText('已终止',{exact:true}).waitFor();
  assert.equal(await f.page.locator('.pn-body textarea').count(),0);
  assert.deepEqual(f.pageErrors,[]);
});

async function ensureOverview(page, selector) {
  await page.waitForFunction(sel => Boolean(document.querySelector(sel) || document.querySelector('[data-action="ov-toggle"]')), selector);
  if (!(await page.locator(selector).isVisible())) await page.locator('[data-action="ov-toggle"]').click();
  await page.locator(selector).waitFor();
}

test('native agents are counted by child identity and lifecycle, repeated waits do not add people, and details stay read-only', options, async t => {
  const f = await fixture(t), adapter = await f.send();
  nativeChildEvent(adapter, 'native-spawn-one');
  await ensureOverview(f.page, '.ov-subs');
  assert.match(await f.page.locator('.ov-subs').innerText(), /1\s*(进行中|运行中)/);
  assert.doesNotMatch(await f.page.locator('.ov-subs').innerText(), /1\s*(完成|已完成)/);
  await f.page.locator('.ov-subs').click();
  const rows = f.page.locator('.pn-body .ag-list .ag-row');
  await rows.first().getByText(/进行中|运行中/).waitFor(); assert.equal(await rows.count(), 1);
  assert.match(await rows.first().innerText(), /进行中|运行中/);
  nativeChildEvent(adapter, 'native-wait-one', 'running', null, 'wait');
  nativeChildEvent(adapter, 'native-wait-two', 'running', null, 'wait');
  await f.page.waitForFunction(() => MH.model.lastAgent(MH.model.session(location.hash.split('/').pop()))?.execution?.items?.length === 3);
  assert.equal(await rows.count(), 1);
  nativeChildEvent(adapter, 'native-wait-final', 'errored', 'NATIVE_CHILD_FAILURE', 'wait');
  await f.page.waitForFunction(() => /失败/.test(document.querySelector('.pn-body .ag-list')?.innerText || ''));
  assert.equal(await rows.count(), 1);
  assert.doesNotMatch(await f.page.locator('.pn-body .pl-dock-head').innerText(), /1\s*完成/);
  await rows.first().click();
  await f.page.locator('.pn-body').getByText('native-child-one', { exact: true }).waitFor();
  await f.page.locator('.pn-body').getByText('NATIVE_CHILD_FAILURE', { exact: true }).waitFor();
  assert.match(await f.page.locator('.pn-body').innerText(), /只读/);
  assert.equal(await f.page.locator('.pn-body textarea.cmp-input').count(), 0);
  assert.equal(new URL(f.page.url()).hash, '#/task/' + f.session.id);
  await f.page.reload(); await f.page.waitForFunction(() => MH.model?.ready);
  assert.equal(Object.keys(f.relay.store.state.sessions).length, 1, 'native status viewing never fabricates a managed conversation');
  assert.equal(f.relay.getSession(f.session.id).messages.filter(message => message.role === 'agent').length, 1);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('equal-length model plan updates reach the mounted overview and panel, and explicit empty plans clear earlier turns', options, async t => {
  const f = await fixture(t), adapter = await f.send();
  const plan = text => adapter.emit('turn/plan/updated', { explanation: 'SYNTHETIC_STRUCTURED_PLAN', plan: text == null ? [] : [{ step: text, status: 'in_progress' }] });
  plan('Alpha');
  await f.page.locator('.am-plan .pl-text').filter({ hasText: 'Alpha' }).waitFor();
  await ensureOverview(f.page, '.ov-plan-btn');
  await f.page.locator('.ov-plan-btn').getByText('Alpha', { exact: true }).waitFor();
  plan('Bravo');
  await f.page.locator('.ov-plan-btn').getByText('Bravo', { exact: true }).waitFor();
  assert.equal(await f.page.locator('.ov-plan-btn').getByText('Alpha', { exact: true }).count(), 0);
  await f.page.locator('.ov-plan-btn').click();
  await f.page.locator('.pn-body').getByText('Bravo', { exact: true }).waitFor();
  adapter.end('completed', { text: 'SYNTHETIC_FIRST_PLAN_TURN_COMPLETE' });
  await until(() => !f.relay.getSession(f.session.id).busy);
  await f.send(); plan('Delta');
  await f.page.locator('.pn-body').getByText('Delta', { exact: true }).waitFor();
  plan(null);
  await f.page.waitForFunction(() => !Array.from(document.querySelectorAll('.pn-body *')).some(node => ['Alpha', 'Bravo', 'Delta'].includes(node.textContent.trim())));
  assert.equal(f.relay.getSession(f.session.id).messages.at(-1).execution.plan.steps.length, 0);
  await f.page.reload(); await f.page.waitForFunction(() => MH.model?.ready);
  assert.equal(await f.page.locator('.pn-body').getByText('Bravo', { exact: true }).count(), 0);
  assert.equal(await f.page.locator('.pn-body').getByText('Delta', { exact: true }).count(), 0);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('real managed delegate host runs two children, returns success and failure to the parent, and reload never duplicates them', options, async t => {
  const f = await fixture(t, { maxConcurrentTasks: 4, maxConcurrentPerEngine: 4 }, { pi: true });
  const parent = await f.send();
  const tasks = [{ title: 'Managed success', instruction: 'SYNTHETIC_CHILD_SUCCESS' }, { title: 'Managed failure', instruction: 'SYNTHETIC_CHILD_FAILURE' }];
  const pending = parent.delegate(tasks), duplicate = parent.delegate(tasks);
  // Both promises are observed immediately; a fixture/host error cannot become
  // an unhandled rejection while the browser checks the progress UI.
  const outcomes = Promise.allSettled([pending, duplicate]);
  await until(() => f.adapters.length === 3 && f.adapters.slice(1).every(adapter => adapter.turn));
  const children = Object.values(f.relay.store.state.sessions).filter(session => session.parentSessionId === f.session.id);
  assert.equal(children.length, 2);
  for (const adapter of f.adapters.slice(1)) {
    assert.equal(adapter.factory.managedTools.allowDelegate, false);
    assert.equal(adapter.factory.executionMode, 'project');
    assert.equal(adapter.factory.modelSource.id, f.syntheticSource.id);
    assert.equal(path.resolve(adapter.factory.cwd), path.resolve(f.project));
  }
  await ensureOverview(f.page, '.ov-subs');
  assert.match(await f.page.locator('.ov-subs').innerText(), /2\s*(进行中|运行中)/);
  await f.page.locator('.ov-subs').click();
  await f.page.waitForFunction(() => document.querySelectorAll('.pn-body .ag-list .ag-row').length === 2);
  await f.page.reload(); await f.page.waitForFunction(() => MH.model?.ready);
  assert.equal(f.adapters.length, 3);
  f.adapters[1].end('completed', { text: 'CHILD_SUCCESS_REAL_HOST_RESULT' });
  f.adapters[2].end('failed', { text: 'CHILD_FAILURE_PARTIAL_OUTPUT', error: { message: 'CHILD_FAILURE_REAL_HOST_REASON' } });
  const results = await outcomes;
  assert.equal(results[0].status, 'fulfilled'); assert.equal(results[1].status, 'fulfilled');
  const result = results[0].value;
  assert.deepEqual(result.children.map(child => child.status).sort(), ['completed', 'failed']);
  assert.ok(result.children.some(child => child.text === 'CHILD_SUCCESS_REAL_HOST_RESULT'));
  assert.ok(result.children.some(child => /CHILD_FAILURE_REAL_HOST_REASON/.test(child.error || '')));
  assert.deepEqual(results[1].value.children.map(child => child.sessionId).sort(), result.children.map(child => child.sessionId).sort());
  const repeated = await parent.delegate(tasks);
  assert.deepEqual(repeated.children.map(child => child.sessionId).sort(), result.children.map(child => child.sessionId).sort());
  assert.equal(f.adapters.length, 3);
  parent.end('completed', { text: 'PARENT_RECEIVED_REAL_DELEGATE_RESULTS\n' + JSON.stringify(result) });
  await until(() => !f.relay.getSession(f.session.id).busy);
  await f.page.getByText(/PARENT_RECEIVED_REAL_DELEGATE_RESULTS/).first().waitFor();
  await f.page.waitForFunction(() => /失败/.test(document.querySelector('.pn-body .ag-list')?.innerText || ''));
  assert.equal(await f.page.locator('.pn-body .ag-list .ag-row').count(), 2);
  assert.doesNotMatch(await f.page.locator('.pn-body .pl-dock-head').innerText(), /2\s*完成/);
  await f.page.locator('.pn-body .ag-list .ag-row').filter({ hasText: '失败' }).click();
  await f.page.locator('.pn-body').getByText(/CHILD_FAILURE_REAL_HOST_REASON/).first().waitFor();
  assert.equal(await f.page.locator('.pn-body textarea.cmp-input').count(), 0);
  await f.page.reload(); await f.page.waitForFunction(() => MH.model?.ready);
  assert.equal(Object.values(f.relay.store.state.sessions).filter(session => session.parentSessionId === f.session.id).length, 2);
  assert.equal(f.adapters.length, 3);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('UI stop cancels managed child executions and refresh does not create or replay children', options, async t => {
  const f = await fixture(t, { maxConcurrentTasks: 4, maxConcurrentPerEngine: 4 }, { pi: true });
  const parent = await f.send();
  const delegated = parent.delegate([{ title: 'Cancel child A', instruction: 'SYNTHETIC_CANCEL_A' }, { title: 'Cancel child B', instruction: 'SYNTHETIC_CANCEL_B' }]);
  const observed = Promise.allSettled([delegated]);
  await until(() => f.adapters.length === 3 && f.adapters.slice(1).every(adapter => adapter.turn));
  const children = Object.values(f.relay.store.state.sessions).filter(session => session.parentSessionId === f.session.id);
  assert.equal(children.length, 2);
  const response = f.page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/' + f.session.id + '/stop'), { timeout: 2000 });
  await f.page.locator('[data-cmp="stop"]').click();
  assert.equal((await response).status(), 200);
  await until(() => !f.relay.getSession(f.session.id).busy && children.every(child => !f.relay.getSession(child.id).busy));
  await observed;
  const childTasks = Object.values(f.relay.store.state.tasks).filter(task => children.some(child => child.id === task.sessionId));
  assert.equal(childTasks.length, 2);
  assert.ok(childTasks.every(task => ['interrupted', 'cancelled'].includes(task.status)));
  assert.equal(parent.cancellations, 1);
  assert.ok(f.adapters.slice(1).every(adapter => adapter.cancellations === 1));
  await f.page.reload(); await f.page.waitForFunction(() => MH.model?.ready);
  assert.equal(f.adapters.length, 3);
  assert.equal(Object.values(f.relay.store.state.sessions).filter(session => session.parentSessionId === f.session.id).length, 2);
  assert.equal(f.relay.jobs.size, 0);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('Pi host plan revisions update actual UI, reject stale writes and persist an explicit clear', options, async t => {
  const f = await fixture(t, {}, { pi: true }), parent = await f.send();
  const steps = text => [{ step: text, status: 'in_progress' }];
  const first = await parent.writePlan(steps('Alpha'), 0, 'plan-write-a');
  assert.equal(first.revision, 1);
  await f.page.locator('.am-plan .pl-text').filter({ hasText: 'Alpha' }).waitFor();
  await ensureOverview(f.page, '.ov-plan-btn');
  await f.page.locator('.ov-plan-btn').getByText('Alpha', { exact: true }).waitFor();
  const second = await parent.writePlan(steps('Bravo'), 1, 'plan-write-b');
  assert.equal(second.revision, 2);
  await f.page.locator('.ov-plan-btn').getByText('Bravo', { exact: true }).waitFor();
  await f.page.locator('.ov-plan-btn').click();
  await f.page.locator('.pn-body').getByText('Bravo', { exact: true }).waitFor();
  await assert.rejects(parent.writePlan(steps('WRONG'), 1, 'plan-write-stale'));
  assert.equal(f.relay.getSession(f.session.id).managedPlan.steps[0].step, 'Bravo');
  assert.equal(await f.page.locator('.pn-body').getByText('WRONG', { exact: true }).count(), 0);
  const cleared = await parent.writePlan([], 2, 'plan-write-clear');
  assert.equal(cleared.revision, 3);
  await f.page.waitForFunction(() => !Array.from(document.querySelectorAll('.pn-body *')).some(node => node.textContent.trim() === 'Bravo'));
  await f.page.reload(); await f.page.waitForFunction(() => MH.model?.ready);
  assert.equal(f.relay.getSession(f.session.id).managedPlan.revision, 3);
  assert.deepEqual(f.relay.getSession(f.session.id).managedPlan.steps, []);
  assert.deepEqual(f.relay.getSession(f.session.id).messages.at(-1).execution.plan.steps, []);
  assert.equal(await f.page.locator('.pn-body').getByText('Bravo', { exact: true }).count(), 0);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

