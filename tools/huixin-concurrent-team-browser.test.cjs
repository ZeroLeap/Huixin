'use strict';

// A and B share an engine and a native turn ID. Their member, lane and task
// IDs are what distinguish an older live reply from the newest group round.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');

const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const options = { timeout: 35000, skip: !fs.existsSync(chrome) && 'Chrome unavailable' };
const web = path.resolve(__dirname, '../v05');
const origin = 'http://127.0.0.1:48478';
const paragraphs = name => Array.from({ length: 47 }, (_, i) => name + '校对记录 ' + (i + 1)).join('\n\n');

async function openThread(t) {
  const engine = { id: 'codex', enabled: true, found: true, protocol: 'codex', capabilities: { executionModes: ['project'], canSteer: true } };
  const members = ['甲', '乙'].map((name, i) => ({ id: i ? 'b' : 'a', name, engine: engine.id, model: 'test-model' }));
  const space = { id: 'space', name: '测试', mode: 'free', folders: ['C:/synthetic/group'], members };
  const messages = [], tasks = [];
  function round(member, id, text, status = 'running') {
    const memberId = member.id, laneSessionId = 'lane_' + memberId;
    // As in backend-services, the parent user message has no memberId. Only
    // the mirror links its trigger/round to a specific member and lane.
    const user = { id: 'u_' + id, role: 'user', taskId: 'task_' + id, groupRoundId: id, text: '请' + member.name + '核对 ' + id };
    const groupTurn = { kind: 'initial', roundId: id, triggerUserMessageId: user.id, directSingle: true };
    const task = { id: user.taskId, engine: engine.id, sessionId: laneSessionId, memberId, status,
      input: { text: user.text, memberId, groupTurn } };
    tasks.push(task);
    const reply = { id, role: 'agent', taskId: task.id, memberId, engine: engine.id, memberSnapshot: { ...member, memberId },
      laneSessionId, laneMessageId: status === 'queued' ? null : 'native_' + id,
      turnId: status === 'running' ? 'same-turn' : null, groupTurn, status: status === 'completed' ? 'completed' : 'streaming', text };
    messages.push(user, reply);
    return reply;
  }
  round(members[0], 'previous', '甲上一轮的结论', 'completed');
  const a = round(members[0], 'current_a', paragraphs('甲'));
  const b = round(members[1], 'current_b', paragraphs('乙'));
  const group = { id: 'g', spaceId: space.id, project: space.folders[0], title: '交错多轮', engine: engine.id, busy: true,
    rev: 1, memberId: 'b', groupTargetMode: 'single', groupLanes: { a: 'lane_a', b: 'lane_b' }, messages };
  const replies = { health: {}, capabilities: { spaces: { supported: true } }, spaces: { spaces: [space] },
    state: { sessions: { g: group }, spaces: { space }, tasks: Object.fromEntries(tasks.map(task => [task.id, task])),
      workflows: {}, settings: {}, projects: {}, ui: {}, connections: { codex: engine } },
    sessions: { sessions: [group] }, 'sessions/g': group, connections: { connections: [engine] }, tasks: { tasks }, workflows: { workflows: [] } };
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1480, height: 860 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
  page.setDefaultTimeout(6000);
  const errors = [], posts = [];
  page.on('pageerror', e => errors.push(e.message));
  // All assets and requests are fulfilled inside the test. No app or model is contacted.
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) {
      const asset = path.resolve(web, url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
      return asset.startsWith(web + path.sep) && fs.existsSync(asset) ? route.fulfill({ path: asset }) : route.abort();
    }
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (req.method() === 'POST' && /^\/api\/sessions\/[^/]+\/(steer|tasks|user-inputs)\b/.test(url.pathname)) {
      const body = req.postDataJSON();
      posts.push([url.pathname, body]);
      if (!url.pathname.endsWith('/steer')) return route.fulfill({ status: 409, json: { error: 'unexpected submission' } });
      const target = body.memberId === 'a' ? a : b;
      const message = { id: 'followup-' + posts.length, role: 'user', text: body.text, memberId: body.memberId, laneSessionId: body.laneSessionId,
        steer: true, steerRequestId: body.clientRequestId, expectedTurnId: body.expectedTurnId,
        steerReplyId: target.laneMessageId, steerReplyChars: target.text.length, steerQuestionItemId: target.asyncQuestionItemId };
      messages.push(message);
      group.rev++;
      return route.fulfill({ json: { message, delivery: { requestId: body.clientRequestId,
        expectedTurnId: body.expectedTurnId, state: 'accepted', messageId: message.id } } });
    }
    return route.fulfill({ json: replies[url.pathname.slice(5)] || {} });
  });
  await page.goto(origin + '/#/task/g');
  const input = page.locator('.th-composer textarea').first();
  const refresh = async () => {
    group.rev++;
    await page.evaluate(() => MH.model.hydrateSession('g', { force: true }));
  };
  await page.locator('.th-scroll .am[data-mid="current_b"]').getByText('乙校对记录 47', { exact: true }).waitFor();
  const queueNextA = async () => {
    round(members[0], 'next_a', '', 'queued');
    await page.evaluate(() => MH.model.refreshTasks());
    await refresh();
  };
  return { page, a, b, refresh, queueNextA, input, errors, posts };
}

async function inScroll(locator) {
  return locator.evaluate(el => {
    const container = el.closest('.th-scroll, .th-lane-scroll').getBoundingClientRect();
    const rect = el.getBoundingClientRect();
    return rect.bottom > container.top && rect.top < container.bottom;
  });
}

test('an earlier member remains reachable at its latest progress while the next round fills the viewport', options, async t => {
  const { page, a, b, refresh, input, errors } = await openThread(t);
  const older = page.locator('.th-scroll .am[data-mid="current_a"]');
  const newer = page.locator('.th-scroll .am[data-mid="current_b"]');
  await input.fill('留给乙的草稿');
  a.text += '\n\n甲的最新校对进展';
  await refresh();
  const latest = older.getByText('甲的最新校对进展', { exact: true });
  await latest.waitFor();
  assert.equal(await inScroll(older), false, 'a later long reply places the first member above the viewport');
  assert.equal(await inScroll(newer.getByText('乙校对记录 47', { exact: true })), true);
  const jump = page.locator('.th-live-float [data-action="th-jump-mid"][data-mid="current_a"]');
  await jump.click();
  assert.equal(await inScroll(latest), true, 'jump reaches the latest activity, even when the earlier answer is several screens tall');
  b.text += '\n\n乙已核对下一页';
  await refresh();
  await newer.getByText('乙已核对下一页', { exact: true }).waitFor();
  assert.equal(await inScroll(latest), true, 'another member streaming must not take over the reading position');
  assert.equal(await input.inputValue(), '留给乙的草稿');
  assert.deepEqual(errors, []);
});

test('an earlier question keeps its answer, lane and task across focus and side-by-side views', options, async t => {
  const { page, a, b, refresh, input, errors, posts } = await openThread(t);
  await input.fill('留给乙的草稿');
  a.asyncQuestionItemId = 'ask-a';
  a.asyncQuestions = [{ id: 'scope', question: '甲需要核对哪个范围？', isOther: true,
    options: [{ label: '第一页' }, { label: '全部页面' }] }];
  await refresh();
  const card = page.locator('.th-uq-dock .uq-card');
  await card.getByText('全部页面', { exact: true }).click();
  await page.locator('.th-mrail [data-member="b"]').click();
  await page.locator('.th-scroll [data-block="u_current_b"]').waitFor();
  assert.equal(await page.locator('.th-scroll .am[data-mid="current_a"]').count(), 0);
  assert.equal(await page.locator('.th-scroll [data-block="u_current_a"]').count(), 0, 'B must not show prompts directed only to A');
  await page.locator('.th-mr-mode[data-mode="lanes"]').click();
  const laneA = page.locator('.th-lane[data-lane-member="a"]');
  const laneB = page.locator('.th-lane[data-lane-member="b"]');
  await laneA.getByText('甲上一轮的结论', { exact: true }).waitFor();
  assert.equal(await laneA.locator('[data-block="u_current_a"]').count(), 1);
  assert.equal(await laneB.locator('[data-block="u_current_b"]').count(), 1);
  assert.equal(await laneA.locator('.am[data-mid="current_b"]').count(), 0);
  assert.equal(await laneB.locator('.am[data-mid="current_a"]').count(), 0);
  assert.equal(await laneA.locator('[data-block="u_current_b"]').count(), 0);
  assert.equal(await laneB.locator('[data-block="u_current_a"]').count(), 0);
  b.text += '\n\n乙已核对下一页';
  await refresh();
  await laneB.getByText('乙已核对下一页', { exact: true }).waitFor();
  assert.equal(await card.locator('input:checked').inputValue(), '全部页面');
  assert.equal(posts.length, 0, 'changing views cannot send an answer');
  await card.locator('[data-action="th-user-input-submit"]').click();
  await card.waitFor({ state: 'detached' });
  assert.deepEqual(posts.map(([url, body]) => [url, body.memberId, body.laneSessionId, body.expectedTaskId, body.expectedReplyId,
    body.expectedTurnId, body.expectedQuestionItemId, body.text]),
    [['/api/sessions/g/steer', 'a', 'lane_a', 'task_current_a', 'native_current_a', 'same-turn', 'ask-a', '全部页面']]);
  assert.equal(await input.inputValue(), '留给乙的草稿');
  assert.deepEqual(errors, []);
});

test('a queued placeholder for the same member cannot hide or retarget an active question', options, async t => {
  const { page, a, queueNextA, refresh, input, errors, posts } = await openThread(t);
  await input.fill('留给乙的草稿');
  a.asyncQuestionItemId = 'ask-current-a';
  a.asyncQuestions = [{ id: 'target', question: '优先核对哪一项？', isOther: true,
    options: [{ label: '先核对日期' }, { label: '先核对编号' }] }];
  await refresh();
  const card = page.locator('.th-uq-dock .uq-card');
  await card.getByText('先核对日期', { exact: true }).click();
  await queueNextA();
  await page.locator('.th-scroll [data-block="u_next_a"]').waitFor();
  assert.equal(await card.isVisible(), true, 'A1 remains answerable while A2 is queued');
  assert.equal(await card.locator('input:checked').inputValue(), '先核对日期');
  const jump = page.locator('.th-live-float [data-action="th-jump-mid"][data-mid="current_a"]');
  await jump.waitFor();
  assert.equal(await page.locator('.th-live-float [data-mid="next_a"]').count(), 0);
  await card.locator('[data-action="th-user-input-submit"]').click();
  await card.waitFor({ state: 'detached' });
  assert.deepEqual(posts.map(([url, body]) => [url, body.memberId, body.laneSessionId, body.expectedTaskId,
    body.expectedReplyId, body.expectedQuestionItemId, body.text]),
    [['/api/sessions/g/steer', 'a', 'lane_a', 'task_current_a', 'native_current_a', 'ask-current-a', '先核对日期']]);
  assert.equal(await input.inputValue(), '留给乙的草稿');
  assert.deepEqual(errors, []);
});

test('reading history in one column does not suspend auto-follow in the other', options, async t => {
  const { page, a, b, refresh, errors } = await openThread(t);
  await page.locator('.th-mr-mode[data-mode="lanes"]').click();
  const left = page.locator('.th-lane[data-lane-member="a"] .th-lane-scroll');
  const right = page.locator('.th-lane[data-lane-member="b"] .th-lane-scroll');
  await left.hover();
  await page.mouse.wheel(0, -600);
  await page.waitForFunction(() => {
    const sc = document.querySelector('.th-lane[data-lane-member="a"] .th-lane-scroll');
    return sc.scrollHeight - sc.scrollTop - sc.clientHeight > 500;
  });
  const top = await left.evaluate(el => el.scrollTop);
  a.text += '\n\n' + paragraphs('甲新增');
  b.text += '\n\n' + paragraphs('乙新增');
  await refresh();
  const tailA = left.getByText('甲新增校对记录 47', { exact: true });
  const tailB = right.getByText('乙新增校对记录 47', { exact: true });
  await Promise.all([tailA.waitFor(), tailB.waitFor()]);
  assert.equal(await inScroll(tailA), false);
  assert.ok(Math.abs(await left.evaluate(el => el.scrollTop) - top) < 2, 'left column stays at the user-selected history');
  assert.equal(await inScroll(tailB), true, 'right column follows the newest progress');
  assert.deepEqual(errors, []);
});

test('two concurrent questions retain the first selection and deliver once to each original member', options, async t => {
  const { page, a, b, refresh, input, posts, errors } = await openThread(t);
  await input.fill('保留后续指令');
  a.asyncQuestionItemId = b.asyncQuestionItemId = 'same-id';
  a.asyncQuestions = [{ id: 'q', question: '核对日期？', options: [{ label: '核对本周' }, { label: '核对下周' }] }];
  await refresh();
  const card = page.locator('.th-uq-dock .uq-card');
  await card.getByText('核对本周', { exact: true }).click();
  b.asyncQuestions = [{ id: 'q', question: '核对页码？', options: [{ label: '仅首页' }, { label: '全部页' }] }];
  await refresh();
  await page.locator('.th-mrail [data-member="b"]').getByText('有问题可回答').waitFor();
  assert.equal(await card.locator('input:checked').inputValue(), '核对本周');
  await card.locator('[data-action="th-user-input-submit"]').click();
  await card.getByText('仅首页', { exact: true }).waitFor();
  assert.equal(await card.locator('input:checked').count(), 0);
  await card.getByText('仅首页', { exact: true }).click();
  await card.locator('[data-action="th-user-input-submit"]').click();
  await card.waitFor({ state: 'detached' });
  assert.deepEqual(posts.map(([url, body]) => [url, body.memberId, body.expectedReplyId, body.text]), [
    ['/api/sessions/g/steer', 'a', 'native_current_a', '核对本周'],
    ['/api/sessions/g/steer', 'b', 'native_current_b', '仅首页']
  ]);
  assert.equal(await input.inputValue(), '保留后续指令');
  assert.deepEqual(errors, []);
});
