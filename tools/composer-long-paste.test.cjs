'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');
const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const web = path.resolve(__dirname, '../v05');
const origin = 'http://127.0.0.1:48493';

test('long paste previews Markdown and TXT, restores editable text and submits the full draft once',
  { skip: !fs.existsSync(chrome) && 'Chrome unavailable', timeout: 35000 }, async t => {
    const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 450, height: 850 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
    page.setDefaultTimeout(6000);
    const errors = [], posts = [];
    page.on('pageerror', err => errors.push(err.message));
    const engine = { id: 'codex', enabled: true, found: true, protocol: 'codex', capabilities: { executionModes: ['project'] } };
    const session = { id: 's', title: '粘贴测试', engine: engine.id, project: 'C:/synthetic/test', rev: 1, messages: [] };
    const responses = { state: { sessions: { s: session }, tasks: {}, workflows: {}, settings: {}, projects: {}, ui: {}, connections: { codex: engine } },
      'sessions/s': session, sessions: { sessions: [session] }, connections: { connections: [engine] }, tasks: { tasks: [] }, workflows: { workflows: [] } };
    await page.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url());
      if (url.origin !== origin) return route.abort();
      if (!url.pathname.startsWith('/api/')) {
        const asset = path.resolve(web, url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
        return asset.startsWith(web + path.sep) && fs.existsSync(asset) ? route.fulfill({ path: asset }) : route.abort();
      }
      if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
      if (req.method() === 'POST' && url.pathname.endsWith('/tasks')) {
        posts.push(req.postDataJSON().text);
        return route.fulfill({ json: { task: { id: 't', sessionId: session.id, status: 'queued' } } });
      }
      return route.fulfill({ json: responses[url.pathname.slice(5)] || {} });
    });
    await page.goto(origin + '/#/task/s');
    const input = page.locator('.th-composer textarea').first(), card = page.locator('.cmp-paste');
    const paste = value => input.evaluate((el, text) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', text);
      return !el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    }, value);
    await input.fill('');
    assert.equal(await paste('短文字'), false);
    const md = '# <b>标题</b>\n' + '- 一项\n'.repeat(14);
    assert.equal(await paste(md), true);
    assert.match(await card.textContent(), /<b>标题<\/b>Markdown/);
    assert.equal(await input.inputValue(), '');
    await card.locator('.cmp-paste-open').click();
    assert.equal(await input.inputValue(), md);
    await input.fill('保留原文');
    assert.equal(await paste(md), false);
    await input.fill('');
    assert.equal(await paste(md), true);
    await input.fill('独立说明');
    await card.locator('[data-cmp=paste-remove]').click();
    assert.equal(await input.inputValue(), '独立说明');
    await input.fill('');
    const txt = '这是很长的纯文本'.repeat(240);
    assert.equal(await paste(txt), true);
    assert.match(await card.textContent(), /TXT/);
    assert.ok(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    const saved = page.waitForRequest(r => r.method() === 'PATCH' && r.url().includes('/sessions/s') && r.postDataJSON()?.draft?.endsWith('总结全文'));
    await input.fill('总结全文');
    assert.equal((await saved).postDataJSON().draft, txt + '\n\n总结全文');
    const sent = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/tasks'));
    await input.press('Enter');
    await sent;
    assert.deepEqual(posts, [txt + '\n\n总结全文']);
    assert.deepEqual(errors, []);
  });
