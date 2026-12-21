'use strict';

// Offline acceptance: production browser modules, synthetic records, fake HTTP/SSE and clock.
// Does not start Relay, inspect authentication, read user sessions or call any model.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = name => fs.readFileSync(path.join(__dirname, '../v05/js', name), 'utf8');
const json = value => JSON.parse(JSON.stringify(value));
const tick = () => new Promise(resolve => setImmediate(resolve));
const NOW = Date.parse('2026-10-31T03:00:00.000Z');
class FakeDate extends Date {
  constructor(...args) { super(...(args.length ? args : [NOW])); }
  static now() { return NOW; }
}
function clock() {
  let sequence = 0;
  const timers = new Map();
  return {
    timers,
    setTimeout(fn, ms) { const id = ++sequence; timers.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
    next() {
      const [id, timer] = timers.entries().next().value || [];
      assert.ok(timer, 'a fake reconnect timer exists');
      timers.delete(id); timer.fn();
      return timer.ms;
    },
  };
}
function apiFixture(fetchImpl) {
  const timer = clock(), sockets = [], calls = [], events = [];
  class EventSource {
    static CLOSED = 2;
    constructor(url) { this.url = url; this.readyState = 0; this.listeners = new Map(); sockets.push(this); }
    addEventListener(name, fn) { this.listeners.set(name, fn); }
    close() { this.readyState = EventSource.CLOSED; this.closed = true; }
    deliver(name, data) { this.listeners.get(name)({ data: JSON.stringify(data) }); }
  }
  const MH = { emit: (...args) => events.push(args) };
  vm.runInNewContext(read('api.js'), {
    window: { MH }, Date: FakeDate, EventSource,
    setTimeout: timer.setTimeout, clearTimeout: timer.clearTimeout,
    fetch: async (url, init) => {
      calls.push({ url, init });
      if (!fetchImpl) throw new Error('unexpected fetch in SSE-only test');
      return fetchImpl(url, init);
    },
  });
  return { MH, timer, sockets, calls, events };
}
function modelFixture(post) {
  const calls = [], MH = { emit() {}, api: {
    post: async (url, body) => { calls.push({ url, body: json(body) }); return post ? post(url, body) : { task: { id: 'continued', status: 'queued' } }; },
    get: async () => ({}), qs: () => '',
  } };
  vm.runInNewContext(read('model.js'), {
    window: { MH }, document: { addEventListener() {} },
    localStorage: { getItem: () => null }, Date: FakeDate,
    setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
  });
  MH.model.kick = () => {};
  return { M: MH.model, calls };
}
function renderer(task, session = {}) {
  const f = apiFixture();
  Object.assign(f.MH, {
    esc: s => String(s == null ? '' : s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;'),
    rich: String, icon: () => '', tile: () => '', sym: () => '',
    engineName: String, effortLabel: String, modeLabel: String, tokens: String, basename: String,
    model: { settings: {}, task: () => task, modelInfo: () => null, modelSource: () => null },
  });
  vm.runInNewContext(read('agent-view.js'), { window: { MH: f.MH }, Date: FakeDate });
  return message => f.MH.msg.agentHtml({ id: 'm1', taskId: 't1', engine: 'codex', status: 'failed', text: '', ...message }, { session: { id: 's1', ...session }, ui: {} });
}

test('resume uses one in-flight request for duplicate clicks and a stable action identity', async () => {
  let finish;
  const f = modelFixture(() => new Promise(resolve => { finish = resolve; }));
  const first = f.M.resumeTask('original-task'), second = f.M.resumeTask('original-task');
  await tick();
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, '/api/tasks/original-task/resume');
  assert.equal(f.calls[0].body.clientRequestId, 'mh-resume:original-task');
  finish({ task: { id: 'continued', status: 'queued' } });
  await Promise.all([first, second]);
  assert.equal(f.calls.length, 1);
});

test('resume action identity survives lost response, reload and a different panel', async () => {
  const first = modelFixture(() => { throw Object.assign(new Error('synthetic response lost'), { status: 0 }); });
  await assert.rejects(first.M.resumeTask('parent-task', 'continue from checkpoint'));
  await assert.rejects(first.M.resumeTask('parent-task', 'continue from checkpoint'));
  const otherPanel = modelFixture();
  await otherPanel.M.resumeTask('parent-task', 'continue from checkpoint');
  const bodies = [...first.calls, ...otherPanel.calls].map(call => call.body);
  assert.ok(bodies.every(body => body.clientRequestId === 'mh-resume:parent-task'));
  assert.ok(bodies.every(body => body.text === 'continue from checkpoint'));
});

test('distinct continuation parents keep independent identities and do not coalesce', async () => {
  const f = modelFixture();
  await Promise.all([f.M.resumeTask('a'), f.M.resumeTask('b')]);
  assert.deepEqual(f.calls.map(call => call.body.clientRequestId).sort(), ['mh-resume:a', 'mh-resume:b']);
});

test('API errors retain only the diagnostic whitelist and preserve unknown execution status', async () => {
  const info = { category: 'rate_limit', httpStatus: 429, retryable: true, retryAt: '2026-10-31T03:10:00.000Z', attempts: 2, executionEnded: null };
  const f = apiFixture(() => ({ ok: false, status: 429, headers: { get: () => 'application/json' },
    json: async () => ({ error: 'synthetic cooldown', errorInfo: { ...info, authorization: 'do-not-copy', headers: { credential: 'hidden' }, context: 'private' } }),
  }));
  await assert.rejects(f.MH.api.post('/synthetic', {}), err => {
    assert.equal(err.status, 429);
    assert.deepEqual(json(err.errorInfo), info);
    assert.equal(JSON.stringify(err.errorInfo).includes('do-not-copy'), false);
    return true;
  });
});

test('missing native diagnostics stay unknown instead of inferring a status or Retry-After from text', () => {
  const { MH } = apiFixture();
  const err = new MH.ApiError(500, '503 Retry-After: 56 seconds; execution stopped', { error: 'synthetic native error' });
  assert.equal(err.errorInfo && err.errorInfo.httpStatus, null);
  assert.equal(err.errorInfo && err.errorInfo.retryAt, null);
  assert.equal(err.errorInfo && err.errorInfo.executionEnded, null);
});

test('content_filter failure keeps partial text, shows failure and offers no blind retry', () => {
  const task = { id: 't1', status: 'failed', errorInfo: { category: 'content_filter', httpStatus: 400, retryable: false, executionEnded: true } };
  const html = renderer(task)({ text: 'partial response', error: 'content_filter', errorInfo: task.errorInfo });
  assert.match(html, /partial response/);
  assert.match(html, /失败|过滤/);
  assert.doesNotMatch(html, /data-action="th-retry"/);
});

test('unconfirmed native execution cannot become retryable because partial text arrived', () => {
  const task = { id: 't1', status: 'failed', errorInfo: { category: 'timeout', retryable: null, executionEnded: null } };
  const html = renderer(task, { busy: true, stopState: 'unconfirmed' })({ text: 'partial native output', error: 'synthetic wait timeout', errorInfo: task.errorInfo });
  assert.match(html, /partial native output/);
  assert.match(html, /未确认|待核对|待确认/);
  assert.doesNotMatch(html, /data-action="th-retry"/);
});

test('active provider recovery wait stays in progress instead of claiming native execution is uncertain', () => {
  const task = { id: 't1', status: 'running', errorInfo: { category: 'transient', httpStatus: 503,
    retryable: true, retryAt: '2026-10-31T03:00:56.000Z', attempts: 1, executionEnded: null } };
  const html = renderer(task, { busy: true, stopState: null })({ status: 'streaming', errorInfo: task.errorInfo });
  assert.match(html, /请求恢复中/);
  assert.match(html, /HTTP 503/);
  assert.doesNotMatch(html, /待核对|未确认|暂不能续办/);
  assert.doesNotMatch(html, /data-action="th-retry"/);
});

test('long cooldown displays its recovery time while execution remains failed', () => {
  const task = { id: 't1', status: 'failed', errorInfo: { category: 'rate_limit', httpStatus: 429, retryable: true, retryAt: '2026-10-31T03:10:00.000Z', attempts: 1, executionEnded: true } };
  const html = renderer(task)({ error: 'synthetic rate limit', errorInfo: task.errorInfo });
  assert.match(html, /失败|冷却|等待/);
  assert.match(html, /恢复|续接|可重试/);
  assert.ok(html.includes(new FakeDate(task.errorInfo.retryAt).toLocaleString('zh-CN', { hour12: false })), 'the exact trusted recovery deadline is rendered');
  assert.match(html, /HTTP 429/);
  assert.match(html, /已尝试 1 次/);
});

test('completed parent text does not hide an independently failed child', () => {
  const f = modelFixture();
  const parent = { id: 'parent', messages: [{ id: 'pm', role: 'agent', status: 'completed', text: 'old result' }] };
  const child = { id: 'child', parentSessionId: 'parent', messages: [{ id: 'cm', role: 'agent', status: 'failed', text: 'partial', error: 'failure' }] };
  f.M.sessions = [parent];
  f.M.children.set(child.id, child);
  assert.equal(f.M.sessionStatus(child).key, 'failed');
  assert.notEqual(f.M.sessionStatus(child).key, 'done');
});

test('persisted unconfirmed native state outranks old completed output even without a live busy flag', () => {
  const f = modelFixture();
  const session = { id: 's1', busy: false, stopState: 'unconfirmed', messages: [
    { id: 'old', role: 'agent', status: 'completed', text: 'old result' },
  ] };
  f.M.sessions = [session];
  const status = f.M.sessionStatus(session);
  assert.notEqual(status.key, 'done');
  assert.match(status.label, /待核对|未确认|待确认/);
});

test('normal SSE delivers actual payloads, ignores malformed payloads and never submits a task', () => {
  const f = apiFixture(), received = [], opened = [];
  const close = f.MH.api.stream('/api/events', { task: value => received.push(value), onOpen: () => opened.push(true) });
  assert.equal(f.sockets.length, 1);
  f.sockets[0].onopen();
  f.sockets[0].deliver('task', { id: 't1', status: 'running' });
  f.sockets[0].listeners.get('task')({ data: '{invalid' });
  assert.deepEqual(received.map(json), [{ id: 't1', status: 'running' }]);
  assert.equal(opened.length, 1);
  assert.equal(f.calls.length, 0);
  close();
});

test('closed SSE reconnects only the subscription and close cancels future reconnects', () => {
  const f = apiFixture(), received = [];
  const close = f.MH.api.stream('/api/events', { task: value => received.push(value) });
  f.sockets[0].readyState = 2;
  f.sockets[0].onerror();
  assert.equal(f.timer.timers.size, 1);
  const delay = f.timer.next();
  assert.ok(delay > 0);
  assert.deepEqual(f.sockets.map(socket => socket.url), ['/api/events', '/api/events']);
  f.sockets[1].deliver('task', { id: 'same-task', status: 'completed' });
  assert.equal(received[0].id, 'same-task');
  assert.equal(f.calls.length, 0, 'reconnection never uses REST or model submission');
  f.sockets[1].readyState = 2;
  f.sockets[1].onerror();
  close();
  assert.equal(f.timer.timers.size, 0);
  assert.equal(f.sockets[1].closed, true);
});

test('Pi task timeout has its own card and model request count is not called retries', () => {
  const task = {id:'t1',status:'failed',errorInfo:{category:'timeout',retryable:false,executionEnded:true,attempts:23}};
  const html = renderer(task)({engine:'pi', errorCode:'PI_TURN_TIMEOUT', error:'达到设置的 Pi 单轮任务时长上限', text:'保留的部分成果', errorInfo:task.errorInfo});
  assert.match(html, /任务超时/); assert.match(html, /模型请求 23 次/); assert.match(html, /保留的部分成果/);
  assert.doesNotMatch(html, /已尝试 23 次|这一轮在完成前停止了|data-action="th-retry"/);
});
test('manual Pi cancellation still renders as interrupted, not a task deadline', () => {
  const task = {id:'t1',status:'interrupted',errorInfo:{category:'cancelled',retryable:false,executionEnded:true,attempts:1}};
  const html = renderer(task)({engine:'pi', status:'interrupted', errorInfo:task.errorInfo});
  assert.match(html, /已中断/); assert.doesNotMatch(html, /任务超时/);
  // 普通中断是一行安静的状态，不是醒目的卡片
  assert.match(html, /class="am-endnote"/); assert.doesNotMatch(html, /class="am-error/); assert.doesNotMatch(html, /模型请求 1 次/);
});
test('Cloudflare HTTP 520 JSON failure renders readable gateway explanation and keeps 续办 button enabled', () => {
  const raw520 = '520 {"type":"https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-520/","title":"Error 520: Web server is returning an unknown error","status":520,"zone":"cpacli.menghuaxunying.com","cloudflare_error":true,"retryable":true,"retry_after":60}';
  const task = { id: 't1', status: 'failed', errorInfo: { category: 'transient', httpStatus: 520, retryable: false, attempts: 11, executionEnded: true } };
  const html = renderer(task)({ engine: 'pi', error: raw520, errorInfo: task.errorInfo });
  assert.match(html, /Cloudflare HTTP 520 · cpacli\.menghuaxunying\.com：源站返回空响应或连接闪断/);
  assert.match(html, /data-action="th-retry"/);
  assert.match(html, /HTTP 520/);
  assert.match(html, /模型请求 11 次/);
});
