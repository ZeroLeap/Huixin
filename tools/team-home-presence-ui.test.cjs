'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');

const chrome = process.env.HUIXIN_CHROME_PATH || process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const origin = 'http://huixin.invalid';
const web = path.resolve(__dirname, '../v05');

test('team home keeps its recipient visible and preserves member controls on repeated updates', {
  timeout: 45000, skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async t => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 690 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const engine = { id: 'codex', found: true, enabled: true, protocol: 'codex', capabilities: { executionModes: ['project'] } };
  const project = { id: 'p', path: 'C:/synthetic/test', label: 'W'.repeat(80) };
  const space = { id: 'team', name: 'W'.repeat(24), mode: 'free', folders: [project.path],
    members: Array.from({ length: 4 }, (_, i) => ({ id: 'm' + i, name: 'W'.repeat(23) + i, engine: 'codex', model: 'synthetic' })) };
  const replies = {
    capabilities: { spaces: { supported: true } }, spaces: { spaces: [space] },
    state: { sessions: {}, spaces: { team: space }, tasks: {}, workflows: {}, ui: {},
      settings: {}, projects: { p: project }, connections: { codex: engine } },
    sessions: { sessions: [] }, connections: { connections: [engine] },
    projects: { projects: [project] }, tasks: { tasks: [] }, workflows: { workflows: [] },
  };
  await page.route('**/*', route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname.startsWith('/api/')) return route.fulfill({ json: replies[url.pathname.slice(5)] || {} });
    const file = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return file.startsWith(web + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
  });
  await page.addInitScript(() => localStorage.setItem('mh-v05-prefs', JSON.stringify({ space: 'team' })));
  await page.goto(origin + '/#/home');
  const input = page.locator('.home-composer textarea').first();
  const draft = 'Draft line\n'.repeat(20);
  await input.fill(draft);
  await page.locator('.home .wsp-face-all.is-active').waitFor();
  const readLayout = () => page.evaluate(() => {
    const q = key => document.querySelector('.home ' + key);
    const home = document.querySelector('.home');
    const lastCard = q('.ht-card.is-add').getBoundingClientRect();
    const faces = q('.wsp-faces').getBoundingClientRect();
    const target = q('.wsp-face.is-active').getBoundingClientRect();
    const center = q('.home-center').getBoundingClientRect();
    const edge = home.getBoundingClientRect();
    const grid = q('.home-team').getBoundingClientRect();
    return {
      clipped: home.scrollWidth > home.clientWidth || q('.home-center').scrollWidth > q('.home-center').clientWidth,
      gap: q('.ws-presence').getBoundingClientRect().top - lastCard.bottom,
      visible: target.left >= faces.left - 1 && target.right <= faces.right + 1,
      inset: Math.min(grid.left - edge.left, edge.right - grid.right),
      balanced: Math.abs((center.left - edge.left) - (edge.right - center.right)) < 2,
    };
  });
  const narrow = await readLayout();
  assert.equal(narrow.clipped, false, 'long project labels must wrap within the column');
  assert.ok(narrow.inset >= 12 && narrow.balanced, 'keep the member grid inset from both edges');
  assert.ok(narrow.gap >= 10, 'the last card row must clear the presence bar');
  assert.equal(narrow.visible, true, 'the default broadcast recipient must be visible');
  // Exercise the non-urgent update that arrives while the user is already composing.
  const revealedWhileTyping = await page.evaluate(async () => {
    const bar = document.querySelector('.home [data-presence]');
    bar.hidden = true;
    window.MH.setComposing(true);
    try {
      window.MH.teamMode.sync(false);
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return window.MH.typingActive() && !bar.hidden && bar.clientHeight > 0;
    } finally { window.MH.clearTyping(); }
  });
  assert.equal(revealedWhileTyping, true, 'a hidden presence bar must appear before composition ends');
  const stable = await page.evaluate(async () => {
    const faces = document.querySelector('.home .wsp-faces');
    const card = document.querySelector('.home .ht-card');
    faces.scrollLeft = 64;
    const offset = faces.scrollLeft;
    window.MH.emit('sessions');
    window.MH.teamMode.sync(true);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return offset > 0 && faces.isConnected && card.isConnected && offset === faces.scrollLeft;
  });
  assert.equal(stable, true, 'identical updates must not replace buttons or reset horizontal scroll');
  await page.locator('.ht-card[data-id="m0"]').click();
  await page.locator('.home .wsp-face.is-active[data-id="m0"]').waitFor();
  assert.equal((await readLayout()).visible, true, 'a new selection outside the scrolled area must come into view');
  assert.equal(await input.inputValue(), draft);
  await page.setViewportSize({ width: 1280, height: 760 });
  assert.equal((await readLayout()).clipped, false, 'long team names must wrap on wide screens');
  await page.locator('.home .wsp-face-all').click();
  await page.locator('.home .wsp-face-all.is-active').waitFor();
  await page.setViewportSize({ width: 320, height: 640 });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const resized = await readLayout();
  assert.equal(resized.visible, true, 'shrinking the viewport must not hide the selected recipient');
  assert.equal(resized.clipped, false, 'the team note must stay within its column');
  assert.deepEqual(errors, []);
});
