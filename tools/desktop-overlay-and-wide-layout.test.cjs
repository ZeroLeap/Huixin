'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');

const webRoot = path.resolve(__dirname, '../v05');
const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

function parseRgba(str) {
  const m = /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)$/i.exec(String(str || '').trim());
  if (!m) return null;
  return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
}
function hexToRgb(hex) {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || '').trim());
  return m ? { r: parseInt(m[1], 16), g: parseInt(m[2], 16), b: parseInt(m[3], 16) } : null;
}
function blendHex(baseRgb, fgRgba) {
  const a = fgRgba.a;
  return {
    r: Math.round(fgRgba.r * a + baseRgb.r * (1 - a)),
    g: Math.round(fgRgba.g * a + baseRgb.g * (1 - a)),
    b: Math.round(fgRgba.b * a + baseRgb.b * (1 - a)),
  };
}
function assertColorNear(actualHex, expectedRgb, label) {
  const act = hexToRgb(actualHex);
  assert.ok(act, `${label}: expected valid hex, got ${actualHex}`);
  assert.ok(
    Math.abs(act.r - expectedRgb.r) <= 1 && Math.abs(act.g - expectedRgb.g) <= 1 && Math.abs(act.b - expectedRgb.b) <= 1,
    `${label}: got ${actualHex} (${act.r},${act.g},${act.b}) expected ~(${expectedRgb.r},${expectedRgb.g},${expectedRgb.b})`
  );
}

test('Real Chrome: desktop WCO matches Command Palette, regular modals, lightboxes & stacked modals; standalone pages stay centered at 1920px', {
  timeout: 45000,
  skip: !fs.existsSync(chrome) && 'Set MH_CHROME_PATH to Chrome',
}, async (t) => {
  const origin = 'http://127.0.0.1:4197';
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());

  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.addInitScript(() => {
    localStorage.setItem('mh_sidebar_hidden', '1');
    localStorage.setItem('mh_theme', 'light');
    window.__overlayCalls = [];
    window.mhDesktop = {
      platform: 'win32',
      setOverlay(payload) { window.__overlayCalls.push(JSON.parse(JSON.stringify(payload))); },
      setDark(d) { window.__overlayCalls.push({ dark: !!d }); },
      cmd() {},
      ready() {},
      setTrayStatus() {},
      onState() { return () => {}; },
      onAction() { return () => {}; },
      onPrefs() { return () => {}; },
      onClosePrompt() { return () => {}; },
    };
  });

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname.startsWith('/api/')) {
      const k = url.pathname.slice(5);
      const now = new Date().toISOString();
      const map = {
        health: { ok: true, noModelCalls: false },
        capabilities: { spaces: { supported: true }, autoCompactTokens: { supported: true, engines: ['codex', 'antigravity'], ratioSupported: true } },
        state: {
          sessions: {},
          spaces: {},
          settings: { defaultEngine: 'antigravity', defaultProject: 'C:/synthetic' },
          projects: { p1: { id: 'p1', path: 'C:/synthetic', label: '彗心项目' } },
          tasks: {},
          workflows: {},
          connections: { antigravity: { id: 'antigravity', name: 'Antigravity', enabled: true, found: true, protocol: 'acp' } },
        },
        sessions: { sessions: [] },
        spaces: { spaces: [] },
        projects: { projects: [{ id: 'p1', path: 'C:/synthetic', label: '彗心项目' }] },
        connections: { connections: [{ id: 'antigravity', name: 'Antigravity', enabled: true, found: true, protocol: 'acp' }] },
        harnesses: { harnesses: [] },
        tasks: { tasks: [] },
        workflows: { workflows: [] },
        teams: { teams: [] },
        schedules: { schedules: [] },
        prompts: { prompts: [] },
        trash: { items: [] },
        'ssh/hosts': { hosts: [] },
        'resource-profiles': { roles: [], prompts: [] },
        'custom-plugins': { plugins: [] },
        'custom-apps': { apps: [] },
        'usage/summary': {
          generatedAt: now,
          totals: { inputTokens: 1200000, outputTokens: 25000, cachedInputTokens: 1100000, cacheWriteInputTokens: 0, totalTokens: 1225000, turns: 12 },
          byEngine: [],
          byModel: [],
          daily: [],
          requests: [
            { id: 'r1', ts: now, engine: 'antigravity', model: 'gemini-4-neon', effort: 'xhigh', source: '原生账户', status: 'completed', totalTokens: 506700, inputTokens: 506200, cachedReadTokens: 504000, outputTokens: 521, firstTokenMs: 1200, durationMs: 4200, speedTps: 113.4 },
          ],
        },
      };
      return route.fulfill({ json: map[k] || {} });
    }
    const file = path.resolve(webRoot, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return file.startsWith(webRoot + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()
      ? route.fulfill({ path: file })
      : route.fulfill({ status: 404 });
  });

  // 1. Verify wide-screen symmetrical centering across all standalone pages at 1920x1080
  await page.goto(origin + '/#/usage', { waitUntil: 'domcontentloaded' });
  await page.locator('.us-page').waitFor({ timeout: 8000 });

  const pagesToCheck = [
    { hash: '#/usage', sel: '.us-page', hostSel: '#stage' },
    { hash: '#/integrations', sel: '.plg-page', hostSel: '#stage' },
    { hash: '#/trash', sel: '.trash-page', hostSel: '#stage' },
    { hash: '#/schedules', sel: '.lib-root .page-wrap', hostSel: '#stage' },
    { hash: '#/prompts', sel: '.lib-root .page-wrap', hostSel: '#stage' },
    { hash: '#/teams', sel: '.tm-page', hostSel: '#stage' },
    { hash: '#/ssh', sel: '.ssh-page', hostSel: '#stage' },
    { hash: '#/settings', sel: '.st-shell .st-main > .page-wrap.st-page', hostSel: '.st-main' },
  ];

  for (const item of pagesToCheck) {
    await page.evaluate((h) => { location.hash = h; }, item.hash);
    await page.locator(item.sel).first().waitFor({ timeout: 6000 });
    const geo = await page.evaluate(({ sel, hostSel }) => {
      const el = document.querySelector(sel);
      const host = document.querySelector(hostSel);
      const r = el.getBoundingClientRect();
      const hr = host.getBoundingClientRect();
      return {
        leftGap: Math.round(r.left - hr.left),
        rightGap: Math.round(hr.right - r.right),
        width: Math.round(r.width),
        hostWidth: Math.round(hr.width),
      };
    }, item);
    assert.ok(geo.leftGap >= 40, `${item.hash} should have real left margin on 1920px viewport (got ${JSON.stringify(geo)})`);
    assert.ok(Math.abs(geo.leftGap - geo.rightGap) <= 2, `${item.hash} must be symmetrically centered (got ${JSON.stringify(geo)})`);
  }

  // Optional screenshot capture when MH_SHOT_DIR is set
  const shotDir = process.env.MH_SHOT_DIR || '';
  if (shotDir) {
    await page.evaluate(() => { location.hash = '#/usage'; });
    await page.locator('.us-page').waitFor({ timeout: 6000 });
    await page.screenshot({ path: path.join(shotDir, 'usage-1920-centered.png') });
  }

  // 2. Verify desktop WCO overlay color sync on Light & Dark modes across Command Palette, regular MH.modal, lightbox, and stacked modals
  for (const theme of ['light', 'dark']) {
    await page.evaluate((th) => {
      document.documentElement.dataset.theme = th;
      window.__overlayCalls.length = 0;
    }, theme);
    await page.waitForTimeout(80);
    const chromeBg = parseRgba(await page.evaluate(() => getComputedStyle(document.getElementById('chrome')).backgroundColor));
    assert.ok(chromeBg, `chromeBg readable in ${theme}`);

    // 2a. Command Palette (Ctrl+K)
    await page.evaluate(() => { window.__overlayCalls.length = 0; window.MH.palette.open(); });
    await page.locator('.pal-backdrop').waitFor({ timeout: 4000 });
    await page.waitForFunction(() => (window.__overlayCalls || []).some((c) => c && c.transient === true), { timeout: 4000 });
    const palBg = parseRgba(await page.evaluate(() => getComputedStyle(document.querySelector('.pal-backdrop')).backgroundColor));
    const palCall = await page.evaluate(() => window.__overlayCalls.at(-1));
    assert.equal(palCall.transient, true, `palette transient overlay in ${theme}`);
    assertColorNear(palCall.color, blendHex(chromeBg, palBg), `palette overlay color (${theme})`);
    assert.equal(palCall.symbolColor, theme === 'dark' ? '#e4e4e8' : '#1c1d20', `palette symbol contrast (${theme})`);

    if (shotDir && theme === 'light') {
      // Paint a visual WCO simulator at top-right using the exact setOverlay payload so we can inspect seamlessness
      await page.evaluate((ov) => {
        let sim = document.getElementById('__wco_sim');
        if (!sim) {
          sim = document.createElement('div');
          sim.id = '__wco_sim';
          sim.style.cssText = 'position:fixed;top:0;right:0;width:138px;z-index:99999;display:grid;grid-template-columns:repeat(3,1fr);place-items:center;font:13px/1 system-ui;pointer-events:none;';
          sim.innerHTML = '<span>─</span><span>☐</span><span>✕</span>';
          document.body.appendChild(sim);
        }
        sim.style.height = ov.height + 'px';
        sim.style.background = ov.color;
        sim.style.color = ov.symbolColor;
      }, palCall);
      await page.screenshot({ path: path.join(shotDir, 'palette-wco-matched.png') });
      await page.evaluate(() => { const s = document.getElementById('__wco_sim'); if (s) s.remove(); });
    }

    await page.evaluate(() => { window.__overlayCalls.length = 0; window.MH.palette.close(); });
    await page.waitForFunction(() => (window.__overlayCalls || []).some((c) => c && c.transient !== true), { timeout: 4000 });
    const afterPal = await page.evaluate(() => window.__overlayCalls.at(-1));
    assertColorNear(afterPal.color, chromeBg, `restored chrome after palette close (${theme})`);

    // 2b. Regular MH.modal + stacked second MH.modal
    await page.evaluate(() => {
      window.__overlayCalls.length = 0;
      window.__close1 = window.MH.modal({ title: '测试弹窗 1', body: '<p>正文</p>' });
    });
    await page.locator('.modal').first().waitFor({ timeout: 4000 });
    await page.waitForFunction(() => (window.__overlayCalls || []).some((c) => c && c.transient === true), { timeout: 4000 });
    const modal1Bg = parseRgba(await page.evaluate(() => getComputedStyle(document.querySelector('.backdrop')).backgroundColor));
    const modal1Call = await page.evaluate(() => window.__overlayCalls.at(-1));
    const expected1 = blendHex(chromeBg, modal1Bg);
    assertColorNear(modal1Call.color, expected1, `regular modal overlay color (${theme})`);

    // Stack a second modal on top
    await page.evaluate(() => {
      window.__overlayCalls.length = 0;
      window.__close2 = window.MH.modal({ title: '测试弹窗 2', body: '<p>确认</p>' });
    });
    await page.waitForFunction(() => (window.__overlayCalls || []).some((c) => c && c.transient === true), { timeout: 4000 });
    const modal2Call = await page.evaluate(() => window.__overlayCalls.at(-1));
    assertColorNear(modal2Call.color, blendHex(expected1, modal1Bg), `stacked modal overlay color (${theme})`);

    // Close top modal -> reverts cleanly to modal 1 color; close modal 1 -> restores chrome color
    await page.evaluate(() => { window.__overlayCalls.length = 0; window.__close2(); });
    await page.waitForFunction(() => (window.__overlayCalls || []).some((c) => c && c.transient === true), { timeout: 4000 });
    assertColorNear((await page.evaluate(() => window.__overlayCalls.at(-1))).color, expected1, `reverted to modal 1 (${theme})`);

    await page.evaluate(() => { window.__overlayCalls.length = 0; window.__close1(); });
    await page.waitForFunction(() => (window.__overlayCalls || []).some((c) => c && c.transient !== true), { timeout: 4000 });
    assertColorNear((await page.evaluate(() => window.__overlayCalls.at(-1))).color, chromeBg, `restored chrome after modal 1 (${theme})`);

    // 2c. Dark image lightbox uses exact composited rgba(8,9,13,0.78) over chrome (no over-dark mismatch box in Light mode!)
    await page.evaluate(() => {
      window.__overlayCalls.length = 0;
      window.__closeLb = window.MH.modal({ title: '图片预览', className: 'cmp-image-modal', body: '<div>img</div>' });
    });
    await page.locator('.cmp-image-modal').waitFor({ timeout: 4000 });
    await page.waitForFunction(() => (window.__overlayCalls || []).some((c) => c && c.transient === true), { timeout: 4000 });
    const lbBg = parseRgba(await page.evaluate(() => getComputedStyle(document.querySelector('.backdrop')).backgroundColor));
    const lbCall = await page.evaluate(() => window.__overlayCalls.at(-1));
    assertColorNear(lbCall.color, blendHex(chromeBg, lbBg), `lightbox overlay color (${theme})`);
    assert.equal(lbCall.symbolColor, '#e4e4e8', `lightbox dark scrim uses light caption symbols (${theme})`);
    await page.evaluate(() => { window.__closeLb(); });
    await page.waitForTimeout(40);
  }

  assert.deepEqual(errors, []);
});
