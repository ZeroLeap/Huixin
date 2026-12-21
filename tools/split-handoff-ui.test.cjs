'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { chromium } = require('./node_modules/playwright-core');

const repo = path.resolve(__dirname, '..');
const web = path.join(repo, 'v05');
const origin = 'http://huixin.invalid';
const chrome = process.env.HUIXIN_CHROME_PATH || process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

test('agent-view groupHandoffHtml preserves default 3-arg output and supports understated queued/collapsed states', () => {
  const source = fs.readFileSync(path.join(web, 'js/agent-view.js'), 'utf8');
  const start = source.indexOf('  function groupHandoffHtml(');
  const end = source.indexOf('  function groupNoticeHtml(', start);
  assert.ok(start > 0 && end > start, 'groupHandoffHtml slice found');

  const sp = {
    id: 'sp_1',
    members: [
      { id: 'm_codex', name: 'Codex', engine: 'codex', color: '#2D9676', shape: 'circle' },
      { id: 'm_agy', name: 'Antigravity', engine: 'antigravity', color: '#5B6AD0', shape: 'squircle' },
    ],
  };
  const MH = {
    spaces: {
      byId: (id) => (id === sp.id ? sp : null),
      member: (space, id) => (space.members || []).find((m) => m.id === id) || null,
      avatar: (m) => '<span class="sp-av" data-m="' + m.id + '"></span>',
    },
    icon: (n, c) => '<svg class="' + (c || '') + '" data-ic="' + n + '"></svg>',
    tile: (e) => '<i class="tile" data-agent="' + e + '"></i>',
    engineName: (e) => ({ codex: 'Codex', antigravity: 'Antigravity' }[e] || e),
  };
  const env = {
    MH,
    memberOf: (agent) => sp.members.find((m) => m.id === agent.memberId) || null,
    esc: (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
  };
  vm.runInNewContext(source.slice(start, end) + '\nthis.render = groupHandoffHtml;', env);

  const session = { id: 's_1', spaceId: sp.id };
  const receipt = {
    id: 'u_h1',
    role: 'user',
    kind: 'group_turn',
    taskId: 'tk_1',
    groupTurn: { kind: 'handoff', fromMemberId: 'm_agy', fromMemberName: 'Antigravity', targetMemberId: 'm_codex' },
  };
  const agent = { id: 'a_1', role: 'agent', taskId: 'tk_1', memberId: 'm_codex', engine: 'codex' };

  // 1. Default 3-arg call: exact backwards-compatible wording, no .is-queued or .relay-queue-tag
  const normalHtml = env.render(receipt, agent, session);
  assert.match(normalHtml, /class="relay is-group-handoff"/);
  assert.match(normalHtml, /<b>Antigravity<\/b>.*交给 <b>Codex<\/b> 接力/);
  assert.doesNotMatch(normalHtml, /is-queued|relay-queue-tag/);

  // 2. Single queued handoff
  const queuedOne = env.render(receipt, null, session, { queued: true, queuedCount: 1 });
  assert.match(queuedOne, /class="relay is-group-handoff is-queued"/);
  assert.match(queuedOne, /<b>Antigravity<\/b>.*等待 <b>Codex<\/b> 接力/);
  assert.match(queuedOne, /<span class="relay-queue-tag">排队中<\/span>/);

  // 3. Collapsed multiple queued handoffs
  const queuedTwo = env.render(receipt, null, session, { queued: true, queuedCount: 2 });
  assert.match(queuedTwo, /class="relay is-group-handoff is-queued"/);
  assert.match(queuedTwo, /<span class="relay-queue-tag">排队中 · 2 项<\/span>/);
});

test('Split View isolates incoming handoffs per column, collapses consecutive queued handoffs, folds cancelled/ghost handoffs, and preserves unified timeline', {
  timeout: 60000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1520, height: 920 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));

  const now = Date.now();
  const isoAgo = (sec) => new Date(now - sec * 1000).toISOString();
  const engines = [
    { id: 'codex', found: true, enabled: true, protocol: 'codex', capabilities: { executionModes: ['project', 'full'] } },
    { id: 'antigravity', found: true, enabled: true, protocol: 'acp', capabilities: { executionModes: ['project', 'full'] } },
  ];
  const projects = {
    p_1: { id: 'p_1', path: 'D:/synthetic/Huixin', label: '彗心' },
  };
  const sp = {
    id: 'sp_fullstack',
    name: '示例开发小组',
    color: '#3B74B8',
    revision: 1,
    order: 0,
    folders: ['D:/synthetic/Huixin'],
    primaryFolder: 'D:/synthetic/Huixin',
    mode: 'free',
    members: [
      { id: 'm_codex', name: 'Codex', role: '后端', engine: 'codex', model: 'gpt-5', executionMode: 'full', color: '#2D9676', shape: 'circle' },
      { id: 'm_agy', name: 'Antigravity', role: '前端', engine: 'antigravity', model: 'gemini-4', executionMode: 'full', color: '#5B6AD0', shape: 'squircle' },
    ],
  };

  const session = {
    id: 's_split_1',
    title: '并排双栏接力回归测试',
    spaceId: sp.id,
    project: 'D:/synthetic/Huixin',
    engine: 'codex',
    rev: 12,
    busy: true,
    groupLanes: { m_codex: 'lane_codex', m_agy: 'lane_agy' },
    updatedAt: isoAgo(2),
    lastActivityAt: isoAgo(2),
    messages: [
      { id: 'u_1', role: 'user', text: '@全体 请联调接口并核对界面', groupTargetMode: 'all', mentionAll: true, createdAt: isoAgo(60) },
      {
        id: 'a_c1', role: 'agent', engine: 'codex', memberId: 'm_codex', taskId: 'tk_c1',
        laneSessionId: 'lane_codex', laneMessageId: 'lm_c1', status: 'completed',
        text: '后端接口已就绪，@Antigravity 请联调前端', createdAt: isoAgo(50), startedAt: isoAgo(55),
        memberSnapshot: { memberId: 'm_codex', name: 'Codex', engine: 'codex' },
      },
      // Handoff 1: Codex -> Antigravity (completed)
      {
        id: 'u_h_c2a', role: 'user', kind: 'group_turn', taskId: 'tk_a1', groupRoundId: 'r_h1', createdAt: isoAgo(48),
        groupTurn: { kind: 'handoff', roundId: 'r_h1', fromMemberId: 'm_codex', fromMemberName: 'Codex', targetMemberId: 'm_agy' },
      },
      {
        id: 'a_a1', role: 'agent', engine: 'antigravity', memberId: 'm_agy', taskId: 'tk_a1',
        laneSessionId: 'lane_agy', laneMessageId: 'lm_a1', status: 'completed',
        text: '前端联调发现一个边界条件，@Codex 请补充校验', createdAt: isoAgo(40), startedAt: isoAgo(46),
        groupTurn: { kind: 'handoff', roundId: 'r_h1', fromMemberId: 'm_codex', fromMemberName: 'Codex', targetMemberId: 'm_agy' },
        memberSnapshot: { memberId: 'm_agy', name: 'Antigravity', engine: 'antigravity' },
      },
      // Handoff 2: Antigravity -> Codex (active / streaming)
      {
        id: 'u_h_a2c_active', role: 'user', kind: 'group_turn', taskId: 'tk_c2', groupRoundId: 'r_h2', createdAt: isoAgo(35),
        groupTurn: { kind: 'handoff', roundId: 'r_h2', fromMemberId: 'm_agy', fromMemberName: 'Antigravity', targetMemberId: 'm_codex' },
      },
      {
        id: 'a_c2', role: 'agent', engine: 'codex', memberId: 'm_codex', taskId: 'tk_c2',
        laneSessionId: 'lane_codex', laneMessageId: 'lm_c2', status: 'streaming',
        text: '正在补充后端边界校验…', createdAt: isoAgo(30), startedAt: isoAgo(34),
        groupTurn: { kind: 'handoff', roundId: 'r_h2', fromMemberId: 'm_agy', fromMemberName: 'Antigravity', targetMemberId: 'm_codex' },
        memberSnapshot: { memberId: 'm_codex', name: 'Codex', engine: 'codex' },
      },
      // Cancelled unstarted ghost handoff -> MUST be folded completely!
      {
        id: 'u_h_dead_1', role: 'user', kind: 'group_turn', taskId: 'tk_dead_1', groupRoundId: 'r_dead1', createdAt: isoAgo(20),
        groupTurn: { kind: 'handoff', roundId: 'r_dead1', fromMemberId: 'm_agy', fromMemberName: 'Antigravity', targetMemberId: 'm_codex' },
      },
      {
        id: 'a_dead_1', role: 'agent', engine: 'codex', memberId: 'm_codex', taskId: 'tk_dead_1',
        laneSessionId: 'lane_codex', status: 'cancelled', text: '', createdAt: isoAgo(20),
        groupTurn: { kind: 'handoff', roundId: 'r_dead1', fromMemberId: 'm_agy', fromMemberName: 'Antigravity', targetMemberId: 'm_codex' },
      },
      // Standalone not-sent ghost handoff (no placeholder agent) -> MUST be folded completely!
      {
        id: 'u_h_dead_2', role: 'user', kind: 'group_turn', taskId: 'tk_dead_2', deliveryState: 'not-sent', createdAt: isoAgo(18),
        groupTurn: { kind: 'handoff', fromMemberId: 'm_codex', fromMemberName: 'Codex', targetMemberId: 'm_agy' },
      },
      // Two consecutive queued handoffs: Antigravity -> Codex while Codex is busy -> collapse into 1 pill ("排队中 · 2 项")!
      {
        id: 'u_h_q1', role: 'user', kind: 'group_turn', taskId: 'tk_q1', groupRoundId: 'r_q1', createdAt: isoAgo(10),
        groupTurn: { kind: 'handoff', roundId: 'r_q1', fromMemberId: 'm_agy', fromMemberName: 'Antigravity', targetMemberId: 'm_codex' },
      },
      {
        id: 'a_q1', role: 'agent', engine: 'codex', memberId: 'm_codex', taskId: 'tk_q1',
        laneSessionId: 'lane_codex', status: 'queued', text: '', createdAt: isoAgo(10),
        groupTurn: { kind: 'handoff', roundId: 'r_q1', fromMemberId: 'm_agy', fromMemberName: 'Antigravity', targetMemberId: 'm_codex' },
      },
      {
        id: 'u_h_q2', role: 'user', kind: 'group_turn', taskId: 'tk_q2', groupRoundId: 'r_q2', createdAt: isoAgo(5),
        groupTurn: { kind: 'handoff', roundId: 'r_q2', fromMemberId: 'm_agy', fromMemberName: 'Antigravity', targetMemberId: 'm_codex' },
      },
      {
        id: 'a_q2', role: 'agent', engine: 'codex', memberId: 'm_codex', taskId: 'tk_q2',
        laneSessionId: 'lane_codex', status: 'queued', text: '', createdAt: isoAgo(5),
        groupTurn: { kind: 'handoff', roundId: 'r_q2', fromMemberId: 'm_agy', fromMemberName: 'Antigravity', targetMemberId: 'm_codex' },
      },
    ],
  };

  const laneCodex = {
    id: 'lane_codex', parentSessionId: session.id, spaceId: sp.id, project: 'D:/synthetic/Huixin',
    memberId: 'm_codex', engine: 'codex', busy: true, updatedAt: isoAgo(2), lastActivityAt: isoAgo(2), messages: [],
  };
  const laneAgy = {
    id: 'lane_agy', parentSessionId: session.id, spaceId: sp.id, project: 'D:/synthetic/Huixin',
    memberId: 'm_agy', engine: 'antigravity', busy: false, updatedAt: isoAgo(40), lastActivityAt: isoAgo(40), messages: [],
  };
  const tasks = [
    { id: 'tk_c1', sessionId: 'lane_codex', status: 'completed', engine: 'codex', createdAt: isoAgo(58), startedAt: isoAgo(55), finishedAt: isoAgo(50) },
    { id: 'tk_a1', sessionId: 'lane_agy', status: 'completed', engine: 'antigravity', createdAt: isoAgo(48), startedAt: isoAgo(46), finishedAt: isoAgo(40) },
    { id: 'tk_c2', sessionId: 'lane_codex', status: 'running', engine: 'codex', createdAt: isoAgo(35), startedAt: isoAgo(34) },
    { id: 'tk_dead_1', sessionId: 'lane_codex', status: 'cancelled', engine: 'codex', createdAt: isoAgo(20), startedAt: null },
    { id: 'tk_dead_2', sessionId: 'lane_agy', status: 'cancelled', engine: 'antigravity', createdAt: isoAgo(18), startedAt: null },
    { id: 'tk_q1', sessionId: 'lane_codex', status: 'queued', engine: 'codex', createdAt: isoAgo(10), input: { text: '排队接力 1' } },
    { id: 'tk_q2', sessionId: 'lane_codex', status: 'queued', engine: 'codex', createdAt: isoAgo(5), input: { text: '排队接力 2' } },
  ];

  const sessionsMap = { [session.id]: session, [laneCodex.id]: laneCodex, [laneAgy.id]: laneAgy };
  await page.route('**/*', (route) => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname.startsWith('/api/')) {
      const sub = url.pathname.slice(5);
      if (sub === 'health') return route.fulfill({ json: { ok: true, noModelCalls: false } });
      if (sub === 'capabilities') return route.fulfill({ json: { spaces: { supported: true, enforced: ['folders'] } } });
      if (sub === 'spaces') return route.fulfill({ json: { spaces: [sp] } });
      if (sub === 'state') {
        return route.fulfill({
          json: {
            sessions: sessionsMap,
            spaces: { [sp.id]: sp },
            tasks: Object.fromEntries(tasks.map((tk) => [tk.id, tk])),
            workflows: {},
            ui: { seen: {}, dismissed: {} },
            settings: { defaultEngine: 'codex' },
            projects,
            connections: Object.fromEntries(engines.map((e) => [e.id, e])),
          },
        });
      }
      if (sub === 'sessions') return route.fulfill({ json: { sessions: Object.values(sessionsMap) } });
      if (sub === 'tasks') return route.fulfill({ json: { tasks } });
      if (sub === 'workflows') return route.fulfill({ json: { workflows: [] } });
      if (sub === 'connections') return route.fulfill({ json: { connections: engines } });
      if (sub === 'harnesses') return route.fulfill({ json: { harnesses: engines } });
      if (sub === 'projects') return route.fulfill({ json: { projects: Object.values(projects) } });
      if (sub === 'prompts') return route.fulfill({ json: { prompts: [] } });
      if (sub === 'schedules') return route.fulfill({ json: { schedules: [] } });
      if (sub === 'settings' && req.method() === 'PATCH') return route.fulfill({ json: Object.assign({ defaultEngine: 'codex' }, req.postDataJSON()) });
      const m = /^sessions\/([^/]+)$/.exec(sub);
      if (m && sessionsMap[m[1]]) return route.fulfill({ json: sessionsMap[m[1]] });
      return route.fulfill({ json: {} });
    }
    const file = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return file.startsWith(web + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
  });

  await page.addInitScript((spId) => {
    if (!localStorage.getItem('mh-v05-prefs')) {
      localStorage.setItem('mh-v05-prefs', JSON.stringify({ theme: 'light', space: spId, lastSpace: spId }));
    }
  }, sp.id);

  await page.goto(origin + '/#/task/' + session.id, { waitUntil: 'domcontentloaded' });
  await page.locator('#view .th-title', { hasText: '并排双栏接力回归测试' }).waitFor();

  // 1. Unified 全部 timeline preserves completed Codex->Antigravity & Antigravity->Codex in chronological order,
  //    folds dead/cancelled ghosts, and collapses the 2 consecutive queued handoffs into 1 pill!
  const unifiedHandoffs = await page.locator('#view .th-scroll .th-list .is-group-handoff').evaluateAll((els) => els.map((e) => ({
    queued: e.classList.contains('is-queued'),
    text: e.textContent.replace(/\s+/g, ' ').trim(),
    tag: e.querySelector('.relay-queue-tag')?.textContent?.trim() || '',
  })));
  assert.equal(unifiedHandoffs.length, 3, 'unified timeline has 2 real handoffs + 1 collapsed queued pill (0 dead ghosts)');
  assert.equal(unifiedHandoffs[0].queued, false);
  assert.match(unifiedHandoffs[0].text, /Codex.*交给 Antigravity 接力/);
  assert.equal(unifiedHandoffs[1].queued, false);
  assert.match(unifiedHandoffs[1].text, /Antigravity.*交给 Codex 接力/);
  assert.equal(unifiedHandoffs[2].queued, true);
  assert.match(unifiedHandoffs[2].text, /Antigravity.*等待 Codex 接力/);
  assert.equal(unifiedHandoffs[2].tag, '排队中 · 2 项');

  // 2. Switch to Split View (`并排`)!
  await page.locator('#view [data-action="th-layout-mode"][data-mode="lanes"]').click();
  await page.locator('#view .th-lane').nth(1).waitFor();

  const laneResults = await page.locator('#view .th-lane').evaluateAll((lanes) => lanes.map((lane) => ({
    name: lane.querySelector('.th-lane-name')?.textContent?.trim() || '',
    handoffs: Array.from(lane.querySelectorAll('.is-group-handoff')).map((e) => ({
      queued: e.classList.contains('is-queued'),
      text: e.textContent.replace(/\s+/g, ' ').trim(),
      tag: e.querySelector('.relay-queue-tag')?.textContent?.trim() || '',
    })),
  })));

  const codexLane = laneResults.find((l) => l.name === 'Codex');
  const agyLane = laneResults.find((l) => l.name === 'Antigravity');
  assert.ok(codexLane && agyLane, 'both Codex and Antigravity split columns rendered');

  // Codex column: ONLY incoming handoffs targeting Codex (1 active + 1 collapsed queued 2-item pill; ZERO Codex->Antigravity, ZERO cancelled!)
  assert.equal(codexLane.handoffs.length, 2, `Codex column must have 2 handoffs, got: ${JSON.stringify(codexLane.handoffs)}`);
  assert.equal(codexLane.handoffs.some((h) => /交给 Antigravity|等待 Antigravity/.test(h.text)), false, 'Codex column never shows outgoing Codex->Antigravity handoff');
  assert.equal(codexLane.handoffs[0].queued, false);
  assert.match(codexLane.handoffs[0].text, /Antigravity.*交给 Codex 接力/);
  assert.equal(codexLane.handoffs[1].queued, true);
  assert.match(codexLane.handoffs[1].text, /Antigravity.*等待 Codex 接力/);
  assert.equal(codexLane.handoffs[1].tag, '排队中 · 2 项');

  // Antigravity column: ONLY incoming Codex->Antigravity handoff (ZERO Antigravity->Codex, ZERO queued, ZERO cancelled!)
  assert.equal(agyLane.handoffs.length, 1, `Antigravity column must have 1 handoff, got: ${JSON.stringify(agyLane.handoffs)}`);
  assert.equal(agyLane.handoffs[0].queued, false);
  assert.match(agyLane.handoffs[0].text, /Codex.*交给 Antigravity 接力/);

  // 3. Dark theme sanity check
  await page.evaluate(() => window.MH.setTheme('dark'));
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');

  assert.deepEqual(errors, []);
});
