'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');
const { createRelay } = require('../app/lib/relay');
const { createAppServer } = require('../app/lib/http');
const { createMemoryVault } = require('../app/lib/model-sources');

const repo = path.resolve(__dirname, '..');
const web = path.join(repo, 'v05');
const chrome = process.env.HUIXIN_CHROME_PATH || process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

// Real 3-second 64x36 H.264/MP4 clip (faststart) so Chrome genuinely decodes duration & seeking.
const TINY_MP4_BASE64 =
  'AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAPubW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAC7gAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAxl0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAC7gAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAEAAAAAkAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAu4AAAQAAABAAAAAAKRbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAoAAAAeABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAACPG1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAfxzdGJsAAAAwHN0c2QAAAAAAAAAAQAAALBhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAEAAJABIAAAASAAAAAAAAAABFExhdmM2My4xLjEwMCBsaWJ4MjY0AAAAAAAAAAAAAAAAGP//AAAANmF2Y0MBZAAK/+EAGWdkAAqs2UR/nwEQAAADABAAAAMAoPEiWWABAAZo6+PLIsD9+PgAAAAAEHBhc3AAAAABAAAAAQAAABRidHJ0AAAAAAAACagAAAAAAAAAGHN0dHMAAAAAAAAAAQAAAA8AAAgAAAAAFHN0c3MAAAAAAAAAAQAAAAEAAACIY3R0cwAAAAAAAAAPAAAAAQAAEAAAAAABAAAoAAAAAAEAABAAAAAAAQAAAAAAAAABAAAIAAAAAAEAACgAAAAAAQAAEAAAAAABAAAAAAAAAAEAAAgAAAAAAQAAKAAAAAABAAAQAAAAAAEAAAAAAAAAAQAACAAAAAABAAAYAAAAAAEAAAgAAAAAHHN0c2MAAAAAAAAAAQAAAAEAAAAPAAAAAQAAAFBzdHN6AAAAAAAAAAAAAAAPAAAC2AAAAA4AAAAMAAAADAAAAAwAAAAUAAAADgAAAAwAAAAMAAAAFAAAAA4AAAAMAAAADAAAABUAAAAMAAAAFHN0Y28AAAAAAAAAAQAABB4AAABhdWR0YQAAAFltZXRhAAAAAAAAACFoZGxyAAAAAAAAAABtZGlyYXBwbAAAAAAAAAAAAAAAACxpbHN0AAAAJKl0b28AAAAcZGF0YQAAAAEAAAAATGF2ZjYzLjEuMTAwAAAACGZyZWUAAAOnbWRhdAAAAq0GBf//qdxF6b3m2Ui3lizYINkj7u94MjY0IC0gY29yZSAxNjUgcjMyMjMgMDQ4MGNiMCAtIEguMjY0L01QRUctNCBBVkMgY29kZWMgLSBDb3B5bGVmdCAyMDAzLTIwMjUgLSBodHRwOi8vd3d3LnZpZGVvbGFuLm9yZy94MjY0Lmh0bWwgLSBvcHRpb25zOiBjYWJhYz0xIHJlZj0zIGRlYmxvY2s9MTowOjAgYW5hbHlzZT0weDM6MHgxMTMgbWU9aGV4IHN1Ym1lPTcgcHN5PTEgcHN5X3JkPTEuMDA6MC4wMCBtaXhlZF9yZWY9MSBtZV9yYW5nZT0xNiBjaHJvbWFfbWU9MSB0cmVsbGlzPTEgOHg4ZGN0PTEgY3FtPTAgZGVhZHpvbmU9MjEsMTEgZmFzdF9wc2tpcD0xIGNocm9tYV9xcF9vZmZzZXQ9LTIgdGhyZWFkcz0xIGxvb2thaGVhZF90aHJlYWRzPTEgc2xpY2VkX3RocmVhZHM9MCBucj0wIGRlY2ltYXRlPTEgaW50ZXJsYWNlZD0wIGJsdXJheV9jb21wYXQ9MCBjb25zdHJhaW5lZF9pbnRyYT0wIGJmcmFtZXM9MyBiX3B5cmFtaWQ9MiBiX2FkYXB0PTEgYl9iaWFzPTAgZGlyZWN0PTEgd2VpZ2h0Yj0xIG9wZW5fZ29wPTAgd2VpZ2h0cD0yIGtleWludD0yNTAga2V5aW50X21pbj01IHNjZW5lY3V0PTQwIGludHJhX3JlZnJlc2g9MCByY19sb29rYWhlYWQ9NDAgcmM9Y3JmIG1idHJlZT0xIGNyZj0yMy4wIHFjb21wPTAuNjAgcXBtaW49MCBxcG1heD02OSBxcHN0ZXA9NCBpcF9yYXRpbz0xLjQwIGFxPTE6MS4wMACAAAAAI2WIhAAT//7q4/zLLX2/NcMUHI9W5XU09ISRMIWy/4H1szQ3AAAACkGaJGxBP/61OVgAAAAIQZ5CeIIfBfUAAAAIAZ5hdEP/CVgAAAAIAZ5jakP/CVkAAAAQQZpoSahBaJlMCCf//rU5WQAAAApBnoZFESwQ/wX1AAAACAGepXRD/wlZAAAACAGep2pD/wlYAAAAEEGarEmoQWyZTAgj//61OVgAAAAKQZ7KRRUsEP8F9QAAAAgBnul0Q/8JWAAAAAgBnutqQ/8JWAAAABFBmu5JqEFsmUwUTD///qnToQAAAAgBnw1qQ/8JWQ==';

test('Wave 17 Chrome E2E (Light & Dark): clean Linear/Apple team sidebar architecture and cinema video lightbox with playback sync + fullscreen', {
  timeout: 45000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-w17-video-sidebar-'));
  const dataDir = path.join(root, 'data');
  const home = path.join(root, 'home');
  const project = path.join(root, 'proj');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });

  // Write real playable 3s MP4 clip to temp project
  const mp4Bytes = Buffer.from(TINY_MP4_BASE64, 'base64');
  fs.writeFileSync(path.join(project, 'demo.mp4'), mp4Bytes);

  const engineRec = {
    id: 'codex', name: 'Codex', provider: 'OpenAI', protocol: 'codex',
    found: true, enabled: true, state: 'ok', version: '0.40.0', command: 'never-run', args: [],
  };
  const scanner = {
    peek: () => [engineRec],
    scanHarnessesAsync: async () => [engineRec],
    subscribe: () => () => {},
    status: () => ({ scanning: false }),
    readLocalAuthAsync: async () => ({}),
    async close() {},
  };
  const relay = createRelay({
    dataDir,
    resolveEngines: () => [engineRec],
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
    relay.registry.models = async () => ({ engine: 'codex', models: [], source: 'test' });
  }

  const nowIso = new Date().toISOString();
  relay.store.state.spaces.sp_video = {
    id: 'sp_video', name: '示例创作', color: '#0d9488', icon: 'video', mode: 'mention',
    folders: [project], projects: [project], defaultProject: project,
    members: [{ id: 'm1', name: '剪辑师', engine: 'codex', role: '视频剪辑' }],
    createdAt: nowIso, updatedAt: nowIso,
  };
  relay.store.state.spaces.sp_code = {
    id: 'sp_code', name: '示例开发小组', color: '#4f46e5', icon: 'code', mode: 'mention',
    folders: [project], projects: [project], defaultProject: project,
    members: [{ id: 'm2', name: '工程师', engine: 'codex', role: '后端开发' }],
    createdAt: nowIso, updatedAt: nowIso,
  };
  relay.store.state.sessions.s_team_1 = {
    id: 's_team_1', title: '宣传片成片核对', project, engine: 'codex', spaceId: 'sp_video',
    rev: 2, busy: false, createdAt: nowIso, updatedAt: nowIso, lastActivityAt: nowIso,
    messages: [
      { id: 'u1', role: 'user', text: '请检查 demo.mp4', createdAt: nowIso },
      { id: 'a1', role: 'agent', engine: 'codex', status: 'completed', text: '已生成 `demo.mp4`，请在右侧面板查看。', createdAt: nowIso },
    ],
  };
  relay.store.state.sessions.s_team_2 = {
    id: 's_team_2', title: '字幕时间轴微调', project, engine: 'codex', spaceId: 'sp_video',
    rev: 1, busy: false, createdAt: nowIso, updatedAt: nowIso, lastActivityAt: nowIso,
    messages: [{ id: 'u2', role: 'user', text: '调整字幕', createdAt: nowIso }],
  };
  relay.store.state.order.push('s_team_1', 's_team_2');
  relay.saveNow();

  const server = createAppServer({ relay, publicDir: web, port: 0, noModelCalls: true });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;

  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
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
    localStorage.setItem('mh-v05-prefs', JSON.stringify({ theme: 'light', space: 'sp_video' }));
  });

  await page.goto(baseUrl + '/#/task/s_team_1', { waitUntil: 'domcontentloaded' });
  await page.locator('.sp-team.is-on .sp-team-btn').waitFor({ state: 'visible' });
  await page.locator('#sidebar .sb-row[aria-current="page"]').waitFor({ state: 'visible' });

  async function inspectSidebarStyles(expectedTheme) {
    await page.waitForFunction((th) => document.documentElement.dataset.theme === th, expectedTheme);
    return page.evaluate(() => {
      const sb = document.getElementById('sidebar');
      const sbStyle = getComputedStyle(sb);
      const sbBefore = getComputedStyle(sb, '::before');
      const teamBtn = document.querySelector('.sp-team.is-on .sp-team-btn');
      const teamStyle = getComputedStyle(teamBtn);
      const teamBefore = getComputedStyle(teamBtn, '::before');
      const activeRow = document.querySelector('#sidebar .sb-row[aria-current="page"]');
      const rowStyle = getComputedStyle(activeRow);
      const rowBefore = getComputedStyle(activeRow, '::before');
      const spCur = document.querySelector('.sp-cur');
      const spCurStyle = spCur ? getComputedStyle(spCur) : null;
      const sbNew = document.querySelector('.sb-new');
      const sbNewStyle = sbNew ? getComputedStyle(sbNew) : null;
      return {
        ws: document.documentElement.dataset.ws,
        sbBgImage: sbStyle.backgroundImage,
        sbRadius: sbStyle.borderRadius,
        sbBeforeContent: sbBefore.content,
        teamBeforeContent: teamBefore.content,
        teamBoxShadow: teamStyle.boxShadow,
        teamRadius: teamStyle.borderRadius,
        rowBeforeContent: rowBefore.content,
        rowBoxShadow: rowStyle.boxShadow,
        rowRadius: rowStyle.borderRadius,
        spCurOpen: spCur?.dataset.open,
        spCurBoxShadow: spCurStyle?.boxShadow,
        spCurBg: spCurStyle?.backgroundColor,
        sbNewHeight: sbNewStyle?.height,
        sbNewShadow: sbNewStyle?.boxShadow || '',
      };
    });
  }

  // --- 1. Light theme sidebar checks ---
  const sbLight = await inspectSidebarStyles('light');
  assert.equal(sbLight.ws, 'team');
  assert.equal(sbLight.sbBeforeContent, 'none', 'Team sidebar must NOT render top gradient ::before stripe (Light)');
  assert.equal(sbLight.sbBgImage, 'none', 'Sidebar uses clean flat background instead of muddy gradient (Light)');
  assert.equal(sbLight.sbRadius, '12px', 'Sidebar radius refined to crisp 12px');
  assert.equal(sbLight.teamBeforeContent, 'none', 'Active team row has ZERO ::before vertical stick (Light)');
  assert.equal(sbLight.teamBoxShadow, 'none', 'Active team row uses quiet tonal fill with zero border box (Light)');
  assert.equal(sbLight.teamRadius, '8px');
  assert.equal(sbLight.rowBeforeContent, 'none', 'Active thread row has ZERO ::before vertical stick (Light)');
  assert.equal(sbLight.rowBoxShadow, 'none', 'Active thread row uses quiet tonal fill with zero border box (Light)');
  assert.equal(sbLight.rowRadius, '8px');
  assert.equal(sbLight.spCurOpen, 'false');
  assert.equal(sbLight.spCurBoxShadow, 'none', 'Collapsed .sp-cur has zero border box (Light)');
  assert.equal(sbLight.spCurBg, 'rgba(0, 0, 0, 0)', 'Collapsed .sp-cur has transparent background (Light)');
  assert.equal(sbLight.sbNewHeight, '34px');
  assert.equal(sbLight.sbNewShadow.includes('inset'), false, '.sb-new drops chunky 3D inset bevel (Light)');

  // --- 2. Open MP4 video in right panel -> verify contain: none, cinema lightbox, time sync & fullscreen ---
  await page.evaluate((proj) => {
    window.MH.panel.openFile({ path: 'demo.mp4', ownerSessionId: 's_team_1', project: proj }, { panelSessionId: 's_team_1' });
  }, project);
  await page.locator('.pv-stage.is-video .pf-video').waitFor({ state: 'visible' });
  await page.waitForFunction(() => {
    const v = document.querySelector('.pv-stage.is-video .pf-video');
    return Boolean(v && v.readyState >= 1 && Number.isFinite(v.duration) && v.duration > 1);
  });

  const stageChecks = await page.evaluate(() => {
    const stage = document.querySelector('.pv-stage.is-video');
    const fab = stage.querySelector('.pf-video-expand-fab');
    const foot = document.querySelector('.pv-foot.pf-video-foot');
    const revealBtn = document.querySelector('.pf-bar [data-action="pn-reveal-file"]');
    return {
      contain: getComputedStyle(stage).contain,
      hasFab: !!fab,
      hasFoot: !!foot,
      hasTopRevealBtn: !!revealBtn,
    };
  });
  assert.equal(stageChecks.contain, 'none', '.pv-stage.is-video sets contain: none for fullscreen readiness');
  assert.equal(stageChecks.hasFab, true, 'floating expand button renders inside .pv-stage.is-video');
  assert.equal(stageChecks.hasFoot, false, 'redundant bottom video footer bar is removed');
  assert.equal(stageChecks.hasTopRevealBtn, true, 'compact reveal icon button renders in top .pf-bar');

  // Wait for initial panel open-targets probe to finish so <video> is stable, then seek & play inline video at 1.2s
  await page.waitForTimeout(150);
  await page.evaluate(async () => {
    const v = document.querySelector('.pv-stage.is-video .pf-video');
    v.muted = true;
    v.currentTime = 1.2;
    try { await v.play(); } catch (_) {
      await new Promise((r) => setTimeout(r, 80));
      const v2 = document.querySelector('.pv-stage.is-video .pf-video');
      v2.muted = true;
      v2.currentTime = 1.2;
      await v2.play();
    }
  });
  await page.locator('.pv-stage.is-video .pf-video-expand-fab').click({ force: true });
  await page.locator('.modal.pf-video-modal .pf-video-lightbox').waitFor({ state: 'visible' });
  await page.waitForFunction(() => {
    const lb = document.querySelector('.modal.pf-video-modal .pf-video-lightbox');
    return Boolean(lb && lb.readyState >= 1 && lb.currentTime >= 0.9);
  });

  const lbOpenState = await page.evaluate(() => {
    const inlineV = document.querySelector('.pv-stage.is-video .pf-video');
    const modal = document.querySelector('.modal.pf-video-modal');
    const lbV = modal.querySelector('.pf-video-lightbox');
    return {
      inlinePaused: inlineV.paused,
      lbTime: lbV.currentTime,
      modalBg: getComputedStyle(modal).backgroundColor,
      overflowX: modal.scrollWidth - modal.clientWidth,
    };
  });
  assert.equal(lbOpenState.inlinePaused, true, 'opening lightbox pauses inline video (zero double audio)');
  assert.ok(lbOpenState.lbTime >= 0.9 && lbOpenState.lbTime <= 2.2, `lightbox synced currentTime (got ${lbOpenState.lbTime})`);
  assert.equal(lbOpenState.modalBg, 'rgb(17, 18, 22)', 'cinema dark obsidian lightbox surface');
  assert.ok(lbOpenState.overflowX <= 1);

  // Test 全屏 button: calls requestFullscreen on lightbox video, and falls back gracefully with toast when rejected
  await page.evaluate(() => {
    const lbV = document.querySelector('.modal.pf-video-modal .pf-video-lightbox');
    window.__fsCalls = 0;
    lbV.requestFullscreen = () => {
      window.__fsCalls++;
      return window.__fsCalls === 1 ? Promise.resolve() : Promise.reject(new Error('denied'));
    };
  });
  await page.locator('.modal.pf-video-modal [data-video-fs]').click();
  assert.equal(await page.evaluate(() => window.__fsCalls), 1, '全屏 button invokes requestFullscreen');
  await page.locator('.modal.pf-video-modal [data-video-fs]').click();
  await page.locator('.toast-region .toast').getByText(/影院大图模式/).waitFor({ state: 'visible' });

  // Seek lightbox video to 2.1s, close modal, verify inline video currentTime synced back!
  await page.evaluate(() => {
    const lbV = document.querySelector('.modal.pf-video-modal .pf-video-lightbox');
    lbV.pause();
    lbV.currentTime = 2.1;
  });
  await page.locator('.modal.pf-video-modal [data-close]').first().click();
  await page.waitForFunction(() => !document.querySelector('.modal.pf-video-modal'));
  const inlineAfterClose = await page.evaluate(() => {
    const v = document.querySelector('.pv-stage.is-video .pf-video');
    return { time: v.currentTime, paused: v.paused };
  });
  assert.ok(inlineAfterClose.time >= 1.9 && inlineAfterClose.time <= 2.4, `closing lightbox synced currentTime back (got ${inlineAfterClose.time})`);

  // Verify dblclick on inline .pf-video also opens cinema lightbox
  await page.locator('.pv-stage.is-video .pf-video').dblclick();
  await page.locator('.modal.pf-video-modal .pf-video-lightbox').waitFor({ state: 'visible' });
  await page.locator('.modal.pf-video-modal [data-close]').first().click();
  await page.waitForFunction(() => !document.querySelector('.modal.pf-video-modal'));

  // --- 3. Dark theme sidebar & active row checks ---
  await page.evaluate(() => {
    window.MH.panel.close();
    window.MH.setTheme('dark');
  });
  await page.locator('.sp-team.is-on .sp-team-btn').waitFor({ state: 'visible' });
  await page.locator('#sidebar .sb-row[aria-current="page"]').waitFor({ state: 'visible' });
  const sbDark = await inspectSidebarStyles('dark');
  assert.equal(sbDark.sbBeforeContent, 'none', 'Team sidebar has ZERO ::before gradient stripe (Dark)');
  assert.equal(sbDark.teamBeforeContent, 'none', 'Active team row has ZERO ::before vertical stick (Dark)');
  assert.equal(sbDark.teamBoxShadow, 'none', 'Active team row has ZERO outline box (Dark)');
  assert.equal(sbDark.rowBeforeContent, 'none', 'Active thread row has ZERO ::before vertical stick (Dark)');
  assert.equal(sbDark.rowBoxShadow, 'none', 'Active thread row has ZERO outline box in Dark theme (overrides shell.css:1449!)');
  assert.equal(sbDark.spCurBoxShadow, 'none', 'Collapsed .sp-cur has ZERO outline box (Dark)');
  assert.equal(sbDark.spCurBg, 'rgba(0, 0, 0, 0)', 'Collapsed .sp-cur is transparent (Dark)');

  assert.deepEqual(pageErrors, [], 'zero uncaught page errors across Light & Dark Wave 17 E2E');
});
