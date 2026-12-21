'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');
const { createRelay } = require('../app/lib/relay');
const { createAppServer } = require('../app/lib/http');
const { createNativeAgentActivity } = require('../app/lib/native-agent-activity');
const { createMemoryVault } = require('../app/lib/model-sources');

const repo = path.resolve(__dirname, '..');
const web = path.join(repo, 'v05');
const chrome = process.env.HUIXIN_CHROME_PATH || process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

function writeJsonl(filePath, rows) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

test('Wave 19 Chrome E2E: universal FLIP spring gliding indicator across all 8 bars, smooth fold animations, and reduced-motion safety', {
  timeout: 60000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-w19-motion-glide-'));
  const dataDir = path.join(root, 'data');
  const home = path.join(root, 'home');
  const project = path.join(root, 'proj');
  const agyRoot = path.join(root, 'antigravity-cli');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'README.md'), '# Wave 19 Motion Test\n', 'utf8');

  const agyParentId = 'd18df11b-fc56-406c-b1e2-a1b2f1f351dd';
  const codexParentId = '01a2395f-86ca-77b2-a756-b9de74398faa';
  const swarmDir = path.join(agyRoot, 'brain', agyParentId, '.system_generated', 'swarm');
  fs.mkdirSync(swarmDir, { recursive: true });

  const membersMap = {
    coordinator: { conversation_id: agyParentId, role: 'coordinator', wake_mode: 'working', phase: 'RUNNING', killed: false, model: 'gemini-4-neon-xhigh' },
    'team-bell-ux': { conversation_id: '48913314-edb6-4177-9e33-9a7ac8dbc692', role: 'worker', wake_mode: 'working', phase: 'RUNNING', killed: false, model: 'gemini-4-neon-xhigh' },
  };
  const planTasks = { 'team-bell-ux': 'Global motion engine' };
  for (let i = 1; i <= 8; i++) {
    const name = 'worker-' + i;
    membersMap[name] = {
      conversation_id: `5fb870b3-d798-4e59-87bf-64ca7abd57${String(i).padStart(2, '0')}`,
      role: 'worker', wake_mode: 'mentions', phase: 'IDLE', killed: true, model: 'gemini-4-neon-xhigh',
    };
    planTasks[name] = 'Done task #' + i;
  }
  fs.writeFileSync(path.join(swarmDir, 'swarm.json'), JSON.stringify({ version: 1, backend: 'local', swarm_id: agyParentId, created_at: '2026-12-18T08:00:00Z' }));
  fs.writeFileSync(path.join(swarmDir, 'members.json'), JSON.stringify({ title: '全局动效验证蜂群', members: membersMap }));
  fs.writeFileSync(path.join(swarmDir, 'plan.json'), JSON.stringify({ goal: { title: 'Wave 19', line: 'Spring motion glide' }, tasks: planTasks }));

  const boardRows = [];
  for (let seq = 1; seq <= 14; seq++) {
    const agent = seq <= 8 ? ('worker-' + seq) : (seq === 14 ? 'team-bell-ux' : 'coordinator');
    const text = seq % 2 === 0
      ? `@coordinator [done] Completed step #${seq}`
      : `@team-bell-ux Follow-up brief #${seq}`;
    boardRows.push({ seq, agent, text, time: `2026-12-18 10:${String(seq).padStart(2, '0')}:00` });
  }
  writeJsonl(path.join(swarmDir, 'board.jsonl'), boardRows);

  const engineRecs = [
    { id: 'antigravity', name: 'Antigravity', provider: 'Google', protocol: 'acp', found: true, enabled: true, state: 'ok', version: '1.0.0', command: 'never-run', args: [] },
    { id: 'codex', name: 'Codex', provider: 'OpenAI', protocol: 'codex', found: true, enabled: true, state: 'ok', version: '0.40.0', command: 'never-run', args: [] },
  ];
  const scanner = {
    peek: () => engineRecs, scanHarnessesAsync: async () => engineRecs, subscribe: () => () => {},
    status: () => ({ scanning: false }), readLocalAuthAsync: async () => ({}), async close() {},
  };
  const relay = createRelay({
    dataDir, resolveEngines: () => engineRecs, harnessScanner: scanner,
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    libraryHome: home, skillRoots: [], mcpSources: [], integrationEnv: {},
    modelSourceVault: createMemoryVault(),
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    git: { run: async () => ({ ok: false }) }, noModelCalls: true,
  });
  if (relay.registry) {
    relay.registry.models = async (eng) => ({ engine: eng, models: [], source: 'test' });
    relay.registry.imageCapabilities = async () => ({});
    relay.registry.inspect = async (eng) => ({ id: eng, ok: true });
    relay.registry.accountQuota = async () => ({ available: false });
  }
  relay.nativeAgentActivity = createNativeAgentActivity({ codexRoots: [], antigravityRoots: [agyRoot] });

  const codexItems = [];
  for (let i = 1; i <= 10; i++) {
    const childId = `cx-child-${String(i).padStart(2, '0')}`;
    const isRun = i === 10;
    codexItems.push({
      id: `cx-it-${i}`, type: 'subAgentActivity', status: isRun ? 'in_progress' : 'completed',
      collaboration: {
        source: 'codex-native', threadId: codexParentId, turnId: 'turn-1',
        tool: isRun ? 'started' : 'completed', receiverThreadIds: [childId],
        agentsStates: { [childId]: { status: isRun ? 'running' : 'completed', title: `codex-worker-${i}`, message: `step ${i}` } },
        agentPath: `/root/codex-worker-${i}`, model: 'gpt-5.4-codex', observedOrder: i,
      },
    });
  }

  const nowIso = new Date().toISOString();
  const groupId = 's_w19_group';
  const agyLaneId = 's_w19_agy';
  const codexLaneId = 's_w19_codex';
  const agyMsg = { id: 'm_a1', role: 'agent', engine: 'antigravity', status: 'completed', text: '蜂群就绪', nativeId: agyParentId, nativeRun: { engine: 'antigravity', protocol: 'acp', nativeId: agyParentId }, execution: { items: [{ id: 'sw-1', type: 'other', title: 'Run swarm', status: 'completed' }] }, createdAt: nowIso };
  const cxMsg = { id: 'm_c1', role: 'agent', engine: 'codex', status: 'completed', text: 'Codex 子线程就绪', nativeId: codexParentId, nativeRun: { engine: 'codex', protocol: 'codex', nativeId: codexParentId }, execution: { items: codexItems }, createdAt: nowIso };

  relay.store.state.sessions[agyLaneId] = { id: agyLaneId, title: '架构师', project, engine: 'antigravity', parentSessionId: groupId, groupLane: { parentSessionId: groupId, memberId: 'm_a' }, nativeId: agyParentId, nativeIds: { antigravity: agyParentId }, rev: 1, busy: false, createdAt: nowIso, updatedAt: nowIso, lastActivityAt: nowIso, messages: [agyMsg] };
  relay.store.state.sessions[codexLaneId] = { id: codexLaneId, title: '审计员', project, engine: 'codex', parentSessionId: groupId, groupLane: { parentSessionId: groupId, memberId: 'm_c' }, nativeId: codexParentId, nativeIds: { codex: codexParentId }, rev: 1, busy: false, createdAt: nowIso, updatedAt: nowIso, lastActivityAt: nowIso, messages: [cxMsg] };
  relay.store.state.sessions[groupId] = {
    id: groupId, title: 'Wave 19 动效验证会话', project, engine: 'antigravity',
    groupLanes: { m_a: agyLaneId, m_c: codexLaneId },
    groupMembers: [{ id: 'm_a', name: '架构师', engine: 'antigravity' }, { id: 'm_c', name: '审计员', engine: 'codex' }],
    rev: 2, busy: false, createdAt: nowIso, updatedAt: nowIso, lastActivityAt: nowIso,
    messages: [{ id: 'u1', role: 'user', text: '/swarm 启动验证', createdAt: nowIso }, { ...agyMsg, id: 'ma_m', laneSessionId: agyLaneId, laneMessageId: agyMsg.id }, { ...cxMsg, id: 'mc_m', laneSessionId: codexLaneId, laneMessageId: cxMsg.id }],
  };
  relay.store.state.order.push(groupId);
  relay.saveNow();

  const server = createAppServer({ relay, publicDir: web, port: 0, noModelCalls: true });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;

  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  // Full motion (NOT reduced!) so real WAAPI spring gliding & swapPane animations execute.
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
  page.setDefaultTimeout(12000);
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.addInitScript(() => {
    localStorage.setItem('mh-v05-prefs', JSON.stringify({ theme: 'light', motion: 'full' }));
  });

  async function inspectGlide(barSelector, expectedMode) {
    return page.evaluate(({ sel, mode }) => {
      const bar = document.querySelector(sel);
      if (!bar) return { found: false };
      const ind = bar.querySelector(':scope > .mh-glide-indicator');
      if (!ind) return { found: true, hasInd: false };
      const cs = getComputedStyle(ind);
      const anims = ind.getAnimations ? ind.getAnimations().map((a) => ({ playState: a.playState, dur: a.effect?.getTiming?.().duration })) : [];
      return {
        found: true,
        hasInd: true,
        hasClass: bar.classList.contains('has-mh-glide'),
        modeOk: !mode || ind.classList.contains('is-' + mode),
        width: parseFloat(ind.style.width) || 0,
        height: parseFloat(ind.style.height) || 0,
        transform: ind.style.transform || '',
        opacity: cs.opacity,
        anims,
      };
    }, { sel: barSelector, mode: expectedMode });
  }

  // --- 1. Task view: .ag-source-bar, .sw-filter-bar, .pn-tabs, .np-tabs + smooth folds ---
  await page.goto(baseUrl + '/#/task/' + groupId, { waitUntil: 'domcontentloaded' });
  await page.locator('[data-swarm-card]').waitFor({ state: 'visible' });
  await page.evaluate((sid) => {
    window.MH.panel.open(sid, 'tree');
    window.MH.panel.open(sid, 'agents');
  }, groupId);
  await page.locator('.ag-source-bar .mh-glide-indicator').waitFor({ state: 'attached' });
  await page.locator('.sw-filter-bar .mh-glide-indicator').waitFor({ state: 'attached' });
  await page.locator('.pn-tabs .mh-glide-indicator').waitFor({ state: 'attached' });

  // 1a. .ag-source-bar glide + swapPane
  const agBefore = await inspectGlide('.ag-source-bar', 'pill');
  assert.equal(agBefore.hasInd, true);
  assert.equal(agBefore.hasClass, true);
  assert.equal(agBefore.modeOk, true);
  assert.ok(agBefore.width > 20);

  await page.locator('.ag-source-bar .ag-src-tab[data-source="codex"]').click();
  const agAfter = await page.evaluate(() => {
    const ind = document.querySelector('.ag-source-bar > .mh-glide-indicator');
    const active = document.querySelector('.ag-source-bar .ag-src-tab.is-on');
    const cs = active ? getComputedStyle(active) : null;
    const secs = document.querySelector('.ag-sections');
    return {
      transform: ind?.style.transform || '',
      indAnims: ind && ind.getAnimations ? ind.getAnimations().length : 0,
      paneAnims: secs && secs.getAnimations ? secs.getAnimations().length : 0,
      midActiveBg: cs?.backgroundColor || '',
      midActiveShadow: cs?.boxShadow || '',
    };
  });
  assert.notEqual(agAfter.transform, agBefore.transform, '.ag-source-bar indicator glided to Codex tab');
  assert.ok(agAfter.indAnims >= 1, '.ag-source-bar runs real WAAPI spring glide animation');
  assert.ok(agAfter.paneAnims >= 1, '.ag-sections runs directional swapPane animation');
  assert.equal(agAfter.midActiveBg, 'rgba(0, 0, 0, 0)', '.ag-source-bar active tab has zero ghost bg flash at t=0');
  assert.equal(agAfter.midActiveShadow, 'none', '.ag-source-bar active tab has zero ghost shadow flash at t=0');

  // 1b. Smooth fold expand & collapse on Codex older subagents (.ag-fold-btn)
  await page.locator('.ag-fold-btn[data-engine="codex"]').click();
  const foldExpandAnim = await page.evaluate(() => {
    const wrap = document.querySelector('.ag-fold-wrap[data-ag-fold="codex"]');
    return { exists: !!wrap, anims: wrap && wrap.getAnimations ? wrap.getAnimations().length : 0 };
  });
  assert.equal(foldExpandAnim.exists, true);
  assert.ok(foldExpandAnim.anims >= 1, 'expanding older Codex subagents runs WAAPI toggleSlide');
  await page.waitForTimeout(280);
  assert.equal(await page.locator('.ag-engine-sec[data-agent-engine="codex"] .ag-row').count(), 10);

  await page.locator('.ag-fold-btn[data-engine="codex"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.ag-engine-sec[data-agent-engine="codex"] .ag-row').length === 5);

  // 1c. Switch back to Antigravity -> .sw-filter-bar glide & smooth worker fold
  await page.locator('.ag-source-bar .ag-src-tab[data-source="antigravity"]').click();
  await page.locator('.sw-filter-bar .mh-glide-indicator').waitFor({ state: 'attached' });
  const swBefore = await inspectGlide('.sw-filter-bar', 'pill');
  assert.equal(swBefore.hasInd, true);
  await page.locator('.sw-filter-bar [data-filter="done"]').click();
  const swAfter = await page.evaluate(() => {
    const ind = document.querySelector('.sw-filter-bar > .mh-glide-indicator');
    const active = document.querySelector('.sw-filter-bar .sw-filter-chip.is-on');
    const cs = active ? getComputedStyle(active) : null;
    const feed = document.querySelector('.sw-board-feed');
    return {
      transform: ind?.style.transform || '',
      indAnims: ind && ind.getAnimations ? ind.getAnimations().length : 0,
      feedAnims: feed && feed.getAnimations ? feed.getAnimations().length : 0,
      midActiveBg: cs?.backgroundColor || '',
      midActiveShadow: cs?.boxShadow || '',
    };
  });
  assert.notEqual(swAfter.transform, swBefore.transform, '.sw-filter-bar indicator glided to 仅结论');
  assert.ok(swAfter.indAnims >= 1, '.sw-filter-bar runs real WAAPI glide');
  assert.ok(swAfter.feedAnims >= 1, '.sw-board-feed runs swapPane');
  assert.equal(swAfter.midActiveBg, 'rgba(0, 0, 0, 0)', '.sw-filter-bar active chip has zero ghost bg flash at t=0');
  assert.equal(swAfter.midActiveShadow, 'none', '.sw-filter-bar active chip has zero ghost shadow flash at t=0');

  // Smooth Swarm completed-members fold expand & collapse
  await page.locator('.sw-fold-members-btn').click();
  const swFoldAnim = await page.evaluate(() => {
    const wrap = document.querySelector('.sw-fold-members-wrap');
    return { exists: !!wrap, anims: wrap && wrap.getAnimations ? wrap.getAnimations().length : 0 };
  });
  assert.equal(swFoldAnim.exists, true);
  assert.ok(swFoldAnim.anims >= 1, 'expanding completed Swarm workers runs WAAPI toggleSlide');
  await page.waitForTimeout(280);
  await page.locator('.sw-fold-members-btn').click();
  await page.waitForFunction(() => !document.querySelector('.sw-fold-members-wrap'));

  // 1d. .pn-tabs glide between 子智能体 <-> 文件
  const pnBefore = await inspectGlide('.pn-tabs', 'pill');
  assert.equal(pnBefore.hasInd, true);
  await page.locator('.pn-tabs .pn-tab[data-tab="tree"]').click();
  const pnAfter = await page.evaluate(() => {
    const ind = document.querySelector('.pn-tabs > .mh-glide-indicator');
    return {
      transform: ind?.style.transform || '',
      indAnims: ind && ind.getAnimations ? ind.getAnimations().length : 0,
    };
  });
  assert.notEqual(pnAfter.transform, pnBefore.transform, '.pn-tabs indicator glided between panel tabs');
  assert.ok(pnAfter.indAnims >= 1, '.pn-tabs runs real WAAPI glide');

  // 1e. .np-tabs inside #notify-pop
  await page.locator('#sidebar .sb-notify-btn').click();
  await page.locator('#notify-pop .np-tabs .mh-glide-indicator').waitFor({ state: 'attached' });
  const npBefore = await inspectGlide('#notify-pop .np-tabs', 'pill');
  assert.equal(npBefore.hasInd, true);
  await page.locator('#notify-pop [data-notify-tab="action"]').click();
  const npAfter = await page.evaluate(() => {
    const ind = document.querySelector('#notify-pop .np-tabs > .mh-glide-indicator');
    const active = document.querySelector('#notify-pop .np-tabs .np-tab.is-on');
    const cs = active ? getComputedStyle(active) : null;
    const body = document.querySelector('#notify-pop .np-body');
    return {
      transform: ind?.style.transform || '',
      indAnims: ind && ind.getAnimations ? ind.getAnimations().length : 0,
      bodyAnims: body && body.getAnimations ? body.getAnimations().length : 0,
      midActiveBg: cs?.backgroundColor || '',
      midActiveShadow: cs?.boxShadow || '',
    };
  });
  assert.notEqual(npAfter.transform, npBefore.transform, '.np-tabs indicator glided to 待处理');
  assert.ok(npAfter.indAnims >= 1, '.np-tabs runs real WAAPI glide');
  assert.ok(npAfter.bodyAnims >= 1, '.np-body runs directional swapPane');
  assert.equal(npAfter.midActiveBg, 'rgba(0, 0, 0, 0)', '.np-tabs active tab has zero ghost bg flash at t=0');
  assert.equal(npAfter.midActiveShadow, 'none', '.np-tabs active tab has zero ghost shadow flash at t=0');
  await page.keyboard.press('Escape');

  // --- 2. Usage page: .us-tabs ---
  await page.evaluate(() => window.MH.go('#/usage'));
  await page.locator('.us-tabs .mh-glide-indicator').waitFor({ state: 'attached' });
  const usBefore = await inspectGlide('.us-tabs', 'pill');
  assert.equal(usBefore.hasInd, true);
  await page.locator('.us-tabs button').nth(1).click();
  await page.waitForTimeout(50);
  const usAfter = await inspectGlide('.us-tabs', 'pill');
  assert.notEqual(usAfter.transform, usBefore.transform, '.us-tabs indicator glided cleanly');

  // --- 3. Workbench page: .wb-tabs (line mode!) ---
  await page.evaluate(() => window.MH.go('#/workbench'));
  await page.locator('.wb-tabs .mh-glide-indicator').waitFor({ state: 'attached' });
  const wbBefore = await inspectGlide('.wb-tabs', 'line');
  assert.equal(wbBefore.hasInd, true);
  assert.equal(wbBefore.modeOk, true, '.wb-tabs uses bottom line mode indicator');
  assert.equal(wbBefore.height, 2);
  await page.locator('.wb-tabs button').nth(1).click();
  await page.waitForTimeout(50);
  const wbAfter = await inspectGlide('.wb-tabs', 'line');
  assert.notEqual(wbAfter.transform, wbBefore.transform, '.wb-tabs line indicator glided cleanly');

  // --- 4. Plugins / Integrations page: .plg-tabs ---
  await page.evaluate(() => window.MH.go('#/integrations'));
  await page.locator('.plg-tabs .mh-glide-indicator').waitFor({ state: 'attached' });
  const plgBefore = await inspectGlide('.plg-tabs', 'pill');
  assert.equal(plgBefore.hasInd, true);
  await page.locator('.plg-tabs button').nth(1).click();
  await page.waitForTimeout(50);
  const plgAfter = await inspectGlide('.plg-tabs', 'pill');
  assert.notEqual(plgAfter.transform, plgBefore.transform, '.plg-tabs indicator glided cleanly');

  // --- 5. Settings page: .st-nav-list (nav mode vertical glide!) ---
  await page.evaluate(() => window.MH.go('#/settings'));
  await page.locator('.st-nav-list .mh-glide-indicator').waitFor({ state: 'attached' });
  const stBefore = await inspectGlide('.st-nav-list', 'nav');
  assert.equal(stBefore.hasInd, true);
  assert.equal(stBefore.modeOk, true, '.st-nav-list uses nav mode indicator');
  await page.locator('.st-nav-list .st-nav-item').nth(1).click();
  await page.waitForTimeout(50);
  const stAfter = await inspectGlide('.st-nav-list', 'nav');
  assert.notEqual(stAfter.transform, stBefore.transform, '.st-nav-list nav indicator glided vertically between categories');

  // --- 6. Reduced-motion safety: ZERO running animations when reduced ---
  await page.evaluate(() => {
    document.documentElement.dataset.motion = 'reduced';
  });
  await page.locator('.st-nav-list .st-nav-item').nth(2).click();
  await page.waitForTimeout(40);
  const reducedCheck = await inspectGlide('.st-nav-list', 'nav');
  assert.equal(reducedCheck.hasInd, true);
  assert.equal(reducedCheck.anims.length, 0, 'reduced-motion snaps indicator with ZERO running WAAPI animations');
  assert.notEqual(reducedCheck.transform, stAfter.transform, 'reduced-motion still updates indicator geometry accurately');

  const overflowX = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.equal(overflowX, 0, 'zero horizontal overflow');
  assert.deepEqual(pageErrors, [], 'zero uncaught page errors');
});
