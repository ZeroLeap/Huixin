'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');

const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const options = { timeout: 30000, skip: !fs.existsSync(chrome) && 'Chrome unavailable' };
const root = path.resolve(__dirname, '../v05');
const origin = 'http://127.0.0.1:48475';
const body = '# 发送内容\n\n' + Array.from({ length: 55 }, (_, i) => (i + 1) + '. 这是一行用于折叠测试的正文').join('\n') + '\n\n**最后一行**';

async function fixture(t) {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1520, height: 960 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  // Observe the argument to writeText, without touching the host's clipboard.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { async writeText(value) { window.testCopy = value; } } });
  });
  const members = ['编辑', '审查员'].map((name, i) => ({ id: 'm' + i, name, engine: 'codex', model: 'mock' }));
  const space = { id: 'team', name: '测试组', mode: 'free', folders: ['C:/synthetic/group'], members };
  const engine = { id: 'codex', enabled: true, found: true, protocol: 'codex', capabilities: { executionModes: ['project'] } };
  const group = { id: 'g', spaceId: space.id, project: space.folders[0], engine: engine.id, title: '输入测试', busy: false,
    rev: 1, memberId: 'm0', groupTargetMode: 'single', messages: [{ role: 'user', id: 'u', text: body }] };
  const replies = { health: {}, capabilities: { spaces: { supported: true } }, spaces: { spaces: [space] },
    state: { sessions: { g: group }, spaces: { team: space }, tasks: {}, workflows: {}, settings: {}, projects: {}, ui: {}, connections: { codex: engine } },
    sessions: { sessions: [group] }, 'sessions/g': group, connections: { connections: [engine] }, tasks: { tasks: [] }, workflows: { workflows: [] } };
  await page.route('**/*', route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith('/api/')) {
      if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
      return route.fulfill({ json: replies[url.pathname.slice(5)] || {} });
    }
    const file = path.resolve(root, url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
    return file.startsWith(root + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
  });
  await page.goto(origin + '/#/task/g');
  await page.locator('.um[data-mid="u"]').waitFor();
  await page.evaluate(() => document.fonts.ready);
  return page;
}

test('multiline @ picker stays near the typed mention after asynchronous file suggestions and inserts the selected member', options, async t => {
  const page = await fixture(t);
  const input = page.locator('.th-composer textarea').first();
  const draft = '前面有几行文字，\n继续输入说明，\n保持当前光标，\n请联系这位成员';
  await input.fill(draft);
  await page.keyboard.insertText('@');
  assert.equal(await input.inputValue(), draft + '@');
  const menu = page.locator('.cmp-menu:not(.is-leaving)');
  const member = menu.getByText('审查员', { exact: true });
  await member.waitFor();
  await menu.locator('.cmp-files-loading').waitFor({ state: 'detached' });
  const caret = await input.evaluate(node => {
    const style = getComputedStyle(node);
    const lines = node.value.slice(0, node.selectionStart - 1).split('\n');
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.font = style.fontWeight + ' ' + style.fontSize + ' ' + style.fontFamily;
    const rect = node.getBoundingClientRect(), height = parseFloat(style.lineHeight);
    // Fixture lines all fit without wrapping, so no mirror of the implementation is needed.
    return { right: node.closest('.cmp-card').getBoundingClientRect().right,
      x: rect.left + parseFloat(style.paddingLeft) + ctx.measureText(lines.at(-1)).width,
      y: rect.top + parseFloat(style.paddingTop) + height * (lines.length - 1) - node.scrollTop, height };
  });
  const box = await menu.boundingBox();
  const gap = Math.max(caret.y - box.y - box.height, box.y - caret.y - caret.height);
  t.diagnostic(JSON.stringify({ caret, box, gap }));
  await member.click();
  assert.equal((await input.inputValue()).trimEnd(), draft + '@审查员');
  assert.ok(gap >= -1 && gap <= 18, 'menu should hug the current line without obscuring it');
  assert.ok(Math.abs(box.x - Math.min(caret.x, caret.right - box.width)) <= 18, 'menu should start near @ when room permits');
  assert.ok(box.x + box.width <= caret.right + 1, 'picker stays within the composer width');
});

test('the @ menu follows the current wrapped line when the textarea scrolls', options, async t => {
  const page = await fixture(t);
  const input = page.locator('.th-composer textarea').first();
  const draft = '自动换行测试'.repeat(195);
  const tail = '\n后续文字'.repeat(5);
  await input.fill(draft + tail);
  await input.evaluate((node, pos) => node.setSelectionRange(pos, pos), draft.length);
  await page.keyboard.insertText('@');
  const menu = page.locator('.cmp-menu:not(.is-leaving)');
  await menu.getByText('审查员', { exact: true }).waitFor();
  await menu.locator('.cmp-files-loading').waitFor({ state: 'detached' });
  // Use the five fixed lines *after* @ as a ruler regardless of font wrapping.
  const measure = offset => input.evaluate(async (node, offset) => {
    const line = parseFloat(getComputedStyle(node).lineHeight);
    node.scrollTop = node.scrollHeight - node.clientHeight - offset;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const box = document.querySelector('.cmp-menu:not(.is-leaving)').getBoundingClientRect();
    const top = node.getBoundingClientRect().top + node.scrollHeight - node.scrollTop - 6 * line;
    return { y: top, menuBottom: box.bottom, scroll: node.scrollTop };
  }, offset);
  const initial = await measure(0);
  const scrolled = await measure(45);
  t.diagnostic(JSON.stringify({ initial, scrolled }));
  assert.ok(scrolled.scroll > 0);
  for (const sample of [initial, scrolled]) assert.ok(Math.abs(sample.y - sample.menuBottom - 6) < 4);
  assert.ok(Math.abs(scrolled.menuBottom - initial.menuBottom - 45) < 2);
  await menu.getByText('审查员', { exact: true }).click();
  assert.equal(await input.inputValue(), draft + '@审查员 ' + tail);
});

test('long sent text folds initially, expands and folds again, and copies the complete Markdown source', options, async t => {
  const page = await fixture(t);
  const message = page.locator('.um[data-mid="u"]');
  const height = async () => (await message.boundingBox()).height;
  const before = await height();
  t.diagnostic('initial height ' + before);
  assert.ok(before < 390, 'long text should initially occupy only a few lines');
  const toggle = message.locator('.um-expand');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  await toggle.click();
  await page.waitForFunction(() => document.querySelector('.um[data-mid="u"]').offsetHeight > 900);
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  assert.ok((await message.innerText()).includes('最后一行'));
  await toggle.click();
  await page.waitForFunction(() => document.querySelector('.um[data-mid="u"]').offsetHeight < 390);
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  await message.locator('[data-action="th-copy"]').click();
  assert.equal(await page.evaluate(() => window.testCopy), body);
});
