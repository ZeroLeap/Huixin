'use strict';

// Real Chrome, the real page (all of v05/index.html), the real backend (relay +
// HTTP server) on a random port with a temp data directory and a synthetic
// engine. Covers what unit tests cannot: session patches over a real
// EventSource, and the polled session list, as the page actually uses them.
//
// The browser only reaches the endpoints the test needs. Everything else
// under /api/ (native history, CLI versions, connections, git, ...) is
// answered in the browser with 404 and never reaches the backend, so nothing
// on this machine outside the temp directory is read. Writes nothing to the
// repository.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');
const { createRelay } = require('../app/lib/relay');
const { createAppServer } = require('../app/lib/http');

const CHROME = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const ALLOWED = [/^\/api\/state$/, /^\/api\/health$/, /^\/api\/sessions$/, /^\/api\/sessions\/[^/]+$/, /^\/api\/sessions\/[^/]+\/events$/,
  /^\/api\/tasks$/, /^\/api\/workflows$/, /^\/api\/prompts$/];

function heldEngine() {
  const engine = {
    kind: 'grok', onEvent: null, release: null,
    async start() {}, async initialize() {}, async close() {},
    pickAuthMethod() { return null; },
    async sessionNew() { return { sessionId: 'native_1' }; },
    async sessionLoad() {},
    sessionPrompt() { return new Promise((resolve) => { engine.release = () => resolve({ stopReason: 'end_turn' }); engine.started(); }); },
  };
  engine.ready = new Promise((resolve) => { engine.started = resolve; });
  return engine;
}
const chunk = (engine, text) => engine.onEvent({ type: 'notification', method: 'session/update', params: {
  sessionId: 'native_1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });

test('the page follows a streaming turn through session patches and polls the list without downloading it', { timeout: 90000, skip: !fs.existsSync(CHROME) && 'Chrome not found (set MH_CHROME_PATH)' }, async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-e2e-'));
  const engine = heldEngine();
  const relay = createRelay({
    dataDir, libraryHome: dataDir, integrationEnv: {},
    nativeHistory: {home: dataDir, roots:{codex:[],grok:[],claude:[],kimi:[],kimi2:[],pi:[],dsh:[]}},
    resolveEngines: () => [{ id: 'grok', name: 'Grok', found: true }],
    createGrok: (opts) => { engine.onEvent = opts.onEvent; return engine; },
    artifactTimer: false, schedules: { timer: false }, skillRoots: [], mcpSources: [],
  });
  const server = createAppServer({ relay, publicDir: path.join(__dirname, '..', 'v05'), port: 0 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser = null;
  t.after(async () => {
    if (browser) await browser.close().catch(() => {});
    if (engine.release) engine.release();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await relay.close().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // A session with history, so that a full copy is visibly larger than a patch or a light list.
  const session = relay.createSession({ project: path.join(dataDir, 'proj'), engine: 'grok' });
  const stored = relay.store.state.sessions[session.id];
  for (let i = 0; i < 40; i += 1) stored.messages.push({ id: 'old_' + i, role: i % 2 ? 'agent' : 'user', status: 'completed', text: 'OLD_HISTORY_' + i + ' ' + 'x'.repeat(5000), createdAt: relay.now() });
  relay.touchSession(stored);
  const other = relay.createSession({ project: path.join(dataDir, 'proj'), engine: 'grok' });

  browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking'] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const pageErrors = [], apiCalls = [], blocked = [], external = [], requested = [];
  const until = async (check, what) => {
    const deadline = Date.now() + 15000;
    while (!check()) { if (Date.now() > deadline) throw new Error('timed out waiting for ' + what); await new Promise((resolve) => setTimeout(resolve, 50)); }
  };
  page.on('request', (request) => requested.push(request.url()));
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('response', (response) => {
    const url = new URL(response.url());
    if (url.origin !== origin || !url.pathname.startsWith('/api/')) return;
    const size = Number(response.headers()['content-length'] || 0);
    const call = { method: response.request().method(), path: url.pathname, query: url.search, status: response.status(), size };
    if (url.pathname === '/api/sessions') call.readList = () => response.json();
    apiCalls.push(call);
  });
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) { external.push(url.href); return route.abort(); }
    if (!url.pathname.startsWith('/api/')) return route.continue();
    if (route.request().method() === 'GET' && ALLOWED.some((pattern) => pattern.test(url.pathname))) return route.continue();
    blocked.push(route.request().method() + ' ' + url.pathname);
    return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'not available in this test' }) });
  });

  await page.goto(origin + '/#/task/' + encodeURIComponent(session.id), { waitUntil: 'load' });
  await page.waitForFunction((id) => window.MH && MH.model && MH.model.ready && !!MH.model.session(id), session.id);
  await page.waitForFunction(() => document.body.innerText.includes('OLD_HISTORY_39'));

  // The page subscribes to the open session and asks for patches (may also include knownRev for hydrated skip).
  await until(() => requested.some((raw) => {
    try {
      const u = new URL(raw);
      return u.pathname === '/api/sessions/' + session.id + '/events'
        && u.searchParams.get('patch') === '1'
        && u.searchParams.get('childPatch') === '1';
    } catch (_) { return false; }
  }), 'the patch subscription');

  // A turn starts on the backend (as if sent from another window) and streams.
  const sending = relay.send(session.id, 'synthetic question');
  await engine.ready;
  await page.waitForFunction((id) => { const s = MH.model.session(id); return !!s && s.busy === true; }, session.id);
  const before = apiCalls.length;
  for (let i = 0; i < 30; i += 1) {
    chunk(engine, 'STREAM_PART_' + i + ' ');
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  await page.waitForFunction((id) => {
    const s = MH.model.session(id); const last = s && s.messages[s.messages.length - 1];
    return !!last && last.role === 'agent' && String(last.text || '').includes('STREAM_PART_29');
  }, session.id);
  await page.waitForFunction(() => document.body.innerText.includes('STREAM_PART_29'));
  assert.equal(await page.locator('.am.is-live .am-stage').count(), 0);
  assert.equal(await page.locator('.am.is-live [data-live-since]').count(), 1);

  // What the page holds is exactly what the backend holds.
  const inPage = await page.evaluate((id) => JSON.parse(JSON.stringify(MH.model.session(id))), session.id);
  const onServer = JSON.parse(JSON.stringify(relay.getSession(session.id)));
  assert.equal(inPage.rev, onServer.rev);
  assert.deepEqual(inPage.messages.map((m) => m.id), onServer.messages.map((m) => m.id));
  assert.equal(inPage.messages.at(-1).text, onServer.messages.at(-1).text);
  assert.equal(inPage.messages.length, 42);

  // While it streamed, the page polled (busy: every 2 s). Wait for two polls, then look at what they cost.
  await until(() => apiCalls.slice(before).filter((call) => call.path === '/api/sessions').length >= 2, 'two polls of the session list');
  const during = apiCalls.slice(before);
  const lists = during.filter((call) => call.path === '/api/sessions');
  assert.ok(lists.length >= 2);
  const expectedIds = [session.id, other.id].sort();
  for (const call of lists) {
    assert.equal(call.status, 200);
    const query = new URLSearchParams(call.query);
    query.sort();
    assert.equal(query.toString(), 'includeChildren=1&light=1&summary=local');
    assert.ok(call.size > 0 && call.size < 2000, 'a light list is small: ' + call.size);
    const body = await call.readList();
    assert.deepEqual(body.sessions.map(row => row.id).sort(), expectedIds);
    assert.deepEqual(body.summaries.map(row => row.id).sort(), expectedIds);
    assert.ok(body.sessions.every(row => row.light === true && !Object.hasOwn(row, 'messages')));
    for (const summary of body.summaries) {
      assert.equal(summary._summary, true);
      assert.deepEqual(summary.messages, []);
    }
    assert.ok(!JSON.stringify(body).includes('OLD_HISTORY_'), 'polling must not transfer seeded conversation text');
  }
  const fullReads = during.filter((call) => call.path === '/api/sessions/' + session.id);
  assert.equal(fullReads.length <= 2, true, 'the open session is not re-downloaded on every poll: ' + fullReads.length);
  // (The page also records "seen" state with PATCH /api/ui, which this test answers in the browser.)
  assert.deepEqual(during.filter((call) => call.path.startsWith('/api/sessions') && call.method !== 'GET'), [], 'reading sessions never writes');

  // The turn ends; the page sees the final state.
  engine.release(); engine.release = null;
  await sending;
  await page.waitForFunction((id) => { const s = MH.model.session(id); return !!s && s.busy === false && s.messages[s.messages.length - 1].status === 'completed'; }, session.id);
  await page.waitForFunction(() => !document.querySelector('.am [data-live-since]'));
  assert.equal(await page.evaluate((id) => MH.model.session(id).rev, session.id), relay.getSession(session.id).rev);

  // A change made elsewhere to a session the page is not subscribed to arrives through the poll.
  relay.patchSession(other.id, { title: 'RENAMED_ELSEWHERE' });
  await page.evaluate(() => MH.model.kick());
  await page.waitForFunction((id) => { const s = MH.model.session(id); return !!s && s.title === 'RENAMED_ELSEWHERE'; }, other.id);

  const child = relay.createSession({ parentSessionId:session.id, project:stored.project, engine:'grok' });
  const laneSession = relay.getSession(child.id);
  laneSession.messages = [{id:'old',role:'user',text:'unchanged'}, {id:'live',role:'agent',text:'first',status:'streaming'}];
  relay.touchSession(laneSession); relay.emitSession(laneSession);
  await page.waitForFunction(id => MH.model.children.get(id)?.messages?.[1]?.text === 'first', child.id);
  const original = await page.evaluateHandle(id => MH.model.children.get(id).messages[0], child.id);
  laneSession.messages[1].text = 'child patch arrived';
  relay.touchSession(laneSession); relay.emitSessionSoon(laneSession, 'live', {now:true});
  await page.waitForFunction(id => MH.model.children.get(id)?.messages?.[1]?.text === 'child patch arrived', child.id);
  assert.ok(await original.evaluate((message,id) => MH.model.children.get(id).messages[0] === message, child.id),
    'the parent subscription receives an incremental child update without replacing unchanged history');
  await original.dispose();

  assert.deepEqual(pageErrors, []);
  assert.deepEqual(external, []);
  t.diagnostic('api calls: ' + apiCalls.length + ', blocked in browser: ' + new Set(blocked).size + ' distinct endpoints');
});
