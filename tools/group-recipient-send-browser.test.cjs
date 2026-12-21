'use strict';
const test = require('node:test');
const { resolveGroupTargets } = require('../app/lib/group-chat');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');

const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const web = path.resolve(__dirname, '../v05');
for (const [mode, pi] of [['free', false], ['mention', false], ['mention', true], ['free', true]]) {
  test(mode + (pi ? ' Pi' : '') + ' chat sends to another member while the first is working and preserves @ during acknowledgement', {
    timeout: 30000, skip: !fs.existsSync(chrome) && 'Chrome unavailable',
  }, async t => {
    const origin = 'http://127.0.0.1:48387';
    const engineId = pi ? 'pi' : 'antigravity';
    const members = ['甲', '乙'].map((name, i) => ({ id: 'm' + i, name, engine: engineId, model: 'test-model',
      ...(pi ? { sourceConnectionId: 'source-' + i, sourceConnectionRevision: 1 } : {}) }));
    const space = { id: 'space', name: '测试', mode, folders: ['C:/synthetic/group'], members };
    const group = { id: 'g', spaceId: space.id, project: 'C:/synthetic/group', title: '测试会话',
      busy: true, rev: 1, memberId: 'm0', groupTargetMode: 'single', engine: engineId,
      ...(pi ? { nativeId: 'thread-a', piBinding: { sourceConnectionId: 'source-0', sourceConnectionRevision: 1, model: 'test-model' } } : {}),
      groupLanes: mode === 'free' ? { m0: 'lane_a' } : {}, messages: [{ id: 'reply-a', role: 'agent',
        taskId: 'task_a', engine: engineId, text: '甲正在工作', memberId: 'm0', status: 'streaming' }] };
    const task = { id: 'task_a', sessionId: group.groupLanes.m0 || group.id, memberId: 'm0', status: 'running', engine: group.engine };
    const sessions = { g: group };
    if (mode === 'free' && pi) {
      for (const member of members) {
        const id = group.groupLanes[member.id] ||= 'lane_' + member.id;
        sessions[id] = { id, rev: 1, parentSessionId: group.id, groupLane: { parentSessionId: group.id, memberId: member.id },
          engine: engineId, memberId: member.id, nativeId: 'thread-' + member.id, piBinding: { ...member }, messages: [] };
      }
    }
    const engine = { id: engineId, enabled: true, found: true, protocol: pi ? 'pi' : 'acp', capabilities: { executionModes: ['project'] } };
    const sources = pi ? members.map(m => ({ id: m.sourceConnectionId, revision: 1, enabled: true, models: [{ id: m.model }] })) : [];
    const replies = { health: {}, capabilities: { spaces: { supported: true } }, spaces: { spaces: [space] },
      state: { sessions, spaces: { space }, tasks: { task_a: task }, workflows: {}, ui: {}, settings: {},
        projects: {}, modelSources: sources, connections: { [engineId]: engine } }, sessions: { sessions: Object.values(sessions) }, 'sessions/g': group,
      'model-sources': { sources },
      connections: { connections: [engine] }, tasks: { tasks: [task] }, workflows: { workflows: [] } };
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ serviceWorkers: 'block', reducedMotion: 'reduce' });
    page.setDefaultTimeout(5000);
    const sent = [], errors = [];
    page.on('pageerror', err => errors.push(err.message));
    let release;
    const firstAck = new Promise(resolve => { release = resolve; });
    await page.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url());
      if (url.origin !== origin) return route.abort();
      if (!url.pathname.startsWith('/api/')) {
        const file = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
        return file.startsWith(web + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
      }
      if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
      if (req.method() === 'POST' && url.pathname === '/api/sessions/g/tasks') {
        const count = sent.push(req.postDataJSON());
        if (count === 1) await firstAck;
        return route.fulfill({ json: { task: { id: 'sent' + count, sessionId: 'g', status: 'queued' } } });
      }
      return route.fulfill({ json: replies[url.pathname.slice(5)] || {} });
    });
    await page.goto(origin + '/#/task/g');
    const input = page.locator('.th-composer textarea').first(), send = page.locator('[data-cmp="send"]');
    const select = async name => {
      await page.locator('[data-cmp="target"]').click();
      await page.locator('.menu:not(.is-leaving)').getByText(name, { exact: true }).click();
    };
    await select('乙');
    await input.fill('给乙的新任务');
    assert.equal(await send.getAttribute('aria-label'), '发送给 乙');
    const request = () => page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith('/sessions/g/tasks'));
    try {
      await Promise.all([request(), input.press('Enter')]);
      await input.fill('@甲 后续工作，完成后让@乙 检查');
      assert.equal(await send.getAttribute('aria-label'), '分段发送给 甲、乙');
      assert.equal(await send.isEnabled(), true);
      await send.click();
      assert.equal(await input.inputValue(), '');
      await input.fill('还没提交的草稿');
      const next = request();
      release();
      await next;
      assert.equal(await input.inputValue(), '还没提交的草稿');
      assert.deepEqual(sent.map(body => [body.memberId, body.text, body.groupBroadcast, body.allowAutoMention]),
        [['m1', '给乙的新任务', undefined, false], ['m0', '@甲 后续工作，完成后让@乙 检查', undefined, undefined]]);
      const plan = resolveGroupTargets(space, sent[1]);
      assert.deepEqual([...plan.memberTexts], [['m0', '后续工作，完成后让'], ['m1', '检查']]);
      assert.equal(plan.defaultMemberId, 'm1');
      await page.waitForFunction(() => !MH.model.submissionInFlight('g'));
      await input.fill('');
      await select('甲');
      await input.fill('@乙 再发一条');
      assert.equal(await send.getAttribute('aria-label'), '发送给 乙');
      await Promise.all([request(), send.click()]);
      assert.deepEqual(sent.map(body => body.memberId), ['m1', 'm0', 'm1']);
      assert.equal(sent[2].text, '@乙 再发一条');
      assert.deepEqual([...resolveGroupTargets(space, sent[2]).memberTexts], [['m1', '再发一条']]);
      assert.equal(sent[2].groupDefaultMemberId, 'm0');
      if (pi) assert.deepEqual(sent.map(body => body.sourceConnectionId), ['source-1', 'source-0', 'source-1']);
      if (mode === 'free' && !pi) {
        await page.waitForFunction(() => !MH.model.submissionInFlight('g'));
        const menu = page.locator('.cmp-menu:not(.is-leaving)');
        await input.fill('邮箱 test@sample.org');
        assert.equal(await menu.count(), 0);
        await input.fill('请@');
        await menu.getByText('乙', { exact: true }).click();
        assert.equal(await input.inputValue(), '请@乙 ');
        assert.equal(await input.evaluate(el => el === document.activeElement), true);
        await input.fill('第一行\n＠');
        await input.dispatchEvent('compositionstart');
        await input.evaluate(el => {
          el.value += '乙';
          el.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
          el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }));
        });
        assert.equal(sent.length, 3, 'IME confirmation must not submit or select a menu row');
        assert.equal(await input.inputValue(), '第一行\n＠乙');
        await input.dispatchEvent('compositionend');
        await menu.getByText('乙', { exact: true }).waitFor();
        await input.press('Enter');
        assert.equal(await input.inputValue(), '第一行\n@乙 ');
        await input.fill('请＠乙检查服务');
        assert.equal(await menu.count(), 0, 'after an addressed name, Chinese prose is the message body');
        assert.equal(await send.getAttribute('aria-label'), '发送给 乙');
        await Promise.all([request(), input.press('Enter')]);
        assert.equal(sent[3].memberId, 'm1');
        assert.equal(sent[3].text, '请＠乙检查服务');
        assert.deepEqual([...resolveGroupTargets(space, sent[3]).memberTexts], [['m1', '请检查服务']]);
      }
      assert.deepEqual(errors, []);
    } catch (error) {
      t.diagnostic(await page.locator('.th-composer').innerText());
      t.diagnostic(JSON.stringify(errors));
      throw error;
    } finally { release(); }
  });
}
