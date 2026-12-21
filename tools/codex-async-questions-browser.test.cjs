'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');

const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const webRoot = path.resolve(__dirname, '../v05');
const origin = 'http://127.0.0.1:48475';

const options = { timeout: 45000, skip: !fs.existsSync(chrome) && 'Chrome unavailable' };
test('Codex async choices require confirmation and reply to the asking member without clearing another draft',
  options, t => exerciseQuestion(t, false));
test('Codex async choices survive streaming updates and steer the original member, turn and task once',
  options, t => exerciseQuestion(t, true));
test('Skipping a selected Codex async choice dismisses it without steering or sending a reply',
  options, t => exerciseQuestion(t, true, 'skip'));

async function openQuestionThread(t, streaming) {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 870 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
  page.setDefaultTimeout(8000);
  const errors = [], submissions = [];
  page.on('pageerror', error => errors.push(error.message));
  const members = ['甲', '乙'].map((name, i) => ({ id: 'm' + i, name, engine: 'codex', model: 'test-model' }));
  const space = { id: 'space', name: '测试', mode: 'free', folders: ['C:/synthetic/group'], members };
  const engine = { id: 'codex', enabled: true, found: true, protocol: 'codex', capabilities: { executionModes: ['project'], canSteer: true } };
  const reply = { id: 'reply', role: 'agent', taskId: 'task_a', engine: engine.id, status: streaming ? 'streaming' : 'completed', memberId: 'm0',
    laneSessionId: 'lane_a', laneMessageId: 'native-a', turnId: 'turn-1', text: '是否允许安装？\n\n- 允许安装\n- 仅离线测试\n\n我核对了说明。' };
  const group = { id: 'g', spaceId: space.id, engine: engine.id, project: space.folders[0], title: '提问验证',
    busy: streaming, rev: 1, memberId: 'm1', groupTargetMode: 'single', groupLanes: { m0: 'lane_a', m1: 'lane_b' },
    messages: [{ role: 'user', id: 'u', text: '先检查安装条件' }, reply] };
  const tasks = streaming ? [{ id: reply.taskId, sessionId: group.id, laneSessionId: reply.laneSessionId, memberId: reply.memberId,
    engine: engine.id, status: 'running' }] : [];
  const replies = { health: {}, capabilities: { spaces: { supported: true } }, spaces: { spaces: [space] },
    state: { sessions: { g: group }, spaces: { space }, tasks: streaming ? { task_a: tasks[0] } : {}, workflows: {}, settings: {},
      projects: {}, ui: {}, connections: { codex: engine } },
    sessions: { sessions: [group] }, 'sessions/g': group, connections: { connections: [engine] }, tasks: { tasks }, workflows: { workflows: [] } };
  // All network traffic is intercepted, including static assets. No app server or model is contacted.
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) {
      const asset = path.resolve(webRoot, url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
      return asset.startsWith(webRoot + path.sep) && fs.existsSync(asset) ? route.fulfill({ path: asset }) : route.abort();
    }
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (req.method() === 'POST' && /^\/api\/sessions\/[^/]+\/(tasks|steer|user-inputs|approvals|interactions)\b/.test(url.pathname)) {
      const body = req.postDataJSON();
      submissions.push([url.pathname, body]);
      if (url.pathname.startsWith('/api/sessions/lane_a/user-inputs/')) {
        const card = reply.userInputs?.find(q => q.id === url.pathname.split('/').at(-1));
        if (!card || card.status !== 'pending') return route.fulfill({ status: 409, json: { error: '问题已失效' } });
        const cancel = body.action === 'cancel';
        card.status = cancel ? 'expired' : 'answered';
        card.decisionReason = cancel ? 'cancelled' : 'user';
        group.rev++;
        return route.fulfill({ json: card });
      }
      if (url.pathname.endsWith('/steer')) {
        const message = { id: 'response', role: 'user', text: body.text, memberId: body.memberId, laneSessionId: body.laneSessionId,
          steer: true, steerRequestId: body.clientRequestId, expectedTurnId: body.expectedTurnId, steerReplyId: reply.laneMessageId,
          steerReplyChars: reply.text.length, steerQuestionItemId: reply.asyncQuestionItemId };
        group.messages.push(message);
        group.rev++;
        return route.fulfill({ json: { message, delivery: { requestId: body.clientRequestId,
          expectedTurnId: body.expectedTurnId, state: 'accepted', messageId: message.id } } });
      }
      const task = { id: 'next', sessionId: group.id, laneSessionId: 'lane_a', memberId: body.memberId, status: 'queued' };
      tasks.push(task);
      return route.fulfill({ json: { task } });
    }
    return route.fulfill({ json: replies[url.pathname.slice(5)] || {} });
  });
  await page.goto(origin + '/#/task/g', { timeout: 25000 });
  const input = page.locator('.th-composer textarea').first();
  const card = page.locator('.uq-card');
  await page.locator('.am[data-mid="reply"]').getByText(/我核对了说明/).first().waitFor();
  assert.equal(await card.count(), 0, 'plain text lists are not native prompts');
  await input.fill('这条草稿留给乙');
  return { page, input, card, reply, group, submissions, errors };
}

for (const [action, draft] of [['close', true], ['skip', false], ['skip', true]]) {
  test('Codex blocking question: ' + action + (draft ? ' with a draft' : ' while empty') + ' cancels only this request and stays closed across refresh', options, async t => {
    const { page, input, card, reply, group, submissions, errors } = await openQuestionThread(t, true);
    reply.userInputs = ['first', 'second'].map(id => ({ id, status: 'pending', isBlocking: true,
      questions: [{ id: 'q', question: '请补充 ' + id, isOther: true, options: [{ label: '选项甲' }, { label: '选项乙' }] }] }));
    group.rev++;
    await page.evaluate(() => MH.model.hydrateSession('g', { force: true }));
    const first = page.locator('.uq-card[data-request="first"]');
    const second = page.locator('.uq-card.is-docked[data-request="second"]');
    const inline = page.locator('.uq-card:not(.is-docked)[data-request="second"]');
    await inline.locator('.cmp-voice-btn').waitFor();
    await inline.locator('.uq-free').fill('第二题的独立草稿');
    if (draft) await first.locator('.uq-free').fill('不应发送的临时补充');
    await first.locator('[data-action="th-uq-' + action + '"]').click();
    await first.waitFor({ state: 'detached' });
    assert.equal(await second.locator('.uq-free').inputValue(), '第二题的独立草稿');
    assert.deepEqual(submissions, [['/api/sessions/lane_a/user-inputs/first', { action: 'cancel' }]]);

    reply.text += '\n\n继续处理另一个问题。';
    group.rev++;
    await page.evaluate(() => MH.model.hydrateSession('g', { force: true }));
    await page.locator('.am[data-mid="reply"]').getByText(/继续处理另一个问题/).first().waitFor();
    assert.equal(await first.count(), 0);
    await second.getByText('选项乙', { exact: true }).click();
    await second.locator('[data-action="th-user-input-submit"]').click();
    await card.waitFor({ state: 'detached' });
    assert.deepEqual(submissions.slice(1), [['/api/sessions/lane_a/user-inputs/second', { answers: { q: { answers: ['选项乙'] } } }]]);
    assert.equal(await input.inputValue(), '这条草稿留给乙');
    assert.deepEqual(errors, []);
  });
}

test('skipping the last optional question leaves earlier answers for explicit submission', options, async t => {
  const { page, card, reply, group, submissions, errors } = await openQuestionThread(t, true);
  reply.asyncQuestionItemId = 'multi';
  reply.asyncQuestions = ['范围', '补充'].map((question, i) => ({ id: 'q' + i, question, isOther: true, options: [] }));
  group.rev++;
  await page.evaluate(() => MH.model.hydrateSession('g', { force: true }));
  const active = card.locator('.uq-question.is-active .uq-free');
  await active.fill('仅首页');
  await card.locator('.uq-continue-btn').click();
  await active.fill('这条不要发');
  await card.locator('.uq-skip-btn').click();
  assert.equal(await active.inputValue(), '');
  assert.deepEqual(submissions, []);
  await card.locator('.uq-submit-btn').click();
  await card.waitFor({ state: 'detached' });
  assert.deepEqual(submissions.map(([, body]) => body.text), ['1. 范围\n回答：仅首页']);
  assert.deepEqual(errors, []);
});

async function exerciseQuestion(t, streaming, action = 'submit') {
  const { page, input, card, reply, group, submissions, errors } = await openQuestionThread(t, streaming);
  reply.asyncQuestionItemId = 'ask-1';
  reply.asyncQuestions = [{ id: 'q_1', question: '是否允许安装？', isOther: true,
    options: [{ label: '允许安装' }, { label: '仅离线测试' }] }];
  group.rev++;
  await page.evaluate(() => MH.model.hydrateSession('g', { force: true }));
  await card.waitFor();
  assert.equal(await card.locator('input[type=radio]').count(), 2);
  assert.equal(await card.locator('input:checked').count(), 0);
  await card.getByText('仅离线测试', { exact: true }).click();
  assert.equal(await card.locator('input:checked').inputValue(), '仅离线测试');
  if (streaming) {
    reply.text += '\n\n正在检查离线环境。';
    group.rev++;
    await page.evaluate(() => MH.model.hydrateSession('g', { force: true }));
    await page.locator('.am[data-mid="reply"]').getByText(/正在检查离线环境/).first().waitFor();
    assert.equal(await card.locator('input:checked').inputValue(), '仅离线测试');
  }
  assert.equal(submissions.length, 0);
  if (action === 'skip') {
    await card.locator('[data-action="th-uq-skip"]').click();
    await card.waitFor({ state: 'detached' });
    assert.deepEqual(submissions, []);
    assert.equal(await input.inputValue(), '这条草稿留给乙');
    assert.deepEqual(errors, []);
    return;
  }
  const done = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(streaming ? '/steer' : '/tasks'));
  await card.locator('[data-action="th-user-input-submit"]').click();
  await done;
  await page.waitForFunction(() => !MH.model.submissionInFlight('g'));
  await card.waitFor({ state: 'detached' });
  if (streaming) {
    assert.equal(submissions[0][1].expectedReplyId, 'native-a');
    assert.equal(submissions[0][1].expectedQuestionItemId, 'ask-1');
    assert.deepEqual(submissions.map(([url, body]) => [url, body.memberId, body.laneSessionId, body.expectedTaskId, body.expectedTurnId, body.text]),
      [['/api/sessions/g/steer', 'm0', 'lane_a', 'task_a', 'turn-1', '仅离线测试']]);
  } else {
    assert.deepEqual(submissions.map(([url, body]) => [url, body.memberId, body.text, body.keepDraft, body.allowAutoMention]),
      [['/api/sessions/g/tasks', 'm0', '仅离线测试', true, false]]);
  }
  assert.equal(await input.inputValue(), '这条草稿留给乙');
  assert.deepEqual(errors, []);
}
