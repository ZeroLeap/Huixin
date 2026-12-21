'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');

const chrome = process.env.HUIXIN_CHROME_PATH || process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const root = path.resolve(__dirname, '..');
const web = path.join(root, 'v05');
const origin = 'http://mh.invalid';
const readV05 = (rel) => fs.readFileSync(path.join(web, rel), 'utf8');

function makeFixture() {
  const project = 'C:/synthetic/smooth-ux';
  const engines = {
    antigravity: { id: 'antigravity', found: true, enabled: true, protocol: 'antigravity', capabilities: { executionModes: ['full'], mcp: true } },
    codex: { id: 'codex', found: true, enabled: true, protocol: 'codex', capabilities: { executionModes: ['full'], mcp: true } },
    claude: { id: 'claude', found: true, enabled: true, protocol: 'claude', capabilities: { executionModes: ['full'], mcp: true } },
    gemini: { id: 'gemini', found: true, enabled: true, protocol: 'gemini', capabilities: { executionModes: ['full'], mcp: true } },
  };
  const members = [
    { id: 'm-ag', name: 'Antigravity', role: '前端', model: 'gemini-3.1-pro', engine: 'antigravity', color: '#c06035' },
    { id: 'm-cx', name: 'Codex', role: '后端', model: 'gpt-5.4', engine: 'codex', color: '#3b76f6' },
    { id: 'm-cl', name: 'Claude', role: '审查', model: 'claude-opus-4-6', engine: 'claude', color: '#7c5cff' },
    { id: 'm-gm', name: 'Gemini', role: '测试', model: 'gemini-2.5-pro', engine: 'gemini', color: '#1ea456' },
  ];
  const space = {
    id: 'team-smooth',
    name: '丝滑体验组',
    color: '#c06035',
    revision: 1,
    folders: [project],
    primaryFolder: project,
    mode: 'free',
    members,
  };
  const now = Date.now();
  const iso = (msAgo) => new Date(now - msAgo).toISOString();
  const groupLanes = {};
  const sessions = {};
  const grpMessages = [
    { id: 'u-root', role: 'user', text: '请大家协作完成丝滑切换与右边界裁切修复。', groupTargetMode: 'all', groupRoundId: 'r1', createdAt: iso(180000) },
  ];
  for (const m of members) {
    const laneId = 'lane-' + m.id;
    groupLanes[m.id] = laneId;
    sessions[laneId] = {
      id: laneId, parentSessionId: 'grp-1', spaceId: space.id, project,
      memberId: m.id, engine: m.engine, busy: false,
      groupLane: { parentSessionId: 'grp-1', memberId: m.id }, messages: [],
    };
    grpMessages.push({
      id: 'a-' + m.id, role: 'agent', engine: m.engine, model: m.model,
      memberId: m.id, laneSessionId: laneId,
      memberSnapshot: { memberId: m.id, name: m.name, engine: m.engine, role: m.role },
      groupTurn: { roundId: 'r1', triggerUserMessageId: 'u-root', targetMemberId: m.id },
      status: 'completed', startedAt: iso(120000), finishedAt: iso(60000), createdAt: iso(120000),
      text: `${m.name} 已完成本轮视觉与动效核查，输出稳定无闪烁。`,
    });
  }
  sessions['grp-1'] = {
    id: 'grp-1', title: '多成员丝滑切换会话', spaceId: space.id, project,
    memberId: 'm-ag', engine: 'antigravity', groupTargetMode: 'all',
    busy: false, rev: 6, groupLanes, updatedAt: iso(5000), lastActivityAt: iso(5000),
    messages: grpMessages,
  };
  // Tall personal thread with scrollable messages for scroll-preservation & thread-to-thread switch checks
  const tallMessages = [];
  for (let i = 0; i < 8; i++) {
    tallMessages.push({ id: 'tu-' + i, role: 'user', text: `第 ${i + 1} 轮问题：检查切换时是否保留滚动位置并且没有白屏闪烁。`, createdAt: iso(60000 - i * 3000) });
    tallMessages.push({
      id: 'ta-' + i, role: 'agent', engine: 'codex', model: 'gpt-5.4', status: 'completed',
      startedAt: iso(59000 - i * 3000), finishedAt: iso(58000 - i * 3000), createdAt: iso(59000 - i * 3000),
      text: `第 ${i + 1} 轮回复：验证平滑过渡。\n\n- 校验淡出快照不会残留。\n- 校验入场透明度不跌至 0。\n- 校验滚动深度保持。`,
    });
  }
  sessions['t-alpha'] = {
    id: 't-alpha', title: '对话切换测试 A', spaceId: null, project,
    engine: 'codex', busy: false, rev: 4, updatedAt: iso(20000), lastActivityAt: iso(20000),
    messages: tallMessages,
  };
  sessions['t-beta'] = {
    id: 't-beta', title: '对话切换测试 B', spaceId: null, project,
    engine: 'antigravity', busy: false, rev: 3, updatedAt: iso(10000), lastActivityAt: iso(10000),
    messages: [
      { id: 'bu-1', role: 'user', text: '切到会话 B 的第一条消息', createdAt: iso(12000) },
      { id: 'ba-1', role: 'agent', engine: 'antigravity', model: 'gemini-3.1-pro', status: 'completed', text: '会话 B 内容已就绪。', createdAt: iso(10000) },
    ],
  };
  const projects = { 'p-smooth': { id: 'p-smooth', path: project, label: 'Smooth Studio', pinned: true } };
  const browserState = {
    sessionId: 'lane-m-ag', engine: 'antigravity', enabled: true, status: 'ready',
    url: 'https://preview.huixin.local/smooth', title: 'Smooth Preview',
    generation: 'gen-1', revision: 1, nativeView: false,
    tabs: [{ id: 'bt-1', title: 'Smooth Preview', url: 'https://preview.huixin.local/smooth', active: true }],
    activeTabId: 'bt-1',
    capabilities: { mcp: true, turnAccess: true, modelConfigured: true, modelConnected: true },
  };
  return { space, sessions, engines, projects, browserState };
}

async function mountApp(t, { hash = '#/task/t-alpha', space = null, viewport = { width: 1440, height: 900 }, reducedMotion = 'no-preference' } = {}) {
  const fx = makeFixture();
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport, serviceWorkers: 'block', reducedMotion });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

  await page.addInitScript(({ initSpace, motionPref }) => {
    localStorage.setItem('mh-v05-prefs', JSON.stringify({ theme: 'light', surface: 'cupertino', space: initSpace, motion: motionPref }));
  }, { initSpace: space, motionPref: reducedMotion === 'reduce' ? 'reduced' : 'full' });

  await context.route('**/*', (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname.startsWith('/api/')) {
      const sub = url.pathname.slice(5);
      if (sub === 'capabilities') return route.fulfill({ json: { spaces: { supported: true } } });
      if (sub === 'spaces') return route.fulfill({ json: { spaces: [fx.space] } });
      if (sub === 'state') {
        return route.fulfill({
          json: {
            sessions: fx.sessions, spaces: { [fx.space.id]: fx.space }, tasks: {}, workflows: {},
            ui: {}, settings: { theme: 'light' }, projects: fx.projects, connections: fx.engines,
          },
        });
      }
      if (sub === 'sessions') return route.fulfill({ json: { sessions: Object.values(fx.sessions) } });
      if (sub === 'projects') return route.fulfill({ json: { projects: Object.values(fx.projects) } });
      if (sub === 'connections') return route.fulfill({ json: { connections: Object.values(fx.engines) } });
      if (sub === 'tasks') return route.fulfill({ json: { tasks: [] } });
      if (sub === 'workflows') return route.fulfill({ json: { workflows: [] } });
      if (sub === 'runtimes') return route.fulfill({ json: { runtimes: [] } });
      const sMatch = /^sessions\/([^/]+)$/.exec(sub);
      if (sMatch && fx.sessions[sMatch[1]]) return route.fulfill({ json: fx.sessions[sMatch[1]] });
      if (/^sessions\/[^/]+\/artifacts$/.test(sub)) return route.fulfill({ json: { artifacts: [] } });
      if (/^sessions\/[^/]+\/changes$/.test(sub)) return route.fulfill({ json: { turns: [], files: [] } });
      if (/^sessions\/[^/]+\/files$/.test(sub)) return route.fulfill({ json: { path: '', items: [{ name: 'index.html', path: 'index.html', kind: 'file' }] } });
      if (/^sessions\/[^/]+\/browser$/.test(sub)) return route.fulfill({ json: fx.browserState });
      return route.fulfill({ json: {} });
    }
    const file = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return file.startsWith(web + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
  });

  await page.goto(origin + '/' + hash, { timeout: 30000 });
  await page.waitForFunction(() => window.MH && window.MH.model && window.MH.model.ready);
  return { page, errors };
}

test('CSS guardrails: zero --rim/inset-top before inset 0 0 0 and zero scroll-surface backdrop-filter in motion/shell/thread/panel/components', () => {
  for (const rel of ['css/motion.css', 'css/components.css', 'css/shell.css', 'css/thread.css', 'css/panel.css']) {
    const css = readV05(rel);
    assert.doesNotMatch(css, /var\(--rim\),\s*inset\s+0\s+0\s+0/, `${rel} must not place var(--rim) before inset 0 0 0`);
    assert.doesNotMatch(css, /inset\s+0\s+1px\s+0[^;]*inset\s+0\s+0\s+0/, `${rel} must not place inset 0 1px 0 before inset 0 0 0`);
  }
  const motionCss = readV05('css/motion.css');
  assert.match(motionCss, /@keyframes mh-view-cross-in-a[\s\S]*?opacity:\s*0\.48/);
  assert.match(motionCss, /@keyframes mh-view-thread-in-a[\s\S]*?opacity:\s*0\.65/);
  assert.match(motionCss, /\.view-leave-ghost[\s\S]*?140ms/);
});

test('Chrome E2E: MH.route supports persistent canUpdate shells, silky non-blank crossfade (>=0.45), ghost cleanup, and data-motion="reduced"', {
  timeout: 60000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const { page, errors } = await mountApp(t, { hash: '#/task/t-alpha', space: null, reducedMotion: 'no-preference' });
  await page.locator('#view .th-title').waitFor();

  // 1. Persistent view-shell support via canUpdate(prev.params, r.params) + update(r.params, prev.params)
  const persistentCheck = await page.evaluate(() => {
    let mountCount = 0;
    let unmountCount = 0;
    const updateCalls = [];
    MH.views.persistdemo = {
      title: () => 'Persist Demo',
      render: (p) => `<div class="pd-shell" data-shell-id="kept"><aside class="pd-nav">nav</aside><main class="pd-main">${p.id || 'tab-a'}</main></div>`,
      mount(host, p) { mountCount++; this._host = host; this._cur = p.id || 'tab-a'; },
      canUpdate: (prevP, nextP) => Boolean(prevP && nextP && prevP.id !== nextP.id),
      update(nextP, prevP) {
        updateCalls.push({ prev: prevP && prevP.id, next: nextP && nextP.id });
        const main = this._host && this._host.querySelector('.pd-main');
        if (main) main.textContent = nextP.id || '';
      },
      unmount() { unmountCount++; }
    };
    location.hash = '#/persistdemo/general';
    MH.route();
    const shellBefore = document.querySelector('#view .pd-shell');
    const navBefore = document.querySelector('#view .pd-nav');
    // Switch sub-route inside persistent view
    location.hash = '#/persistdemo/models';
    MH.route();
    const shellAfter = document.querySelector('#view .pd-shell');
    const navAfter = document.querySelector('#view .pd-nav');
    const mainText = document.querySelector('#view .pd-main')?.textContent;
    const ghostsDuringReuse = document.querySelectorAll('#stage > .view-leave-ghost').length;
    delete MH.views.persistdemo;
    return {
      mountCount, unmountCount, updateCalls,
      sameShellNode: shellBefore === shellAfter,
      sameNavNode: navBefore === navAfter,
      mainText,
      ghostsDuringReuse,
    };
  });
  assert.equal(persistentCheck.mountCount, 1, 'persistent view should mount only once');
  assert.equal(persistentCheck.unmountCount, 0, 'canUpdate shell must not unmount on in-shell tab switch');
  assert.equal(persistentCheck.sameShellNode, true, 'persistent shell DOM node must stay intact');
  assert.equal(persistentCheck.sameNavNode, true, 'persistent left nav DOM node must stay intact');
  assert.equal(persistentCheck.mainText, 'models');
  assert.deepEqual(persistentCheck.updateCalls, [{ prev: 'general', next: 'models' }]);

  // 2. Route switch (home -> task) & thread-to-thread switch (t-alpha -> t-beta):
  //    never drops #view to stark opacity: 0, spawns sanitized ghost with scroll preserved, and cleans up after rapid switches
  const switchMetrics = await page.evaluate(async () => {
    const stage = document.getElementById('stage');
    const view = document.getElementById('view');

    // Go to home first and let any ghost settle
    location.hash = '#/home';
    MH.route();
    await new Promise((r) => setTimeout(r, 220));

    // Switch home -> task/t-alpha (cross-view)
    location.hash = '#/task/t-alpha';
    MH.route();
    const crossCs = getComputedStyle(view);
    const crossOpacity = parseFloat(crossCs.opacity);
    const crossAnim = crossCs.animationName;
    const crossSwitchKind = view.dataset.switchKind;
    const crossGhost = stage.querySelector(':scope > .view-leave-ghost');
    const crossGhostInfo = crossGhost ? {
      ariaHidden: crossGhost.getAttribute('aria-hidden'),
      hasId: crossGhost.hasAttribute('id'),
      childIds: crossGhost.querySelectorAll('[id]').length,
      childActions: crossGhost.querySelectorAll('[data-action]').length,
      childBlocks: crossGhost.querySelectorAll('[data-block]').length,
    } : null;

    await new Promise((r) => setTimeout(r, 220));
    const ghostsAfterCross = stage.querySelectorAll(':scope > .view-leave-ghost').length;

    // Scroll t-alpha down slightly, then switch task/t-alpha -> task/t-beta (thread-to-thread)
    const sc = view.querySelector('.th-scroll');
    if (sc && sc.scrollHeight > sc.clientHeight) sc.scrollTop = 120;
    const beforeScrollTop = sc ? sc.scrollTop : 0;

    location.hash = '#/task/t-beta';
    MH.route();
    const threadCs = getComputedStyle(view);
    const threadOpacity = parseFloat(threadCs.opacity);
    const threadAnim = threadCs.animationName;
    const threadSwitchKind = view.dataset.switchKind;
    const threadGhost = stage.querySelector(':scope > .view-leave-ghost');
    const ghostScrollTop = threadGhost && threadGhost.querySelector('.th-scroll') ? threadGhost.querySelector('.th-scroll').scrollTop : -1;

    // Rapid switches back-to-back must never accumulate stray ghosts
    for (const h of ['#/home', '#/task/t-alpha', '#/task/t-beta', '#/home', '#/task/t-alpha']) {
      location.hash = h;
      MH.route();
    }
    const maxDuringRapid = stage.querySelectorAll(':scope > .view-leave-ghost').length;
    await new Promise((r) => setTimeout(r, 240));
    const ghostsAfterRapid = stage.querySelectorAll(':scope > .view-leave-ghost').length;

    // Oversized DOM (> 650 nodes) skips ghost clone safely
    const filler = document.createElement('div');
    for (let i = 0; i < 700; i++) filler.appendChild(document.createElement('span'));
    view.appendChild(filler);
    location.hash = '#/task/t-beta';
    MH.route();
    const ghostOnGiantDom = stage.querySelectorAll(':scope > .view-leave-ghost').length;
    const giantOpacity = parseFloat(getComputedStyle(view).opacity);

    // data-motion="reduced" disables enter animation & ghost
    document.documentElement.dataset.motion = 'reduced';
    location.hash = '#/task/t-alpha';
    MH.route();
    const reducedCs = getComputedStyle(view);
    const reducedInfo = {
      hasEnterClass: view.classList.contains('view-enter'),
      anim: reducedCs.animationName,
      opacity: parseFloat(reducedCs.opacity),
      ghostCount: stage.querySelectorAll(':scope > .view-leave-ghost').length,
    };
    document.documentElement.dataset.motion = 'full';

    return {
      crossOpacity, crossAnim, crossSwitchKind, crossGhostInfo, ghostsAfterCross,
      beforeScrollTop, ghostScrollTop,
      threadOpacity, threadAnim, threadSwitchKind,
      maxDuringRapid, ghostsAfterRapid,
      ghostOnGiantDom, giantOpacity,
      reducedInfo,
    };
  });

  assert.ok(switchMetrics.crossOpacity >= 0.45, `cross-view entry opacity must be >= 0.45 (no white flash), got ${switchMetrics.crossOpacity}`);
  assert.match(switchMetrics.crossAnim, /^mh-view-cross-in-[ab]$/);
  assert.equal(switchMetrics.crossSwitchKind, 'view');
  assert.ok(switchMetrics.crossGhostInfo, 'lightweight outgoing view should render a crossfade leave-ghost');
  assert.equal(switchMetrics.crossGhostInfo.ariaHidden, 'true');
  assert.equal(switchMetrics.crossGhostInfo.hasId, false);
  assert.equal(switchMetrics.crossGhostInfo.childIds, 0);
  assert.equal(switchMetrics.crossGhostInfo.childActions, 0);
  assert.equal(switchMetrics.crossGhostInfo.childBlocks, 0);
  assert.equal(switchMetrics.ghostsAfterCross, 0, 'leave-ghost must be removed after 160ms');

  assert.ok(switchMetrics.threadOpacity >= 0.60, `thread-to-thread entry opacity must be >= 0.60, got ${switchMetrics.threadOpacity}`);
  assert.match(switchMetrics.threadAnim, /^mh-view-thread-in-[ab]$/);
  assert.equal(switchMetrics.threadSwitchKind, 'thread');
  if (switchMetrics.beforeScrollTop > 0) {
    assert.ok(Math.abs(switchMetrics.ghostScrollTop - switchMetrics.beforeScrollTop) <= 2,
      `ghost scrollTop (${switchMetrics.ghostScrollTop}) should preserve outgoing scrollTop (${switchMetrics.beforeScrollTop})`);
  }

  assert.ok(switchMetrics.maxDuringRapid <= 1, `rapid switches must clear prior ghosts (saw ${switchMetrics.maxDuringRapid})`);
  assert.equal(switchMetrics.ghostsAfterRapid, 0, 'zero stray .view-leave-ghost elements after rapid switches');
  assert.equal(switchMetrics.ghostOnGiantDom, 0, 'huge view (>650 nodes) must skip ghost cloning for <16ms perf');
  assert.ok(switchMetrics.giantOpacity >= 0.45, 'even without ghost, giant view switch must not drop to opacity 0');

  assert.equal(switchMetrics.reducedInfo.hasEnterClass, false);
  assert.equal(switchMetrics.reducedInfo.anim, 'none');
  assert.equal(switchMetrics.reducedInfo.opacity, 1);
  assert.equal(switchMetrics.reducedInfo.ghostCount, 0);

  assert.deepEqual(errors, []);
});

test('Chrome E2E: right-edge menu popover clamps inside [8px, vw - 8px] and keeps Ctrl+Alt+R / Ctrl+Alt+P 100% unclipped', {
  timeout: 60000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const { page, errors } = await mountApp(t, { hash: '#/task/t-alpha', space: null, viewport: { width: 1280, height: 820 }, reducedMotion: 'no-preference' });
  await page.locator('#view [data-action="th-more"]').waitFor();

  for (const vp of [{ width: 1280, height: 820 }, { width: 520, height: 760 }, { width: 340, height: 700 }]) {
    await page.setViewportSize(vp);
    await page.waitForTimeout(60);

    // 1. Open the real thread ⋯ task menu
    await page.locator('#view [data-action="th-more"]').click();
    await page.locator('.menu.mh-task-menu:not(.is-leaving)').waitFor();
    // Wait for menu entry spring scale to settle so bounding rects reflect full 1:1 geometry
    await page.waitForTimeout(220);

    const realAudit = await page.evaluate(() => {
      const vw = document.documentElement.clientWidth || window.innerWidth;
      const menu = document.querySelector('.menu.mh-task-menu:not(.is-leaving)');
      const mr = menu.getBoundingClientRect();
      const shorts = Array.from(menu.querySelectorAll('.mi-short')).map((el) => {
        const r = el.getBoundingClientRect();
        return {
          text: el.textContent.trim(),
          left: r.left,
          right: r.right,
          width: r.width,
          scrollOverflow: el.scrollWidth - el.clientWidth,
        };
      });
      return {
        vw,
        left: mr.left,
        right: mr.right,
        width: mr.width,
        scrollOverflowX: menu.scrollWidth - menu.clientWidth,
        maxWidthStyle: menu.style.maxWidth,
        shorts,
      };
    });

    assert.ok(realAudit.left >= 7.5, `vp=${vp.width}: menu left (${realAudit.left}) must be >= 8px`);
    assert.ok(realAudit.right <= realAudit.vw - 7.5, `vp=${vp.width}: menu right (${realAudit.right}) must be <= vw-8 (${realAudit.vw - 8})`);
    assert.ok(realAudit.scrollOverflowX <= 1, `vp=${vp.width}: menu must not overflow horizontally (${realAudit.scrollOverflowX})`);
    assert.ok(realAudit.shorts.length >= 2, 'expected Ctrl+Alt+R and Ctrl+Alt+P shortcut hints');
    for (const s of realAudit.shorts) {
      assert.ok(s.width > 20, `vp=${vp.width}: shortcut "${s.text}" unexpectedly collapsed (w=${s.width})`);
      assert.ok(s.scrollOverflow <= 1, `vp=${vp.width}: shortcut "${s.text}" text truncated (${s.scrollOverflow})`);
      assert.ok(s.right <= realAudit.right + 0.5, `vp=${vp.width}: shortcut "${s.text}" right (${s.right}) overflowed menu right (${realAudit.right})`);
      assert.ok(s.right <= realAudit.vw - 8 + 0.5, `vp=${vp.width}: shortcut "${s.text}" right (${s.right}) clipped off viewport (${realAudit.vw})`);
    }
    await page.keyboard.press('Escape');
    await page.waitForTimeout(180);

    // 2. Also test MH.menu.open from a trigger flush at the right edge with align: 'start' (worst-case right overflow!)
    const edgeAudit = await page.evaluate(async () => {
      const vw = document.documentElement.clientWidth || window.innerWidth;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = '⋯';
      Object.assign(btn.style, { position: 'fixed', top: '64px', right: '2px', width: '24px', height: '24px', zIndex: '50' });
      document.body.appendChild(btn);
      MH.menu.open(btn, {
        align: 'start',
        width: 212,
        gap: 4,
        className: 'mh-task-menu mh-compact',
        label: '边界测试菜单',
        items: [
          { id: 'r', title: '重命名这个会话标题以便测试截断与快捷键共存', icon: MH.icon('pencil'), meta: '<span class="mi-short">Ctrl+Alt+R</span>' },
          { id: 'p', title: '取消置顶', icon: MH.icon('pin'), meta: '<span class="mi-short">Ctrl+Alt+P</span>' },
          { id: 'a', title: '归档', icon: MH.icon('archive'), meta: '<span class="mi-short">Ctrl+Shift+A</span>' },
        ],
      });
      await new Promise((r) => setTimeout(r, 240));
      const menu = document.querySelector('.menu.mh-task-menu:not(.is-leaving)');
      const mr = menu.getBoundingClientRect();
      const shorts = Array.from(menu.querySelectorAll('.mi-short')).map((el) => {
        const r = el.getBoundingClientRect();
        return { text: el.textContent.trim(), right: r.right, width: r.width, scrollOverflow: el.scrollWidth - el.clientWidth };
      });
      MH.menu.close(true);
      btn.remove();
      return { vw, left: mr.left, right: mr.right, scrollOverflowX: menu.scrollWidth - menu.clientWidth, shorts };
    });

    assert.ok(edgeAudit.left >= 7.5, `edge vp=${vp.width}: clamped left (${edgeAudit.left}) >= 8`);
    assert.ok(edgeAudit.right <= edgeAudit.vw - 7.5, `edge vp=${vp.width}: clamped right (${edgeAudit.right}) <= ${edgeAudit.vw - 8}`);
    assert.ok(edgeAudit.scrollOverflowX <= 1, `edge vp=${vp.width}: menu horizontal overflow (${edgeAudit.scrollOverflowX})`);
    for (const s of edgeAudit.shorts) {
      assert.ok(s.scrollOverflow <= 1, `edge vp=${vp.width}: shortcut "${s.text}" clipped`);
      assert.ok(s.right <= edgeAudit.right + 0.5, `edge vp=${vp.width}: shortcut "${s.text}" overflowed menu right (${s.right} > ${edgeAudit.right})`);
    }
  }

  assert.deepEqual(errors, []);
});

test('Chrome E2E: right panel tab switch and group lane mode/filter/carousel switch animate smoothly without blank flash, SSE re-trigger, or clipping', {
  timeout: 60000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const { page, errors } = await mountApp(t, { hash: '#/task/grp-1', space: 'team-smooth', viewport: { width: 1440, height: 900 }, reducedMotion: 'no-preference' });
  await page.locator('.th-mrail:not([hidden])').waitFor();

  // 1. Group lane mode / carousel / member filter smooth GPU transitions (and zero re-trigger on SSE updates)
  await page.locator('.th-mr-mode[data-mode="lanes"]').click();
  await page.locator('.th-lanes:not([hidden])').waitFor();
  const lanesEnter = await page.evaluate(() => {
    const grid = document.querySelector('.th-lanes-grid');
    const cs = getComputedStyle(grid);
    return {
      hasSwap: grid.classList.contains('th-stage-swap'),
      kind: grid.dataset.swapKind,
      flip: grid.dataset.swapFlip,
      opacity: parseFloat(cs.opacity),
      anim: cs.animationName,
      overflowX: grid.scrollWidth - grid.clientWidth,
    };
  });
  assert.equal(lanesEnter.hasSwap, true);
  assert.equal(lanesEnter.kind, 'fade');
  assert.ok(lanesEnter.opacity >= 0.70, `lanes enter opacity must be >= 0.70, got ${lanesEnter.opacity}`);
  assert.match(lanesEnter.anim, /^mh-th-swap-fade-[ab]$/);
  assert.ok(lanesEnter.overflowX <= 1);

  // Carousel next (>) -> directional step-next
  await page.locator('.th-lanes-nav.is-next').click();
  const stepNext = await page.evaluate(() => {
    const grid = document.querySelector('.th-lanes-grid');
    const cs = getComputedStyle(grid);
    return { kind: grid.dataset.swapKind, flip: grid.dataset.swapFlip, opacity: parseFloat(cs.opacity), anim: cs.animationName, overflowX: grid.scrollWidth - grid.clientWidth };
  });
  assert.equal(stepNext.kind, 'step-next');
  assert.notEqual(stepNext.flip, lanesEnter.flip, 'swap flip must alternate so CSS re-triggers without reflow');
  assert.ok(stepNext.opacity >= 0.70, `carousel next opacity must be >= 0.70, got ${stepNext.opacity}`);
  assert.match(stepNext.anim, /^mh-th-swap-next-[ab]$/);
  assert.ok(stepNext.overflowX <= 1);

  // Carousel prev (<) -> directional step-prev
  await page.locator('.th-lanes-nav.is-prev').click();
  const stepPrev = await page.evaluate(() => {
    const grid = document.querySelector('.th-lanes-grid');
    const cs = getComputedStyle(grid);
    return { kind: grid.dataset.swapKind, flip: grid.dataset.swapFlip, opacity: parseFloat(cs.opacity), anim: cs.animationName };
  });
  assert.equal(stepPrev.kind, 'step-prev');
  assert.notEqual(stepPrev.flip, stepNext.flip);
  assert.ok(stepPrev.opacity >= 0.70);
  assert.match(stepPrev.anim, /^mh-th-swap-prev-[ab]$/);

  // Switch back to stream (对话流) and member filter -> .th-scroll > .th-col animates smoothly, SSE never re-triggers
  await page.locator('.th-mr-mode[data-mode="stream"]').click();
  await page.waitForFunction(() => document.querySelector('.th-scroll')?.hidden === false);
  const streamSwap = await page.evaluate(() => {
    const col = document.querySelector('.th-scroll > .th-col');
    const cs = getComputedStyle(col);
    return { hasSwap: col.classList.contains('th-stage-swap'), flip: col.dataset.swapFlip, opacity: parseFloat(cs.opacity), anim: cs.animationName };
  });
  assert.equal(streamSwap.hasSwap, true);
  assert.ok(streamSwap.opacity >= 0.70);
  assert.match(streamSwap.anim, /^mh-th-swap-fade-[ab]$/);

  // Simulated SSE live update must NOT flip swapFlip or re-trigger swap animation
  const afterSseFlip = await page.evaluate(async () => {
    const col = document.querySelector('.th-scroll > .th-col');
    const before = col.dataset.swapFlip;
    const s = MH.model.session('grp-1');
    s.rev = (s.rev || 1) + 1;
    MH.emit('sessions', s);
    await new Promise((r) => setTimeout(r, 80));
    return { before, after: col.dataset.swapFlip };
  });
  assert.equal(afterSseFlip.after, afterSseFlip.before, 'SSE update must never re-trigger stage swap animation');

  // 2. Right panel open, tab switches (changes -> tree -> files -> browser -> plan -> agents), and close
  const panelAudit = await page.evaluate(async () => {
    const tabs = ['changes', 'tree', 'files', 'browser', 'plan', 'agents'];
    const samples = [];
    MH.panel.open('grp-1', 'changes');
    const body = document.getElementById('pn-body');
    const initialCs = getComputedStyle(body);
    samples.push({
      tab: 'changes',
      swap: body.dataset.pnSwap,
      opacity: parseFloat(initialCs.opacity),
      anim: initialCs.animationName,
      overflowX: body.scrollWidth - body.clientWidth,
    });
    for (let i = 1; i < tabs.length; i++) {
      const tab = tabs[i];
      MH.panel.open('grp-1', tab);
      const cs = getComputedStyle(body);
      samples.push({
        tab,
        swap: body.dataset.pnSwap,
        opacity: parseFloat(cs.opacity),
        anim: cs.animationName,
        overflowX: body.scrollWidth - body.clientWidth,
      });
    }
    // Check reduced motion disables pn-body swap
    document.documentElement.dataset.motion = 'reduced';
    MH.panel.open('grp-1', 'changes');
    const reducedBody = {
      swap: body.dataset.pnSwap || null,
      anim: getComputedStyle(body).animationName,
      opacity: parseFloat(getComputedStyle(body).opacity),
    };
    document.documentElement.dataset.motion = 'full';
    MH.panel.close();
    const closedPanelTransition = getComputedStyle(document.querySelector('#panel-slot .panel')).transitionProperty;
    return { samples, reducedBody, closedPanelTransition };
  });

  for (let i = 0; i < panelAudit.samples.length; i++) {
    const s = panelAudit.samples[i];
    assert.ok(s.swap === 'a' || s.swap === 'b', `tab ${s.tab}: expected data-pn-swap a/b, got ${s.swap}`);
    if (i > 0) assert.notEqual(s.swap, panelAudit.samples[i - 1].swap, `tab ${s.tab}: swap token must alternate`);
    assert.ok(s.opacity >= 0.70, `tab ${s.tab}: opacity (${s.opacity}) must not flash blank`);
    assert.match(s.anim, /^mh-pn-(?:swap|fade)-[ab]$/);
    assert.ok(s.overflowX <= 1, `tab ${s.tab}: unexpected horizontal overflow (${s.overflowX})`);
  }
  assert.equal(panelAudit.reducedBody.swap, null);
  assert.equal(panelAudit.reducedBody.anim, 'none');
  assert.equal(panelAudit.reducedBody.opacity, 1);
  assert.match(panelAudit.closedPanelTransition, /visibility/);

  assert.deepEqual(errors, []);
});
