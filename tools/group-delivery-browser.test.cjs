'use strict';

// Real v05 thread and task refresh in a fresh Chrome profile. All transport,
// including the static page, is fulfilled locally without a Relay or an engine.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');

const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const webRoot = path.resolve(__dirname, '../v05');
const origin = 'http://127.0.0.1:48475';

test('two group rounds retain both earlier replies while current lane status and clocks follow task receipts', {
  timeout: 30000, skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async t => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 940 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
  page.setDefaultTimeout(5500);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const now = Date.now(), at = offset => new Date(now + offset).toISOString();
  const group = { id: 'group_receipts', engine: 'codex', project: 'C:/Synthetic/Group', title: '群聊回执验收', busy: true,
    createdAt: at(-120000), updatedAt: at(0), rev: 2, groupChat: { roundId: 'r2', status: 'active' }, messages: [] };
  const tasks = [];
  const members = [{ engine: 'codex', name: 'Codex' }, { engine: 'antigravity', name: 'Antigravity' }];
  function addRound(round, createdAt) {
    group.messages.push({ id: 'user_' + round, role: 'user', text: '合成提问 ' + round, createdAt });
    for (const member of members) {
      const id = round + '_' + member.engine;
      const task = { id: 'task_' + id, sessionId: 'lane_' + member.engine, engine: member.engine, status: 'queued', createdAt };
      const mirror = { id, role: 'agent', engine: member.engine, createdAt, taskId: task.id,
        memberId: member.engine, memberSnapshot: { ...member, memberId: member.engine }, laneSessionId: task.sessionId,
        laneMessageId: null, groupTurn: { kind: 'initial', roundId: round }, status: 'streaming', text: '' };
      if (round === 'r1') {
        Object.assign(task, { status: 'completed', startedAt: at(-117000), finishedAt: at(-106000) });
        Object.assign(mirror, { status: 'completed', laneMessageId: 'native_' + id, text: '上轮交付 ' + member.name,
          startedAt: task.startedAt, finishedAt: task.finishedAt });
      }
      tasks.push(task); group.messages.push(mirror);
    }
  }
  addRound('r1', at(-120000)); addRound('r2', at(-45000));
  const taskFor = engine => tasks.find(task => task.id === 'task_r2_' + engine);
  await page.route('**/*', async route => {
    const u = new URL(route.request().url());
    if (u.origin !== origin) return route.abort();
    if (u.pathname === '/' || /^\/(?:js|css|fonts)\/[\w./-]+$/.test(u.pathname)) {
      const asset = path.resolve(webRoot, u.pathname === '/' ? 'index.html' : u.pathname.slice(1));
      if (!asset.startsWith(webRoot + path.sep) || !fs.existsSync(asset)) return route.abort();
      return route.fulfill({ path: asset });
    }
    const json = body => route.fulfill({ json: body });
    if (u.pathname === '/api/health') return json({ noModelCalls: true });
    if (u.pathname === '/api/state') return json({ sessions: { [group.id]: group }, tasks: Object.fromEntries(tasks.map(task => [task.id, task])),
      workflows: {}, settings: {}, projects: {}, ui: {} });
    if (u.pathname === '/api/sessions') return json({ sessions: [group] });
    if (u.pathname === '/api/sessions/' + group.id) return json(group);
    if (u.pathname === '/api/tasks') return json({ tasks });
    if (u.pathname === '/api/workflows') return json({ workflows: [] });
    if (u.pathname === '/api/prompts') return json({ prompts: [] });
    return route.fulfill({ status: 404, json: { error: 'fixture_endpoint_unavailable' } });
  });
  await page.goto(origin + '/#/task/' + group.id);
  const row = id => page.locator('.am[data-mid="' + id + '"]');
  const clock = id => row(id).locator('[data-live-since]');
  const oldAnswers = async () => {
    for (const member of members) {
      const old = row('r1_' + member.engine);
      await old.getByText('上轮交付 ' + member.name, { exact: true }).waitFor();
      assert.match(await old.innerText(), /用时 11 秒/);
      assert.equal(await clock('r1_' + member.engine).count(), 0);
    }
  };
  await oldAnswers();
  for (const member of members) {
    const id = 'r2_' + member.engine;
    await row(id).getByText('排队中', { exact: true }).waitFor();
    assert.doesNotMatch(await row(id).innerText(), /用时|上轮交付/);
    assert.equal(await clock(id).count(), 0);
  }
  taskFor('antigravity').status = 'running';
  await page.evaluate(() => MH.model.refreshTasks());
  await row('r2_antigravity').getByText('等待成员启动', { exact: true }).waitFor();
  assert.doesNotMatch(await row('r2_antigravity').innerText(), /用时|上轮交付/);
  assert.equal(await clock('r2_antigravity').count(), 0);

  // A failed/completed task may reach the thread before a lane message. The
  // exact same message objects remain streaming placeholders during this refresh.
  Object.assign(taskFor('codex'), { status: 'failed', error: '合成成员排队后启动失败', finishedAt: at(0) });
  Object.assign(taskFor('antigravity'), { status: 'completed', startedAt: at(-5000), finishedAt: at(-2000) });
  await page.evaluate(() => MH.model.refreshTasks());
  await row('r2_codex').getByText('合成成员排队后启动失败', { exact: false }).first().waitFor();
  await row('r2_antigravity').getByText(/任务已完成，尚无回复记录/).waitFor();
  assert.doesNotMatch(await row('r2_codex').innerText(), /用时|上轮交付/);
  assert.match(await row('r2_antigravity').innerText(), /用时 3 秒/);
  assert.doesNotMatch(await row('r2_antigravity').innerText(), /排队中|上轮交付/);
  assert.equal(await page.locator('.am [data-live-since]').count(), 0);
  const finalMirror = group.messages.find(message => message.id === 'r2_antigravity');
  Object.assign(finalMirror, { laneMessageId: 'native_r2_antigravity', status: 'completed',
    text: '本轮延迟送达的实际回复', finishedAt: at(-2000) });
  group.rev++;
  await page.evaluate(id => MH.model.hydrateSession(id, { force: true }), group.id);
  await row(finalMirror.id).getByText(finalMirror.text, { exact: true }).waitFor();
  assert.doesNotMatch(await row(finalMirror.id).innerText(), /尚无回复记录|排队中/);
  assert.match(await row(finalMirror.id).innerText(), /用时 3 秒/);
  await oldAnswers();
  assert.deepEqual(errors, []);
});

for (const fallback of [false, true]) {
  test(fallback ? 'a rejected busy member input becomes one new task for that member'
    : 'a live member ACK shows where to find the response and does not claim the answer changed', {
    timeout: 45000, skip: !fs.existsSync(chrome) && 'Chrome unavailable',
  }, async t => {
    const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1360, height: 820 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
    page.setDefaultTimeout(8000);
    const errors = [], calls = [];
    page.on('pageerror', e => errors.push(e.message));
    const members = ['甲', '乙'].map((name, i) => ({ id: 'm' + i, name, engine: 'codex', model: 'test-model' }));
    const space = { id: 'space', name: '测试', mode: 'free', folders: ['C:/synthetic/group'], members };
    const engine = { id: 'codex', enabled: true, found: true, protocol: 'codex', capabilities: { executionModes: ['project'], canSteer: true } };
    const reply = { id: 'reply-a', role: 'agent', taskId: 'task_a', engine: engine.id, status: 'streaming', memberId: 'm0',
      laneSessionId: 'lane_a', laneMessageId: 'native-a', turnId: 'turn-1', text: '甲正在工作' };
    // An unrelated member may use the same turn ID. Put enough text between the
    // original reply and the follow-up that finding the right message needs scrolling.
    const other = { ...reply, id: 'reply-b', memberId: 'm1', laneSessionId: 'lane_b', laneMessageId: 'native-b',
      status: 'completed', taskId: 'task_b', text: Array.from({ length: 45 }, (_, i) => '乙的其他内容 ' + i).join('\n\n') };
    const group = { id: 'g', spaceId: space.id, engine: engine.id, project: space.folders[0], title: '追加验证',
      busy: true, rev: 1, memberId: 'm0', groupTargetMode: 'single', groupLanes: { m0: 'lane_a', m1: 'lane_b' },
      messages: [{ role: 'user', id: 'u', text: '初始工作' }, reply, other] };
    const tasks = [{ id: 'task_a', sessionId: 'lane_a', memberId: 'm0', engine: engine.id, status: 'running' }];
    const replies = { health: {}, capabilities: { spaces: { supported: true } }, spaces: { spaces: [space] },
      state: { sessions: { g: group }, spaces: { space }, tasks: { task_a: tasks[0] }, workflows: {}, settings: {},
        projects: {}, ui: {}, connections: { codex: engine } },
      sessions: { sessions: [group] }, 'sessions/g': group, connections: { connections: [engine] }, tasks: { tasks }, workflows: { workflows: [] } };
    await page.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url());
      if (url.origin !== origin) return route.abort();
      if (!url.pathname.startsWith('/api/')) {
        const asset = path.resolve(webRoot, url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
        return asset.startsWith(webRoot + path.sep) && fs.existsSync(asset) ? route.fulfill({ path: asset }) : route.abort();
      }
      if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
      const action = url.pathname.match(/^\/api\/sessions\/([^/]+)\/(steer|tasks)$/);
      if (action && req.method() === 'POST') {
        const body = req.postDataJSON();
        calls.push([action[1], action[2], body]);
        if (action[2] === 'tasks') {
          const task = { id: 'next', sessionId: 'lane_a', memberId: body.memberId, status: 'queued' };
          tasks.push(task);
          return route.fulfill({ json: { task } });
        }
        if (fallback) return route.fulfill({ status: 409, json: {
          error: '当前回合已结束', deliveryState: 'rejected', nativeAccepted: false, fallback: 'queue' } });
        const message = { id: 'extra', role: 'user', text: body.text, memberId: body.memberId, laneSessionId: body.laneSessionId,
          steer: true, steerRequestId: body.clientRequestId, expectedTurnId: body.expectedTurnId,
          steerReplyId: reply.laneMessageId, steerReplyChars: reply.text.length };
        group.messages.push(message); group.rev++;
        return route.fulfill({ json: { message, delivery: { requestId: body.clientRequestId,
          expectedTurnId: body.expectedTurnId, state: 'accepted', messageId: message.id } } });
      }
      return route.fulfill({ json: replies[url.pathname.slice(5)] || {} });
    });
    await page.goto(origin + '/#/task/g', { timeout: 25000 });
    const input = page.locator('.th-composer textarea').first();
    await input.fill('还有一项');
    const done = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(fallback ? '/tasks' : '/steer'));
    await input.press('Enter');
    await done;
    await page.waitForFunction(() => !MH.model.submissionInFlight('g'));
    assert.equal(calls[0][2].expectedTaskId, reply.taskId);
    assert.equal(calls[0][2].expectedTurnId, reply.turnId);
    assert.equal(calls[0][2].laneSessionId, reply.laneSessionId);
    if (!fallback) {
      const bubble = page.locator('.um[data-mid="extra"]');
      await bubble.getByText(/已受理/).waitFor();
      const jump = bubble.getByText('查看本轮回复');
      await jump.scrollIntoViewIfNeeded();
      const replyInView = () => {
        const rect = document.querySelector('.am[data-mid="reply-a"]').getBoundingClientRect();
        const scroller = document.querySelector('.th-scroll').getBoundingClientRect();
        return rect.bottom > scroller.top && rect.top < scroller.bottom;
      };
      assert.equal(await page.evaluate(replyInView), false, 'the reply must be off screen before clicking');
      await jump.click();
      await page.waitForFunction(replyInView);
      group.busy = false; group.rev++;
      reply.status = tasks[0].status = 'completed';
      group.messages.find(m => m.id === 'extra').attachments = [{ id: 'a_test', name: 'check.txt', kind: 'text' }];
      await page.evaluate(() => MH.model.hydrateSession('g', { force: true }));
      await bubble.getByText(/未见后续回复/).waitFor();
      const restore = bubble.getByRole('button', { name: '放回输入框', exact: true });
      await input.fill('另一条草稿');
      await restore.click();
      assert.equal(await input.inputValue(), '另一条草稿');
      await input.fill('');
      await restore.click();
      assert.equal(await input.inputValue(), '还有一项');
      await page.locator('.th-composer').getByText('check.txt', { exact: true }).first().waitFor();
      // A late final snapshot can fill the answer after the terminal status.
      reply.text += '，这里是后续回复'; group.rev++;
      await page.evaluate(() => MH.model.hydrateSession('g', { force: true }));
      await page.locator('.am[data-mid="reply-a"]').getByText(/这里是后续回复/).first().waitFor();
      await bubble.getByText(/未见后续回复/).waitFor({ state: 'detached' });
      assert.equal(await restore.count(), 0);
      assert.equal(await bubble.count(), 1);
    }
    const expected = [['g', 'steer', 'm0', '还有一项']];
    if (fallback) expected.push(['g', 'tasks', 'm0', '还有一项']);
    assert.deepEqual(calls.map(([sid, kind, body]) => [sid, kind, body.memberId, body.text]), expected);
    assert.deepEqual(errors, []);
  });
}
