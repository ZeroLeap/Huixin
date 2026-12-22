'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const source = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function createFixture(swarmResponse) {
  const listeners = new Map();
  const calls = [];
  const MH = {
    state: { route: { name: 'task', params: { id: 's-root' } } },
    api: {
      enc: encodeURIComponent,
      get: (url) => {
        calls.push(url);
        return Promise.resolve(swarmResponse);
      },
    },
    emit(ev, data) {
      for (const fn of listeners.get(ev) || []) fn(data);
    },
    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
      return () => {};
    },
    actions: {},
    icon: (name) => '<svg data-ic="' + name + '"></svg>',
    tile: (eng) => '<span data-tile="' + eng + '"></span>',
    engineName: (eng) => eng === 'antigravity' ? 'Antigravity' : String(eng || ''),
    basename: (p) => String(p || '').split(/[\\/]/).pop() || '',
    rich: (v) => String(v ?? ''),
    esc: (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
  };
  const env = {
    MH,
    window: { MH },
    document: { addEventListener: () => {} },
    localStorage: { getItem: () => null },
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: () => 0,
    Date,
    Map,
    Set,
    WeakMap,
    URL,
  };
  env.window = env;
  vm.runInNewContext(source('v05/js/model.js'), env);
  vm.runInNewContext(source('v05/js/swarm-ui.js'), env);
  vm.runInNewContext(source('v05/js/agent-view.js'), env);
  vm.runInNewContext(source('v05/js/overview.js'), env);
  return { MH, M: MH.model, S: MH.swarm, O: MH.overview, calls };
}

const sampleSwarm = {
  available: true,
  sessionId: 's-root',
  ownerSessionId: 's-root',
  parentNativeId: '00000000-0000-4000-8000-000000000001',
  messageIds: ['m-1'],
  title: '彗心工作区全栈巡检演示',
  status: 'running',
  active: true,
  revision: 'rev-1',
  goal: { title: 'Audit workspace', line: 'Parallel frontend and backend scouts.' },
  threads: [{ id: 't-1', title: 'Workspace Audit', goal: 'Check changes', tasks: ['frontend-audit', 'reviewer'] }],
  members: [
    {
      name: 'frontend-audit',
      childId: 'swarm:frontend-audit',
      nativeAgentId: encodeURIComponent(JSON.stringify(['antigravity-native', '00000000-0000-4000-8000-000000000001', 'swarm:frontend-audit'])),
      ownerSessionId: 's-root',
      parentNativeId: '00000000-0000-4000-8000-000000000001',
      role: 'worker',
      isMonitor: false,
      model: 'gemini-4-neon-xhigh',
      state: 'running',
      task: 'Audit v05 UI',
      postCount: 1,
      lastPostSeq: 2,
      lastPostSummary: 'Inspecting v05/js/agent-view.js',
      liveStep: '读取 agent-view.js',
    },
    {
      name: 'reviewer',
      childId: 'swarm:reviewer',
      nativeAgentId: encodeURIComponent(JSON.stringify(['antigravity-native', '00000000-0000-4000-8000-000000000001', 'swarm:reviewer'])),
      ownerSessionId: 's-root',
      parentNativeId: '00000000-0000-4000-8000-000000000001',
      role: 'worker',
      isMonitor: false,
      model: 'gemini-4-neon-xhigh',
      state: 'done',
      task: 'Cross-check findings',
      postCount: 1,
      lastPostSeq: 3,
      lastPostSummary: 'Cross-check complete',
      liveStep: '',
    },
  ],
  counts: { total: 2, running: 1, done: 1, waiting: 0, killed: 0, posts: 3 },
  headSeq: 3,
  posts: [
    { seq: 1, agent: 'coordinator', text: '@frontend-audit ' + '详细任务说明 '.repeat(40), summary: '详细任务说明', mentions: ['frontend-audit'], isDone: false, isStall: false, time: '2026-12-03 17:41:00' },
    { seq: 2, agent: 'frontend-audit', text: '@reviewer [done] Frontend audit finished.\n1. Checked `v05/js/swarm-ui.js`\n2. Verified `v05/css/swarm.css`\n3. Verified `@mentions` inside code stay plain.', summary: 'Frontend audit finished.', mentions: ['reviewer'], isDone: true, isStall: false, time: '2026-12-03 17:45:00' },
    { seq: 3, agent: 'reviewer', text: '@coordinator [done] Verified #2.', summary: 'Verified #2.', mentions: ['coordinator'], isDone: true, isStall: false, time: '2026-12-03 17:48:00' },
  ],
};

test('Swarm inline card, full board, overview integration, and plan.json change filter render with live motion classes', async () => {
  const { MH, M, S, O, calls } = createFixture(sampleSwarm);
  const session = {
    id: 's-root',
    engine: 'antigravity',
    project: 'D:\\repo',
    nativeId: '00000000-0000-4000-8000-000000000001',
    nativeIds: { antigravity: '00000000-0000-4000-8000-000000000001' },
    messages: [{
      id: 'm-1',
      role: 'agent',
      engine: 'antigravity',
      status: 'completed',
      text: '已开启蜂群。',
      nativeRun: { engine: 'antigravity', protocol: 'acp', nativeId: '00000000-0000-4000-8000-000000000001' },
      execution: {
        items: [
          { id: 'c1', type: 'other', title: 'Run swarm', status: 'completed' },
          { id: 'c2', type: 'edit', title: 'File plan.json', status: 'completed', diffs: [{ path: '/C:/Users/fixture/.gemini/antigravity-cli/brain/00000000-0000-4000-8000-000000000001/.system_generated/swarm/plan.json', oldText: '', newText: '{}' }] },
          { id: 'c3', type: 'other', title: 'Run read_board', status: 'completed' },
        ],
      },
    }],
  };
  M.sessions.push(session);

  // Trigger swarm load and wait microtask queue
  S.ensure(session.id);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, ['/api/sessions/s-root/swarm']);

  // Internal swarm plan.json must be excluded from file change facts
  const facts = MH.msg.fileFacts(session.messages[0], session);
  assert.equal(facts.files.length, 0);

  // Agent message renders live animated Swarm card collapsed by default in thread
  const html = MH.msg.agentHtml(session.messages[0], { session, ui: {} });
  assert.match(html, /data-swarm-card/);
  assert.match(html, /am-swarm is-collapsed is-live/);
  assert.match(html, /sw-inline-body"[^>]*hidden/);
  assert.match(html, /data-action="sw-inline-toggle"[^>]*aria-expanded="false"/);
  assert.match(html, /sw-live-rail/);
  assert.match(html, /sw-hub-ic is-live/);
  assert.match(html, /sw-ping/);
  assert.match(html, /frontend-audit/);
  assert.match(html, /读取 agent-view\.js/);
  assert.match(html, /data-action="th-open-swarm-board"/);
  assert.match(html, /sw-mini-board/);
  assert.match(html, /蜂群编排|蜂群协同/);

  // Completed Swarm with retired workers that posted [done] + monitor reports 100% progress & 协作完成
  const completedSwarm = {
    available: true,
    active: false,
    status: 'completed',
    title: '全栈完成态验证',
    members: [
      ...Array.from({ length: 5 }, (_, i) => ({ name: 'active-' + i, state: 'done', isMonitor: false })),
      ...Array.from({ length: 4 }, (_, i) => ({ name: 'retired-' + i, state: 'killed', postedDone: true, isMonitor: false })),
      { name: 'monitor', state: 'idle', isMonitor: true },
    ],
    counts: { posts: 95 },
    posts: [],
  };
  const doneSummary = S.summarize(completedSwarm);
  assert.equal(doneSummary.phase, 'completed');
  assert.equal(doneSummary.isCompleted, true);
  assert.equal(doneSummary.isLive, false);
  assert.equal(doneSummary.done, 9);
  assert.equal(doneSummary.total, 9);
  assert.equal(doneSummary.pct, 100);
  assert.equal(doneSummary.badgeText, '协作完成');
  assert.equal(doneSummary.shortBadgeText, '已完成');

  // Right-side floating overview surfaces Swarm workers & board shortcut
  const ovData = O.data(session);
  assert.equal(ovData.subs.length, 2);
  assert.equal(ovData.swarm.available, true);
  const ovHtml = O.cardHtml(ovData);
  assert.match(ovHtml, /蜂群协作/);
  assert.match(ovHtml, /打开蜂群看板/);

  // Full board renders threads, clickable workers, default-collapsed long DONE posts, filter bar, @mentions and DONE badges
  const boardHtml = S.boardHtml(session, S.get(session.id));
  assert.match(boardHtml, /sw-board-hero is-live/);
  assert.match(boardHtml, /sw-workers-grid/);
  assert.match(boardHtml, /Workspace Audit/);
  assert.match(boardHtml, /data-step-key="sw-post-2"/);
  assert.match(boardHtml, /sw-filter-bar/);
  assert.match(boardHtml, /sw-toggle-all/);
  assert.match(boardHtml, /sw-tag is-done/);
  assert.match(boardHtml, /sw-mention/);
  assert.match(boardHtml, /<code class="sw-code">v05\/js\/swarm-ui\.js<\/code>/);

  // Swarm CSS contains keyframe animations & reduced motion guards
  const css = source('v05/css/swarm.css');
  for (const kf of ['sw-orbit-spin', 'sw-core-breathe', 'sw-ping', 'sw-rail-flow', 'sw-indeterminate-flow', 'sw-glyph-pulse', 'sw-post-in']) {
    assert.ok(css.includes('@keyframes ' + kf), 'missing @keyframes ' + kf);
  }
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  assert.match(css, /data-motion="reduced"/);

  // 0% live Swarm uses full-track indeterminate flow rather than a 12% static stub
  const zeroPctLiveSwarm = {
    ...sampleSwarm,
    members: sampleSwarm.members.map((m) => ({ ...m, state: 'running', lastPostSeq: 0, lastPostSummary: '' })),
    counts: { total: 2, running: 2, done: 0, waiting: 0, killed: 0, posts: 1 },
    posts: [sampleSwarm.posts[0]],
  };
  const zeroFx = createFixture(zeroPctLiveSwarm);
  zeroFx.M.sessions.push(session);
  zeroFx.S.ensure(session.id);
  await new Promise((r) => setImmediate(r));
  const zeroCardHtml = zeroFx.MH.msg.agentHtml(session.messages[0], { session, ui: {} });
  assert.match(zeroCardHtml, /sw-progress-track is-indeterminate/);
  assert.match(zeroCardHtml, /sw-progress-fill is-live is-indeterminate" style="width:0%"/);
  const zeroBoardHtml = zeroFx.S.boardHtml(session, zeroFx.S.get(session.id));
  assert.match(zeroBoardHtml, /sw-progress-track is-indeterminate/);
  assert.match(zeroBoardHtml, /sw-progress-fill is-live is-indeterminate" style="width:0%"/);

  // >0% live Swarm removes is-indeterminate and uses real completion width
  assert.doesNotMatch(html, /is-indeterminate/);
  assert.match(html, /sw-progress-fill is-live" style="width:50%"/);
});

test('all flow-line and shimmer keyframes satisfy seamless entry/exit math and GPU-only animation properties', () => {
  const extractKeyframes = (css, name) => {
    const start = css.indexOf('@keyframes ' + name);
    assert.ok(start >= 0, 'missing @keyframes ' + name);
    const open = css.indexOf('{', start);
    let depth = 0;
    let end = open;
    for (let i = open; i < css.length; i++) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}') {
        depth--;
        if (depth === 0) { end = i; break; }
      }
    }
    return css.slice(start, end + 1);
  };
  const extractRule = (css, selectorRegex) => {
    const m = selectorRegex.exec(css);
    assert.ok(m, 'missing selector ' + selectorRegex);
    const open = css.indexOf('{', m.index);
    const close = css.indexOf('}', open);
    return css.slice(open, close + 1);
  };
  const parsePercentProp = (block, prop) => {
    const m = new RegExp(prop + '\\s*:\\s*([0-9.]+)%').exec(block);
    assert.ok(m, `missing ${prop}% in ${block}`);
    return Number(m[1]);
  };
  const parseStartEndTranslate = (kf, axis = 'X') => {
    const fn = axis === 'Y' ? 'translateY' : 'translateX';
    const re = new RegExp(fn + '\\((-?[0-9.]+)%\\)', 'g');
    const vals = [];
    let m;
    while ((m = re.exec(kf))) vals.push(Number(m[1]));
    assert.ok(vals.length >= 2, `expected start/end ${fn} in ${kf}`);
    return { start: vals[0], end: vals[vals.length - 1] };
  };

  // 1. Periodic 200% seamless ribbons: 0% (-50%) and 100% (0%) are pixel-identical, GPU transform only
  const swarmCss = source('v05/css/swarm.css');
  const swRailKf = extractKeyframes(swarmCss, 'sw-rail-flow');
  assert.deepEqual(parseStartEndTranslate(swRailKf, 'X'), { start: -50, end: 0 });
  assert.equal(parsePercentProp(extractRule(swarmCss, /\.sw-live-rail::after\s*\{/), 'width'), 200);
  assert.equal(
    parsePercentProp(extractRule(swarmCss, /\.sw-progress-fill:is\(\.is-live,\s*\.is-running\):not\(\.is-indeterminate\)::after\s*\{/), 'width'),
    200
  );

  const threadCss = source('v05/css/thread.css');
  const skelKf = extractKeyframes(threadCss, 'th-skel-shimmer');
  assert.doesNotMatch(skelKf, /background-position/, 'th-skel-shimmer must animate GPU transform, not background-position');
  assert.deepEqual(parseStartEndTranslate(skelKf, 'X'), { start: -50, end: 0 });
  assert.equal(parsePercentProp(extractRule(threadCss, /\.th-skel-bar::after\s*\{/), 'width'), 200);

  // 2. Full-off-edge swept beams: right edge <= 0% at 0% (no pop-in) and left edge >= 100% at 100% (no cutoff)
  const sweepSpecs = [
    { file: 'v05/css/swarm.css', sel: /\.sw-progress-track\.is-indeterminate::after\s*\{/, kf: 'sw-indeterminate-flow', axis: 'X', dim: 'width' },
    { file: 'v05/css/motion.css', sel: /\.flow-line\.is-run::after\s*\{/, kf: 'mh-flow-x', axis: 'X', dim: 'width' },
    { file: 'v05/css/motion.css', sel: /\.flow-line\.is-v\.is-run::after\s*\{/, kf: 'mh-flow-y', axis: 'Y', dim: 'height' },
    { file: 'v05/css/panel-workspace.css', sel: /\.br-progress::after\s*\{/, kf: 'br-progress-slide', axis: 'X', dim: 'width' },
    { file: 'v05/css/plugins.css', sel: /\.plg-sync-bar::after\s*\{/, kf: 'plg-sync-slide', axis: 'X', dim: 'width' },
    { file: 'v05/css/ssh-workspace.css', sel: /\.ssh-flow\.is-run::after\s*\{/, kf: 'ssh-flow-x', axis: 'X', dim: 'width' },
  ];
  for (const spec of sweepSpecs) {
    const cssText = source(spec.file);
    const dimPct = parsePercentProp(extractRule(cssText, spec.sel), spec.dim);
    const kf = extractKeyframes(cssText, spec.kf);
    const { start, end } = parseStartEndTranslate(kf, spec.axis);
    const startRightEdge = (start / 100 + 1) * dimPct;
    const endLeftEdge = (end / 100) * dimPct;
    assert.ok(startRightEdge <= 0, `${spec.kf} pops in early: start right edge=${startRightEdge.toFixed(1)}% (> 0%)`);
    assert.ok(endLeftEdge >= 100, `${spec.kf} cuts off early: end left edge=${endLeftEdge.toFixed(1)}% (< 100%)`);
    assert.ok(endLeftEdge <= 115, `${spec.kf} overshoots excessively (${endLeftEdge.toFixed(1)}%), causing dead pause`);
    assert.match(kf, /0%\s*\{[^}]*opacity:\s*0\b/, `${spec.kf} must fade from opacity:0 at 0%`);
    assert.match(kf, /100%\s*\{[^}]*opacity:\s*0\b/, `${spec.kf} must fade to opacity:0 at 100%`);
  }

  // 3. SVG stroke-dashoffset beams on team-run.css: round-cap safe entry (< 0) & exit (> 100), head/tail locked
  const teamRunCss = source('v05/css/team-run.css');
  const parseOffsets = (kf) => {
    const vals = [...kf.matchAll(/stroke-dashoffset:\s*(-?[0-9.]+)/g)].map((m) => Number(m[1]));
    assert.ok(vals.length >= 2, 'missing stroke-dashoffset in ' + kf);
    return { start: vals[0], end: vals[vals.length - 1] };
  };
  const headOff = parseOffsets(extractKeyframes(teamRunCss, 'tr-flow-head'));
  const tailOff = parseOffsets(extractKeyframes(teamRunCss, 'tr-flow-tail'));
  assert.ok(-headOff.start + 12 < 0, 'tr-flow-head front must start strictly before path start');
  assert.ok(-headOff.end > 100, 'tr-flow-head back must finish strictly past path end');
  assert.ok(-tailOff.start + 30 < 0, 'tr-flow-tail front must start strictly before path start');
  assert.ok(-tailOff.end > 100, 'tr-flow-tail back must finish strictly past path end');
  assert.equal(headOff.start - headOff.end, tailOff.start - tailOff.end, 'head and tail travel distances must match');
});

const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
test('real Chrome verifies live Swarm card animations, overview integration, right-panel board, and worker drill-down', {
  timeout: 30000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const os = require('node:os');
  const { chromium } = require('./node_modules/playwright-core');
  const { createRelay } = require('../app/lib/relay');
  const { createAppServer } = require('../app/lib/http');
  const { createNativeAgentActivity } = require('../app/lib/native-agent-activity');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-swarm-browser-'));
  const agyRoot = path.join(tmp, 'antigravity-cli');
  const parentId = '00000000-0000-4000-8000-000000000001';
  const feConv = '00000000-0000-4000-8000-000000000002';
  const beConv = '00000000-0000-4000-8000-000000000003';
  const swarmDir = path.join(agyRoot, 'brain', parentId, '.system_generated', 'swarm');
  fs.mkdirSync(swarmDir, { recursive: true });
  fs.writeFileSync(path.join(swarmDir, 'swarm.json'), JSON.stringify({ version: 1, backend: 'local', swarm_id: parentId, created_at: '2026-12-03T09:40:41Z' }), 'utf8');
  fs.writeFileSync(path.join(swarmDir, 'members.json'), JSON.stringify({
    title: '彗心工作区全栈巡检演示',
    members: {
      coordinator: { conversation_id: parentId, role: 'coordinator', wake_mode: 'working', phase: 'RUNNING', killed: false, model: 'gemini-4-neon-xhigh' },
      'frontend-audit': { conversation_id: feConv, role: 'worker', wake_mode: 'working', phase: 'RUNNING', killed: false, model: 'gemini-4-neon-xhigh' },
      'backend-audit': { conversation_id: beConv, role: 'worker', wake_mode: 'mentions', phase: 'RUNNING', killed: false, model: 'gemini-4-neon-xhigh' },
      monitor: { conversation_id: '00000000-0000-4000-8000-000000000004', role: 'worker', wake_mode: 'anything', phase: 'RUNNING', killed: false, model: 'gemini-4-neon-xhigh' },
    },
  }), 'utf8');
  fs.writeFileSync(path.join(swarmDir, 'plan.json'), JSON.stringify({
    goal: { title: 'Read-only full-stack workspace audit', line: 'Parallel frontend and backend scouts feed reviewer.' },
    tasks: { 'frontend-audit': 'Audit v05 frontend WIP', 'backend-audit': 'Audit app/probes contracts', monitor: 'Watch board for stalls' },
    threads: [{ id: 't-audit', title: 'Full-stack audit', goal: 'Verify contracts and UI edges.', tasks: ['frontend-audit', 'backend-audit'] }],
  }), 'utf8');
  const writeJsonl = (fp, rows) => {
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  };
  writeJsonl(path.join(swarmDir, 'board.jsonl'), [
    { seq: 1, agent: 'coordinator', text: '@frontend-audit 请巡检 v05 前端目录并汇报关键交互与边界风险。' + '详细要求 '.repeat(35), time: '2026-12-03 17:41:00' },
    { seq: 2, agent: 'backend-audit', text: '@coordinator [done] 后端巡检完成，确认 `example/workspace-check` 的 HTTP 契约与持久化闸门：\n1. 校验 `/api/state?sessionSummary=1` 增量补丁\n2. 校验 `STORE_DURABILITY_FAILED` 降级闸门\n3. 确认 `@code-literal` 在代码块内不误转 mention', time: '2026-12-03 17:45:00' },
  ]);
  writeJsonl(path.join(agyRoot, 'brain', feConv, '.system_generated', 'logs', 'transcript.jsonl'), [
    { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-03T09:42:00Z', model: 'gemini-4-neon-xhigh', thinking: 'Checking v05/js/agent-view.js for swarm card hooks.', tool_calls: [{ name: 'read_file', args: { Path: '"D:\\\\repo\\\\v05\\\\js\\\\agent-view.js"' } }] },
    { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: '2026-12-03T09:42:02Z', content: 'Created At: x\nCompleted At: y\nShowing lines 1-100 of agent-view.js' },
  ]);

  const relay = createRelay({
    dataDir: path.join(tmp, 'data'),
    noModelCalls: true,
    resolveEngines: () => [],
    integrationEnv: {},
    skillRoots: [],
    mcpSources: [],
    nativeHistory: { roots: { codex: [], grok: [], claude: [], kimi: [], pi: [] }, home: path.join(tmp, 'home') },
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
  });
  relay.nativeAgentActivity = createNativeAgentActivity({ codexRoots: [], antigravityRoots: [agyRoot] });

  const session = relay.createSession({ engine: 'antigravity', project: tmp });
  session.nativeId = parentId;
  session.nativeIds = { antigravity: parentId };
  session.messages.push(
    { id: 'u-1', role: 'user', text: '/swarm 开启看看效果' },
    {
      id: 'm-1', role: 'agent', engine: 'antigravity', model: 'gemini-4-neon-xhigh', status: 'completed',
      text: '已开启 `/swarm` 巡检演示。',
      nativeRun: { engine: 'antigravity', protocol: 'acp', nativeId: parentId },
      execution: {
        items: [
          { id: 'c1', type: 'other', title: 'Run swarm', status: 'completed' },
          { id: 'c2', type: 'edit', title: 'File plan.json', status: 'completed', diffs: [{ path: '/C:/Users/fixture/.gemini/antigravity-cli/brain/' + parentId + '/.system_generated/swarm/plan.json', oldText: '', newText: '{}' }] },
        ],
      },
    }
  );

  const server = createAppServer({ relay, publicDir: path.join(root, 'v05'), port: 0 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(async () => {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
    await relay.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto(`http://127.0.0.1:${port}/#/task/${session.id}`);
  const card = page.locator('[data-swarm-card].is-live');
  await card.waitFor();

  // Inline Swarm card must be collapsed by default in chat threads, keeping the live orbit active
  const collapsedState = await page.evaluate(() => {
    const el = document.querySelector('[data-swarm-card]');
    const body = el?.querySelector('.sw-inline-body');
    const toggle = el?.querySelector('button[data-action="sw-inline-toggle"]');
    const orbit = el?.querySelector('.sw-orbit-group');
    const rail = el?.querySelector('.sw-live-rail');
    const changesCard = document.querySelector('.am-files');
    return {
      isCollapsed: Boolean(el && el.classList.contains('is-collapsed')),
      bodyHidden: Boolean(body && (body.hidden || getComputedStyle(body).display === 'none')),
      ariaExpanded: toggle ? toggle.getAttribute('aria-expanded') : null,
      height: el ? Math.round(el.getBoundingClientRect().height) : 0,
      orbitAnim: orbit ? getComputedStyle(orbit).animationName : '',
      hasRail: Boolean(rail),
      hasFakePlanChange: Boolean(changesCard),
    };
  });
  assert.equal(collapsedState.isCollapsed, true, JSON.stringify(collapsedState));
  assert.equal(collapsedState.bodyHidden, true, JSON.stringify(collapsedState));
  assert.equal(collapsedState.ariaExpanded, 'false');
  assert.ok(collapsedState.height > 0 && collapsedState.height < 140, JSON.stringify(collapsedState));
  assert.equal(collapsedState.orbitAnim, 'sw-orbit-spin');
  assert.equal(collapsedState.hasRail, true);
  assert.equal(collapsedState.hasFakePlanChange, false);

  // Sample real Chrome animation frames at 0%, 50%, 99% on both determinate (50%) and indeterminate (0%) states
  const frameAudit = await page.evaluate(() => {
    const sampleAnim = (host, pseudo, animName) => {
      const anim = host.getAnimations({ subtree: true }).find((a) => a.animationName === animName);
      if (!anim) return { found: false };
      const timing = anim.effect.getTiming();
      const dur = Number(timing.duration) || 1000;
      const hostWidth = host.getBoundingClientRect().width;
      const cs0 = getComputedStyle(host, pseudo);
      const pseudoWidth = parseFloat(cs0.width) || 0;
      const wasPlaying = anim.playState;
      const prevTime = anim.currentTime;
      const readAt = (frac) => {
        anim.pause();
        anim.currentTime = dur * frac;
        const cs = getComputedStyle(host, pseudo);
        const m = new DOMMatrixReadOnly(cs.transform === 'none' ? 'matrix(1,0,0,1,0,0)' : cs.transform);
        return {
          tx: Number(m.m41.toFixed(2)),
          opacity: Number(parseFloat(cs.opacity).toFixed(3)),
        };
      };
      const samples = { p0: readAt(0), p50: readAt(0.5), p99: readAt(0.99) };
      anim.currentTime = prevTime;
      if (wasPlaying === 'running') anim.play();
      return {
        found: true,
        hostWidth: Number(hostWidth.toFixed(2)),
        pseudoWidth: Number(pseudoWidth.toFixed(2)),
        samples,
      };
    };

    const cardEl = document.querySelector('[data-swarm-card]');
    const rail = cardEl?.querySelector('.sw-live-rail');
    const track = cardEl?.querySelector('.sw-progress-track');
    const fill = cardEl?.querySelector('.sw-progress-fill');

    const railSample = rail ? sampleAnim(rail, '::after', 'sw-rail-flow') : { found: false };
    const detFillSample = fill ? sampleAnim(fill, '::after', 'sw-rail-flow') : { found: false };

    // Temporarily toggle 0% indeterminate state on the live track to sample real Chrome sweep geometry
    let indetSample = { found: false };
    if (track && fill) {
      const prevW = fill.style.width;
      track.classList.add('is-indeterminate');
      fill.classList.add('is-indeterminate');
      fill.style.width = '0%';
      void track.offsetWidth;
      indetSample = sampleAnim(track, '::after', 'sw-indeterminate-flow');
      track.classList.remove('is-indeterminate');
      fill.classList.remove('is-indeterminate');
      fill.style.width = prevW;
    }
    return { railSample, detFillSample, indetSample };
  });

  // 1) Top .sw-live-rail::after seamless 200% periodic wave
  assert.equal(frameAudit.railSample.found, true, JSON.stringify(frameAudit.railSample));
  assert.ok(Math.abs(frameAudit.railSample.pseudoWidth - frameAudit.railSample.hostWidth * 2) <= 2, JSON.stringify(frameAudit.railSample));
  assert.ok(Math.abs(frameAudit.railSample.samples.p0.tx + frameAudit.railSample.hostWidth) <= 2, JSON.stringify(frameAudit.railSample));
  assert.ok(Math.abs(frameAudit.railSample.samples.p50.tx + frameAudit.railSample.hostWidth * 0.5) <= 2, JSON.stringify(frameAudit.railSample));
  assert.ok(Math.abs(frameAudit.railSample.samples.p99.tx + frameAudit.railSample.hostWidth * 0.01) <= 3, JSON.stringify(frameAudit.railSample));

  // 2) Determinate >0% .sw-progress-fill::after seamless 200% periodic sheen
  assert.equal(frameAudit.detFillSample.found, true, JSON.stringify(frameAudit.detFillSample));
  assert.ok(Math.abs(frameAudit.detFillSample.pseudoWidth - frameAudit.detFillSample.hostWidth * 2) <= 2, JSON.stringify(frameAudit.detFillSample));
  assert.ok(Math.abs(frameAudit.detFillSample.samples.p0.tx + frameAudit.detFillSample.hostWidth) <= 2, JSON.stringify(frameAudit.detFillSample));
  assert.ok(Math.abs(frameAudit.detFillSample.samples.p50.tx + frameAudit.detFillSample.hostWidth * 0.5) <= 2, JSON.stringify(frameAudit.detFillSample));
  assert.ok(Math.abs(frameAudit.detFillSample.samples.p99.tx + frameAudit.detFillSample.hostWidth * 0.01) <= 3, JSON.stringify(frameAudit.detFillSample));

  // 3) Indeterminate 0% .sw-progress-track.is-indeterminate::after full-off-edge sweep
  assert.equal(frameAudit.indetSample.found, true, JSON.stringify(frameAudit.indetSample));
  assert.ok(frameAudit.indetSample.samples.p0.tx + frameAudit.indetSample.pseudoWidth < 0, '0% frame must be strictly off-left: ' + JSON.stringify(frameAudit.indetSample));
  assert.equal(frameAudit.indetSample.samples.p0.opacity, 0);
  assert.ok(frameAudit.indetSample.samples.p50.tx > 0 && frameAudit.indetSample.samples.p50.tx < frameAudit.indetSample.hostWidth, '50% frame must be mid-track: ' + JSON.stringify(frameAudit.indetSample));
  assert.equal(frameAudit.indetSample.samples.p50.opacity, 1);
  assert.ok(frameAudit.indetSample.samples.p99.tx >= frameAudit.indetSample.hostWidth, '99% frame must already be strictly off-right (no abrupt cutoff): ' + JSON.stringify(frameAudit.indetSample));
  assert.ok(frameAudit.indetSample.samples.p99.opacity < 0.15, '99% frame must be faded out: ' + JSON.stringify(frameAudit.indetSample));

  // Expanding inline card reveals worker rows & live worker glyph animation, then collapses cleanly again
  const toggleBtn = page.locator('[data-swarm-card] button[data-action="sw-inline-toggle"]');
  await toggleBtn.click();
  await page.locator('[data-swarm-card] .sw-worker-row', { hasText: 'frontend-audit' }).waitFor();
  const expandedState = await page.evaluate(() => {
    const el = document.querySelector('[data-swarm-card]');
    const glyph = el?.querySelector('.sw-w-glyph.is-live svg');
    const toggle = el?.querySelector('button[data-action="sw-inline-toggle"]');
    return {
      isExpanded: Boolean(el && el.classList.contains('is-expanded')),
      ariaExpanded: toggle ? toggle.getAttribute('aria-expanded') : null,
      glyphAnim: glyph ? getComputedStyle(glyph).animationName : '',
    };
  });
  assert.equal(expandedState.isExpanded, true, JSON.stringify(expandedState));
  assert.equal(expandedState.ariaExpanded, 'true');
  assert.equal(expandedState.glyphAnim, 'sw-glyph-pulse');
  await toggleBtn.click();
  await page.waitForFunction(() => document.querySelector('[data-swarm-card]')?.classList.contains('is-collapsed') === true);

  // Verify floating overview shows Swarm section & board shortcut
  const ovBoardBtn = page.locator('.ov-card .ov-swarm-board-btn');
  await ovBoardBtn.waitFor();

  // Click "看板" to open right panel Swarm Board
  await page.locator('[data-swarm-card] [data-action="th-open-swarm-board"]').click();
  await page.locator('.sw-board-hero').waitFor();
  await page.locator('.sw-board-feed .sw-post', { hasText: '后端巡检完成' }).waitFor();

  // Long DONE post and task-threads section must be collapsed by default
  const initialBoardState = await page.evaluate(() => {
    const post2 = document.querySelector('details[data-step-key="sw-post-2"]');
    const threads = document.querySelector('details[data-step-key="sw-threads"]');
    const codeTags = Array.from(document.querySelectorAll('details[data-step-key="sw-post-2"] .sw-post-md code')).map((el) => el.textContent);
    const mentionsInCode = document.querySelectorAll('details[data-step-key="sw-post-2"] .sw-post-md code .sw-mention').length;
    const rawPreview = document.querySelector('details[data-step-key="sw-post-2"] .sw-post-preview')?.textContent || '';
    return {
      post2Open: Boolean(post2 && post2.open),
      threadsOpen: Boolean(threads && threads.open),
      codeTags,
      mentionsInCode,
      previewHasBacktick: rawPreview.includes('`'),
    };
  });
  assert.equal(initialBoardState.post2Open, false);
  assert.equal(initialBoardState.threadsOpen, false);
  assert.ok(initialBoardState.codeTags.includes('example/workspace-check'));
  assert.equal(initialBoardState.mentionsInCode, 0);
  assert.equal(initialBoardState.previewHasBacktick, false);

  // "全部展开" / "全部收起" toggles all folded posts cleanly
  const toggleAllBtn = page.locator('[data-action="sw-toggle-all"]');
  await toggleAllBtn.click();
  assert.equal(await toggleAllBtn.textContent(), '全部收起');
  const allOpen = await page.evaluate(() => Array.from(document.querySelectorAll('details.sw-post-fold')).every((d) => d.open));
  assert.equal(allOpen, true);
  await toggleAllBtn.click();
  assert.equal(await toggleAllBtn.textContent(), '全部展开');
  const allClosed = await page.evaluate(() => Array.from(document.querySelectorAll('details.sw-post-fold')).every((d) => !d.open));
  assert.equal(allClosed, true);

  // Filter pill "仅结论" filters feed down to DONE posts immediately
  await page.locator('[data-action="sw-filter"][data-filter="done"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.sw-board-feed .sw-post').length === 1);
  await page.locator('[data-action="sw-filter"][data-filter="all"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.sw-board-feed .sw-post').length === 2);

  // Verify inline card width flush with .am-body and razor-aligned right action controls
  const cardLayout = await page.evaluate(() => {
    const cardEl = document.querySelector('[data-swarm-card]');
    const bodyEl = cardEl?.closest('.am-body');
    const hub = cardEl?.querySelector('.sw-hub-ic');
    const fb = hub?.querySelector('.sw-mark-fallback');
    const badge = cardEl?.querySelector('.sw-badge')?.getBoundingClientRect();
    const toggle = cardEl?.querySelector('.sw-inline-toggle')?.getBoundingClientRect();
    const openBtn = cardEl?.querySelector('.sw-open-btn')?.getBoundingClientRect();
    return {
      cardW: cardEl ? Math.round(cardEl.getBoundingClientRect().width) : 0,
      bodyW: bodyEl ? Math.round(bodyEl.getBoundingClientRect().width) : 0,
      hubReady: Boolean(hub && hub.classList.contains('is-art-ready')),
      fbOpacity: fb ? parseFloat(getComputedStyle(fb).opacity) : -1,
      badgeToggleDiff: badge && toggle ? Math.abs((badge.top + badge.height / 2) - (toggle.top + toggle.height / 2)) : 99,
      toggleOpenDiff: toggle && openBtn ? Math.abs((toggle.top + toggle.height / 2) - (openBtn.top + openBtn.height / 2)) : 99,
      toggleH: toggle ? Math.round(toggle.height) : 0,
      openH: openBtn ? Math.round(openBtn.height) : 0,
      overflowPx: cardEl ? Math.max(0, cardEl.scrollWidth - cardEl.clientWidth) : -1,
    };
  });
  assert.equal(cardLayout.cardW, cardLayout.bodyW, JSON.stringify(cardLayout));
  assert.equal(cardLayout.hubReady, true, JSON.stringify(cardLayout));
  assert.equal(cardLayout.fbOpacity, 0, JSON.stringify(cardLayout));
  assert.ok(cardLayout.badgeToggleDiff <= 1.5, JSON.stringify(cardLayout));
  assert.ok(cardLayout.toggleOpenDiff <= 1.5, JSON.stringify(cardLayout));
  assert.equal(cardLayout.toggleH, cardLayout.openH, JSON.stringify(cardLayout));
  assert.equal(cardLayout.overflowPx, 0, JSON.stringify(cardLayout));

  // Verify 3-tier resilient icon fallback: WebP abort -> static PNG; all art abort -> crisp vector bee (never blank)
  const webpFailPage = await browser.newPage({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' });
  await webpFailPage.route('**/assets/swarm-mark-*.webp', (route) => route.abort());
  await webpFailPage.goto(`http://127.0.0.1:${port}/#/task/${session.id}`);
  await webpFailPage.locator('[data-swarm-card]').waitFor();
  await webpFailPage.waitForFunction(() => document.querySelector('[data-swarm-card] .sw-hub-ic')?.classList.contains('is-art-anim-failed'));
  const pngFb = await webpFailPage.evaluate(() => {
    const hub = document.querySelector('[data-swarm-card] .sw-hub-ic');
    const anim = hub?.querySelector('.sw-mark-anim');
    const stat = hub?.querySelector('.sw-mark-static');
    return {
      ready: Boolean(hub?.classList.contains('is-art-ready')),
      animDisplay: anim ? getComputedStyle(anim).display : '',
      statDisplay: stat ? getComputedStyle(stat).display : '',
      statNw: stat ? stat.naturalWidth : 0,
    };
  });
  assert.equal(pngFb.ready, true, JSON.stringify(pngFb));
  assert.equal(pngFb.animDisplay, 'none', JSON.stringify(pngFb));
  assert.equal(pngFb.statDisplay, 'block', JSON.stringify(pngFb));
  assert.ok(pngFb.statNw >= 128, JSON.stringify(pngFb));
  await webpFailPage.close();

  const allFailPage = await browser.newPage({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' });
  await allFailPage.route('**/assets/swarm-mark*', (route) => route.abort());
  await allFailPage.goto(`http://127.0.0.1:${port}/#/task/${session.id}`);
  await allFailPage.locator('[data-swarm-card]').waitFor();
  await allFailPage.waitForFunction(() => document.querySelector('[data-swarm-card] .sw-hub-ic')?.classList.contains('is-art-static-failed'));
  const vecFb = await allFailPage.evaluate(() => {
    const hub = document.querySelector('[data-swarm-card] .sw-hub-ic');
    const fb = hub?.querySelector('.sw-mark-fallback');
    return {
      ready: Boolean(hub?.classList.contains('is-art-ready')),
      fbOpacity: fb ? parseFloat(getComputedStyle(fb).opacity) : 0,
      fbVisibility: fb ? getComputedStyle(fb).visibility : '',
    };
  });
  assert.equal(vecFb.ready, false, JSON.stringify(vecFb));
  assert.ok(vecFb.fbOpacity > 0.8 && vecFb.fbVisibility === 'visible', JSON.stringify(vecFb));
  await allFailPage.close();

  // Click worker card to drill down into worker's thinking & tool trace
  await page.locator('.sw-panel-worker', { hasText: 'frontend-audit' }).click();
  await page.locator('.ag-work-list .ag-step', { hasText: '读取 agent-view.js' }).waitFor();

  assert.deepEqual(errors, []);
});

test('hasSwarmHint detects standalone multiline /swarm prompts immediately while rejecting code, quotes, indent and inline prose', async () => {
  const { M, S, calls } = createFixture(sampleSwarm);

  const positiveTexts = [
    '/swarm 并行检查仓库',
    '  ／swarm 检查前后端',
    '分析 @Codex 的输出\n/swarm\n按顺序检查',
    '摘录日志\r\n  ／swarm \t\r\n汇总结论',
    '示例\n~~~\n/swarm\n~~~\n/swarm\n执行',
  ];
  for (let i = 0; i < positiveTexts.length; i++) {
    const sid = 's-pos-' + i;
    const session = {
      id: sid,
      engine: 'antigravity',
      project: 'D:\\repo',
      messages: [{ id: 'u-' + i, role: 'user', text: positiveTexts[i] }],
    };
    M.sessions.push(session);
    assert.equal(S.hasSwarmHint(session), true, 'expected Swarm hint for: ' + JSON.stringify(positiveTexts[i]));
  }

  // Triggering ensure() on a multiline /swarm user message immediately queries /swarm without waiting for tool events
  calls.length = 0;
  S.ensure('s-pos-2');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, ['/api/sessions/s-pos-2/swarm']);

  const negativeTexts = [
    '讨论 /swarm 方案',
    '正文\n/swarm @Codex',
    '正文\n/swarm board',
    '正文\n/swarm/path',
    '正文\n/swarming',
    '正文\n/SWARM',
    '正文\n```\n/swarm\n```',
    '正文\n~~~\n/swarm\n~~~',
    '````txt\n```\n/swarm\n````',
    '正文\n> /swarm',
    '正文\n    /swarm',
    '正文\n\t/swarm',
    '正文\n`/swarm`',
    '正文\n/swarm `demo`',
  ];
  for (let i = 0; i < negativeTexts.length; i++) {
    const sid = 's-neg-' + i;
    const session = {
      id: sid,
      engine: 'antigravity',
      project: 'D:\\repo',
      messages: [{ id: 'un-' + i, role: 'user', text: negativeTexts[i] }],
    };
    M.sessions.push(session);
    assert.equal(S.hasSwarmHint(session), false, 'must NOT trigger Swarm hint for: ' + JSON.stringify(negativeTexts[i]));
  }
});
