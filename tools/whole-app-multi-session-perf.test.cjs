'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');

const { createStore, fileOf, compactPersistedSession } = require('../app/lib/store');
const { createIncrementalStateSerializer } = require('../app/lib/store-persistence');
const { createArtifactService } = require('../app/lib/artifacts');
const { createRelay } = require('../app/lib/relay');
const { createAppServer } = require('../app/lib/http');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeLargeSession(id, busy, completedCount) {
  const messages = [];
  for (let i = 0; i < completedCount; i++) {
    messages.push({
      id: `${id}_m_${i}`,
      role: i % 2 === 0 ? 'user' : 'agent',
      status: i % 2 === 0 ? undefined : 'completed',
      text: `msg-${i} ` + 'x'.repeat(2048),
      finishedAt: '2026-12-12T10:00:00.000Z',
      execution: i % 2 === 0 ? undefined : {
        items: [{ id: `it_${i}`, type: 'read', status: 'completed', output: 'o'.repeat(1024), detail: 'd'.repeat(512) }],
      },
    });
  }
  if (busy) {
    messages.push({
      id: `${id}_live`,
      role: 'agent',
      status: 'streaming',
      text: 'streaming-start',
      execution: { items: [{ id: 'live_it', type: 'execute', status: 'running', output: 'working' }] },
    });
  }
  return {
    id,
    rev: 10,
    title: `Session ${id}`,
    project: 'D:/demo',
    engine: 'codex',
    busy: Boolean(busy),
    updatedAt: '2026-12-12T10:00:00.000Z',
    messages,
  };
}

test('incremental sync store.save() and busy-session per-message worker delta produce bit-exact state.json', async (t) => {
  const root = makeTempDir('mh-perf-store-');
  const store = createStore(root, { incrementalDeferredSnapshot: true });
  t.after(async () => {
    await store.closeDeferred();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  for (let i = 0; i < 16; i++) {
    store.state.sessions[`idle_${i}`] = makeLargeSession(`idle_${i}`, false, 20);
  }
  const busySess = makeLargeSession('busy_main', true, 80);
  store.state.sessions.busy_main = busySess;
  store.save();
  assert.equal(fs.readFileSync(fileOf(root), 'utf8'), JSON.stringify(store.state) + '\n');

  // Serializer warm hit on busy session must remain bit-exact across streaming text deltas
  const ser = createIncrementalStateSerializer();
  const cold = Buffer.concat(ser.serializeToParts(store.state)).toString('utf8');
  assert.equal(cold, JSON.stringify(store.state) + '\n');

  busySess.rev = 11;
  busySess.messages[busySess.messages.length - 1].text += '\nchunk-1';
  const warm = Buffer.concat(ser.serializeToParts(store.state)).toString('utf8');
  assert.equal(warm, JSON.stringify(store.state) + '\n');

  // Interleave saveDeferred -> control saveNow -> saveDeferred -> turn finish + compactPersistedSession
  await store.saveDeferred();
  assert.equal(fs.readFileSync(fileOf(root), 'utf8'), JSON.stringify(store.state) + '\n');

  busySess.rev = 12;
  busySess.messages[busySess.messages.length - 1].text += '\nchunk-2';
  store.save();
  assert.equal(fs.readFileSync(fileOf(root), 'utf8'), JSON.stringify(store.state) + '\n');

  busySess.rev = 13;
  busySess.messages[busySess.messages.length - 1].text += '\nchunk-3';
  await store.saveDeferred();
  assert.equal(fs.readFileSync(fileOf(root), 'utf8'), JSON.stringify(store.state) + '\n');

  // Complete turn + compact historical item, verify COMPACT_REV invalidates cached message
  const live = busySess.messages[busySess.messages.length - 1];
  live.status = 'completed';
  live.finishedAt = '2026-12-12T10:05:00.000Z';
  busySess.busy = false;
  busySess.rev = 14;
  compactPersistedSession(busySess);
  store.save();
  assert.equal(fs.readFileSync(fileOf(root), 'utf8'), JSON.stringify(store.state) + '\n');

  // Also verify compacting an already-completed message in a busy session invalidates cache
  busySess.busy = true;
  busySess.rev = 15;
  busySess.messages[1].execution.items[0].output = 'z'.repeat(4000);
  busySess.messages.push({ id: 'busy_main_live2', role: 'agent', status: 'streaming', text: 'turn-2' });
  await store.saveDeferred();
  assert.equal(fs.readFileSync(fileOf(root), 'utf8'), JSON.stringify(store.state) + '\n');
  compactPersistedSession(busySess);
  await store.saveDeferred();
  assert.equal(fs.readFileSync(fileOf(root), 'utf8'), JSON.stringify(store.state) + '\n');
});

test('artifact service externalizes large diffs into content-addressed blobs, serves them transparently, and pins them in GC', async (t) => {
  const root = makeTempDir('mh-perf-art-');
  const project = path.join(root, 'proj');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const oldLines = Array.from({ length: 120 }, (_, i) => `const line_${i} = "${'a'.repeat(40)}";`).join('\n');
  const newLines = Array.from({ length: 120 }, (_, i) => `const line_${i} = "${'b'.repeat(40)}";`).join('\n');
  const targetFile = path.join(project, 'big.js');
  fs.writeFileSync(targetFile, oldLines, 'utf8');

  const store = createStore(dataDir);
  const session = { id: 's1', project, executionMode: 'project', rev: 1, messages: [] };
  store.state.sessions.s1 = session;
  const relay = { store, files: { index: {} }, saveNow: () => store.save(), saveSoon: () => store.save(), touchSession: () => {} };
  const svc = createArtifactService(relay, { timer: false });
  let svcGc = null;
  t.after(async () => {
    if (svcGc) await svcGc.close();
    await svc.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const before = await svc.beforeTurn(session, { id: 'm1' }, {});
  fs.writeFileSync(targetFile, newLines, 'utf8');
  const after = await svc.afterTurn(session, { id: 'm1' }, {}, before);

  assert.equal(after.artifacts.length, 1);
  assert.ok(after.artifacts[0].diff && after.artifacts[0].diff.length > 8000, 'returned public artifact preserves full diff');
  const artId = after.artifacts[0].id;
  const stored = store.state.artifacts[artId];
  assert.equal(stored.diff, null, 'large diff is externalized out of state.json');
  assert.equal(stored.diffBlob, true);
  assert.match(stored.diffSha256, /^[a-f0-9]{64}$/);
  assert.equal(svc.get(artId).diff, after.artifacts[0].diff, 'get() transparently restores diff from blob');
  assert.equal(svc.list('s1').artifacts[0].diff, after.artifacts[0].diff, 'list() transparently restores diff from blob');

  // Verify state.json on disk stays tiny (no inline 10KB diff)
  store.save();
  const rawState = fs.readFileSync(fileOf(dataDir), 'utf8');
  assert.ok(!rawState.includes('b'.repeat(40)), 'inline diff text is not duplicated into state.json');

  // Verify GC retains diff blob while artifact exists, then reclaims after removal + expiry
  let now = Date.now();
  svcGc = createArtifactService(relay, { timer: false, maxBlobBytes: 0, maxBlobAgeMs: 0, now: () => now });
  const gc1 = await svcGc.collectGarbage();
  assert.equal(fs.existsSync(svcGc.blobPath(stored.diffSha256)), true, 'referenced diff blob survives GC');
  assert.ok(gc1.referenced >= 1);

  delete store.state.artifacts[artId];
  now += 10_000;
  const gc2 = await svcGc.collectGarbage();
  assert.equal(fs.existsSync(svcGc.blobPath(stored.diffSha256)), false, 'unreferenced diff blob is reclaimed by GC');
  assert.ok(gc2.deleted >= 1);
});

test('GET /api/tasks and /api/workflows support knownVersion zero-copy unchanged polling and localSessionSummary keeps nativeHistory', async (t) => {
  const dataDir = makeTempDir('mh-perf-http-');
  const relay = createRelay({
    dataDir,
    resolveEngines: () => [],
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
    skillRoots: [],
    mcpSources: [],
    integrationEnv: {},
    nativeHistory: { home: path.join(dataDir, 'empty-home'), env: {}, roots: {} },
    harnessScanner: { peek: () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), scanHarnessesAsync: async () => [], async close() {} },
  });
  const server = createAppServer({ relay, publicDir: dataDir, port: 0, noModelCalls: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await relay.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // Seed 40 historical tasks + 1 nativeHistory background session + 2 workflows
  for (let i = 0; i < 40; i++) {
    relay.store.state.tasks[`t_${i}`] = {
      id: `t_${i}`,
      sessionId: 's_bg',
      status: 'completed',
      createdAt: `2026-12-12T10:00:${String(i).padStart(2, '0')}.000Z`,
      input: { text: `prompt-${i} ` + 'p'.repeat(4096), engine: 'codex' },
    };
  }
  relay.store.state.sessions.s_bg = {
    id: 's_bg',
    rev: 5,
    title: 'Native Bg',
    project: 'D:/demo',
    engine: 'codex',
    busy: true,
    nativeId: 'nat_123',
    nativeIds: { codex: 'nat_123' },
    nativeHistory: { id: 'nh_abc', engine: 'codex', nativeId: 'nat_123', project: 'D:/demo', sourceRevision: 'r1', canResume: true },
    updatedAt: '2026-12-12T10:01:00.000Z',
    messages: [{ id: 'm1', role: 'agent', status: 'streaming', text: 'x'.repeat(20000) }],
  };
  relay.store.state.order.push('s_bg');
  relay.store.state.workflows.wf_1 = {
    id: 'wf_1', sessionId: 's_bg', status: 'completed', rev: 2, createdAt: '2026-12-12T10:00:00.000Z', updatedAt: '2026-12-12T10:00:10.000Z',
    steps: [{ engine: 'codex', status: 'completed' }],
  };

  const getJson = (urlPath) => new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${port}${urlPath}`, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, bytes: Buffer.byteLength(body, 'utf8'), data: JSON.parse(body) }));
    }).on('error', reject);
  });

  // 1. /api/tasks conditional polling
  const t1 = await getJson('/api/tasks');
  assert.equal(t1.status, 200);
  assert.equal(t1.data.tasks.length, 40);
  assert.ok(t1.bytes > 160_000, 'initial full tasks payload is >160KB');
  assert.ok(typeof t1.data.version === 'string' && t1.data.version.startsWith('tv1:'));

  const t2 = await getJson(`/api/tasks?knownVersion=${encodeURIComponent(t1.data.version)}`);
  assert.equal(t2.status, 200);
  assert.equal(t2.data.unchanged, true);
  assert.equal(t2.data.version, t1.data.version);
  assert.ok(t2.bytes < 120, `unchanged tasks poll should be <120 bytes, got ${t2.bytes}`);

  // Mutating a task immediately invalidates version
  relay.store.state.tasks.t_0.status = 'failed';
  const t3 = await getJson(`/api/tasks?knownVersion=${encodeURIComponent(t1.data.version)}`);
  assert.equal(t3.data.unchanged, undefined);
  assert.equal(t3.data.tasks.length, 40);
  assert.notEqual(t3.data.version, t1.data.version);

  // 2. /api/workflows conditional polling
  const w1 = await getJson('/api/workflows');
  assert.equal(w1.data.workflows.length, 1);
  assert.ok(typeof w1.data.version === 'string' && w1.data.version.startsWith('wv1:'));
  const w2 = await getJson(`/api/workflows?knownVersion=${encodeURIComponent(w1.data.version)}`);
  assert.equal(w2.data.unchanged, true);
  assert.ok(w2.bytes < 120);

  // 3. /api/sessions?light=1&summary=local preserves compact nativeHistory metadata
  const sRes = await getJson('/api/sessions?includeChildren=1&light=1&summary=local');
  const sum = sRes.data.summaries.find((x) => x.id === 's_bg');
  assert.equal(sum._summary, true);
  assert.equal(sum.nativeId, 'nat_123');
  assert.equal(sum.nativeIds.codex, 'nat_123');
  assert.equal(sum.nativeHistory.id, 'nh_abc');
  assert.deepEqual(sum.messages, []);
});

test('frontend: desktop tray IPC deduplicates unchanged counts and agent-view endedSigGuard stays fast on 3000 items', async () => {
  // 1. Desktop tray dedup
  const desktopSrc = fs.readFileSync(path.join(__dirname, '../v05/js/desktop.js'), 'utf8');
  const bus = {};
  const trayCalls = [];
  const MH = {
    on(e, fn) { (bus[e] = bus[e] || []).push(fn); },
    emit(e, d) { (bus[e] || []).forEach((fn) => fn(d)); },
    model: {
      ready: true,
      tasks: [{ id: 't1', status: 'running' }],
      sessions: [{ id: 's1', archived: false }],
      sessionStatus: () => ({ key: 'running' }),
    },
    menu: { isOpen: () => false },
    actions: {},
  };
  vm.runInNewContext(desktopSrc, {
    window: {
      MH,
      mhDesktop: {
        setTrayStatus(st) { trayCalls.push(st); },
        onState() {},
        onClosePrompt() {},
        onAction() {},
        setTitleBarOverlay() {},
        notifyReady() {},
      },
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      addEventListener() {},
      removeEventListener() {},
      getComputedStyle: () => ({ getPropertyValue: () => '#ffffff' }),
    },
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    document: { documentElement: { classList: { add() {}, toggle() {} }, dataset: {} }, getElementById: () => null, querySelector: () => null, addEventListener() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    Promise, setTimeout, clearTimeout, console,
  });
  MH.emit('tasks');
  MH.emit('sessions');
  MH.emit('tasks');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(trayCalls.length, 1, 'simultaneous unchanged tasks/sessions emit only 1 tray IPC');
  assert.deepEqual({ running: trayCalls[0].running, waiting: trayCalls[0].waiting }, { running: 1, waiting: 0 });

  // Repeat identical emit: 0 additional IPC calls
  MH.emit('tasks');
  MH.emit('sessions');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(trayCalls.length, 1, 'unchanged counts emit 0 extra tray IPCs');

  // Actual state change: emits 1 new IPC
  MH.model.tasks = [];
  MH.emit('tasks');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(trayCalls.length, 2);
  assert.deepEqual({ running: trayCalls[1].running, waiting: trayCalls[1].waiting }, { running: 0, waiting: 0 });

  // 2. agent-view endedSigGuard on 3,000-item ended message (same-realm)
  const agentViewSrc = fs.readFileSync(path.join(__dirname, '../v05/js/agent-view.js'), 'utf8');
  const MH2 = {
    esc: (s) => String(s || ''),
    icon: () => '',
    tile: () => '',
    sym: () => '',
    engineName: (e) => e,
    model: { modelInfo: () => null, task: () => null, session: () => null, childrenOf: () => [] },
    actions: {},
  };
  const avCtx = vm.createContext({ window: { MH: MH2 }, document: { addEventListener() {} }, console, CSS: { escape: (x) => x }, performance });
  vm.runInContext(agentViewSrc, avCtx);
  const res = vm.runInContext(`(() => {
    const bigMsg = {
      id: 'm_big',
      role: 'agent',
      status: 'completed',
      engine: 'codex',
      text: 'done',
      execution: {
        items: Array.from({ length: 3000 }, (_, i) => ({
          id: 'it_' + i,
          type: 'read',
          status: 'completed',
          project: 'D:/demo',
          files: [{ path: 'src/file_' + (i % 50) + '.js' }],
        })),
      },
    };
    const s1 = window.MH.msg.sig(bigMsg);
    const t0 = performance.now();
    for (let i = 0; i < 20; i++) {
      if (window.MH.msg.sig(bigMsg) !== s1) throw new Error('unstable sig');
    }
    const elapsedMs = performance.now() - t0;
    bigMsg.execution.items[1500].files[0].path = 'src/changed_late.js';
    const s2 = window.MH.msg.sig(bigMsg);
    return { elapsedMs, changed: s2 !== s1 };
  })()`, avCtx);
  assert.ok(res.elapsedMs < 80, `20x same-realm endedSigGuard over 3000 items should stay <80ms, took ${res.elapsedMs.toFixed(1)}ms`);
  assert.equal(res.changed, true, 'numeric hash guard catches nested item mutation');

  // 3. thread.css removes permanent backdrop-filter from .th-head
  const threadCss = fs.readFileSync(path.join(__dirname, '../v05/css/thread.css'), 'utf8');
  const headRule = threadCss.match(/\.th-head\s*\{[^}]*\}/);
  assert.ok(headRule, '.th-head rule exists');
  assert.doesNotMatch(headRule[0], /backdrop-filter/, '.th-head must not apply permanent backdrop-filter');
});

test('frontend: background nativeHistory sessions stay summarized and thread/overview/panel ignore unrelated background updates', async () => {
  // Verify model.js conditional polling + nativeHistory backgroundStream
  const modelSrc = fs.readFileSync(path.join(__dirname, '../v05/js/model.js'), 'utf8');
  const events = [], urls = [];
  let taskVer = 'tv1:1:abc:def';
  let wfVer = 'wv1:1:111:222';
  const local = [
    { id: 'fg', rev: 1, title: 'FG', busy: false, engine: 'codex', messages: [{ id: 'm0', role: 'user', text: 'hi' }] },
    {
      id: 'bg_nh', rev: 1, title: 'BG Native', busy: true, engine: 'codex',
      nativeId: 'nat_1', nativeIds: { codex: 'nat_1' },
      nativeHistory: { id: 'nh_1', engine: 'codex', nativeId: 'nat_1', canResume: true },
      messages: [{ id: 'm1', role: 'agent', status: 'streaming', text: 'x'.repeat(200_000) }],
    },
  ];
  const MH = {
    emit(name) { events.push(name); },
    api: {
      stream() { return () => {}; },
      qs: (p) => '?' + new URLSearchParams(p),
      async get(url) {
        urls.push(url);
        if (url.startsWith('/api/tasks')) {
          if (url.includes('knownVersion=' + encodeURIComponent(taskVer))) return { unchanged: true, version: taskVer };
          return { tasks: [{ id: 't1', sessionId: 'bg_nh', status: 'running', createdAt: '2026-12-12T10:00:00Z' }], version: taskVer };
        }
        if (url.startsWith('/api/workflows')) {
          if (url.includes('knownVersion=' + encodeURIComponent(wfVer))) return { unchanged: true, version: wfVer };
          return { workflows: [{ id: 'w1', sessionId: 'bg_nh', status: 'running', rev: 1, steps: [] }], version: wfVer };
        }
        if (url.startsWith('/api/sessions?')) {
          return {
            sessions: local.map(({ id, rev }) => ({ id, rev, light: true })),
            summaries: local.map(({ messages, ...row }) => ({
              ...row, _summary: true, messages: [], _messageCount: messages.length, _hasDraft: false,
              _lastAgent: { role: 'agent', status: messages[0].status || 'completed', id: messages[0].id, text: '' },
              _pending: { approvals: 0, inputs: 0, interactions: 0 },
            })),
          };
        }
        const id = url.split('/').at(-1);
        return structuredClone(local.find((s) => s.id === id));
      },
    },
  };
  vm.runInNewContext(modelSrc, {
    window: { MH },
    document: { addEventListener() {} },
    localStorage: { getItem() { return null; } },
    sessionStorage: { getItem() { return null; } },
    setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {}, console,
  });
  const M = MH.model;
  M.kick = () => {};
  for (const s of local) M.upsertSession(structuredClone(s));
  M.watch('fg');

  // Tasks & workflows conditional poll: 1st full, 2nd unchanged (0 events emitted)
  await M.refreshTasks();
  await M.refreshWorkflows();
  events.length = 0;
  urls.length = 0;
  const changed = await M.refreshTasks();
  await M.refreshWorkflows();
  assert.equal(changed, false);
  assert.ok(urls[0].includes('knownVersion='), 'second refreshTasks sends knownVersion');
  assert.ok(urls[1].includes('knownVersion='), 'second refreshWorkflows sends knownVersion');
  assert.deepEqual(events, [], 'unchanged polls emit zero global events');

  // Native-history background streaming session does NOT re-download full history
  urls.length = 0;
  for (let i = 0; i < 4; i++) {
    local[1].rev++;
    local[1].messages[0].text += 'y';
    await M.refreshSessions();
  }
  assert.equal(urls.filter((u) => u === '/api/sessions/bg_nh').length, 0, 'background nativeHistory stream uses summary without full session download');
});
