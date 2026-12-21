'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');

const CHROME = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const V05 = path.resolve(__dirname, '../v05');
const ORIGIN = 'http://huixin-perf-sidebar.test';

function buildFixture() {
  const members = [
    { id: 'm_ag', name: 'Antigravity', role: '前端 · 交互设计', engine: 'antigravity', model: 'gemini-4-neon', color: '#3b82f6', shape: 'squircle', executionMode: 'full' },
    { id: 'm_cx', name: 'Codex', role: '后端 · 接口验证', engine: 'codex', model: 'gpt-5.4', color: '#f43f5e', shape: 'circle', executionMode: 'full' },
  ];
  const spaces = [
    { id: 'sp_main', name: '示例实验小组', color: '#5b63b7', mode: 'free', folders: ['D:/synthetic/demo'], members, order: 0, revision: 1 },
    { id: 'sp_2', name: '示例资讯', color: '#c45d3b', mode: 'free', folders: ['D:/synthetic/b'], members, order: 1, revision: 1 },
  ];
  const makeTools = (prefix, n) => Array.from({ length: n }, (_, i) => ({
    id: `${prefix}_it_${i}`,
    type: i % 2 ? 'read' : 'execute',
    status: 'completed',
    title: i % 2 ? `Read src/mod_${i}.js` : `Run npm test -- mod_${i}`,
    detail: `D:/synthetic/demo/src/mod_${i}.js`,
  }));
  const makeHistory = (sid, turns) => {
    const msgs = [];
    for (let i = 0; i < turns; i++) {
      const m = members[i % 2];
      msgs.push({ id: `${sid}_u_${i}`, role: 'user', text: `第 ${i + 1} 轮需求说明：请继续优化性能与显示细节。`, createdAt: new Date(Date.now() - (turns - i) * 60000).toISOString() });
      msgs.push({
        id: `${sid}_a_${i}`,
        role: 'agent',
        engine: m.engine,
        memberId: m.id,
        status: 'completed',
        text: `第 ${i + 1} 轮分析结论：` + '已完成热路径排查。'.repeat(6),
        execution: { items: makeTools(`${sid}_${i}`, 12) },
        usage: { inputTokens: 8000, outputTokens: 600, totalTokens: 8600 },
        finishedAt: new Date(Date.now() - (turns - i) * 55000).toISOString(),
      });
    }
    return msgs;
  };
  const nowIso = new Date().toISOString();
  const sActive = {
    id: 's_active',
    spaceId: 'sp_main',
    project: 'D:/synthetic/demo',
    engine: 'antigravity',
    memberId: 'm_ag',
    groupTargetMode: 'all',
    groupLanes: { m_ag: 'lane_ag', m_cx: 'lane_cx' },
    title: '你继续迭代优化软件以及全面改名',
    busy: true,
    rev: 100,
    updatedAt: nowIso,
    lastActivityAt: nowIso,
    messages: [
      ...makeHistory('s_active', 12),
      {
        id: 'live_ag', role: 'agent', engine: 'antigravity', memberId: 'm_ag', laneSessionId: 'lane_ag', laneMessageId: 'lm_ag',
        status: 'streaming', text: '正在排查多会话并发卡顿根因…',
        execution: { items: [...makeTools('live_ag', 10), { id: 'live_run_ag', type: 'execute', status: 'running', title: 'Run profile' }] },
        createdAt: nowIso, startedAt: nowIso,
      },
      {
        id: 'live_cx', role: 'agent', engine: 'codex', memberId: 'm_cx', laneSessionId: 'lane_cx', laneMessageId: 'lm_cx',
        status: 'streaming', text: '正在审查后端推送链路…',
        execution: { items: [...makeTools('live_cx', 8), { id: 'live_run_cx', type: 'read', status: 'running', title: 'Read app/lib/http.js' }] },
        createdAt: nowIso, startedAt: nowIso,
      },
    ],
  };
  const laneAg = {
    id: 'lane_ag', parentSessionId: 's_active', spaceId: 'sp_main', project: 'D:/synthetic/demo',
    engine: 'antigravity', memberId: 'm_ag', groupLane: { parentSessionId: 's_active', memberId: 'm_ag' },
    busy: true, rev: 50, updatedAt: nowIso, lastActivityAt: nowIso,
    messages: [sActive.messages[sActive.messages.length - 2]],
  };
  const laneCx = {
    id: 'lane_cx', parentSessionId: 's_active', spaceId: 'sp_main', project: 'D:/synthetic/demo',
    engine: 'codex', memberId: 'm_cx', groupLane: { parentSessionId: 's_active', memberId: 'm_cx' },
    busy: true, rev: 50, updatedAt: nowIso, lastActivityAt: nowIso,
    messages: [sActive.messages[sActive.messages.length - 1]],
  };
  const bgRun1 = {
    id: 's_run1', spaceId: 'sp_main', project: 'D:/synthetic/demo', engine: 'antigravity', memberId: 'm_ag',
    title: '我想加个语音功能（语音识别文字实时上屏）', busy: true, rev: 20,
    updatedAt: new Date(Date.now() - 1000).toISOString(), lastActivityAt: new Date(Date.now() - 1000).toISOString(),
    messages: [...makeHistory('s_run1', 4), { id: 'r1_live', role: 'agent', engine: 'antigravity', memberId: 'm_ag', status: 'streaming', text: '正在设计语音链路…' }],
  };
  const bgRun2 = {
    id: 's_run2', spaceId: 'sp_main', project: 'D:/synthetic/demo', engine: 'codex', memberId: 'm_cx',
    title: '/swarm @全体成员 你两个这么多问题都没做好吗', busy: true, rev: 20,
    updatedAt: new Date(Date.now() - 2000).toISOString(), lastActivityAt: new Date(Date.now() - 2000).toISOString(),
    messages: [...makeHistory('s_run2', 4), { id: 'r2_live', role: 'agent', engine: 'codex', memberId: 'm_cx', status: 'streaming', text: '正在核对插件市场…' }],
  };
  const idle0 = {
    id: 's_idle_0', spaceId: 'sp_main', project: 'D:/synthetic/demo', engine: 'codex', memberId: 'm_cx',
    title: '修复修复', busy: false, rev: 10,
    updatedAt: new Date(Date.now() - 3600000).toISOString(), lastActivityAt: new Date(Date.now() - 3600000).toISOString(),
    messages: makeHistory('s_idle_0', 3),
  };
  const idle1 = {
    id: 's_idle_1', spaceId: 'sp_main', project: 'D:/synthetic/demo', engine: 'codex', memberId: 'm_cx',
    title: '修复', busy: false, rev: 10,
    updatedAt: new Date(Date.now() - 7200000).toISOString(), lastActivityAt: new Date(Date.now() - 7200000).toISOString(),
    messages: makeHistory('s_idle_1', 3),
  };
  const allWithKids = [sActive, bgRun1, bgRun2, idle0, idle1, laneAg, laneCx];
  const tasks = [
    { id: 't_ag', sessionId: 'lane_ag', status: 'running', engine: 'antigravity', memberId: 'm_ag', createdAt: nowIso },
    { id: 't_cx', sessionId: 'lane_cx', status: 'running', engine: 'codex', memberId: 'm_cx', createdAt: nowIso },
    { id: 't_r1', sessionId: 's_run1', status: 'running', engine: 'antigravity', memberId: 'm_ag', createdAt: nowIso },
    { id: 't_r2', sessionId: 's_run2', status: 'running', engine: 'codex', memberId: 'm_cx', createdAt: nowIso },
  ];
  const connections = [
    { id: 'antigravity', enabled: true, found: true, protocol: 'acp', capabilities: { executionModes: ['project', 'full'], canSteer: false } },
    { id: 'codex', enabled: true, found: true, protocol: 'codex', capabilities: { executionModes: ['project', 'full'], canSteer: true } },
  ];
  return { spaces, allWithKids, tasks, connections };
}

async function mountApp(page, fx, { theme = 'light', surface = 'cupertino', url = ORIGIN + '/#/task/s_active' } = {}) {
  await page.addInitScript(({ theme, surface }) => {
    localStorage.setItem('mh-v05-prefs', JSON.stringify({ theme, surface, accent: 'ember', space: 'sp_main' }));
  }, { theme, surface });
  const byId = Object.fromEntries(fx.allWithKids.map(s => [s.id, s]));
  await page.route('**/*', route => {
    const req = route.request(), u = new URL(req.url());
    if (u.origin !== ORIGIN) return route.abort();
    if (u.pathname.startsWith('/api/')) {
      if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
      const sub = u.pathname.slice(5);
      if (sub === 'health') return route.fulfill({ json: { ok: true, noModelCalls: false } });
      if (sub === 'capabilities') return route.fulfill({ json: { spaces: { supported: true, enforced: [] } } });
      if (sub === 'spaces') return route.fulfill({ json: { spaces: fx.spaces } });
      if (sub === 'state') return route.fulfill({ json: {
        sessions: byId,
        spaces: Object.fromEntries(fx.spaces.map(s => [s.id, s])),
        tasks: Object.fromEntries(fx.tasks.map(t => [t.id, t])),
        workflows: {}, settings: { maxConcurrentTasks: 4, theme }, projects: {}, ui: {},
        connections: Object.fromEntries(fx.connections.map(c => [c.id, c])),
      } });
      if (sub === 'sessions') return route.fulfill({ json: { sessions: fx.allWithKids } });
      if (sub.startsWith('sessions/') && req.method() === 'PATCH') return route.fulfill({ json: { compact: true, id: sub.slice(9), rev: 101 } });
      if (sub.startsWith('sessions/')) return route.fulfill({ json: byId[decodeURIComponent(sub.slice(9))] || {} });
      if (sub === 'tasks') return route.fulfill({ json: { tasks: fx.tasks, version: 'v1' } });
      if (sub === 'workflows') return route.fulfill({ json: { workflows: [], version: 'v1' } });
      if (sub === 'connections') return route.fulfill({ json: { connections: fx.connections } });
      return route.fulfill({ json: {} });
    }
    const file = path.resolve(V05, u.pathname === '/' ? 'index.html' : u.pathname.slice(1));
    return file.startsWith(V05 + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
  });
  await page.goto(url);
  await page.locator('.th-composer textarea').waitFor();
  await page.waitForTimeout(180);
}

test('Chinese IME stays smooth under concurrent multi-session SSE and yields time-sliced afterTyping callbacks', { skip: !fs.existsSync(CHROME) }, async () => {
  const fx = buildFixture();
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--disable-background-networking'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
    await mountApp(page, fx);

    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    const getMetrics = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));

    // 1. Verify time-sliced afterTyping pauses immediately when typing resumes
    await page.evaluate(() => {
      window.__sliceOrder = [];
      window.__sliceTimes = {};
      window.__slicePausedCheck = null;
      MH.markTyping(35);
      MH.afterTyping(() => {
        window.__sliceOrder.push('a');
        window.__sliceTimes.a = performance.now();
        const end = performance.now() + 9;
        while (performance.now() < end) {}
        // Re-arm typing for 260ms so remaining callbacks MUST yield & wait
        MH.markTyping(260);
        setTimeout(() => { window.__slicePausedCheck = window.__sliceOrder.slice(); }, 30);
      });
      MH.afterTyping(() => { window.__sliceOrder.push('b'); window.__sliceTimes.b = performance.now(); });
      MH.afterTyping(() => { window.__sliceOrder.push('c'); window.__sliceTimes.c = performance.now(); });
    });
    await page.waitForFunction(() => window.__sliceOrder.length === 3, { timeout: 3000 });
    const sliceRes = await page.evaluate(() => ({
      pausedCheck: window.__slicePausedCheck,
      finalOrder: window.__sliceOrder.slice(),
      gapMs: Math.round((window.__sliceTimes.b || 0) - (window.__sliceTimes.a || 0)),
    }));
    assert.deepEqual(sliceRes.pausedCheck, ['a'], 'remaining afterTyping callbacks must yield immediately when typing resumes');
    assert.deepEqual(sliceRes.finalOrder, ['a', 'b', 'c']);
    assert.ok(sliceRes.gapMs >= 200, `expected yielded callbacks to wait >= 200ms while typing active, got ${sliceRes.gapMs}ms`);

    // 2. Verify zero highlight DOM rebuild during active IME composition & smooth frame pacing under 25Hz SSE
    const input = page.locator('.th-composer textarea').first();
    await input.click();
    await input.fill('@全体成员 ');

    await page.evaluate(() => {
      window.__hlMutations = 0;
      const hl = document.querySelector('.th-composer .cmp-hl');
      if (hl) {
        window.__hlObs = new MutationObserver(() => { window.__hlMutations++; });
        window.__hlObs.observe(hl, { childList: true, subtree: true, characterData: true });
      }
      window.__rafGaps = [];
      let prev = performance.now();
      window.__runRaf = true;
      const tick = (now) => { window.__rafGaps.push(now - prev); prev = now; if (window.__runRaf) requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
      let seq = 200;
      window.__sse = setInterval(() => {
        const s = MH.model.session('s_active');
        if (!s) return;
        const nextS = {
          ...s, rev: ++seq, updatedAt: new Date().toISOString(),
          messages: s.messages.map((m, idx) => idx === s.messages.length - 1 ? { ...m, text: m.text + ' 增量' + seq } : m),
        };
        MH.model.upsertSession(nextS);
        MH.emit('session', nextS);
        if (seq % 10 === 0) MH.emit('sessions');
      }, 40);
    });

    const m0 = await getMetrics();
    const words = [
      [['s', 'sh', 'shu', 'shur', 'shuru'], '输入'],
      [['l', 'li', 'liu', 'liuc', 'liuch'], '流畅'],
    ];
    let mutationsDuringComposing = 0;
    for (const [steps, commit] of words) {
      for (const tok of steps) {
        await cdp.send('Input.imeSetComposition', { text: tok, selectionStart: tok.length, selectionEnd: tok.length });
        await page.waitForTimeout(20);
      }
      mutationsDuringComposing += await page.evaluate(() => window.__hlMutations);
      await cdp.send('Input.insertText', { text: commit });
      await page.waitForTimeout(340);
    }
    const m1 = await getMetrics();
    const stats = await page.evaluate(() => {
      clearInterval(window.__sse);
      window.__runRaf = false;
      if (window.__hlObs) window.__hlObs.disconnect();
      const gaps = window.__rafGaps.slice().sort((a, b) => a - b);
      // Verify sp-av look keyframes have zero var(--s) main-thread triggers & compact inline avatars disable 5-layer nested animations
      const inlineAnimCount = Array.from(document.querySelectorAll('.th-mrail .sp-av, .ws-presence .sp-av, .am .sp-av'))
        .reduce((acc, el) => acc + el.getAnimations({ subtree: false }).length + (el.querySelector('.sp-av-face')?.getAnimations({ subtree: true }).length || 0), 0);
      return {
        value: document.querySelector('.th-composer textarea').value,
        rafP95: +(gaps[Math.floor(gaps.length * 0.95)] || 0).toFixed(1),
        rafMax: +(gaps[gaps.length - 1] || 0).toFixed(1),
        inlineAnimCount,
        swarmNegativeCached: !MH.swarm.hasSwarmHint(MH.model.session('s_active')),
      };
    });
    const recalcMs = Math.round((m1.RecalcStyleDuration - m0.RecalcStyleDuration) * 1000);
    assert.equal(stats.value, '@全体成员 输入流畅');
    assert.equal(mutationsDuringComposing, 0, 'highlight DOM must not rebuild during active IME composition');
    assert.equal(stats.inlineAnimCount, 0, 'compact inline team avatars must not run nested face/eye/bob animations');
    assert.equal(stats.swarmNegativeCached, true);
    assert.ok(recalcMs < 120, `expected IME RecalcStyleDuration < 120ms, got ${recalcMs}ms`);
    assert.ok(stats.rafMax < 160, `expected IME worst rAF gap < 160ms, got ${stats.rafMax}ms`);
  } finally {
    await browser.close();
  }
});

test('embed split-pane skips hidden sidebar/rail rendering on background updates', { skip: !fs.existsSync(CHROME) }, async () => {
  const fx = buildFixture();
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--disable-background-networking'] });
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 800 }, serviceWorkers: 'block' });
    await mountApp(page, fx, { url: ORIGIN + '/?embed=1#/task/s_active' });
    const res = await page.evaluate(() => {
      MH.renderSidebar();
      MH.renderRail();
      MH.refreshShell(true);
      const sb = document.querySelector('#sidebar');
      const rail = document.querySelector('#rail');
      return {
        embed: Boolean(MH.embed),
        sbRows: sb ? sb.querySelectorAll('.sb-row').length : 0,
        railItems: rail ? rail.querySelectorAll('.rail-item').length : 0,
        composerReady: Boolean(document.querySelector('.th-composer textarea')),
      };
    });
    assert.equal(res.embed, true);
    assert.equal(res.sbRows, 0, 'embed iframe must skip rendering hidden sidebar rows');
    assert.equal(res.railItems, 0, 'embed iframe must skip rendering hidden rail items');
    assert.equal(res.composerReady, true);
  } finally {
    await browser.close();
  }
});

test('sidebar active alignment, hover/focus running spinner retention, and avatar spacing across Light & Dark themes', { skip: !fs.existsSync(CHROME) }, async () => {
  const fx = buildFixture();
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--disable-background-networking'] });
  try {
    for (const theme of ['light', 'dark']) {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
      await mountApp(page, fx, { theme, surface: 'cupertino' });
      await page.locator('.sb-row[data-session="s_active"]').waitFor({ timeout: 5000 });
      assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), theme, `expected active theme ${theme}`);

      // 1. Active running row must align flush with sibling rows and use inset border (no outer protrusion)
      const geom = await page.evaluate(() => {
        const active = document.querySelector('.sb-row[data-session="s_active"]');
        const run1 = document.querySelector('.sb-row[data-session="s_run1"]');
        const run2 = document.querySelector('.sb-row[data-session="s_run2"]');
        const aRect = active.getBoundingClientRect();
        const r1Rect = run1.getBoundingClientRect();
        const r2Rect = run2.getBoundingClientRect();
        const activeShadow = getComputedStyle(active).boxShadow;
        const activeBorderW = parseFloat(getComputedStyle(active).borderTopWidth || '0');
        const run1Bg = getComputedStyle(run1).backgroundColor;
        const run1Shadow = getComputedStyle(run1).boxShadow;
        const run2Bg = getComputedStyle(run2).backgroundColor;
        const avs = Array.from(active.querySelectorAll('.sp-who.is-multi .sp-av'));
        const avGap = avs.length >= 2 ? parseFloat(getComputedStyle(avs[1]).marginLeft) : 0;
        return {
          leftDiff: Math.abs(aRect.left - r1Rect.left),
          rightDiff: Math.abs(aRect.right - r1Rect.right),
          widthDiff: Math.abs(aRect.width - r1Rect.width),
          gap1: +(r1Rect.top - aRect.bottom).toFixed(2),
          gap2: +(r2Rect.top - r1Rect.bottom).toFixed(2),
          activeShadow,
          activeBorderW,
          run1Bg,
          run1Shadow,
          run2Bg,
          avMarginLeft: avGap,
        };
      });
      assert.ok(geom.leftDiff <= 0.5, `${theme}: active row left edge differs by ${geom.leftDiff}px`);
      assert.ok(geom.rightDiff <= 0.5, `${theme}: active row right edge differs by ${geom.rightDiff}px`);
      assert.ok(geom.widthDiff <= 0.5, `${theme}: active row width differs by ${geom.widthDiff}px`);
      assert.ok(geom.gap1 >= 3.5 && geom.gap2 >= 3.5, `${theme}: sidebar row gaps too tight (${geom.gap1}, ${geom.gap2})`);
      assert.equal(geom.activeBorderW, 0, `${theme}: active row must not have transparent outer border creating double edge`);
      assert.match(geom.activeShadow, /inset/, `${theme}: active row border must be inset`);
      assert.ok(!/0px\s+0px\s+0px\s+1px(?!\s+inset)/.test(geom.activeShadow), `${theme}: active row must not use outer 1px spread shadow: ${geom.activeShadow}`);
      assert.equal(geom.run1Bg, 'rgba(0, 0, 0, 0)', `${theme}: unselected running row must not render a filled box (${geom.run1Bg})`);
      assert.equal(geom.run1Shadow, 'none', `${theme}: unselected running row must not render a box shadow (${geom.run1Shadow})`);
      assert.equal(geom.run2Bg, 'rgba(0, 0, 0, 0)', `${theme}: unselected running row 2 must not render a filled box (${geom.run2Bg})`);
      assert.ok(geom.avMarginLeft >= -2.5, `${theme}: dual avatars overlap too aggressively (${geom.avMarginLeft}px)`);

      // 2. Clicking active running row must NOT hide its spinner via :focus-within
      await page.locator('.sb-row[data-session="s_active"]').click();
      await page.mouse.move(10, 10);
      await page.waitForTimeout(80);
      const clickedActiveSpinner = await page.evaluate(() => {
        const sp = document.querySelector('.sb-row[data-session="s_active"] .meta > .spinner');
        const more = document.querySelector('.sb-row[data-session="s_active"] .more-btn');
        return {
          spinnerDisplay: sp ? getComputedStyle(sp).display : 'missing',
          spinnerW: sp ? sp.getBoundingClientRect().width : 0,
          moreDisplay: more ? getComputedStyle(more).display : 'missing',
        };
      });
      assert.notEqual(clickedActiveSpinner.spinnerDisplay, 'none', `${theme}: active running row spinner hidden after click`);
      assert.ok(clickedActiveSpinner.spinnerW >= 8, `${theme}: active running row spinner collapsed`);
      assert.equal(clickedActiveSpinner.moreDisplay, 'none', `${theme}: action buttons must not stay stuck visible after click + mouse away`);

      // 3. Hovering a running row must keep its spinner visible alongside action buttons
      await page.locator('.sb-row[data-session="s_run1"]').hover();
      await page.waitForTimeout(140);
      const hoverRun = await page.evaluate(() => {
        const row = document.querySelector('.sb-row[data-session="s_run1"]');
        const sp = row.querySelector('.meta > .spinner');
        const more = row.querySelector('.more-btn');
        const bg = getComputedStyle(row).backgroundColor;
        return {
          spinnerDisplay: sp ? getComputedStyle(sp).display : 'missing',
          spinnerW: sp ? sp.getBoundingClientRect().width : 0,
          moreDisplay: more ? getComputedStyle(more).display : 'missing',
          bg,
        };
      });
      assert.notEqual(hoverRun.spinnerDisplay, 'none', `${theme}: hovered running row hid its spinner`);
      assert.ok(hoverRun.spinnerW >= 8, `${theme}: hovered running row spinner collapsed`);
      assert.notEqual(hoverRun.moreDisplay, 'none', `${theme}: hovered running row must still show action buttons`);
      assert.notEqual(hoverRun.bg, 'rgba(0, 0, 0, 0)', `${theme}: hovered running row must show hover fill`);

      // 4. Clicking an idle row then hovering the next row must NOT leave stuck action buttons on the clicked row
      await page.locator('.sb-row[data-session="s_idle_0"]').click();
      await page.waitForTimeout(100);
      await page.locator('.sb-row[data-session="s_idle_1"]').hover();
      await page.waitForTimeout(140);
      const idleAfterMove = await page.evaluate(() => {
        const clickedMore = document.querySelector('.sb-row[data-session="s_idle_0"] .more-btn');
        const hoveredMore = document.querySelector('.sb-row[data-session="s_idle_1"] .more-btn');
        return {
          clickedMore: clickedMore ? getComputedStyle(clickedMore).display : 'missing',
          hoveredMore: hoveredMore ? getComputedStyle(hoveredMore).display : 'missing',
        };
      });
      assert.equal(idleAfterMove.clickedMore, 'none', `${theme}: clicked idle row kept stuck action icons when hovering sibling`);
      assert.notEqual(idleAfterMove.hoveredMore, 'none', `${theme}: hovered sibling row must show action icons`);

      await page.close();
    }
  } finally {
    await browser.close();
  }
});
