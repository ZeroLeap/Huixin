'use strict';

// Use the real desktop web model, HTTP router, relay and history readers. Only
// synthetic source files are visible, and no CLI, login probe or external fetch
// is allowed. The model's unrelated periodic jobs do not run in this fixture.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const child = require('node:child_process');
const noop = () => {};
const lines = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
const id = '902eaf04-5555-4444-9999-cacd43ded209';

async function fixture(t) {
  const tmp = fs.mkdtempDisposableSync(path.join(fs.realpathSync.native(os.tmpdir()), 'huixin-first-history-'));
  const home = path.join(tmp.path, 'home'), dataDir = path.join(tmp.path, 'data'), project = path.join(tmp.path, 'workspace');
  for (const folder of [home, dataDir, project]) fs.mkdirSync(folder);
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR']) {
    const previous = process.env[key];
    process.env[key] = ['HOME', 'USERPROFILE'].includes(key) ? home : path.join(home, key);
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const forbidden = [], requests = [];
  const deny = () => { const failure = Error('Local history test attempted an external operation'); forbidden.push(failure.stack); throw failure; };
  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) t.mock.method(child, name, deny);
  const localFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', deny);
  const { createRelay } = require('../app/lib/relay');
  const { createAppServer } = require('../app/lib/http');
  const { createMemoryVault } = require('../app/lib/model-sources');
  const vault = createMemoryVault();
  vault.get = deny;
  const scanner = { peek: () => [], status: () => ({ scanning: false }), subscribe: () => noop, close: noop, scan: deny };
  const relay = createRelay({
    dataDir, nativeHistory: { home, env: {} }, skillRoots: [], mcpSources: [], noModelCalls: true,
    engineScanner: scanner, harnessScanner: scanner, modelSourceVault: vault, antigravityAccountVault: vault,
    createCodex: deny, createGrok: deny, artifactTimer: false, schedules: { timer: false },
  });
  const server = createAppServer({ relay, publicDir: path.join(tmp.path, 'public'), port: 0, noModelCalls: true });
  t.after(async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await relay.close();
    tmp.remove();
    assert.deepEqual(forbidden, []);
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  async function request(method, route, body) {
    const url = new URL(route, origin);
    if (url.origin !== origin) return deny();
    requests.push({ method, route, body });
    if (method === 'GET' && url.pathname === '/api/connections') return { connections: [] };
    if (method === 'GET' && url.pathname === '/api/harnesses') return { harnesses: [] };
    if (method !== 'GET' && !(method === 'POST' && /^\/api\/native-sessions\/nh_[a-f0-9]{64}\/reference$/.test(url.pathname))) return deny();
    if (!/^\/api\/(?:state|health|prompts|native-sessions(?:\/.*)?)$/.test(url.pathname)) return deny();
    const response = await localFetch(url, { method, redirect: 'error', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body) });
    assert.ok(response.ok, method + ' ' + route + ': ' + response.status);
    return response.json();
  }

  const MH = { state: { route: { name: 'home', params: {} } }, on: noop, emit: noop, save: noop,
    api: { get: route => request('GET', route), post: (route, body) => request('POST', route, body),
      qs: values => '?' + new URLSearchParams(Object.entries(values).filter(([, value]) => value != null)) } };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../v05/js/model.js'), 'utf8'), {
    window: { MH }, document: { hidden: false, addEventListener: noop }, localStorage: { getItem: () => null },
    requestAnimationFrame: f => f(), setTimeout: noop, clearTimeout: noop, setInterval: noop, clearInterval: noop,
    URLSearchParams, console,
  });
  const model = MH.model;
  model.kick = noop; // Selecting a reference otherwise starts unrelated task polling.
  async function boot() {
    await model.boot({ deferBackground: true });
    assert.equal(model.ready, true);
    assert.equal(model.sessions.length, 0);
    assert.equal(model.projects.length, 0);
    assert.equal(model.nativeSessionsLoading, false);
    model.startBackgroundAfterBoot();
    assert.equal(model.nativeSessionsLoading, true); // must be scheduled by boot itself
    await model.loadNativeSessions(); // share the in-flight request
    assert.equal(requests.filter(r => r.route.startsWith('/api/native-sessions')).length, 1);
    assert.equal(requests.some(r => r.method !== 'GET'), false);
    assert.equal(Object.keys(relay.store.state.sessions).length, 0);
    assert.equal(Object.keys(relay.store.state.projects).length, 0);
    assert.equal(model.nativeSessionGroupsLoaded, true);
  }
  const write = (name, rows) => {
    const file = path.join(home, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, lines(rows));
    return file;
  };
  const codex = () => write('.codex/sessions/2026/10/25/rollout-' + id + '.jsonl', [
    { type: 'session_meta', payload: { cwd: project, id, source: 'cli' } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'Synthetic Codex prompt' } },
    { type: 'event_msg', payload: { type: 'agent_message', message: 'Synthetic Codex reply' } },
  ]);
  return { boot, model, relay, requests, request, dataDir, home, project, write, codex };
}

test('a blank desktop starts empty, then a forced scan sees files created after startup', async t => {
  const { boot, model, codex, requests, relay } = await fixture(t);
  await boot();
  assert.equal(model.nativeSessions.length, 0);
  assert.equal(model.sidebarProjectGroups().length, 0);
  codex();
  await model.loadNativeSessions({ force: true });
  assert.ok(requests.some(r => /\/api\/native-sessions\?.*refresh=1/.test(r.route)));
  assert.deepEqual(Array.from(model.nativeSessions, item => item.engine), ['codex']);
  assert.equal(model.sidebarProjectGroups().length, 1);
  assert.equal(Object.keys(relay.store.state.sessions).length, 0);
});

test('an older agent absent from the first 30 entries remains discoverable in the project sidebar', async t => {
  const { boot, model, project, write, relay } = await fixture(t);
  const file = write('.claude/projects/test/' + id + '.jsonl', [
    { sessionId: id, cwd: project, type: 'user', uuid: 'u', parentUuid: null, message: { role: 'user', content: 'An older session' } },
  ]);
  const earlier = new Date('2022-01-01T00:00:00Z');
  fs.utimesSync(file, earlier, earlier);
  for (let n = 0; n < 31; n++) {
    write('.codex/sessions/rollout-' + n + '.jsonl', [
      { type: 'session_meta', payload: { cwd: project, id: 'codex-' + n, source: 'cli' } },
      { type: 'event_msg', payload: { type: 'user_message', message: 'Recent question ' + n } },
    ]);
  }
  await boot();
  assert.equal(model.nativeSessions.length, 30);
  assert.ok(model.nativeSessions.every(item => item.engine === 'codex'));
  const folder = model.sidebarProjectGroups()[0];
  assert.equal(folder.nativeCount, 32);
  const bucket = () => model.sidebarProjectAgentGroups(folder).find(group => group.engine === 'claude');
  assert.equal(bucket().count, 1);
  await model.loadNativeSessionGroupEngine(folder.nativeKey, 'claude');
  assert.equal(bucket().rows[0].native.nativeId, id);
  await model.loadNativeSessions({ more: true });
  assert.equal(model.nativeSessions.length, 32);
  assert.equal(new Set(model.nativeSessions.map(row => row.id)).size, 32);
  assert.equal(Object.keys(relay.store.state.sessions).length, 0);
});

test('first boot groups native sources, references by identity and reads new messages without editing originals', async t => {
  const { boot, model, relay, requests, request, dataDir, project, write, home, codex } = await fixture(t);
  const original = codex();
  // Intentionally share a native ID: distinct providers must not be merged.
  write('.claude/projects/test/' + id + '.jsonl', [
    { sessionId: id, cwd: project, type: 'user', uuid: 'u', parentUuid: null, message: { role: 'user', content: 'Synthetic Claude prompt' } },
    { sessionId: id, cwd: project, type: 'assistant', uuid: 'a', parentUuid: 'u', message: { role: 'assistant', content: 'Synthetic Claude reply' } },
  ]);
  write('.gemini/antigravity/brain/agy-local/.system_generated/logs/transcript_full.jsonl', [
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Synthetic Antigravity log' },
  ]);
  write('.gemini/tmp/test/chats/session-example.json', [
    { sessionId: 'gemini-separate', messages: [{ type: 'user', content: 'Not an Antigravity log' }] },
  ]);
  const snapshot = () => fs.readdirSync(home, { recursive: true }).sort().map(name => {
    const file = path.join(home, name), info = fs.lstatSync(file);
    return info.isFile() ? [name, info.mtimeMs, fs.readFileSync(file, 'utf8')] : [name];
  });
  const before = snapshot();
  await boot();
  const rows = Object.fromEntries(model.nativeSessions.map(row => [row.engine, row]));
  assert.deepEqual(Object.keys(rows).sort(), ['antigravity', 'claude', 'codex']);
  const gemini = await request('GET', '/api/native-sessions?engine=gemini');
  assert.deepEqual(gemini.items, []);
  assert.equal(gemini.statuses[0].status, 'unsupported');
  assert.equal(rows.antigravity.nativeId, 'agy-local');
  assert.equal(rows.antigravity.canResume, false);
  assert.notEqual(rows.claude.id, rows.codex.id);
  assert.equal(rows.claude.projectKey, rows.codex.projectKey);
  const projectGroup = () => model.sidebarProjectGroups().find(g => g.nativeKey === rows.codex.projectKey);
  assert.equal(projectGroup().nativeCount, 2);
  await model.loadNativeSessionGroup(rows.codex.projectKey);
  assert.deepEqual(Array.from(model.sidebarProjectAgentGroups(projectGroup()), g => g.engine).sort(), ['claude', 'codex']);
  assert.equal(requests.some(r => r.route.includes('/messages') || r.method !== 'GET'), false);

  const [first, again] = await Promise.all([model.referenceNativeSession(rows.codex.id), model.referenceNativeSession(rows.codex.id)]);
  assert.equal(first.id, again.id);
  assert.equal(requests.filter(r => r.method === 'POST').length, 1);
  assert.equal(first.nativeHistories.codex.mode, 'reference');
  assert.equal(model.nativeSessionLink(rows.codex).id, first.id);
  assert.ok(!model.nativeSessionLink(rows.claude));
  assert.equal(model.sidebarProjectRows(projectGroup()).length, 2);
  const page = await model.selectNativeTranscript(first.id, rows.codex.id);
  assert.deepEqual(Array.from(page.messages, m => m.text), ['Synthetic Codex prompt', 'Synthetic Codex reply']);
  const claude = await model.referenceNativeSession(rows.claude.id);
  assert.notEqual(first.id, claude.id);
  assert.equal((await model.selectNativeTranscript(claude.id, rows.claude.id)).messages.at(-1).text, 'Synthetic Claude reply');
  const agy = await model.referenceNativeSession(rows.antigravity.id);
  assert.equal(model.nativeHistoryReadOnly(agy, 'antigravity'), true);
  assert.throws(() => relay.assertNativeHistoryWritable(agy, 'antigravity'), error => error.statusCode === 409);
  assert.deepEqual(snapshot(), before);

  fs.appendFileSync(original, lines([{ type: 'event_msg', payload: { type: 'user_message', message: 'Synthetic external turn' } }]));
  const after = snapshot();
  await model.loadNativeSessions({ force: true });
  await model.loadNativeSessionGroup(rows.codex.projectKey);
  const refreshed = await model.loadNativeTranscript(first.id, { refresh: true });
  assert.equal(refreshed.messages.at(-1).text, 'Synthetic external turn');
  assert.equal((await model.referenceNativeSession(rows.codex.id)).id, first.id);
  assert.equal(model.sidebarProjectRows(projectGroup()).length, 2);
  assert.equal(Object.keys(relay.store.state.sessions).length, 3);
  assert.equal(Object.keys(relay.store.state.tasks).length, 0);
  assert.ok(Object.values(relay.store.state.sessions).every(s => !s.messages.length));
  assert.doesNotMatch(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'), /Synthetic (Codex reply|Claude reply|external turn)/);
  assert.deepEqual(snapshot(), after);
});
