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
  const adapter = { factory, kind: 'pi', turn: null, turnStarts: 0, cancellations: 0, canSteer: false,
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-deep-web-cache-'));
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
  const session = relay.createSession({ project, engine: 'pi', model: syntheticSource.models[0].id, sourceConnectionId: syntheticSource.id, sourceConnectionRevision: 1, title: 'SYNTHETIC_WEB_CACHE' });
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
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(resolved).startsWith('mh-deep-web-cache-'));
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

test('Pi host web sources remain clickable while cache facts stay out of chat and ordinary usage survives reload', options, async t => {
  const f = await fixture(t), adapter = await f.send('SYNTHETIC_WEB_CACHE_ROUND');
  await f.page.locator('.am.is-live').waitFor();
  assert.equal(await f.page.locator('.am-live,.am-live-sec').count(), 0, 'normal empty response has no waiting layer or countdown');
  assert.doesNotMatch(await f.page.locator('.am.is-live').innerText(), /等待响应|已等\s*\d/);
  const turn = adapter.turn, job = f.relay.getJob(f.session.id);
  const emit = (normalized, turnId = turn.id) => adapter.factory.onEvent({ type: 'notification', method: 'pi/event',
    params: { sessionId: turn.nativeId, turnId, normalized } });
  const sourceUrl = 'https://example.com/synthetic-source';
  const retrievedAt = '2026-11-15T01:00:00.000Z';
  const web = { version: 1, callId: 'synthetic-web-call', ownerSessionId: f.session.id, taskId: job.taskId, kind: 'search', status: 'completed',
    executionSource: 'host', driverId: 'searxng', source: { sourceId: 'synthetic-source-a', revision: 1, api: 'openai-completions', provider: 'configured', model: 'synthetic-model-a', adapterVersion: '1', endpointHash: 'a'.repeat(64) },
    query: 'SYNTHETIC_SEARCH_QUERY', retrievedAt, cache: { hit: true, revision: 'b'.repeat(64), expiresAt: '2026-11-15T02:00:00.000Z' },
    results: [{ id: 'synthetic-source-1', url: sourceUrl, title: 'SYNTHETIC_HOST_SOURCE', snippet: 'SYNTHETIC_RETRIEVED_CONTENT', retrievedAt },
      { id: 'unsafe-source', url: 'javascript:alert(1)', title: 'UNSAFE_SOURCE_MUST_NOT_APPEAR' }],
    citations: [{ sourceId: 'synthetic-source-1', url: sourceUrl, title: 'SYNTHETIC_HOST_SOURCE' }],
    coverage: { returned: 1, notReturned: 2, providerReportedTotal: null, partial: true },
    headers: { authorization: 'PRIVATE_SYNTHETIC_WEB_HEADER' }, raw: 'PRIVATE_SYNTHETIC_WEB_PAYLOAD' };
  const webEvent = value => ({ kind: 'tool_result', toolCallId: value.callId, name: value.kind === 'search' ? 'mh_web_search' : 'mh_web_fetch',
    status: value.status, result: { content: [{ type: 'text', text: 'SYNTHETIC_SAFE_TOOL_RESPONSE' }], details: { web: value } } });
  emit({ kind: 'tool_start', toolCallId: web.callId, name: 'mh_web_search', detail: { query: 'SYNTHETIC_SEARCH_QUERY' } });
  emit(webEvent(web)); emit(webEvent(web));
  emit(webEvent({ ...web, ownerSessionId: 'other-owner', query: 'WRONG_OWNER_QUERY' }));
  emit(webEvent({ ...web, callId: 'wrong-turn-call', query: 'WRONG_TURN_QUERY' }), 'other-turn');
  const failure = { ...web, callId: 'synthetic-failed-fetch', kind: 'fetch', status: 'failed', url: 'https://example.com/synthetic-failure',
    results: [], citations: [], error: { code: 'WEB_FETCH_FAILED', remoteExecution: 'unknown', retryable: false } };
  emit(webEvent(failure));
  const cache = { version: 1, requestId: 'synthetic-request-complete', sequence: 1, attempt: 1,
    identity: { sourceId: 'synthetic-source-a', revision: 1, api: 'openai-completions', model: 'synthetic-model-a', ownerSessionId: f.session.id, nativeSessionIdHash: 'a'.repeat(64), turnId: turn.id },
    httpStatus: 200, bodyState: 'ended', payloadObserved: true, bindingMatches: true,
    policy: { cacheWarming: 'off', cacheWarmingScope: 'extra_keepalive_only', providerCaching: 'unknown', promptCacheKey: { state: 'sent', hash: 'b'.repeat(64) },
      promptCacheRetention: { state: 'sent', value: '24h' }, promptCacheOptions: { state: 'unsupported' }, cacheControl: { state: 'omitted', count: 0, locations: [], ttl: [] },
      supportBasis: 'installed_sdk_api', effect: 'wire_fields_do_not_prove_provider_cache_or_billing' },
    prefix: { hashScope: 'hmac_sha256_runtime', systemHash: 'c'.repeat(64), toolsHash: 'd'.repeat(64), messageHashes: ['e'.repeat(64)], messageCount: 1,
      hashesComplete: true, previousRequestId: null, commonPrefixMessages: null, change: 'baseline_unavailable', observedChanges: [], rootCause: 'unknown' },
    contextCoverage: { state: 'unknown', source: null, includedMessages: null, omittedMessages: null, includedToolResults: null, omittedToolResults: null, reasons: [] }, declaredChangeReasons: [],
    usage: { reported: true, complete: true, state: 'reported_complete', inputSemantics: 'prompt_includes_cache_read_and_write',
      counts: { prompt: 100, fresh: 55, read: 40, write: 5, output: 10 }, rawFieldPresence: ['prompt_tokens', 'prompt_tokens_details.cached_tokens'], breakdownComplete: true,
      conflicting: false, protocolTerminal: true, cacheHitRatio: 0.4, cacheHitEvidence: 'provider_reported_hit', ttft: { clientFirstTextMs: 25, cacheEffect: 'unknown' },
      billing: { state: 'unknown', reason: 'provider_billing_not_observed' } }, headers: { authorization: 'PRIVATE_SYNTHETIC_CACHE_HEADER' }, payload: 'PRIVATE_SYNTHETIC_CACHE_PAYLOAD' };
  emit({ kind: 'request_observation', observation: { ...cache, bodyState: 'not_started', usage: { reported: false, complete: false } } });
  emit({ kind: 'request_observation', observation: cache });
  const partial = { ...cache, requestId: 'synthetic-request-partial', sequence: 2,
    usage: { ...cache.usage, complete: false, state: 'reported_partial', cacheHitRatio: 0.9 } };
  emit({ kind: 'request_observation', observation: partial });
  emit({ kind: 'request_observation', observation: { ...cache, requestId: 'wrong-owner-request', identity: { ...cache.identity, ownerSessionId: 'other-owner' } } });
  // Exact synthetic turn aggregate; partial evidence keeps the hit ratio
  // unknown even though the raw reported read/write counts remain available.
  emit({ kind: 'usage', usageComplete: false, usage: { inputTokens: 110, outputTokens: 20, totalTokens: 220, cachedInputTokens: 80, cacheWriteInputTokens: 10,
    cacheAccounting: { version: 1, basis: 'provider_request_observer', requestCount: 2, coverageComplete: true, complete: false,
      promptInputTokens: 200, freshInputTokens: 110, cachedInputTokens: 80, cacheWriteInputTokens: 10,
      promptKnown: true, freshKnown: true, readKnown: true, writeKnown: true } } });
  const message = f.relay.getSession(f.session.id).messages.find(item => item.role === 'agent' && item.status === 'streaming');
  assert.equal(message.execution.webResults.length, 2);
  assert.equal(message.execution.webResults[0].ownerVerification, 'verified');
  assert.equal(message.execution.citations.length, 1);
  assert.equal(message.execution.cacheObservations.length, 2);
  assert.equal(message.execution.cacheObservations.find(row => row.requestId === partial.requestId).usage.cacheHitRatio, null);
  const complete = message.execution.cacheObservations.find(row => row.requestId === cache.requestId);
  assert.equal(complete.usage.cacheHitRatio, 0.4);
  assert.deepEqual(complete.usage.counts, { prompt: 100, fresh: 55, read: 40, write: 5, output: 10 });
  assert.equal(complete.policy.promptCacheRetention.value, '24h');
  assert.equal(complete.policy.cacheWarming, 'off'); assert.equal(complete.policy.cacheWarmingScope, 'extra_keepalive_only');
  assert.equal(complete.usage.ttft.clientFirstTextMs, 25); assert.equal(complete.usage.ttft.cacheEffect, 'unknown');
  assert.equal(complete.usage.billing.state, 'unknown');
  assert.equal(message.usage.cachedInputTokens, 80); assert.equal(message.usage.cacheAccounting.complete, false);
  const card = f.page.locator('[data-web-call="synthetic-web-call"]'); await card.waitFor();
  assert.match(await card.innerText(), /缓存结果|原始获取时间/);
  assert.match(await card.innerText(), /引用位置未知/); assert.match(await card.innerText(), /结果不完整/);
  assert.equal(await card.locator('time').first().getAttribute('datetime'), retrievedAt);
  assert.equal(await card.locator('time').nth(1).getAttribute('datetime'), web.cache.expiresAt);
  assert.equal(await card.locator('[data-web-source]').count(), 1);
  assert.doesNotMatch(await card.innerText(), /PRIVATE_SYNTHETIC|WRONG_OWNER_QUERY|WRONG_TURN_QUERY|UNSAFE_SOURCE/);
  const link = card.locator('a[data-web-source="synthetic-source-1"]');
  assert.equal(await link.getAttribute('href'), sourceUrl); assert.match(await link.getAttribute('rel'), /noopener/);
  // The click is real; the destination document is fulfilled locally so this
  // proves link behavior without accessing any external site or source account.
  await f.context.route(sourceUrl, route => route.fulfill({ status: 200, contentType: 'text/html', body: '<p>SYNTHETIC_LOCAL_SOURCE_DOCUMENT</p>' }));
  const opened = f.page.waitForEvent('popup'); await link.click(); const popup = await opened;
  await popup.getByText('SYNTHETIC_LOCAL_SOURCE_DOCUMENT', { exact: true }).waitFor(); await popup.close();
  await f.page.locator('[data-web-call="synthetic-failed-fetch"]').filter({ hasText: 'WEB_FETCH_FAILED' }).waitFor();
  async function assertNoCacheDiagnostics() {
    assert.equal(await f.page.locator('.am-cache,.am-cache-summary,.am-cache-details,[data-cache-request]').count(), 0, 'cache diagnostics have no chat markup');
    assert.equal(await f.page.locator('button[data-key$=":cache-diagnostics"],button[data-key$=":cache-observations"]').count(), 0);
    assert.doesNotMatch(await f.page.locator('body').innerText(), /HMAC|prompt_cache_key|prompt_cache_retention|实际 wire 参数|高级缓存与请求诊断|缓存·暂无数据|缓存命中率|保温关闭仅影响额外保活/);
  }
  await assertNoCacheDiagnostics();
  const screenshotDir = path.join(os.tmpdir(), 'mh-cache-ui-test');
  fs.mkdirSync(screenshotDir, { recursive: true });
  await card.scrollIntoViewIfNeeded();
  await f.page.screenshot({ path: path.join(screenshotDir, 'cache-no-chat-diagnostics.png') });
  adapter.end('completed'); await until(() => !f.relay.getSession(f.session.id).busy);
  await f.page.locator('.am [data-tip*="缓存 80"]').waitFor();
  const usageResponse = await fetch(f.origin + '/api/usage'); assert.equal(usageResponse.status, 200);
  const usage = await usageResponse.json();
  assert.equal(usage.totals.cachedInputTokens, 80); assert.equal(usage.totals.cacheWriteInputTokens, 10);
  assert.equal(usage.totals.cacheHitUnknownTurns, 1);
  await f.page.reload(); await f.page.locator('[data-web-call="synthetic-web-call"]').waitFor();
  await assertNoCacheDiagnostics();
  const restored = await f.page.evaluate(({ sid, mid }) => {
    const message = MH.model.session(sid)?.messages?.find(row => row.id === mid);
    return { observations: message?.execution?.cacheObservations, usage: message?.usage };
  }, { sid: f.session.id, mid: message.id });
  assert.equal(restored.observations.length, 2);
  assert.equal(restored.observations.find(row => row.requestId === cache.requestId).usage.cacheHitRatio, 0.4);
  assert.equal(restored.observations.find(row => row.requestId === partial.requestId).usage.cacheHitRatio, null);
  assert.equal(restored.usage.cachedInputTokens, 80);
  await f.page.locator('.am [data-tip*="缓存 80"]').waitFor();
  assert.equal(await f.page.locator('[data-web-call]').count(), 2);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
  t.diagnostic('Current synthetic screenshot: .artifacts/mh-cache-ui-20261116/cache-no-chat-diagnostics.png. Earlier cache-compact/cache-diagnostics images are superseded, not this contract. No live instance, source fetch or model call.');
});

