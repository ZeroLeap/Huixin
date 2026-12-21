'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');

const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const root = path.resolve(__dirname, '../v05');
const origin = 'http://127.0.0.1:48475';

async function fixture(browser, fallback) {
  const page = await browser.newPage({ viewport: { width: 1380, height: 880 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  if (fallback) await page.addInitScript(() => {
    const supports = CSS.supports.bind(CSS);
    CSS.supports = (...args) => args[0] !== 'field-sizing' && supports(...args);
  });
  const engine = { id: 'codex', enabled: true, found: true, protocol: 'codex', capabilities: { executionModes: ['project'] } };
  const members = ['编辑', '审查员'].map((name, i) => ({ id: 'm' + i, name, engine: engine.id, model: 'mock' }));
  const space = { id: 'team', name: '测试组', mode: 'free', folders: ['C:/synthetic/group'], members };
  const session = { id: 'g', spaceId: space.id, project: space.folders[0], engine: engine.id, title: '输入测试', busy: false,
    rev: 1, memberId: 'm0', groupTargetMode: 'single', messages: [{ role: 'user', id: 'u', text: '历史消息' }] };
  const replies = { health: {}, capabilities: { spaces: { supported: true } }, spaces: { spaces: [space] },
    state: { sessions: { g: session }, spaces: { team: space }, tasks: {}, workflows: {}, settings: {}, projects: {}, ui: {}, connections: { codex: engine } },
    sessions: { sessions: [session] }, 'sessions/g': session, connections: { connections: [engine] }, tasks: { tasks: [] }, workflows: { workflows: [] } };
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
  const input = page.locator('.th-composer textarea.cmp-input').first();
  await input.focus();
  await page.evaluate(() => document.fonts.ready);
  return { page, input, errors };
}

test('typing, composing and scrolling a large command draft preserve the prefix and avoid JS height measurements on modern Chrome',
  { timeout: 60000, skip: !fs.existsSync(chrome) && 'Chrome unavailable' }, async t => {
    const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
    t.after(() => browser.close());
    for (const fallback of [false, true]) {
      const { page, input, errors } = await fixture(browser, fallback);
      const initial = await input.evaluate(node => {
        node.reads = 0;
        const get = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight').get;
        Object.defineProperty(node, 'scrollHeight', { get() { this.reads++; return get.call(this); } });
        return node.clientHeight;
      });
      const draft = '/swarm 处理这些内容\n' + '报告中的一行 https://example.invalid/abc\n'.repeat(120);
      await input.fill(draft);
      const mark = page.locator('.th-composer .cmp-slash-mark');
      await mark.waitFor({ state: 'attached' });
      await mark.evaluate(node => node.dataset.original = 'true');
      const cdp = await page.context().newCDPSession(page);
      for (const text of ['z', 'zh', 'zhong']) {
        await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
      }
      await cdp.send('Input.insertText', { text: '中' });
      for (const text of '文输入') await page.keyboard.insertText(text);
      assert.equal(await input.inputValue(), draft + '中文输入');
      assert.equal(await mark.getAttribute('data-original'), 'true');
      await input.evaluate(async node => {
        node.scrollTop = 400;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      const result = await input.evaluate(node => ({ height: node.clientHeight, reads: node.reads, scroll: node.scrollTop,
        native: getComputedStyle(node).fieldSizing === 'content', top: node.getBoundingClientRect().top }));
      t.diagnostic(JSON.stringify(result));
      assert.equal(result.native, !fallback);
      assert.ok(result.height > initial && result.height <= Math.ceil(880 * 0.32));
      assert.ok(result.scroll > 100);
      assert.ok((await mark.boundingBox()).y < result.top - 50, 'highlight must scroll away with the command');
      if (fallback) assert.ok(result.reads > 0);
      else assert.equal(result.reads, 0, 'typing must not synchronously measure the textarea');
      await input.fill('继续');
      await page.waitForFunction(height => document.querySelector('.th-composer textarea.cmp-input').clientHeight === height, initial);
      await page.keyboard.insertText('＠');
      await page.locator('.cmp-menu:not(.is-leaving)').getByText('审查员', { exact: true }).click();
      assert.equal((await input.inputValue()).trimEnd(), '继续@审查员');
      assert.deepEqual(errors, []);
      await page.close();
    }
  });

test('a long team draft measures the active @ paragraph, keeps its menu aligned and preserves the surrounding text',
  { timeout: 60000, skip: !fs.existsSync(chrome) && 'Chrome unavailable' }, async t => {
    const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
    t.after(() => browser.close());
    const { page, input, errors } = await fixture(browser, false);
    const lines = '较长的普通段落，自动换行不会影响后面的段落。'.repeat(6) + '\n\n';
    await page.evaluate(() => {
      window.probedLengths = [];
      const measure = Range.prototype.getBoundingClientRect;
      Range.prototype.getBoundingClientRect = function () {
        const mirror = this.startContainer.parentElement;
        if (mirror?.style.visibility === 'hidden' && mirror.getAttribute('aria-hidden') === 'true') {
          window.probedLengths.push(mirror.textContent.length);
        }
        return measure.call(this);
      };
    });
    for (const end of [false, true]) {
      const before = (end ? lines.repeat(60) : '') + '请';
      const after = ' 复核\n' + (end ? '' : lines.repeat(60));
      await input.fill(before + after);
      await input.evaluate((el, pos) => {
        el.setSelectionRange(pos, pos);
        el.scrollTop = pos > 1 ? el.scrollHeight : 0;
      }, before.length);
      for (const key of '＠审查') await page.keyboard.insertText(key);
      const menu = page.locator('.cmp-menu:not(.is-leaving)');
      const member = menu.getByText('审查员', { exact: true });
      await member.waitFor();
      await menu.locator('.cmp-files-loading').waitFor({ state: 'detached' });
      const offset = await input.evaluate((el, end) => {
        const line = parseFloat(getComputedStyle(el).lineHeight);
        const y = el.getBoundingClientRect().top + (end ? el.scrollHeight - line * 2 : 0) - el.scrollTop;
        return y - document.querySelector('.cmp-menu:not(.is-leaving)').getBoundingClientRect().bottom;
      }, end);
      assert.ok(Math.abs(offset - 6) < 4, 'menu follows the input line including terminal newlines, gap=' + offset);
      await member.click();
      assert.ok(await input.inputValue() === before + '@审查员 ' + after);
    }
    const sizes = await page.evaluate(() => window.probedLengths);
    t.diagnostic(JSON.stringify({ measurements: sizes.length, maxMeasured: Math.max(...sizes) }));
    assert.ok(sizes.length > 0 && Math.max(...sizes) < 32, 'each caret range should only measure its own short paragraph');
    assert.deepEqual(errors, []);
  });
