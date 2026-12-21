'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');

const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const web = path.resolve(__dirname, '../v05');
const origin = 'http://127.0.0.1:48479';

// Exercise the real voice controller, but never request a microphone or contact an ASR service.
function fakeVoice() {
  window.tracks = [];
  Object.defineProperty(navigator, 'mediaDevices', { value: {
    async getUserMedia() {
      const track = { stopped: false, stop() { this.stopped = true; } };
      tracks.push(track);
      return { getTracks: () => [track] };
    }
  } });
  window.AudioContext = class {
    sampleRate = 16000;
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createGain() { return { ...this.createMediaStreamSource(), gain: {} }; }
    createScriptProcessor() { return this.createMediaStreamSource(); }
    async close() {}
  };
  window.WebSocket = class {
    static OPEN = 1;
    constructor() {
      const track = tracks.at(-1);
      queueMicrotask(() => {
        this.readyState = WebSocket.OPEN;
        // Keep the original callback to simulate an already queued result arriving after teardown.
        const receive = this.onmessage;
        track.say = text => receive({ data: JSON.stringify({ segment: 0, text }) });
        this.onopen();
      });
    }
    send(data) { if (data === 'Done') queueMicrotask(() => this.onmessage?.({ data: 'Done!' })); }
    close() { this.readyState = 3; }
  };
}

test('question dictation stays in its answer, excludes secrets and stops on navigation',
  { skip: !fs.existsSync(chrome) && 'Chrome unavailable', timeout: 45000 }, async t => {
    const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
    t.after(() => browser.close());
    const page = await browser.newPage({ reducedMotion: 'reduce', serviceWorkers: 'block' });
    page.setDefaultTimeout(8000);
    await page.addInitScript(fakeVoice);
    const errors = [], submissions = [];
    page.on('pageerror', error => errors.push(error.message));
    const codex = { id: 'codex', protocol: 'codex', enabled: true, found: true, capabilities: { executionModes: ['project'] } };
    const request = { id: 'ask', status: 'pending', isBlocking: true, questions: [
      { id: 'choice', question: '选择范围', isOther: true, options: [{ label: '全部' }] },
      { id: 'free', question: '补充说明' },
      { id: 'secret', question: '私密内容', isSecret: true }
    ] };
    const s = { id: 's', engine: 'codex', project: 'C:/synthetic', title: '语音测试', busy: true, rev: 1,
      messages: [{ id: 'u', role: 'user', text: '开始' },
        { id: 'a', role: 'agent', engine: 'codex', text: '请补充', status: 'streaming', userInputs: [request] }] };
    const replies = {
      state: { sessions: { s }, tasks: {}, workflows: {}, settings: {}, projects: {}, ui: {}, connections: { codex } },
      sessions: { sessions: [s] }, 'sessions/s': s, connections: { connections: [codex] },
      'voice/config': { ok: true, config: { enabled: true, provider: 'sherpa-paraformer', shortcut: 'Alt+V' },
        localStatus: { installed: true, running: true } }
    };
    await page.route('**/*', route => {
      const req = route.request(), url = new URL(req.url());
      if (url.origin !== origin) return route.abort();
      if (!url.pathname.startsWith('/api/')) {
        const file = path.resolve(web, url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
        return file.startsWith(web + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
      }
      if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
      if (req.method() === 'POST' && /^\/api\/sessions\/[^/]+\/(tasks|steer|user-inputs)\b/.test(url.pathname)) {
        submissions.push([url.pathname, req.postDataJSON()]);
        return route.fulfill({ status: 503, json: { error: '取消请求暂时失败' } });
      }
      if (req.method() === 'PATCH' && url.pathname === '/api/sessions/s') {
        return route.fulfill({ json: { compact: true, id: s.id, ...req.postDataJSON() } });
      }
      return route.fulfill({ json: replies[url.pathname.slice(5)] || {} });
    });
    await page.goto(origin + '/#/task/s', { timeout: 25000 });
    const draft = page.locator('.th-composer textarea').first();
    const card = page.locator('.th-uq-dock .uq-card');
    const mic = card.locator('.cmp-voice-btn:visible');
    const answer = card.locator('.uq-question.is-active .uq-free');
    await draft.fill('独立草稿');
    await card.getByText('全部', { exact: true }).click();
    await mic.click();
    await card.locator('.cmp-voice-btn.is-recording').waitFor();
    await page.evaluate(() => tracks[0].say('第七页'));
    assert.equal(await answer.inputValue(), '第七页');
    assert.equal(await card.locator('input:checked').count(), 0);
    await mic.click();
    await card.locator('.cmp-voice-btn[aria-pressed="false"]:visible').waitFor();
    assert.equal(await answer.inputValue(), '第七页');

    await card.locator('.uq-continue-btn').click();
    await answer.focus();
    await page.keyboard.press('Alt+v');
    await card.locator('.cmp-voice-btn.is-recording').waitFor();
    await page.evaluate(() => tracks[1].say('补充内容'));
    assert.equal(await answer.inputValue(), '补充内容');
    await card.locator('.uq-continue-btn').click();
    assert.equal(await answer.getAttribute('type'), 'password');
    assert.equal(await mic.count(), 0);
    assert.equal(await card.locator('[data-uq-question="secret"] .cmp-voice-btn').count(), 0);
    await answer.press('Alt+v');
    await page.evaluate(() => tracks[1].say('迟到的文字'));
    assert.equal(await answer.inputValue(), '');
    assert.deepEqual(await page.evaluate(() => tracks.map(t => t.stopped)), [true, true]);
    assert.equal(await draft.inputValue(), '独立草稿');

    await card.locator('[data-action="th-uq-prev"]').click();
    await card.locator('[data-action="th-uq-prev"]').click();
    await card.getByText('全部', { exact: true }).click();
    await draft.focus();
    await mic.focus();
    await page.keyboard.press('Alt+v');
    await card.locator('.cmp-voice-btn.is-recording').waitFor();
    await page.evaluate(() => tracks.at(-1).say('临时改选'));
    assert.equal(await card.locator('input:checked').count(), 0);
    await page.keyboard.press('Escape');
    assert.equal(await answer.inputValue(), '');
    assert.equal(await card.locator('input:checked').inputValue(), '全部');
    assert.equal(await draft.inputValue(), '独立草稿');
    await card.locator('.uq-continue-btn').click();
    assert.doesNotMatch(await answer.inputValue(), /迟到的文字/);
    await mic.click();
    await card.locator('.cmp-voice-btn.is-recording').waitFor();
    // Even if cancellation fails, the mic must stop immediately and no draft may leave the card.
    await page.evaluate(() => tracks.at(-1).say('本地草稿'));
    assert.equal(await card.locator('[data-action="th-uq-close"]').evaluate(button => {
      button.click();
      return tracks.at(-1).stopped;
    }), true);
    await card.locator('.uq-error').waitFor();
    assert.deepEqual(submissions, [['/api/sessions/s/user-inputs/ask', { action: 'cancel' }]]);
    await page.evaluate(() => tracks.at(-1).say('迟到的文字'));
    assert.match(await answer.inputValue(), /本地草稿/);
    await mic.click();
    await card.locator('.cmp-voice-btn.is-recording').waitFor();
    await page.evaluate(() => MH.go('#/home'));
    await card.waitFor({ state: 'detached' });
    assert.deepEqual(await page.evaluate(() => tracks.map(t => t.stopped)), [true, true, true, true, true]);
    assert.equal(submissions.length, 1);
    assert.deepEqual(errors, []);
  });
