'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');

const root = path.resolve(__dirname, '..');
const web = path.join(root, 'v05');
const chrome = [
  process.env.MH_CHROME_PATH,
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find(p => p && fs.existsSync(p));

// Valid 160x100 PNG generated via canvas inside browser, or minimal 1x1 PNG buffer
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAGXRFWHRTb2Z0d2FyZQBBZG9iZSBJbWFnZVJlYWR5ccllPAAAABhJREFUeNpi+M/AQATg+E80YGCgHAAEGAA7pQER/n53aQAAAABJRU5ErkJggg==',
  'base64'
);

test('Image Annotator draws circles, drops numbered comment pins, blurs/crops, and replaces composer attachment with structured comments', {
  timeout: 45000,
  skip: !chrome && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const origin = 'http://127.0.0.1:4195';

  await page.route('**/*', async (route) => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname === '/api/files/a_0123456789abcdef') {
      return route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG });
    }
    if (url.pathname.startsWith('/api/')) {
      const k = url.pathname.slice(5);
      const map = {
        state: { engines: [{ id: 'codex', name: 'Codex', available: true, models: ['gpt-5'] }], settings: { defaultEngine: 'codex', defaultProject: root } },
        spaces: { spaces: [] },
        sessions: { sessions: [] },
        projects: { projects: [{ id: 'p1', path: root, label: '彗心工作台' }] },
        tasks: { tasks: [] }, teams: { teams: [] }, workflows: { workflows: [] }, schedules: { schedules: [] }, prompts: { prompts: [] },
      };
      return route.fulfill({ json: map[k] || {} });
    }
    const file = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return file.startsWith(web + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
  });

  await page.goto(origin + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.locator('.home-composer input[type="file"]').waitFor({ state: 'attached', timeout: 10000 });

  // Attach synthetic PNG via File input
  await page.locator('.home-composer input[type="file"]').setInputFiles({
    name: 'ui-bug.png',
    mimeType: 'image/png',
    buffer: TINY_PNG,
  });
  await page.locator('.cmp-file.is-image .cmp-image-edit').waitFor({ state: 'attached', timeout: 5000 });

  // Verify thumbnail preview button still preserves 56px width contract after entry transition
  await page.waitForFunction(() => {
    const el = document.querySelector('.cmp-image-preview');
    return !!el && Math.abs(el.getBoundingClientRect().width - 56) < 0.5;
  }, { timeout: 5000 });

  // Launch annotator from thumbnail edit badge
  await page.locator('.cmp-file.is-image').hover();
  await page.locator('.cmp-file.is-image .cmp-image-edit').click();
  await page.locator('.imga-canvas-draw').waitFor({ timeout: 5000 });

  const box = await page.locator('.imga-canvas-draw').boundingBox();
  // 1. Draw a freehand circle
  await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.3);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.55, box.y + box.height * 0.3);
  await page.mouse.move(box.x + box.width * 0.55, box.y + box.height * 0.65);
  await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.65);
  await page.mouse.up();
  assert.match(await page.locator('[data-imga-stat]').innerText(), /1 处标注/);

  // 2. Undo & Redo work cleanly
  await page.locator('[data-imga="undo"]').click();
  assert.doesNotMatch(await page.locator('[data-imga-stat]').innerText(), /1 处标注/);
  await page.locator('[data-imga="redo"]').click();
  assert.match(await page.locator('[data-imga-stat]').innerText(), /1 处标注/);

  // 3. Mosaic blur
  await page.locator('[data-imga-tool="mosaic"]').click();
  await page.mouse.move(box.x + box.width * 0.1, box.y + box.height * 0.1);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.25);
  await page.mouse.up();
  assert.match(await page.locator('[data-imga-stat]').innerText(), /1 处打码/);

  // 4. Add numbered comment pin #1
  await page.locator('[data-imga-tool="comment"]').click();
  await page.mouse.click(box.x + box.width * 0.6, box.y + box.height * 0.5);
  await page.locator('.imga-pin-input').waitFor({ timeout: 3000 });
  await page.locator('.imga-pin-input').fill('调整此处卡片间距');
  await page.locator('.imga-pin-input').press('Enter');
  assert.equal(await page.locator('.imga-pin-num').first().innerText(), '1');
  assert.equal(await page.locator('[data-imga-pin-count]').innerText(), '1');

  // 5. Crop & scale mode opens and scales cleanly
  await page.locator('[data-imga-tool="crop"]').click();
  await page.locator('.imga-crop-box').waitFor({ timeout: 3000 });
  await page.locator('[data-imga="crop-cancel"]').click();

  // 6. Save & replace back into composer
  await page.locator('.imga-prompt-input').fill('按红圈和评论修改');
  await page.locator('[data-imga="save"]').click();
  await page.locator('.imga-overlay').waitFor({ state: 'detached', timeout: 5000 });

  const composerText = await page.locator('.home-composer textarea').inputValue();
  assert.match(composerText, /按红圈和评论修改/);
  assert.match(composerText, /\[图片标注评论\]/);
  assert.match(composerText, /1\. 调整此处卡片间距（位置 /);
  assert.equal(await page.locator('.cmp-file.is-image').count(), 1, 'original image is replaced in-place');

  // 7. Chat message lightbox exposes high-contrast close controls (top-right X + bottom 关闭) and 圈注 / 添加评论
  await page.evaluate(() => {
    document.documentElement.classList.add('is-desktop');
    MH.actions['msg-image-preview']({
      dataset: { imageId: 'a_0123456789abcdef', imageName: 'chat-shot.png', imageMime: 'image/png', imageSrc: '/api/files/a_0123456789abcdef' },
    });
  });
  await page.locator('[data-msg-img-annotate]').waitFor({ timeout: 5000 });
  const lightboxClose = await page.evaluate(() => {
    const dlg = document.querySelector('.modal.message-image-modal');
    const topX = dlg.querySelector('[data-close]').getBoundingClientRect();
    const footClose = dlg.querySelector('[data-image-modal-close]').getBoundingClientRect();
    return { topX, footClose };
  });
  assert.ok(lightboxClose.topX.width >= 32 && lightboxClose.topX.top >= 40, 'top-right close X stays visible and clear of desktop titlebar');
  assert.ok(lightboxClose.footClose.width >= 48 && lightboxClose.footClose.height >= 28, 'bottom dock 关闭 button stays visible');
  await page.locator('.modal.message-image-modal [data-image-modal-close]').click();
  await page.locator('.modal.message-image-modal').waitFor({ state: 'detached', timeout: 5000 });

  // Reopen lightbox -> enter annotator -> verify desktop titlebar clearance & narrow split-pane visibility
  await page.evaluate(() => {
    MH.actions['msg-image-preview']({
      dataset: { imageId: 'a_0123456789abcdef', imageName: 'chat-shot.png', imageMime: 'image/png', imageSrc: '/api/files/a_0123456789abcdef' },
    });
  });
  await page.locator('[data-msg-img-annotate]').waitFor({ timeout: 5000 });
  await page.locator('[data-msg-img-annotate]').click();
  await page.locator('.imga-canvas-draw').waitFor({ timeout: 5000 });
  const annCloseBox = await page.locator('.imga-top-btn.is-close').boundingBox();
  assert.ok(annCloseBox && annCloseBox.x + annCloseBox.width <= 1440 - 146, 'annotator close button stays clear of Electron 146px window controls');
  await page.locator('.imga-prompt-input').fill('继续微调这张历史截图');
  await page.locator('[data-imga="save"]').click();
  await page.locator('.imga-overlay').waitFor({ state: 'detached', timeout: 5000 });
  assert.equal(await page.locator('.cmp-file.is-image').count(), 2, 'annotated chat image appended to active composer');
  assert.match(await page.locator('.home-composer textarea').inputValue(), /继续微调这张历史截图/);

  assert.deepEqual(errors, []);
});

test('Image Annotator rotates 90° left/right with exact pixel & pin transforms, Undo/Redo/Reset, R shortcuts, and desktop dark WCO sync', {
  timeout: 45000,
  skip: !chrome && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const origin = 'http://127.0.0.1:4196';

  await page.addInitScript(() => {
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
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname.startsWith('/api/')) {
      const k = url.pathname.slice(5);
      const map = {
        state: { engines: [{ id: 'codex', name: 'Codex', available: true, models: ['gpt-5'] }], settings: { defaultEngine: 'codex', defaultProject: root } },
        spaces: { spaces: [] },
        sessions: { sessions: [] },
        projects: { projects: [{ id: 'p1', path: root, label: '彗心工作台' }] },
        tasks: { tasks: [] }, teams: { teams: [] }, workflows: { workflows: [] }, schedules: { schedules: [] }, prompts: { prompts: [] },
      };
      return route.fulfill({ json: map[k] || {} });
    }
    const file = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return file.startsWith(web + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
  });

  await page.goto(origin + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.locator('.home-composer textarea').first().waitFor({ timeout: 10000 });

  // Ensure Light mode so desktop WCO starts light, then open annotator on a 120x240 portrait image with a red top-left marker
  const opened = await page.evaluate(async () => {
    document.documentElement.dataset.theme = 'light';
    const c = document.createElement('canvas');
    c.width = 120; c.height = 240;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 120, 240);
    // Bright red marker exclusively in top-left quadrant
    ctx.fillStyle = '#ff0000';
    ctx.fillRect(0, 0, 40, 40);
    const dataUrl = c.toDataURL('image/png');
    window.__savedPayload = null;
    MH.imageAnnotator.open({
      src: dataUrl,
      name: '475c489fce1a236d19ba2d11d021e676.jpg',
      saveLabel: '替换原图',
      onApply: (p) => { window.__savedPayload = p; },
    });
    return true;
  });
  assert.equal(opened, true);
  await page.locator('.imga-canvas-draw').waitFor({ timeout: 5000 });
  await page.waitForFunction(() => (window.__overlayCalls || []).some((x) => x && x.transient === true && x.color === '#111217'), { timeout: 5000 });

  // Verify desktop topbar height matches 44px WCO, close button aligns vertically with other topbar buttons & stays clear of WCO
  const topbarGeo = await page.evaluate(() => {
    const bar = document.querySelector('.imga-topbar').getBoundingClientRect();
    const rotBtn = document.querySelector('[data-imga="rotate-right"]').getBoundingClientRect();
    const dlBtn = document.querySelector('[data-imga="download"]').getBoundingClientRect();
    const closeBtn = document.querySelector('[data-imga="close"]').getBoundingClientRect();
    return {
      barHeight: Math.round(bar.height),
      closeRightGap: Math.round(window.innerWidth - closeBtn.right),
      dlMidY: dlBtn.top + dlBtn.height / 2,
      closeMidY: closeBtn.top + closeBtn.height / 2,
      rotMidY: rotBtn.top + rotBtn.height / 2,
      closeHeight: Math.round(closeBtn.height),
      dlHeight: Math.round(dlBtn.height),
    };
  });
  assert.equal(topbarGeo.barHeight, 44, 'desktop annotator topbar matches 44px Windows WCO height');
  assert.ok(topbarGeo.closeRightGap >= 146, 'close button stays clear of desktop window controls');
  assert.ok(Math.abs(topbarGeo.dlMidY - topbarGeo.closeMidY) <= 1, 'close button aligns vertically with sibling buttons');
  assert.ok(Math.abs(topbarGeo.dlMidY - topbarGeo.rotMidY) <= 1, 'rotate button aligns vertically with sibling buttons');
  assert.equal(topbarGeo.closeHeight, topbarGeo.dlHeight, 'close button has uniform height');

  // Initial dimensions: 120 x 240
  assert.equal(await page.locator('[data-imga-dim]').innerText(), '120 × 240');

  // Add a numbered comment pin near top-left (x≈0.2, y≈0.1)
  const initBox = await page.locator('.imga-canvas-draw').boundingBox();
  await page.locator('[data-imga-tool="comment"]').click();
  await page.mouse.click(initBox.x + initBox.width * 0.2, initBox.y + initBox.height * 0.1);
  await page.locator('.imga-pin-input').waitFor({ timeout: 3000 });
  await page.locator('.imga-pin-input').fill('左上角标注');
  await page.locator('.imga-pin-input').press('Enter');

  // Click rotate-right (CW 90°): 120x240 -> 240x120; red top-left marker moves to top-right; pin moves to (x≈0.9, y≈0.2)
  await page.locator('[data-imga="rotate-right"]').click();
  assert.equal(await page.locator('[data-imga-dim]').innerText(), '240 × 120');
  assert.match(await page.locator('[data-imga-stat]').innerText(), /已旋转 90°/);
  const afterCw90 = await page.evaluate(() => {
    const c = document.querySelector('.imga-canvas-base');
    const ctx = c.getContext('2d');
    const topRight = [...ctx.getImageData(c.width - 10, 10, 1, 1).data];
    const topLeft = [...ctx.getImageData(10, 10, 1, 1).data];
    const pin = document.querySelector('.imga-pin');
    return { topRight, topLeft, pinLeft: parseFloat(pin.style.left), pinTop: parseFloat(pin.style.top) };
  });
  assert.ok(afterCw90.topRight[0] > 230 && afterCw90.topRight[1] < 25, 'red marker rotated clockwise to top-right');
  assert.ok(afterCw90.topLeft[0] > 230 && afterCw90.topLeft[1] > 230, 'old top-left is now white');
  assert.ok(Math.abs(afterCw90.pinLeft - 90) < 4 && Math.abs(afterCw90.pinTop - 20) < 4, 'comment pin rotated clockwise accurately');

  // Press R shortcut -> 180° (120 x 240), reset button MUST remain enabled even though WxH equals original!
  await page.keyboard.press('r');
  assert.equal(await page.locator('[data-imga-dim]').innerText(), '120 × 240');
  assert.match(await page.locator('[data-imga-stat]').innerText(), /已旋转 180°/);
  assert.equal(await page.locator('[data-imga="reset"]').isDisabled(), false);

  // Press Shift+R -> CCW back to 90° (240 x 120)
  await page.keyboard.press('Shift+R');
  assert.equal(await page.locator('[data-imga-dim]').innerText(), '240 × 120');
  assert.match(await page.locator('[data-imga-stat]').innerText(), /已旋转 90°/);

  // Undo -> back to 180°, Redo -> back to 90°
  await page.locator('[data-imga="undo"]').click();
  assert.equal(await page.locator('[data-imga-dim]').innerText(), '120 × 240');
  await page.locator('[data-imga="redo"]').click();
  assert.equal(await page.locator('[data-imga-dim]').innerText(), '240 × 120');

  // Save rotated image -> closes annotator, exports 240x120 file, and restores Light desktop WCO!
  await page.locator('[data-imga="save"]').click();
  await page.locator('.imga-overlay').waitFor({ state: 'detached', timeout: 5000 });
  await page.waitForFunction(() => {
    const calls = window.__overlayCalls || [];
    const last = calls[calls.length - 1];
    return last && last.transient !== true && last.dark === false;
  }, { timeout: 5000 });

  const exportedDims = await page.evaluate(async () => {
    const f = window.__savedPayload && window.__savedPayload.file;
    if (!f) return null;
    const bmp = await createImageBitmap(f);
    const dims = { w: bmp.width, h: bmp.height };
    bmp.close();
    return dims;
  });
  assert.deepEqual(exportedDims, { w: 240, h: 120 }, 'exported file preserves rotated 240x120 dimensions');
  assert.deepEqual(errors, []);
});
