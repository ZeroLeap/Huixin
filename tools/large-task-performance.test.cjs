'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const { chromium } = require('./node_modules/playwright-core');
const { createRelay } = require('../app/lib/relay');
const { createAppServer } = require('../app/lib/http');
const { createMemoryVault } = require('../app/lib/model-sources');

const ROOT = path.resolve(__dirname, '..');
const WEB_DIR = path.join(ROOT, 'v05');
const CHROME_PATH = process.env.HUIXIN_CHROME_PATH || process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

const MODEL_SRC = fs.readFileSync(path.join(WEB_DIR, 'js/model.js'), 'utf8');
const DIFF_SRC = fs.readFileSync(path.join(WEB_DIR, 'js/diff.js'), 'utf8');
const AGENT_VIEW_SRC = fs.readFileSync(path.join(WEB_DIR, 'js/agent-view.js'), 'utf8');
const PANEL_SRC = fs.readFileSync(path.join(WEB_DIR, 'js/panel.js'), 'utf8');

function makeToolItems(count, fileEditIndices = []) {
  const editSet = new Set(fileEditIndices);
  const items = [];
  for (let i = 0; i < count; i++) {
    if (editSet.has(i)) {
      const lines = Array.from({ length: 24 }, (_, l) => `-old_line_${i}_${l}\n+new_line_${i}_${l}`).join('\n');
      items.push({
        id: `it_${i}`,
        type: 'fileChange',
        status: 'completed',
        files: [{ path: `src/module_${i}.js`, kind: 'update', diff: `@@ -1,24 +1,24 @@\n${lines}` }],
      });
    } else if (i % 3 === 0) {
      items.push({
        id: `it_${i}`,
        type: 'commandExecution',
        command: `node tools/step-${i}.cjs`,
        status: i === count - 1 ? 'running' : 'completed',
        output: `step-${i}-out:` + 'o'.repeat(1200),
      });
    } else if (i % 3 === 1) {
      items.push({
        id: `it_${i}`,
        type: 'read',
        title: `src/read_${i}.js`,
        status: 'completed',
        locations: [{ path: `src/read_${i}.js`, line: 10 }],
      });
    } else {
      items.push({
        id: `it_${i}`,
        type: 'search',
        title: `query_${i}`,
        status: 'completed',
        output: `matches_${i}`,
      });
    }
  }
  return items;
}

test('model.js: active SSE watched parent + groupLane children skip redundant multi-MB full GETs, preserve completed item refs, honor new pending approvals, and recover immediately on 2-poll SSE stall', async (t) => {
  let nowMs = 1_760_000_000_000;
  const origDateNow = Date.now;
  Date.now = () => nowMs;
  t.after(() => { Date.now = origDateNow; });

  const bigChunk = 'X'.repeat(64 * 1024); // 64KB per historical message
  const makeHistory = (prefix, n) => Array.from({ length: n }, (_, i) => ({
    id: `${prefix}_m_${i}`,
    role: i % 2 === 0 ? 'user' : 'agent',
    status: i % 2 === 0 ? undefined : 'completed',
    text: `${prefix}-${i}:` + bigChunk,
    execution: i % 2 === 0 ? undefined : {
      items: [{ id: `${prefix}_it_${i}`, type: 'read', status: 'completed', output: 'r'.repeat(2048) }],
    },
  }));

  const serverSessions = new Map();
  const parentLiveMsg = {
    id: 'p_live',
    role: 'agent',
    status: 'streaming',
    laneSessionId: 'lane_a',
    laneMessageId: 'la_live',
    text: 'parent stream start',
    execution: { items: makeToolItems(40, [2]) },
  };
  const laneALiveMsg = {
    id: 'la_live',
    role: 'agent',
    status: 'streaming',
    text: 'lane A stream start',
    execution: { items: makeToolItems(40, [2]) },
  };
  const laneBLiveMsg = {
    id: 'lb_live',
    role: 'agent',
    status: 'streaming',
    text: 'lane B stream start',
    execution: { items: makeToolItems(20, [1]) },
  };

  serverSessions.set('s_main', {
    id: 's_main',
    rev: 10,
    title: 'Large Group Task',
    project: 'D:/proj',
    engine: 'codex',
    busy: true,
    groupLanes: { m_a: 'lane_a', m_b: 'lane_b' },
    updatedAt: new Date(nowMs).toISOString(),
    messages: [...makeHistory('p', 36), parentLiveMsg],
  });
  serverSessions.set('lane_a', {
    id: 'lane_a',
    parentSessionId: 's_main',
    groupLane: { parentSessionId: 's_main', memberId: 'm_a' },
    rev: 10,
    title: '架构师',
    project: 'D:/proj',
    engine: 'codex',
    busy: true,
    updatedAt: new Date(nowMs).toISOString(),
    messages: [...makeHistory('la', 20), laneALiveMsg],
  });
  serverSessions.set('lane_b', {
    id: 'lane_b',
    parentSessionId: 's_main',
    groupLane: { parentSessionId: 's_main', memberId: 'm_b' },
    rev: 10,
    title: '实现者',
    project: 'D:/proj',
    engine: 'claude',
    busy: true,
    updatedAt: new Date(nowMs).toISOString(),
    messages: [...makeHistory('lb', 20), laneBLiveMsg],
  });

  const fullReads = [];
  let fullBytesDownloaded = 0;
  const streams = [];
  const events = [];

  const MH = {
    emit(name, payload) { events.push([name, payload]); },
    api: {
      qs: (params) => '?' + new URLSearchParams(params),
      stream(route, handlers) {
        streams.push({ route, handlers });
        return () => {};
      },
      async get(url) {
        if (url.startsWith('/api/sessions?')) {
          const all = Array.from(serverSessions.values());
          return {
            sessions: all.map((s) => ({
              id: s.id,
              rev: s.rev,
              updatedAt: s.updatedAt,
              parentSessionId: s.parentSessionId || null,
              light: true,
            })),
            summaries: all.map(({ messages, ...rest }) => {
              const lastAg = [...messages].reverse().find((m) => m.role === 'agent');
              let approvals = 0;
              for (const m of messages) {
                if (m.role === 'agent' && m.status === 'streaming' && Array.isArray(m.approvals)) {
                  approvals += m.approvals.filter((a) => a && a.status === 'pending').length;
                }
              }
              return {
                ...rest,
                _summary: true,
                messages: [],
                _messageCount: messages.length,
                _hasDraft: Boolean(rest.draft),
                _lastAgent: lastAg ? { role: 'agent', id: lastAg.id, status: lastAg.status, text: '' } : null,
                _pending: { approvals, inputs: 0, interactions: 0 },
              };
            }),
          };
        }
        const m = url.match(/^\/api\/sessions\/([^/?]+)$/);
        if (m) {
          const sid = decodeURIComponent(m[1]);
          const found = serverSessions.get(sid);
          if (!found) throw Object.assign(new Error('404'), { status: 404 });
          const raw = JSON.stringify(found);
          fullReads.push(sid);
          fullBytesDownloaded += Buffer.byteLength(raw, 'utf8');
          return JSON.parse(raw);
        }
        throw new Error('Unexpected GET ' + url);
      },
    },
  };

  const sandboxWindow = { MH };
  const ctx = vm.createContext({
    window: sandboxWindow,
    document: { hidden: false, addEventListener() {} },
    localStorage: { getItem: () => null },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    Date,
    setTimeout() {},
    clearTimeout() {},
    setInterval() {},
    clearInterval() {},
    console,
  });
  vm.runInContext(MODEL_SRC, ctx);
  const M = MH.model;
  M.kick = () => {};

  for (const s of serverSessions.values()) {
    M.upsertSession(JSON.parse(JSON.stringify(s)));
  }
  const initialParentMsg0Ref = M.session('s_main').messages[0];
  const initialParentItem0Ref = M.session('s_main').messages.at(-1).execution.items[0];
  const initialLaneAMsg0Ref = M.children.get('lane_a').messages[0];

  M.watch('s_main');
  assert.equal(streams.length, 1);
  const sse = streams[0].handlers;
  sse.onOpen();

  // Deliver initial live SSE patch frames so streamOpen === true and lastFrameAt > 0
  const pushLivePatch = (tick) => {
    const pSrv = serverSessions.get('s_main');
    const aSrv = serverSessions.get('lane_a');

    // SSE delivers baseRev -> baseRev + 1 patch (2KB delta)
    const pCur = M.session('s_main');
    const nextParentRev = pCur.rev + 1;
    pSrv.rev = nextParentRev;
    pSrv.messages.at(-1).text += ` chunk-${tick}`;
    pSrv.updatedAt = new Date(nowMs).toISOString();
    const completedClone = JSON.parse(JSON.stringify(pCur.messages.at(-1).execution.items[0]));
    const updatedTail = {
      ...pCur.messages.at(-1).execution.items[39],
      output: pCur.messages.at(-1).execution.items[39].output + `+${tick}`,
    };
    sse['session-patch']({
      id: 's_main',
      baseRev: pCur.rev,
      rev: nextParentRev,
      session: { ...pSrv, messages: undefined },
      messageCount: pCur.messages.length,
      messageIndex: pCur.messages.length - 1,
      messages: [],
      deltas: [{
        id: 'p_live',
        textAppend: ` chunk-${tick}`,
        executionPatch: {
          itemsPatch: {
            len: 40,
            // Include unchanged completed item[0] + updated running item[39] to test applyArrayPatch ref preservation
            set: { 0: completedClone, 39: updatedTail },
          },
        },
      }],
    });

    const aCur = M.children.get('lane_a');
    const nextLaneARev = aCur.rev + 1;
    aSrv.rev = nextLaneARev;
    aSrv.messages.at(-1).text += ` lane-${tick}`;
    aSrv.updatedAt = new Date(nowMs).toISOString();
    sse['child-session-patch']({
      id: 'lane_a',
      baseRev: aCur.rev,
      rev: nextLaneARev,
      session: { ...aSrv, messages: undefined },
      messageCount: aCur.messages.length,
      messageIndex: aCur.messages.length - 1,
      messages: [],
      deltas: [{ id: 'la_live', textAppend: ` lane-${tick}` }],
    });

    // Simulate relay.touchSession bumping server rev ahead of emitSessionSoon's 40-500ms coalescer
    // right when the 2s /api/sessions directory poll reads the server!
    pSrv.rev = nextParentRev + 2;
    aSrv.rev = nextLaneARev + 2;
  };

  // Run 8 consecutive 2-second poll cycles during active SSE streaming
  for (let tick = 1; tick <= 8; tick++) {
    nowMs += 400;
    pushLivePatch(tick);
    // Align SSE rev on next tick before advancing server rev
    nowMs += 300;
    await M.refreshSessions();
    // Next SSE catch-up frame arrives 80ms after poll
    nowMs += 80;
    const pSrv = serverSessions.get('s_main');
    const pCur = M.session('s_main');
    sse['session-patch']({
      id: 's_main',
      baseRev: pCur.rev,
      rev: pSrv.rev,
      session: { ...pSrv, messages: undefined },
      messageCount: pCur.messages.length,
      messageIndex: pCur.messages.length - 1,
      messages: [],
      deltas: [{ id: 'p_live', textAppend: '.' }],
    });
    pSrv.messages.at(-1).text += '.';

    const aSrv = serverSessions.get('lane_a');
    const aCur = M.children.get('lane_a');
    sse['child-session-patch']({
      id: 'lane_a',
      baseRev: aCur.rev,
      rev: aSrv.rev,
      session: { ...aSrv, messages: undefined },
      messageCount: aCur.messages.length,
      messageIndex: aCur.messages.length - 1,
      messages: [],
      deltas: [{ id: 'la_live', textAppend: '.' }],
    });
    aSrv.messages.at(-1).text += '.';
  }

  const singleFullSessionMB = (
    Buffer.byteLength(JSON.stringify(serverSessions.get('s_main'))) +
    Buffer.byteLength(JSON.stringify(serverSessions.get('lane_a')))
  ) / (1024 * 1024);
  t.diagnostic(`8 active-SSE polls: full GETs=${fullReads.length} (0 KB vs ${(singleFullSessionMB * 8).toFixed(2)} MB before)`);

  assert.deepEqual(fullReads, [], 'active SSE streaming must trigger ZERO redundant /api/sessions/<id> full GETs');
  assert.equal(fullBytesDownloaded, 0);
  assert.equal(M.session('s_main')._summary, undefined, 'watched parent stays fresh hydrated');
  assert.equal(M.session('s_main')._staleBody, undefined, 'watched parent is never marked _staleBody');
  assert.equal(M.children.get('lane_a')._summary, undefined, 'watched groupLane stays fresh hydrated');
  assert.equal(M.children.get('lane_a')._staleBody, undefined, 'watched groupLane is never marked _staleBody');
  assert.equal(M.session('s_main').messages[0], initialParentMsg0Ref, 'historical message references stay intact across polls');
  assert.equal(M.children.get('lane_a').messages[0], initialLaneAMsg0Ref, 'lane historical message references stay intact');
  assert.equal(
    M.session('s_main').messages.at(-1).execution.items[0],
    initialParentItem0Ref,
    'applyArrayPatch preserves completed tool item reference for WeakMap O(1) cache hits'
  );

  // Pending blocking approval newly reported in summary immediately bypasses SSE lag window
  const bSrv = serverSessions.get('lane_b');
  bSrv.rev += 1;
  bSrv.messages.at(-1).approvals = [{ id: 'appr_urgent', status: 'pending', action: 'run command' }];
  nowMs += 100;
  await M.refreshSessions();
  assert.deepEqual(fullReads, ['lane_b'], 'new pending approval immediately fetches authoritative session');
  assert.equal(events.some(([e]) => e === 'approval:new'), true, 'approval:new fires without waiting');
  fullReads.length = 0;

  // Stall guard: SSE stops advancing s_main.rev whilechild heartbeats keep lastFrameAt fresh (<1800ms)
  const pSrv = serverSessions.get('s_main');
  const stalledLocalRev = M.session('s_main').rev;
  pSrv.rev = stalledLocalRev + 5;
  pSrv.messages.at(-1).text += ' [server-ahead-stalled-sse]';

  // Poll 1 while stalled: records pollLagById, gives SSE 1 poll cycle to catch up
  nowMs += 200;
  sse['child-session-patch']({
    id: 'lane_a',
    baseRev: M.children.get('lane_a').rev,
    rev: M.children.get('lane_a').rev, // ignored no-op frame, refreshes lastFrameAt
    session: { ...serverSessions.get('lane_a'), messages: undefined },
  });
  await M.refreshSessions();
  assert.deepEqual(fullReads, [], 'first lagging poll gives SSE one poll window');
  assert.equal(M.session('s_main').rev, stalledLocalRev);

  // Poll 2 while stalled (s_main.rev still === stalledLocalRev): stall guard trips and fetches /api/sessions/s_main!
  nowMs += 200;
  sse['child-session-patch']({
    id: 'lane_a',
    baseRev: M.children.get('lane_a').rev,
    rev: M.children.get('lane_a').rev,
    session: { ...serverSessions.get('lane_a'), messages: undefined },
  });
  await M.refreshSessions();
  assert.deepEqual(fullReads, ['s_main'], 'second poll without SSE rev progress immediately falls back to full GET');
  assert.equal(M.session('s_main').rev, stalledLocalRev + 5);
  assert.ok(M.session('s_main').messages.at(-1).text.endsWith('[server-ahead-stalled-sse]'));
});

test('model.js + http.js: M.refreshTasks() uses dedicated localTaskRev and /api/tasks?knownVersion=tv1:...&delta=1 (<5KB delta for 320×22KB tasks while preserving untouched task references)', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-large-tasks-delta-'));
  const relay = createRelay({
    dataDir,
    resolveEngines: () => [],
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
    skillRoots: [],
    mcpSources: [],
    integrationEnv: {},
    modelSourceVault: createMemoryVault(),
    nativeHistory: { home: path.join(dataDir, 'home'), env: {}, roots: {} },
    harnessScanner: { peek: () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), scanHarnessesAsync: async () => [], async close() {} },
    noModelCalls: true,
  });
  const server = createAppServer({ relay, publicDir: dataDir, port: 0, noModelCalls: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await relay.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // Seed 1 session + 320 tasks with 22KB groupContext (~7.2MB full /api/tasks JSON)
  relay.store.state.sessions.s_task_host = {
    id: 's_task_host',
    rev: 1,
    title: 'Host',
    project: 'D:/proj',
    engine: 'codex',
    busy: true,
    updatedAt: '2026-12-18T10:00:00.000Z',
    messages: [{ id: 'u1', role: 'user', text: 'run' }],
  };
  relay.store.state.order.push('s_task_host');

  const bigGroupContext = 'G'.repeat(22 * 1024);
  for (let i = 0; i < 319; i++) {
    const id = `t_hist_${String(i).padStart(3, '0')}`;
    relay.store.state.tasks[id] = {
      id,
      sessionId: 's_task_host',
      status: 'completed',
      createdAt: `2026-12-18T08:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
      startedAt: '2026-12-18T08:00:00.000Z',
      finishedAt: '2026-12-18T08:01:00.000Z',
      input: {
        text: `task-${i}`,
        engine: 'codex',
        groupContext: bigGroupContext,
      },
    };
  }
  relay.store.state.tasks.t_live = {
    id: 't_live',
    sessionId: 's_task_host',
    status: 'running',
    executionPhase: 'turn',
    createdAt: '2026-12-18T09:59:59.000Z',
    startedAt: '2026-12-18T09:59:59.000Z',
    input: { text: 'active large coding turn', engine: 'codex' },
  };

  const httpLog = [];
  const requestJson = (method, route, bodyObj) => new Promise((resolve, reject) => {
    const payload = bodyObj !== undefined ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: route,
      method,
      headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {},
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const parsed = JSON.parse(buf.toString('utf8'));
        httpLog.push({ method, route, bytes: buf.length, status: res.statusCode });
        resolve(parsed);
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });

  const events = [];
  let overrideNextTasksReply = null;
  const MH = {
    emit(name, data) { events.push([name, data]); },
    api: {
      qs: (params) => '?' + new URLSearchParams(params),
      stream() { return () => {}; },
      get(route) {
        if (overrideNextTasksReply && route.startsWith('/api/tasks?')) {
          const reply = overrideNextTasksReply;
          overrideNextTasksReply = null;
          httpLog.push({ method: 'GET', route, bytes: Buffer.byteLength(JSON.stringify(reply)), status: 200 });
          return Promise.resolve(reply);
        }
        return requestJson('GET', route);
      },
      patch(route, body) {
        return requestJson('PATCH', route, body);
      },
    },
  };

  vm.runInNewContext(MODEL_SRC, {
    window: { MH },
    document: { hidden: false, addEventListener() {} },
    localStorage: { getItem: () => null },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout() {},
    clearTimeout() {},
    setInterval() {},
    clearInterval() {},
    console,
  });
  const M = MH.model;
  M.kick = () => {};
  M.upsertSession(JSON.parse(JSON.stringify(relay.store.state.sessions.s_task_host)));

  // 1) First full /api/tasks load (~7.2MB)
  const t0 = performance.now();
  const firstChanged = await M.refreshTasks();
  const fullLoadMs = performance.now() - t0;
  assert.equal(firstChanged, true);
  assert.equal(M.tasks.length, 320);
  const firstReq = httpLog.at(-1);
  assert.equal(firstReq.route, '/api/tasks');
  assert.ok(firstReq.bytes > 6_500_000, `expected >6.5MB full payload, got ${firstReq.bytes}`);

  const initialRefsById = new Map(M.tasks.map((task) => [task.id, task]));

  // 2) Session touch (compact draft/unread PATCH bumps session localRev!) must NOT invalidate localTaskRev!
  await M.patchSession('s_task_host', { unread: false, draft: 'typing draft' }, { compact: true });
  httpLog.length = 0;
  events.length = 0;
  const t1 = performance.now();
  const unchangedRes = await M.refreshTasks();
  const unchangedMs = performance.now() - t1;
  assert.equal(unchangedRes, false);
  assert.equal(httpLog.length, 1);
  assert.match(httpLog[0].route, /^\/api\/tasks\?knownVersion=tv1%3A.+&delta=1$/);
  assert.ok(httpLog[0].bytes < 160, `expected <160B unchanged response, got ${httpLog[0].bytes}B`);
  assert.deepEqual(events, []);

  // 3) Mutate 1 running task -> completed AND delete 1 historical task on the real server
  relay.store.state.tasks.t_live = {
    ...relay.store.state.tasks.t_live,
    status: 'completed',
    executionPhase: null,
    finishedAt: '2026-12-18T10:02:00.000Z',
  };
  delete relay.store.state.tasks.t_hist_000;

  httpLog.length = 0;
  events.length = 0;
  const t2 = performance.now();
  const deltaChanged = await M.refreshTasks();
  const deltaMs = performance.now() - t2;
  assert.equal(deltaChanged, true);
  assert.equal(httpLog.length, 1);
  assert.match(httpLog[0].route, /^\/api\/tasks\?knownVersion=tv1%3A.+&delta=1$/);
  assert.ok(httpLog[0].bytes < 5 * 1024, `expected <5KB delta response when 1 task updates, got ${httpLog[0].bytes} bytes`);

  assert.equal(M.tasks.length, 319);
  assert.equal(M.task('t_hist_000'), null, 'deleted task removed via delta removedIds');
  assert.equal(M.task('t_live').status, 'completed', 'updated task applied via delta upserts');
  assert.equal(events.some(([e, d]) => e === 'task:status' && d.task.id === 't_live' && d.from === 'running'), true);

  let preservedRefs = 0;
  for (let i = 1; i < 319; i++) {
    const id = `t_hist_${String(i).padStart(3, '0')}`;
    if (M.task(id) === initialRefsById.get(id)) preservedRefs++;
  }
  assert.equal(preservedRefs, 318, 'all 318 untouched tasks preserve their exact object references');

  t.diagnostic(
    `/api/tasks 320×22KB benchmark: full=${(firstReq.bytes / 1024).toFixed(1)}KB (${fullLoadMs.toFixed(1)}ms) -> ` +
    `unchanged=${httpLog[0] ? unchangedMs.toFixed(2) : ''}ms -> ` +
    `1-task delta=${(httpLog[0].bytes / 1024).toFixed(2)}KB (${deltaMs.toFixed(2)}ms), preservedRefs=${preservedRefs}/318`
  );

  // 4) Safety fallback: mismatched baseVersion on delta response triggers clean full /api/tasks re-sync
  httpLog.length = 0;
  overrideNextTasksReply = {
    delta: true,
    baseVersion: 'tv1:stale_wrong_base',
    version: 'tv1:new_ver',
    upserts: [],
    removedIds: [],
  };
  await M.refreshTasks();
  assert.equal(httpLog.length, 2);
  assert.match(httpLog[0].route, /&delta=1$/);
  assert.equal(httpLog[1].route, '/api/tasks', 'baseVersion mismatch falls back to full /api/tasks');
});

test('panel.js: multi-agent turnsBundle (changeCount/changeStat) and incremental messageHasBrowserTool stay <0.2ms/tick across 30 command-streaming ticks on a 58-message 2-agent session with 220 tool items', (t) => {
  const bus = {};
  const MH = {
    state: {
      route: { name: 'task', params: { id: 's_2agent' } },
      panel: { open: false, tab: 'changes', file: null },
      panelW: 680,
    },
    actions: {},
    esc: (s) => String(s ?? ''),
    basename: (p) => String(p || '').split(/[\\/]/).pop() || p,
    ago: () => '刚刚',
    icon: () => '',
    tile: () => '',
    sym: () => '',
    engineName: (e) => e,
    modeLabel: (m) => m,
    effortLabel: (e) => e,
    tokens: (n) => String(n),
    promptTokens: () => 0,
    save() {},
    toast() {},
    on(evt, fn) { (bus[evt] = bus[evt] || []).push(fn); return () => {}; },
    emit(evt, data) { (bus[evt] || []).forEach((fn) => fn(data)); },
    api: {
      qs: (p) => '?' + new URLSearchParams(p),
      get: async () => ({ artifacts: [] }),
      post: async () => ({}),
      stream: () => () => {},
    },
  };

  const makeStubEl = () => ({
    style: { setProperty() {} },
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {},
    addEventListener() {},
    querySelector: () => makeStubEl(),
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ right: 1440, width: 680, height: 800 }),
    hidden: false,
    innerHTML: '',
  });
  const docStub = {
    hidden: false,
    documentElement: { dataset: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false } },
    activeElement: null,
    getElementById: () => makeStubEl(),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
  };
  const winStub = {
    MH,
    innerWidth: 1440,
    location: { search: '', href: 'http://127.0.0.1/', origin: 'http://127.0.0.1' },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener() {},
  };
  const vmCtx = vm.createContext({
    window: winStub,
    document: docStub,
    localStorage: { getItem: () => null, setItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: winStub.location,
    URL,
    URLSearchParams,
    CSS: { escape: (x) => String(x) },
    performance,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    console,
  });

  vm.runInContext(MODEL_SRC, vmCtx);
  vm.runInContext(DIFF_SRC, vmCtx);
  vm.runInContext(AGENT_VIEW_SRC, vmCtx);
  vm.runInContext(PANEL_SRC, vmCtx);

  // Run the entire 58-message / 2×220-item multi-agent streaming benchmark inside the same V8 realm
  // (matching real browser execution without Node cross-context proxy marshaling, with P.init() wired)
  const benchResult = vm.runInContext(`(() => {
    const M = window.MH.model;
    const P = window.MH.panel;
    P.init();

    function makeVmToolItems(count, fileEditIndices) {
      const editSet = new Set(fileEditIndices);
      const items = [];
      for (let i = 0; i < count; i++) {
        if (editSet.has(i)) {
          const lines = Array.from({ length: 24 }, (_, l) => '-old_line_' + i + '_' + l + '\\n+new_line_' + i + '_' + l).join('\\n');
          items.push({
            id: 'it_' + i,
            type: 'fileChange',
            status: 'completed',
            files: [{ path: 'src/module_' + i + '.js', kind: 'update', diff: '@@ -1,24 +1,24 @@\\n' + lines }],
          });
        } else if (i % 3 === 0) {
          items.push({
            id: 'it_' + i,
            type: 'commandExecution',
            command: 'node tools/step-' + i + '.cjs',
            status: i === count - 1 ? 'running' : 'completed',
            output: 'step-' + i + '-out:' + 'o'.repeat(1200),
          });
        } else if (i % 3 === 1) {
          items.push({
            id: 'it_' + i,
            type: 'read',
            title: 'src/read_' + i + '.js',
            status: 'completed',
            locations: [{ path: 'src/read_' + i + '.js', line: 10 }],
          });
        } else {
          items.push({
            id: 'it_' + i,
            type: 'search',
            title: 'query_' + i,
            status: 'completed',
            output: 'matches_' + i,
          });
        }
      }
      return items;
    }

    const messages = [];
    for (let i = 0; i < 55; i++) {
      if (i % 2 === 0) {
        messages.push({ id: 'u_' + i, role: 'user', text: 'User prompt #' + i });
      } else {
        const hasDiff = i <= 30;
        messages.push({
          id: 'a_' + i,
          role: 'agent',
          engine: 'codex',
          status: 'completed',
          finishedAt: '2026-12-18T09:00:00.000Z',
          text: 'Completed response #' + i,
          execution: {
            items: hasDiff ? [{
              id: 'hist_edit_' + i,
              type: 'fileChange',
              status: 'completed',
              files: [{
                path: 'src/hist_' + i + '.js',
                kind: 'update',
                diff: '@@ -1,12 +1,14 @@\\n' + Array.from({ length: 12 }, (_, k) => '-old_' + k + '\\n+new_' + k).join('\\n') + '\\n+added_a\\n+added_b',
              }],
            }] : [{ id: 'hist_cmd_' + i, type: 'commandExecution', status: 'completed', output: 'ok' }],
          },
        });
      }
    }
    messages.push({
      id: 'agent_a_live',
      role: 'agent',
      engine: 'codex',
      status: 'streaming',
      laneSessionId: 'lane_a',
      text: 'Agent A investigating...',
      execution: { items: makeVmToolItems(220, [5, 40, 120]) },
    });
    messages.push({
      id: 'agent_b_live',
      role: 'agent',
      engine: 'claude',
      status: 'streaming',
      laneSessionId: 'lane_b',
      text: 'Agent B verifying...',
      execution: { items: makeVmToolItems(220, [10, 88]) },
    });
    messages.push({
      id: 'u_queued_tail',
      role: 'user',
      text: 'Queued follow-up message at tail',
      waitingForTurn: true,
    });

    const sess = {
      id: 's_2agent',
      rev: 100,
      project: 'D:/proj',
      engine: 'codex',
      busy: true,
      messages,
    };
    M.upsertSession(sess);

    const initialCount = P.changeCount(sess);
    const initialStat = P.changeStat(sess);
    window.MH.emit('session', sess);

    const patches = [];
    let cur = sess;
    for (let tick = 1; tick <= 30; tick++) {
      const msgIdx = tick % 2 === 1 ? 55 : 56;
      const targetMsg = cur.messages[msgIdx];
      const items = targetMsg.execution.items;
      const lastIdx = items.length - 1;
      const updatedTail = Object.assign({}, items[lastIdx], {
        output: (items[lastIdx].output || '') + '\\nline-' + tick + ': ' + 'log'.repeat(20),
      });
      const setObj = { [lastIdx]: updatedTail };
      let nextLen = items.length;
      if (tick % 5 === 0) {
        setObj[nextLen] = {
          id: 'cmd_extra_' + tick,
          type: 'commandExecution',
          command: 'npm run check-' + tick,
          status: 'running',
          output: 'starting...',
        };
        nextLen++;
      }
      const nextRev = cur.rev + 1;
      const patched = M.applySessionPatch(cur, {
        id: 's_2agent',
        baseRev: cur.rev,
        rev: nextRev,
        session: { id: 's_2agent', rev: nextRev, project: 'D:/proj', engine: 'codex', busy: true },
        messageCount: 58,
        messageIndex: msgIdx,
        messages: [],
        deltas: [{
          id: targetMsg.id,
          textAppend: ' [t' + tick + ']',
          executionPatch: { itemsPatch: { len: nextLen, set: setObj } },
        }],
      });
      patches.push(patched);
      cur = patched;
    }

    let acc = 0;
    const start = performance.now();
    for (let i = 0; i < patches.length; i++) {
      M.sessions[0] = patches[i];
      acc += P.changeCount(patches[i]) + P.changeStat(patches[i]).adds;
      window.MH.emit('session', patches[i]);
    }
    const totalMs = performance.now() - start;

    const afterTicksCount = P.changeCount(cur);

    // Real file edit at msgs[55] must immediately invalidate fast-path and increment changeCount to 21
    const itemsA = cur.messages[55].execution.items;
    const withNewFile = M.applySessionPatch(cur, {
      id: 's_2agent',
      baseRev: cur.rev,
      rev: cur.rev + 1,
      session: { id: 's_2agent', rev: cur.rev + 1, project: 'D:/proj', engine: 'codex', busy: true },
      messageCount: 58,
      messageIndex: 55,
      messages: [],
      deltas: [{
        id: 'agent_a_live',
        executionPatch: {
          itemsPatch: {
            len: itemsA.length + 1,
            set: {
              [itemsA.length]: {
                id: 'it_new_file_edit',
                type: 'fileChange',
                status: 'completed',
                files: [{ path: 'src/brand_new_feature.js', kind: 'add', diff: '@@ -0,0 +1,3 @@\\n+export const ok = 1;\\n+export const fast = true;\\n' }],
              },
            },
          },
        },
      }],
    });
    M.upsertSession(withNewFile);
    const afterFileEditCount = P.changeCount(withNewFile);

    // Appending a browser tool item at #224 on Agent B must immediately register & detect browser tab
    const itemsB = withNewFile.messages[56].execution.items;
    const withBrowserTool = M.applySessionPatch(withNewFile, {
      id: 's_2agent',
      baseRev: withNewFile.rev,
      rev: withNewFile.rev + 1,
      session: { id: 's_2agent', rev: withNewFile.rev + 1, project: 'D:/proj', engine: 'codex', busy: true },
      messageCount: 58,
      messageIndex: 56,
      messages: [],
      deltas: [{
        id: 'agent_b_live',
        executionPatch: {
          itemsPatch: {
            len: itemsB.length + 1,
            set: {
              [itemsB.length]: {
                id: 'it_browser_nav',
                type: 'mcpToolCall',
                server: 'mh_browser',
                tool: 'browser_navigate',
                title: 'browser_navigate https://example.com',
                status: 'running',
              },
            },
          },
        },
      }],
    });
    M.upsertSession(withBrowserTool);
    window.MH.emit('session', withBrowserTool);
    P.open('s_2agent', null, { smartIfEmpty: true, focus: false });

    return {
      msgLen: messages.length,
      initialCount,
      initialStat,
      patchesLen: patches.length,
      totalMs,
      perTickMs: totalMs / patches.length,
      acc,
      afterTicksCount,
      afterFileEditCount,
      activeTab: window.MH.state.panel.tab,
    };
  })()`, vmCtx);

  assert.equal(benchResult.msgLen, 58);
  assert.equal(benchResult.initialCount, 15 + 3 + 2, '15 historical + 3 Agent A + 2 Agent B unique modified files');
  assert.ok(benchResult.initialStat.adds > 0 && benchResult.initialStat.dels > 0);
  t.diagnostic(`30 multi-agent 220-item ticks (changeCount + changeStat + latestActiveBrowserMsg): total=${benchResult.totalMs.toFixed(3)}ms, avg=${benchResult.perTickMs.toFixed(4)}ms/tick (acc=${benchResult.acc})`);
  assert.ok(benchResult.perTickMs < 0.2, `expected <0.2ms/tick, got ${benchResult.perTickMs.toFixed(4)}ms/tick`);
  assert.equal(benchResult.afterTicksCount, 20, 'file count stays exact across command ticks');
  assert.equal(benchResult.afterFileEditCount, 21, 'new file edit in non-tail streaming agent immediately updates changeCount');
  assert.equal(benchResult.activeTab, 'browser', 'incremental messageHasBrowserTool immediately detects browser tool at item #227');
});

test('Chrome E2E: core.js GLIDE_SKIP_MUTATION_SEL skips .th-list/.am-body/.am-foot/.um streaming mutations while .th-mrail-tabs & .pn-tabs gliders animate, with zero redundant full-session GETs', {
  timeout: 60000,
  skip: !fs.existsSync(CHROME_PATH) && 'Chrome unavailable',
}, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-large-perf-e2e-'));
  const dataDir = path.join(root, 'data');
  const home = path.join(root, 'home');
  const project = path.join(root, 'proj');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'index.js'), 'console.log("perf");\n', 'utf8');

  const engines = [
    { id: 'codex', name: 'Codex', provider: 'OpenAI', protocol: 'codex', found: true, enabled: true, state: 'ok', version: '0.40.0', command: 'never-run', args: [] },
    { id: 'claude', name: 'Claude Code', provider: 'Anthropic', protocol: 'acp', found: true, enabled: true, state: 'ok', version: '1.0.0', command: 'never-run', args: [] },
  ];
  const scanner = {
    peek: () => engines,
    scanHarnessesAsync: async () => engines,
    subscribe: () => () => {},
    status: () => ({ scanning: false }),
    readLocalAuthAsync: async () => ({}),
    async close() {},
  };
  const relay = createRelay({
    dataDir,
    resolveEngines: () => engines,
    harnessScanner: scanner,
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
    libraryHome: home,
    skillRoots: [],
    mcpSources: [],
    integrationEnv: {},
    modelSourceVault: createMemoryVault(),
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    git: { run: async () => ({ ok: false }) },
    noModelCalls: true,
  });
  if (relay.registry) {
    relay.registry.models = async (eng) => ({ engine: eng, models: [], source: 'test' });
    relay.registry.imageCapabilities = async () => ({});
    relay.registry.inspect = async (eng) => ({ id: eng, ok: true });
    relay.registry.accountQuota = async () => ({ available: false });
  }

  const nowIso = new Date().toISOString();
  const groupId = 's_perf_e2e_group';
  const laneAId = 's_perf_e2e_lane_a';
  const laneBId = 's_perf_e2e_lane_b';

  const msgA = {
    id: 'm_lane_a',
    role: 'agent',
    engine: 'codex',
    memberId: 'mem_a',
    status: 'streaming',
    startedAt: nowIso,
    createdAt: nowIso,
    text: '### 架构性能分析\n正在压测 220 项工具调用与流式增量补丁。',
    execution: { items: makeToolItems(120, [2, 15]) },
  };
  const msgB = {
    id: 'm_lane_b',
    role: 'agent',
    engine: 'claude',
    memberId: 'mem_b',
    status: 'completed',
    startedAt: nowIso,
    finishedAt: nowIso,
    createdAt: nowIso,
    text: '已完成子模块核验。',
    execution: { items: makeToolItems(30, [1]) },
  };

  relay.store.state.sessions[laneAId] = {
    id: laneAId, title: '架构师', project, engine: 'codex',
    parentSessionId: groupId, groupLane: { parentSessionId: groupId, memberId: 'mem_a' },
    rev: 5, busy: true, createdAt: nowIso, updatedAt: nowIso, lastActivityAt: nowIso,
    messages: [msgA],
  };
  relay.store.state.sessions[laneBId] = {
    id: laneBId, title: '核验员', project, engine: 'claude',
    parentSessionId: groupId, groupLane: { parentSessionId: groupId, memberId: 'mem_b' },
    rev: 3, busy: false, createdAt: nowIso, updatedAt: nowIso, lastActivityAt: nowIso,
    messages: [msgB],
  };
  relay.store.state.sessions[groupId] = {
    id: groupId,
    title: '大型任务性能基准压测',
    project,
    engine: 'codex',
    groupLanes: { mem_a: laneAId, mem_b: laneBId },
    groupMembers: [
      { id: 'mem_a', name: '架构师', engine: 'codex' },
      { id: 'mem_b', name: '核验员', engine: 'claude' },
    ],
    rev: 10,
    busy: true,
    createdAt: nowIso,
    updatedAt: nowIso,
    lastActivityAt: nowIso,
    messages: [
      { id: 'u_start', role: 'user', text: '启动大型多智能体压测', createdAt: nowIso },
      { ...JSON.parse(JSON.stringify(msgA)), id: 'mirror_a', laneSessionId: laneAId, laneMessageId: msgA.id },
      { ...JSON.parse(JSON.stringify(msgB)), id: 'mirror_b', laneSessionId: laneBId, laneMessageId: msgB.id },
    ],
  };
  relay.store.state.order.push(groupId);

  // Seed 305 tasks with 22KB groupContext
  const ctx22k = 'C'.repeat(22 * 1024);
  for (let i = 0; i < 304; i++) {
    const tid = `t_e2e_${String(i).padStart(3, '0')}`;
    relay.store.state.tasks[tid] = {
      id: tid,
      sessionId: groupId,
      status: 'completed',
      createdAt: `2026-12-18T07:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
      input: { text: `hist-${i}`, engine: 'codex', groupContext: ctx22k },
    };
  }
  relay.store.state.tasks.t_e2e_live = {
    id: 't_e2e_live',
    sessionId: laneAId,
    status: 'running',
    createdAt: '2026-12-18T09:59:00.000Z',
    input: { text: 'live task', engine: 'codex' },
  };
  relay.saveNow();

  const server = createAppServer({ relay, publicDir: WEB_DIR, port: 0, noModelCalls: true });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;

  const browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true, args: ['--disable-background-networking'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block', reducedMotion: 'no-preference' });

  t.after(async () => {
    await context.close();
    await browser.close();
    await server.closeRemoteControl?.();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    relay.jobs?.clear?.();
    await relay.close?.({ discardWrites: true });
    fs.rmSync(root, { recursive: true, force: true });
  });

  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const apiRequests = [];
  page.on('response', async (res) => {
    const u = res.url();
    if (!u.includes('/api/')) return;
    const p = u.slice(baseUrl.length);
    let size = Number(res.headers()['content-length'] || 0);
    if (!size && !p.includes('/events')) {
      try { size = (await res.body()).length; } catch (_) {}
    }
    apiRequests.push({ path: p, status: res.status(), bytes: size });
  });

  await page.addInitScript(() => {
    localStorage.setItem('mh-v05-prefs', JSON.stringify({ theme: 'light', motion: 'full' }));
  });

  await page.goto(`${baseUrl}/#/task/${groupId}`, { waitUntil: 'domcontentloaded' });
  await page.locator('.th-list .am').first().waitFor({ state: 'visible' });
  await page.locator('.th-mrail-tabs').waitFor({ state: 'visible' });

  // Wait for initial bootstrap tasks + background connection/harness scans to settle
  await page.waitForFunction(() =>
    window.MH?.model?.ready &&
    !window.MH.model.tasksTruncated &&
    window.MH.model.tasks.length === 305 &&
    window.MH.model.connectionsLoaded &&
    window.MH.model.harnessesLoaded
  );

  // 1) Verify GLIDE_SKIP_MUTATION_SEL skips 100% of .th-list / .am / .am-body / .am-foot / .um / .th-bar DOM mutations!
  const glideMutationCheck = await page.evaluate(async () => {
    // Drain boot's 64ms streamThrottleTimer + any pending mount glideRaf before probing thread streaming mutations
    await new Promise((r) => setTimeout(r, 120));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const GLIDE_QSA_FRAGMENT = '[data-glide],.ag-source-bar';
    let glideScans = 0;
    const origQsa = Document.prototype.querySelectorAll;
    Document.prototype.querySelectorAll = function (sel) {
      if (typeof sel === 'string' && sel.includes(GLIDE_QSA_FRAGMENT)) glideScans++;
      return origQsa.call(this, sel);
    };
    try {
      const thList = document.querySelector('.th-list');
      const amEl = document.querySelector('.am');
      const amBody = document.querySelector('.am-body') || amEl;
      const amFoot = document.querySelector('.am-foot');
      const um = document.querySelector('.um');
      const thBar = document.querySelector('.th-bar');
      for (let i = 0; i < 30; i++) {
        if (thList) {
          const d = document.createElement('div');
          d.className = 'am-stream-probe';
          d.textContent = 'chunk-' + i;
          thList.appendChild(d);
          d.remove();
        }
        if (amEl) amEl.classList.toggle('is-probe-am');
        if (amBody) amBody.classList.toggle('is-probe-tick');
        if (amFoot) {
          const dur = amFoot.querySelector('[data-live-since]');
          if (dur) dur.textContent = '已用时 ' + (i + 1) + ' 秒';
        }
        if (um) um.classList.toggle('is-probe-um');
        if (thBar) {
          const clk = thBar.querySelector('[data-th-clock]');
          if (clk) clk.textContent = (i + 1) + ' 秒';
        }
      }
      // Flush MutationObserver microtasks + 2 animation frames
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return { glideScans, hasThList: !!thList, hasAmFoot: !!amFoot, hasUm: !!um };
    } finally {
      Document.prototype.querySelectorAll = origQsa;
    }
  });
  assert.equal(glideMutationCheck.hasThList, true);
  assert.equal(glideMutationCheck.glideScans, 0, 'DOM mutations inside .th-list/.am/.am-body/.am-foot/.um/.th-bar must trigger ZERO global glide querySelectorAll scans');

  // 2) Verify .th-mrail-tabs pill glider STILL works identically when switching member tabs!
  const mrailButtons = page.locator('.th-mrail-tabs > button');
  assert.ok((await mrailButtons.count()) >= 2, 'member rail has >=2 tabs');
  const readMrailGlideX = () => page.evaluate(() => {
    const ind = document.querySelector('.th-mrail-tabs > .mh-glide-indicator');
    if (!ind) return null;
    const m = /translate3d\(([-\d.]+)px/.exec(ind.style.transform || '');
    return { opacity: ind.style.opacity, x: m ? Number(m[1]) : null };
  });
  const beforeGlide = await readMrailGlideX();
  assert.ok(beforeGlide && beforeGlide.opacity === '1' && Number.isFinite(beforeGlide.x));
  await mrailButtons.nth(1).click();
  await page.waitForFunction((prevX) => {
    const ind = document.querySelector('.th-mrail-tabs > .mh-glide-indicator');
    const m = ind && /translate3d\(([-\d.]+)px/.exec(ind.style.transform || '');
    return m && Math.abs(Number(m[1]) - prevX) > 4;
  }, beforeGlide.x);
  const afterGlide = await readMrailGlideX();
  assert.notEqual(afterGlide.x, beforeGlide.x, '.th-mrail-tabs pill glider slides to clicked member tab');

  // Switch back to "全部" tab before live SSE streaming + surgical DOM patch check
  await mrailButtons.nth(0).click();
  await page.waitForFunction(() => document.querySelectorAll('.th-list .am').length >= 2);

  // Tag live Agent A's .am and .am-text .md DOM nodes to verify surgical in-place DOM reconciliation across tool ticks!
  await page.evaluate(() => {
    const am = document.querySelector('.th-list .am[data-mid="mirror_a"]');
    const md = am && am.querySelector('.am-text .md');
    if (am) am.__surgicalMarker = 'keep-am';
    if (md) md.__surgicalMarker = 'keep-md';
  });

  // 3) Live SSE streaming (both textOnly AND structural tool-item append!) + concurrent M.refreshSessions() + M.refreshTasks() delta=1 in real Chrome!
  const gSess = relay.store.state.sessions[groupId];
  const aSess = relay.store.state.sessions[laneAId];

  // Push live tool-item structural update (leaving message text unchanged so .am-text .md must stay mounted!)
  const nextTool = { id: 'it_live_surgical_121', type: 'commandExecution', command: 'node tools/verify-surgical.cjs', status: 'running', output: 'checking...' };
  aSess.rev++;
  aSess.messages[0].execution.items.push({ ...nextTool });
  gSess.rev++;
  gSess.messages[1].execution.items.push({ ...nextTool });
  relay.emitSessionSoon(aSess, msgA.id, { now: true, textOnly: false });
  relay.emitSessionSoon(gSess, 'mirror_a', { now: true, textOnly: false });

  await page.waitForFunction(() => {
    const s = window.MH?.model?.session('s_perf_e2e_group');
    return s && s.rev >= 11 && document.body.textContent.includes('106 条命令');
  }).catch(async () => {
    await page.waitForFunction(() => {
      const s = window.MH?.model?.session('s_perf_e2e_group');
      return s && s.rev >= 11;
    });
    await new Promise((r) => setTimeout(r, 120));
  });

  const surgicalPreserved = await page.evaluate(() => {
    const am = document.querySelector('.th-list .am[data-mid="mirror_a"]');
    const md = am && am.querySelector('.am-text .md');
    return {
      amKept: Boolean(am && am.__surgicalMarker === 'keep-am'),
      mdKept: Boolean(md && md.__surgicalMarker === 'keep-md'),
    };
  });
  assert.equal(surgicalPreserved.amKept, true, 'surgical patchLiveAgentDom preserves .am root node across live tool ticks');
  assert.equal(surgicalPreserved.mdKept, true, 'surgical patchLiveAgentDom preserves unchanged .am-text .md DOM across live tool ticks');

  // Also push a textOnly SSE frame
  aSess.rev++;
  aSess.messages[0].text += '\n实时流增量 1';
  gSess.rev++;
  gSess.messages[1].text += '\n实时流增量 1';
  relay.emitSessionSoon(aSess, msgA.id, { now: true, textOnly: true });
  relay.emitSessionSoon(gSess, 'mirror_a', { now: true, textOnly: true });

  await page.waitForFunction(() => {
    const s = window.MH?.model?.session('s_perf_e2e_group');
    return s && s.rev >= 12;
  });

  // Reset captured requests right before triggering the measured poll cycle
  apiRequests.length = 0;

  // Advance server rev by +1 (simulating touchSession racing ahead of next SSE coalescer) + update 1 task
  gSess.rev++;
  aSess.rev++;
  relay.store.state.tasks.t_e2e_live = {
    ...relay.store.state.tasks.t_e2e_live,
    status: 'completed',
    finishedAt: new Date().toISOString(),
  };

  await page.evaluate(async () => {
    await Promise.all([
      window.MH.model.refreshSessions(),
      window.MH.model.refreshTasks(),
    ]);
  });

  const fullSessionGets = apiRequests.filter((r) =>
    r.path === `/api/sessions/${groupId}` || r.path === `/api/sessions/${laneAId}`
  );
  assert.deepEqual(fullSessionGets, [], 'real Chrome makes ZERO redundant full-session GETs while SSE is actively streaming');

  const taskReqs = apiRequests.filter((r) => r.path.startsWith('/api/tasks'));
  assert.ok(taskReqs.length >= 1, 'expected at least 1 /api/tasks delta poll');
  for (const req of taskReqs) {
    assert.match(req.path, /knownVersion=tv1%3A.+&delta=1/);
    assert.ok(req.bytes < 5 * 1024, `real Chrome /api/tasks delta response should be <5KB, got ${req.bytes}B`);
  }
  assert.deepEqual(pageErrors, [], 'zero uncaught page errors in Chrome');
});
