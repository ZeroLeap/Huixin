'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');

const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const web = path.resolve(__dirname, '../v05');
const origin = 'http://mh.invalid';

async function openGroup(page) {
  const group = { id: 'g', spaceId: 's', project: 'C:/synthetic/demo', memberId: 'a', engine: 'codex',
    groupTargetMode: 'single', title: '示例创作', rev: 2, messages: [{ role: 'user', id: 'u', text: '检查教程' }] };
  const second = { ...group, id: 'second', title: '预览', messages: [] };
  const space = { id: 's', name: '团队', folders: [group.project], mode: 'free',
    members: ['a', 'b'].map(id => ({ id, name: id, model: 'synthetic', engine: 'codex' })) };
  const engine = { id: 'codex', found: true, enabled: true, protocol: 'codex', capabilities: { executionModes: ['project'] } };
  const replies = {
    capabilities: { spaces: { supported: true } }, spaces: { spaces: [space] },
    state: { sessions: { g: group, second }, spaces: { s: space }, tasks: {}, workflows: {}, ui: {}, settings: {},
      projects: {}, connections: { codex: engine } },
    'sessions/g': group, 'sessions/second': second, sessions: { sessions: [group, second] }, connections: { connections: [engine] },
    tasks: { tasks: [] }, workflows: { workflows: [] },
  };
  await page.route('**/*', route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname.startsWith('/api/')) return route.fulfill({ json: replies[url.pathname.slice(5)] || {} });
    const file = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return file.startsWith(web + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
  });
  await page.goto(origin + '/#/task/g', { timeout: 30000 });
  await page.locator('.th-composer textarea').first().fill('保留草稿');
  await page.locator('[data-action="th-panel"]').first().click();
  await page.locator('.panel-resizer').waitFor();
}

async function startDrag(page, selector) {
  const handle = page.locator(selector);
  await handle.hover();
  const box = await handle.boundingBox();
  const x = box.x + (selector === '.panel-resizer' ? box.width - 1 : box.width / 2);
  const y = box.y + box.height / 2;
  await handle.evaluate(el => el.addEventListener('gotpointercapture', e => { el.dataset.testPointer = String(e.pointerId); }, { once: true }));
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 32, y);
  await page.locator('.drag-shield').waitFor();
  const pointerId = Number(await handle.getAttribute('data-test-pointer'));
  assert.ok(pointerId > 0, 'the real mouse is captured by the divider');
  return { handle, pointerId, x, y };
}

async function assertUsable(page, errors) {
  assert.deepEqual(errors, []);
  assert.equal(await page.locator('.drag-shield, .is-col-resizing, .is-resizing, .is-dragging, .sb-dragging').count(), 0);
  const input = page.locator('.th-composer textarea').first();
  assert.equal(await input.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === el;
  }), true, 'the composer itself must receive clicks');
  await input.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' ok');
  assert.equal(await input.inputValue(), '保留草稿 ok');
  await page.locator('[data-cmp="target"]').click();
  await page.locator('.menu:not(.is-leaving)').getByText('b', { exact: true }).waitFor();
}

test('a group conversation stays interactive after changing windows or interrupting a divider drag', {
  timeout: 120000, skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async t => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  async function scenario(name, action) {
    await t.test(name, async sub => {
      const context = await browser.newContext({ viewport: { width: 1920, height: 1050 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
      sub.after(() => context.close());
      const page = await context.newPage(), errors = [];
      page.setDefaultTimeout(10000);
      page.on('pageerror', e => errors.push(e.message));
      await openGroup(page);
      await action(page, errors);
      await assertUsable(page, errors);
    });
  }
  await scenario('right-panel drag ends normally and ignores another pointer', async (page, errors) => {
    const width = () => page.locator('#panel-slot').evaluate(el => el.getBoundingClientRect().width);
    const before = await width();
    const { handle, pointerId } = await startDrag(page, '.panel-resizer');
    await handle.dispatchEvent('pointerup', { pointerId: pointerId + 1 });
    assert.equal(await page.locator('.drag-shield').count(), 1);
    await page.mouse.up();
    assert.deepEqual(errors, []);
    assert.ok(await width() > before);
  });
  await scenario('capture is lost before pointerup reaches the sidebar', async page => {
    const { handle, pointerId, x, y } = await startDrag(page, '.sb-resizer');
    await handle.evaluate((el, id) => el.releasePointerCapture(id), pointerId);
    await page.mouse.move(x - 42, y);
    assert.equal(await page.locator('.drag-shield').count(), 0);
    await page.mouse.up();
  });
  await scenario('an emulated page hide without a focus change still ends the drag', async page => {
    await startDrag(page, '.panel-resizer');
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      delete document.hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    assert.equal(await page.locator('.drag-shield').count(), 0);
    await page.mouse.up();
  });
  for (const selector of [null, '.panel-resizer', '.sb-resizer', '.split-div-col']) {
    await scenario('switch away and back ' + (selector ? 'while holding ' + selector : 'with a draft'), async page => {
      // Playwright normally emulates perpetual focus. Let the second page cause a real window blur.
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false });
      if (selector === '.split-div-col') {
        await page.evaluate(() => { MH.panel.close(); MH.split.openRight('#/task/second'); });
        await page.locator(selector).waitFor();
        // The child window owns focus, so the outer window alone would miss the blur.
        await page.frameLocator('#stage iframe').locator('.th-composer textarea').first().click();
        assert.equal(await page.evaluate(() => document.activeElement.tagName), 'IFRAME');
      }
      if (selector) await startDrag(page, selector);
      const other = await page.context().newPage();
      await other.bringToFront();
      await page.waitForFunction(() => !document.hasFocus(), null, { polling: 50 });
      await page.bringToFront();
      await page.waitForFunction(() => document.hasFocus());
      // Returning may never deliver the original mouse-up. The overlay must be gone already.
      assert.equal(await page.locator('.drag-shield').count(), 0);
      if (selector) await page.mouse.up();
    });
  }
});
