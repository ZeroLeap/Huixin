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

test('Wave 18 Chrome E2E (Light & Dark): triad swarm mark, per-agent source filtering/folding, and newest-first paginated swarm board', {
  timeout: 45000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-w18-swarm-subagents-'));
  const dataDir = path.join(root, 'data');
  const home = path.join(root, 'home');
  const project = path.join(root, 'proj');
  const agyRoot = path.join(root, 'antigravity-cli');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });

  const agyParentId = 'd18df11b-fc56-406c-b1e2-a1b2f1f351cc';
  const codexParentId = '01a2395f-86ca-77b2-a756-b9de74398fa9';
  const swarmDir = path.join(agyRoot, 'brain', agyParentId, '.system_generated', 'swarm');
  fs.mkdirSync(swarmDir, { recursive: true });

  // Seed Antigravity Swarm: 1 running + 1 monitor + 15 completed workers = 17 members, 194 total posts (backend returns latest 120: #75..#194)
  const membersMap = {
    coordinator: { conversation_id: agyParentId, role: 'coordinator', wake_mode: 'working', phase: 'RUNNING', killed: false, model: 'gemini-4-neon-xhigh' },
    'team-bell-ux': { conversation_id: '48913314-edb6-4177-9e33-9a7ac8dbc691', role: 'worker', wake_mode: 'working', phase: 'RUNNING', killed: false, model: 'gemini-4-neon-xhigh' },
    monitor: { conversation_id: 'dc466981-e8fa-47e5-8ca1-5a387a6b11c9', role: 'worker', wake_mode: 'anything', phase: 'IDLE', killed: false, model: 'gemini-4-neon-xhigh' },
  };
  const planTasks = {
    'team-bell-ux': 'Wave 18 Swarm & Subagents UX overhaul',
    monitor: 'Watch board for stalls',
  };
  for (let i = 1; i <= 15; i++) {
    const name = 'done-worker-' + i;
    membersMap[name] = {
      conversation_id: `5fb870b3-d798-4e59-87bf-64ca7abd56${String(i).padStart(2, '0')}`,
      role: 'worker',
      wake_mode: 'mentions',
      phase: 'IDLE',
      killed: true,
      model: 'gemini-4-neon-xhigh',
    };
    planTasks[name] = 'Completed wave task #' + i;
  }

  fs.writeFileSync(path.join(swarmDir, 'swarm.json'), JSON.stringify({
    version: 1, backend: 'local', swarm_id: agyParentId, created_at: '2026-12-17T08:00:00Z',
  }), 'utf8');
  fs.writeFileSync(path.join(swarmDir, 'members.json'), JSON.stringify({
    title: '全栈体验攻坚蜂群',
    members: membersMap,
  }), 'utf8');
  fs.writeFileSync(path.join(swarmDir, 'plan.json'), JSON.stringify({
    goal: { title: 'Wave 18 Polish', line: 'Distinguish per-agent subagents and tame swarm clutter.' },
    tasks: planTasks,
    threads: [{ id: 't-ux', title: 'Frontend Craft', goal: 'Linear x Apple swarm redesign', tasks: ['team-bell-ux', 'done-worker-15'] }],
  }), 'utf8');

  const boardRows = [];
  for (let seq = 1; seq <= 194; seq++) {
    let agent = 'done-worker-' + (((seq - 1) % 15) + 1);
    let text = `@coordinator [done] Completed historical step #${seq} cleanly.`;
    if (seq === 192) {
      agent = 'coordinator';
      text = '@team-bell-ux Please execute Wave 18 redesign across icons, swarm board, and subagent panel with full Light & Dark verification. ' + 'Detailed spec '.repeat(14);
    } else if (seq === 193) {
      agent = 'verifier';
      text = '@coordinator [done] Visual audit on Wave 17 passed with zero regressions.';
    } else if (seq === 194) {
      agent = 'team-bell-ux';
      text = '@verifier [done] Wave 18 triad swarm mark & per-agent source filtering ready for review (#192).';
    }
    const hh = String(Math.floor((seq % 600) / 60) + 10).padStart(2, '0');
    const mm = String(seq % 60).padStart(2, '0');
    boardRows.push({ seq, agent, text, time: `2026-12-18 ${hh}:${mm}:00` });
  }
  writeJsonl(path.join(swarmDir, 'board.jsonl'), boardRows);

  const engineRecs = [
    { id: 'antigravity', name: 'Antigravity', provider: 'Google', protocol: 'acp', found: true, enabled: true, state: 'ok', version: '1.0.0', command: 'never-run', args: [] },
    { id: 'codex', name: 'Codex', provider: 'OpenAI', protocol: 'codex', found: true, enabled: true, state: 'ok', version: '0.40.0', command: 'never-run', args: [] },
  ];
  const scanner = {
    peek: () => engineRecs,
    scanHarnessesAsync: async () => engineRecs,
    subscribe: () => () => {},
    status: () => ({ scanning: false }),
    readLocalAuthAsync: async () => ({}),
    async close() {},
  };
  const relay = createRelay({
    dataDir,
    resolveEngines: () => engineRecs,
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
  }
  relay.nativeAgentActivity = createNativeAgentActivity({ codexRoots: [], antigravityRoots: [agyRoot] });

  // Build 18 Codex native subagents: 17 completed (codex-sub-1..17) + 1 running (codex-sub-18)
  const codexItems = [];
  for (let i = 1; i <= 18; i++) {
    const childId = `codex-child-${String(i).padStart(2, '0')}`;
    const isRunning = i === 18;
    codexItems.push({
      id: `codex-item-${i}`,
      type: 'subAgentActivity',
      status: isRunning ? 'in_progress' : 'completed',
      collaboration: {
        source: 'codex-native',
        threadId: codexParentId,
        turnId: 'turn-codex-1',
        tool: isRunning ? 'started' : 'completed',
        receiverThreadIds: [childId],
        agentsStates: {
          [childId]: {
            status: isRunning ? 'running' : 'completed',
            title: `codex-sub-${i}`,
            message: isRunning ? 'Running live static analysis' : `Finished audit #${i}`,
          },
        },
        agentPath: `/root/codex-sub-${i}`,
        model: 'gpt-5.4-codex',
        observedOrder: i,
      },
    });
  }

  const nowIso = new Date().toISOString();
  const groupId = 's_w18_group';
  const agyLaneId = 's_w18_lane_agy';
  const codexLaneId = 's_w18_lane_codex';

  const agyMsg = {
    id: 'm_agy_1',
    role: 'agent',
    engine: 'antigravity',
    model: 'gemini-4-neon-xhigh',
    status: 'completed',
    text: '已启动蜂群并行处理。',
    nativeId: agyParentId,
    nativeRun: { engine: 'antigravity', protocol: 'acp', nativeId: agyParentId },
    execution: {
      items: [{ id: 'sw-call-1', type: 'other', title: 'Run swarm', status: 'completed' }],
    },
    createdAt: nowIso,
  };
  const codexMsg = {
    id: 'm_codex_1',
    role: 'agent',
    engine: 'codex',
    model: 'gpt-5.4-codex',
    status: 'completed',
    text: '已分派 18 个 Codex 子线程核验模块。',
    nativeId: codexParentId,
    nativeRun: { engine: 'codex', protocol: 'codex', nativeId: codexParentId },
    execution: { items: codexItems },
    createdAt: nowIso,
  };

  relay.store.state.sessions[agyLaneId] = {
    id: agyLaneId,
    title: '架构师',
    project,
    engine: 'antigravity',
    parentSessionId: groupId,
    groupLane: { parentSessionId: groupId, memberId: 'mem_agy' },
    nativeId: agyParentId,
    nativeIds: { antigravity: agyParentId },
    rev: 1,
    busy: false,
    createdAt: nowIso,
    updatedAt: nowIso,
    lastActivityAt: nowIso,
    messages: [agyMsg],
  };
  relay.store.state.sessions[codexLaneId] = {
    id: codexLaneId,
    title: '代码审计员',
    project,
    engine: 'codex',
    parentSessionId: groupId,
    groupLane: { parentSessionId: groupId, memberId: 'mem_codex' },
    nativeId: codexParentId,
    nativeIds: { codex: codexParentId },
    rev: 1,
    busy: false,
    createdAt: nowIso,
    updatedAt: nowIso,
    lastActivityAt: nowIso,
    messages: [codexMsg],
  };
  relay.store.state.sessions[groupId] = {
    id: groupId,
    title: 'Wave 18 多 Agent 协作验证',
    project,
    engine: 'antigravity',
    groupLanes: { mem_agy: agyLaneId, mem_codex: codexLaneId },
    groupMembers: [
      { id: 'mem_agy', name: '架构师', engine: 'antigravity' },
      { id: 'mem_codex', name: '代码审计员', engine: 'codex' },
    ],
    rev: 2,
    busy: false,
    createdAt: nowIso,
    updatedAt: nowIso,
    lastActivityAt: nowIso,
    messages: [
      { id: 'u_group_1', role: 'user', text: '/swarm 启动多 Agent 联合验证', createdAt: nowIso },
      { ...agyMsg, id: 'mirror_agy', laneSessionId: agyLaneId, laneMessageId: agyMsg.id },
      { ...codexMsg, id: 'mirror_codex', laneSessionId: codexLaneId, laneMessageId: codexMsg.id },
    ],
  };
  relay.store.state.order.push(groupId);
  relay.saveNow();

  const server = createAppServer({ relay, publicDir: web, port: 0, noModelCalls: true });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;

  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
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
    localStorage.setItem('mh-v05-prefs', JSON.stringify({ theme: 'light' }));
  });

  await page.goto(baseUrl + '/#/task/' + groupId, { waitUntil: 'domcontentloaded' });
  await page.locator('[data-swarm-card]').waitFor({ state: 'visible' });

  // Open right panel -> agents tab
  await page.evaluate((sid) => window.MH.panel.open(sid, 'agents'), groupId);
  await page.locator('.ag-source-bar').waitFor({ state: 'visible' });
  await page.locator('.sw-board-hero.is-live').waitFor({ state: 'visible' });
  await page.locator('[data-swarm-card].is-live').waitFor({ state: 'visible' });

  // --- 1. Verify Wave 21 Animated RGBA WebP Hexagonal Möbius Ribbon + reduced-motion instant swap ---
  const markCheck = await page.evaluate(async () => {
    const inspectWebp = async (url) => {
      const resp = await fetch(url);
      const buf = new Uint8Array(await resp.arrayBuffer());
      const str = new TextDecoder('latin1').decode(buf.subarray(0, Math.min(buf.length, 4096)));
      const loadedSize = await new Promise((resolve) => {
        const im = new Image();
        im.onload = () => resolve({ w: im.naturalWidth, h: im.naturalHeight });
        im.onerror = () => resolve({ w: 0, h: 0 });
        im.src = url;
      });
      return {
        status: resp.status,
        contentType: resp.headers.get('content-type') || '',
        bytes: buf.length,
        hasWebpMagic: str.startsWith('RIFF') && str.includes('WEBP'),
        hasAnim: str.includes('ANIM') && str.includes('ANMF'),
        w: loadedSize.w,
        h: loadedSize.h,
      };
    };

    const liveWebp = await inspectWebp('assets/swarm-mark-live.webp');
    const idleWebp = await inspectWebp('assets/swarm-mark-idle.webp');
    const pngResp = await fetch('assets/swarm-mark.png');
    const pngSize = await new Promise((resolve) => {
      const im = new Image();
      im.onload = () => resolve({ w: im.naturalWidth, h: im.naturalHeight });
      im.onerror = () => resolve({ w: 0, h: 0 });
      im.src = 'assets/swarm-mark.png';
    });

    const heroIcon = document.querySelector('.sw-board-hero .sw-hub-ic');
    const inlineIcon = document.querySelector('[data-swarm-card] .sw-hub-ic');
    const heroAnim = heroIcon?.querySelector('img.sw-mark-anim');
    const heroStatic = heroIcon?.querySelector('img.sw-mark-static');
    const inlineAnim = inlineIcon?.querySelector('img.sw-mark-anim');
    const inlineStatic = inlineIcon?.querySelector('img.sw-mark-static');
    const settledHtml = window.MH.swarmMark(false, 22);
    const monoSwarm = (window.MH.icons && window.MH.icons.swarm) || '';
    const heroBox = heroIcon ? heroIcon.getBoundingClientRect() : null;
    const inlineBox = inlineIcon ? inlineIcon.getBoundingClientRect() : null;
    const heroAnimBox = heroAnim ? heroAnim.getBoundingClientRect() : null;
    const inlineAnimBox = inlineAnim ? inlineAnim.getBoundingClientRect() : null;

    return {
      liveWebp,
      idleWebp,
      pngStatus: pngResp.status,
      pngContentType: pngResp.headers.get('content-type') || '',
      pngW: pngSize.w,
      pngH: pngSize.h,
      heroAnimSrc: heroAnim?.getAttribute('src') || '',
      heroStaticSrc: heroStatic?.getAttribute('src') || '',
      inlineAnimSrc: inlineAnim?.getAttribute('src') || '',
      inlineStaticSrc: inlineStatic?.getAttribute('src') || '',
      heroAnimDisplay: heroAnim ? getComputedStyle(heroAnim).display : '',
      heroStaticDisplay: heroStatic ? getComputedStyle(heroStatic).display : '',
      inlineAnimDisplay: inlineAnim ? getComputedStyle(inlineAnim).display : '',
      inlineStaticDisplay: inlineStatic ? getComputedStyle(inlineStatic).display : '',
      heroW: heroBox ? Math.round(heroBox.width) : 0,
      inlineW: inlineBox ? Math.round(inlineBox.width) : 0,
      heroAnimW: heroAnimBox ? Math.round(heroAnimBox.width) : 0,
      inlineAnimW: inlineAnimBox ? Math.round(inlineAnimBox.width) : 0,
      oldTriadNodes: heroIcon ? heroIcon.querySelectorAll('circle.sw-node').length : -1,
      hasFxSvg: Boolean(heroIcon?.querySelector('svg.sw-mark-fx .sw-orbit-group')),
      settledHasIdleWebp: settledHtml.includes('assets/swarm-mark-idle.webp'),
      settledHasStaticPng: settledHtml.includes('assets/swarm-mark.png'),
      settledHasOrbit: settledHtml.includes('sw-orbit-group'),
      monoHasOldDots: monoSwarm.includes('cx="12" cy="5.2"'),
      monoHasOldHex: monoSwarm.includes('M12 2.8L19.97 7.4'),
      monoHasBeeGlyph: monoSwarm.includes('cx="12" cy="14.5"') && monoSwarm.includes('M9.1 13.3h5.8'),
    };
  });

  assert.equal(markCheck.liveWebp.status, 200, 'assets/swarm-mark-live.webp loads with HTTP 200');
  assert.match(markCheck.liveWebp.contentType, /image\/webp/);
  assert.equal(markCheck.liveWebp.hasWebpMagic, true, 'swarm-mark-live.webp has valid RIFF/WEBP header');
  assert.equal(markCheck.liveWebp.hasAnim, true, 'swarm-mark-live.webp is a true multi-frame animated WebP (ANIM+ANMF)');
  assert.ok(markCheck.liveWebp.w >= 128 && markCheck.liveWebp.h >= 128, `live webp >= 128px (got ${markCheck.liveWebp.w}x${markCheck.liveWebp.h})`);

  assert.equal(markCheck.idleWebp.status, 200, 'assets/swarm-mark-idle.webp loads with HTTP 200');
  assert.match(markCheck.idleWebp.contentType, /image\/webp/);
  assert.equal(markCheck.idleWebp.hasWebpMagic, true, 'swarm-mark-idle.webp has valid RIFF/WEBP header');
  assert.equal(markCheck.idleWebp.hasAnim, true, 'swarm-mark-idle.webp is a true multi-frame animated WebP (ANIM+ANMF)');
  assert.ok(markCheck.idleWebp.w >= 128 && markCheck.idleWebp.h >= 128, `idle webp >= 128px (got ${markCheck.idleWebp.w}x${markCheck.idleWebp.h})`);

  assert.equal(markCheck.pngStatus, 200, 'assets/swarm-mark.png static fallback loads with HTTP 200');
  assert.match(markCheck.pngContentType, /image\/png/);
  assert.ok(markCheck.pngW >= 128 && markCheck.pngH >= 128, `swarm-mark.png >= 128px (got ${markCheck.pngW}x${markCheck.pngH})`);

  assert.equal(markCheck.heroAnimSrc, 'assets/swarm-mark-live.webp', 'Right-panel Hero renders live animated WebP');
  assert.equal(markCheck.heroStaticSrc, 'assets/swarm-mark.png', 'Right-panel Hero ships static PNG fallback');
  assert.equal(markCheck.inlineAnimSrc, 'assets/swarm-mark-live.webp', 'Inline card renders live animated WebP');
  assert.equal(markCheck.inlineStaticSrc, 'assets/swarm-mark.png', 'Inline card ships static PNG fallback');
  assert.equal(markCheck.heroAnimDisplay, 'block', 'Full motion displays animated WebP in Hero');
  assert.equal(markCheck.heroStaticDisplay, 'none', 'Full motion hides static PNG in Hero');
  assert.equal(markCheck.inlineAnimDisplay, 'block', 'Full motion displays animated WebP in inline card');
  assert.equal(markCheck.inlineStaticDisplay, 'none', 'Full motion hides static PNG in inline card');
  assert.equal(markCheck.heroW, 38, 'Right-panel Hero squircle is 38px');
  assert.equal(markCheck.inlineW, 32, 'Inline card squircle is 32px');
  assert.ok(markCheck.heroAnimW >= 26 && markCheck.heroAnimW <= 34, `Hero animated mark fills padded squircle cleanly (got ${markCheck.heroAnimW}px)`);
  assert.ok(markCheck.inlineAnimW >= 22 && markCheck.inlineAnimW <= 28, `Inline animated mark fills padded squircle cleanly (got ${markCheck.inlineAnimW}px)`);
  assert.equal(markCheck.oldTriadNodes, 0, 'Old 3-dot triad is completely removed');
  assert.equal(markCheck.hasFxSvg, true, 'Live SVG overlay keeps delicate perimeter orbit arc');
  assert.equal(markCheck.settledHasIdleWebp, true, 'Settled swarm mark uses ambient idle animated WebP');
  assert.equal(markCheck.settledHasStaticPng, true, 'Settled swarm mark ships static PNG fallback');
  assert.equal(markCheck.settledHasOrbit, false, 'Settled swarm mark omits live orbit arc');
  assert.equal(markCheck.monoHasOldDots, false, 'MH.icons.swarm drops old 3-dot triangle');
  assert.equal(markCheck.monoHasOldHex, false, 'MH.icons.swarm replaces abstract hexagon with geometric bee');
  assert.equal(markCheck.monoHasBeeGlyph, true, 'MH.icons.swarm renders minimalist striped geometric bee glyph');

  // Verify instant zero-reload reduced-motion swap across explicit data-motion AND OS prefers-reduced-motion
  const reducedAttrSwap = await page.evaluate(() => {
    document.documentElement.dataset.motion = 'reduced';
    const anim = document.querySelector('.sw-board-hero .sw-hub-ic img.sw-mark-anim');
    const stat = document.querySelector('.sw-board-hero .sw-hub-ic img.sw-mark-static');
    const res = {
      animDisplay: anim ? getComputedStyle(anim).display : '',
      staticDisplay: stat ? getComputedStyle(stat).display : '',
    };
    delete document.documentElement.dataset.motion;
    return res;
  });
  assert.equal(reducedAttrSwap.animDisplay, 'none', 'data-motion="reduced" hides animated WebP immediately');
  assert.equal(reducedAttrSwap.staticDisplay, 'block', 'data-motion="reduced" swaps to static PNG immediately');

  await page.emulateMedia({ reducedMotion: 'reduce' });
  const osReducedSwap = await page.evaluate(() => {
    const anim = document.querySelector('.sw-board-hero .sw-hub-ic img.sw-mark-anim');
    const stat = document.querySelector('.sw-board-hero .sw-hub-ic img.sw-mark-static');
    const osRes = {
      animDisplay: anim ? getComputedStyle(anim).display : '',
      staticDisplay: stat ? getComputedStyle(stat).display : '',
    };
    document.documentElement.dataset.motion = 'full';
    const fullOverride = {
      animDisplay: anim ? getComputedStyle(anim).display : '',
      staticDisplay: stat ? getComputedStyle(stat).display : '',
    };
    delete document.documentElement.dataset.motion;
    return { osRes, fullOverride };
  });
  assert.equal(osReducedSwap.osRes.animDisplay, 'none', 'OS prefers-reduced-motion hides animated WebP');
  assert.equal(osReducedSwap.osRes.staticDisplay, 'block', 'OS prefers-reduced-motion shows static PNG');
  assert.equal(osReducedSwap.fullOverride.animDisplay, 'block', 'Explicit data-motion="full" overrides OS reduced-motion');
  assert.equal(osReducedSwap.fullOverride.staticDisplay, 'none', 'Explicit data-motion="full" hides static PNG');
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  // --- 2. Verify tame tab badge (`2/35` + tooltip breakdown) and `.ag-source-bar` ---
  const badgeAndTabs = await page.evaluate(() => {
    const tab = document.querySelector('.pn-tab[data-doc="v:agents"]');
    const countEl = tab?.querySelector('.count');
    const srcTabs = Array.from(document.querySelectorAll('.ag-source-bar .ag-src-tab')).map((b) => ({
      source: b.dataset.source,
      selected: b.getAttribute('aria-selected'),
      text: b.textContent.trim().replace(/\s+/g, ' '),
      hasTile: !!b.querySelector('.tile'),
      tileAgent: b.querySelector('.tile')?.dataset.agent || '',
      hasLiveDot: !!b.querySelector('.ag-src-live-dot'),
    }));
    const sections = Array.from(document.querySelectorAll('.ag-engine-sec')).map((s) => ({
      engine: s.dataset.agentEngine,
      title: s.querySelector('.ag-engine-title')?.textContent.trim() || '',
    }));
    const bodyText = document.querySelector('.pn-body')?.textContent || '';
    return {
      countText: countEl?.textContent.trim() || '',
      countIsLive: Boolean(countEl && countEl.classList.contains('is-live')),
      tip: tab?.getAttribute('title') || '',
      srcTabs,
      sections,
      hasLegacyGenericHeading: bodyText.includes('其他子智能体'),
    };
  });
  assert.equal(badgeAndTabs.countText, '2/35', 'Tab badge shows live/total (2/35) instead of alarming raw total');
  assert.equal(badgeAndTabs.countIsLive, true);
  assert.match(badgeAndTabs.tip, /进行中 2/);
  assert.match(badgeAndTabs.tip, /累计 35/);
  assert.match(badgeAndTabs.tip, /Antigravity 17/);
  assert.match(badgeAndTabs.tip, /Codex 18/);
  assert.equal(badgeAndTabs.hasLegacyGenericHeading, false, 'Legacy generic 其他子智能体 dump is completely gone');
  assert.equal(badgeAndTabs.srcTabs.length, 3);
  assert.equal(badgeAndTabs.srcTabs[0].source, 'all');
  assert.equal(badgeAndTabs.srcTabs[0].hasLiveDot, true);
  assert.equal(badgeAndTabs.srcTabs[1].source, 'antigravity');
  assert.equal(badgeAndTabs.srcTabs[1].tileAgent, 'antigravity');
  assert.equal(badgeAndTabs.srcTabs[1].hasLiveDot, true);
  assert.equal(badgeAndTabs.srcTabs[2].source, 'codex');
  assert.equal(badgeAndTabs.srcTabs[2].tileAgent, 'codex');
  assert.equal(badgeAndTabs.srcTabs[2].hasLiveDot, true);
  assert.deepEqual(badgeAndTabs.sections.map((s) => s.engine), ['antigravity', 'codex']);

  // --- 3. Click Codex tab -> ONLY Codex subagents (1 running + 4 recent shown, 13 older folded) ---
  await page.locator('.ag-source-bar .ag-src-tab[data-source="codex"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.ag-engine-sec').length === 1 && document.querySelector('.ag-engine-sec')?.dataset.agentEngine === 'codex');

  const codexFolded = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('.ag-engine-sec[data-agent-engine="codex"] .ag-row')).map((r) => ({
      title: r.querySelector('.ag-title')?.textContent.trim() || '',
      tileAgent: r.querySelector('.tile')?.dataset.agent || '',
    }));
    const foldBtn = document.querySelector('.ag-fold-btn[data-engine="codex"]')?.textContent.trim() || '';
    const hasSwarm = !!document.querySelector('.sw-board-hero');
    return { rows, foldBtn, hasSwarm };
  });
  assert.equal(codexFolded.hasSwarm, false, 'Codex filter hides Antigravity Swarm cleanly');
  assert.equal(codexFolded.rows.length, 5, 'Shows 1 running + 4 most recent completed Codex subagents by default');
  assert.match(codexFolded.rows[0].title, /codex-sub-18$/, 'Running Codex subagent sorts FIRST');
  assert.match(codexFolded.rows[1].title, /codex-sub-17$/, 'Newest completed Codex subagent sorts next');
  assert.ok(codexFolded.rows.every((r) => r.tileAgent === 'codex'), 'Every Codex row shows real Codex brand tile');
  assert.equal(codexFolded.foldBtn, '展开更早的 13 个已完成子智能体');

  // Expand older 13 Codex subagents, then fold back
  await page.locator('.ag-fold-btn[data-engine="codex"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.ag-engine-sec[data-agent-engine="codex"] .ag-row').length === 18);
  await page.locator('.ag-fold-btn[data-engine="codex"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.ag-engine-sec[data-agent-engine="codex"] .ag-row').length === 5);

  // --- 4. Click Antigravity tab -> ONLY Antigravity Swarm (2 live/monitor visible, 15 done folded) + board overhaul ---
  await page.locator('.ag-source-bar .ag-src-tab[data-source="antigravity"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.ag-engine-sec').length === 1 && document.querySelector('.ag-engine-sec')?.dataset.agentEngine === 'antigravity');

  const agyState = await page.evaluate(() => {
    const ownerBadge = document.querySelector('.sw-board-hero .sw-owner-badge');
    const visibleWorkers = Array.from(document.querySelectorAll('.sw-workers-grid .sw-wc-name')).map((el) => el.textContent.trim());
    const doneFoldBtn = document.querySelector('.sw-fold-members-btn')?.textContent.trim() || '';
    const boardSub = document.querySelector('.sw-board-sec:last-child .sw-sec-sub')?.textContent.trim() || '';
    const filterBar = document.querySelector('.sw-filter-bar');
    const filterCs = filterBar ? getComputedStyle(filterBar) : null;
    const filterChips = filterBar ? Array.from(filterBar.querySelectorAll('.sw-filter-chip')).map((c) => c.textContent.trim()) : [];
    const authorChips = filterBar ? Array.from(filterBar.querySelectorAll('.sw-filter-chip[data-filter^="author:"]')).map((c) => c.textContent.trim()) : [];
    const postSeqs = Array.from(document.querySelectorAll('.sw-board-feed .sw-post')).map((el) => Number(el.dataset.seq));
    const moreBtn = document.querySelector('.sw-board-more')?.textContent.trim() || '';
    const sortBtn = document.querySelector('.sw-sort-btn')?.textContent.trim() || '';
    const doneTags = Array.from(document.querySelectorAll('.sw-board-feed .sw-tag.is-done')).map((el) => el.textContent.trim());
    const pnBody = document.querySelector('.pn-body');
    const overflowPx = pnBody ? Math.max(0, pnBody.scrollWidth - pnBody.clientWidth) : -1;
    return {
      ownerText: ownerBadge?.textContent.trim() || '',
      ownerHasTile: ownerBadge?.querySelector('.tile')?.dataset.agent === 'antigravity',
      visibleWorkers,
      doneFoldBtn,
      boardSub,
      filterFlexWrap: filterCs?.flexWrap || '',
      filterHeight: filterBar ? Math.round(filterBar.getBoundingClientRect().height) : 0,
      filterChips,
      authorChips,
      postSeqs,
      moreBtn,
      sortBtn,
      doneTags,
      overflowPx,
    };
  });

  assert.equal(agyState.ownerText, 'Antigravity', 'Swarm Hero shows Antigravity caller badge');
  assert.equal(agyState.ownerHasTile, true);
  assert.deepEqual(agyState.visibleWorkers, ['team-bell-ux', 'monitor'], 'Only live + monitor workers shown initially');
  assert.equal(agyState.doneFoldBtn, '已完成成员 (15) · 展开查看');
  assert.equal(agyState.boardSub, '最近 120 条 / 共 194 条', 'Header resolves 120 vs 194 discrepancy clearly');
  assert.equal(agyState.filterFlexWrap, 'nowrap', 'Filter bar stays crisp single-row horizontally scrollable');
  assert.ok(agyState.filterHeight > 0 && agyState.filterHeight <= 38, `Single-row filter bar height <= 38px (got ${agyState.filterHeight})`);
  assert.equal(agyState.filterChips[0], '全部 120');
  assert.ok(agyState.authorChips.length <= 5, 'Author chips capped to top 5');
  assert.equal(agyState.authorChips[0], 'team-bell-ux', 'Most recently active author (#194) sorts FIRST in filter bar');
  assert.equal(agyState.authorChips[1], 'verifier', 'Second most recent author (#193) sorts SECOND in filter bar');
  assert.equal(agyState.postSeqs.length, 12, 'Paginates feed to latest 12 posts by default');
  assert.equal(agyState.postSeqs[0], 194, 'Newest post #194 appears FIRST by default');
  assert.equal(agyState.postSeqs[11], 183);
  assert.equal(agyState.moreBtn, '加载更早的 108 条留言');
  assert.equal(agyState.sortBtn, '最新优先');
  assert.ok(agyState.doneTags.length > 0 && agyState.doneTags.every((t) => t === '已完成'), 'Uses crisp Chinese 已完成 tags instead of raw DONE');
  assert.equal(agyState.overflowPx, 0, 'Zero horizontal overflow in Light mode');

  // Expand folded 15 completed workers
  await page.locator('.sw-fold-members-btn').click();
  await page.waitForFunction(() => document.querySelectorAll('.sw-workers-grid-done .sw-worker-card').length === 15);

  // Paginate feed ("加载更早的 108 条留言" -> 36 posts rendered)
  await page.locator('.sw-board-more').click();
  await page.waitForFunction(() => document.querySelectorAll('.sw-board-feed .sw-post').length === 36);

  // Toggle sort order -> "时间正序" puts #75 FIRST
  await page.locator('.sw-sort-btn').click();
  await page.waitForFunction(() => document.querySelector('.sw-sort-btn')?.textContent.trim() === '时间正序');
  const firstAscSeq = await page.evaluate(() => Number(document.querySelector('.sw-board-feed .sw-post')?.dataset.seq));
  assert.equal(firstAscSeq, 75, 'Ascending sort starts at earliest retained post #75');

  // --- 5. Switch to Dark theme & verify clean obsidian squircle + 0px overflow ---
  await page.evaluate(() => window.MH.setTheme('dark'));
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  const darkCheck = await page.evaluate(() => {
    const pnBody = document.querySelector('.pn-body');
    const hub = document.querySelector('.sw-board-hero .sw-hub-ic');
    const anim = hub?.querySelector('img.sw-mark-anim');
    const stat = hub?.querySelector('img.sw-mark-static');
    return {
      overflowPx: pnBody ? Math.max(0, pnBody.scrollWidth - pnBody.clientWidth) : -1,
      hasAnim: Boolean(anim && anim.getAttribute('src') === 'assets/swarm-mark-live.webp' && getComputedStyle(anim).display === 'block'),
      hasStaticFallback: Boolean(stat && stat.getAttribute('src') === 'assets/swarm-mark.png'),
      hubBg: hub ? getComputedStyle(hub).backgroundImage : '',
    };
  });
  assert.equal(darkCheck.hasAnim, true);
  assert.equal(darkCheck.hasStaticFallback, true);
  assert.match(darkCheck.hubBg, /linear-gradient/, 'Dark mode squircle renders obsidian gradient container');
  assert.equal(darkCheck.overflowPx, 0, 'Zero horizontal overflow in Dark mode');
  assert.deepEqual(pageErrors, [], 'Zero uncaught page errors across Light & Dark Wave 18 E2E');
});
