'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');

const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const web = path.resolve(__dirname, '../v05');
const origin = 'http://mh.invalid';

function makeSessionFixture({ memberCount = 4 } = {}) {
  const project = 'C:/synthetic/lanes-carousel';
  const engines = {
    antigravity: { id: 'antigravity', found: true, enabled: true, protocol: 'antigravity', capabilities: { executionModes: ['full'], mcp: true } },
    codex: { id: 'codex', found: true, enabled: true, protocol: 'codex', capabilities: { executionModes: ['full'], mcp: true } },
    claude: { id: 'claude', found: true, enabled: true, protocol: 'claude', capabilities: { executionModes: ['full'], mcp: true } },
    gemini: { id: 'gemini', found: true, enabled: true, protocol: 'gemini', capabilities: { executionModes: ['full'], mcp: true } },
  };
  const allMembers = [
    { id: 'm-ag', name: 'Antigravity', role: '架构 · 前端', model: 'gemini-3.1-pro-preview', engine: 'antigravity', color: '#c06035' },
    { id: 'm-cx', name: 'Codex', role: '后端 · 接口', model: 'gpt-5.4', engine: 'codex', color: '#3b76f6' },
    { id: 'm-cl', name: 'Claude', role: '审查 · 安全', model: 'claude-opus-4-6-thinking', engine: 'claude', color: '#7c5cff' },
    { id: 'm-gm', name: 'Gemini', role: '测试 · 文档', model: 'gemini-2.5-pro', engine: 'gemini', color: '#1ea456' },
  ];
  const members = allMembers.slice(0, memberCount);
  const space = {
    id: 'team-lanes',
    name: '多智能体协作组',
    color: '#c06035',
    revision: 1,
    folders: [project],
    mode: 'free',
    members,
  };
  const now = Date.now();
  const groupLanes = {};
  const sessions = {};
  const messages = [
    {
      id: 'u-root',
      role: 'user',
      text: '请大家并行推进这次多智能体工作台体验升级，各自输出方案与验证结果。',
      groupTargetMode: 'all',
      groupRoundId: 'round-1',
      createdAt: new Date(now - 300000).toISOString(),
    },
  ];

  const replySpecs = {
    'm-ag': {
      id: 'a-ag-1',
      status: 'completed',
      model: 'gemini-3.1-pro-preview',
      startedAt: new Date(now - 240000).toISOString(),
      finishedAt: new Date(now - 81000).toISOString(), // 2 分 39 秒
      text: '已完成前端双栏视口与悬浮翻页交互设计：\n\n1. 固定最多 2 列并排，避免 3~5 位智能体同时挤压成窄条。\n2. 在对话区左右两侧提供独立外沟槽悬浮 `<` `>` 切换胶囊。\n3. 顶部成员条在 3+ 成员并排模式下升级为多选勾选芯片。',
      liveFollowup: {
        id: 'a-ag-2',
        status: 'streaming',
        model: 'gemini-3.1-pro-preview',
        startedAt: new Date(now - 45000).toISOString(),
        text: '正在补充暗色模式对比度与窄栏底部时间显示校验…',
        execution: {
          items: [
            { id: 'ag-i1', type: 'read', title: '读取 v05/css/thread.css', status: 'completed' },
            { id: 'ag-i2', type: 'commandExecution', command: 'node tools/check-syntax.cjs', status: 'running' },
          ],
        },
      },
    },
    'm-cx': {
      id: 'a-cx-1',
      status: 'completed',
      model: 'gpt-5.4',
      startedAt: new Date(now - 230000).toISOString(),
      finishedAt: new Date(now - 122000).toISOString(), // 1 分 48 秒
      text: '已完成后端多泳道 SSE 增量同步核对：\n\n- 各成员泳道按 `laneSessionId` 独立维护滚动位置与自动跟随。\n- 切换并排组合时保留未离开泳道的 DOM 状态与滚动深度。',
      liveFollowup: {
        id: 'a-cx-2',
        status: 'streaming',
        model: 'gpt-5.4',
        startedAt: new Date(now - 40000).toISOString(),
        text: '正在输出 4 路并发泳道边界验证总结，已确认零消息串扰。',
      },
    },
    'm-cl': {
      id: 'a-cl-1',
      status: 'streaming',
      model: 'claude-opus-4-6-thinking',
      startedAt: new Date(now - 120000).toISOString(),
      text: '安全与可访问性审查结果：\n\n- 悬浮翻页按钮需提供清晰的 `aria-label` 与边界禁用态。\n- 已确认顶部勾选芯片采用 `role="checkbox"` 与 `aria-checked`。',
      approvals: [{ id: 'ap-cl-1', status: 'pending', title: '确认运行全量验证命令' }],
    },
    'm-gm': {
      id: 'a-gm-1',
      status: 'completed',
      model: 'gemini-2.5-pro',
      startedAt: new Date(now - 210000).toISOString(),
      finishedAt: new Date(now - 138000).toISOString(), // 1 分 12 秒
      text: '已完成 Light / Dark 双主题 Playwright 自动化回归用例与截图验收清单。\n\n- 校验 2 成员隐藏箭头、4 成员翻页、勾选切换与底部元信息不截断。',
    },
  };

  for (const m of members) {
    const laneId = 'lane-' + m.id;
    groupLanes[m.id] = laneId;
    const spec = replySpecs[m.id];
    const isBusy = spec.status === 'streaming' || Boolean(spec.liveFollowup);
    sessions[laneId] = {
      id: laneId,
      parentSessionId: 'grp-lanes',
      spaceId: space.id,
      project,
      memberId: m.id,
      engine: m.engine,
      busy: isBusy,
      groupLane: { parentSessionId: 'grp-lanes', memberId: m.id },
      messages: [],
    };
    messages.push({
      id: spec.id,
      role: 'agent',
      engine: m.engine,
      model: spec.model,
      memberId: m.id,
      laneSessionId: laneId,
      memberSnapshot: { memberId: m.id, name: m.name, engine: m.engine, role: m.role },
      groupTurn: { roundId: 'round-1', triggerUserMessageId: 'u-root', targetMemberId: m.id },
      status: spec.status,
      startedAt: spec.startedAt,
      finishedAt: spec.finishedAt || null,
      createdAt: spec.startedAt,
      text: spec.text,
      execution: spec.execution,
      approvals: spec.approvals,
    });
    if (spec.liveFollowup) {
      const f = spec.liveFollowup;
      messages.push({
        id: f.id,
        role: 'agent',
        engine: m.engine,
        model: f.model,
        memberId: m.id,
        laneSessionId: laneId,
        memberSnapshot: { memberId: m.id, name: m.name, engine: m.engine, role: m.role },
        groupTurn: { roundId: 'round-1', triggerUserMessageId: 'u-root', targetMemberId: m.id },
        status: f.status,
        startedAt: f.startedAt,
        createdAt: f.startedAt,
        text: f.text,
        execution: f.execution,
      });
    }
  }

  sessions['grp-lanes'] = {
    id: 'grp-lanes',
    title: '多智能体并排双栏与悬浮切换升级',
    spaceId: space.id,
    project,
    memberId: members[0].id,
    engine: members[0].engine,
    groupTargetMode: 'all',
    busy: true,
    rev: 12,
    groupLanes,
    messages,
  };

  return { space, sessions, engines };
}

async function mountSyntheticThread(t, { memberCount = 4, theme = 'light', viewport = { width: 1440, height: 900 } } = {}) {
  const { space, sessions, engines } = makeSessionFixture({ memberCount });
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.addInitScript((initTheme) => {
    localStorage.setItem('mh-v05-prefs', JSON.stringify({ space: 'team-lanes', theme: initTheme }));
  }, theme);

  await context.route('**/*', (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname.startsWith('/api/')) {
      const sub = url.pathname.slice(5);
      if (sub === 'capabilities') return route.fulfill({ json: { spaces: { supported: true } } });
      if (sub === 'spaces') return route.fulfill({ json: { spaces: [space] } });
      if (sub === 'state') {
        return route.fulfill({
          json: {
            sessions,
            spaces: { [space.id]: space },
            tasks: {},
            workflows: {},
            ui: {},
            settings: {},
            projects: {},
            connections: engines,
          },
        });
      }
      if (sub === 'sessions') return route.fulfill({ json: { sessions: Object.values(sessions) } });
      if (sub === 'connections') return route.fulfill({ json: { connections: Object.values(engines) } });
      if (sub === 'tasks') return route.fulfill({ json: { tasks: [] } });
      if (sub === 'workflows') return route.fulfill({ json: { workflows: [] } });
      const sMatch = /^sessions\/([^/]+)$/.exec(sub);
      if (sMatch && sessions[sMatch[1]]) return route.fulfill({ json: sessions[sMatch[1]] });
      if (/^sessions\/[^/]+\/artifacts$/.test(sub)) return route.fulfill({ json: { artifacts: [] } });
      if (/^sessions\/[^/]+\/changes$/.test(sub)) return route.fulfill({ json: { turns: [], files: [] } });
      return route.fulfill({ json: {} });
    }
    const file = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return file.startsWith(web + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
  });

  await page.goto(origin + '/#/task/grp-lanes', { timeout: 30000 });
  await page.locator('.th-mrail:not([hidden])').waitFor();
  return { page, errors };
}

test('unit: lane pair state machine handles 2-agent passthrough, 3+ paging, FIFO checkbox toggling, and non-empty guard', {
  timeout: 40000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const { page, errors } = await mountSyntheticThread(t, { memberCount: 4 });
  const result = await page.evaluate(() => {
    const T = window.MH.thread;
    const mk = (id, state = 'done', count = 1) => ({ member: { id, name: id.toUpperCase() }, state, count });

    // 1. Default selection prefers active/running members while keeping canonical order
    const idleFirst = [mk('a', 'idle', 0), mk('b', 'idle', 0), mk('c', 'work', 1), mk('d', 'wait', 1)];
    const defActive = T.defaultLanePairIds(idleFirst);
    const middleLive = [mk('a', 'done', 1), mk('b', 'work', 1), mk('c', 'wait', 1), mk('d', 'done', 1)];
    const defMiddleLive = T.defaultLanePairIds(middleLive);

    // 2. First 2 active (or all done) defaults to first 2: [a, b]
    const allFour = [mk('a', 'work', 1), mk('b', 'work', 1), mk('c', 'wait', 1), mk('d', 'done', 1)];
    const ui = {};
    const initPair = T.resolveLanePair(allFour, ui).map((x) => x.member.id);
    const nav0 = T.lanePairNavState(allFour, T.resolveLanePair(allFour, ui));

    // 3. Step right twice -> [b, c] -> [c, d], then clamped
    const stepped1 = T.stepLanePairInUi(allFour, ui, 1);
    const pair1 = T.resolveLanePair(allFour, ui).map((x) => x.member.id);
    const stepped2 = T.stepLanePairInUi(allFour, ui, 1);
    const pair2 = T.resolveLanePair(allFour, ui).map((x) => x.member.id);
    const stepped3 = T.stepLanePairInUi(allFour, ui, 1); // boundary false
    const navEnd = T.lanePairNavState(allFour, T.resolveLanePair(allFour, ui));

    // 4. Step left back to [a, b]
    T.stepLanePairInUi(allFour, ui, -1);
    T.stepLanePairInUi(allFour, ui, -1);
    const pairBack = T.resolveLanePair(allFour, ui).map((x) => x.member.id);
    const steppedBeforeStart = T.stepLanePairInUi(allFour, ui, -1);

    // 5. FIFO checkbox replacement: [a, b] -> click c -> [b, c] -> click d -> [c, d] -> click a -> [a, d]
    T.toggleLaneMemberInUi(allFour, ui, 'c');
    const afterC = T.resolveLanePair(allFour, ui).map((x) => x.member.id);
    T.toggleLaneMemberInUi(allFour, ui, 'd');
    const afterD = T.resolveLanePair(allFour, ui).map((x) => x.member.id);
    T.toggleLaneMemberInUi(allFour, ui, 'a');
    const afterA = T.resolveLanePair(allFour, ui).map((x) => x.member.id);
    const navNonAdj = T.lanePairNavState(allFour, T.resolveLanePair(allFour, ui));
    // Verify non-contiguous [a, d] prevTarget/nextTarget match what stepping actually reveals
    const uiNonAdjPrev = { lanePair: ['a', 'd'] };
    T.stepLanePairInUi(allFour, uiNonAdjPrev, -1);
    const nonAdjPrevPair = T.resolveLanePair(allFour, uiNonAdjPrev).map((x) => x.member.id);
    const uiNonAdjNext = { lanePair: ['a', 'd'] };
    T.stepLanePairInUi(allFour, uiNonAdjNext, 1);
    const nonAdjNextPair = T.resolveLanePair(allFour, uiNonAdjNext).map((x) => x.member.id);

    // 6. Uncheck down to 1, refuse drop to 0, then add another
    T.toggleLaneMemberInUi(allFour, ui, 'd');
    const singleOnly = T.resolveLanePair(allFour, ui).map((x) => x.member.id);
    const refusedZero = T.toggleLaneMemberInUi(allFour, ui, 'a');
    const stillSingle = T.resolveLanePair(allFour, ui).map((x) => x.member.id);
    T.toggleLaneMemberInUi(allFour, ui, 'c');
    const rePaired = T.resolveLanePair(allFour, ui).map((x) => x.member.id);

    // 7. 2-member team always returns both
    const twoOnly = [mk('a'), mk('b')];
    const ui2 = {};
    const pairTwo = T.resolveLanePair(twoOnly, ui2).map((x) => x.member.id);

    return {
      defActive,
      defMiddleLive,
      initPair,
      nav0: { indexText: nav0.indexText, canPrev: nav0.canPrev, canNext: nav0.canNext, rightCount: nav0.rightHidden.length, rightHasWait: nav0.rightHasWait },
      stepped1, pair1, stepped2, pair2, stepped3,
      navEnd: { indexText: navEnd.indexText, canPrev: navEnd.canPrev, canNext: navEnd.canNext, leftCount: navEnd.leftHidden.length, leftHasWork: navEnd.leftHasWork },
      pairBack, steppedBeforeStart,
      afterC, afterD, afterA,
      navNonAdj: {
        indexText: navNonAdj.indexText, canPrev: navNonAdj.canPrev, canNext: navNonAdj.canNext,
        prevTargetId: navNonAdj.prevTarget ? navNonAdj.prevTarget.member.id : null,
        nextTargetId: navNonAdj.nextTarget ? navNonAdj.nextTarget.member.id : null,
        nonAdjPrevPair, nonAdjNextPair,
      },
      singleOnly, refusedZero, stillSingle, rePaired,
      pairTwo,
    };
  });

  assert.deepEqual(result.defActive, ['c', 'd']);
  assert.deepEqual(result.defMiddleLive, ['b', 'c']);
  assert.deepEqual(result.initPair, ['a', 'b']);
  assert.deepEqual(result.nav0, { indexText: '1–2 / 4', canPrev: false, canNext: true, rightCount: 2, rightHasWait: true });
  assert.equal(result.stepped1, true);
  assert.deepEqual(result.pair1, ['b', 'c']);
  assert.equal(result.stepped2, true);
  assert.deepEqual(result.pair2, ['c', 'd']);
  assert.equal(result.stepped3, false);
  assert.deepEqual(result.navEnd, { indexText: '3–4 / 4', canPrev: true, canNext: false, leftCount: 2, leftHasWork: true });
  assert.deepEqual(result.pairBack, ['a', 'b']);
  assert.equal(result.steppedBeforeStart, false);
  assert.deepEqual(result.afterC, ['b', 'c']);
  assert.deepEqual(result.afterD, ['c', 'd']);
  assert.deepEqual(result.afterA, ['a', 'd']);
  assert.deepEqual(result.navNonAdj, {
    indexText: '1·4 / 4', canPrev: true, canNext: true,
    prevTargetId: 'b', nextTargetId: 'c',
    nonAdjPrevPair: ['a', 'b'], nonAdjNextPair: ['c', 'd'],
  });
  assert.deepEqual(result.singleOnly, ['a']);
  assert.equal(result.refusedZero, false);
  assert.deepEqual(result.stillSingle, ['a']);
  assert.deepEqual(result.rePaired, ['a', 'c']);
  assert.deepEqual(result.pairTwo, ['a', 'b']);
  assert.deepEqual(errors, []);
});

test('E2E: 2-agent side-by-side hides floating arrows and keeps clean 2-agent rail without checkboxes', {
  timeout: 40000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const { page, errors } = await mountSyntheticThread(t, { memberCount: 2 });
  await page.locator('.th-mr-mode[data-mode="lanes"]').click();
  await page.locator('.th-lanes:not([hidden])').waitFor();

  assert.equal(await page.locator('.th-lanes .th-lane').count(), 2);
  assert.equal(await page.locator('.th-lanes').evaluate((el) => el.classList.contains('has-nav')), false);
  assert.equal(await page.locator('.th-lanes-nav.is-prev').evaluate((el) => el.hidden), true);
  assert.equal(await page.locator('.th-lanes-nav.is-next').evaluate((el) => el.hidden), true);
  assert.equal(await page.locator('.th-mrail .th-mr-chk').count(), 0);
  assert.equal(await page.locator('.th-mrail .th-mr-pair-idx').count(), 0);
  assert.deepEqual(errors, []);
});

test('E2E: 4-agent side-by-side enforces 2-column viewport, floating < > paging, checkbox toggling, focus/stream transitions, legible footer, and Light+Dark zero overflow', {
  timeout: 60000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const { page, errors } = await mountSyntheticThread(t, { memberCount: 4, theme: 'light' });

  const visibleLaneIds = () => page.locator('.th-lanes .th-lane').evaluateAll((els) => els.map((e) => e.dataset.laneMember));
  const checkedRailIds = () => page.locator('.th-mrail .th-mr-tab.is-checkable[aria-checked="true"]').evaluateAll((els) => els.map((e) => e.dataset.member));

  // Enter side-by-side lanes mode
  await page.locator('.th-mr-mode[data-mode="lanes"]').click();
  await page.locator('.th-lanes:not([hidden])').waitFor();

  // 1. At most 2 lanes rendered simultaneously (defaulting to first 2: m-ag, m-cx)
  assert.deepEqual(await visibleLaneIds(), ['m-ag', 'm-cx']);
  assert.deepEqual(await checkedRailIds(), ['m-ag', 'm-cx']);
  assert.equal(await page.locator('.th-mrail .th-mr-pair-idx').textContent(), '1–2 / 4');
  // Only checked pills show slot badges (左/右); unchecked pills must never show a slot badge
  assert.equal(await page.locator('.th-mrail .th-mr-tab[aria-checked="true"] .th-mr-slot').count(), 2);
  assert.equal(await page.locator('.th-mrail .th-mr-tab[aria-checked="false"] .th-mr-slot').count(), 0);

  // 2. Floating < and > buttons are visible, with correct boundary states, counts, and aria-labels
  const prevBtn = page.locator('.th-lanes-nav.is-prev');
  const nextBtn = page.locator('.th-lanes-nav.is-next');
  assert.equal(await prevBtn.isVisible(), true);
  assert.equal(await nextBtn.isVisible(), true);
  assert.equal(await prevBtn.isDisabled(), true);
  assert.equal(await nextBtn.isDisabled(), false);
  assert.equal(await nextBtn.locator('.th-lanes-nav-meta').textContent(), '+2');
  assert.ok((await nextBtn.getAttribute('aria-label') || '').includes('Claude'));
  assert.ok((await nextBtn.getAttribute('aria-label') || '').includes('1–2 / 4'));
  assert.equal(await nextBtn.evaluate((el) => el.classList.contains('has-wait')), true);

  // 3. Geometry & zero overlap + zero horizontal overflow + message footer legibility in Light mode
  const lightAudit = await page.evaluate(() => {
    const lanes = document.querySelector('.th-lanes');
    const grid = document.querySelector('.th-lanes-grid');
    const prev = document.querySelector('.th-lanes-nav.is-prev').getBoundingClientRect();
    const next = document.querySelector('.th-lanes-nav.is-next').getBoundingClientRect();
    const cols = Array.from(document.querySelectorAll('.th-lanes .th-lane')).map((el) => el.getBoundingClientRect());
    const whenEl = document.querySelector('.th-lane[data-lane-member="m-ag"] [data-block="a-ag-1"] .am-when');
    const modelEl = document.querySelector('.th-lane[data-lane-member="m-ag"] [data-block="a-ag-1"] .am-model');
    const factsEl = document.querySelector('.th-lane[data-lane-member="m-ag"] [data-block="a-ag-1"] .am-facts');
    return {
      docOverflow: document.documentElement.scrollWidth - window.innerWidth,
      lanesOverflow: lanes.scrollWidth - lanes.clientWidth,
      gridOverflow: grid.scrollWidth - grid.clientWidth,
      prevRight: prev.right,
      firstLaneLeft: cols[0].left,
      lastLaneRight: cols[cols.length - 1].right,
      nextLeft: next.left,
      whenText: whenEl ? whenEl.textContent : '',
      whenOverflow: whenEl ? whenEl.scrollWidth - whenEl.clientWidth : -1,
      modelText: modelEl ? modelEl.textContent : '',
      modelOverflow: modelEl ? modelEl.scrollWidth - modelEl.clientWidth : -1,
      factsText: factsEl ? factsEl.textContent : '',
      factsOverflow: factsEl ? factsEl.scrollWidth - factsEl.clientWidth : -1,
    };
  });
  assert.ok(lightAudit.docOverflow <= 1, `unexpected horizontal page overflow: ${lightAudit.docOverflow}`);
  assert.ok(lightAudit.lanesOverflow <= 1, `unexpected lanes overflow: ${lightAudit.lanesOverflow}`);
  assert.ok(lightAudit.gridOverflow <= 1, `unexpected grid overflow: ${lightAudit.gridOverflow}`);
  assert.ok(lightAudit.prevRight <= lightAudit.firstLaneLeft, `left nav overlaps left lane (${lightAudit.prevRight} > ${lightAudit.firstLaneLeft})`);
  assert.ok(lightAudit.lastLaneRight <= lightAudit.nextLeft, `right nav overlaps right lane (${lightAudit.lastLaneRight} > ${lightAudit.nextLeft})`);
  assert.ok(lightAudit.whenText.startsWith('今天 '), `expected full timestamp text, got: ${lightAudit.whenText}`);
  assert.ok(lightAudit.whenOverflow <= 1, `timestamp truncated in half-width lane (overflow=${lightAudit.whenOverflow})`);
  assert.ok(lightAudit.modelText.startsWith('gemini-3.1-pro-preview'), `expected model name, got: ${lightAudit.modelText}`);
  assert.ok(lightAudit.modelOverflow <= 1, `model name truncated in 1440px lane (overflow=${lightAudit.modelOverflow})`);
  assert.ok(lightAudit.factsText.includes('用时 2 分 39 秒'), `expected duration text, got: ${lightAudit.factsText}`);
  assert.ok(lightAudit.factsOverflow <= 1, `facts truncated (overflow=${lightAudit.factsOverflow})`);

  // 4. Floating > and < stepping across all 4 agents
  await nextBtn.click();
  assert.deepEqual(await visibleLaneIds(), ['m-cx', 'm-cl']);
  assert.deepEqual(await checkedRailIds(), ['m-cx', 'm-cl']);
  assert.equal(await page.locator('.th-mrail .th-mr-pair-idx').textContent(), '2–3 / 4');
  assert.equal(await prevBtn.isDisabled(), false);
  assert.equal(await nextBtn.isDisabled(), false);
  assert.equal(await prevBtn.locator('.th-lanes-nav-meta').textContent(), '+1');
  assert.equal(await nextBtn.locator('.th-lanes-nav-meta').textContent(), '+1');

  await nextBtn.click();
  assert.deepEqual(await visibleLaneIds(), ['m-cl', 'm-gm']);
  assert.deepEqual(await checkedRailIds(), ['m-cl', 'm-gm']);
  assert.equal(await page.locator('.th-mrail .th-mr-pair-idx').textContent(), '3–4 / 4');
  assert.equal(await prevBtn.isDisabled(), false);
  assert.equal(await nextBtn.isDisabled(), true);
  assert.equal(await prevBtn.locator('.th-lanes-nav-meta').textContent(), '+2');

  await prevBtn.click();
  assert.deepEqual(await visibleLaneIds(), ['m-cx', 'm-cl']);
  await prevBtn.click();
  assert.deepEqual(await visibleLaneIds(), ['m-ag', 'm-cx']);

  // 5. Top-bar checkbox multi-select toggling
  // Clicking unchecked Gemini replaces oldest (Antigravity) -> [Codex, Gemini]
  await page.locator('.th-mrail .th-mr-tab[data-member="m-gm"]').click();
  assert.deepEqual(await visibleLaneIds(), ['m-cx', 'm-gm']);
  assert.deepEqual(await checkedRailIds(), ['m-cx', 'm-gm']);
  assert.equal(await page.locator('.th-mrail .th-mr-pair-idx').textContent(), '2·4 / 4');

  // Unchecking Codex leaves 1 clean lane (Gemini), never 0 empty lanes
  await page.locator('.th-mrail .th-mr-tab[data-member="m-cx"]').click();
  assert.deepEqual(await visibleLaneIds(), ['m-gm']);
  assert.deepEqual(await checkedRailIds(), ['m-gm']);
  assert.equal(await page.locator('.th-lanes').evaluate((el) => el.classList.contains('is-single-lane')), true);

  // Clicking sole checked Gemini does NOT leave 0 empty lanes
  await page.locator('.th-mrail .th-mr-tab[data-member="m-gm"]').click();
  assert.deepEqual(await visibleLaneIds(), ['m-gm']);

  // Checking Antigravity pairs [Antigravity, Gemini] in canonical order (left=Antigravity, right=Gemini)
  await page.locator('.th-mrail .th-mr-tab[data-member="m-ag"]').click();
  assert.deepEqual(await visibleLaneIds(), ['m-ag', 'm-gm']);
  assert.deepEqual(await checkedRailIds(), ['m-ag', 'm-gm']);
  assert.equal(await page.locator('.th-mrail .th-mr-tab[data-member="m-ag"]').getAttribute('data-lane-slot'), '1');
  assert.equal(await page.locator('.th-mrail .th-mr-tab[data-member="m-gm"]').getAttribute('data-lane-slot'), '2');

  // 6. 对话流 preserves pair when toggling back to 并排; 专注 enters single-member focus; 全部 resets pair
  await page.locator('.th-mr-mode[data-mode="stream"]').click();
  await page.waitForFunction(() => document.querySelector('.th-lanes')?.hidden === true && document.querySelector('.th-scroll')?.hidden === false);
  await page.locator('.th-mr-mode[data-mode="lanes"]').click();
  await page.locator('.th-lanes:not([hidden])').waitFor();
  assert.deepEqual(await visibleLaneIds(), ['m-ag', 'm-gm']);

  // Clicking 专注 on Gemini lane header focuses Gemini cleanly
  await page.locator('.th-lane[data-lane-member="m-gm"] .th-lane-expand').click();
  await page.waitForFunction(() => document.querySelector('.th-lanes')?.hidden === true && document.querySelector('.thread')?.classList.contains('is-member-focus'));
  assert.equal(await page.locator('.th-list [data-block="a-gm-1"]').count(), 1);
  assert.equal(await page.locator('.th-list [data-block="a-ag-1"]').count(), 0);

  // Returning to 全部 resets pair selection so 并排 starts fresh at [m-ag, m-cx]
  await page.locator('.th-mrail .th-mr-tab[data-member="__all__"]').click();
  await page.waitForFunction(() => !document.querySelector('.thread')?.classList.contains('is-member-focus'));
  await page.locator('.th-mr-mode[data-mode="lanes"]').click();
  await page.locator('.th-lanes:not([hidden])').waitFor();
  assert.deepEqual(await visibleLaneIds(), ['m-ag', 'm-cx']);

  // 7. Dark mode check: zero horizontal overflow and zero overlap
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark';
  });
  const darkAudit = await page.evaluate(() => {
    const lanes = document.querySelector('.th-lanes');
    const grid = document.querySelector('.th-lanes-grid');
    const prev = document.querySelector('.th-lanes-nav.is-prev').getBoundingClientRect();
    const next = document.querySelector('.th-lanes-nav.is-next').getBoundingClientRect();
    const cols = Array.from(document.querySelectorAll('.th-lanes .th-lane')).map((el) => el.getBoundingClientRect());
    const navBg = getComputedStyle(document.querySelector('.th-lanes-nav.is-next')).backgroundColor;
    const navBf = getComputedStyle(document.querySelector('.th-lanes-nav.is-next')).backdropFilter;
    const checkedChkBg = getComputedStyle(document.querySelector('.th-mrail .th-mr-chk.is-checked')).backgroundColor;
    const uncheckedChkBg = getComputedStyle(document.querySelector('.th-mrail .th-mr-chk:not(.is-checked)')).backgroundColor;
    return {
      docOverflow: document.documentElement.scrollWidth - window.innerWidth,
      lanesOverflow: lanes.scrollWidth - lanes.clientWidth,
      gridOverflow: grid.scrollWidth - grid.clientWidth,
      prevRight: prev.right,
      firstLaneLeft: cols[0].left,
      lastLaneRight: cols[cols.length - 1].right,
      nextLeft: next.left,
      navBg,
      navBf,
      checkedChkBg,
      uncheckedChkBg,
    };
  });
  assert.ok(darkAudit.docOverflow <= 1, `dark mode horizontal overflow: ${darkAudit.docOverflow}`);
  assert.ok(darkAudit.lanesOverflow <= 1, `dark mode lanes overflow: ${darkAudit.lanesOverflow}`);
  assert.ok(darkAudit.gridOverflow <= 1, `dark mode grid overflow: ${darkAudit.gridOverflow}`);
  assert.ok(darkAudit.prevRight <= darkAudit.firstLaneLeft, 'dark mode left nav overlaps lane');
  assert.ok(darkAudit.lastLaneRight <= darkAudit.nextLeft, 'dark mode right nav overlaps lane');
  assert.equal(darkAudit.navBf, 'none', 'floating nav must avoid continuous backdrop-filter jank');
  assert.notEqual(darkAudit.checkedChkBg, darkAudit.uncheckedChkBg, 'dark mode checked checkbox must keep distinct accent fill');

  assert.deepEqual(errors, []);
});

test('E2E: waiting user bubbles expose inline 立即补充 (checkpoint + native steer) and 撤回, and narrow streaming footer never clips', {
  timeout: 45000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 960, height: 860 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  const project = 'C:/synthetic/queued-inline';
  const now = Date.now();
  const agyConn = { id: 'antigravity', found: true, enabled: true, protocol: 'acp', capabilities: { executionModes: ['full'], canSteer: false } };
  const cxConn = { id: 'codex', found: true, enabled: true, protocol: 'codex', capabilities: { executionModes: ['full'], canSteer: true } };
  const qSpace = {
    id: 'sp-q', name: '队列分工组', color: '#c06035', revision: 1, folders: [project], mode: 'free',
    members: [
      { id: 'ma', name: 'MemberA', engine: 'antigravity', color: '#c06035' },
      { id: 'mb', name: 'MemberB', engine: 'codex', color: '#3b76f6' },
    ]
  };
  const sessions = {
    's-agy': {
      id: 's-agy', title: 'Antigravity 排队补充测试', project, engine: 'antigravity', busy: true, rev: 3,
      messages: [
        { id: 'u1', role: 'user', text: '帮我分析性能瓶颈', createdAt: new Date(now - 60000).toISOString() },
        {
          id: 'a1', role: 'agent', engine: 'antigravity', model: 'gemini-3.1-pro-preview',
          status: 'streaming', deliveryState: 'accepted', startedAt: new Date(now - 24000).toISOString(),
          createdAt: new Date(now - 24000).toISOString(), text: ''
        },
        {
          id: 'u2', role: 'user', taskId: 't-agy-q1', text: '顺便把缓存策略也一起核对',
          waitingForTurn: true, queueReason: { code: 'session-busy' }, createdAt: new Date(now - 5000).toISOString()
        }
      ]
    },
    's-cx': {
      id: 's-cx', title: 'Codex 原生引导测试', project, engine: 'codex', busy: true, rev: 3,
      messages: [
        { id: 'cu1', role: 'user', text: '重构路由模块', createdAt: new Date(now - 60000).toISOString() },
        {
          id: 'ca1', role: 'agent', engine: 'codex', model: 'gpt-5.4', turnId: 'turn-cx-9',
          status: 'streaming', startedAt: new Date(now - 20000).toISOString(),
          createdAt: new Date(now - 20000).toISOString(), text: '正在检查路由表…'
        },
        {
          id: 'cu2', role: 'user', taskId: 't-cx-q1', text: '记得保留旧版回调兼容',
          waitingForTurn: true, queueReason: { code: 'session-busy' }, createdAt: new Date(now - 4000).toISOString()
        }
      ]
    },
    'grp-q': {
      id: 'grp-q', title: '广播队列隔离测试', spaceId: 'sp-q', project,
      engine: 'antigravity', memberId: 'ma', groupTargetMode: 'all', busy: true, rev: 5,
      groupLanes: { ma: 'lane-ma', mb: 'lane-mb' },
      messages: [
        { id: 'gu1', role: 'user', text: '第一轮广播', groupTargetMode: 'all', groupRoundId: 'gr1', createdAt: new Date(now - 60000).toISOString() },
        { id: 'ga1', role: 'agent', engine: 'antigravity', memberId: 'ma', laneSessionId: 'lane-ma', status: 'streaming', groupTurn: { roundId: 'gr1', triggerUserMessageId: 'gu1', targetMemberId: 'ma' }, text: 'A 正在执行…' },
        { id: 'gb1', role: 'agent', engine: 'codex', memberId: 'mb', laneSessionId: 'lane-mb', status: 'completed', groupTurn: { roundId: 'gr1', triggerUserMessageId: 'gu1', targetMemberId: 'mb' }, text: 'B 已完成。' },
        { id: 'gu2', role: 'user', text: '第二轮广播补充', groupTargetMode: 'all', groupRoundId: 'gr2', waitingForTurn: true, queueReason: { code: 'session-busy' }, createdAt: new Date(now - 3000).toISOString() },
        { id: 'ga2', role: 'agent', engine: 'antigravity', memberId: 'ma', laneSessionId: 'lane-ma', taskId: 't-ma-q2', status: 'streaming', deliveryState: 'queued', groupTurn: { roundId: 'gr2', triggerUserMessageId: 'gu2', targetMemberId: 'ma' }, text: '' },
        { id: 'gb2', role: 'agent', engine: 'codex', memberId: 'mb', laneSessionId: 'lane-mb', status: 'completed', groupTurn: { roundId: 'gr2', triggerUserMessageId: 'gu2', targetMemberId: 'mb' }, text: 'B 已处理第二轮。' },
      ]
    },
    'lane-ma': { id: 'lane-ma', parentSessionId: 'grp-q', spaceId: 'sp-q', project, memberId: 'ma', engine: 'antigravity', busy: true, groupLane: { parentSessionId: 'grp-q', memberId: 'ma' }, messages: [] },
    'lane-mb': { id: 'lane-mb', parentSessionId: 'grp-q', spaceId: 'sp-q', project, memberId: 'mb', engine: 'codex', busy: false, groupLane: { parentSessionId: 'grp-q', memberId: 'mb' }, messages: [] },
  };
  const tasks = [
    { id: 't-agy-q1', sessionId: 's-agy', status: 'queued', engine: 'antigravity', queueReason: { code: 'session-busy' }, input: { text: '顺便把缓存策略也一起核对', engine: 'antigravity' } },
    { id: 't-cx-q1', sessionId: 's-cx', status: 'queued', engine: 'codex', queueReason: { code: 'session-busy' }, input: { text: '记得保留旧版回调兼容', engine: 'codex' } },
    { id: 't-ma-q2', sessionId: 'lane-ma', memberId: 'ma', status: 'queued', engine: 'antigravity', queueReason: { code: 'session-busy' }, input: { text: '第二轮广播补充', engine: 'antigravity', memberId: 'ma', groupTurn: { roundId: 'gr2', triggerUserMessageId: 'gu2', targetMemberId: 'ma' } } },
  ];
  const taskMap = Object.fromEntries(tasks.map((x) => [x.id, x]));

  await context.route('**/*', (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname.startsWith('/api/')) {
      const sub = url.pathname.slice(5);
      if (sub === 'capabilities') return route.fulfill({ json: { spaces: { supported: true } } });
      if (sub === 'spaces') return route.fulfill({ json: { spaces: [qSpace] } });
      if (sub === 'state') {
        return route.fulfill({
          json: { sessions, spaces: { [qSpace.id]: qSpace }, tasks: taskMap, workflows: {}, ui: {}, settings: {}, projects: {}, connections: { antigravity: agyConn, codex: cxConn } },
        });
      }
      if (sub === 'sessions') return route.fulfill({ json: { sessions: Object.values(sessions) } });
      if (sub === 'connections') return route.fulfill({ json: { connections: [agyConn, cxConn] } });
      if (sub === 'tasks') return route.fulfill({ json: { tasks } });
      if (sub === 'workflows') return route.fulfill({ json: { workflows: [] } });
      const sMatch = /^sessions\/([^/]+)$/.exec(sub);
      if (sMatch && sessions[sMatch[1]]) return route.fulfill({ json: sessions[sMatch[1]] });
      if (/^sessions\/[^/]+\/(artifacts|changes)$/.test(sub)) return route.fulfill({ json: { artifacts: [], turns: [], files: [] } });
      return route.fulfill({ json: {} });
    }
    const file = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return file.startsWith(web + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
  });

  await page.goto(origin + '/#/task/s-agy', { timeout: 30000 });
  const guideBtn = page.locator('[data-block="u2"] .um-delivery button[data-action="th-queued-guide"]');
  const recallBtn = page.locator('[data-block="u2"] .um-delivery button[data-action="th-queued-recall"]');
  await guideBtn.waitFor();
  assert.equal(await guideBtn.textContent(), '立即补充');
  assert.equal(await guideBtn.getAttribute('data-guide-mode'), 'checkpoint');
  assert.equal(await recallBtn.textContent(), '撤回');

  // Verify narrow streaming footer ("引擎处理中 · 已用时 ...") never clips off the right edge
  await page.setViewportSize({ width: 520, height: 860 });
  const narrowFooter = await page.evaluate(() => {
    const am = document.querySelector('[data-block="a1"]');
    const foot = am.querySelector('.am-foot');
    const when = am.querySelector('.am-when');
    const dur = am.querySelector('.am-live-dur');
    const amR = am.getBoundingClientRect();
    const durR = dur ? dur.getBoundingClientRect() : null;
    return {
      footOverflow: foot ? foot.scrollWidth - foot.clientWidth : -1,
      whenOverflow: when ? when.scrollWidth - when.clientWidth : -1,
      whenText: when ? when.textContent : '',
      durText: dur ? dur.textContent : '',
      durClippedRight: durR ? durR.right - amR.right : -1,
    };
  });
  assert.ok(narrowFooter.whenText.startsWith('今天 '), `narrow timestamp broken: ${narrowFooter.whenText}`);
  assert.ok(narrowFooter.whenOverflow <= 1, `narrow timestamp truncated: ${narrowFooter.whenOverflow}`);
  assert.ok(narrowFooter.durText.includes('已用时'), `missing live dur: ${narrowFooter.durText}`);
  assert.ok(narrowFooter.durClippedRight <= 2, `live duration clipped off right edge: ${narrowFooter.durClippedRight}`);

  // Clicking 立即补充 on Antigravity calls M.guideQueued('t-agy-q1'), clicking 撤回 calls M.recallQueued / M.cancelTask
  await page.evaluate(() => {
    window.__calls = [];
    MH.model.guideQueued = async (id) => { window.__calls.push(['guideQueued', id]); return { mode: 'checkpoint', stopped: true }; };
    MH.model.steerQueued = async (id, turnId) => { window.__calls.push(['steerQueued', id, turnId]); return { task: { steerDelivery: { state: 'accepted' } } }; };
    MH.model.recallQueued = async (id) => { window.__calls.push(['recallQueued', id]); };
  });
  await guideBtn.click();
  await recallBtn.click();
  assert.deepEqual(await page.evaluate(() => window.__calls), [
    ['guideQueued', 't-agy-q1'],
    ['recallQueued', 't-agy-q1'],
  ]);

  // Switch to Codex session: 立即补充 routes to M.steerQueued with expectedTurnId
  await page.evaluate(() => { window.__calls = []; location.hash = '#/task/s-cx'; });
  const cxGuideBtn = page.locator('[data-block="cu2"] .um-delivery button[data-action="th-queued-guide"]');
  await cxGuideBtn.waitFor();
  assert.equal(await cxGuideBtn.getAttribute('data-guide-mode'), 'native');
  assert.equal(await cxGuideBtn.getAttribute('data-turn-id'), 'turn-cx-9');
  await cxGuideBtn.click();
  assert.deepEqual(await page.evaluate(() => window.__calls), [['steerQueued', 't-cx-q1', 'turn-cx-9']]);

  // Multi-member broadcast queued task scoping: only the member whose lane is queued gets inline buttons, targeting its own taskId
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(() => { location.hash = '#/task/grp-q'; });
  await page.locator('.th-mrail:not([hidden])').waitFor();
  await page.locator('.th-mr-mode[data-mode="lanes"]').click();
  await page.locator('.th-lanes:not([hidden])').waitFor();
  const laneAGuide = page.locator('.th-lane[data-lane-member="ma"] [data-block="gu2"] .um-delivery button[data-action="th-queued-guide"]');
  const laneBDelivery = page.locator('.th-lane[data-lane-member="mb"] [data-block="gu2"] .um-delivery');
  await laneAGuide.waitFor();
  assert.equal(await laneAGuide.getAttribute('data-task'), 't-ma-q2');
  assert.equal(await laneBDelivery.count(), 0, 'lane B must not inherit member A queued status or buttons for a broadcast user bubble');

  assert.deepEqual(errors, []);
});
