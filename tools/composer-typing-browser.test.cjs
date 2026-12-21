'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { chromium } = require('./node_modules/playwright-core');

const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const root = path.resolve(__dirname, '../v05');
const origin = 'http://typing.test';

async function fixture(t) {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
  const errors = [], drafts = [];
  page.on('pageerror', err => errors.push(err.message));
  t.after(() => assert.deepEqual(errors, []));
  const engine = { id: 'codex', enabled: true, found: true, protocol: 'codex', capabilities: { executionModes: ['project'] } };
  const members = ['编辑', '审查员'].map((name, i) => ({ id: 'm' + i, name, engine: 'codex', model: 'mock' }));
  const team = { id: 'team', name: '输入测试', mode: 'free', folders: ['C:/synthetic/group'], members };
  const messages = Array.from({ length: 60 }, (_, i) => ({ role: 'user', id: 'u' + i, text: '历史对话内容。'.repeat(32) + i }));
  const group = { id: 'g', spaceId: team.id, project: team.folders[0], engine: engine.id, title: '输入测试', busy: false,
    rev: 1, memberId: 'm0', groupTargetMode: 'single', messages };
  const replies = { health: {}, capabilities: { spaces: { supported: true } }, spaces: { spaces: [team] },
    state: { sessions: { g: group }, spaces: { team }, tasks: {}, workflows: {}, settings: {}, projects: {}, ui: {}, connections: { codex: engine } },
    sessions: { sessions: [group] }, 'sessions/g': group, connections: { connections: [engine] }, tasks: { tasks: [] }, workflows: { workflows: [] } };
  await page.route('**/*', route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith('/api/')) {
      if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
      if (url.pathname === '/api/sessions/g' && req.method() === 'PATCH') {
        const patch = req.postDataJSON();
        if ('draft' in patch) drafts.push(patch.draft);
        return route.fulfill({ json: { compact: true, id: group.id, ...patch } });
      }
      return route.fulfill({ json: replies[url.pathname.slice(5)] || {} });
    }
    const file = path.resolve(root, url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
    return file.startsWith(root + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
  });
  await page.goto(origin + '/#/task/g');
  await page.locator('.um[data-mid="u59"]').waitFor();
  await page.evaluate(() => document.fonts.ready);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  return { page, cdp, drafts };
}

async function metrics(cdp) {
  const { metrics } = await cdp.send('Performance.getMetrics');
  return Object.fromEntries(metrics.map(m => [m.name, m.value]));
}

// One pinyin sequence and its Chinese commit per cycle. Compare the reported
// costs on the same machine, without making shared-machine timings pass/fail.
test('Chrome keeps IME edits, selection, focus and the final saved draft while typing in a team thread',
  { skip: !fs.existsSync(chrome) && 'Chrome unavailable', timeout: 90000 }, async t => {
    const { page, cdp, drafts } = await fixture(t);
    const input = page.locator('.th-composer textarea').first();
    const long = '请先看这段内容 https://example.test/demo 继续检查多行编辑与显示，保留所有文字。\n'.repeat(220);
    const frame = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    for (const [scenario, prefix, suffix] of [['short', '请', ''], ['middle', '@编辑 ' + long, '\n下面这段不能丢。' + long], ['slash', '/swarm ' + long, '']]) {
      await input.fill(prefix + suffix);
      await input.evaluate((el, at) => el.setSelectionRange(at, at), prefix.length);
      await frame();
      await input.evaluate(el => {
        let start;
        const elapsed = [];
        const begin = () => { start = performance.now(); };
        const end = () => elapsed.push(performance.now() - start);
        el.addEventListener('input', begin, true);
        el.addEventListener('input', end);
        window.stopTypingSample = () => {
          el.removeEventListener('input', begin, true);
          el.removeEventListener('input', end);
          return elapsed.sort((a, b) => a - b);
        };
      });
      const before = await metrics(cdp);
      const text = '中文连续输入不会打断光标位置';
      for (const char of text) {
        for (const token of ['z', 'zh', 'zho', 'zhong']) {
          await cdp.send('Input.imeSetComposition', { text: token, selectionStart: token.length, selectionEnd: token.length });
        }
        await cdp.send('Input.insertText', { text: char });
      }
      await frame();
      const after = await metrics(cdp);
      const samples = await page.evaluate(() => window.stopTypingSample());
      const ms = key => Math.round((after[key] - before[key]) * 1000);
      t.diagnostic(JSON.stringify({ scenario, characters: prefix.length + suffix.length, inputs: samples.length,
        inputP50ms: +samples[Math.floor(samples.length / 2)].toFixed(2), inputP95ms: +samples[Math.floor(samples.length * .95)].toFixed(2),
        layouts: after.LayoutCount - before.LayoutCount, layoutMs: ms('LayoutDuration'), scriptMs: ms('ScriptDuration'), taskMs: ms('TaskDuration') }));
      assert.ok(samples.length >= text.length * 4);
      const expected = prefix + text + suffix;
      assert.ok(await input.inputValue() === expected, 'IME replacement must preserve all surrounding text');
      assert.equal(await input.evaluate(el => document.activeElement === el && el.selectionStart === el.selectionEnd && el.selectionStart), prefix.length + text.length);
      for (let i = 0; i < 100 && drafts.at(-1) !== expected; i++) await delay(50);
      assert.ok(drafts.at(-1) === expected, 'last saved draft matches the complete text');
      assert.ok(!drafts.some(value => value.includes('zho')), 'uncommitted pinyin must not be saved');
    }
  });

test('Chrome defers history rebuild during Chinese composition without delaying approval or stop updates',
  { skip: !fs.existsSync(chrome) && 'Chrome unavailable', timeout: 45000 }, async t => {
    const { page, cdp } = await fixture(t);
    const input = page.locator('.th-composer textarea').first();
    await input.fill('请');
    await cdp.send('Input.imeSetComposition', { text: 'zho', selectionStart: 3, selectionEnd: 3 });
    const result = await page.evaluate(async () => {
      const frame = () => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      const s = MH.model.session('g');
      const history = Array.from(document.querySelectorAll('.um'));
      window.testHistoryRow = document.querySelector('.um[data-mid="u59"]');
      MH.model.models.codex = { status: 'ready', models: [{ id: 'mock' }] };
      MH.emit('models', 'codex');
      await frame();
      const retained = history.filter(node => node.isConnected).length;
      const reply = { role: 'agent', id: 'answer', engine: 'codex', status: 'streaming', text: '正在执行',
        approvals: [{ id: 'approval', status: 'pending', action: '测试审批' }] };
      s.messages.push(reply);
      s.busy = true;
      MH.emit('session', s);
      await frame();
      const approval = !!document.getElementById('ap-approval');
      reply.approvals = [];
      reply.text = '本次已请求停止';
      s.stopState = 'stopping';
      MH.emit('session', s);
      await frame();
      return { history: history.length, retained, approval, stopped: document.body.textContent.includes(reply.text),
        active: MH.typingActive(), latestRetained: window.testHistoryRow.isConnected };
    });
    t.diagnostic(JSON.stringify(result));
    assert.ok(result.history && result.retained === result.history);
    assert.ok(result.approval && result.stopped && result.active && result.latestRetained);
    await cdp.send('Input.insertText', { text: '中' });
    await page.waitForFunction(() => !window.testHistoryRow.isConnected && !!document.querySelector('.um[data-mid="u59"]'));
    assert.equal(await input.inputValue(), '请中');
  });

test('Chrome shields IME typing from rapid multi-session SSE stream bursts and background polls, then flushes cleanly',
  { skip: !fs.existsSync(chrome) && 'Chrome unavailable', timeout: 60000 }, async t => {
    const { page, cdp } = await fixture(t);
    const input = page.locator('.th-composer textarea').first();
    await input.fill('测试多会话：');
    await input.evaluate(el => el.setSelectionRange(el.value.length, el.value.length));
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

    // Start observing typing shield, emits, and background DOM mutations while SSE-like stream bursts arrive
    await page.evaluate(() => {
      window.__imeShieldStats = {
        typingAttrSeen: false,
        sessionEmitsDuringTyping: 0,
        sidebarMutationsDuringTyping: 0,
        presenceMutationsDuringTyping: 0,
      };
      const obs = (sel, key) => {
        const el = document.querySelector(sel);
        if (!el) return;
        new MutationObserver(() => {
          if (MH.typingActive()) window.__imeShieldStats[key]++;
        }).observe(el, { childList: true, subtree: true, characterData: true });
      };
      obs('#sidebar', 'sidebarMutationsDuringTyping');
      obs('.ws-presence', 'presenceMutationsDuringTyping');
      MH.on('session', () => {
        if (MH.typingActive()) window.__imeShieldStats.sessionEmitsDuringTyping++;
      });
    });

    // Begin Chinese IME composition and blast rapid stream updates + background session changes
    await cdp.send('Input.imeSetComposition', { text: 'shuru', selectionStart: 5, selectionEnd: 5 });
    const midState = await page.evaluate(async () => {
      const typingAttr = document.documentElement.dataset.mhTyping;
      if (typingAttr === '1') window.__imeShieldStats.typingAttrSeen = true;
      const g = MH.model.session('g');
      g.busy = true;
      const liveMsg = { role: 'agent', id: 'stream_m', engine: 'codex', status: 'streaming', text: '流式输出' };
      g.messages.push(liveMsg);
      // Simulate rapid SSE-style non-urgent streaming updates + background session ticks
      for (let i = 0; i < 12; i++) {
        liveMsg.text += ' chunk' + i;
        g.rev = (g.rev || 1) + 1;
        MH.refreshShell();
        MH.teamMode?.sync?.(false, true);
      }
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      return { typingAttr, active: MH.typingActive() };
    });

    assert.equal(midState.typingAttr, '1', 'data-mh-typing="1" must engage during Chinese IME composition');
    assert.equal(midState.active, true);

    await cdp.send('Input.insertText', { text: '输入流畅' });
    await page.waitForFunction(() => !document.documentElement.dataset.mhTyping, null, { timeout: 5000 });

    const stats = await page.evaluate(() => ({
      ...window.__imeShieldStats,
      value: document.querySelector('.th-composer textarea').value,
      focused: document.activeElement === document.querySelector('.th-composer textarea'),
      typingAttrAfter: document.documentElement.dataset.mhTyping || null,
    }));
    t.diagnostic(JSON.stringify(stats));
    assert.equal(stats.typingAttrSeen, true);
    assert.equal(stats.typingAttrAfter, null, 'data-mh-typing must clear after typing stops');
    assert.equal(stats.sidebarMutationsDuringTyping, 0, 'sidebar must not mutate DOM during active IME composition');
    assert.equal(stats.presenceMutationsDuringTyping, 0, 'presence bar must not mutate DOM during active IME composition');
    assert.equal(stats.value, '测试多会话：输入流畅');
    assert.equal(stats.focused, true);
  });
